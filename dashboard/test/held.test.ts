import { expect, test } from "bun:test";
import { withHeld } from "../components/dashboard/held";
import type { AppRow } from "../lib/server/overview";

// After Pause or Resume, the page keeps what the action showed until the
// server's status agrees or is newer than the action's result, so a reload
// that still carries an older status snapshot never flips the row back.

const row = (status: AppRow["status"], statusAtMs: number): AppRow => ({
  slug: "a", name: "A", url: null, status, problem: null, deleting: false, lastDeployAt: null, costUsd: null,
  visitors: { state: "not-set-up" } as AppRow["visitors"], git: null, statusAtMs,
});
const held = { a: { status: "paused" as const, resultAtMs: 1000, untilMs: 99_999 } };

test("an older Live snapshot does not undo a Pause the page just showed", () => {
  const out = withHeld([row("live", 900)], held, 2000);
  expect(out.rows[0]!.status).toBe("paused");
  expect(Object.keys(out.stillHeld)).toEqual(["a"]);
});

test("the server agreeing, or a newer status, ends the hold", () => {
  expect(withHeld([row("paused", 900)], held, 2000).stillHeld).toEqual({});
  const newer = withHeld([row("live", 1500)], held, 2000);
  expect(newer.rows[0]!.status).toBe("live");
  expect(newer.stillHeld).toEqual({});
});

test("a hold ends after its time even if the server never catches up", () => {
  expect(withHeld([row("live", 900)], held, 100_000).rows[0]!.status).toBe("live");
});

test("after Resume, sleeping and live both count as running", () => {
  const h = { a: { status: "live" as const, resultAtMs: 1000, untilMs: 99_999 } };
  expect(withHeld([row("sleeping", 900)], h, 2000).rows[0]!.status).toBe("sleeping");
});
