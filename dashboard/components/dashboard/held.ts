import type { AppRow } from "@/lib/server/overview";
import type { AppStatus } from "@/lib/server/status";

/**
 * What an action just showed, held for its app until the server's status
 * agrees or is newer than the action's result. A page reload that still
 * carries an older status snapshot never flips the row back.
 */
export type Held = { status: AppStatus; resultAtMs: number; untilMs: number };

/** Applies held results to the server's rows. Pure, so tested. */
export function withHeld(rows: AppRow[], held: Record<string, Held>, now: number): { rows: AppRow[]; stillHeld: Record<string, Held> } {
  const stillHeld: Record<string, Held> = {};
  const out = rows.map((r) => {
    const h = held[r.slug];
    const running = (x: AppStatus) => x === "live" || x === "sleeping";
    if (!h || now > h.untilMs || r.status === h.status || (running(r.status) && running(h.status)) || r.statusAtMs > h.resultAtMs) return r;
    stillHeld[r.slug] = h;
    return { ...r, status: h.status };
  });
  return { rows: out, stillHeld };
}

