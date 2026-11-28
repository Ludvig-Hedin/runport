// Moved: the public dashboard only records owner requests for the private
// worker (POST /api/apps/[slug]/request). This route can be deleted.
export function GET() {
  return Response.json({ error: "Gone" }, { status: 410 });
}
