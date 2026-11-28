import "server-only";
import { visitorsLast7Days, type Visitors } from "./analytics";
import { type AppStatus, loadPlatform, loadStatus, STALE_MS } from "./status";

// The plain data each app row shows, from the worker's status table plus
// visitor counts from Umami (view-only). Holds no secrets.

export type GitInfo = { host: "runport" | "github" | "other"; url: string } | null;

export type AppRow = {
  slug: string;
  name: string;
  url: string | null;
  status: AppStatus;
  /** Why actions are off for this app, or null. */
  problem: string | null;
  /** A delete is running, stopped partway, or could not roll back: only Delete (to finish) is offered. */
  deleting: boolean;
  lastDeployAt: string | null;
  costUsd: number | null;
  visitors: Visitors;
  git: GitInfo;
  /** When the worker wrote this status (its clock). */
  statusAtMs: number;
};

export function gitInfo(repoUrl: string | null | undefined): GitInfo {
  if (!repoUrl) return null;
  try {
    const url = new URL(repoUrl);
    if (url.protocol !== "https:") return null;
    if (url.host === "github.com") return { host: "github", url: url.href };
    if (url.host === "git.runport.app") return { host: "runport", url: url.href };
    return { host: "other", url: url.href };
  } catch {
    return null;
  }
}

/** Throws when the worker has not reported recently, so the list shows its error state. */
export async function appRows(): Promise<AppRow[]> {
  const platform = await loadPlatform();
  if (!platform || platform.railwayError || Date.now() - platform.updatedAtMs > STALE_MS) throw new Error("status unavailable");
  const status = await loadStatus();
  const rows = await Promise.all(
    status.map(async (s): Promise<AppRow> => ({
      slug: s.slug,
      name: s.name,
      url: s.url,
      status: s.status,
      problem: s.problem,
      deleting: s.deleting,
      lastDeployAt: s.lastDeployAt,
      costUsd: s.costUsd,
      visitors: await visitorsLast7Days(s.slug, s.analyticsSiteId),
      git: gitInfo(s.repoUrl),
      statusAtMs: s.updatedAtMs,
    })),
  );
  return rows.sort((a, b) => a.name.localeCompare(b.name, "en"));
}
