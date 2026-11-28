import "server-only";
import { cookies } from "next/headers";
import { config, createSessionClient, sessionCookieName } from "@/lib/appwrite";
import { randomUUID } from "node:crypto";
import type { Action, SealedRequest } from "@/lib/ops/request-auth";
import { seal } from "@/lib/ops/sealed";
import { DATABASE_ID } from "@/lib/schema";

// Owner requests for the private worker. The dashboard records each with a
// fresh JWT made from the owner's own session; the worker checks it with
// Appwrite before acting. The dashboard's key cannot make such a JWT.

/** A 15-minute JWT from the signed-in owner's session (never from a key). */
async function ownerJwt(): Promise<string> {
  const session = (await cookies()).get(sessionCookieName())?.value;
  if (!session) throw new Error("No session");
  const res = await fetch(`${config.endpoint().replace(/\/+$/, "")}/account/jwts`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Appwrite-Project": config.projectId(), "X-Appwrite-Session": session },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`JWT ${res.status}`);
  return ((await res.json()) as { jwt: string }).jwt;
}

/** The worker's public key. Only the worker holds the matching private key. */
function workerPublicKey(): string {
  const b64 = process.env.WORKER_PUBLIC_KEY;
  if (!b64) throw new Error("WORKER_PUBLIC_KEY is not set.");
  return Buffer.from(b64, "base64").toString("utf8");
}

export async function createRequest(slug: string, action: Action, ownerUserId: string): Promise<string> {
  const payload: SealedRequest = { jwt: await ownerJwt(), slug, action, confirm: null, ownerUserId, createdAtMs: Date.now() };
  const id = randomUUID().replace(/-/g, "");
  // As the signed-in owner: these tables are readable only by the owner's account.
  const { tables } = await createSessionClient();
  const now = String(Date.now());
  await tables.createRow({
    databaseId: DATABASE_ID,
    tableId: "requests",
    rowId: id,
    // Only the sealed field counts; slug and action are shown in progress views.
    data: { slug, action, sealed: seal(workerPublicKey(), payload), ownerUserId, state: "queued", createdAtMs: now, updatedAtMs: now },
  });
  return id;
}

export type RequestView = { state: string; step: string | null; error: string | null; result: unknown; updatedAtMs: number };

export async function readRequest(id: string): Promise<RequestView | null> {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  // As the signed-in owner: these tables are readable only by the owner's account.
  const { tables } = await createSessionClient();
  try {
    const r = await tables.getRow({ databaseId: DATABASE_ID, tableId: "requests", rowId: id });
    let result: unknown = null;
    try {
      result = r.result ? JSON.parse(String(r.result)) : null;
    } catch {
      result = null;
    }
    return { state: String(r.state), step: (r.step as string) || null, error: (r.error as string) || null, result, updatedAtMs: Number(r.updatedAtMs) || 0 };
  } catch {
    return null;
  }
}
