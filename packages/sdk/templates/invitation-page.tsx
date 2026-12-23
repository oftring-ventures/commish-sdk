// Added by “commish add referrals”. It’s yours: change anything here.

import styles from "__COMPONENTS__/referrals.module.css";
import { RememberLink } from "__COMPONENTS__/remember-link";
import { invitation } from "__COMPONENTS__/words";
import { appName, openLink, referrals, signUpPath } from "__REFERRALS__";
import type { Metadata } from "next";
import { Suspense } from "react";

export const metadata: Metadata = {
  title: invitation.title,
  description: `See what’s waiting for you at ${appName}.`,
  robots: { index: false },
};

/** What a friend sees when they open a customer’s link. */
export default function InvitationPage({ params }: { params: Promise<{ code: string }> }) {
  return (
    <main className={styles.invitation}>
      <Suspense fallback={<p className={styles.loading}>Opening your invitation…</p>}>
        <Invitation params={params} />
      </Suspense>
    </main>
  );
}

async function Invitation({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const link = await openLink(code);
  const found = link.status === "found" ? link : null;
  const unknown = link.status === "unknown_link";
  // Works before the page’s own scripts have loaded too: the form remembers the link, then goes to sign-up.
  const join = `/i/${encodeURIComponent(code)}/join`;
  return (
    <div
      className={styles.invite}
      data-referrals={referrals.mode ?? "off"}
      data-project={referrals.project}
    >
      {found ? (
        <div className={styles.stack} aria-hidden="true">
          <div className={styles.sheet} />
          <div className={styles.sheet} />
          <div className={styles.sheet}>
            <span className={styles.face}>{found.firstName?.[0] ?? appName[0]}</span>
            <p>From {found.firstName ?? "a friend"}</p>
            <p>{invitation.card(found.reward)}</p>
            <p>{invitation.price(found.reward)}</p>
          </div>
        </div>
      ) : null}
      <div className={styles.copy}>
        <h1>
          {found
            ? invitation.headline(found.reward, found.firstName)
            : unknown
              ? "This invitation link doesn’t work"
              : `You’re invited to ${appName}`}
        </h1>
        <p>
          {found
            ? invitation.detail(found.reward)
            : unknown
              ? `Ask your friend to send it again. You can still join ${appName} without it.`
              : `Someone who uses ${appName} sent you this link.`}
        </p>
        {unknown ? (
          <a className={styles.go} href={signUpPath}>
            Join {appName}
          </a>
        ) : (
          <form action={join} method="post">
            <button type="submit" className={styles.go}>
              {found ? invitation.button(found.reward) : `Join ${appName}`}
            </button>
          </form>
        )}
        {found?.firstName ? (
          <p className={styles.small}>{invitation.thanks(found.reward, found.firstName)}</p>
        ) : null}
        {unknown ? null : <RememberLink action={join} />}
      </div>
    </div>
  );
}
