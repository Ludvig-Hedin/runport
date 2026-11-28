// An isolated copy of the whole dashboard for live tests. It never uses the
// real dashboard, its request, status or ops stores, the real app registry or
// the analytics sites, and it sends no mail.
//
//   create <new dir>  its own Railway project (web, worker and a mail sink),
//                     a throwaway app (dashboard-fixture.ts) and a pins file
//                     for deploy-dashboard.ts with its own Appwrite projects,
//                     an example.invalid owner and the fixture-only registry
//   otp-check <dir>   points the testbed dashboard's mail at the sink and shows
//                     that a code request for a new address creates no account
//                     and sends nothing (the sink counts what it receives)
//   remove <dir>      removes exactly what create recorded
//
// Run with PLATFORM_KEYCHAIN_SERVICE=runport-prod PLATFORM_APPWRITE_ENDPOINT=https://admin.runport.app/v1.
import { mkdir, readFile, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AppwriteAdmin } from "./appwrite-admin";
import { config } from "./config";
import { readSecret } from "./keychain";
import { createRailwayProject, railwayApi } from "./railway-api";
import { consoleSession } from "./sync-dashboard";

const MARKER = "runport-dashboard-testbed-v1";
type State = { marker: string; id: string; dir: string; railwayProjectId?: string; webServiceId?: string; workerServiceId?: string; sinkServiceId?: string; environmentId?: string; webDomain?: string; sinkHost?: string; sinkPort?: number; dashProjectId: string; opsProjectId: string };

const [command, dirArg] = process.argv.slice(2);
if (!dirArg || !["create", "otp-check", "remove"].includes(command ?? "")) throw new Error("Usage: bun src/dashboard-testbed.ts create|otp-check|remove <dir>");
const dir = resolve(dirArg);
const stateFile = join(dir, "testbed.json");
const prod = JSON.parse(await readFile(resolve(import.meta.dir, "..", "..", "dashboard", "runport.deploy.json"), "utf8")) as { workspaceId: string; appwriteEndpoint: string; appwriteOrganizationId: string };
const exists = (p: string) => stat(p).then(() => true, () => false);
const env = { ...process.env, PLATFORM_KEYCHAIN_SERVICE: "runport-prod", PLATFORM_APPWRITE_ENDPOINT: config.endpoint };
const KEYCHAIN_ITEMS = ["dashboard-appwrite-key", "ops-appwrite-key", "dashboard-worker-key", "worker-request-key"];

async function run(args: string[]): Promise<void> {
  const proc = Bun.spawn(args, { cwd: resolve(import.meta.dir, ".."), env, stdout: "inherit", stderr: "inherit" });
  if ((await proc.exited) !== 0) throw new Error(`${args.slice(0, 3).join(" ")} failed.`);
}

if (command === "remove") {
  const state = JSON.parse(await readFile(stateFile, "utf8")) as State;
  if (state.marker !== MARKER || state.dir !== dir || !/^[0-9a-f]{8}$/.test(state.id)) throw new Error("That folder is not a dashboard testbed. Nothing was removed.");
  const admin = new AppwriteAdmin();
  for (const id of [state.dashProjectId, state.opsProjectId]) {
    const p = await admin.getProject(id);
    if (p && p.name.endsWith(state.id) && p.name.startsWith("Dashboard testbed")) await admin.deleteProject(id);
    else if (p) console.warn(`Kept Appwrite project ${id}: it does not look like this testbed.`);
  }
  if (state.railwayProjectId) {
    const p = (await railwayApi<{ project: { name: string; workspaceId: string } | null }>("query($id: String!) { project(id: $id) { name workspaceId } }", { id: state.railwayProjectId }).catch(() => ({ project: null }))).project;
    if (p && p.name === `dtest-${state.id}` && p.workspaceId === prod.workspaceId) await railwayApi("mutation($id: String!) { projectDelete(id: $id) }", { id: state.railwayProjectId });
    else if (p) console.warn(`Kept Railway project ${state.railwayProjectId}: it does not look like this testbed.`);
  }
  for (const name of KEYCHAIN_ITEMS) Bun.spawnSync(["security", "delete-generic-password", "-s", "runport-prod", "-a", `dtest-${state.id}-${name}`], { stdout: "ignore", stderr: "ignore" });
  if (await exists(join(dir, "fixture", "fixture.json"))) await run(["bun", "src/dashboard-fixture.ts", "remove", join(dir, "fixture")]);
  await unlink(join(dir, "testbed.deploy.json")).catch(() => {});
  await unlink(stateFile);
  await rmdir(dir).catch(() => console.warn(`Kept ${dir}: it has files the testbed did not make.`));
  console.log(`testbed ${state.id} removed`);
  process.exit(0);
}

if (command === "otp-check") {
  const state = JSON.parse(await readFile(stateFile, "utf8")) as State;
  if (state.marker !== MARKER || !state.sinkHost || !state.sinkPort) throw new Error("That folder is not a dashboard testbed with a sink.");
  const admin = new AppwriteAdmin();
  // The testbed dashboard's mail goes to the sink, which cannot deliver.
  await admin.setProjectSmtp(state.dashProjectId, { senderName: "Testbed", senderEmail: `testbed-${state.id}@runport.app`, host: state.sinkHost, port: state.sinkPort, username: "sink", password: "sink" });
  const key = await readSecret(`dtest-${state.id}-dashboard-appwrite-key`, "runport-prod");
  const count = async () => ((await (await fetch(`${config.endpoint}/users`, { headers: { "X-Appwrite-Project": state.dashProjectId, "X-Appwrite-Key": key } })).json()) as { total: number }).total;
  const before = await count();
  // A direct, key-less code request for a new address, as a stranger would send it.
  const r = await fetch(`${config.endpoint}/account/tokens/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Appwrite-Project": state.dashProjectId },
    body: JSON.stringify({ userId: "unique()", email: `stranger-${state.id}@example.invalid` }),
  });
  const body = (await r.json().catch(() => ({}))) as { type?: string };
  console.log(JSON.stringify({ accountsBefore: before, codeRequest: r.status, type: body.type, accountsAfter: await count() }));
  console.log("Check the sink service's log: it must still say total 0.");
  process.exit(0);
}

// --- create -------------------------------------------------------------------
if (await exists(dir)) throw new Error("Give a folder that does not exist yet; the testbed creates it.");
const id = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
await mkdir(dir, { recursive: true });
const state: State = { marker: MARKER, id, dir, dashProjectId: `dt${id}-dash`, opsProjectId: `dt${id}-ops` };
const record = (patch: Partial<State>) => writeFile(stateFile, `${JSON.stringify(Object.assign(state, patch), null, 2)}\n`);
await record({});

// 1. Railway: its own project with web, worker and the mail sink.
const { id: projectId, environmentId } = await createRailwayProject(`dtest-${id}`, prod.workspaceId);
await record({ railwayProjectId: projectId, environmentId });
const service = async (name: string) => (await railwayApi<{ serviceCreate: { id: string } }>("mutation($i: ServiceCreateInput!) { serviceCreate(input: $i) { id } }", { i: { projectId, name } })).serviceCreate.id;
const webServiceId = await service("web");
const workerServiceId = await service("worker");
const sinkServiceId = await service("sink");
await record({ webServiceId, workerServiceId, sinkServiceId });
const webDomain = (await railwayApi<{ serviceDomainCreate: { domain: string } }>("mutation($i: ServiceDomainCreateInput!) { serviceDomainCreate(input: $i) { domain } }", { i: { serviceId: webServiceId, environmentId, targetPort: 3000 } })).serviceDomainCreate.domain;
await railwayApi("mutation($i: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $i) }", { i: { projectId, environmentId, serviceId: sinkServiceId, skipDeploys: true, variables: { PORT: "2525" } } });
const proxy = await railwayApi<{ tcpProxyCreate: { domain: string; proxyPort: number } }>("mutation($i: TCPProxyCreateInput!) { tcpProxyCreate(input: $i) { domain proxyPort } }", { i: { serviceId: sinkServiceId, environmentId, applicationPort: 2525 } });
await record({ webDomain, sinkHost: proxy.tcpProxyCreate.domain, sinkPort: proxy.tcpProxyCreate.proxyPort });
const sinkUp = Bun.spawn(["railway", "up", resolve(import.meta.dir, "..", "testbed", "sink"), "--path-as-root", "--project", projectId, "--environment", environmentId, "--service", sinkServiceId, "--detach"], { stdout: "ignore", stderr: "ignore" });
if ((await sinkUp.exited) !== 0) throw new Error("Could not deploy the mail sink.");

// 2. The throwaway app, with a fixture-only registry. Railway tends to refuse
// a second new project seconds after the first, so wait a little first (this
// is a pause, not a retry: a refused create still stops and names the project).
await Bun.sleep(30_000);
await run(["bun", "src/dashboard-fixture.ts", "create", join(dir, "fixture")]);

// 3. A pins file for deploy-dashboard.ts: everything isolated. The testbed
// worker may reach only the fixture's own Railway project, by id.
const fixtureState = JSON.parse(await readFile(join(dir, "fixture", "fixture.json"), "utf8")) as { railwayProjectId?: string };
if (!fixtureState.railwayProjectId) throw new Error("The fixture did not record its Railway project.");
await writeFile(join(dir, "testbed.deploy.json"), `${JSON.stringify({
  test: true,
  testRailwayProjectIds: [fixtureState.railwayProjectId],
  keychainPrefix: `dtest-${id}-`,
  ownerEmail: `owner-${id}@example.invalid`,
  registryFile: join(dir, "fixture", ".platform.json"),
  workspaceId: prod.workspaceId,
  projectId, projectName: `dtest-${id}`, environmentId, serviceId: webServiceId, workerServiceId, workerServiceName: "worker",
  appwriteProjectId: state.dashProjectId, appwriteProjectName: `Dashboard testbed ${id}`,
  opsProjectId: state.opsProjectId, opsProjectName: `Dashboard testbed ops ${id}`,
  appwriteEndpoint: prod.appwriteEndpoint, appwriteOrganizationId: prod.appwriteOrganizationId,
  domain: webDomain, port: "3000",
}, null, 2)}\n`);
console.log(JSON.stringify({ testbed: id, url: `https://${webDomain}`, deploy: `bun src/deploy-dashboard.ts --pins ${join(dir, "testbed.deploy.json")}` }));
