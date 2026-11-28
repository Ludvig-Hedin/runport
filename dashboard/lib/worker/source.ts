import { SafeError } from "../ops/errors";
import type { Gql } from "../ops/hosting";
import {
  type BillingPeriod,
  billingPeriod,
  costByProject,
  lastBackup,
  platformServiceUp,
  projectById,
  type RailwayProject,
  workspaceProjects,
} from "./railway";

// Where the worker's Railway facts come from.
//
// Production reads the whole Runport workspace: every project, the bill and
// the nightly backup job's log. A testbed worker must never see any of that.
// It gets `testbedSource` and a `scopedGql` that only answers for the Railway
// projects the testbed made (its fixture app), by id; billing and backup are
// fixed, recorded values. Anything else throws `OutOfScope`, so a testbed
// that tries to read another project fails loudly instead of reading it.

export type RailwaySource = {
  projects(): Promise<RailwayProject[]>;
  billing(): Promise<{ period: BillingPeriod; cost: Map<string, number> }>;
  backup(projects: RailwayProject[]): Promise<{ ok: boolean; at: string } | null>;
  mailUp(projects: RailwayProject[]): Promise<boolean | null>;
};

export function liveSource(gql: Gql, workspaceId: string): RailwaySource {
  return {
    projects: () => workspaceProjects(gql, workspaceId),
    async billing() {
      const period = await billingPeriod(gql, workspaceId);
      return { period, cost: await costByProject(gql, workspaceId, period) };
    },
    backup: (projects) => lastBackup(gql, projects),
    mailUp: (projects) => platformServiceUp(gql, projects, "mail-gateway"),
  };
}

/** Fixed values shown by a testbed dashboard instead of the real bill and backup. */
export const RECORDED = {
  period: { start: "2026-11-05T00:00:00.000Z", end: "2026-12-05T00:00:00.000Z", accountTotal: 0 },
  backup: { ok: true, at: "2026-11-28T02:03:00.000Z" },
} as const;

export function testbedSource(gql: Gql, projectIds: string[]): RailwaySource {
  return {
    async projects() {
      const found = await Promise.all(projectIds.map((id) => projectById(gql, id)));
      return found.filter((p): p is RailwayProject => p !== null);
    },
    billing: async () => ({ period: { ...RECORDED.period }, cost: new Map(projectIds.map((id) => [id, 0])) }),
    backup: async () => ({ ...RECORDED.backup }),
    mailUp: async () => null,
  };
}

export class OutOfScope extends SafeError {}

/** The Railway calls the testbed worker may make, and how each is checked. */
const BY_PROJECT_VARIABLE: Record<string, string> = { project: "id", deployments: "p" };
const BY_DEPLOYMENT = new Set(["deployment", "deploymentCancel", "deploymentStop", "deploymentRemove", "deploymentRedeploy"]);

function rootField(query: string): string {
  const m = /^\s*(?:query|mutation)?\s*(?:\([^)]*\))?\s*\{\s*(\w+)/.exec(query);
  return m?.[1] ?? "";
}

/**
 * Wraps the worker's Railway access so it only reaches the given projects.
 * Project reads must name an allowed project id; anything done to a
 * deployment first looks the deployment up and checks its project.
 */
export function scopedGql(inner: Gql, allowedProjectIds: string[]): Gql {
  const allowed = new Set(allowedProjectIds);
  if (!allowed.size) throw new OutOfScope("A testbed worker needs at least one project it may use.");
  const deploymentProject = async (id: unknown): Promise<string | null> => {
    if (typeof id !== "string") return null;
    const r = await inner<{ deployment: { projectId: string } | null }>(`query($id: String!) { deployment(id: $id) { projectId } }`, { id });
    return r.deployment?.projectId ?? null;
  };
  return async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const field = rootField(query);
    const byVar = BY_PROJECT_VARIABLE[field];
    if (byVar) {
      if (!allowed.has(String(variables[byVar]))) throw new OutOfScope(`The testbed may not read Railway project ${String(variables[byVar])}.`);
      return inner<T>(query, variables);
    }
    if (BY_DEPLOYMENT.has(field)) {
      const project = await deploymentProject(variables.id);
      if (!project || !allowed.has(project)) throw new OutOfScope("The testbed may not touch a deployment of another Railway project.");
      return inner<T>(query, variables);
    }
    throw new OutOfScope(`The testbed may not make the Railway call "${field || "unknown"}".`);
  };
}
