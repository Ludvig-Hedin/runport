import "server-only";
import { cookies } from "next/headers";
import { config, createAdminClient, sessionCookieName } from "@/lib/appwrite";
import { type Action, requestIdFor } from "@/lib/ops/request-auth";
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

export async function createRequest(slug: string, action: Action, ownerUserId: string, confirm?: string): Promise<string> {
  const jwt = await ownerJwt();
  const id = requestIdFor(jwt);
  const { tables } = createAdminClient();
  const now = String(Date.now());
  await tables.createRow({
    databaseId: DATABASE_ID,
    tableId: "requests",
    rowId: id,
    data: { slug, action, jwt, ownerUserId, confirm: confirm ?? null, state: "queued", createdAtMs: now, updatedAtMs: now },
  });
  return id;
}

export type RequestView = { state: string; step: string | null; error: string | null; result: unknown };

export async function readRequest(id: string): Promise<RequestView | null> {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const { tables } = createAdminClient();
  try {
    const r = await tables.getRow({ databaseId: DATABASE_ID, tableId: "requests", rowId: id });
    let result: unknown = null;
    try {
      result = r.result ? JSON.parse(String(r.result)) : null;
    } catch {
      result = null;
    }
    return { state: String(r.state), step: (r.step as string) || null, error: (r.error as string) || null, result };
  } catch {
    return null;
  }
}
