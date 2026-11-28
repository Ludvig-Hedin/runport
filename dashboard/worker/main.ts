// Runport's private ops worker. It runs as its own Railway service with no
// public address, next to the public dashboard, and is the only place that
// holds the Railway workspace token and the per-app Appwrite keys. It keeps
// the dashboard's status tables fresh and carries out verified owner
// requests (pause, resume, delete, counts). Start: bun worker/main.ts
import { appwriteApi } from "../lib/ops/appwrite-rest";
import { makeGql } from "../lib/worker/railway";
import { handleRequests, refreshStatus } from "../lib/worker/jobs";
import type { WorkerEnv } from "../lib/worker/ops";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set.`);
  return v;
};

const endpoint = need("APPWRITE_ENDPOINT").replace(/\/+$/, "");
let appKeys: WorkerEnv["appKeys"] = {};
try {
  appKeys = JSON.parse(process.env.RUNPORT_APP_KEYS ?? "{}");
} catch {
  console.error("[worker] RUNPORT_APP_KEYS is not valid JSON; no app actions possible.");
}
const env: WorkerEnv = {
  endpoint,
  workspaceId: need("RAILWAY_WORKSPACE_ID"),
  owners: need("DASHBOARD_OWNER_EMAILS"),
  gql: makeGql(process.env.RAILWAY_API_TOKEN),
  dash: appwriteApi(endpoint, need("DASHBOARD_PROJECT_ID"), need("DASHBOARD_WORKER_KEY")),
  ops: appwriteApi(endpoint, need("OPS_PROJECT_ID"), need("OPS_KEY")),
  appKeys,
  requestKey: Buffer.from(need("WORKER_REQUEST_KEY"), "base64").toString("utf8"),
};

const POLL_MS = Number(process.env.POLL_MS ?? 2000);
const REFRESH_MS = Number(process.env.REFRESH_MS ?? 30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let lastRefresh = 0;
console.log("[worker] started");
for (;;) {
  try {
    await handleRequests(env);
  } catch (error) {
    console.error("[worker] requests:", error instanceof Error ? error.name : "error");
  }
  if (Date.now() - lastRefresh >= REFRESH_MS) {
    lastRefresh = Date.now();
    await refreshStatus(env).catch((error) => console.error("[worker] refresh:", error instanceof Error ? error.name : "error"));
  }
  await wait(POLL_MS);
}
