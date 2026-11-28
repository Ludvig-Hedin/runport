import { SafeError } from "../ops/errors";
import { type Deployment, deployments, type Gql } from "../ops/hosting";

// The worker's Railway access, with the workspace token that only the private
// worker service holds. Error text from Railway never leaves this file.

const API = "https://backboard.railway.com/graphql/v2";

/** Pro plan prices, used to turn usage into dollars. Railway's own bill is the truth. */
const PRICE = {
  cpuPerVcpuMinute: 20 / (30 * 24 * 60),
  memoryPerGbMinute: 10 / (30 * 24 * 60),
  egressPerGb: 0.05,
  diskPerGbMinute: 0.15 / (30 * 24 * 60),
};

/** Runport's own projects: counted in the cost, never acted on. */
export const PLATFORM_PROJECTS = new Set(["runport", "runport-dashboard"]);

export class RailwayError extends SafeError {}

export type ServiceInfo = { id: string; name: string; domains: string[] };
export type RailwayProject = {
  id: string;
  name: string;
  environments: { id: string; name: string }[];
  services: ServiceInfo[];
  volumes: number;
  instances: { serviceId: string; environmentId: string; domains: string[] }[];
};

type ProjectsQuery = {
  workspace: { projects: { edges: { node: {
    id: string; name: string;
    environments: { edges: { node: { id: string; name: string } }[] };
    volumes: { edges: unknown[] };
    services: { edges: { node: { id: string; name: string; serviceInstances: { edges: { node: { environmentId: string; domains: { customDomains: { domain: string }[]; serviceDomains: { domain: string }[] } } }[] } } }[] };
  } }[] } };
};

export function makeGql(token: string | undefined): Gql {
  return async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    if (!token) throw new RailwayError("Railway is not connected yet.");
    const res = await fetch(API, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => {
      throw new RailwayError("Railway did not answer.");
    });
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] };
    if (!res.ok || body.errors?.length || !body.data) {
      const denied = body.errors?.some((e) => /not authorized/i.test(e.message)) || res.status === 401 || res.status === 403;
      throw new RailwayError(denied ? "Railway refused the worker's access." : `Railway answered with an error (${res.status}).`);
    }
    return body.data;
  };
}

export async function workspaceProjects(gql: Gql, workspaceId: string): Promise<RailwayProject[]> {
  const data = await gql<ProjectsQuery>(
    `query($w: String!) { workspace(workspaceId: $w) { projects { edges { node {
      id name
      environments { edges { node { id name } } }
      volumes { edges { node { id } } }
      services { edges { node { id name serviceInstances { edges { node {
        environmentId
        domains { customDomains { domain } serviceDomains { domain } }
      } } } } } }
    } } } } }`,
    { w: workspaceId },
  );
  return data.workspace.projects.edges.map(({ node }) => {
    const instances = node.services.edges.flatMap(({ node: s }) =>
      s.serviceInstances.edges.map(({ node: i }) => ({
        serviceId: s.id,
        environmentId: i.environmentId,
        domains: [...i.domains.customDomains.map((d) => d.domain), ...i.domains.serviceDomains.map((d) => d.domain)],
      })),
    );
    return {
      id: node.id,
      name: node.name,
      environments: node.environments.edges.map((e) => e.node),
      volumes: node.volumes.edges.length,
      services: node.services.edges.map(({ node: s }) => ({ id: s.id, name: s.name, domains: instances.filter((i) => i.serviceId === s.id).flatMap((i) => i.domains) })),
      instances,
    };
  });
}

export type BillingPeriod = { start: string; end: string; accountTotal: number };

export async function billingPeriod(gql: Gql, workspaceId: string): Promise<BillingPeriod> {
  const data = await gql<{ workspace: { customer: { currentUsage: number; billingPeriod: { start: string; end: string } } } }>(
    `query($w: String!) { workspace(workspaceId: $w) { customer { currentUsage billingPeriod { start end } } } }`,
    { w: workspaceId },
  );
  const c = data.workspace.customer;
  return { start: c.billingPeriod.start, end: c.billingPeriod.end, accountTotal: c.currentUsage };
}

/** Approximate dollars per project for the current billing period. */
export async function costByProject(gql: Gql, workspaceId: string, period: BillingPeriod): Promise<Map<string, number>> {
  const data = await gql<{ usage: { measurement: string; value: number; tags: { projectId: string | null } }[] }>(
    `query($w: String!, $s: DateTime!, $e: DateTime!) {
      usage(workspaceId: $w, startDate: $s, endDate: $e, groupBy: [PROJECT_ID], measurements: [CPU_USAGE, MEMORY_USAGE_GB, NETWORK_TX_GB, DISK_USAGE_GB]) {
        measurement value tags { projectId }
      }
    }`,
    { w: workspaceId, s: period.start, e: new Date().toISOString() },
  );
  const cost = new Map<string, number>();
  for (const row of data.usage) {
    if (!row.tags.projectId) continue;
    const rate =
      row.measurement === "CPU_USAGE" ? PRICE.cpuPerVcpuMinute
      : row.measurement === "MEMORY_USAGE_GB" ? PRICE.memoryPerGbMinute
      : row.measurement === "NETWORK_TX_GB" ? PRICE.egressPerGb
      : row.measurement === "DISK_USAGE_GB" ? PRICE.diskPerGbMinute
      : 0;
    cost.set(row.tags.projectId, (cost.get(row.tags.projectId) ?? 0) + row.value * rate);
  }
  return cost;
}

function platformService(projects: RailwayProject[], name: string) {
  const project = projects.find((p) => p.name === "runport");
  const service = project?.services.find((s) => s.name === name);
  const environmentId = project?.environments.find((e) => e.name === "production")?.id;
  return project && service && environmentId ? { projectId: project.id, environmentId, serviceId: service.id } : null;
}

export async function platformServiceUp(gql: Gql, projects: RailwayProject[], name: string): Promise<boolean | null> {
  const pins = platformService(projects, name);
  if (!pins) return null;
  return (await deployments(gql, pins)).some((d) => d.status === "SUCCESS" && !d.deploymentStopped);
}

type LogLine = { timestamp: string; attributes: { key: string; value: string }[] };

/** The newest "backup ok" or "backup failed" the nightly job logged. A redeploy is not a backup. */
export async function lastBackup(gql: Gql, projects: RailwayProject[]): Promise<{ ok: boolean; at: string } | null> {
  const pins = platformService(projects, "backup");
  if (!pins) throw new RailwayError("The backup job was not found on Railway.");
  const list: Deployment[] = await deployments(gql, pins);
  for (const d of list.slice(0, 4)) {
    const logs = await gql<{ deploymentLogs: LogLine[] }>(
      `query($d: String!) { deploymentLogs(deploymentId: $d, limit: 500) { timestamp attributes { key value } } }`,
      { d: d.id },
    );
    const results = logs.deploymentLogs
      .map((line) => ({ at: line.timestamp, result: line.attributes.find((a) => a.key === "result")?.value?.replace(/^"|"$/g, "") }))
      .filter((l) => l.result === "backup ok" || l.result === "backup failed");
    const newest = results.at(-1);
    if (newest) return { ok: newest.result === "backup ok", at: newest.at };
  }
  return null;
}

/** Deletes a Railway project and confirms it is gone. An access error throws, never looks like "gone". */
export async function deleteRailwayProject(gql: Gql, workspaceId: string, projectId: string): Promise<void> {
  const exists = async () =>
    (await gql<{ workspace: { projects: { edges: { node: { id: string } }[] } } }>(
      `query($w: String!) { workspace(workspaceId: $w) { projects { edges { node { id } } } } }`,
      { w: workspaceId },
    )).workspace.projects.edges.some((e) => e.node.id === projectId);
  if (!(await exists())) return;
  await gql(`mutation($id: String!) { projectDelete(id: $id) }`, { id: projectId });
  for (let i = 0; i < 10; i++) {
    if (!(await exists())) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new RailwayError("Railway did not confirm the hosting was removed.");
}
