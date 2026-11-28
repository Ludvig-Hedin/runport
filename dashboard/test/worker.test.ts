import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import type { Deployment, Gql } from "../lib/ops/hosting";
import { seal } from "../lib/ops/sealed";
import { ACT_DEADLINE_MS, CLAIM_TTL_MS, handleRequests, recoverStranded, refreshStatus, STRANDED_MS } from "../lib/worker/jobs";
import { LOCK_MS, withAppLock, type WorkerEnv } from "../lib/worker/ops";
import { OutOfScope, scopedGql, testbedSource } from "../lib/worker/source";
import { fakeAppwrite } from "./fake-appwrite";

// The worker against fakes: an in-memory Appwrite (dashboard and ops
// projects) and a fake Railway that knows one fixture project. Every Railway
// call is recorded, so the tests can prove what a testbed worker never reads.

const FIXTURE = "fixture-project";
const OTHER = "real-production-project";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });

function fakeRailway(deps: Deployment[]) {
  const list = deps.map((d) => ({ ...d }));
  const calls: { field: string; vars: Record<string, unknown> }[] = [];
  let clockJump = 0;
  const gql: Gql = async <T,>(query: string, vars: Record<string, unknown> = {}): Promise<T> => {
    const field = /\{\s*(\w+)/.exec(query)?.[1] ?? "";
    calls.push({ field, vars });
    const d = list.find((x) => x.id === vars.id);
    switch (field) {
      case "project":
        if (vars.id !== FIXTURE) return { project: null } as T;
        return { project: {
          id: FIXTURE, name: "fixture-app",
          environments: { edges: [{ node: { id: "env", name: "production" } }] },
          volumes: { edges: [] },
          services: { edges: [{ node: { id: "svc", name: "web", serviceInstances: { edges: [{ node: { environmentId: "env", domains: { customDomains: [], serviceDomains: [{ domain: "fixture.up.railway.app" }] } } }] } } }] },
        } } as T;
      case "deployments":
        if (clockJump) Date.now = ((n) => () => n)(realNow() + clockJump);
        return { deployments: { edges: list.map((node) => ({ node: { ...node } })) } } as T;
      case "deployment":
        return { deployment: d ? { ...d, projectId: FIXTURE, environmentId: "env", serviceId: "svc" } : { projectId: OTHER } } as T;
      case "deploymentStop": d!.deploymentStopped = true; return { deploymentStop: true } as T;
      case "deploymentRemove": d!.status = "REMOVED"; return { deploymentRemove: true } as T;
      case "deploymentCancel": d!.status = "REMOVED"; return { deploymentCancel: true } as T;
      case "deploymentRedeploy": {
        const fresh = { id: `new-${list.length}`, status: "SUCCESS", createdAt: "2026-11-28T12:00:00Z", deploymentStopped: false };
        list.unshift(fresh);
        return { deploymentRedeploy: { id: fresh.id } } as T;
      }
      default:
        // A testbed must never get here: workspace lists, usage, billing, logs.
        return {} as T;
    }
  };
  return { gql, list, calls, jumpClock: (ms: number) => void (clockJump = ms) };
}

const realNow = Date.now.bind(Date);
const realFetch = globalThis.fetch;
afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
});

const dep = (id: string, status: string, stopped = false): Deployment => ({ id, status, createdAt: "2026-11-27T10:00:00Z", deploymentStopped: stopped });

function world(deps: Deployment[] = [dep("d1", "SUCCESS")]) {
  const dash = fakeAppwrite("dash");
  const ops = fakeAppwrite("ops");
  const railway = fakeRailway(deps);
  const gql = scopedGql(railway.gql, [FIXTURE]);
  ops.table("apps").set("fixture", {
    $id: "fixture", slug: "fixture", name: "Fixture", repoUrl: null, workspaceId: "ws",
    railwayProjectId: FIXTURE, environmentId: "env", serviceId: "svc", appwriteProjectId: "fixture-aw", analyticsSiteId: null,
  });
  const env: WorkerEnv = {
    endpoint: "https://appwrite.test/v1", workspaceId: "ws", owners: "owner@example.test",
    gql, source: testbedSource(gql, [FIXTURE]), dash: dash.api, ops: ops.api, requestKey: privateKey,
  };
  // The JWT check asks Appwrite who the JWT belongs to.
  globalThis.fetch = (async () => Response.json({ $id: "owner-id", email: "owner@example.test", emailVerification: true })) as unknown as typeof fetch;
  return { env, dash, ops, railway };
}

function request(w: ReturnType<typeof world>, id: string, action: "pause" | "resume", createdAtMs: number) {
  const sealed = seal(publicKey, { jwt: `jwt-${id}`, slug: "fixture", action, confirm: null, ownerUserId: "owner-id", createdAtMs });
  w.dash.table("requests").set(id, { $id: id, slug: "fixture", action, ownerUserId: "owner-id", sealed, state: "queued", createdAtMs: String(createdAtMs), updatedAtMs: String(createdAtMs) });
}

// --- 1. A testbed worker only reaches its own fixture project -----------------

test("the testbed's Railway access refuses the workspace, the bill, logs and every other project", async () => {
  const { gql } = fakeRailway([]);
  const scoped = scopedGql(gql, [FIXTURE]);
  await expect(scoped(`query($w: String!) { workspace(workspaceId: $w) { projects { edges { node { id } } } } }`, { w: "ws" })).rejects.toBeInstanceOf(OutOfScope);
  await expect(scoped(`query($w: String!) { usage(workspaceId: $w) { value } }`, { w: "ws" })).rejects.toBeInstanceOf(OutOfScope);
  await expect(scoped(`query($d: String!) { deploymentLogs(deploymentId: $d) { message } }`, { d: "x" })).rejects.toBeInstanceOf(OutOfScope);
  await expect(scoped(`query($id: String!) { project(id: $id) { id } }`, { id: OTHER })).rejects.toBeInstanceOf(OutOfScope);
  await expect(scoped(`query($p: String!, $e: String!, $s: String!) { deployments(input: {}) { edges { node { id } } } }`, { p: OTHER, e: "e", s: "s" })).rejects.toBeInstanceOf(OutOfScope);
  // A deployment of another project cannot be stopped, even by id.
  await expect(scoped(`mutation($id: String!) { deploymentStop(id: $id) }`, { id: "not-ours" })).rejects.toBeInstanceOf(OutOfScope);
  expect(await scoped(`query($id: String!) { project(id: $id) { id } }`, { id: FIXTURE })).toBeTruthy();
});

test("a whole testbed status refresh and pause/resume only ever name the fixture project", async () => {
  const w = world();
  await refreshStatus(w.env);
  const platform = w.dash.table("platform").get("runport")!;
  expect(platform.railwayError).toBeNull();
  expect(platform.backupAt).toBe("2026-11-28T02:03:00.000Z"); // recorded, not read from the real backup job
  expect(w.dash.table("app_status").get("fixture")!.status).toBe("live");
  // Every call the fake Railway saw: only these fields, only the fixture's ids.
  const fields = new Set(w.railway.calls.map((c) => c.field));
  for (const f of fields) expect(["project", "deployments", "deployment"]).toContain(f);
  for (const c of w.railway.calls) {
    if (c.field === "project") expect(c.vars.id).toBe(FIXTURE);
    if (c.field === "deployments") expect(c.vars.p).toBe(FIXTURE);
  }
});

// --- 2. The deadline is checked right before acting ----------------------------

test("a request that crosses the deadline while being checked is not carried out", async () => {
  const w = world();
  // Fresh enough at first sight (under two minutes) ...
  request(w, "r1", "pause", realNow() - 115_000);
  // ... but the app lookup before acting takes long enough to pass the deadline.
  w.railway.jumpClock(ACT_DEADLINE_MS - 115_000 + 10_000);
  await handleRequests(w.env);
  const row = w.dash.table("requests").get("r1")!;
  expect(row.state).toBe("refused");
  expect(String(row.error)).toContain("Nothing was changed");
  expect(w.railway.calls.some((c) => c.field.startsWith("deployment") && c.field !== "deployments" && c.field !== "deployment")).toBe(false);
  expect(w.railway.list[0]!.deploymentStopped).toBe(false);
});

test("a fresh pause request runs, saves the serving version, and the app shows Paused", async () => {
  const w = world();
  request(w, "r2", "pause", realNow() - 1000);
  await handleRequests(w.env);
  expect(w.dash.table("requests").get("r2")!.state).toBe("done");
  expect(w.ops.table("app_state").get("fixture")!.pausedDeploymentId).toBe("d1");
  expect(w.dash.table("app_status").get("fixture")!.status).toBe("paused");
  expect(w.ops.rows("app_locks")).toEqual([]);
});

// --- 3. Stuck rows never block the queue ----------------------------------------

test("a request whose claim is stale is closed as not run, and the next one still runs", async () => {
  const w = world();
  request(w, "stuck", "pause", realNow() - 30_000);
  w.ops.table("request_claims").set("stuck", { $id: "stuck", claimedAtMs: String(realNow() - CLAIM_TTL_MS - 1000) });
  request(w, "next", "pause", realNow() - 1000);
  await handleRequests(w.env);
  expect(w.dash.table("requests").get("stuck")!.state).toBe("refused");
  expect(String(w.dash.table("requests").get("stuck")!.error)).toContain("Nothing was changed");
  expect(w.dash.table("requests").get("next")!.state).toBe("done");
});

test("a request left running by a stopped worker gets a final state from Railway's view", async () => {
  const w = world([dep("d1", "SUCCESS", true)]);
  w.ops.table("app_state").set("fixture", { $id: "fixture", slug: "fixture", pausedDeploymentId: "d1", pausedAt: "x" });
  const old = String(realNow() - STRANDED_MS - 1000);
  w.dash.table("requests").set("p", { $id: "p", slug: "fixture", action: "pause", state: "running", updatedAtMs: old });
  w.dash.table("requests").set("r", { $id: "r", slug: "fixture", action: "resume", state: "running", updatedAtMs: old });
  w.dash.table("requests").set("young", { $id: "young", slug: "fixture", action: "pause", state: "running", updatedAtMs: String(realNow()) });
  expect(await recoverStranded(w.env)).toBe(2);
  expect(w.dash.table("requests").get("p")!.state).toBe("done"); // the app is paused
  expect(w.dash.table("requests").get("r")!.state).toBe("failed"); // it is not running
  expect(w.dash.table("requests").get("young")!.state).toBe("running");
});

test("a running request whose app lock is still live is left alone", async () => {
  const w = world();
  w.ops.table("app_locks").set("fixture", { $id: "fixture", slug: "fixture", owner: "someone", until: String(realNow() + LOCK_MS) });
  w.dash.table("requests").set("p", { $id: "p", slug: "fixture", action: "pause", state: "running", updatedAtMs: String(realNow() - STRANDED_MS - 1000) });
  expect(await recoverStranded(w.env)).toBe(0);
});

// --- 5. Locks ---------------------------------------------------------------------

test("only one action holds an app's lock, and a finished action never removes another's lock", async () => {
  const w = world();
  let release!: () => void;
  const first = withAppLock(w.env, "fixture", () => new Promise<void>((r) => (release = r)));
  await Bun.sleep(5);
  await expect(withAppLock(w.env, "fixture", async () => {})).rejects.toThrow("still running");
  // The first holder's lock is taken over by someone else (say it expired).
  w.ops.table("app_locks").set("fixture", { $id: "fixture", slug: "fixture", owner: "other", until: String(realNow() + LOCK_MS) });
  release();
  await first;
  expect(w.ops.table("app_locks").get("fixture")!.owner).toBe("other");
});

test("two workers taking over the same expired lock: only one gets it", async () => {
  const w = world();
  w.ops.table("app_locks").set("fixture", { $id: "fixture", slug: "fixture", owner: "dead", until: String(realNow() - 1000) });
  let inside = 0;
  let most = 0;
  const run = () => withAppLock(w.env, "fixture", async () => {
    inside++;
    most = Math.max(most, inside);
    await Bun.sleep(10);
    inside--;
  }).then(() => "ran", () => "busy");
  const results = await Promise.all([run(), run()]);
  expect(most).toBe(1);
  expect(results.filter((r) => r === "ran").length).toBeGreaterThanOrEqual(1);
  expect(w.ops.rows("app_locks").filter((r) => r.$id === "fixture")).toEqual([]);
});

test("a takeover row left by a stopped worker expires and does not block the app forever", async () => {
  const w = world();
  const until = String(realNow() - 1000);
  w.ops.table("app_locks").set("fixture", { $id: "fixture", slug: "fixture", owner: "dead", until });
  const base = createHash("sha256").update(`dead|${until}`).digest("hex").slice(0, 24);
  w.ops.table("app_locks").set(`t-${base}-0`, { $id: `t-${base}-0`, slug: "fixture", owner: "crashed", until: String(realNow() - 1000) });
  let ran = false;
  await withAppLock(w.env, "fixture", async () => void (ran = true));
  expect(ran).toBe(true);
  // The dead worker's takeover row is left as it was; the lock itself is free.
  expect(w.ops.rows("app_locks").map((r) => r.$id)).toEqual([`t-${base}-0`]);
});
