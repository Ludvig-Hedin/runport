# Runport dashboard

Runport's own start page at https://dash.runport.app: every app with its
status, visitors, cost, last deploy and repo, plus Runport's cost against the
$20 plan minimum, the last nightly backup and platform health. Pause and
resume per app. Delete is shown off ("Delete is coming soon"); it lives on
branch `dashboard-app-delete` and is not part of this release. Built from
`templates/nextjs-appwrite`.

## Two services, two Appwrite projects

| | Public `web` service | Private `worker` service |
| --- | --- | --- |
| Address | dash.runport.app | none (no public domain), always on, one replica |
| Code | `app/`, `components/`, `lib/server/` | `worker/main.ts`, `lib/worker/`, `lib/ops/` |
| Holds | no Appwrite key at all; the Umami view-only login; the worker's public key | the Railway workspace token, the key to the private `runport-ops` project, its own rows key for `dashboard`, the private request key |
| Does | signs the owner in, shows status, records sealed owner requests, all as the signed-in owner | refreshes status every 30 s, carries out requests |

- `dashboard` project: the owner's account, `requests` (owner may read and
  create), `app_status` and `platform` (owner may read). Nobody else, signed
  in or not, can read or write them.
- `runport-ops` project (only the worker and the Mac can open it): the pinned
  app list `apps`, `app_locks` (one action per app at a time),
  `request_claims` (each request runs once), `used_proofs`, `app_state`
  (the deployment a pause stopped).

`test/public-boundary.test.ts` fails if public code calls Railway, holds any
Appwrite key, reads a worker credential, imports worker modules, or if the
worker has delete code.

## Who gets in, and who may act

Only verified emails in `DASHBOARD_OWNER_EMAILS` (`lib/owner-rules.ts`). Sign
in by email code through Appwrite's public endpoints; the allowlist is checked
before a code is sent. Deploy makes the owner's account up front and caps the
project at one account, so a code request for any other address is refused
and creates nothing.

An action is a row in `requests`. Its `sealed` field holds, encrypted to the
worker's public key (`lib/ops/sealed.ts`), a 15-minute Appwrite JWT made from
the owner's own session plus the exact slug and action. The worker
(`lib/ops/request-auth.ts`) opens it, refuses rows whose visible fields
differ, refuses anything but pause and resume, checks the JWT with Appwrite
and the owner list, and records the proof in `used_proofs`, so each works
once. Known limit: someone controlling the running public code while the
owner uses it sees the owner's session.

The browser follows a request until the worker reports done or failed. It
only says "Nothing was changed" when a request was never picked up within 3
minutes, which the worker also refuses (requests older than 2 minutes).

## Which apps the worker may touch

Only apps pinned in `runport-ops/apps`, written by `mcp/src/sync-dashboard.ts`
from one registry file. The worker re-checks the pins against Railway
(`lib/ops/pins.ts`).

## Pause and resume (lib/ops/hosting.ts, lib/worker/ops.ts)

Pause saves the serving deployment first, then cancels builds, stops serving
deployments and removes a sleeping one, and re-checks. It works when an older
version is serving while a newer one builds. Resume redeploys exactly the
saved deployment. Both run under the app lock.

## Deploy and test

- Deploy both services: from `mcp/`, `PLATFORM_KEYCHAIN_SERVICE=runport-prod
  PLATFORM_APPWRITE_ENDPOINT=https://admin.runport.app/v1 bun src/deploy-dashboard.ts`.
  Targets are pinned in `runport.deploy.json` (with the Appwrite organization
  for first-time project creation). The Railway token is read from Keychain
  `worker-railway-token` and set on the worker only.
- Tests: `bun run test` (isolated fakes), `bun run typecheck`.
- Live tests only in a testbed, never against the real dashboard:
  `bun src/dashboard-testbed.ts create <new dir>` makes its own Railway
  project (web, worker, a mail sink that cannot deliver), its own Appwrite
  projects and a throwaway fixture app with a fixture-only registry. Deploy
  into it with `bun src/deploy-dashboard.ts --pins <dir>/testbed.deploy.json`,
  check sign-up refusal with `otp-check <dir>`, and remove it with
  `remove <dir>` (removes only what it recorded making).
