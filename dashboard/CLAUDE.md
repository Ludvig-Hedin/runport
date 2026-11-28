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
  app list `apps`, `worker_state` (the current worker generation),
  `used_proofs`, `app_state` (an app paused by the dashboard and the
  deployment that served; removed once the app serves again). The old
  `app_locks` and `request_claims` tables are no longer used.

## One worker process, by construction

The worker service has a small Railway volume at `/data`. Railway never runs
two deployments of a service with a volume at the same time, and allows no
replicas with one (docs.railway.com/reference/volumes, "Caveats"). The
process also takes an exclusive `flock` on `/data/worker.lock` at start and
holds it for its whole life (`lib/worker/single.ts`); without the volume or
the lock it exits. So no two workers can ever overlap, and there are no lock
rows. Inside the process each app has an in-memory queue (`forApp` in
`lib/worker/ops.ts`): its actions, its status write and its pause-record
cleanup run one at a time; different apps run side by side. The volume
holds only the lock file (well under a cent a month).

## Who gets in, and who may act

Only verified emails in `DASHBOARD_OWNER_EMAILS` (`lib/owner-rules.ts`). Sign
in by email code through Appwrite's public endpoints; the allowlist is checked
before a code is sent. Deploy turns every sign-in method off on a new project
(and whenever the owner is missing), makes the owner's account, caps the
project at one account, and only then turns email codes on. Methods are set
one at a time and read back (`mcp/src/auth-methods.ts`): Appwrite 2.6.1
rewrites the whole set on each change, so changes sent together undo each
other. A code request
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
moves it to "running" (taken only once that write is saved; an unclear write
is read back), checks its age again (at most 2.5 minutes) right before it
enters the app's queue, and from then on runs it, even if it waits behind
its own app. It writes the app's new status first, then the result, and
nothing after that. The browser follows a request until it is done,
"starting" (resumed but not up yet; the page says so and keeps refreshing),
failed or refused, keeps waiting through failed status checks, and only says
"Nothing was changed" for a request still queued after 4 minutes. A final
result is written again (with backoff) until it holds. At start, and every
30 s, a request still "running" with no job in this process was left by a
worker that ended (only one can exist); it is settled in its app's queue
from Railway's view of the app, status first, then the result (a Resume
still deploying becomes "starting").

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
Both run in the app's queue.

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
  testbed worker gets `WORKER_TESTBED=1` and `RAILWAY_TEST_PROJECTS` (the
  fixture's project id); in testbed mode without that list it refuses to
  start. It sends only the exact known Railway operations with exactly
  their variables, on the fixture's project (deployments only after seeing
  them listed there), and shows recorded cost and
  backup values (`lib/worker/source.ts`); anything else throws. Deploy
  into it with `bun src/deploy-dashboard.ts --pins <dir>/testbed.deploy.json`,
  check sign-up refusal with `otp-check <dir>`, and remove it with
  `remove <dir>` (removes only what it recorded making).
