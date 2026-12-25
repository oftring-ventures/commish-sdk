"use client";

// Added by “commish add passes”. It’s yours: change anything here.
import { usePathname, useRouter } from "next/navigation";
import { Suspense, useEffect, useLayoutEffect } from "react";

/** Where someone goes who has to sign up before they can use their pass. */
const signUpPath: string = "__SIGN_UP_PATH__";

const kept = "commish-pass";
/** For how long a pass can be used after someone pressed its button. */
const keptMs = 10 * 60_000;
/** How often it looks whether they signed in, for a sign-in that opens no other page. */
const againMs = 5_000;
/** What the button on a pass adds to your address, and nothing else. */
const looksLikeOne = /^[A-Za-z0-9_-]{43}$/;
let asking = false;
/** The pass someone arrived with, until it is kept. */
let arrived: string | null = null;
/** What this browser wouldn’t keep. It lasts as long as the page does. */
let unkept = "";

/** Takes the pass out of the address, before the effects of your components can read it there. */
function takeFromAddress() {
  const url = new URL(window.location.href);
  const ticket = url.searchParams.get("pass");
  if (!ticket || !looksLikeOne.test(ticket)) return;
  arrived = ticket;
  url.searchParams.delete("pass");
  window.history.replaceState(window.history.state, "", url);
}

/** Keeps the pass while they sign up. A link in an email can open another tab. */
function keep(ticket: string) {
  const value = `${ticket} ${Date.now()}`;
  try {
    localStorage.setItem(kept, value);
    unkept = "";
  } catch {
    unkept = value;
  }
}
function forget() {
  unkept = "";
  try {
    localStorage.removeItem(kept);
  } catch {
    // Nothing is kept where nothing can be.
  }
}
/** The pass to use, if there is one. */
function waiting(): string | null {
  let value = unkept;
  try {
    value ||= localStorage.getItem(kept) ?? "";
  } catch {
    // Only this page knows it.
  }
  const [ticket = "", since] = value.split(" ");
  if (looksLikeOne.test(ticket) && Date.now() - Number(since) < keptMs) return ticket;
  if (value) forget();
  return null;
}

/** What came of it. Your proxy or middleware may turn away whoever is signed out: that says so too. */
async function askWith(ticket: string): Promise<string> {
  // The second address is for apps with “trailingSlash”.
  for (const path of ["/api/pass", "/api/pass/"]) {
    const response = await fetch(path, { method: "POST", body: ticket, redirect: "manual" });
    if (response.type === "opaqueredirect") continue;
    if (response.status === 429 || response.status >= 500) return "later";
    // Without an answer of our own, another page was shown in its place.
    const answer = await response.json().catch(() => null);
    return ["given", "nothing"].includes(answer?.status) ? answer.status : "signed_out";
  }
  return "signed_out";
}

/**
 * Gives someone who pressed the button on their pass what it promises: at once if they are
 * signed in, and otherwise as soon as they are, in this browser. It shows nothing itself.
 */
export function PassArrival() {
  useLayoutEffect(takeFromAddress, []);
  return (
    <Suspense fallback={null}>
      <Arrival />
    </Suspense>
  );
}

function Arrival() {
  const router = useRouter();
  // Each page they open tries again.
  const pathname = usePathname();
  useEffect(() => {
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = () => {
      if (!left) timer = setTimeout(start, againMs);
    };
    async function use() {
      // Next.js only listens to address changes once every first effect has run.
      await null;
      takeFromAddress();
      const isNew = arrived !== null;
      if (arrived !== null) {
        keep(arrived);
        arrived = null;
        // With null, Next.js hears of it too. Otherwise it would put the old address back.
        window.history.replaceState(null, "", window.location.href);
      }
      const ticket = waiting();
      if (!ticket) return;
      if (asking || (document.hidden && !isNew)) return again();
      asking = true;
      try {
        const status = await askWith(ticket);
        if (status === "signed_out") {
          if (isNew && signUpPath !== "/") router.push(signUpPath);
          return again();
        }
        if (status === "later") return;
        forget();
        // Shows what they have now.
        if (status === "given") router.refresh();
      } finally {
        asking = false;
      }
    }
    const start = () => void use().catch(() => {});
    start();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [pathname, router]);
  return null;
}
