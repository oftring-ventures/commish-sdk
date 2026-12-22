"use client";
// Added by “commish add referrals”. It’s yours: change anything here.
import { useAuth } from "@clerk/nextjs";
import { useEffect } from "react";

const key = "commish-referral-join";
/** Who was asked about since this page was loaded, so a failure never becomes a loop. */
const asked = new Set<string>();

/**
 * Notices a friend once they’re signed in, for apps whose sign-up happens somewhere
 * else. It draws nothing, and asks your app once for each person and browser session.
 * When that fails, it asks again the next time a page is loaded.
 */
export function ReferralJoin() {
  const { userId } = useAuth();
  useEffect(() => {
    if (!userId || asked.has(userId)) return;
    asked.add(userId);
    void report(userId);
  }, [userId]);
  return null;
}

async function report(userId: string) {
  try {
    if (sessionStorage.getItem(key) === userId) return;
  } catch {
    // Without storage it asks on each full page load instead.
  }
  try {
    const headers = { accept: "application/json" };
    // Sent to the end, even when signing in goes on to another page right away.
    const { ok } = await fetch("/i/-/join", { method: "POST", headers, keepalive: true });
    if (ok) sessionStorage.setItem(key, userId);
  } catch {
    // The next page load asks again.
  }
}
