import { afterEach, expect, test } from "bun:test";
import { createRailwayProject } from "../src/railway-api";

// createRailwayProject asks Railway once. On a refusal or an unclear answer
// it stops and names the project; it never retries and never lists the
// workspace.

const realFetch = globalThis.fetch;
const realToken = process.env.RAILWAY_API_TOKEN;
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realToken === undefined) delete process.env.RAILWAY_API_TOKEN;
  else process.env.RAILWAY_API_TOKEN = realToken;
});

function fakeRailway(answer: unknown) {
  const queries: string[] = [];
  process.env.RAILWAY_API_TOKEN = "test-token";
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    queries.push(JSON.parse(init.body).query);
    return Response.json(answer);
  }) as unknown as typeof fetch;
  return queries;
}

test("a refused create stops, names the project, and is not tried again", async () => {
  const queries = fakeRailway({ errors: [{ message: "Problem processing request" }] });
  await expect(createRailwayProject("dtest-1234abcd", "ws")).rejects.toThrow('"dtest-1234abcd"');
  expect(queries.length).toBe(1);
  expect(queries.some((q) => q.includes("workspace("))).toBe(false);
});

test("an incomplete answer also stops", async () => {
  const queries = fakeRailway({ data: { projectCreate: { id: "p1", environments: { edges: [] } } } });
  await expect(createRailwayProject("dfx-1234abcd-app", "ws")).rejects.toThrow('"dfx-1234abcd-app"');
  expect(queries.length).toBe(1);
});

test("a clear answer returns the project and its production environment", async () => {
  fakeRailway({ data: { projectCreate: { id: "p1", environments: { edges: [{ node: { id: "e1", name: "production" } }] } } } });
  expect(await createRailwayProject("dtest-1234abcd", "ws")).toEqual({ id: "p1", environmentId: "e1" });
});
