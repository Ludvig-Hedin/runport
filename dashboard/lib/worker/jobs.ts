import { SafeError, safeMessage } from "../ops/errors";
import { checkRequest, type JwtUser, MAX_REQUEST_AGE_MS, type RequestRow } from "../ops/request-auth";
import { PLATFORM_PROJECTS } from "./railway";
import { clearServedPauseRecords, lockHeld, pauseApp, resolveApps, resumeApp, verifiedApp, withAppLock, type WorkerEnv } from "./ops";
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
  await clearServedPauseRecords(env, apps).catch(() => {});
  const appTable = rows(env.dash, "app_status");
  const known = new Set<string>();
  for (const app of apps) {
    known.add(app.pins.slug);
    await appTable.upsert(app.pins.slug, {
      slug: app.pins.slug,
      name: app.pins.name,
      url: app.url,
      status: app.status,
      problem: app.problem,
      deleting: "",
      lastDeployAt: app.lastDeployAt,
      costUsd: cost ? String(cost.get(app.pins.railwayProjectId) ?? 0) : null,
      repoUrl: app.pins.repoUrl,
      analyticsSiteId: app.pins.analyticsSiteId,
      updatedAtMs: now,
    });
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
 * worker still starts an action. Checked right before acting, after the proof,
 * the JWT check, the move to "running" and taking the app lock. The browser
 * only says "Nothing was changed" for a request still queued well after this
 * (components/dashboard/requests.ts, EXPIRED_AFTER_MS).
 */
export const ACT_DEADLINE_MS = MAX_REQUEST_AGE_MS + 30_000;
/** A claim this old on a request that is still queued belongs to a worker that stopped. */
export const CLAIM_TTL_MS = 60 * 1000;
/** A running request not updated for this long, with no live app lock, is stranded. */
export const STRANDED_MS = 60 * 1000;

const NOT_RUN = "The worker stopped before carrying this out. Nothing was changed.";
const TOO_LATE = "The request waited too long, so it was not carried out. Nothing was changed.";

class NotRun extends SafeError {}

/** Handles queued requests, oldest first. Returns how many it looked at. */
export async function handleRequests(env: WorkerEnv): Promise<number> {
  const table = rows(env.dash, "requests");
  const claims = rows(env.ops, "request_claims");
  const queued = await table.list([q.equal("state", ["queued"]), q.asc("createdAtMs"), q.limit(25)]);
  for (const r of queued) {
    const row = r as unknown as RequestRow;
    const set = (data: Record<string, unknown>) => table.update(row.$id, { ...data, updatedAtMs: String(Date.now()) });
    // Claim the request in the private project first: only one worker instance runs it.
    if (!(await claims.create(row.$id, { claimedAtMs: String(Date.now()) }))) {
      // Claimed but still queued: if that claim is old, its worker stopped
      // before the request was checked, so nothing ran. Close it so it never
      // sits in the queue ahead of others.
      const claim = await claims.get(row.$id);
      const stale = !claim || Date.now() - Number(claim.claimedAtMs) > CLAIM_TTL_MS;
      // Only if it is still queued right now (its worker never moved it on).
      if (stale && (await table.get(row.$id))?.state === "queued") await set({ sealed: null, state: "refused", error: NOT_RUN });
      continue;
    }
    const verdict = await checkRequest(row, {
      privateKeyPem: env.requestKey,
      verifyJwt: jwtChecker(env),
      useProof: (id) => rows(env.ops, "used_proofs").create(id, { usedAtMs: String(Date.now()) }),
      owners: env.owners,
      now: Date.now(),
    });
    // The check took longer than a claim lives: another pass may have closed
    // this request meanwhile. Then it stays closed and nothing runs.
    if ((await table.get(row.$id))?.state !== "queued") continue;
    // The sealed proof is wiped whatever the verdict; it also works only once.
    await set({ sealed: null, state: verdict.ok ? "running" : "refused", error: verdict.ok ? null : verdict.reason });
    if (!verdict.ok) continue;
    const ask = verdict.request;
    try {
      const app = await verifiedApp(env, ask.slug);
      await withAppLock(env, app.pins.slug, async () => {
        if (Date.now() - Number(ask.createdAtMs) > ACT_DEADLINE_MS) throw new NotRun(TOO_LATE);
        if (ask.action === "pause") await pauseApp(env, app);
        else if (ask.action === "resume") await resumeApp(env, app);
        else throw new SafeError("Unknown action.");
      });
      await set({ state: "done" });
    } catch (error) {
      await set({ state: error instanceof NotRun ? "refused" : "failed", error: safeMessage(error) });
    }
    await refreshStatus(env).catch(() => {});
  }
  return queued.length;
}

/**
 * Finishes requests left "running" by a worker that stopped mid-action: no
 * update for a minute and no live lock on the app (a live action renews its
 * lock). It asks Railway how the app is now and writes a final state.
 */
export async function recoverStranded(env: WorkerEnv): Promise<number> {
  const table = rows(env.dash, "requests");
  const running = await table.list([q.equal("state", ["running"]), q.limit(25)]);
  let fixed = 0;
  for (const row of running) {
    const slug = String(row.slug);
    if (Date.now() - Number(row.updatedAtMs) < STRANDED_MS || (await lockHeld(env, slug))) continue;
    const status = await verifiedApp(env, slug).then((a) => a.status, () => null);
    const reached = row.action === "pause" ? status === "paused" : status === "live" || status === "sleeping" || status === "deploying";
    await table.update(row.$id, {
      state: reached ? "done" : "failed",
      error: reached ? null : `The worker stopped while doing this. The app is now ${status ?? "unknown"}; check it and try again.`,
      updatedAtMs: String(Date.now()),
    });
    fixed++;
  }
  return fixed;
}
