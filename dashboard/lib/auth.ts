"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createSessionClient, sessionCookieName } from "./appwrite";
import { routes } from "@/runport.config";

// The dashboard signs in with an email code only (lib/code-auth.ts). The
// password screens from the starter stay wired to the shared components but
// never reach Appwrite, and the public dashboard holds no Appwrite key.

export type FormState = { error?: string; notice?: string };

const OFF: FormState = { error: "Sign-in with a password is turned off." };

export async function signUp(_: FormState, __: FormData): Promise<FormState> {
  return OFF;
}

export async function signIn(_: FormState, __: FormData): Promise<FormState> {
  return OFF;
}

export async function requestReset(_: FormState, __: FormData): Promise<FormState> {
  return OFF;
}

export async function resetPassword(_: FormState, __: FormData): Promise<FormState> {
  return OFF;
}

export async function signOut(): Promise<void> {
  try {
    const { account } = await createSessionClient();
    await account.deleteSession({ sessionId: "current" });
  } catch {
    // Already signed out on the Appwrite side. Clearing the cookie is enough.
  }
  (await cookies()).delete(sessionCookieName());
  redirect(routes.afterSignOut);
}
