import { expect, test } from "bun:test";
import { checkRequest, type JwtUser, requestIdFor, type RequestRow } from "../lib/ops/request-auth";

// The worker's gate, with a fake Appwrite JWT check. A compromised public
// dashboard has only the dashboard's key: it can write request rows, but it
// cannot make a valid owner JWT.

const OWNERS = "owner@example.test";
const NOW = 1_000_000_000;
const OWNER: JwtUser = { $id: "owner-id", email: "owner@example.test", emailVerification: true };
const validJwts = new Map<string, JwtUser>([["good-jwt", OWNER]]);
const verify = async (jwt: string) => validJwts.get(jwt) ?? null;

const row = (over: Partial<RequestRow> = {}): RequestRow => ({
  $id: requestIdFor("good-jwt"),
  slug: "fixture",
  action: "delete",
  jwt: "good-jwt",
  ownerUserId: "owner-id",
  createdAtMs: String(NOW - 1000),
  ...over,
});

test("a request with a fresh owner JWT is accepted", async () => {
  expect(await checkRequest(row(), verify, OWNERS, NOW)).toEqual({ ok: true, userId: "owner-id" });
});

test("a dashboard-only attacker cannot get a request accepted", async () => {
  // No JWT, only the owner's user id (which the dashboard key can read from its rows).
  expect((await checkRequest(row({ jwt: null }), verify, OWNERS, NOW)).ok).toBe(false);
  // A made-up JWT, with a matching row id.
  expect((await checkRequest(row({ jwt: "forged", $id: requestIdFor("forged") }), verify, OWNERS, NOW)).ok).toBe(false);
  // A real JWT replayed under another row id.
  expect((await checkRequest(row({ $id: "some-other-row" }), verify, OWNERS, NOW)).ok).toBe(false);
});

test("a JWT for a non-owner, an unverified owner, or another account is refused", async () => {
  validJwts.set("stranger-jwt", { $id: "s", email: "stranger@example.test", emailVerification: true });
  validJwts.set("unverified-jwt", { ...OWNER, emailVerification: false });
  expect((await checkRequest(row({ jwt: "stranger-jwt", $id: requestIdFor("stranger-jwt"), ownerUserId: "s" }), verify, OWNERS, NOW)).ok).toBe(false);
  expect((await checkRequest(row({ jwt: "unverified-jwt", $id: requestIdFor("unverified-jwt") }), verify, OWNERS, NOW)).ok).toBe(false);
  expect((await checkRequest(row({ ownerUserId: "someone-else" }), verify, OWNERS, NOW)).ok).toBe(false);
});

test("old requests, unknown actions and odd slugs are refused", async () => {
  expect((await checkRequest(row({ createdAtMs: String(NOW - 10 * 60 * 1000) }), verify, OWNERS, NOW)).ok).toBe(false);
  expect((await checkRequest(row({ action: "drop-everything" }), verify, OWNERS, NOW)).ok).toBe(false);
  expect((await checkRequest(row({ slug: "../weblab" }), verify, OWNERS, NOW)).ok).toBe(false);
});

test("an empty owner list lets nobody act", async () => {
  expect((await checkRequest(row(), verify, "", NOW)).ok).toBe(false);
});
