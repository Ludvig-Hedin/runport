// Puts Runport's dashboard online at dash.runport.app as two services in its
// own Railway project (so it never touches the runport project's config):
//
//  - web: the public dashboard. It holds only a narrow key for its own
//    Appwrite project (sign-in, its request and status tables). No Railway
//    token and no app keys.
//  - worker: private, no public address, always on. It holds the Railway
//    workspace token, the per-app keys and the key to the private
//    "runport-ops" Appwrite project (pins, delete records, backups). It
//    refreshes status and carries out verified owner requests.
//
// Run: PLATFORM_KEYCHAIN_SERVICE=runport-prod PLATFORM_APPWRITE_ENDPOINT=https://admin.runport.app/v1 bun src/deploy-dashboard.ts [--keys=all|none|slug,slug] [--no-deploy]
//
// Every target is pinned in dashboard/runport.deploy.json and checked before
// anything changes. Secrets come from Keychain runport-prod and go to Railway
// through its API, never through arguments or logs; errors name the step and
// a status code only. The Railway token is read from Keychain
// `worker-railway-token` and set on the worker service only.
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { resolve } from "node:path";
import { AppwriteAdmin } from "./appwrite-admin";
import { config } from "./config";
import { readSecret, writeSecret } from "./keychain";
import { loginSmtp } from "./login-smtp";
import { railwayApi } from "./railway-api";
import { consoleSession, type KeyPair, syncDashboard } from "./sync-dashboard";

const folder = resolve(import.meta.dir, "..", "..", "dashboard");
type DeployPins = {
  workspaceId: string; projectId: string; projectName: string; environmentId: string; serviceId: string; workerServiceId: string; workerServiceName: string;
  appwriteProjectId: string; appwriteProjectName: string; opsProjectId: string; opsProjectName: string; appwriteEndpoint: string; appwriteOrganizationId: string;
  domain: string; port: string;
};
const pins = (await Bun.file(resolve(folder, "runport.deploy.json")).json()) as DeployPins;
for (const k of ["workspaceId", "projectId", "projectName", "environmentId", "serviceId", "workerServiceId", "workerServiceName", "appwriteProjectId", "appwriteProjectName", "opsProjectId", "opsProjectName", "appwriteEndpoint", "appwriteOrganizationId", "domain", "port"] as const) {
  if (!pins[k]) throw new Error(`dashboard/runport.deploy.json is missing ${k}. Nothing was changed.`);
}
const keysArg = process.argv.find((a) => a.startsWith("--keys="))?.slice("--keys=".length) ?? "all";
const mintKeysFor = keysArg === "all" ? ("all" as const) : new Set(keysArg === "none" ? [] : keysArg.split(","));
const keychain = (account: string) => readSecret(account, "runport-prod").catch(() => null);

// 0. Every pinned Railway id, before changing anything.
type Check = { project: { id: string; name: string; workspaceId: string; environments: { edges: { node: { id: string; name: string } }[] }; services: { edges: { node: { id: string; name: string } }[] } } | null };
const p = (await railwayApi<Check>(
  "query($p: String!) { project(id: $p) { id name workspaceId environments { edges { node { id name } } } services { edges { node { id name } } } } }",
  { p: pins.projectId },
)).project;
if (!p || p.name !== pins.projectName || p.workspaceId !== pins.workspaceId) throw new Error("The pinned Railway project does not match. Nothing was changed.");
if (!p.environments.edges.some((e) => e.node.id === pins.environmentId && e.node.name === "production")) throw new Error("The pinned environment does not match. Nothing was changed.");
if (!p.services.edges.some((s) => s.node.id === pins.serviceId && s.node.name === "web")) throw new Error("The pinned web service does not match. Nothing was changed.");
if (!p.services.edges.some((s) => s.node.id === pins.workerServiceId && s.node.name === pins.workerServiceName)) throw new Error("The pinned worker service does not match. Nothing was changed.");
if (!(await keychain("cloudflare-dns-token"))) throw new Error("No Cloudflare DNS token in Keychain runport-prod. Nothing was changed.");
console.log("railway targets checked");

// 0b. The Appwrite installation: the pinned address and organization id.
if (config.endpoint.replace(/\/+$/, "") !== pins.appwriteEndpoint) throw new Error("PLATFORM_APPWRITE_ENDPOINT is not the pinned Appwrite. Nothing was changed.");
const session = await consoleSession();
const consoleCall = session.call;
try {
  const teams = await consoleCall<{ teams: { $id: string }[] }>("GET", "/teams");
  if (!teams.teams.some((t) => t.$id === pins.appwriteOrganizationId)) throw new Error("This Appwrite is not the pinned Runport installation. Nothing was changed.");

  // 1. Two Appwrite projects. Both ids are reserved slugs; an existing one
  // must be ours (its name, and our stored setup key opens our own table)
  // before any setting on it changes.
  const admin = new AppwriteAdmin();
  const FULL = ["users.read", "users.write", "sessions.write", "databases.read", "databases.write", "tables.read", "tables.write", "columns.read", "columns.write", "indexes.read", "indexes.write", "rows.read", "rows.write", "buckets.read", "buckets.write", "files.read", "files.write"];
  const makeKey = (project: string, name: string, scopes: string[]) =>
    consoleCall<{ secret: string }>("POST", `/projects/${project}/keys`, { keyId: "unique()", name, scopes, expire: null }).then((k) => k.secret);
  const ensureProject = async (id: string, name: string, keychainItem: string, ownTable: string) => {
    const existing = await admin.getProject(id);
    let setupKey = await keychain(keychainItem);
    if (existing) {
      if (existing.name !== name || !setupKey) throw new Error(`An Appwrite project called ${id} exists but is not ours. Nothing was changed.`);
      const own = await fetch(`${config.endpoint}/tablesdb/main/tables/${ownTable}`, { headers: { "X-Appwrite-Project": id, "X-Appwrite-Key": setupKey } });
      // A first run of the split has no table yet: the database must then be ours and reachable.
      const db = own.ok ? own : await fetch(`${config.endpoint}/tablesdb/main`, { headers: { "X-Appwrite-Project": id, "X-Appwrite-Key": setupKey } });
      if (!db.ok && db.status !== 404) throw new Error(`Our stored key does not open ${id}. Nothing was changed.`);
    } else {
      await admin.createProject(id, name);
      setupKey = await makeKey(id, `${id}-setup`, FULL);
      await writeSecret(keychainItem, setupKey, "runport-prod");
    }
    // Tables (and for ops the backup bucket), with the setup key, on this Mac only.
    const setup = Bun.spawn(["bun", "run", "setup"], {
      cwd: folder,
      env: { ...process.env, APPWRITE_ENDPOINT: config.endpoint, APPWRITE_PROJECT_ID: id, APPWRITE_API_KEY: setupKey!, SETUP_SCHEMA: id === pins.opsProjectId ? "ops" : "dashboard" },
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await setup.exited) !== 0) throw new Error(`Table setup for ${id} failed.`);
    return setupKey!;
  };
  await ensureProject(pins.appwriteProjectId, pins.appwriteProjectName, "dashboard-appwrite-key", "requests");
  const opsKey = await ensureProject(pins.opsProjectId, pins.opsProjectName, "ops-appwrite-key", "deletions");

  // Narrow runtime keys, made once and kept in the Keychain.
  //  - the public dashboard: sign-in codes and its own rows; no users.*, so it cannot make sessions or JWTs.
  //  - the worker, on the dashboard project: rows only (requests and status).
  const runtimeKey = async (item: string, project: string, name: string, scopes: string[]) => {
    const have = await keychain(item);
    if (have) return have;
    const made = await makeKey(project, name, scopes);
    await writeSecret(item, made, "runport-prod");
    return made;
  };
  const dashboardKey = await runtimeKey("dashboard-runtime-key", pins.appwriteProjectId, "dashboard-runtime", ["sessions.write", "rows.read", "rows.write"]);
  const workerDashKey = await runtimeKey("dashboard-worker-key", pins.appwriteProjectId, "dashboard-worker", ["rows.read", "rows.write"]);
  // The old broad key ran in the public service. Replace it with a setup key
  // that lives only in this Mac's Keychain, then delete the old one.
  const keys = await consoleCall<{ keys: { $id: string; name: string }[] }>("GET", `/projects/${pins.appwriteProjectId}/keys`);
  const old = keys.keys.filter((k) => k.name === "dashboard-online");
  if (old.length) {
    await writeSecret("dashboard-appwrite-key", await makeKey(pins.appwriteProjectId, "dashboard-setup", FULL), "runport-prod");
    for (const k of old) await consoleCall("DELETE", `/projects/${pins.appwriteProjectId}/keys/${k.$id}`);
  }

  await admin.addWebPlatform(pins.appwriteProjectId, pins.domain).catch(() => {});
  // Login codes go through the gateway's dedicated login identity.
  await admin.setProjectSmtp(pins.appwriteProjectId, loginSmtp(pins.appwriteProjectId, "Runport", await readSecret("mail-master-key", "runport-prod"), config.mailDomain));

  // 2. Only email codes may sign in, and at most one account (the owner's).
  // Appwrite checks that cap before its public code endpoint creates anyone or
  // sends anything, so no stranger can get a code or an account.
  for (const method of ["email-password", "magic-url", "anonymous", "invites", "phone"]) {
    await consoleCall("PATCH", `/projects/${pins.appwriteProjectId}/auth/${method}`, { enabled: false });
  }
  const users = await fetch(`${config.endpoint}/users?queries[]=${encodeURIComponent(JSON.stringify({ method: "limit", values: [1] }))}`, {
    headers: { "X-Appwrite-Project": pins.appwriteProjectId, "X-Appwrite-Key": (await keychain("dashboard-appwrite-key"))! },
  }).then((r) => (r.ok ? (r.json() as Promise<{ total: number }>) : Promise.reject(new Error(`Could not count dashboard accounts (${r.status}).`))));
  if (users.total > 1) throw new Error("The dashboard has more than one account. Remove the extra ones first.");
  await consoleCall("PATCH", `/projects/${pins.appwriteProjectId}/auth/limit`, { total: 1 });
  console.log("appwrite projects ready");

  // 3. The trusted app list (in the ops project) and the per-app keys.
  type Vars = { variables: Record<string, string> };
  const varsOf = async (serviceId: string) =>
    (await railwayApi<Vars>("query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }", { p: pins.projectId, e: pins.environmentId, s: serviceId })).variables;
  const workerNow = await varsOf(pins.workerServiceId);
  const webNow = await varsOf(pins.serviceId);
  let existingKeys: Record<string, KeyPair> = {};
  try {
    existingKeys = JSON.parse(workerNow.RUNPORT_APP_KEYS ?? webNow.RUNPORT_APP_KEYS ?? "{}");
  } catch {
    existingKeys = {};
  }
  const sync = await syncDashboard({ workspaceId: pins.workspaceId, mintKeysFor, existingKeys, extraRegistry: process.env.DASHBOARD_EXTRA_REGISTRY }, opsKey, pins.opsProjectId);
  console.log(`apps pinned: ${sync.synced.join(", ") || "none"}${sync.withoutKeys.length ? ` (no keys yet: ${sync.withoutKeys.join(", ")})` : ""}`);

  // Sealed requests: the worker's private key (Keychain worker-request-key,
  // worker service only) and its public key (web service).
  let requestKey = await keychain("worker-request-key");
  if (!requestKey) {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
    requestKey = Buffer.from(pem).toString("base64");
    await writeSecret("worker-request-key", requestKey, "runport-prod");
  }
  const publicKey = Buffer.from(createPublicKey(Buffer.from(requestKey, "base64").toString("utf8")).export({ type: "spki", format: "pem" }) as string).toString("base64");

  // 4. Settings, through the API. Then remove anything the public service
  // must no longer hold.
  const owners = await readSecret("owner-email", "runport-prod");
  const railwayToken = await keychain("worker-railway-token");
  if (!railwayToken) console.warn("No worker-railway-token in the Keychain: the worker cannot reach Railway yet.");
  const setVars = (serviceId: string, variables: Record<string, string>) =>
    railwayApi("mutation($i: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $i) }", { i: { projectId: pins.projectId, environmentId: pins.environmentId, serviceId, variables, skipDeploys: true } });
  const dropVars = async (serviceId: string, now: Record<string, string>, names: string[]) => {
    for (const name of names.filter((n) => n in now)) {
      await railwayApi("mutation($i: VariableDeleteInput!) { variableDelete(input: $i) }", { i: { projectId: pins.projectId, environmentId: pins.environmentId, serviceId, name } });
    }
  };
  await setVars(pins.serviceId, {
    APPWRITE_ENDPOINT: config.endpoint,
    APPWRITE_PROJECT_ID: pins.appwriteProjectId,
    APPWRITE_API_KEY: dashboardKey,
    APP_URL: `https://${pins.domain}`,
    PORT: pins.port,
    NEXT_TELEMETRY_DISABLED: "1",
    DASHBOARD_OWNER_EMAILS: owners,
    ANALYTICS_URL: "https://analytics.runport.app",
    ANALYTICS_USERNAME: "runport-dashboard",
    ANALYTICS_PASSWORD: await readSecret("analytics-dashboard-password", "runport-prod"),
    WORKER_PUBLIC_KEY: publicKey,
  });
  await dropVars(pins.serviceId, webNow, ["RAILWAY_API_TOKEN", "RAILWAY_WORKSPACE_ID", "RUNPORT_APP_KEYS", "APPWRITE_CONSOLE_EMAIL", "APPWRITE_CONSOLE_PASSWORD", "ANALYTICS_ADMIN_PASSWORD"]);
  await setVars(pins.workerServiceId, {
    APPWRITE_ENDPOINT: config.endpoint,
    DASHBOARD_PROJECT_ID: pins.appwriteProjectId,
    DASHBOARD_WORKER_KEY: workerDashKey,
    OPS_PROJECT_ID: pins.opsProjectId,
    OPS_KEY: opsKey,
    RAILWAY_WORKSPACE_ID: pins.workspaceId,
    DASHBOARD_OWNER_EMAILS: owners,
    RUNPORT_APP_KEYS: JSON.stringify(sync.keys),
    WORKER_REQUEST_KEY: requestKey,
    NEXT_TELEMETRY_DISABLED: "1",
    ...(railwayToken ? { RAILWAY_API_TOKEN: railwayToken } : {}),
  });
  // Service settings: the web app sleeps when idle; the worker is always on,
  // skips the web build and has no public address.
  await railwayApi("mutation($s: String!, $e: String!, $i: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $i) }", { s: pins.serviceId, e: pins.environmentId, i: { sleepApplication: true } });
  await railwayApi("mutation($s: String!, $e: String!, $i: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $i) }", {
    s: pins.workerServiceId, e: pins.environmentId, i: { sleepApplication: false, buildCommand: "echo worker-needs-no-build", startCommand: "bun worker/main.ts", restartPolicyType: "ALWAYS" },
  });
  const workerDomains = await railwayApi<{ serviceInstance: { domains: { serviceDomains: { domain: string }[]; customDomains: { domain: string }[] } } | null }>(
    "query($s: String!, $e: String!) { serviceInstance(serviceId: $s, environmentId: $e) { domains { serviceDomains { domain } customDomains { domain } } } }",
    { s: pins.workerServiceId, e: pins.environmentId },
  );
  const d = workerDomains.serviceInstance?.domains;
  if (d && (d.serviceDomains.length || d.customDomains.length)) throw new Error("The worker has a public address. Remove it; the worker must stay private.");
  console.log("settings saved");
} finally {
  await session.close();
}

// 5. Deploy the folder to both pinned services by id.
if (!process.argv.includes("--no-deploy")) {
  for (const service of [pins.serviceId, pins.workerServiceId]) {
    const up = Bun.spawn(["railway", "up", folder, "--path-as-root", "--project", pins.projectId, "--environment", pins.environmentId, "--service", service, "--detach"], {
      cwd: folder, stdout: "ignore", stderr: "ignore",
    });
    if ((await up.exited) !== 0) throw new Error("railway up failed. Run it again; nothing else changed.");
  }
  console.log("deploys started");
}

// 6. The address, by pinned ids: present on the web service, or set up now.
type Domains = { serviceInstance: { domains: { customDomains: { domain: string }[] } } | null };
const domains = await railwayApi<Domains>(
  "query($s: String!, $e: String!) { serviceInstance(serviceId: $s, environmentId: $e) { domains { customDomains { domain } } } }",
  { s: pins.serviceId, e: pins.environmentId },
);
if (domains.serviceInstance?.domains.customDomains.some((x) => x.domain === pins.domain)) {
  console.log(`address ${pins.domain} is set`);
} else {
  const proc = Bun.spawn(["bun", resolve(import.meta.dir, "custom-domain.ts"), pins.domain, "web", pins.port, folder], {
    env: { ...process.env, RAILWAY_TARGET_PROJECT: pins.projectId, RAILWAY_TARGET_ENVIRONMENT: pins.environmentId },
    stdout: "inherit",
    stderr: "ignore",
  });
  if ((await proc.exited) !== 0) throw new Error("Setting up the address failed.");
}
