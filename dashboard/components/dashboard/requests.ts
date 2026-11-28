// Asks the private worker to do something, then follows its progress. The
// public dashboard only records the request; the worker does the work.

export type RequestView = { state: string; step: string | null; error: string | null; result: unknown };

export async function ask(slug: string, action: "pause" | "resume"): Promise<string> {
  const res = await fetch(`/api/apps/${encodeURIComponent(slug)}/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!res.ok || !body.id) throw new Error(body.error ?? "The request could not be sent.");
  return body.id;
}

const FINAL = new Set(["done", "failed", "refused"]);
/**
 * The worker refuses any request older than two minutes (plus 30 s clock
 * margin). Only after this long in the queue is "it will not run" certain.
 */
const EXPIRED_AFTER_MS = 3 * 60 * 1000;
/** How long to keep following a running request before handing over to a reload. */
const FOLLOW_MS = 10 * 60 * 1000;

/** Polls until the worker reports a final result. Throws with the worker's own message on failure. */
export async function follow(id: string, onUpdate: (view: RequestView) => void = () => {}): Promise<RequestView> {
  const started = Date.now();
  for (;;) {
    const res = await fetch(`/api/requests/${id}`, { cache: "no-store" });
    if (res.ok) {
      const view = (await res.json()) as RequestView;
      onUpdate(view);
      if (FINAL.has(view.state)) {
        if (view.state !== "done") throw new Error(view.error ?? "The worker could not do this.");
        return view;
      }
      if (view.state === "queued" && Date.now() - started > EXPIRED_AFTER_MS) {
        throw new Error("The dashboard's worker did not pick this up in time, so it will not run. Nothing was changed.");
      }
    }
    if (Date.now() - started > FOLLOW_MS) throw new Error("This is still running. Reload the page to see the result.");
    await new Promise((r) => setTimeout(r, 1000));
  }
}
