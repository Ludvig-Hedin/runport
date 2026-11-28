import { createHash } from "node:crypto";
import { isOwnerEmail } from "../owner-rules";
import { unseal } from "./sealed";

// Who may ask the private worker to act. The public dashboard writes a request
// row whose `sealed` field holds, encrypted to the worker's public key, a
// short-lived Appwrite JWT made from the owner's own signed-in session plus
// the exact slug and action. The public dashboard holds no Appwrite key, so it
// cannot make such a JWT for anyone; and whoever can read or write the
// request rows cannot read the JWT inside a sealed request or change what it
// asks for. The worker opens the seal, checks that the visible fields
// match it, checks the JWT with Appwrite and the owner list, and records the
// JWT as used in its private project, so each proof works once.
// Pure, so tested in test/request-auth.test.ts.

/** Delete is not part of this release (it lives on the dashboard-app-delete branch). */
export type Action = "pause" | "resume";
export const ACTIONS: Action[] = ["pause", "resume"];

export type RequestRow = { $id: string; slug: string; action: string; sealed?: string | null; ownerUserId: string };
export type SealedRequest = { jwt: string; slug: string; action: Action; confirm: string | null; ownerUserId: string; createdAtMs: number };
export type JwtUser = { $id: string; email: string; emailVerification: boolean };

/** Max age of a request when the worker first sees it. Appwrite JWTs live 15 minutes. */
export const MAX_REQUEST_AGE_MS = 2 * 60 * 1000;

export const proofId = (jwt: string) => createHash("sha256").update(jwt).digest("hex").slice(0, 32);

export type Verdict = { ok: true; request: SealedRequest } | { ok: false; reason: string };

export type Checks = {
  privateKeyPem: string;
  verifyJwt(jwt: string): Promise<JwtUser | null>;
  /** Records the proof as used; false if it was used before. Lives where the dashboard cannot write. */
  useProof(id: string): Promise<boolean>;
  owners: string | undefined;
  now: number;
};

export async function checkRequest(row: RequestRow, c: Checks): Promise<Verdict> {
  if (!row.sealed) return { ok: false, reason: "The request has no owner proof." };
  const req = unseal<SealedRequest>(c.privateKeyPem, row.sealed);
  if (!req || typeof req.jwt !== "string") return { ok: false, reason: "The owner proof is not valid." };
  // The visible fields are only for showing progress; they must match the sealed ones.
  if (req.slug !== row.slug || req.action !== row.action || req.ownerUserId !== row.ownerUserId) return { ok: false, reason: "The request was changed after it was made." };
  if (!ACTIONS.includes(req.action)) return { ok: false, reason: "Unknown action." };
  if (!/^[a-z][a-z0-9-]{1,35}$/.test(req.slug)) return { ok: false, reason: "Unknown app." };
  const age = c.now - Number(req.createdAtMs);
  if (!Number.isFinite(age) || age < -30_000 || age > MAX_REQUEST_AGE_MS) return { ok: false, reason: "The request is too old." };
  if (!(await c.useProof(proofId(req.jwt)).catch(() => false))) return { ok: false, reason: "This owner proof was already used." };
  const user = await c.verifyJwt(req.jwt).catch(() => null);
  if (!user) return { ok: false, reason: "The owner proof is not valid." };
  if (!user.emailVerification || !isOwnerEmail(user.email, c.owners)) return { ok: false, reason: "Only the owner may do this." };
  if (user.$id !== req.ownerUserId) return { ok: false, reason: "The request was made for another account." };
  return { ok: true, request: req };
}
