import "server-only";
import { cache } from "react";
import { Query } from "node-appwrite";
import { createSessionClient } from "@/lib/appwrite";
import { DATABASE_ID } from "@/lib/schema";

// What the private worker last wrote about the apps and the platform. The
// public dashboard only reads it; it holds no Railway token and no app keys.

export type AppStatus = "live" | "sleeping" | "deploying" | "down" | "paused" | "unknown" | "unverified";

export type StatusRow = {
  slug: string;
  name: string;
  url: string | null;
  status: AppStatus;
  problem: string | null;
  deleting: boolean;
  lastDeployAt: string | null;
  costUsd: number | null;
  repoUrl: string | null;
  analyticsSiteId: string | null;
  updatedAtMs: number;
};

export type Platform = {
  costUsd: number | null;
  accountTotal: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  costError: string | null;
  backupOk: boolean | null;
  backupAt: string | null;
  backupError: string | null;
  mailUp: boolean | null;
  railwayError: string | null;
  updatedAtMs: number;
};

export const PLAN_MINIMUM_USD = 20;
/** Older than this, the worker is probably not running. */
export const STALE_MS = 3 * 60 * 1000;

const s = (v: unknown) => (typeof v === "string" && v ? v : null);
const n = (v: unknown) => (typeof v === "string" && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const flag = (v: unknown) => (v === "1" ? true : v === "0" ? false : null);

export const loadPlatform = cache(async (): Promise<Platform | null> => {
  // As the signed-in owner: these tables are readable only by the owner's account.
  const { tables } = await createSessionClient();
  try {
    const r = await tables.getRow({ databaseId: DATABASE_ID, tableId: "platform", rowId: "runport" });
    return {
      costUsd: n(r.costUsd), accountTotal: n(r.accountTotal), periodStart: s(r.periodStart), periodEnd: s(r.periodEnd), costError: s(r.costError),
      backupOk: flag(r.backupOk), backupAt: s(r.backupAt), backupError: s(r.backupError), mailUp: flag(r.mailUp), railwayError: s(r.railwayError),
      updatedAtMs: n(r.updatedAtMs) ?? 0,
    };
  } catch {
    return null;
  }
});

export const loadStatus = cache(async (): Promise<StatusRow[]> => {
  // As the signed-in owner: these tables are readable only by the owner's account.
  const { tables } = await createSessionClient();
  const res = await tables.listRows({ databaseId: DATABASE_ID, tableId: "app_status", queries: [Query.limit(500)] });
  return res.rows.map((r: Record<string, unknown>) => ({
    slug: String(r.slug), name: String(r.name), url: s(r.url), status: (s(r.status) ?? "unknown") as AppStatus, problem: s(r.problem),
    deleting: r.deleting === "1", lastDeployAt: s(r.lastDeployAt), costUsd: n(r.costUsd), repoUrl: s(r.repoUrl), analyticsSiteId: s(r.analyticsSiteId),
    updatedAtMs: n(r.updatedAtMs) ?? 0,
  }));
});
