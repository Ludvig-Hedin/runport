"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { publicApi } from "./appwrite";
import { INVALID_EMAIL, TOO_MANY_ATTEMPTS, isEmail } from "./auth-errors";
import {
  clearCodeAttempts,
  clearPendingLogin,
  readPendingLogin,
  savePendingLogin,
  takeCodeAttempt,
} from "./login-code";
import { LIMITS, allowed, clientIp, take } from "./rate-limit";
import { isOwnerEmail } from "./owner";
import { setSessionCookie } from "./session";
import { routes } from "@/runport.config";

// Sign-in with a one-time code by email. The same flow creates new accounts.

export type CodeState = { step: "email" | "code"; email?: string; error?: string; notice?: string };

const NO_ACCESS_COOKIE = "no_access_email";
const WRONG_CODE = "That code is not right. Check the email and try again.";
const EXPIRED_CODE = "This code has expired. Send a new code.";

async function sendCode(email: string): Promise<CodeState> {
  if (!isEmail(email)) return { step: "email", email, error: INVALID_EMAIL };
  if (!(await allowed("sendCode", email))) return { step: "email", email, error: TOO_MANY_ATTEMPTS };
  // The dashboard only ever emails its owner: anyone else sees the no-access
  // screen and no code is sent.
  // The typed email travels in a short-lived cookie only this form sets, so
  // nobody can craft a link that makes the page print some other text.
  if (!isOwnerEmail(email)) {
    (await cookies()).set(NO_ACCESS_COOKIE, email.slice(0, 200), { path: "/no-access", httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", maxAge: 300 });
    redirect("/no-access");
  }
  try {
    // Appwrite's public endpoint, with no key: the dashboard holds none.
    const token = await publicApi.sendEmailCode(email);
    await savePendingLogin({ userId: token.userId, email, expire: Date.parse(token.expire) });
  } catch {
    return { step: "email", email, error: "Could not send the code. Try again in a moment." };
  }
  return { step: "code", email };
}

async function resendCode(): Promise<CodeState> {
  const pending = await readPendingLogin();
  if (!pending) return { step: "email" };
  const result = await sendCode(pending.email);
  if (result.error) return { ...result, step: "code" };
  return { ...result, notice: "We sent a new code." };
}

async function verifyCode(input: string): Promise<CodeState> {
  const pending = await readPendingLogin();
  if (!pending) return { step: "email", error: "Your sign-in timed out. Enter your email again." };
  const state: CodeState = { step: "code", email: pending.email };
  const code = input.replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return { ...state, error: "Enter the 6-digit code from the email." };
  if (Date.now() > pending.expire) return { ...state, error: EXPIRED_CODE };
  if (!takeCodeAttempt(pending.userId)) return { ...state, error: TOO_MANY_ATTEMPTS };
  if (!take(`checkCode:ip:${await clientIp()}`, ...LIMITS.checkCode.ip)) return { ...state, error: TOO_MANY_ATTEMPTS };
  try {
    await setSessionCookie(await publicApi.createSession(pending.userId, code));
  } catch (error) {
    // Appwrite answers the same for a wrong and an expired code.
    if ((error as { type?: string }).type === "user_invalid_token") {
      return { ...state, error: Date.now() > pending.expire ? EXPIRED_CODE : WRONG_CODE };
    }
    return { ...state, error: "Could not sign in. Try again." };
  }
  clearCodeAttempts(pending.userId);
  await clearPendingLogin();
  redirect(routes.afterSignIn);
}

/** One action for the whole form. The pressed button's `intent` picks the step. */
export async function emailCode(state: CodeState, form: FormData): Promise<CodeState> {
  switch (form.get("intent")) {
    case "send":
      return sendCode(String(form.get("email") ?? "").trim());
    case "resend":
      return resendCode();
    case "verify":
      return verifyCode(String(form.get("code") ?? ""));
    case "restart":
      await clearPendingLogin();
      return { step: "email" };
    default:
      return state;
  }
}
