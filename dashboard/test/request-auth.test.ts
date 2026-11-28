import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { type Checks, checkRequest, type JwtUser, type RequestRow, type SealedRequest } from "../lib/ops/request-auth";
import { seal } from "../lib/ops/sealed";

// The worker's gate, with a fake Appwrite JWT check and an in-memory "used
// proofs" store. A compromised public dashboard has the dashboard's database
// key and the worker's PUBLIC key: it can write and change request rows and
// seal its own payloads, but it has no valid owner JWT, cannot read the JWT
// inside the owner's sealed request, and cannot change what that request asks.

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const NOW = 1_000_000_000;
const OWNER: JwtUser = { $id: "owner-id", email: "owner@example.test", emailVerification: true };
const jwts = new Map<string, JwtUser>([["owner-jwt", OWNER]]);

function checks(): Checks & { used: Set<string> } {
  const used = new Set<string>();
  return {
    used,
    privateKeyPem: privateKey,
    verifyJwt: async (jwt) => jwts.get(jwt) ?? null,
    useProof: async (id) => (used.has(id) ? false : (used.add(id), true)),
    owners: "owner@example.test",
    now: NOW,
  };
}

const payload = (over: Partial<SealedRequest> = {}): SealedRequest => ({ jwt: "owner-jwt", slug: "fixture", action: "pause", confirm: null, ownerUserId: "owner-id", createdAtMs: NOW - 1000, ...over });
const row = (p: SealedRequest, over: Partial<RequestRow> = {}): RequestRow => ({ $id: "r1", slug: p.slug, action: p.action, ownerUserId: p.ownerUserId, sealed: seal(publicKey, p), ...over });

test("a sealed request with a fresh owner JWT is accepted once", async () => {
  const c = checks();
  const r = row(payload());
  expect((await checkRequest(r, c)).ok).toBe(true);
  // The same proof again, in another row: refused.
  expect(await checkRequest({ ...r, $id: "r2" }, c)).toEqual({ ok: false, reason: "This owner proof was already used." });
});

test("changing what a request asks for is refused", async () => {
  const c = checks();
  const sealed = row(payload({ action: "pause" }));
  expect((await checkRequest({ ...sealed, action: "delete" }, c)).ok).toBe(false);
  expect((await checkRequest({ ...sealed, slug: "todo" }, c)).ok).toBe(false);
});

test("a dashboard-only attacker cannot get a request accepted", async () => {
  const c = checks();
  // No proof at all, only the owner's user id.
  expect((await checkRequest({ $id: "x", slug: "fixture", action: "delete", ownerUserId: "owner-id", sealed: null }, c)).ok).toBe(false);
  // Its own sealed payload (it has the public key) with a made-up JWT.
  expect((await checkRequest(row(payload({ jwt: "forged", action: "delete" })), c)).ok).toBe(false);
  // Garbage in the sealed field.
  expect((await checkRequest({ $id: "x", slug: "fixture", action: "delete", ownerUserId: "owner-id", sealed: "a.b.c.d" }, c)).ok).toBe(false);
});

test("a JWT for a non-owner, an unverified owner, or another account is refused", async () => {
  jwts.set("stranger-jwt", { $id: "s", email: "stranger@example.test", emailVerification: true });
  jwts.set("unverified-jwt", { ...OWNER, emailVerification: false });
  expect((await checkRequest(row(payload({ jwt: "stranger-jwt", ownerUserId: "s" })), checks())).ok).toBe(false);
  expect((await checkRequest(row(payload({ jwt: "unverified-jwt" })), checks())).ok).toBe(false);
  expect((await checkRequest(row(payload({ ownerUserId: "someone-else" })), checks())).ok).toBe(false);
});

test("old requests, unknown actions and odd slugs are refused", async () => {
  expect((await checkRequest(row(payload({ createdAtMs: NOW - 10 * 60 * 1000 })), checks())).ok).toBe(false);
  expect((await checkRequest(row(payload({ action: "drop" as never })), checks())).ok).toBe(false);
  expect((await checkRequest(row(payload({ slug: "../weblab" })), checks())).ok).toBe(false);
});

test("an empty owner list lets nobody act", async () => {
  expect((await checkRequest(row(payload()), { ...checks(), owners: "" })).ok).toBe(false);
});

test("delete is refused: it is not part of this release", async () => {
  const r = await checkRequest(row(payload({ action: "delete" as never })), checks());
  expect(r).toEqual({ ok: false, reason: "Unknown action." });
});
