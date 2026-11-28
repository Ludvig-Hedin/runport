"use server";

import { redirect } from "next/navigation";
import type { OAuthProviderId } from "./config";

// Google and GitHub sign-in are off for the dashboard (email code only).
export async function startOAuth(_: OAuthProviderId): Promise<void> {
  redirect("/login?error=oauth");
}
