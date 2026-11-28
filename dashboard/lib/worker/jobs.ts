import { SafeError, safeMessage } from "../ops/errors";
import { checkRequest, type JwtUser, MAX_REQUEST_AGE_MS, type RequestRow } from "../ops/request-auth";
import { Replaced } from "./fence";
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
  await env.fence.check();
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
/** A running request with no sign of life for this long belongs to a worker that stopped. */
export const STRANDED_MS = 60 * 1000;
/** How often a running request shows it is still being worked on. */
const HEARTBEAT_MS = 10 * 1000;

const TOO_LATE = "The request waited too long, so it was not carried out. Nothing was changed.";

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
    env.runtime.taken.add(row.$id);
    took++;
    const set = async (data: Record<string, unknown>) => {
      await env.fence.check();
      await table.update(row.$id, { ...data, updatedAtMs: String(Date.now()) });
    };
    const verdict = await checkRequest(row, {
      privateKeyPem: env.requestKey,
      verifyJwt: jwtChecker(env),
      useProof: (id) => rows(env.ops, "used_proofs").create(id, { usedAtMs: String(Date.now()) }),
      owners: env.owners,
      now: Date.now(),
    });
    // The sealed proof is wiped whatever the verdict; it also works only once.
    if (!verdict.ok) {
      await set({ sealed: null, state: "refused", error: verdict.reason });
      continue;
    }
    const ask = verdict.request;
    if (Date.now() - Number(ask.createdAtMs) > ACT_DEADLINE_MS) {
      await set({ sealed: null, state: "refused", error: TOO_LATE });
      continue;
    }
    await set({ sealed: null, state: "running", error: null });
    void forApp(env, ask.slug, () => carryOut(env, row.$id, ask.slug, ask.action, set)).catch((error) => {
      if (error instanceof Replaced) env.runtime.replaced = true;
    });
  }
  return took;
}

async function carryOut(env: WorkerEnv, _id: string, slug: string, action: string, set: (data: Record<string, unknown>) => Promise<void>): Promise<void> {
  // Signs of life while it runs, so recovery never takes it for stranded.
  const beat = setInterval(() => void set({}).catch(() => {}), HEARTBEAT_MS);
  try {
    const app = await verifiedApp(env, slug);
    let outcome: "done" | "starting" = "done";
    if (action === "pause") await pauseApp(env, app);
    else if (action === "resume") outcome = (await resumeApp(env, app)) === "starting" ? "starting" : "done";
    else throw new SafeError("Unknown action.");
    clearInterval(beat);
    await set({ state: outcome, error: null });
    // The app's own status, written in its queue, right after the action.
    const fresh = (await resolveApps(env)).find((a) => a.pins.slug === slug);
    if (fresh) await writeAppStatus(env, fresh, undefined).catch(() => {});
  } catch (error) {
    clearInterval(beat);
    if (error instanceof Replaced) throw error;
    await set({ state: "failed", error: safeMessage(error) });
  }
}

/**
 * Finishes requests left "running" by a worker that stopped mid-action: no
 * sign of life for a minute and not taken by this process (whose running
 * requests beat every 10 s). It asks Railway how the app is now: a resume
 * whose app is still deploying is "starting", never "done".
 */
export async function recoverStranded(env: WorkerEnv): Promise<number> {
  const table = rows(env.dash, "requests");
  const running = await table.list([q.equal("state", ["running"]), q.limit(25)]);
  let fixed = 0;
  for (const row of running) {
    if (env.runtime.taken.has(row.$id) || Date.now() - Number(row.updatedAtMs) < STRANDED_MS) continue;
    const slug = String(row.slug);
    await forApp(env, slug, async () => {
      const status = await verifiedApp(env, slug).then((a) => a.status, () => null);
      const state =
        row.action === "pause" ? (status === "paused" ? "done" : "failed")
        : status === "live" || status === "sleeping" ? "done"
        : status === "deploying" ? "starting"
        : "failed";
      await env.fence.check();
      await table.update(row.$id, {
        state,
        error: state === "failed" ? `The worker stopped while doing this. The app is now ${status ?? "unknown"}; check it and try again.` : null,
        updatedAtMs: String(Date.now()),
      });
    });
    fixed++;
  }
  return fixed;
}
