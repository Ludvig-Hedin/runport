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

/** Railway now and then refuses a new project for a moment. Try again a few
 * times, first checking that the refused attempt did not create it anyway. */
export async function createRailwayProject(name: string, workspaceId: string): Promise<{ id: string; environmentId: string }> {
  type Created = { id: string; environments: { edges: { node: { id: string; name: string } }[] } };
  const production = (p: Created) => ({ id: p.id, environmentId: p.environments.edges.find((e) => e.node.name === "production")!.node.id });
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await railwayApi<{ projectCreate: Created }>(
        "mutation($i: ProjectCreateInput!) { projectCreate(input: $i) { id environments { edges { node { id name } } } } }",
        { i: { name, workspaceId } },
      );
      return production(r.projectCreate);
    } catch (error) {
      if (attempt >= 6) throw error;
      await Bun.sleep(15_000);
      const list = await railwayApi<{ workspace: { projects: { edges: { node: Created & { name: string } }[] } } }>(
        "query($w: String!) { workspace(workspaceId: $w) { projects { edges { node { id name environments { edges { node { id name } } } } } } } }",
        { w: workspaceId },
      ).catch(() => null);
      const made = list?.workspace.projects.edges.filter((e) => e.node.name === name) ?? [];
      if (made.length === 1) return production(made[0]!.node);
      if (made.length > 1) throw new Error(`More than one Railway project is named ${name}.`);
    }
  }
}
