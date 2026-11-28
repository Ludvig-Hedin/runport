// Fills the trusted app list (in the private ops Appwrite project, which the
// public dashboard cannot open) from one app registry file. For each app it
// pins the ids the worker may act on (Railway workspace, project, environment
// and service, and the Appwrite project id), checked against the app folder's
// own Railway link and Railway's API. It never touches the apps' own Appwrite
// projects. With shareAnalytics it lets the dashboard's view-only stats
// account see each app's analytics site (production only).
//
// Used by deploy-dashboard.ts, which passes the registry file to read: the
// Mac's real registry for production, a fixture-only one for the testbed.
import { websiteId } from "./analytics";
import { config } from "./config";
import { readSecret } from "./keychain";
import { railwayApi } from "./railway-api";
import { type AppRecord, loadRegistry } from "./registry";
import { isValidSlug, RESERVED_SLUGS } from "./slug";

export type SyncOptions = { workspaceId: string; registryFile: string; shareAnalytics: boolean };
type Pinned = { slug: string; name: string; repoUrl: string | null; git: string; workspaceId: string; railwayProjectId: string; environmentId: string; serviceId: string; appwriteProjectId: string; analyticsSiteId: string | null };

const endpoint = () => config.endpoint.replace(/\/+$/, "");

/** Console calls as the owner, from this Mac only. Errors carry only status codes. */
export async function consoleSession() {
  const res = await fetch(`${endpoint()}/account/sessions/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Appwrite-Project": "console" },
    body: JSON.stringify({ email: await readSecret("appwrite-owner-email"), password: await readSecret("appwrite-owner-password") }),
  });
  if (!res.ok) throw new Error(`Appwrite console sign-in failed (${res.status}).`);
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const r = await fetch(`${endpoint()}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Appwrite-Project": "console", Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw Object.assign(new Error(`Appwrite ${method} ${path.split("?")[0]} answered ${r.status}.`), { status: r.status });
    return (r.status === 204 ? undefined : await r.json()) as T;
  };
  return { call, close: () => call("DELETE", "/account/sessions/current").catch(() => {}) };
}

async function railwayLink(app: AppRecord): Promise<{ id: string; name: string; environmentId: string; serviceId: string }> {
  const proc = Bun.spawn(["railway", "status", "--json"], { cwd: app.folder, stdout: "pipe", stderr: "ignore" });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`${app.slug}: its folder has no Railway link.`);
  const s = JSON.parse(out) as { id: string; name: string; environments: { edges: { node: { id: string; name: string } }[] }; services: { edges: { node: { id: string; name: string } }[] } };
  const environmentId = s.environments.edges.find((e) => e.node.name === "production")?.node.id;
  const serviceId = s.services.edges.find((e) => e.node.name === "web")?.node.id;
  if (s.name !== `${app.slug}-app` || !environmentId || !serviceId) throw new Error(`${app.slug}: its folder is linked to the wrong Railway project.`);
  return { id: s.id, name: s.name, environmentId, serviceId };
}

/** Lets the dashboard's view-only account see the app's site, through the shared team. */
async function shareAnalytics(slug: string): Promise<string | null> {
  const base = "https://analytics.runport.app";
  const teamId = await readSecret("analytics-sites-team-id");
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "runport-provisioner", password: await readSecret("analytics-provisioner-password") }),
  });
  if (!login.ok) throw new Error(`Analytics sign-in failed (${login.status}).`);
  const { token } = (await login.json()) as { token: string };
  const h = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const id = websiteId(slug);
  const site = await fetch(`${base}/api/websites/${id}`, { headers: h });
  if (site.status === 404 || site.status === 401) return null;
  if (!site.ok) throw new Error(`Analytics lookup for ${slug} failed (${site.status}).`);
  const body = (await site.json()) as { teamId: string | null } | null;
  if (!body) return null;
  if (body.teamId !== teamId) {
    const moved = await fetch(`${base}/api/websites/${id}/transfer`, { method: "POST", headers: h, body: JSON.stringify({ teamId }) });
    if (!moved.ok) throw new Error(`Could not share ${slug}'s analytics with the dashboard (${moved.status}).`);
    const still = await fetch(`${base}/api/websites/${id}`, { headers: h });
    if (!still.ok) throw new Error(`The provisioner lost access to ${slug}'s analytics site.`);
  }
  return id;
}

/** Writes the pinned rows and returns the key map for RUNPORT_APP_KEYS. */
export async function syncDashboard(opts: SyncOptions, opsKey: string, opsProjectId: string): Promise<{ synced: string[] }> {
  const apps = (await loadRegistry(opts.registryFile)).apps.filter((a) => !a.setupPending && isValidSlug(a.slug) && a.createdByPlatform);

  const pinned: Pinned[] = [];
  for (const app of apps) {
    const link = await railwayLink(app);
    // Only this app's own project, by id: the workspace is never listed.
    const project = (await railwayApi<{ project: { name: string; workspaceId: string } | null }>(
      "query($id: String!) { project(id: $id) { name workspaceId } }",
      { id: link.id },
    ).catch(() => ({ project: null }))).project;
    if (!project || project.workspaceId !== opts.workspaceId || project.name !== `${app.slug}-app`) throw new Error(`${app.slug}: its Railway project is not in the Runport workspace.`);
    if (RESERVED_SLUGS.has(app.projectId)) throw new Error(`${app.slug}: its Appwrite id is reserved for the platform.`);
    pinned.push({
      slug: app.slug, name: app.name, repoUrl: app.repoUrl, git: app.git,
      workspaceId: opts.workspaceId, railwayProjectId: link.id, environmentId: link.environmentId, serviceId: link.serviceId,
      appwriteProjectId: app.projectId, analyticsSiteId: null,
    });
  }
  for (const key of ["slug", "railwayProjectId", "appwriteProjectId"] as const) {
    const values = pinned.map((p) => p[key]);
    const dup = values.find((v, i) => values.indexOf(v) !== i);
    if (dup) throw new Error(`Two apps share ${key} "${dup}". Fix the app list first; nothing was synced.`);
  }

  if (opts.shareAnalytics) for (const p of pinned) p.analyticsSiteId = await shareAnalytics(p.slug);

  // The private ops project's table: one row per pinned app, row id = slug.
  // Only the worker and this Mac can open it. Stale rows go.
  const db = (method: string, path: string, body?: unknown) =>
    fetch(`${endpoint()}/tablesdb/main/tables/apps${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Appwrite-Project": opsProjectId, "X-Appwrite-Key": opsKey },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => {
      if (!r.ok && r.status !== 404) throw new Error(`Ops table ${method} answered ${r.status}.`);
      return r.status === 204 || !r.ok ? null : r.json();
    });
  const rows = (await db("GET", `/rows?queries[]=${encodeURIComponent(JSON.stringify({ method: "limit", values: [500] }))}`)) as { rows: { $id: string }[] };
  for (const p of pinned) await db("PUT", `/rows/${p.slug}`, { data: p });
  for (const r of rows.rows) if (!pinned.some((p) => p.slug === r.$id)) await db("DELETE", `/rows/${r.$id}`);
  return { synced: pinned.map((p) => p.slug) };
}
