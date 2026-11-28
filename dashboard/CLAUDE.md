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
  app list `apps`, `app_locks` (one action per app at a time; renewed every
  20 s, released only by its holder; an expired lock is taken over through
  one atomically created takeover row), `request_claims` (each request runs
  once; a claim older than a minute on a still-queued request closes it as
  not run), `used_proofs`, `app_state` (an app paused by the dashboard and
  the deployment that served; removed once the app serves again).

`test/public-boundary.test.ts` fails if public code calls Railway, holds any
Appwrite key, reads a worker credential, imports worker modules, or if the
worker has delete code.

## Who gets in, and who may act

Only verified emails in `DASHBOARD_OWNER_EMAILS` (`lib/owner-rules.ts`). Sign
in by email code through Appwrite's public endpoints; the allowlist is checked
before a code is sent. Deploy turns every sign-in method off on a new project
(and whenever the owner is missing), makes the owner's account, caps the
project at one account, and only then turns email codes on. A code request
for any other address is refused and creates nothing; a direct code request
for the owner's own address only ever reaches the owner.

An action is a row in `requests`. Its `sealed` field holds, encrypted to the
worker's public key (`lib/ops/sealed.ts`), a 15-minute Appwrite JWT made from
the owner's own session plus the exact slug and action. The worker
(`lib/ops/request-auth.ts`) opens it, refuses rows whose visible fields
differ, refuses anything but pause and resume, checks the JWT with Appwrite
and the owner list, and records the proof in `used_proofs`, so each works
once. Known limit: someone controlling the running public code while the
owner uses it sees the owner's session.

The worker refuses a request older than 2 minutes when it first sees it,
and checks again right before acting (after the proof, the JWT check, the
move to "running" and taking the app lock) that it is at most 2.5 minutes
old. The browser follows a request until the worker reports done, failed or
refused, keeps waiting through failed status checks, and only says "Nothing
was changed" for a request still queued after 4 minutes. A request left
"running" by a worker that stopped (no update for a minute, no live app
lock) is closed by a recovery pass from Railway's view of the app.

## Which apps the worker may touch

Only apps pinned in `runport-ops/apps`, written by `mcp/src/sync-dashboard.ts`
from one registry file. The worker re-checks the pins against Railway
(`lib/ops/pins.ts`).

## Pause and resume (lib/ops/hosting.ts, lib/worker/ops.ts)

Pause saves the serving deployment before anything is stopped, and again
whenever a different one appears serving (a build that finished while being
cancelled), then cancels builds, stops serving deployments, removes a
sleeping one, and re-checks. A paused app with a newer failed deploy still
shows Paused. Resume refuses while another version is starting, redeploys
exactly the saved deployment, and clears the record only once it serves.
Both run under the app lock.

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
  projects and a throwaway fixture app with a fixture-only registry. The
  testbed worker gets `RAILWAY_TEST_PROJECTS` (the fixture's project id):
  it then reaches only that project, by id, and shows recorded cost and
  backup values (`lib/worker/source.ts`); any other Railway call throws. Deploy
  into it with `bun src/deploy-dashboard.ts --pins <dir>/testbed.deploy.json`,
  check sign-up refusal with `otp-check <dir>`, and remove it with
  `remove <dir>` (removes only what it recorded making).
