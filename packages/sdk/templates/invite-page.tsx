// Added by “commish add referrals”. It’s yours: change anything here.

import { Referrals } from "__COMPONENTS__/referrals";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Invite friends" };

/** A customer’s own link and friends. Move <Referrals /> into Settings if you prefer. */
export default function InvitePage() {
  return (
    <main style={{ padding: "clamp(16px, 4vw, 48px)" }}>
      <Referrals page />
    </main>
  );
}
