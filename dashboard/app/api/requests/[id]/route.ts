import { guardOwner } from "@/lib/server/guard";
import { readRequest } from "@/lib/server/requests";

/** A request's progress, as the worker last wrote it. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const guard = await guardOwner(request);
  if ("response" in guard) return guard.response;
  const view = await readRequest((await params).id);
  if (!view) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(view, { headers: { "Cache-Control": "no-store" } });
}
