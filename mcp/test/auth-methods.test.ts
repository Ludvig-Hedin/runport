import { expect, test } from "bun:test";
import { type ConsoleCall, setAuthMethods } from "../src/auth-methods";

// A fake Appwrite 2.6.1 console: each change reads the whole set of sign-in
// settings, waits, and writes the whole set back, so changes that overlap
// undo each other, as on the real server.
function fakeConsole(opts: { stuck?: string } = {}) {
  let auths: Record<string, boolean> = { "email-otp": true, "email-password": true, "magic-url": true, anonymous: true, invites: true, phone: true };
  const calls: string[] = [];
  const call: ConsoleCall = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push(`${method} ${path}`);
    if (method === "GET") return { authMethods: Object.entries(auths).map(([$id, enabled]) => ({ $id, enabled })) } as T;
    const name = path.split("/").pop()!;
    const snapshot = { ...auths };
    await Bun.sleep(2);
    if (name !== opts.stuck) auths = { ...snapshot, [name]: (body as { enabled: boolean }).enabled };
    return {} as T;
  };
  return { call, calls, auths: () => auths };
}

const OFF = { "email-otp": false, "email-password": false, "magic-url": false, anonymous: false, invites: false, phone: false };

test("changes sent at once undo each other on this Appwrite (why they go one at a time)", async () => {
  const f = fakeConsole();
  await Promise.all(Object.entries(OFF).map(([m, on]) => f.call("PATCH", `/projects/p/auth/${m}`, { enabled: on })));
  expect(Object.values(f.auths()).filter((on) => on).length).toBeGreaterThan(0);
});

test("one at a time, then read back: every method has the wanted value", async () => {
  const f = fakeConsole();
  await setAuthMethods(f.call, "p", OFF);
  expect(f.auths()).toEqual(OFF);
  expect(f.calls.at(-1)).toBe("GET /projects/p");
  await setAuthMethods(f.call, "p", { "email-otp": true });
  expect(f.auths()["email-otp"]).toBe(true);
  expect(f.auths().phone).toBe(false);
});

test("a method that does not stick is retried, then it fails loudly", async () => {
  const f = fakeConsole({ stuck: "phone" });
  await expect(setAuthMethods(f.call, "p", OFF)).rejects.toThrow("phone=off");
  expect(f.calls.filter((c) => c.endsWith("/auth/phone")).length).toBe(3);
});
