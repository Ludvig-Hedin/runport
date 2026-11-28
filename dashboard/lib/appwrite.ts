import "server-only";
import { cookies } from "next/headers";
import { Account, Client, TablesDB } from "node-appwrite";

// Every Appwrite call runs on the server. The browser only ever sees this
// app's own cookie, so login keeps working when Appwrite lives on another host.

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} in .env.local`);
  return value;
}

export const config = {
  endpoint: () => env("APPWRITE_ENDPOINT"),
  projectId: () => env("APPWRITE_PROJECT_ID"),
};

// Cookies on localhost are shared across ports, so the name carries the
// project id to keep two local apps from overwriting each other's session.
export function sessionCookieName(): string {
  return `session_${config.projectId()}`;
}

function baseClient(): Client {
  return new Client().setEndpoint(config.endpoint()).setProject(config.projectId());
}

/**
 * Appwrite's public endpoints with no key at all: the public dashboard holds
 * no Appwrite key, so nothing it runs can create a session or a JWT for
 * anyone. Sign-in goes through the same endpoints a browser would use.
 */
export const publicApi = {
  async sendEmailCode(email: string): Promise<{ userId: string; expire: string }> {
    const res = await fetch(`${config.endpoint().replace(/\/+$/, "")}/account/tokens/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Appwrite-Project": config.projectId() },
      body: JSON.stringify({ userId: "unique()", email }),
      cache: "no-store",
    });
    const body = (await res.json().catch(() => ({}))) as { userId?: string; expire?: string; type?: string };
    if (!res.ok || !body.userId || !body.expire) throw Object.assign(new Error("code"), { status: res.status, type: body.type });
    return { userId: body.userId, expire: body.expire };
  },
  /** Exchanges the emailed code for a session; Appwrite returns the session as a cookie. */
  async createSession(userId: string, secret: string): Promise<{ secret: string; expire: string }> {
    const res = await fetch(`${config.endpoint().replace(/\/+$/, "")}/account/sessions/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Appwrite-Project": config.projectId() },
      body: JSON.stringify({ userId, secret }),
      cache: "no-store",
    });
    const body = (await res.json().catch(() => ({}))) as { expire?: string; type?: string };
    if (!res.ok) throw Object.assign(new Error("session"), { status: res.status, type: body.type });
    const name = `a_session_${config.projectId()}=`;
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(name));
    const value = cookie ? decodeURIComponent(cookie.split(";")[0]!.slice(name.length)) : "";
    if (!value || !body.expire) throw Object.assign(new Error("session"), { status: 500 });
    return { secret: value, expire: body.expire };
  },
};

/** Acts as the signed-in user, so row permissions apply. Throws when signed out. */
export async function createSessionClient() {
  const session = (await cookies()).get(sessionCookieName());
  if (!session?.value) throw new Error("No session");
  const client = baseClient().setSession(session.value);
  return {
    account: new Account(client),
    tables: new TablesDB(client),
  };
}
