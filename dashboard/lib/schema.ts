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
  /** What the owner's own signed-in account may do. Keys are not limited by this. */
  owner?: "read" | "read-create";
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
    owner: "read-create",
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
    owner: "read",
    columns: [
      text("slug", 64, true), text("name", 255, true), text("url", 512), text("status", 16), text("problem", 255), text("deleting", 1),
      text("lastDeployAt", 32), text("costUsd", 32), text("repoUrl", 512), text("analyticsSiteId", 64), text("updatedAtMs", 16),
    ],
  },
  {
    // One row ("runport") with cost, backup and mail status, written by the worker.
    id: "platform",
    name: "Platform",
    owner: "read",
    columns: [
      text("costUsd", 32), text("accountTotal", 32), text("periodStart", 32), text("periodEnd", 32), text("costError", 255),
      text("backupOk", 1), text("backupAt", 40), text("backupError", 255), text("mailUp", 1), text("railwayError", 255), text("updatedAtMs", 16),
    ],
  },
];

/**
 * The private "runport-ops" project, which only the worker and the Mac can
 * open: the trusted app list, pause records, locks, request claims and used
 * owner proofs.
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
  // One row per app while an action runs on it (pause or resume).
  { id: "app_locks", name: "App locks", columns: [text("slug", 64, true), text("until", 16, true), text("owner", 32)] },
  // One row per request a worker instance has taken, so none runs twice.
  { id: "request_claims", name: "Request claims", columns: [text("claimedAtMs", 16, true)] },
  // One row per owner proof the worker has used, so none works twice.
  { id: "used_proofs", name: "Used proofs", columns: [text("usedAtMs", 16, true)] },
  { id: "app_state", name: "App state", columns: [text("slug", 64, true), text("pausedDeploymentId", 64), text("pausedAt", 32)] },
];
