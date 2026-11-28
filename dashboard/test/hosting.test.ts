import { expect, test } from "bun:test";
import { type Deployment, type Gql, hostingStatus, resumeHosting, stopHosting, waitUntilServing } from "../lib/ops/hosting";
import { shownStatus } from "../lib/worker/ops";

// A fake Railway that behaves like the real one where it matters:
// a sleeping deployment cannot be stopped, only removed; a redeploy makes a
// new deployment from the old one's image (unless the image has expired).

const pins = { projectId: "p", environmentId: "e", serviceId: "s" };

function fakeRailway(initial: Deployment[], opts: { imageExpired?: boolean; redeployStatus?: string; finishOnCancel?: boolean; older?: (Deployment & { projectId: string; environmentId: string; serviceId: string })[] } = {}) {
  const list = initial.map((d) => ({ ...d }));
  const calls: string[] = [];
  let n = 0;
  const gql: Gql = async <T,>(query: string, vars: Record<string, unknown>): Promise<T> => {
    const id = vars.id as string;
    const d = list.find((x) => x.id === id);
    if (query.includes("deploymentStop(")) {
      calls.push(`stop:${id}`);
      if (d!.status === "SLEEPING") throw new Error("Deployment is not stoppable");
      d!.deploymentStopped = true;
      return { deploymentStop: true } as T;
    }
    if (query.includes("deploymentRemove(")) {
      calls.push(`remove:${id}`);
      d!.status = "REMOVED";
      return { deploymentRemove: true } as T;
    }
    if (query.includes("deploymentRedeploy(")) {
      calls.push(`redeploy:${id}`);
      if (opts.imageExpired) throw new Error("image not found");
      const fresh = { id: `new-${++n}`, status: opts.redeployStatus ?? "SUCCESS", createdAt: "2026-11-28T12:00:00Z", deploymentStopped: false };
      list.unshift(fresh);
      return { deploymentRedeploy: { id: fresh.id } } as T;
    }
    if (query.includes("deploymentCancel(")) {
      calls.push(`cancel:${id}`);
      // finishOnCancel: the build finished just as it was cancelled, and now serves.
      d!.status = opts.finishOnCancel ? "SUCCESS" : "REMOVED";
      return { deploymentCancel: true } as T;
    }
    if (query.includes("deployment(id")) {
      calls.push(`lookup:${id}`);
      const old = opts.older?.find((x) => x.id === id);
      return { deployment: old ?? null } as T;
    }
    return { deployments: { edges: list.map((node) => ({ node: { ...node } })) } } as T;
  };
  return { gql, list, calls };
}

const dep = (id: string, status: string, stopped = false): Deployment => ({ id, status, createdAt: "2026-11-27T10:00:00Z", deploymentStopped: stopped });

test("pausing a sleeping app removes the sleeping deployment and confirms nothing serves", async () => {
  const rw = fakeRailway([dep("d1", "SLEEPING", true)]);
  expect(hostingStatus(rw.list)).toBe("sleeping");
  const paused = await stopHosting(rw.gql, pins, { delayMs: 0 });
  expect(paused?.id).toBe("d1");
  expect(rw.calls).toEqual(["remove:d1"]);
  expect(hostingStatus(rw.list)).toBe("paused");
});

test("pausing an awake app stops the deployment that is actually serving", async () => {
  // A newer deployment failed; the older one still serves traffic.
  const rw = fakeRailway([dep("d2", "FAILED"), dep("d1", "SUCCESS")]);
  expect(hostingStatus(rw.list)).toBe("live");
  const paused = await stopHosting(rw.gql, pins, { delayMs: 0 });
  expect(paused?.id).toBe("d1");
  expect(rw.calls).toEqual(["stop:d1"]);
  expect(hostingStatus(rw.list)).toBe("down");
});

test("resuming a sleeping app that was paused starts exactly that deployment again", async () => {
  const rw = fakeRailway([dep("d2", "FAILED"), dep("d1", "SLEEPING", true)]);
  const paused = await stopHosting(rw.gql, pins, { delayMs: 0 });
  const started = await resumeHosting(rw.gql, pins, paused!.id);
  expect(rw.calls).toEqual(["remove:d1", "redeploy:d1"]);
  expect(started).toEqual({ id: "new-1", already: false });
  expect(hostingStatus(rw.list)).toBe("live");
});

test("pause reports failure when Railway never confirms the stop", async () => {
  const rw = fakeRailway([dep("d1", "SUCCESS")]);
  const stuck: Gql = async (q, v) => (q.includes("deploymentStop(") ? ({ deploymentStop: true } as never) : rw.gql(q, v));
  await expect(stopHosting(stuck, pins, { tries: 2, delayMs: 0 })).rejects.toThrow("did not confirm");
});

test("resume explains an expired image instead of failing silently", async () => {
  const rw = fakeRailway([dep("d1", "REMOVED")], { imageExpired: true });
  await expect(resumeHosting(rw.gql, pins, "d1")).rejects.toThrow("expired");
});

test("resume does nothing when something already serves", async () => {
  const rw = fakeRailway([dep("d1", "SUCCESS")]);
  expect(await resumeHosting(rw.gql, pins, "d1")).toEqual({ id: "d1", already: true });
  expect(rw.calls).toEqual([]);
});

test("a full stop also cancels a build that is still on its way", async () => {
  const rw = fakeRailway([dep("d3", "BUILDING"), dep("d1", "SUCCESS")]);
  const paused = await stopHosting(rw.gql, pins, { delayMs: 0 });
  expect(paused?.id).toBe("d1");
  expect(rw.calls).toEqual(["cancel:d3", "stop:d1"]);
});

test("resume finds a paused version older than the newest 20 by its id", async () => {
  const older = [{ ...dep("old-1", "REMOVED"), projectId: "p", environmentId: "e", serviceId: "s" }];
  const rw = fakeRailway([dep("d9", "FAILED")], { older });
  await resumeHosting(rw.gql, pins, "old-1");
  expect(rw.calls).toEqual(["lookup:old-1", "redeploy:old-1"]);
});

test("resume never starts another image when the paused one is gone or belongs elsewhere", async () => {
  const elsewhere = [{ ...dep("old-1", "REMOVED"), projectId: "other", environmentId: "e", serviceId: "s" }];
  const rw = fakeRailway([dep("d9", "SUCCESS", true)], { older: elsewhere });
  await expect(resumeHosting(rw.gql, pins, "old-1")).rejects.toThrow("can no longer be found");
  expect(rw.calls.filter((c) => c.startsWith("redeploy"))).toEqual([]);
});

test("the serving version is saved before anything is stopped", async () => {
  const rw = fakeRailway([dep("d3", "BUILDING"), dep("d1", "SUCCESS")]);
  const order: string[] = [];
  const spy: Gql = async (q, v) => {
    if (q.startsWith("mutation")) order.push(q.includes("Cancel") ? "cancel" : "stop");
    return rw.gql(q, v);
  };
  await stopHosting(spy, pins, { delayMs: 0, beforeStop: async (d) => void order.push(`save:${d?.id}`) });
  expect(order).toEqual(["save:d1", "cancel", "stop"]);
});

test("an older version serving while a newer one builds: pause stops both and resume brings back the older one", async () => {
  const rw = fakeRailway([dep("d3", "BUILDING"), dep("d1", "SUCCESS")]);
  expect(hostingStatus(rw.list)).toBe("deploying");
  const paused = await stopHosting(rw.gql, pins, { delayMs: 0 });
  expect(paused?.id).toBe("d1");
  await resumeHosting(rw.gql, pins, paused!.id);
  expect(rw.calls).toEqual(["cancel:d3", "stop:d1", "redeploy:d1"]);
});

test("a build that finishes while being cancelled is saved before it is stopped", async () => {
  // Only a build is listed at first; it becomes the serving deployment during the cancel.
  const rw = fakeRailway([dep("d3", "BUILDING")], { finishOnCancel: true });
  const order: string[] = [];
  const spy: Gql = async (q, v) => {
    if (q.startsWith("mutation")) order.push(q.includes("Cancel") ? `cancel:${v.id}` : `stop:${v.id}`);
    return rw.gql(q, v);
  };
  const paused = await stopHosting(spy, pins, { delayMs: 0, beforeStop: async (d) => void order.push(`save:${d.id}`) });
  expect(paused?.id).toBe("d3");
  expect(order).toEqual(["cancel:d3", "save:d3", "stop:d3"]);
});

test("a paused app with a newer failed deploy still shows Paused, with Resume", () => {
  const list = [dep("d2", "FAILED"), dep("d1", "SUCCESS", true)];
  expect(hostingStatus(list)).toBe("down");
  expect(shownStatus(hostingStatus(list), true)).toBe("paused");
  expect(shownStatus(hostingStatus(list), false)).toBe("down");
  // Serving again wins over an old pause record.
  expect(shownStatus("live", true)).toBe("live");
});

test("resume refuses while another version is starting", async () => {
  const rw = fakeRailway([dep("d4", "BUILDING"), dep("d1", "REMOVED")]);
  await expect(resumeHosting(rw.gql, pins, "d1")).rejects.toThrow("starting right now");
  expect(rw.calls).toEqual([]);
});

test("resume reports whether the new deployment really serves", async () => {
  const ok = fakeRailway([dep("d1", "REMOVED")]);
  const started = await resumeHosting(ok.gql, pins, "d1");
  expect(await waitUntilServing(ok.gql, pins, started.id, { timeoutMs: 0, delayMs: 0 })).toBe("serving");
  const bad = fakeRailway([dep("d1", "REMOVED")], { redeployStatus: "FAILED" });
  const s2 = await resumeHosting(bad.gql, pins, "d1");
  expect(await waitUntilServing(bad.gql, pins, s2.id, { timeoutMs: 0, delayMs: 0 })).toBe("failed");
  const slow = fakeRailway([dep("d1", "REMOVED")], { redeployStatus: "DEPLOYING" });
  const s3 = await resumeHosting(slow.gql, pins, "d1");
  expect(await waitUntilServing(slow.gql, pins, s3.id, { timeoutMs: 0, delayMs: 0 })).toBe("starting");
});
