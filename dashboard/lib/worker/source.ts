import { SafeError } from "../ops/errors";
import { type Gql, OPS } from "../ops/hosting";
import {
  type BillingPeriod,
  billingPeriod,
  costByProject,
  lastBackup,
  platformServiceUp,
  PROJECT_BY_ID,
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

const normal = (doc: string) => doc.replace(/\s+/g, " ").trim();

type Rule = { vars: string[]; project?: string; deployment?: string };
/**
 * The only Railway operations a testbed worker may send: exactly these
 * documents (compared whole, whitespace aside) with exactly these variables.
 * `project` names the variable that must be an allowed project id;
 * `deployment` names one that must be a deployment this guard has already
 * seen listed for an allowed project (or created there by a redeploy).
 */
const RULES = new Map<string, Rule>([
  [normal(PROJECT_BY_ID), { vars: ["id"], project: "id" }],
  [normal(OPS.deployments), { vars: ["p", "e", "s"], project: "p" }],
  [normal(OPS.deploymentById), { vars: ["id"], deployment: "id" }],
  [normal(OPS.cancel), { vars: ["id"], deployment: "id" }],
  [normal(OPS.stop), { vars: ["id"], deployment: "id" }],
  [normal(OPS.remove), { vars: ["id"], deployment: "id" }],
  [normal(OPS.redeploy), { vars: ["id"], deployment: "id" }],
]);

/**
 * Wraps the worker's Railway access so it only reaches the given projects.
 * Anything that is not one of the known operations, has other variables,
 * names another project, or names a deployment not seen listed for an
 * allowed project is refused before anything is sent. It never looks a
 * deployment up just to check it.
 */
export function scopedGql(inner: Gql, allowedProjectIds: string[]): Gql {
  const allowed = new Set(allowedProjectIds.map((id) => id.trim()).filter(Boolean));
  if (!allowed.size) throw new OutOfScope("A testbed worker needs at least one project it may use.");
  const known = new Set<string>();
  return async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const doc = normal(query);
    const rule = RULES.get(doc);
    if (!rule) throw new OutOfScope("The testbed may not make that Railway call.");
    const keys = Object.keys(variables).sort();
    if (keys.join() !== [...rule.vars].sort().join() || keys.some((k) => typeof variables[k] !== "string")) throw new OutOfScope("Unexpected Railway call variables.");
    if (rule.project && !allowed.has(variables[rule.project] as string)) throw new OutOfScope("The testbed may not read another Railway project.");
    if (rule.deployment && !known.has(variables[rule.deployment] as string)) throw new OutOfScope("The testbed may only touch deployments of its own projects.");
    const out = await inner<T>(query, variables);
    // Remember the deployments of allowed projects, and new ones made from them.
    if (doc === normal(OPS.deployments)) {
      for (const e of (out as { deployments?: { edges?: { node: { id: string } }[] } }).deployments?.edges ?? []) known.add(e.node.id);
    }
    if (doc === normal(OPS.redeploy)) {
      const id = (out as { deploymentRedeploy?: { id: string } }).deploymentRedeploy?.id;
      if (id) known.add(id);
    }
    return out;
  };
}
