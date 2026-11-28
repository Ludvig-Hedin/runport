import { type AppwriteApi } from "../ops/appwrite-rest";
import { SafeError } from "../ops/errors";
import { type Gql, deployments, hostingStatus, type HostingStatus, type Pins, resumeHosting, stopHosting } from "../ops/hosting";
import { checkPins, duplicateSlugs } from "../ops/pins";
import { PLATFORM_PROJECTS, type RailwayProject, workspaceProjects } from "./railway";
import { rows } from "./rows";

// The worker's actions on apps: status, pause and resume. It runs only in the
// private worker service, which holds the Railway token and the key to the
// private "runport-ops" project (pins, pause records, locks, used proofs).
// Delete is not part of this release.

export type WorkerEnv = {
  endpoint: string;
  workspaceId: string;
  owners: string;
  gql: Gql;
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

export async function resolveApps(env: WorkerEnv, projects?: RailwayProject[]): Promise<WorkerApp[]> {
  const [pinned, all] = await Promise.all([loadPins(env), projects ?? workspaceProjects(env.gql, env.workspaceId)]);
  const duplicates = duplicateSlugs(pinned);
  return Promise.all(
    pinned.map(async (pins): Promise<WorkerApp> => {
      const { problem, project } = checkPins(pins, all, env.workspaceId, duplicates);
      if (problem || !project || PLATFORM_PROJECTS.has(project.name)) return { pins, problem: problem ?? "Not an app.", url: null, status: "unverified", lastDeployAt: null };
      const domains = project.instances.find((i) => i.serviceId === pins.serviceId && i.environmentId === pins.environmentId)?.domains ?? [];
      const host = domains.find((d) => !d.endsWith(".up.railway.app")) ?? domains[0];
      const list = await deployments(env.gql, toPins(pins));
      return { pins, problem: null, url: host ? `https://${host}` : null, status: hostingStatus(list), lastDeployAt: list[0]?.createdAt ?? null };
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

const LOCK_MS = 5 * 60 * 1000;

/**
 * Runs `fn` while holding the app's lock row in the ops project. Creating a
 * row is atomic, so even two overlapping worker instances (during a redeploy)
 * never act on the same app at once. An expired lock is cleared and retried once.
 */
export async function withAppLock<T>(env: WorkerEnv, slug: string, fn: () => Promise<T>): Promise<T> {
  const locks = rows(env.ops, "app_locks");
  const take = () => locks.create(slug, { slug, until: String(Date.now() + LOCK_MS) });
  if (!(await take())) {
    const held = await locks.get(slug);
    if (held && Number(held.until) > Date.now()) throw new SafeError("Another action on this app is still running. Try again in a moment.");
    await locks.remove(slug);
    if (!(await take())) throw new SafeError("Another action on this app is still running. Try again in a moment.");
  }
  try {
    return await fn();
  } finally {
    await locks.remove(slug).catch(() => {});
  }
}

// --- Pause and resume ----------------------------------------------------------

async function rememberPaused(env: WorkerEnv, slug: string, deploymentId: string | null): Promise<void> {
  await rows(env.ops, "app_state").upsert(slug, { slug, pausedDeploymentId: deploymentId, pausedAt: new Date().toISOString() });
}

/** Saves the serving deployment first, then stops everything and waits until Railway confirms. */
export async function pauseApp(env: WorkerEnv, app: WorkerApp): Promise<void> {
  await stopHosting(env.gql, toPins(app.pins), {
    beforeStop: async (serving) => {
      if (serving) await rememberPaused(env, app.pins.slug, serving.id);
    },
  });
}

/** Starts exactly the paused deployment again; re-checks right before the redeploy. */
export async function resumeApp(env: WorkerEnv, app: WorkerApp): Promise<void> {
  const row = await rows(env.ops, "app_state").get(app.pins.slug);
  await resumeHosting(env.gql, toPins(app.pins), (row?.pausedDeploymentId as string | null) ?? null);
  await rememberPaused(env, app.pins.slug, null);
}
