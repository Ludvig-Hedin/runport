import { redirect } from "next/navigation";

// Google and GitHub sign-in are off for the dashboard (email code only).
export async function GET() {
  redirect("/login?error=oauth");
}
