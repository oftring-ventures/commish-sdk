"use client";
// Added by “commish add referrals”. It’s yours: change anything here.
import { useEffect } from "react";

/** Remembers the link as soon as it’s open, for someone who looks around before joining. */
export function RememberLink({ action }: { action: string }) {
  useEffect(() => {
    fetch(action, { method: "POST", headers: { accept: "application/json" } }).catch(() => {});
  }, [action]);
  return null;
}
