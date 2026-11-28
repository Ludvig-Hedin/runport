// Runport's private ops worker. It runs as its own Railway service with no
// public address, next to the public dashboard, and is the only place that
// holds the Railway workspace token and the key to the private ops project.
// It keeps the dashboard's status tables fresh and carries out verified owner
// requests (pause and resume). Start: bun worker/main.ts
//
// Exactly one worker process exists: the service has a Railway volume, so
// Railway never runs two of its deployments at once, and the process holds
// an exclusive lock on a file on that volume for its whole life
// (lib/worker/single.ts). Without the volume, or without the lock, it exits.
import { appwriteApi } from "../lib/ops/appwrite-rest";
import { makeGql } from "../lib/worker/railway";
import { handleRequests, recoverStranded, refreshStatus } from "../lib/worker/jobs";
import { newRuntime, type WorkerEnv } from "../lib/worker/ops";
import { takeProcessLock } from "../lib/worker/single";
import { liveSource, scopedGql, testbedSource } from "../lib/worker/source";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set.`);
  return v;
};
const stop = (why: string) => {
  console.error(`[worker] ${why} Not starting.`);
  process.exit(1);
};

const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
if (!volume) stop("No volume is attached to the worker service, so a second worker could overlap.");
const lock = takeProcessLock(volume!);
if (!lock) stop("Another worker holds the lock.");
const startedAtMs = Date.now();

const endpoint = need("APPWRITE_ENDPOINT").replace(/\/+$/, "");
const workspaceId = need("RAILWAY_WORKSPACE_ID");

// A testbed worker reaches only the Railway projects its testbed made (by id),
// never the rest of the workspace, the bill or the backup job. Testbed mode
// with no project list stops here: it never falls back to production reads.
const testbed = process.env.WORKER_TESTBED === "1" || process.env.RAILWAY_TEST_PROJECTS !== undefined;
const testProjects = (process.env.RAILWAY_TEST_PROJECTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (testbed && !testProjects.length) stop("Testbed mode without RAILWAY_TEST_PROJECTS.");

const railway = makeGql(process.env.RAILWAY_API_TOKEN);
const gql = testbed ? scopedGql(railway, testProjects) : railway;
const env: WorkerEnv = {
  endpoint,
  workspaceId,
  owners: need("DASHBOARD_OWNER_EMAILS"),
  gql,
  source: testbed ? testbedSource(gql, testProjects) : liveSource(gql, workspaceId),
  dash: appwriteApi(endpoint, need("DASHBOARD_PROJECT_ID"), need("DASHBOARD_WORKER_KEY")),
  ops: appwriteApi(endpoint, need("OPS_PROJECT_ID"), need("OPS_KEY")),
  requestKey: Buffer.from(need("WORKER_REQUEST_KEY"), "base64").toString("utf8"),
  runtime: newRuntime(startedAtMs),
};

const POLL_MS = Number(process.env.POLL_MS ?? 2000);
const REFRESH_MS = Number(process.env.REFRESH_MS ?? 30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (what: string) => (error: unknown) => console.error(`[worker] ${what}:`, error instanceof Error ? error.name : "error");

// Railway stops the old deployment with SIGTERM before the new one starts.
process.on("SIGTERM", () => {
  console.log("[worker] stopping");
  process.exit(0);
});

let lastRefresh = 0;
console.log(`[worker] started${testbed ? " (testbed)" : ""} at ${new Date(startedAtMs).toISOString()}; lock taken, previous holder (ended): ${lock!.previous || "none"}`);
for (;;) {
  await handleRequests(env).catch(log("requests"));
  if (Date.now() - lastRefresh >= REFRESH_MS) {
    lastRefresh = Date.now();
    // Recovery only queues work per app; it never holds up this loop.
    await recoverStranded(env).catch(log("recover"));
    await refreshStatus(env).catch(log("refresh"));
  }
  await wait(POLL_MS);
}
