import { createHash, randomBytes } from "node:crypto";
import { type AppwriteApi } from "../ops/appwrite-rest";
import { SafeError } from "../ops/errors";
import { type Gql, deployments, hostingStatus, type HostingStatus, isServing, type Pins, resumeHosting, stopHosting, waitUntilServing } from "../ops/hosting";
import { checkPins, duplicateSlugs } from "../ops/pins";
import { PLATFORM_PROJECTS, type RailwayProject } from "./railway";
import { type Row, rows } from "./rows";
import type { RailwaySource } from "./source";

// The worker's actions on apps: status, pause and resume. It runs only in the
// private worker service, which holds the Railway token and the key to the
// private "runport-ops" project (pins, pause records, locks, used proofs).
// Delete is not part of this release.

export type WorkerEnv = {
  endpoint: string;
  workspaceId: string;
  owners: string;
  gql: Gql;
  /** Railway facts: the whole workspace in production, only the fixture in a testbed. */
  source: RailwaySource;
  /** The public dashboard's project: requests in, status out. */
  dash: AppwriteApi;
  /** The private ops project. */
  ops: AppwriteApi;
  /** Private key that opens sealed owner requests. */
  requestKey: string;
};

export type AppPins = {
  slug: string; name: string; repoUrl: string | null; workspaceId: string;
  railwayProjectId: string; environmentId: string; serviceId: string; appwriteProjectId: string; analyticsSiteId: string | null;
};

export type WorkerApp = {
  pins: AppPins;
  problem: string | null;
  url: string | null;
  status: HostingStatus | "unverified";
  lastDeployAt: string | null;
};

const REQUIRED = ["workspaceId", "railwayProjectId", "environmentId", "serviceId", "appwriteProjectId"] as const;

export async function loadPins(env: WorkerEnv): Promise<AppPins[]> {
  const list = await rows(env.ops, "apps").list();
  return list
    .filter((r) => r.$id === r.slug && REQUIRED.every((k) => typeof r[k] === "string" && r[k]))
    .map((r) => ({
      slug: String(r.slug), name: String(r.name), repoUrl: (r.repoUrl as string | null) ?? null, workspaceId: String(r.workspaceId),
      railwayProjectId: String(r.railwayProjectId), environmentId: String(r.environmentId), serviceId: String(r.serviceId),
      appwriteProjectId: String(r.appwriteProjectId), analyticsSiteId: (r.analyticsSiteId as string | null) ?? null,
    }));
}

export const toPins = (a: AppPins): Pins => ({ projectId: a.railwayProjectId, environmentId: a.environmentId, serviceId: a.serviceId });

/** Pause records, by slug: an app with one was paused by the dashboard and not yet running again. */
async function pauseRecords(env: WorkerEnv): Promise<Map<string, Row>> {
  return new Map((await rows(env.ops, "app_state").list()).map((r) => [r.$id, r]));
}

/**
 * The status shown for an app. A paused app stays "paused" (with Resume)
 * even when a newer deploy failed or was cancelled while it was paused.
 */
export function shownStatus(hosting: HostingStatus, pausedRecord: boolean): HostingStatus {
  if (pausedRecord && (hosting === "down" || hosting === "paused" || hosting === "unknown")) return "paused";
  return hosting;
}

export async function resolveApps(env: WorkerEnv, projects?: RailwayProject[]): Promise<WorkerApp[]> {
  const [pinned, all, paused] = await Promise.all([loadPins(env), projects ?? env.source.projects(), pauseRecords(env)]);
  const duplicates = duplicateSlugs(pinned);
  return Promise.all(
    pinned.map(async (pins): Promise<WorkerApp> => {
      const { problem, project } = checkPins(pins, all, env.workspaceId, duplicates);
      if (problem || !project || PLATFORM_PROJECTS.has(project.name)) return { pins, problem: problem ?? "Not an app.", url: null, status: "unverified", lastDeployAt: null };
      const domains = project.instances.find((i) => i.serviceId === pins.serviceId && i.environmentId === pins.environmentId)?.domains ?? [];
      const host = domains.find((d) => !d.endsWith(".up.railway.app")) ?? domains[0];
      const list = await deployments(env.gql, toPins(pins));
      return { pins, problem: null, url: host ? `https://${host}` : null, status: shownStatus(hostingStatus(list), paused.has(pins.slug)), lastDeployAt: list[0]?.createdAt ?? null };
    }),
  );
}

/** A verified app by slug, or a SafeError: the worker never acts on anything else. */
export async function verifiedApp(env: WorkerEnv, slug: string): Promise<WorkerApp> {
  const app = (await resolveApps(env)).find((a) => a.pins.slug === slug);
  if (!app) throw new SafeError("That is not a Runport app on the dashboard's list.");
  if (app.problem) throw new SafeError(`That app needs a check: ${app.problem}`);
  return app;
}

// --- One action per app at a time ----------------------------------------------

/** A lock lives this long unless its holder renews it; holders renew every RENEW_MS. */
export const LOCK_MS = 2 * 60 * 1000;
const RENEW_MS = 20 * 1000;
const BUSY = "Another action on this app is still running. Try again in a moment.";

/** True while some worker holds a live lock on the app. */
export async function lockHeld(env: WorkerEnv, slug: string): Promise<boolean> {
  const held = await rows(env.ops, "app_locks").get(slug);
  return !!held && Number(held.until) > Date.now();
}

/**
 * Runs `fn` while holding the app's lock row in the ops project.
 * - Taking it: creating the row is atomic, so only one worker gets it.
 * - Renewing: every 20 s while `fn` runs, so it never expires mid-action.
 * - Taking over an expired lock: only the worker that atomically creates the
 *   takeover row for that exact lock holder may clear it, so two workers can
 *   never both take over.
 * - Releasing: only if the row still names this holder (never someone else's).
 */
export async function withAppLock<T>(env: WorkerEnv, slug: string, fn: () => Promise<T>): Promise<T> {
  const locks = rows(env.ops, "app_locks");
  const owner = randomBytes(8).toString("hex");
  const until = () => String(Date.now() + LOCK_MS);
  const take = () => locks.create(slug, { slug, owner, until: until() });
  let takeover: string | null = null;
  try {
    if (!(await take())) {
      const held = await locks.get(slug);
      if (held && Number(held.until) > Date.now()) throw new SafeError(BUSY);
      if (held) {
        // One takeover row per expired lock (its holder and expiry): only the
        // worker that atomically creates it may clear that lock. Takeover rows
        // are never deleted by anyone but their creator; if a creator stopped
        // and its row expired, the next worker uses the next numbered row.
        const base = createHash("sha256").update(`${String(held.owner)}|${String(held.until)}`).digest("hex").slice(0, 24);
        for (let k = 0; k < 5 && !takeover; k++) {
          const id = `t-${base}-${k}`;
          if (await locks.create(id, { slug, owner, until: until() })) takeover = id;
          else {
            const other = await locks.get(id);
            if (other && Number(other.until) > Date.now()) throw new SafeError(BUSY);
          }
        }
        if (!takeover) throw new SafeError(BUSY);
        const again = await locks.get(slug);
        if (again && again.owner === held.owner && again.until === held.until) await locks.remove(slug);
      }
      // Taking the lock is one atomic create: even if two workers got this far,
      // only one of them holds it.
      if (!(await take())) throw new SafeError(BUSY);
    }
  } catch (error) {
    if (takeover) await locks.remove(takeover).catch(() => {});
    throw error;
  }
  const renew = setInterval(() => {
    void locks.get(slug).then((cur) => (cur?.owner === owner ? locks.update(slug, { until: until() }) : undefined)).catch(() => {});
  }, RENEW_MS);
  try {
    return await fn();
  } finally {
    clearInterval(renew);
    const cur = await locks.get(slug).catch(() => null);
    if (cur?.owner === owner) await locks.remove(slug).catch(() => {});
    if (takeover) await locks.remove(takeover).catch(() => {});
  }
}

// --- Pause and resume ----------------------------------------------------------

/** Saves the serving deployment before anything is stopped, and again whenever a new one appears. */
export async function pauseApp(env: WorkerEnv, app: WorkerApp): Promise<void> {
  const state = rows(env.ops, "app_state");
  const slug = app.pins.slug;
  const stopped = await stopHosting(env.gql, toPins(app.pins), {
    beforeStop: (serving) => state.upsert(slug, { slug, pausedDeploymentId: serving.id, pausedAt: new Date().toISOString() }).then(() => {}),
  });
  // Nothing was serving (only a build, or already stopped): still mark the app
  // as paused, keeping a deployment saved by an earlier pause.
  if (!stopped && !(await state.get(slug))) await state.upsert(slug, { slug, pausedDeploymentId: null, pausedAt: new Date().toISOString() });
}

/** How long resume waits for the paused version to serve again before reporting. */
const RESUME_WAIT_MS = 4 * 60 * 1000;

/**
 * Starts exactly the paused deployment again. The pause record is cleared
 * only once the new deployment serves; if it fails, the record stays so
 * Resume can be tried again.
 */
export async function resumeApp(env: WorkerEnv, app: WorkerApp): Promise<void> {
  const state = rows(env.ops, "app_state");
  const row = await state.get(app.pins.slug);
  const started = await resumeHosting(env.gql, toPins(app.pins), (row?.pausedDeploymentId as string | null) ?? null);
  if (started.already) {
    await state.remove(app.pins.slug);
    return;
  }
  const result = await waitUntilServing(env.gql, toPins(app.pins), started.id, { timeoutMs: RESUME_WAIT_MS });
  if (result === "failed") throw new SafeError("Railway could not start the paused version. It is still saved, so you can try Resume again.");
  // Still starting after the wait: the status refresh clears the record once it serves.
  if (result === "serving") await state.remove(app.pins.slug);
}

/** Clears pause records of apps that serve again (resumed slowly, or deployed by hand). */
export async function clearServedPauseRecords(env: WorkerEnv, apps: WorkerApp[]): Promise<void> {
  const state = rows(env.ops, "app_state");
  for (const app of apps) {
    if (app.status !== "live" && app.status !== "sleeping") continue;
    if (!(await state.get(app.pins.slug)) || (await lockHeld(env, app.pins.slug))) continue;
    // Re-check on Railway right now, not from the earlier list.
    if ((await deployments(env.gql, toPins(app.pins))).some(isServing)) await state.remove(app.pins.slug);
  }
}
