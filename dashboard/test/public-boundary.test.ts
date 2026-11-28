import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The public dashboard must not be able to pause, resume or delete, or reach
// Railway, even if its server and environment were taken over. This checks
// the public code itself: nothing it runs may call Railway, read the worker's
// credentials, or import the worker's modules. (What the worker accepts from
// the public side is tested in request-auth.test.ts.)

const root = join(import.meta.dir, "..");
const PUBLIC = ["app", "components", "lib/server", "proxy.ts"];
const PUBLIC_FILES = ["lib/appwrite.ts", "lib/auth.ts", "lib/code-auth.ts", "lib/config.ts", "lib/owner.ts", "lib/session.ts"];

function files(path: string): string[] {
  const full = join(root, path);
  if (statSync(full).isFile()) return [full];
  return readdirSync(full).flatMap((name) => files(join(path, name)));
}

const sources = [...PUBLIC.flatMap(files), ...PUBLIC_FILES.map((f) => join(root, f))].filter((f) => /\.(ts|tsx)$/.test(f));

test("the public app has code to check", () => {
  expect(sources.length).toBeGreaterThan(20);
});

for (const [what, pattern] of [
  ["the Railway API", /backboard\.railway|RAILWAY_API_TOKEN|RAILWAY_WORKSPACE_ID/],
  ["the worker's keys", /RUNPORT_APP_KEYS|OPS_KEY|DASHBOARD_WORKER_KEY|WORKER_REQUEST_KEY|privateDecrypt|unseal/],
  ["the worker's modules", /lib\/worker|worker\/main|lib\/ops\/(delete-flow|hosting|backup|restore)/],
  ["project-level Appwrite writes", /\/project\/(services|keys)|"\/project"/],
  ["any Appwrite key", /APPWRITE_API_KEY|setKey\(|createAdminClient|X-Appwrite-Key/],
] as const) {
  test(`public code never touches ${what}`, () => {
    const hits = sources.filter((f) => pattern.test(readFileSync(f, "utf8"))).map((f) => relative(root, f));
    expect(hits).toEqual([]);
  });
}

test("the worker has no delete code in this release", () => {
  const worker = [...files("lib/worker"), ...files("worker"), ...files("lib/ops")].filter((f) => /\.ts$/.test(f));
  const hits = worker.filter((f) => /deleteRailwayProject|projectDelete|DELETE", "\/project"|runDelete|deleteDeps/.test(readFileSync(f, "utf8"))).map((f) => relative(root, f));
  expect(hits).toEqual([]);
});
