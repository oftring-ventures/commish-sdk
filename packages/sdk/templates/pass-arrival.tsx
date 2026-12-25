"use client";

// Added by “commish add passes”. It’s yours: change anything here.
import { usePathname, useRouter } from "next/navigation";
import { Suspense, useEffect } from "react";

/** Where someone goes who has to sign up before they can use their pass. */
const signUpPath: string = "__SIGN_UP_PATH__";

const kept = "commish-pass";
/** For how long a pass can be used after someone pressed its button. */
const keptMs = 10 * 60_000;
/** What the button on a pass adds to your address, and nothing else. */
const looksLikeOne = /^[A-Za-z0-9_-]{43}$/;
let asking = false;

/** Takes the pass out of the address, where your analytics could read it. */
function arrivedWith(): string | null {
  const url = new URL(window.location.href);
  const ticket = url.searchParams.get("pass");
  if (!ticket || !looksLikeOne.test(ticket)) return null;
  url.searchParams.delete("pass");
  // With null, Next.js hears of it too. Otherwise it would put the old address back.
  window.history.replaceState(null, "", url);
  return ticket;
}

/** The pass to use, kept while they sign up. A link in an email can open another tab. */
function waiting(): string | null {
  const [ticket = "", since] = (localStorage.getItem(kept) ?? "").split(" ");
  if (looksLikeOne.test(ticket) && Date.now() - Number(since) < keptMs) return ticket;
  localStorage.removeItem(kept);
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
    async function use() {
      // Next.js only listens to address changes once every first effect has run.
      await null;
      const arrived = arrivedWith();
      if (arrived) localStorage.setItem(kept, `${arrived} ${Date.now()}`);
      const ticket = waiting();
      if (!ticket || asking) return;
      asking = true;
      try {
        const status = await askWith(ticket);
        if (status === "signed_out" && arrived && signUpPath !== "/") router.push(signUpPath);
        if (status === "signed_out" || status === "later") return;
        localStorage.removeItem(kept);
        // Shows what they have now.
        if (status === "given") router.refresh();
      } finally {
        asking = false;
      }
    }
    use().catch(() => {});
  }, [pathname, router]);
  return null;
}
