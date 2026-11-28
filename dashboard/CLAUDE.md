# Runport dashboard

Runport's own start page at https://dash.runport.app: every app with its
status, visitors, cost, last deploy and repo, plus Runport's cost against the
$20 plan minimum, the last nightly backup and platform health. Pause, resume
and delete per app. Built from `templates/nextjs-appwrite`.

## Two services, two Appwrite projects

| | Public `web` service | Private `worker` service |
| --- | --- | --- |
| Address | dash.runport.app | none (no public domain), always on |
| Code | `app/`, `components/`, `lib/server/` | `worker/main.ts`, `lib/worker/`, `lib/ops/` |
| Holds | a narrow key for the `dashboard` Appwrite project (`sessions.write`, `rows.*`), the Umami view-only login, the worker's public key | the Railway workspace token, per-app keys (`RUNPORT_APP_KEYS`), the key to the private `runport-ops` project, its own rows key for `dashboard`, the private request key |
| Does | signs the owner in, shows status, records sealed owner requests | refreshes status every 30 s, carries out requests |

- `dashboard` project: the owner's account, `requests`, `app_status`, `platform`.
- `runport-ops` project (only the worker and the Mac can open it): the pinned
  app list `apps`, `deletions` (delete lock and progress), `delete_leases`,
  `app_state` (paused deployments), `used_proofs`, and the `app-backups` bucket.

`test/public-boundary.test.ts` fails if public code calls Railway, reads a
worker credential or imports worker modules.

## Who gets in, and who may act

Only verified emails in `DASHBOARD_OWNER_EMAILS` (`lib/owner-rules.ts`);
sign-in by email code only; the `dashboard` project is capped at one account.

An action is a row in `requests`. Its `sealed` field holds, encrypted to the
worker's public key (`lib/ops/sealed.ts`), a 15-minute Appwrite JWT made from
the owner's own session plus the exact slug, action and confirmation. The
worker (`lib/ops/request-auth.ts`) opens it, refuses rows whose visible fields
differ, checks the JWT with Appwrite and the owner list, and records the proof
in `used_proofs`, so each works once. The public key cannot make a JWT, read a
sealed proof or change a request. Known limit: someone controlling the
running public code while the owner uses it sees the owner's session.

## Which apps the worker may touch

Only apps pinned in `runport-ops/apps`, written by `mcp/src/sync-dashboard.ts`
from the Mac's registry after proving each Appwrite project belongs to the
app. The worker re-checks the pins against Railway (`lib/ops/pins.ts`).

## Delete (lib/ops/delete-flow.ts)

Lease lock; save-before-act; full stop of the hosting (cancel builds, stop,
wait, drain); client services off and every other app key expired; backup of
users, tables and files with SHA-256 checks; verified backup id saved before
any delete; every later step re-checks the backup and its source; Railway
re-listed before the hosting is removed. Rollback restores keys and services
and restarts only if that worked, else "stuck" ("Needs a check"). Restore a
backup with `mcp/src/restore-app-backup.ts <backup name>`.

## Deploy and test

- Deploy both services: from `mcp/`, `PLATFORM_KEYCHAIN_SERVICE=runport-prod
  PLATFORM_APPWRITE_ENDPOINT=https://admin.runport.app/v1 bun src/deploy-dashboard.ts`.
  Targets are pinned in `runport.deploy.json`. The Railway token is read from
  Keychain `worker-railway-token` and set on the worker only.
- Tests: `bun run test` (isolated fakes). Live end-to-end only with
  `mcp/src/dashboard-fixture.ts` (random name, removes only what it made).
- `bun run typecheck` before deploying.
- `lib/server/{railway,registry,app-ops}.ts` and the old
  `app/api/apps/[slug]/{pause,resume,inventory,delete}` routes are empty
  leftovers (deleting files was not possible in that session); delete them.
