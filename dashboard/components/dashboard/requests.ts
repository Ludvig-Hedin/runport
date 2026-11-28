// Asks the private worker to do something, then follows its progress. The
// public dashboard only records the request; the worker does the work.

export type RequestView = { state: string; step: string | null; error: string | null; result: unknown };

export async function ask(slug: string, action: "pause" | "resume" | "delete" | "inventory", confirm?: string): Promise<string> {
  const res = await fetch(`/api/apps/${encodeURIComponent(slug)}/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, confirm }),
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!res.ok || !body.id) throw new Error(body.error ?? "The request could not be sent.");
  return body.id;
}

const FINAL = new Set(["done", "failed", "refused"]);

/** Polls until the worker finishes. Throws with the worker's own message on failure. */
export async function follow(id: string, onUpdate: (view: RequestView) => void = () => {}, timeoutMs = 10 * 60 * 1000): Promise<RequestView> {
  const started = Date.now();
  const until = started + timeoutMs;
  while (Date.now() < until) {
    const res = await fetch(`/api/requests/${id}`, { cache: "no-store" });
    if (res.ok) {
      const view = (await res.json()) as RequestView;
      onUpdate(view);
      if (FINAL.has(view.state)) {
        if (view.state !== "done") throw Object.assign(new Error(view.error ?? "The worker could not do this."), { view });
        return view;
      }
      // Nobody picked it up for a minute: the worker is probably not running.
      if (view.state === "queued" && Date.now() - started > 60_000) {
        throw new Error("The dashboard's worker is not answering. Nothing was changed.");
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("This is taking longer than expected. Reload to see where it got to.");
}
