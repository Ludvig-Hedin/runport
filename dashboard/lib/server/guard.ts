import "server-only";
import type { Models } from "node-appwrite";
import { SafeError, safeMessage } from "@/lib/ops/errors";
import { ownerOrResponse } from "@/lib/owner";

/** The dashboard's own origin, from APP_URL. Writes are only accepted from it. */
function ownOrigin(): string | null {
  try {
    return new URL(process.env.APP_URL ?? "").origin;
  } catch {
    return null;
  }
}

/** Checks the verified owner and, for writes, the exact request origin. */
export async function guardOwner(request: Request): Promise<{ user: Models.User } | { response: Response }> {
  const owner = await ownerOrResponse();
  if ("response" in owner) return owner;
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    const own = ownOrigin();
    if (!origin || !own || origin !== own) return { response: Response.json({ error: "Wrong origin" }, { status: 403 }) };
  }
  return owner;
}

/** Only messages we wrote ourselves reach the browser. */
export function errorMessage(error: unknown): string {
  if (!(error instanceof SafeError)) console.error("[dashboard] request failed:", error instanceof Error ? error.name : typeof error);
  return safeMessage(error);
}
