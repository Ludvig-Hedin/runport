import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { type Deployment, type Gql, OPS } from "../lib/ops/hosting";
import { seal } from "../lib/ops/sealed";
import { ACT_DEADLINE_MS, handleRequests, recoverStranded, refreshStatus } from "../lib/worker/jobs";
import { forApp, newRuntime, settle, type WorkerEnv } from "../lib/worker/ops";
import { PROJECT_BY_ID } from "../lib/worker/railway";
import { OutOfScope, scopedGql, testbedSource } from "../lib/worker/source";
import { fakeAppwrite } from "./fake-appwrite";

// The worker against fakes: an in-memory Appwrite (dashboard and ops
// projects) and a fake Railway that knows two fixture projects and one
// "production" project the testbed must never reach. Every call that reaches
// the fake Railway is recorded, so the tests can prove what a testbed never
// sends.

const PA = "fixture-a";
const PB = "fixture-b";
const PROD = "real-production-project";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });

type Dep = Deployment & { projectId: string };
const dep = (projectId: string, id: string, status: string, stopped = false): Dep => ({ projectId, id, status, createdAt: "2026-11-27T10:00:00Z", deploymentStopped: stopped });

function fakeRailway(initial: Dep[], opts: { redeployStatus?: string } = {}) {
  const list = initial.map((d) => ({ ...d }));
  const calls: { query: string; vars: Record<string, unknown> }[] = [];
  let n = 0;
  const gql: Gql = async <T,>(query: string, vars: Record<string, unknown> = {}): Promise<T> => {
    calls.push({ query, vars });
    const field = /\{\s*(\w+)/.exec(query)?.[1] ?? "";
    const d = list.find((x) => x.id === vars.id);
    switch (field) {
      case "project": {
        const id = vars.id as string;
        const slug = id === PA ? "alpha" : id === PB ? "beta" : "prod";
        return { project: {
          id, name: `${slug}-app`,
          environments: { edges: [{ node: { id: "env", name: "production" } }] },
          volumes: { edges: [] },
          services: { edges: [{ node: { id: `svc-${id}`, name: "web", serviceInstances: { edges: [{ node: { environmentId: "env", domains: { customDomains: [], serviceDomains: [{ domain: `${slug}.up.railway.app` }] } } }] } } }] },
        } } as T;
      }
      case "deployments":
        return { deployments: { edges: list.filter((x) => x.projectId === vars.p).map(({ projectId: _p, ...node }) => ({ node })) } } as T;
      case "deployment":
        return { deployment: d ? { ...d, environmentId: "env", serviceId: `svc-${d.projectId}` } : null } as T;
      case "deploymentStop": d!.deploymentStopped = true; return { deploymentStop: true } as T;
      case "deploymentRemove": d!.status = "REMOVED"; return { deploymentRemove: true } as T;
      case "deploymentCancel": d!.status = "REMOVED"; return { deploymentCancel: true } as T;
      case "deploymentRedeploy": {
        const fresh = { ...d!, id: `new-${++n}`, status: opts.redeployStatus ?? "SUCCESS", deploymentStopped: false };
        list.unshift(fresh);
        return { deploymentRedeploy: { id: fresh.id } } as T;
      }
      default:
        throw new Error(`the fake Railway got an unexpected call: ${field}`);
    }
  };
  return { gql, list, calls };
}

const realNow = Date.now.bind(Date);
const realFetch = globalThis.fetch;
afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
});

async function world(deps: Dep[] = [dep(PA, "a1", "SUCCESS"), dep(PB, "b1", "SUCCESS")], opts: { redeployStatus?: string; resumeWaitMs?: number } = {}) {
  const dash = fakeAppwrite("dash");
  const ops = fakeAppwrite("ops");
  const railway = fakeRailway(deps, opts);
  for (const [slug, id] of [["alpha", PA], ["beta", PB]] as const) {
    ops.table("apps").set(slug, {
      $id: slug, slug, name: slug === "alpha" ? "Alpha" : "Beta", repoUrl: null, workspaceId: "ws",
      railwayProjectId: id, environmentId: "env", serviceId: `svc-${id}`, appwriteProjectId: `${slug}-aw`, analyticsSiteId: null,
    });
  }
  const gql = scopedGql(railway.gql, [PA, PB]);
  const env: WorkerEnv = {
    endpoint: "https://appwrite.test/v1", workspaceId: "ws", owners: "owner@example.test",
    gql, source: testbedSource(gql, [PA, PB]), dash: dash.api, ops: ops.api, requestKey: privateKey,
    runtime: { ...newRuntime(), resumeWaitMs: opts.resumeWaitMs, backoffMs: () => 5 },
  };
  // The JWT check asks Appwrite who the JWT belongs to.
  globalThis.fetch = (async () => Response.json({ $id: "owner-id", email: "owner@example.test", emailVerification: true })) as unknown as typeof fetch;
  return { env, dash, ops, railway };
}

function request(w: Awaited<ReturnType<typeof world>>, id: string, slug: string, action: "pause" | "resume", createdAtMs = realNow() - 1000) {
  const sealed = seal(publicKey, { jwt: `jwt-${id}`, slug, action, confirm: null, ownerUserId: "owner-id", createdAtMs });
  w.dash.table("requests").set(id, { $id: id, slug, action, ownerUserId: "owner-id", sealed, state: "queued", createdAtMs: String(createdAtMs), updatedAtMs: String(createdAtMs) });
}
const state = (w: Awaited<ReturnType<typeof world>>, id: string) => w.dash.table("requests").get(id)!;

// --- 1. A testbed worker only reaches its own fixture projects -----------------

test("the testbed guard allows only the known operations, with exactly their variables, on allowed projects", async () => {
  const { gql, calls } = fakeRailway([dep(PA, "a1", "SUCCESS"), dep(PROD, "p1", "SUCCESS")]);
  const scoped = scopedGql(gql, [PA]);
  const refused = [
    [`query($w: String!) { workspace(workspaceId: $w) { projects { edges { node { id } } } } }`, { w: "ws" }],
    [`query($w: String!) { usage(workspaceId: $w) { value } }`, { w: "ws" }],
    [`query($d: String!) { deploymentLogs(deploymentId: $d) { message } }`, { d: "a1" }],
    // A known field with a different selection is a different operation.
    [`query($id: String!) { project(id: $id) { id name } }`, { id: PA }],
    // Two operations in one document.
    [`${PROJECT_BY_ID} query { me { id } }`, { id: PA }],
    [PROJECT_BY_ID, { id: PROD }],
    [PROJECT_BY_ID, { id: PA, extra: "x" }],
    [OPS.deployments, { p: PROD, e: "env", s: "svc" }],
    [OPS.stop, { id: "p1" }],
    [OPS.redeploy, { id: "does-not-exist" }],
  ] as const;
  for (const [query, vars] of refused) await expect(scoped(query, vars as Record<string, unknown>)).rejects.toBeInstanceOf(OutOfScope);
  expect(await scoped(PROJECT_BY_ID, { id: PA })).toBeTruthy();
  // A deployment can be touched only after it was seen listed for an allowed project.
  await expect(scoped(OPS.stop, { id: "a1" })).rejects.toBeInstanceOf(OutOfScope);
  await scoped(OPS.deployments, { p: PA, e: "env", s: "svc" });
  expect(await scoped(OPS.stop, { id: "a1" })).toBeTruthy();
  // It never looked a deployment up by id just to check it.
  expect(calls.some((c) => c.query.includes("deployment(id"))).toBe(false);
});

test("testbed mode with no project list refuses to start instead of reading production", () => {
  expect(() => scopedGql(async () => ({}) as never, [])).toThrow(OutOfScope);
  expect(() => scopedGql(async () => ({}) as never, [" ", ""])).toThrow(OutOfScope);
});

test("a whole testbed refresh, Pause and Resume only ever reach the fixture projects", async () => {
  const w = await world();
  await refreshStatus(w.env);
  const platform = w.dash.table("platform").get("runport")!;
  expect(platform.railwayError).toBeNull();
  expect(platform.backupAt).toBe("2026-11-28T02:03:00.000Z"); // recorded, not read from the real backup job
  expect(w.dash.table("app_status").get("alpha")!.status).toBe("live");

  request(w, "p", "alpha", "pause");
  await handleRequests(w.env);
  await settle(w.env);
  expect(state(w, "p").state).toBe("done");
  expect(w.dash.table("app_status").get("alpha")!.status).toBe("paused");

  request(w, "r", "alpha", "resume");
  await handleRequests(w.env);
  await settle(w.env);
  expect(state(w, "r").state).toBe("done");
  expect(w.dash.table("app_status").get("alpha")!.status).toBe("live");
  expect(w.ops.rows("app_state")).toEqual([]);

  // Every call the fake Railway saw names only the fixtures.
  const allowedIds = new Set([PA, PB]);
  const deploymentsOf = new Set(w.railway.list.filter((d) => allowedIds.has(d.projectId)).map((d) => d.id));
  for (const c of w.railway.calls) {
    if ("p" in c.vars) expect(allowedIds.has(c.vars.p as string)).toBe(true);
    if (c.query.includes("project(id")) expect(allowedIds.has(c.vars.id as string)).toBe(true);
    if (c.query.includes("deployment(id") || c.query.startsWith("mutation")) expect(deploymentsOf.has(c.vars.id as string)).toBe(true);
  }
  expect(w.railway.calls.some((c) => c.query.includes("deploymentStop"))).toBe(true);
  expect(w.railway.calls.some((c) => c.query.includes("deploymentRedeploy"))).toBe(true);
});

// --- 2. One process: request handling inside it ------------------------------

test("a request is taken only once running is saved; an unclear write is read back", async () => {
  const w = await world();
  request(w, "p", "alpha", "pause");
  // The "running" write fails outright: the request is not taken and nothing runs.
  const realSend = w.dash.api.send;
  w.dash.api.send = async () => { throw new Error("network"); };
  await handleRequests(w.env);
  w.dash.api.send = realSend;
  expect(w.env.runtime.taken.has("p")).toBe(false);
  await settle(w.env);
  expect(w.railway.calls.some((c) => c.query.startsWith("mutation"))).toBe(false);
  // The write landed but its answer was lost: read back, taken, and it runs.
  request(w, "q", "alpha", "pause");
  w.dash.api.send = async (method, path, body) => {
    await realSend(method, path, body);
    if ((body as { data?: { state?: string } })?.data?.state === "running") throw new Error("lost answer");
    return null as never;
  };
  await handleRequests(w.env);
  w.dash.api.send = realSend;
  expect(w.env.runtime.taken.has("q")).toBe(true);
  await settle(w.env);
  expect(state(w, "q").state).toBe("done");
});

test("the app's new status is written before the result, and nothing overwrites the result", async () => {
  const w = await world();
  const order: string[] = [];
  const realSend = w.dash.api.send;
  w.dash.api.send = async (method, path, body) => {
    const data = (body as { data?: Record<string, unknown> })?.data ?? {};
    if (path.includes("/app_status/") && data.status) order.push(`status:${data.status}`);
    if (path.includes("/requests/") && data.state) order.push(`request:${data.state}`);
    return realSend(method, path, body);
  };
  request(w, "p", "alpha", "pause");
  await handleRequests(w.env);
  await settle(w.env);
  // (A first status write may be tried twice: update, then create.)
  expect(order.filter((x, i) => x !== order[i - 1])).toEqual(["request:running", "status:paused", "request:done"]);
});

test("work for one app runs one job at a time; different apps run side by side", async () => {
  const w = await world();
  const log: string[] = [];
  const job = (name: string, ms: number) => async () => {
    log.push(`${name}:start`);
    await Bun.sleep(ms);
    log.push(`${name}:end`);
  };
  await Promise.all([forApp(w.env, "alpha", job("a1", 30)), forApp(w.env, "alpha", job("a2", 5)), forApp(w.env, "beta", job("b1", 5))]);
  expect(log.indexOf("a1:end")).toBeLessThan(log.indexOf("a2:start"));
  expect(log.indexOf("b1:end")).toBeLessThan(log.indexOf("a1:end"));
});

// --- 4. Resume that is still starting is reported as such ---------------------

test("a resume whose app has not come up yet is reported as still starting, and the pause record stays", async () => {
  const w = await world([dep(PA, "a1", "REMOVED"), dep(PB, "b1", "SUCCESS")], { redeployStatus: "DEPLOYING", resumeWaitMs: 0 });
  w.ops.table("app_state").set("alpha", { $id: "alpha", slug: "alpha", pausedDeploymentId: "a1", pausedAt: "x" });
  request(w, "r", "alpha", "resume");
  await handleRequests(w.env);
  await settle(w.env);
  expect(state(w, "r").state).toBe("starting");
  expect(w.ops.table("app_state").get("alpha")).toBeTruthy();
  expect(w.dash.table("app_status").get("alpha")!.status).toBe("deploying");
});

// --- 5. A slow action never expires other requests ------------------------------

test("a slow resume does not hold up another app, and a request waiting behind its own app still runs", async () => {
  const w = await world([dep(PA, "a1", "REMOVED"), dep(PB, "b1", "SUCCESS")], { redeployStatus: "DEPLOYING", resumeWaitMs: 200 });
  w.ops.table("app_state").set("alpha", { $id: "alpha", slug: "alpha", pausedDeploymentId: "a1", pausedAt: "x" });
  request(w, "slow", "alpha", "resume");
  request(w, "other", "beta", "pause");
  request(w, "behind", "alpha", "pause");
  expect(await handleRequests(w.env)).toBe(3);
  // All three were accepted at once; none waits in "queued".
  for (const id of ["slow", "other", "behind"]) expect(state(w, id).state).toBe("running");
  // Much later than any deadline, the queued work still runs.
  Date.now = () => realNow() + ACT_DEADLINE_MS * 4;
  await settle(w.env);
  expect(state(w, "other").state).toBe("done");
  expect(state(w, "slow").state).toBe("starting");
  expect(state(w, "behind").state).toBe("done");
  expect(Number(state(w, "other").updatedAtMs)).toBeLessThanOrEqual(Number(state(w, "slow").updatedAtMs));
}, 30_000);

test("a request older than the deadline when the worker first takes it is refused, with nothing changed", async () => {
  const w = await world();
  request(w, "old", "alpha", "pause", realNow() - ACT_DEADLINE_MS - 5000);
  await handleRequests(w.env);
  await settle(w.env);
  expect(state(w, "old").state).toBe("refused");
  expect(w.railway.calls.some((c) => c.query.startsWith("mutation"))).toBe(false);
});

// --- 3. Recovery -------------------------------------------------------------

test("recovery settles every running row with no job in this process, whatever its timestamp, without holding up the loop", async () => {
  const w = await world([dep(PA, "a1", "SUCCESS", true), dep(PB, "b1", "DEPLOYING")]);
  w.ops.table("app_state").set("alpha", { $id: "alpha", slug: "alpha", pausedDeploymentId: "a1", pausedAt: "x" });
  const after = String(w.env.runtime.startedAtMs + 5000); // newer than this process: still abandoned
  const t = w.dash.table("requests");
  t.set("p", { $id: "p", slug: "alpha", action: "pause", state: "running", updatedAtMs: after });
  t.set("r", { $id: "r", slug: "alpha", action: "resume", state: "running", updatedAtMs: "1" });
  t.set("d", { $id: "d", slug: "beta", action: "resume", state: "running", updatedAtMs: after });
  t.set("mine", { $id: "mine", slug: "alpha", action: "pause", state: "running", updatedAtMs: after });
  w.env.runtime.taken.add("mine"); // this process has a job for it
  // Returns at once: the work sits in each app's queue.
  expect(await recoverStranded(w.env)).toBe(3);
  await settle(w.env);
  expect(state(w, "p").state).toBe("done"); // the app is paused
  expect(state(w, "r").state).toBe("failed"); // it is not running
  expect(state(w, "d").state).toBe("starting"); // deploying is not a finished resume
  expect(state(w, "mine").state).toBe("running");
  // Each is settled once.
  expect(await recoverStranded(w.env)).toBe(0);
});

test("recovery writes the app's status before it publishes the result", async () => {
  const w = await world([dep(PA, "a1", "SUCCESS"), dep(PB, "b1", "DEPLOYING")]);
  const order: string[] = [];
  const realSend = w.dash.api.send;
  w.dash.api.send = async (method, path, body) => {
    const data = (body as { data?: Record<string, unknown> })?.data ?? {};
    if (path.includes("/app_status/") && data.status) order.push(`status:${data.status}`);
    if (path.includes("/requests/") && data.state) order.push(`request:${data.state}`);
    return realSend(method, path, body);
  };
  w.dash.table("requests").set("d", { $id: "d", slug: "beta", action: "resume", state: "running", updatedAtMs: "1" });
  await recoverStranded(w.env);
  await settle(w.env);
  expect(order.filter((x, i) => x !== order[i - 1])).toEqual(["status:deploying", "request:starting"]);
});

test("recovery publishes its result only after the status it read is saved, even when status writes fail at first", async () => {
  const w = await world([dep(PA, "a1", "SUCCESS"), dep(PB, "b1", "DEPLOYING")]);
  const order: string[] = [];
  let failures = 0;
  const realSend = w.dash.api.send;
  w.dash.api.send = async (method, path, body) => {
    const data = (body as { data?: Record<string, unknown> })?.data ?? {};
    if (path.includes("/app_status/") && data.status) {
      if (failures < 2) {
        failures++;
        throw new Error("Appwrite is busy");
      }
      order.push(`status:${data.status}`);
    }
    if (path.includes("/requests/") && data.state) order.push(`request:${data.state}`);
    return realSend(method, path, body);
  };
  w.dash.table("requests").set("d", { $id: "d", slug: "beta", action: "resume", state: "running", updatedAtMs: "1" });
  await recoverStranded(w.env);
  await settle(w.env);
  expect(failures).toBe(2);
  expect(order.filter((x, i) => x !== order[i - 1])).toEqual(["status:deploying", "request:starting"]);
  expect(w.dash.table("app_status").get("beta")?.status).toBe("deploying");
});

test("a final result is written again until it holds", async () => {
  const w = await world();
  let failures = 0;
  const realSend = w.dash.api.send;
  w.dash.api.send = async (method, path, body) => {
    if ((body as { data?: { state?: string } })?.data?.state === "done" && failures < 3) {
      failures++;
      throw new Error("Appwrite is busy");
    }
    return realSend(method, path, body);
  };
  request(w, "p", "alpha", "pause");
  await handleRequests(w.env);
  await settle(w.env);
  expect(failures).toBe(3);
  expect(state(w, "p").state).toBe("done");
});
