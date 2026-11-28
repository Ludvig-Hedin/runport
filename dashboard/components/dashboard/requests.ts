// Asks the private worker to do something, then follows its progress. The
// public dashboard only records the request; the worker does the work.

export type RequestView = { state: string; step: string | null; error: string | null; result: unknown; updatedAtMs: number };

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

/** "starting": resumed, but the app had not come up yet when the worker stopped waiting. */
const FINAL = new Set(["done", "starting", "failed", "refused"]);
/**
 * The worker never accepts a request more than 2.5 minutes after it was made
 * (its ACT_DEADLINE_MS, checked right before it moves the request on).
 * Only a request still queued well past that can be called "not run".
 */
const EXPIRED_AFTER_MS = 4 * 60 * 1000;
/** How long to keep following a running request before handing over to a reload. */
const FOLLOW_MS = 10 * 60 * 1000;

/** Polls until the worker reports a final result. Throws with the worker's own message on failure. */
export async function follow(id: string, onUpdate: (view: RequestView) => void = () => {}): Promise<RequestView> {
  const started = Date.now();
  for (;;) {
    // A failed status check is not a result: stay busy and ask again.
    const res = await fetch(`/api/requests/${id}`, { cache: "no-store" }).catch(() => null);
    const view = res?.ok ? ((await res.json().catch(() => null)) as RequestView | null) : null;
    if (view) {
      onUpdate(view);
      if (FINAL.has(view.state)) {
        if (view.state !== "done" && view.state !== "starting") throw new Error(view.error ?? "The worker could not do this.");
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
