import { randomBytes } from "node:crypto";
import type { AppwriteApi } from "../ops/appwrite-rest";
import type { Gql } from "../ops/hosting";
import { rows } from "./rows";

// One writer at a time.
//
// Appwrite 2.6.1 has no compare-and-set, so the worker does not coordinate
// through locks at all. Instead exactly one worker process may write, and it
// serializes its own work per app in memory (lib/worker/jobs.ts). The
// service runs one replica with no overlap between deploys; as a guard for
// the moment a deploy hands over, each process writes a fresh generation id
// when it starts, and checks that it still holds it before every write to
// Railway or to the dashboard's tables. A process that finds a newer
// generation throws `Replaced` and stops; the new one finishes anything left
// half done from Railway's own view (recoverStranded).

export class Replaced extends Error {
  constructor() {
    super("A newer worker has started; this one stops.");
  }
}

export type Fence = { gen: string; check(): Promise<void> };

export async function claimGeneration(ops: AppwriteApi, now = Date.now()): Promise<Fence> {
  const state = rows(ops, "worker_state");
  const gen = randomBytes(12).toString("hex");
  await state.upsert("current", { gen, startedAtMs: String(now) });
  return {
    gen,
    async check() {
      const cur = await state.get("current");
      if (cur?.gen !== gen) throw new Replaced();
    },
  };
}

/** Railway access that checks the fence before anything that changes something. */
export function fencedGql(gql: Gql, fence: Fence): Gql {
  return async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    if (/^\s*mutation\b/.test(query)) await fence.check();
    return gql<T>(query, variables);
  };
}
