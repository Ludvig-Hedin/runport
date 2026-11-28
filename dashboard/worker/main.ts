// Runport's private ops worker. It runs as its own Railway service with no
// public address, next to the public dashboard, and is the only place that
// holds the Railway workspace token and the key to the private ops project.
// It keeps the dashboard's status tables fresh and carries out verified owner
// requests (pause and resume). Start: bun worker/main.ts
//
// Exactly one process writes: the service runs one replica with no overlap
// between deploys, and each process claims a generation at start and stops
// as soon as it finds a newer one (lib/worker/fence.ts).
import { appwriteApi } from "../lib/ops/appwrite-rest";
import { claimGeneration, fencedGql, Replaced } from "../lib/worker/fence";
import { makeGql } from "../lib/worker/railway";
import { handleRequests, recoverStranded, refreshStatus } from "../lib/worker/jobs";
import { liveSource, scopedGql, testbedSource } from "../lib/worker/source";
import { newRuntime, type WorkerEnv } from "../lib/worker/ops";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set.`);
  return v;
};

const endpoint = need("APPWRITE_ENDPOINT").replace(/\/+$/, "");
const workspaceId = need("RAILWAY_WORKSPACE_ID");

// A testbed worker reaches only the Railway projects its testbed made (by id),
// never the rest of the workspace, the bill or the backup job. Testbed mode
// with no project list stops here: it never falls back to production reads.
const testbed = process.env.WORKER_TESTBED === "1" || process.env.RAILWAY_TEST_PROJECTS !== undefined;
const testProjects = (process.env.RAILWAY_TEST_PROJECTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (testbed && !testProjects.length) {
  console.error("[worker] testbed mode without RAILWAY_TEST_PROJECTS: refusing to start.");
  process.exit(1);
}

const ops = appwriteApi(endpoint, need("OPS_PROJECT_ID"), need("OPS_KEY"));
const fence = await claimGeneration(ops);
const railway = makeGql(process.env.RAILWAY_API_TOKEN);
const gql = fencedGql(testbed ? scopedGql(railway, testProjects) : railway, fence);
const env: WorkerEnv = {
  endpoint,
  workspaceId,
  owners: need("DASHBOARD_OWNER_EMAILS"),
  gql,
  source: testbed ? testbedSource(gql, testProjects) : liveSource(gql, workspaceId),
  dash: appwriteApi(endpoint, need("DASHBOARD_PROJECT_ID"), need("DASHBOARD_WORKER_KEY")),
  ops,
  requestKey: Buffer.from(need("WORKER_REQUEST_KEY"), "base64").toString("utf8"),
  fence,
  runtime: newRuntime(),
};

const POLL_MS = Number(process.env.POLL_MS ?? 2000);
const REFRESH_MS = Number(process.env.REFRESH_MS ?? 30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stopIfReplaced = (error: unknown) => {
  if (error instanceof Replaced || env.runtime.replaced) {
    console.log("[worker] a newer worker has started; stopping.");
    process.exit(0);
  }
  console.error("[worker]", error instanceof Error ? error.name : "error");
};

let lastRefresh = 0;
console.log(`[worker] started${testbed ? " (testbed)" : ""}`);
for (;;) {
  if (env.runtime.replaced) stopIfReplaced(new Replaced());
  await handleRequests(env).catch(stopIfReplaced);
  if (Date.now() - lastRefresh >= REFRESH_MS) {
    lastRefresh = Date.now();
    await recoverStranded(env).catch(stopIfReplaced);
    await refreshStatus(env).catch(stopIfReplaced);
  }
  await wait(POLL_MS);
}
