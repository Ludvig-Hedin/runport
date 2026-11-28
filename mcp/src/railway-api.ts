import { homedir } from "node:os";
import { join } from "node:path";

export async function railwayApi<T>(query: string, variables: object): Promise<T> {
  let token = process.env.RAILWAY_API_TOKEN;
  if (!token) {
    const login = JSON.parse(await Bun.file(join(homedir(), ".railway", "config.json")).text()) as {
      user?: { accessToken?: string; token?: string };
    };
    token = login.user?.accessToken ?? login.user?.token;
  }
  if (!token) throw new Error("Could not find the Railway CLI login.");
  const response = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }), redirect: "error", signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new Error("Could not reach the Railway API."); });
  const body = await response.json().catch(() => null) as { data?: T; errors?: unknown[] } | null;
  // Railway errors may echo inputs containing write-only webhook headers.
  if (!response.ok || !body?.data || body.errors?.length) throw new Error(`Railway API refused the request (${response.status}).`);
  return body.data;
}

/**
 * Creates one Railway project, once. If Railway refuses or the answer is
 * unclear, it stops and names the project, so a person can check whether it
 * was made after all; it never tries again and never lists the workspace.
 */
export async function createRailwayProject(name: string, workspaceId: string): Promise<{ id: string; environmentId: string }> {
  type Created = { id: string; environments: { edges: { node: { id: string; name: string } }[] } };
  let created: Created;
  try {
    created = (await railwayApi<{ projectCreate: Created }>(
      "mutation($i: ProjectCreateInput!) { projectCreate(input: $i) { id environments { edges { node { id name } } } } }",
      { i: { name, workspaceId } },
    )).projectCreate;
  } catch {
    throw new Error(`Railway did not confirm creating project "${name}". It may or may not exist: check the Runport workspace for that name before running again.`);
  }
  const env = created.environments.edges.find((e) => e.node.name === "production");
  if (!created.id || !env) throw new Error(`Railway's answer for project "${name}" is incomplete. Check the Runport workspace for that name before running again.`);
  return { id: created.id, environmentId: env.node.id };
}
