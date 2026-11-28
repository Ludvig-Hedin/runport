// Puts Runport's dashboard online as two services in its own Railway project
// (so it never touches the runport project's config):
//
//  - web: the public dashboard. It holds NO Appwrite key: owners sign in
//    through Appwrite's public endpoints, and it reads status and records
//    requests as the signed-in owner (tables readable only by the owner's
//    account). No Railway token.
//  - worker: private, no public address, always on, one replica. It holds the
//    Railway workspace token, its rows key for the dashboard project, the key
//    to the private ops project and the key that opens sealed requests.
//
// Run: PLATFORM_KEYCHAIN_SERVICE=runport-prod PLATFORM_APPWRITE_ENDPOINT=https://admin.runport.app/v1 bun src/deploy-dashboard.ts [--pins <file>] [--no-deploy]
//
// Every target is pinned in the pins file (default dashboard/runport.deploy.json)
// and checked before anything changes. A testbed pins file (made by
// dashboard-testbed.ts) points at its own Railway project, its own two
// Appwrite projects and a fixture-only registry; it never shares stats sites,
// sends mail or uses a custom domain. Secrets come from the Keychain and go to
// Railway through its API, never through arguments, environments or logs.
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AppwriteAdmin } from "./appwrite-admin";
import { config } from "./config";
import { readSecret, writeSecret } from "./keychain";
import { loginSmtp } from "./login-smtp";
import { railwayApi } from "./railway-api";
import { consoleSession, syncDashboard } from "./sync-dashboard";

const folder = resolve(import.meta.dir, "..", "..", "dashboard");
type DeployPins = {
  workspaceId: string; projectId: string; projectName: string; environmentId: string; serviceId: string; workerServiceId: string; workerServiceName: string;
  appwriteProjectId: string; appwriteProjectName: string; opsProjectId: string; opsProjectName: string; appwriteEndpoint: string; appwriteOrganizationId: string;
  domain: string; port: string;
  /** Testbed only: isolated everything. */
  test?: boolean; keychainPrefix?: string; ownerEmail?: string; registryFile?: string;
};
const pinsArg = process.argv.indexOf("--pins");
const pinsFile = pinsArg > 0 ? resolve(process.argv[pinsArg + 1]!) : resolve(folder, "runport.deploy.json");
const pins = (await Bun.file(pinsFile).json()) as DeployPins;
for (const k of ["workspaceId", "projectId", "projectName", "environmentId", "serviceId", "workerServiceId", "workerServiceName", "appwriteProjectId", "appwriteProjectName", "opsProjectId", "opsProjectName", "appwriteEndpoint", "appwriteOrganizationId", "domain", "port"] as const) {
  if (!pins[k]) throw new Error(`${pinsFile} is missing ${k}. Nothing was changed.`);
}
const test = pins.test === true;
if (test && (!pins.keychainPrefix?.startsWith("dtest-") || !pins.ownerEmail?.endsWith("@example.invalid") || !pins.registryFile)) {
  throw new Error("A testbed pins file needs its own keychainPrefix, an example.invalid owner and a fixture-only registry. Nothing was changed.");
}
if (!test && pins.keychainPrefix) throw new Error("Production pins may not set a keychain prefix. Nothing was changed.");
const prefix = pins.keychainPrefix ?? "";
const item = (name: string) => `${prefix}${name}`;
const keychain = (account: string) => readSecret(account, "runport-prod").catch(() => null);
const registryFile = test ? resolve(pins.registryFile!) : join(process.env.PLATFORM_APPS_DIR ?? join(homedir(), "Programming", "apps"), ".platform.json");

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
if (!test && !(await keychain("cloudflare-dns-token"))) throw new Error("No Cloudflare DNS token in Keychain runport-prod. Nothing was changed.");
console.log("railway targets checked");

// 0b. The Appwrite installation: the pinned address and organization.
if (config.endpoint.replace(/\/+$/, "") !== pins.appwriteEndpoint) throw new Error("PLATFORM_APPWRITE_ENDPOINT is not the pinned Appwrite. Nothing was changed.");
const session = await consoleSession();
const consoleCall = session.call;
let ownerId = "";
let opsKey = "";
let workerDashKey = "";
try {
  const teams = await consoleCall<{ teams: { $id: string }[] }>("GET", "/teams");
  if (!teams.teams.some((t) => t.$id === pins.appwriteOrganizationId)) throw new Error("This Appwrite is not the pinned Runport installation. Nothing was changed.");

  // 1. Two Appwrite projects, created in the pinned organization. An existing
  // one must be ours (its name, and our stored setup key opens it).
  const admin = new AppwriteAdmin();
  const FULL = ["users.read", "users.write", "databases.read", "databases.write", "tables.read", "tables.write", "columns.read", "columns.write", "indexes.read", "indexes.write", "rows.read", "rows.write"];
  const makeKey = (project: string, name: string, scopes: string[]) =>
    consoleCall<{ secret: string }>("POST", `/projects/${project}/keys`, { keyId: "unique()", name, scopes, expire: null }).then((k) => k.secret);
  const ensureProject = async (id: string, name: string, keyItem: string): Promise<string> => {
    const existing = await admin.getProject(id);
    let setupKey = await keychain(keyItem);
    if (existing) {
      if (existing.name !== name || !setupKey) throw new Error(`An Appwrite project called ${id} exists but is not ours. Nothing was changed.`);
      const db = await fetch(`${config.endpoint}/tablesdb?queries[]=${encodeURIComponent(JSON.stringify({ method: "limit", values: [1] }))}`, { headers: { "X-Appwrite-Project": id, "X-Appwrite-Key": setupKey } });
      if (!db.ok) throw new Error(`Our stored key does not open ${id}. Nothing was changed.`);
    } else {
      await consoleCall("POST", "/projects", { projectId: id, name, teamId: pins.appwriteOrganizationId, region: "default" });
      setupKey = await makeKey(id, `${id}-setup`, FULL);
      await writeSecret(keyItem, setupKey, "runport-prod");
    }
    return setupKey!;
  };
  const dashSetupKey = await ensureProject(pins.appwriteProjectId, pins.appwriteProjectName, item("dashboard-appwrite-key"));
  opsKey = await ensureProject(pins.opsProjectId, pins.opsProjectName, item("ops-appwrite-key"));

  // 2. The owner's account, created up front so no one else can ever take
  // the only account slot; then only email codes may sign in, and at most
  // one account may exist.
  const dash = (method: string, path: string, body?: unknown) =>
    fetch(`${config.endpoint}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Appwrite-Project": pins.appwriteProjectId, "X-Appwrite-Key": dashSetupKey },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`Dashboard ${method} ${path.split("?")[0]} answered ${r.status}.`);
      return r.status === 204 ? null : r.json();
    });
  const ownerEmail = test ? pins.ownerEmail! : await readSecret("owner-email", "runport-prod");
  const users = (await dash("GET", `/users?queries[]=${encodeURIComponent(JSON.stringify({ method: "limit", values: [10] }))}`)) as { total: number; users: { $id: string; email: string }[] };
  const owner = users.users.find((u) => u.email.toLowerCase() === ownerEmail.toLowerCase());
  if (users.users.some((u) => u.email.toLowerCase() !== ownerEmail.toLowerCase())) throw new Error("The dashboard has an account that is not the owner's. Remove it first; nothing else was changed.");
  ownerId = owner?.$id ?? ((await dash("POST", "/users", { userId: "unique()", email: ownerEmail, name: "Owner" })) as { $id: string }).$id;
  await dash("PATCH", `/users/${ownerId}/verification`, { emailVerification: true });
  for (const method of ["email-password", "magic-url", "anonymous", "invites", "phone"]) {
    await consoleCall("PATCH", `/projects/${pins.appwriteProjectId}/auth/${method}`, { enabled: false });
  }
  await consoleCall("PATCH", `/projects/${pins.appwriteProjectId}/auth/limit`, { total: 1 });
  if (!test) {
    await admin.addWebPlatform(pins.appwriteProjectId, pins.domain).catch(() => {});
    await admin.setProjectSmtp(pins.appwriteProjectId, loginSmtp(pins.appwriteProjectId, "Runport", await readSecret("mail-master-key", "runport-prod"), config.mailDomain));
  }

  // 3. Tables (dashboard: readable only by the owner's account; ops: keys
  // only). The setup key goes over stdin, never into a child's environment.
  for (const [id, key, schema] of [[pins.appwriteProjectId, dashSetupKey, "dashboard"], [pins.opsProjectId, opsKey, "ops"]] as const) {
    const setup = Bun.spawn(["bun", "run", "setup"], {
      cwd: folder,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", APPWRITE_ENDPOINT: config.endpoint, APPWRITE_PROJECT_ID: id, SETUP_SCHEMA: schema, SETUP_KEY_STDIN: "1", OWNER_USER_ID: ownerId },
      stdin: new Blob([key]),
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await setup.exited) !== 0) throw new Error(`Table setup for ${id} failed.`);
  }

  // The worker's rows key on the dashboard project. Older releases gave the
  // public service keys that could create sessions: remove them.
  workerDashKey = (await keychain(item("dashboard-worker-key"))) ?? "";
  if (!workerDashKey) {
    workerDashKey = await makeKey(pins.appwriteProjectId, "dashboard-worker", ["rows.read", "rows.write"]);
    await writeSecret(item("dashboard-worker-key"), workerDashKey, "runport-prod");
  }
  const keys = await consoleCall<{ keys: { $id: string; name: string }[] }>("GET", `/projects/${pins.appwriteProjectId}/keys`);
  for (const k of keys.keys.filter((k) => k.name === "dashboard-runtime" || k.name === "dashboard-online")) {
    await consoleCall("DELETE", `/projects/${pins.appwriteProjectId}/keys/${k.$id}`);
  }
  console.log("appwrite projects ready");
} finally {
  await session.close();
}

// 4. The trusted app list, from exactly one registry file.
const sync = await syncDashboard({ workspaceId: pins.workspaceId, registryFile, shareAnalytics: !test }, opsKey, pins.opsProjectId);
console.log(`apps pinned: ${sync.synced.join(", ") || "none"}`);

// Sealed requests: private key in the worker only, public key on the web service.
let requestKey = await keychain(item("worker-request-key"));
if (!requestKey) {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  requestKey = Buffer.from(pem).toString("base64");
  await writeSecret(item("worker-request-key"), requestKey, "runport-prod");
}
const publicKey = Buffer.from(createPublicKey(Buffer.from(requestKey, "base64").toString("utf8")).export({ type: "spki", format: "pem" }) as string).toString("base64");

// 5. Settings through the API, then remove what the services must no longer hold.
type Vars = { variables: Record<string, string> };
const varsOf = async (serviceId: string) =>
  (await railwayApi<Vars>("query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }", { p: pins.projectId, e: pins.environmentId, s: serviceId })).variables;
const setVars = (serviceId: string, variables: Record<string, string>) =>
  railwayApi("mutation($i: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $i) }", { i: { projectId: pins.projectId, environmentId: pins.environmentId, serviceId, variables, skipDeploys: true } });
const dropVars = async (serviceId: string, names: string[]) => {
  const now = await varsOf(serviceId);
  for (const name of names.filter((n) => n in now)) {
    await railwayApi("mutation($i: VariableDeleteInput!) { variableDelete(input: $i) }", { i: { projectId: pins.projectId, environmentId: pins.environmentId, serviceId, name } });
  }
};
const ownerEmailVar = test ? pins.ownerEmail! : await readSecret("owner-email", "runport-prod");
await setVars(pins.serviceId, {
  APPWRITE_ENDPOINT: config.endpoint,
  APPWRITE_PROJECT_ID: pins.appwriteProjectId,
  APP_URL: `https://${pins.domain}`,
  PORT: pins.port,
  NEXT_TELEMETRY_DISABLED: "1",
  DASHBOARD_OWNER_EMAILS: ownerEmailVar,
  WORKER_PUBLIC_KEY: publicKey,
  ...(test ? {} : { ANALYTICS_URL: "https://analytics.runport.app", ANALYTICS_USERNAME: "runport-dashboard", ANALYTICS_PASSWORD: await readSecret("analytics-dashboard-password", "runport-prod") }),
});
await dropVars(pins.serviceId, ["APPWRITE_API_KEY", "RAILWAY_API_TOKEN", "RAILWAY_WORKSPACE_ID", "RUNPORT_APP_KEYS", "APPWRITE_CONSOLE_EMAIL", "APPWRITE_CONSOLE_PASSWORD", "ANALYTICS_ADMIN_PASSWORD"]);
const railwayToken = test ? null : await keychain("worker-railway-token");
if (!test && !railwayToken) console.warn("No worker-railway-token in the Keychain: the worker cannot reach Railway yet.");
await setVars(pins.workerServiceId, {
  APPWRITE_ENDPOINT: config.endpoint,
  DASHBOARD_PROJECT_ID: pins.appwriteProjectId,
  DASHBOARD_WORKER_KEY: workerDashKey,
  OPS_PROJECT_ID: pins.opsProjectId,
  OPS_KEY: opsKey,
  RAILWAY_WORKSPACE_ID: pins.workspaceId,
  DASHBOARD_OWNER_EMAILS: ownerEmailVar,
  WORKER_REQUEST_KEY: requestKey,
  NEXT_TELEMETRY_DISABLED: "1",
  ...(railwayToken ? { RAILWAY_API_TOKEN: railwayToken } : {}),
});
await dropVars(pins.workerServiceId, ["RUNPORT_APP_KEYS"]);
const instance = (s: string, i: Record<string, unknown>) =>
  railwayApi("mutation($s: String!, $e: String!, $i: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $i) }", { s, e: pins.environmentId, i });
await instance(pins.serviceId, { sleepApplication: true });
// One worker instance, always on, no web build, no overlap between deploys.
await instance(pins.workerServiceId, { sleepApplication: false, numReplicas: 1, overlapSeconds: 0, buildCommand: "echo worker-needs-no-build", startCommand: "bun worker/main.ts", restartPolicyType: "ALWAYS" });
const workerDomains = await railwayApi<{ serviceInstance: { domains: { serviceDomains: { domain: string }[]; customDomains: { domain: string }[] } } | null }>(
  "query($s: String!, $e: String!) { serviceInstance(serviceId: $s, environmentId: $e) { domains { serviceDomains { domain } customDomains { domain } } } }",
  { s: pins.workerServiceId, e: pins.environmentId },
);
const wd = workerDomains.serviceInstance?.domains;
if (wd && (wd.serviceDomains.length || wd.customDomains.length)) throw new Error("The worker has a public address. Remove it; the worker must stay private.");
console.log("settings saved");

// 6. Deploy the folder to both pinned services by id.
if (!process.argv.includes("--no-deploy")) {
  for (const service of [pins.serviceId, pins.workerServiceId]) {
    const up = Bun.spawn(["railway", "up", folder, "--path-as-root", "--project", pins.projectId, "--environment", pins.environmentId, "--service", service, "--detach"], { cwd: folder, stdout: "ignore", stderr: "ignore" });
    if ((await up.exited) !== 0) throw new Error("railway up failed. Run it again; nothing else changed.");
  }
  console.log("deploys started");
}

// 7. The production address, by pinned ids (the testbed uses its Railway address).
if (!test) {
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
}
