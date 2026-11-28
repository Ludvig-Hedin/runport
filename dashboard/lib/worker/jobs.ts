import { SafeError, safeMessage } from "../ops/errors";
import { checkRequest, type JwtUser, MAX_REQUEST_AGE_MS, type RequestRow } from "../ops/request-auth";
import { PLATFORM_PROJECTS } from "./railway";
import { clearServedPauseRecord, forApp, isBusy, pauseApp, resolveApps, resumeApp, verifiedApp, type WorkerApp, type WorkerEnv } from "./ops";
import { q, rows } from "./rows";

// The worker's two jobs: keep the dashboard's status tables fresh, and carry
// out owner requests. The public dashboard only reads the status and writes
// requests; it never holds the credentials used here.

const errorText = (e: unknown) => safeMessage(e, "Could not load this.");

/** Writes app status and platform facts into the dashboard's tables. */
export async function refreshStatus(env: WorkerEnv): Promise<void> {
  const platform = rows(env.dash, "platform");
  const now = String(Date.now());
  let projects;
  try {
    projects = await env.source.projects();
  } catch (error) {
    await platform.upsert("runport", { railwayError: errorText(error), updatedAtMs: now });
    return;
  }
  const facts: Record<string, unknown> = { railwayError: null, updatedAtMs: now };
  const cost = await (async () => {
    try {
      const { period, cost: byProject } = await env.source.billing();
      Object.assign(facts, { accountTotal: String(period.accountTotal), periodStart: period.start, periodEnd: period.end, costError: null });
      return byProject;
    } catch (error) {
      facts.costError = errorText(error);
      return null;
    }
  })();
  try {
    const backup = await env.source.backup(projects);
    Object.assign(facts, { backupOk: backup ? (backup.ok ? "1" : "0") : null, backupAt: backup?.at ?? null, backupError: null });
  } catch (error) {
    facts.backupError = errorText(error);
  }
  facts.mailUp = await env.source.mailUp(projects).then((up) => (up === null ? null : up ? "1" : "0"), () => null);

  const apps = await resolveApps(env, projects);
  const appTable = rows(env.dash, "app_status");
  const known = new Set<string>();
  for (const app of apps) {
    known.add(app.pins.slug);
    // An app with work queued gets its status written by that work, in order.
    if (isBusy(env, app.pins.slug)) continue;
    if (app.status === "live" || app.status === "sleeping") void clearServedPauseRecord(env, app).catch(() => {});
    await writeAppStatus(env, app, cost ? (cost.get(app.pins.railwayProjectId) ?? 0) : null, now);
  }
  for (const r of await appTable.list()) if (!known.has(r.$id)) await appTable.remove(r.$id);
  if (cost) {
    const ids = new Set([...projects.filter((p) => PLATFORM_PROJECTS.has(p.name)).map((p) => p.id), ...apps.map((a) => a.pins.railwayProjectId)]);
    let total = 0;
    for (const id of ids) total += cost.get(id) ?? 0;
    facts.costUsd = String(total);
  }
  await platform.upsert("runport", facts);
}

async function writeAppStatus(env: WorkerEnv, app: WorkerApp, costUsd: number | null | undefined, now = String(Date.now())): Promise<void> {
  const table = rows(env.dash, "app_status");
  const data = {
    slug: app.pins.slug,
    name: app.pins.name,
    url: app.url,
    status: app.status,
    problem: app.problem,
    deleting: "",
    lastDeployAt: app.lastDeployAt,
    repoUrl: app.pins.repoUrl,
    analyticsSiteId: app.pins.analyticsSiteId,
    updatedAtMs: now,
  };
  // After an action the cost is not re-read: keep the last one.
  if (costUsd === undefined) await table.update(app.pins.slug, data).catch(() => table.upsert(app.pins.slug, { ...data, costUsd: null }));
  else await table.upsert(app.pins.slug, { ...data, costUsd: costUsd === null ? null : String(costUsd) });
}

/** Asks Appwrite who a JWT belongs to, on the dashboard's own project. */
function jwtChecker(env: WorkerEnv) {
  return async (jwt: string): Promise<JwtUser | null> => {
    const res = await fetch(`${env.endpoint}/account`, { headers: { "X-Appwrite-Project": env.dash.project, "X-Appwrite-JWT": jwt }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const u = (await res.json()) as JwtUser;
    return { $id: u.$id, email: u.email, emailVerification: u.emailVerification };
  };
}

/**
 * Last moment, measured from when the owner made the request, at which the
 * worker still accepts it: checked right before it moves the request to
 * "running", after the proof and the JWT check. Once accepted, a request
 * runs even if it waits behind another action on the same app. The browser
 * only says "Nothing was changed" for a request still queued well after this
 * (components/dashboard/requests.ts, EXPIRED_AFTER_MS).
 */
export const ACT_DEADLINE_MS = MAX_REQUEST_AGE_MS + 30_000;

const TOO_LATE = "The request waited too long, so it was not carried out. Nothing was changed.";

type Result = { state: string; error: string | null };

/** Writes a request's state. If the write's outcome is unclear, reads the row back: true only if it holds. */
async function save(env: WorkerEnv, id: string, data: Record<string, unknown> & { state: string }): Promise<boolean> {
  const table = rows(env.dash, "requests");
  try {
    await table.update(id, { ...data, updatedAtMs: String(Date.now()) });
    return true;
  } catch {
    const now = await table.get(id).catch(() => null);
    return now?.state === data.state;
  }
}

/** How long the worker waits between tries of a final write: 1 s, doubling, at most 30 s. */
export const backoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** attempt);

/**
 * A request's final state is written until it holds: the owner's page waits
 * for it, and nothing else may write the request afterwards.
 */
async function saveFinal(env: WorkerEnv, id: string, data: Record<string, unknown> & { state: string }): Promise<void> {
  for (let attempt = 0; !(await save(env, id, data)); attempt++) await new Promise((r) => setTimeout(r, env.runtime.backoffMs?.(attempt) ?? backoff(attempt)));
}

const tooOld = (createdAtMs: number) => Date.now() - Number(createdAtMs) > ACT_DEADLINE_MS;

/**
 * Takes queued requests, oldest first: checks each, then hands it to its
 * app's queue. Apps run side by side, so a slow action on one app never
 * delays another. Returns how many it took.
 */
export async function handleRequests(env: WorkerEnv): Promise<number> {
  const table = rows(env.dash, "requests");
  const queued = await table.list([q.equal("state", ["queued"]), q.asc("createdAtMs"), q.limit(25)]);
  let took = 0;
  for (const r of queued) {
    const row = r as unknown as RequestRow;
    if (env.runtime.taken.has(row.$id)) continue;
    const verdict = await checkRequest(row, {
      privateKeyPem: env.requestKey,
      verifyJwt: jwtChecker(env),
      useProof: (id) => rows(env.ops, "used_proofs").create(id, { usedAtMs: String(Date.now()) }),
      owners: env.owners,
      now: Date.now(),
    });
    // The sealed proof is wiped whatever the verdict; it also works only once.
    if (!verdict.ok) {
      await save(env, row.$id, { sealed: null, state: "refused", error: verdict.reason });
      continue;
    }
    const ask = verdict.request;
    if (tooOld(ask.createdAtMs)) {
      await save(env, row.$id, { sealed: null, state: "refused", error: TOO_LATE });
      continue;
    }
    // Taken only once "running" is really saved; otherwise the next pass sees
    // it again (and refuses it, as its proof is used).
    if (!(await save(env, row.$id, { sealed: null, state: "running", error: null }))) continue;
    env.runtime.taken.add(row.$id);
    took++;
    // Checked again right before it enters the queue: the write above may have been slow.
    if (tooOld(ask.createdAtMs)) {
      // Kept in `taken` and retried until saved, so the row can't stay "running" with no job.
      void forApp(env, ask.slug, () => saveFinal(env, row.$id, { state: "refused", error: TOO_LATE })).catch(() => {});
      continue;
    }
    void forApp(env, ask.slug, () => carryOut(env, row.$id, ask.slug, ask.action)).catch(() => {});
  }
  return took;
}

/** Writes one app's current status; if that fails, the regular refresh writes it within 30 s. */
async function writeFreshStatus(env: WorkerEnv, slug: string): Promise<WorkerApp | null> {
  try {
    const fresh = (await resolveApps(env)).find((a) => a.pins.slug === slug) ?? null;
    if (fresh) await writeAppStatus(env, fresh, undefined);
    return fresh;
  } catch {
    return null;
  }
}

/**
 * Writes the status recovery already read, trying again until it holds, so
 * the result that follows never meets an older status in the browser.
 */
async function writeStatusUntilSaved(env: WorkerEnv, app: WorkerApp): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await writeAppStatus(env, app, undefined);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, env.runtime.backoffMs?.(attempt) ?? backoff(attempt)));
    }
  }
}

/**
 * Carries out one request in its app's queue. The app's new status is
 * written first, then the result is published once; nothing is written to
 * the request after that, so a later failure can never overwrite it.
 */
async function carryOut(env: WorkerEnv, id: string, slug: string, action: string): Promise<void> {
  console.log(`[worker] ${action} ${slug}: start`);
  let result: Result;
  try {
    const app = await verifiedApp(env, slug);
    if (action === "pause") {
      await pauseApp(env, app);
      result = { state: "done", error: null };
    } else if (action === "resume") {
      result = { state: (await resumeApp(env, app)) === "starting" ? "starting" : "done", error: null };
    } else throw new SafeError("Unknown action.");
  } catch (error) {
    result = { state: "failed", error: safeMessage(error) };
  }
  // Status before result: the browser reloads the page as soon as it sees the result.
  await writeFreshStatus(env, slug);
  await saveFinal(env, id, result);
  console.log(`[worker] ${action} ${slug}: ${result.state}`);
}

/**
 * Finishes requests left "running" with no job in this process. Only one
 * worker process can exist (single.ts), so such a row was left by a worker
 * that has ended, whatever its timestamp. Each is settled in its app's
 * queue, from Railway's view of the app, without holding up the main loop:
 * the app's status is written first, then the result (a resume whose app is
 * still deploying is "starting", never "done").
 */
export async function recoverStranded(env: WorkerEnv): Promise<number> {
  const running = await rows(env.dash, "requests").list([q.equal("state", ["running"]), q.limit(25)]);
  let found = 0;
  for (const row of running) {
    if (env.runtime.taken.has(row.$id)) continue;
    env.runtime.taken.add(row.$id);
    found++;
    const slug = String(row.slug);
    void forApp(env, slug, async () => {
      const app = await verifiedApp(env, slug).catch(() => null);
      const status = app?.status ?? null;
      if (app) await writeStatusUntilSaved(env, app);
      const state =
        row.action === "pause" ? (status === "paused" ? "done" : "failed")
        : status === "live" || status === "sleeping" ? "done"
        : status === "deploying" ? "starting"
        : "failed";
      console.log(`[worker] recovered ${String(row.action)} ${slug}: ${state}`);
      await saveFinal(env, row.$id, {
        state,
        error: state === "failed" ? `The worker stopped while doing this. The app is now ${status ?? "unknown"}; check it and try again.` : null,
      });
    }).catch(() => {});
  }
  return found;
}
