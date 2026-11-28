import { ACTIONS, type Action } from "@/lib/ops/request-auth";
import { errorMessage, guardOwner } from "@/lib/server/guard";
import { createRequest } from "@/lib/server/requests";

// Records an owner request for the private worker. The dashboard itself
// cannot pause, resume or delete anything.

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const guard = await guardOwner(request);
  if ("response" in guard) return guard.response;
  const slug = (await params).slug;
  const body = (await request.json().catch(() => ({}))) as { action?: string; confirm?: string };
  if (!/^[a-z][a-z0-9-]{1,35}$/.test(slug) || !ACTIONS.includes(body.action as Action)) return Response.json({ error: "Unknown request." }, { status: 400 });
  try {
    const id = await createRequest(slug, body.action as Action, guard.user.$id, body.confirm);
    return Response.json({ id });
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 502 });
  }
}
