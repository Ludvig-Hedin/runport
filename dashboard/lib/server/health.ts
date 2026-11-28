import "server-only";
import { loadPlatform, STALE_MS } from "./status";

// Platform health as the owner sees it. Public health URLs where they exist;
// the mail gateway is private to Runport's network, so its Railway status is used.

export type Health = { name: string; state: "ok" | "down" | "unknown"; detail?: string };

async function probe(url: string): Promise<Health["state"]> {
  try {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(6_000) });
    return res.ok ? "ok" : "down";
  } catch {
    return "down";
  }
}

export async function platformHealth(): Promise<Health[]> {
  const appwrite = (process.env.APPWRITE_ENDPOINT ?? "").replace(/\/+$/, "");
  const [aw, git, analytics, mail] = await Promise.all([
    probe(`${appwrite}/health/version`),
    probe("https://git.runport.app/api/healthz"),
    probe("https://analytics.runport.app/api/heartbeat"),
    // The mail gateway is private to Runport's network; the worker reports its Railway status.
    loadPlatform().then(
      (p): Health["state"] => (!p || Date.now() - p.updatedAtMs > STALE_MS || p.mailUp === null ? "unknown" : p.mailUp ? "ok" : "down"),
      (): Health["state"] => "unknown",
    ),
  ]);
  return [
    { name: "Appwrite", state: aw, detail: "Sign-in, data and files" },
    { name: "Mail", state: mail, detail: "Login codes and app email" },
    { name: "Git", state: git, detail: "git.runport.app" },
    { name: "Analytics", state: analytics, detail: "Visitor stats" },
  ];
}
