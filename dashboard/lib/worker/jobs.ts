import { SafeError, safeMessage } from "../ops/errors";
import { checkRequest, type JwtUser, type RequestRow } from "../ops/request-auth";
import { billingPeriod, costByProject, lastBackup, PLATFORM_PROJECTS, platformServiceUp, workspaceProjects } from "./railway";
import { pauseApp, resolveApps, resumeApp, verifiedApp, withAppLock, type WorkerEnv } from "./ops";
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
    projects = await workspaceProjects(env.gql, env.workspaceId);
  } catch (error) {
    await platform.upsert("runport", { railwayError: errorText(error), updatedAtMs: now });
    return;
  }
  const facts: Record<string, unknown> = { railwayError: null, updatedAtMs: now };
  const cost = await (async () => {
    try {
      const period = await billingPeriod(env.gql, env.workspaceId);
      const byProject = await costByProject(env.gql, env.workspaceId, period);
      Object.assign(facts, { accountTotal: String(period.accountTotal), periodStart: period.start, periodEnd: period.end, costError: null });
      return byProject;
    } catch (error) {
      facts.costError = errorText(error);
      return null;
    }
  })();
  try {
    const backup = await lastBackup(env.gql, projects);
    Object.assign(facts, { backupOk: backup ? (backup.ok ? "1" : "0") : null, backupAt: backup?.at ?? null, backupError: null });
  } catch (error) {
    facts.backupError = errorText(error);
  }
  facts.mailUp = await platformServiceUp(env.gql, projects, "mail-gateway").then((up) => (up === null ? null : up ? "1" : "0"), () => null);

  const apps = await resolveApps(env, projects);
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

/** Handles queued requests, oldest first. Returns how many it handled. */
export async function handleRequests(env: WorkerEnv): Promise<number> {
  const table = rows(env.dash, "requests");
  const queued = await table.list([q.equal("state", ["queued"]), q.asc("createdAtMs"), q.limit(5)]);
  for (const r of queued) {
    const row = r as unknown as RequestRow;
    // Claim the request in the private project first: only one worker instance runs it.
    if (!(await rows(env.ops, "request_claims").create(row.$id, { claimedAtMs: String(Date.now()) }))) continue;
    const verdict = await checkRequest(row, {
      privateKeyPem: env.requestKey,
      verifyJwt: jwtChecker(env),
      useProof: (id) => rows(env.ops, "used_proofs").create(id, { usedAtMs: String(Date.now()) }),
      owners: env.owners,
      now: Date.now(),
    });
    // The sealed proof is wiped whatever the verdict; it also works only once.
    await table.update(row.$id, { sealed: null, state: verdict.ok ? "running" : "refused", error: verdict.ok ? null : verdict.reason, updatedAtMs: String(Date.now()) });
    if (!verdict.ok) continue;
    const ask = verdict.request;
    const set = (data: Record<string, unknown>) => table.update(row.$id, { ...data, updatedAtMs: String(Date.now()) });
    try {
      const app = await verifiedApp(env, ask.slug);
      await withAppLock(env, app.pins.slug, async () => {
        if (ask.action === "pause") await pauseApp(env, app);
        else if (ask.action === "resume") await resumeApp(env, app);
        else throw new SafeError("Unknown action.");
      });
      await set({ state: "done" });
    } catch (error) {
      await set({ state: "failed", error: safeMessage(error) });
    }
    await refreshStatus(env).catch(() => {});
  }
  return queued.length;
}
