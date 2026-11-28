// The dashboard's own tables. `bun run setup` creates anything missing and
// leaves existing tables and data alone.

export const DATABASE_ID = "main";

export type ColumnSpec =
  | { type: "varchar"; key: string; size: number; required: boolean }
  | { type: "boolean"; key: string; required: boolean; default?: boolean };

export type TableSpec = {
  id: string;
  name: string;
  columns: ColumnSpec[];
};

const text = (key: string, size = 255, required = false): ColumnSpec => ({ type: "varchar", key, size, required });

/**
 * The public dashboard's project: only what it shows and what it asks for.
 * The private worker writes the status rows and carries out the requests.
 */
export const TABLES: TableSpec[] = [
  {
    // Owner requests for the worker. `sealed` holds the owner proof and the
    // exact request, encrypted to the worker's public key.
    id: "requests",
    name: "Requests",
    columns: [
      text("slug", 64, true),
      text("action", 16, true),
      text("sealed", 4000),
      text("ownerUserId", 64, true),
      text("state", 16, true),
      text("step", 16),
      text("error", 512),
      text("result", 4000),
      text("createdAtMs", 16, true),
      text("updatedAtMs", 16),
    ],
  },
  {
    // One row per app, written by the worker every 30 seconds.
    id: "app_status",
    name: "App status",
    columns: [
      text("slug", 64, true), text("name", 255, true), text("url", 512), text("status", 16), text("problem", 255), text("deleting", 1),
      text("lastDeployAt", 32), text("costUsd", 32), text("repoUrl", 512), text("analyticsSiteId", 64), text("updatedAtMs", 16),
    ],
  },
  {
    // One row ("runport") with cost, backup and mail status, written by the worker.
    id: "platform",
    name: "Platform",
    columns: [
      text("costUsd", 32), text("accountTotal", 32), text("periodStart", 32), text("periodEnd", 32), text("costError", 255),
      text("backupOk", 1), text("backupAt", 40), text("backupError", 255), text("mailUp", 1), text("railwayError", 255), text("updatedAtMs", 16),
    ],
  },
];

/**
 * The private "runport-ops" project, which only the worker and the Mac can
 * open: the trusted app list, delete records and leases, pause records and
 * the backups taken before a delete.
 */
export const OPS_TABLES: TableSpec[] = [
  {
    id: "apps",
    name: "Apps",
    columns: [
      text("slug", 64, true), text("name", 255, true), text("repoUrl", 512), text("git", 16), text("workspaceId", 64), text("railwayProjectId", 64),
      text("environmentId", 64), text("serviceId", 64), text("appwriteProjectId", 64), text("analyticsSiteId", 64),
    ],
  },
  {
    id: "deletions",
    name: "Deletions",
    columns: [
      text("slug", 64, true), text("name", 255, true), text("backup", 255, true), text("counts", 512, true), text("state", 16), text("gen", 16),
      text("owner", 64), text("leaseUntil", 16), text("prevStatus", 16), text("frozenServices", 512), text("savedKeys", 8000),
      text("manifestId", 64), text("manifestSha", 64), text("error", 512), text("updatedAtMs", 16),
    ],
  },
  { id: "delete_leases", name: "Delete leases", columns: [text("recordKey", 64, true), text("gen", 16, true)] },
  // One row per owner proof the worker has used, so none works twice.
  { id: "used_proofs", name: "Used proofs", columns: [text("usedAtMs", 16, true)] },
  { id: "app_state", name: "App state", columns: [text("slug", 64, true), text("pausedDeploymentId", 64), text("pausedAt", 32)] },
];
