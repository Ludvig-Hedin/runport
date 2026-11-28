import { type AppwriteApi } from "../ops/appwrite-rest";
import { SafeError } from "../ops/errors";
import { type Gql, deployments, hostingStatus, type HostingStatus, isServing, type Pins, resumeHosting, stopHosting, waitUntilServing } from "../ops/hosting";
import { checkPins, duplicateSlugs } from "../ops/pins";
import { PLATFORM_PROJECTS, type RailwayProject } from "./railway";
import { type Row, rows } from "./rows";
import type { Fence } from "./fence";
import type { RailwaySource } from "./source";

// The worker's actions on apps: status, pause and resume. It runs only in the
// private worker service, which holds the Railway token and the key to the
// private "runport-ops" project (pins, pause records, used proofs). Exactly
// one worker process writes (lib/worker/fence.ts), and within it every
// action, and every status write, for one app runs one at a time.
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
  /** This process's generation: checked before every write. */
  fence: Fence;
  /** In-memory state of this one process. */
  runtime: Runtime;
};

export type Runtime = {
  /** Per app: the tail of its queue of work. */
  queues: Map<string, Promise<void>>;
  /** Per app: how many queued or running jobs. */
  busy: Map<string, number>;
  /** Requests this process has taken. */
  taken: Set<string>;
  /** Set once a newer worker generation was found: this process must stop. */
  replaced: boolean;
  /** Tests only: a shorter Resume wait. */
  resumeWaitMs?: number;
};

export const newRuntime = (): Runtime => ({ queues: new Map(), busy: new Map(), taken: new Set(), replaced: false });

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

// --- One app's work at a time ---------------------------------------------------

/**
 * Runs `fn` after everything already queued for the app. Different apps run
 * side by side. Only this process writes (see fence.ts), so this queue is
 * the whole lock: no lock rows, no read-then-write races between workers.
 */
export function forApp<T>(env: WorkerEnv, slug: string, fn: () => Promise<T>): Promise<T> {
  const { queues, busy } = env.runtime;
  busy.set(slug, (busy.get(slug) ?? 0) + 1);
  const run = (queues.get(slug) ?? Promise.resolve()).then(fn);
  const tail = run.then(() => {}, () => {}).finally(() => {
    const left = (busy.get(slug) ?? 1) - 1;
    if (left) busy.set(slug, left);
    else busy.delete(slug);
    if (queues.get(slug) === tail) queues.delete(slug);
  });
  queues.set(slug, tail);
  return run;
}

export const isBusy = (env: WorkerEnv, slug: string) => (env.runtime.busy.get(slug) ?? 0) > 0;

/** Waits until every queued job has finished (tests, shutdown). */
export async function settle(env: WorkerEnv): Promise<void> {
  while (env.runtime.queues.size) await Promise.all(env.runtime.queues.values());
}

// --- Pause and resume ----------------------------------------------------------

/** Saves the serving deployment before anything is stopped, and again whenever a new one appears. */
export async function pauseApp(env: WorkerEnv, app: WorkerApp): Promise<void> {
  const state = rows(env.ops, "app_state");
  const slug = app.pins.slug;
  const save = async (deploymentId: string | null) => {
    await env.fence.check();
    await state.upsert(slug, { slug, pausedDeploymentId: deploymentId, pausedAt: new Date().toISOString() });
  };
  const stopped = await stopHosting(env.gql, toPins(app.pins), { beforeStop: (serving) => save(serving.id) });
  // Nothing was serving (only a build, or already stopped): still mark the app
  // as paused, keeping a deployment saved by an earlier pause.
  if (!stopped && !(await state.get(slug))) await save(null);
}

/** How long resume waits for the paused version to serve again before reporting. */
export const RESUME_WAIT_MS = 4 * 60 * 1000;

/**
 * Starts exactly the paused deployment again. The pause record is cleared
 * only once the new deployment serves; if it fails, the record stays so
 * Resume can be tried again. "starting": it had not served yet when the wait
 * ran out; the status refresh clears the record once it does.
 */
export async function resumeApp(env: WorkerEnv, app: WorkerApp, waitMs = env.runtime.resumeWaitMs ?? RESUME_WAIT_MS): Promise<"serving" | "starting"> {
  const state = rows(env.ops, "app_state");
  const row = await state.get(app.pins.slug);
  const started = await resumeHosting(env.gql, toPins(app.pins), (row?.pausedDeploymentId as string | null) ?? null);
  const result = started.already ? "serving" : await waitUntilServing(env.gql, toPins(app.pins), started.id, { timeoutMs: waitMs });
  if (result === "failed") throw new SafeError("Railway could not start the paused version. It is still saved, so you can try Resume again.");
  if (result === "serving") {
    await env.fence.check();
    await state.remove(app.pins.slug);
  }
  return result;
}

/**
 * Clears the pause record of an app that serves again (resumed slowly, or
 * deployed by hand). Runs in the app's queue, so never during its actions.
 */
export function clearServedPauseRecord(env: WorkerEnv, app: WorkerApp): Promise<void> {
  return forApp(env, app.pins.slug, async () => {
    const state = rows(env.ops, "app_state");
    if (!(await state.get(app.pins.slug))) return;
    if (!(await deployments(env.gql, toPins(app.pins))).some(isServing)) return;
    await env.fence.check();
    await state.remove(app.pins.slug);
  });
}
