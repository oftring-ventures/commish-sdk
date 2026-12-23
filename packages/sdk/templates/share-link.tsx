"use client";
// Added by “commish add referrals”. It’s yours: change anything here.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import styles from "./referrals.module.css";

const never = () => () => {};
const canShare = () => typeof navigator !== "undefined" && typeof navigator.share === "function";

/** The link, and ways to send it from the customer’s own apps. Nothing is sent from here. */
export function ShareLink({
  url,
  subject,
  message,
  compact,
}: {
  url: string;
  subject: string;
  message: string;
  compact: boolean;
}) {
  const [copied, setCopied] = useState<"" | "copied" | "selected">("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const link = useRef<HTMLSpanElement>(null);
  // Some desktop browsers have no share menu. The button appears only where it works.
  const share = useSyncExternalStore(never, canShare, () => false);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let done: "copied" | "selected" = "copied";
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // Without permission to copy, the link is selected and ready for the keyboard.
      if (link.current) getSelection()?.selectAllChildren(link.current);
      done = "selected";
    }
    setCopied(done);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(""), 2000);
  }
  const said = copied === "copied" ? "Copied" : copied ? "Link selected" : "";
  const shown = url.replace(/^https?:\/\//, "");
  const code = shown.slice(shown.lastIndexOf("/") + 1);
  return (
    <div className={compact ? undefined : styles.wide}>
      <div className={styles.link}>
        <span ref={link} className={styles.url} data-copied={copied || undefined}>
          <span>
            {shown.slice(0, -code.length)}
            <b>{code}</b>
          </span>
        </span>
        <button type="button" className={styles.button} onClick={copy}>
          {copied === "copied" ? <Icon path="M4 12.5l5 5L20 6.5" /> : <Icon path={icons.copy} />}
          <span>{said || "Copy link"}</span>
        </button>
        <span role="status" className={styles.heard}>
          {said}
        </span>
      </div>
      <div className={styles.share}>
        <a href={`sms:?&body=${encodeURIComponent(message)}`}>
          <Icon path={icons.message} />
          Message
        </a>
        <a
          href={`mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`}
        >
          <Icon path={icons.email} />
          Email
        </a>
        {share ? (
          <button
            type="button"
            onClick={() => {
              // Closing the menu rejects too, and there’s nothing to say about it.
              navigator.share({ text: message }).catch(() => {});
            }}
          >
            <Icon path={icons.share} />
            Share…
          </button>
        ) : null}
      </div>
    </div>
  );
}

const icons = {
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  message: "M4 5h16v11H10l-5 4v-4H4z",
  email: "M3 6h18v13H3zM3 7l9 7 9-7",
  share: "M12 15V3M8 7l4-4 4 4M5 12v8h14v-8",
};
const Icon = ({ path }: { path: string }) => (
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d={path} />
  </svg>
);
