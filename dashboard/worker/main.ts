// Runport's private ops worker. It runs as its own Railway service with no
// public address, next to the public dashboard, and is the only place that
// holds the Railway workspace token and the key to the private ops project.
// It keeps the dashboard's status tables fresh and carries out verified owner
// requests (pause and resume). Start: bun worker/main.ts
import { appwriteApi } from "../lib/ops/appwrite-rest";
import { makeGql } from "../lib/worker/railway";
import { handleRequests, recoverStranded, refreshStatus } from "../lib/worker/jobs";
import { liveSource, scopedGql, testbedSource } from "../lib/worker/source";
import type { WorkerEnv } from "../lib/worker/ops";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set.`);
  return v;
};

const endpoint = need("APPWRITE_ENDPOINT").replace(/\/+$/, "");
const workspaceId = need("RAILWAY_WORKSPACE_ID");
// A testbed worker reaches only the Railway projects its testbed made (by id),
// never the rest of the workspace, the bill or the backup job.
const testProjects = (process.env.RAILWAY_TEST_PROJECTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const railway = makeGql(process.env.RAILWAY_API_TOKEN);
const gql = testProjects.length ? scopedGql(railway, testProjects) : railway;
const env: WorkerEnv = {
  endpoint,
  workspaceId,
  owners: need("DASHBOARD_OWNER_EMAILS"),
  gql,
  source: testProjects.length ? testbedSource(gql, testProjects) : liveSource(gql, workspaceId),
  dash: appwriteApi(endpoint, need("DASHBOARD_PROJECT_ID"), need("DASHBOARD_WORKER_KEY")),
  ops: appwriteApi(endpoint, need("OPS_PROJECT_ID"), need("OPS_KEY")),
  requestKey: Buffer.from(need("WORKER_REQUEST_KEY"), "base64").toString("utf8"),
};

const POLL_MS = Number(process.env.POLL_MS ?? 2000);
const REFRESH_MS = Number(process.env.REFRESH_MS ?? 30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let lastRefresh = 0;
console.log(`[worker] started${testProjects.length ? " (testbed)" : ""}`);
for (;;) {
  try {
    await handleRequests(env);
  } catch (error) {
    console.error("[worker] requests:", error instanceof Error ? error.name : "error");
  }
  if (Date.now() - lastRefresh >= REFRESH_MS) {
    lastRefresh = Date.now();
    await recoverStranded(env).catch((error) => console.error("[worker] recover:", error instanceof Error ? error.name : "error"));
    await refreshStatus(env).catch((error) => console.error("[worker] refresh:", error instanceof Error ? error.name : "error"));
  }
  await wait(POLL_MS);
}
