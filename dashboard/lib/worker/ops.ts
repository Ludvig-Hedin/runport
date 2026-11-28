import { createHash, randomUUID } from "node:crypto";
import { AppwriteHttpError, type AppwriteApi, appwriteApi } from "../ops/appwrite-rest";
import { type BackupStore, countsOf, runBackup, snapshot, Unsupported, verifyBackup } from "../ops/backup";
import { type DeleteDeps, type DeleteRecord, type DeleteStore, isActive, type SavedKey } from "../ops/delete-flow";
import { SafeError } from "../ops/errors";
import { type Gql, deployments, hostingStatus, type HostingStatus, type Pins, resumeHosting, stopHosting } from "../ops/hosting";
import { checkPins, duplicateSlugs } from "../ops/pins";
import { deleteRailwayProject, PLATFORM_PROJECTS, type RailwayProject, workspaceProjects } from "./railway";
import { rows } from "./rows";

// The worker's actions on apps. Everything here runs only in the private
// worker service: it holds the Railway token, the per-app keys and the key to
// the private "runport-ops" Appwrite project (pins, delete records, backups).

export type WorkerEnv = {
  endpoint: string;
  workspaceId: string;
  owners: string;
  gql: Gql;
  /** The public dashboard's project: requests in, status out. */
  dash: AppwriteApi;
  /** The private ops project: pins, delete records, leases, pause records, backups. */
  ops: AppwriteApi;
  appKeys: Record<string, { read: string; write: string }>;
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
  extras: string[];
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
      const { problem, project, extras } = checkPins(pins, all, env.workspaceId, duplicates);
      if (problem || !project || PLATFORM_PROJECTS.has(project.name)) return { pins, problem: problem ?? "Not an app.", extras, url: null, status: "unverified", lastDeployAt: null };
      const domains = project.instances.find((i) => i.serviceId === pins.serviceId && i.environmentId === pins.environmentId)?.domains ?? [];
      const host = domains.find((d) => !d.endsWith(".up.railway.app")) ?? domains[0];
      const list = await deployments(env.gql, toPins(pins));
      return { pins, problem: null, extras, url: host ? `https://${host}` : null, status: hostingStatus(list), lastDeployAt: list[0]?.createdAt ?? null };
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

function appApis(env: WorkerEnv, pins: AppPins) {
  const k = env.appKeys[pins.slug];
  if (!k) return null;
  return { read: appwriteApi(env.endpoint, pins.appwriteProjectId, k.read), write: appwriteApi(env.endpoint, pins.appwriteProjectId, k.write) };
}

const NO_KEYS = "Its backup access is not set up yet; the dashboard setup on your Mac does that.";

// --- Backups and records in the ops project ----------------------------------

export const BACKUP_BUCKET = "app-backups";

export function backupStore(env: WorkerEnv): BackupStore {
  return {
    async put(fileId, name, bytes) {
      await env.ops.upload(BACKUP_BUCKET, fileId, name, bytes);
    },
    get: (fileId) => env.ops.download(BACKUP_BUCKET, fileId),
  };
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

export function deleteStore(env: WorkerEnv, name: string): DeleteStore {
  const table = rows(env.ops, "deletions");
  const toRow = (r: Partial<DeleteRecord>) => {
    const row: Record<string, unknown> = {};
    if (r.slug) row.slug = r.slug;
    if (r.state) row.state = r.state;
    if (r.gen !== undefined) row.gen = String(r.gen);
    if (r.leaseUntil !== undefined) row.leaseUntil = String(r.leaseUntil);
    if ("owner" in r) row.owner = r.owner ?? null;
    if ("prevStatus" in r) row.prevStatus = r.prevStatus ?? null;
    if ("frozenServices" in r) row.frozenServices = r.frozenServices ?? null;
    // Key ids, names, scopes and expiry only. Never a key's secret.
    if ("savedKeys" in r) row.savedKeys = r.savedKeys ? JSON.stringify(r.savedKeys.map(({ id, name: n, scopes, expire }) => ({ id, name: n, scopes, expire }))) : null;
    if ("manifestId" in r) row.manifestId = r.manifestId ?? null;
    if ("manifestSha" in r) row.manifestSha = r.manifestSha ?? null;
    if ("backupName" in r) row.backup = r.backupName || "pending";
    if ("counts" in r) row.counts = JSON.stringify(r.counts ?? {});
    if ("error" in r) row.error = r.error ? r.error.slice(0, 500) : null;
    if (r.updatedAt) row.updatedAtMs = String(r.updatedAt);
    return row;
  };
  return {
    create: (record) => table.create(record.key, { name, backup: "pending", counts: "{}", ...toRow(record) }),
    async get(key) {
      const r = await table.get(key);
      if (!r) return null;
      return {
        key,
        slug: String(r.slug),
        state: (str(r.state) ?? "done") as DeleteRecord["state"],
        gen: Number(r.gen ?? 0) || 0,
        owner: str(r.owner) ?? "",
        leaseUntil: Number(r.leaseUntil ?? 0) || 0,
        prevStatus: str(r.prevStatus),
        frozenServices: str(r.frozenServices),
        savedKeys: r.savedKeys ? (JSON.parse(String(r.savedKeys)) as SavedKey[]) : undefined,
        manifestId: str(r.manifestId),
        manifestSha: str(r.manifestSha),
        backupName: str(r.backup) === "pending" ? undefined : str(r.backup),
        counts: r.counts && String(r.counts) !== "{}" ? JSON.parse(String(r.counts)) : undefined,
        error: str(r.error),
        updatedAt: Number(r.updatedAtMs ?? 0) || Date.parse(String(r.$updatedAt)),
      };
    },
    update: async (key, patch) => void (await table.update(key, toRow(patch))),
    claim: (key, gen) => rows(env.ops, "delete_leases").create(`${createHash("sha256").update(key).digest("hex").slice(0, 24)}-${gen}`, { recordKey: key, gen: String(gen) }),
  };
}

export async function deleteRecordFor(env: WorkerEnv, app: WorkerApp): Promise<DeleteRecord | null> {
  return deleteStore(env, app.pins.name).get(app.pins.railwayProjectId);
}

// --- Pause and resume ----------------------------------------------------------

async function rememberPaused(env: WorkerEnv, slug: string, deploymentId: string | null): Promise<void> {
  await rows(env.ops, "app_state").upsert(slug, { slug, pausedDeploymentId: deploymentId, pausedAt: new Date().toISOString() });
}

export async function pauseApp(env: WorkerEnv, app: WorkerApp, drainMs = 0): Promise<void> {
  const stopped = await stopHosting(env.gql, toPins(app.pins), { drainMs });
  if (stopped) await rememberPaused(env, app.pins.slug, stopped.id);
}

async function startAgain(env: WorkerEnv, app: WorkerApp): Promise<void> {
  const row = await rows(env.ops, "app_state").get(app.pins.slug);
  await resumeHosting(env.gql, toPins(app.pins), (row?.pausedDeploymentId as string | null) ?? null);
  await rememberPaused(env, app.pins.slug, null);
}

/** Resume from the button: refused while a delete is in progress or stuck. */
export async function resumeApp(env: WorkerEnv, app: WorkerApp): Promise<void> {
  const record = await deleteRecordFor(env, app);
  if (record && isActive(record.state)) throw new SafeError("A delete of this app is in progress or needs a check, so it stays stopped.");
  await startAgain(env, app);
}

// --- Inventory and delete ------------------------------------------------------

export type Inventory = ReturnType<typeof countsOf> & { blocked: string | null };

export async function inventory(env: WorkerEnv, app: WorkerApp): Promise<Inventory> {
  const none = { users: 0, tables: 0, rows: 0, files: 0, bytes: 0 };
  const apis = appApis(env, app.pins);
  if (!apis) return { ...none, blocked: NO_KEYS };
  const record = await deleteRecordFor(env, app);
  if (record && isActive(record.state) && record.counts) return { ...record.counts, blocked: null };
  if (app.extras.length) return { ...none, blocked: `It also has ${app.extras.join(", ")}, which the backup cannot keep.` };
  try {
    return { ...countsOf(await snapshot(apis.read)), blocked: null };
  } catch (error) {
    if (error instanceof Unsupported) return { ...none, blocked: error.message };
    throw error;
  }
}

const DASHBOARD_KEYS = new Set(["runport-dashboard-read", "runport-dashboard-write"]);
const SERVICES = ["account", "users", "teams", "tablesdb", "databases", "storage", "functions", "messaging", "graphql"];
const DRAIN_MS = 15_000;
type ProjectInfo = { services: { $id: string; enabled: boolean }[] };
type KeyList = { keys: { $id: string; name: string; scopes: string[]; expire: string | null }[] };

export function deleteDeps(env: WorkerEnv, app: WorkerApp): DeleteDeps {
  const apis = appApis(env, app.pins);
  if (!apis) throw new SafeError(NO_KEYS);
  const { read, write } = apis;
  const store = backupStore(env);
  const source = { appwriteProjectId: app.pins.appwriteProjectId, railwayProjectId: app.pins.railwayProjectId };
  const setServices = async (ids: string[], enabled: boolean) => {
    for (const s of ids.filter((id) => SERVICES.includes(id))) await write.send("PATCH", `/project/services/${s}`, { enabled });
  };
  const putKey = (k: SavedKey, expire: string | null) => write.send("PUT", `/project/keys/${k.id}`, { name: k.name, scopes: k.scopes, expire });
  return {
    store: deleteStore(env, app.pins.name),
    now: () => Date.now(),
    newOwner: () => randomUUID(),
    source,
    async preflight() {
      if (app.extras.length) throw new Unsupported(`It also has ${app.extras.join(", ")}, which the backup cannot keep.`);
      await snapshot(read);
    },
    currentStatus: async () => app.status,
    stopHosting: () => pauseApp(env, app, DRAIN_MS),
    restartHosting: () => startAgain(env, app),
    async readServices() {
      const project = await read.get<ProjectInfo>("/project");
      return JSON.stringify(project.services.filter((s) => SERVICES.includes(s.$id) && s.enabled).map((s) => s.$id));
    },
    freezeWrites: (saved) => setServices(JSON.parse(saved) as string[], false),
    unfreezeWrites: (saved) => setServices(JSON.parse(saved) as string[], true),
    async readKeys() {
      const list = await write.get<KeyList>("/project/keys");
      return list.keys.filter((k) => !DASHBOARD_KEYS.has(k.name)).map((k) => ({ id: k.$id, name: k.name, scopes: k.scopes, expire: k.expire }));
    },
    async expireKeys(keys) {
      // Server keys skip Appwrite's service switches, so they are expired instead.
      const past = new Date(Date.now() - 60_000).toISOString();
      for (const k of keys) await putKey(k, past);
    },
    async restoreKeys(keys) {
      for (const k of keys) await putKey(k, k.expire);
    },
    backup: (onProgress) => runBackup(read, store, () => randomUUID().replace(/-/g, "").slice(0, 32), source, onProgress),
    async verify(manifestId, manifestSha, expected, onProgress) {
      await verifyBackup(store, manifestId, manifestSha, { expected, source, onProgress });
    },
    async deleteData() {
      await write.send("DELETE", "/project").catch((error) => {
        if (error instanceof AppwriteHttpError && (error.status === 404 || error.type === "project_not_found")) return;
        throw error;
      });
    },
    async recheckHosting() {
      const now = await workspaceProjects(env.gql, env.workspaceId);
      const result = checkPins(app.pins, now, env.workspaceId, new Set());
      if (result.problem || result.extras.length) {
        throw new SafeError(`The app's Railway project changed during the delete${result.extras.length ? ` (${result.extras.join(", ")})` : ""}. Its hosting was not removed.`);
      }
    },
    deleteHosting: () => deleteRailwayProject(env.gql, env.workspaceId, app.pins.railwayProjectId),
    async forget() {
      await rows(env.ops, "apps").remove(app.pins.slug);
      await rows(env.ops, "app_state").remove(app.pins.slug);
      await rows(env.dash, "app_status").remove(app.pins.slug);
    },
  };
}
