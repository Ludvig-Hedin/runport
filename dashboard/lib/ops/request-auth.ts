import { createHash } from "node:crypto";
import { isOwnerEmail } from "../owner-rules";

// Who may ask the private worker to act. The public dashboard writes a request
// row with a short-lived Appwrite JWT made from the owner's own signed-in
// session (account.createJWT). The dashboard's key cannot make such a JWT: it
// has no users.* scope and cannot sign anyone in without the emailed code. The
// worker checks the JWT with Appwrite, then the owner list, the request's age
// and that the row id is the JWT's hash (so each JWT is used once).
// Pure, so tested in test/request-auth.test.ts.

export type Action = "pause" | "resume" | "delete" | "inventory";
export const ACTIONS: Action[] = ["pause", "resume", "delete", "inventory"];

export type RequestRow = { $id: string; slug: string; action: string; jwt?: string | null; ownerUserId: string; createdAtMs: string };
export type JwtUser = { $id: string; email: string; emailVerification: boolean };

/** Max age of a request when the worker first sees it. Appwrite JWTs live 15 minutes. */
export const MAX_REQUEST_AGE_MS = 2 * 60 * 1000;

export const requestIdFor = (jwt: string) => createHash("sha256").update(jwt).digest("hex").slice(0, 32);

export type Verdict = { ok: true; userId: string } | { ok: false; reason: string };

export async function checkRequest(
  row: RequestRow,
  verifyJwt: (jwt: string) => Promise<JwtUser | null>,
  owners: string | undefined,
  now: number,
): Promise<Verdict> {
  if (!ACTIONS.includes(row.action as Action)) return { ok: false, reason: "Unknown action." };
  if (!/^[a-z][a-z0-9-]{1,35}$/.test(row.slug)) return { ok: false, reason: "Unknown app." };
  const age = now - Number(row.createdAtMs);
  if (!Number.isFinite(age) || age < -30_000 || age > MAX_REQUEST_AGE_MS) return { ok: false, reason: "The request is too old." };
  if (!row.jwt) return { ok: false, reason: "The request has no owner proof." };
  if (row.$id !== requestIdFor(row.jwt)) return { ok: false, reason: "The request's owner proof does not match it." };
  const user = await verifyJwt(row.jwt).catch(() => null);
  if (!user) return { ok: false, reason: "The owner proof is not valid." };
  if (!user.emailVerification || !isOwnerEmail(user.email, owners)) return { ok: false, reason: "Only the owner may do this." };
  if (user.$id !== row.ownerUserId) return { ok: false, reason: "The request was made for another account." };
  return { ok: true, userId: user.$id };
}
