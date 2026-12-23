import { setTimeout as delay } from "node:timers/promises";
import { TEST_CUSTOMER } from "../dist/referral-gifts.js";
import { CliError, fail } from "./cli-http.mjs";
import { createChecks } from "./referrals-checks.mjs";
import { endTrial, keyProblems } from "./referrals-trial.mjs";

/** How long a payment, or a subscription, may take before the terminal says it's missing. */
const graceMs = 15_000;
const uncounted = (lead) =>
  `${lead}, but Commish hasn’t counted the payment. Your app’s own terminal says why, on a line that starts with “Commish:”. Then resend the event in Stripe.`;
/** The made-up customer whose link the first friend opens. */
const theo = { customerId: TEST_CUSTOMER, name: "Theo" };
/** The forms the SDK itself holds a link's code and a person's ID to. */
export const isLinkCode = (value) =>
  typeof value === "string" &&
  value.length >= 3 &&
  value.length <= 40 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
const isPersonId = (value) => /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const isAmount = (value) => typeof value === "number" && value > 0 && Number.isFinite(value);
/** What the next steps print or send on. A server that answers otherwise isn't followed. */
function checkedAnswer(answer) {
  const { referral, reward } = answer ?? {};
  if (
    (referral?.friendId != null && !isPersonId(referral.friendId)) ||
    (reward != null &&
      !(
        typeof reward.kind === "string" &&
        isAmount(reward.friendAmount) &&
        isAmount(reward.customerAmount)
      ))
  )
    fail("invalid_response");
  return answer;
}
const temporary = (error) =>
  error instanceof CliError &&
  (error.message === "service_unavailable" || error.detail.retryable === true);

// The page prints a detail, and offers some to copy, so Commish keeps only these
// forms. Anything else stays out of the report, and the terminal says it in full.
const file =
  /^(?![/~])(?!.*\p{Default_Ignorable_Code_Point})(?:[\p{L}\p{N}._@()[\]+$-]+\/)*(?:[\p{L}\p{N}._@()[\]+$-]+\.(?:[cm]?[jt]sx?|css)|\.env(?:\.[a-z]+)*)$/u;
const details = {
  app_not_running:
    /^(?:npm|pnpm|yarn|bun)(?: run)? (?:dev|develop|start|serve)(?:[:_-](?:web|app|site|next|local|turbo|server|client|frontend))?$/,
  stripe_not_forwarding:
    /^(?:--all-snapshot --forward-to )?(?:localhost|127\.0\.0\.1|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,4}localhost)(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._-]+)*\/?$/,
  stripe_cli_missing: null,
  not_connected: file,
  edit_needed: file,
};
/** Only what the page shows. Tips stay in the terminal. */
function reported(steps) {
  return Object.fromEntries(
    Object.entries(steps).map(([id, { status, detail, reason }]) => {
      const allowed = reason ? details[reason] : file;
      const shown = detail !== undefined && detail.length <= 120 && allowed?.test(detail);
      return [
        id,
        {
          status,
          ...(shown ? { detail } : {}),
          ...(reason ? { reason } : {}),
        },
      ];
    }),
  );
}

/**
 * Stays until the first reward is earned: keeps looking at the five things, tells
 * the page that approved this, and follows the first friend. In Test nobody waits a
 * month, so it ends the friend's free month and skips the days for refunds.
 */
export async function followReferral(root, options) {
  const { client, notify, until, name, appUrl, stripeUrl, tools } = options;
  // Everything here ends together: by an answer, a mistake or Ctrl+C.
  const finished = new AbortController();
  const signal = AbortSignal.any([options.signal, finished.signal]);
  const sleep = (ms) =>
    delay(ms, undefined, { signal }).catch(() => {
      throw new CliError("interrupted");
    });
  const patiently = async (work) => {
    for (;;)
      try {
        return await work();
      } catch (error) {
        const left = until - Date.now();
        if (!temporary(error) || left <= 0) throw error;
        await sleep(Math.min((error.detail.retryAfter ?? 3) * 1000, left));
      }
  };
  const { code } = await patiently(() => client("POST", "/api/v1/referrals/links", theo));
  if (!isLinkCode(code)) fail("invalid_response");
  const checks = createChecks(root, {
    name,
    appUrl,
    code,
    signal,
    tools,
    until,
    onTestEvent: () => notify({ status: "test_events_sent" }),
  });

  notify({ status: "checking", customerName: theo.name, code });
  let seen = { appUrl: null, steps: null };
  let answer = null;
  const heard = () => answer?.steps?.payments?.status === "done";
  const ready = () =>
    seen.steps !== null && Object.values(seen.steps).every((step) => step.status === "done");

  const told = new Map();
  /** Says something once, until it changes. */
  const tell = (subject, event) => {
    const text = JSON.stringify(event);
    if (told.get(subject) === text) return;
    told.set(subject, text);
    notify(event);
  };
  async function looking() {
    for (;;) {
      const next = await checks.look(heard(), answer?.reward?.kind ?? options.reward);
      if (signal.aborted) throw new CliError("interrupted");
      seen = next;
      for (const [step, { status, ...rest }] of Object.entries(next.steps))
        tell(step, { status: "step", step, state: status, ...rest });
      if (ready() && !alreadySubscribed())
        tell("ready", {
          status: "ready",
          link: `${seen.appUrl}/i/${code}`,
          customerName: theo.name,
        });
      await sleep(ready() ? 5000 : 2000);
    }
  }

  // A reward from an earlier run proves nothing about the app as it is now, so then
  // the five things decide.
  let earlier;
  let skippedAt = 0;
  // The friend whose subscription is looked for in Stripe, and what was found there.
  let trial = null;
  /** Someone from an earlier run is only asked to sign up again if they never subscribed. */
  function alreadySubscribed() {
    const { friendId, status } = answer?.referral ?? {};
    if (status !== "joined" || trial?.friendId !== friendId || !trial.returning) return false;
    return !trial.looked || trial.paidAt !== null;
  }
  const joinedNow = new Set();
  function joined(friendId, subscribed = false) {
    if (joinedNow.has(friendId)) return;
    joinedNow.add(friendId);
    notify({ status: "friend_joined", friendId, ...(subscribed ? { subscribed } : {}) });
  }
  async function followTrial(friendId, months) {
    if (trial?.friendId !== friendId)
      trial = {
        friendId,
        returning: friendId === earlier.joined,
        since: Date.now(),
        askedAt: 0,
        looked: false,
        paidAt: null,
        lead: "Stripe ended the trial",
      };
    if (!trial.returning) joined(friendId);
    if (trial.paidAt === null && Date.now() - trial.askedAt >= 4000) {
      trial.askedAt = Date.now();
      const result = await endTrial({ root, friendId, stripeUrl, signal });
      if (result === "ended") trial.paidAt = Date.now();
      else if (result === "active") {
        // An earlier run ended this trial, and has already waited for the payment.
        const before = trial.returning && !trial.looked;
        trial.paidAt = before ? 0 : Date.now();
        if (!before) trial.lead = "Stripe has an active subscription for this friend";
      }
      trial.looked = true;
      joined(friendId, trial.paidAt !== null);
      if (result === "ended") notify({ status: "trial_ended", months });
      else if (keyProblems[result])
        tell("trial", { status: "trial_not_ended", code: result, guidance: keyProblems[result] });
      else if (result === "not_found" && Date.now() - trial.since >= graceMs)
        tell("trial", {
          status: "trial_not_found",
          friendId,
          guidance:
            "Stripe has no trial for this friend yet. This goes on by itself once they subscribe.",
        });
    }
    if (trial.paidAt !== null && Date.now() - trial.paidAt >= graceMs)
      tell("uncounted", {
        status: "payment_not_counted",
        friendId,
        guidance: uncounted(trial.lead),
      });
  }
  async function follow({ reward, referral }) {
    const { friendId, status, opened } = referral;
    earlier ??= {
      friendId: status === "earned" ? friendId : null,
      joined: status === "joined" ? friendId : null,
    };
    if (friendId && friendId === earlier.friendId) return ready();
    if (opened || friendId) tell("opened", { status: "link_opened", customerName: theo.name });
    if (!friendId || !status) return false;
    if (status === "joined" && reward?.kind === "months") {
      await followTrial(friendId, reward.friendAmount);
      return false;
    }
    joined(friendId, status !== "joined");
    if (status === "joined") return false;
    if (status === "refunded" || status === "refused") {
      tell("outcome", { status: "no_reward", reason: status, friendId });
      return false;
    }
    tell("paid", { status: "friend_paid", friendId });
    if (status === "earned") return true;
    if (Date.now() - skippedAt > 10_000) {
      skippedAt = Date.now();
      tell("wait", { status: "refund_days_skipped", days: 30 });
      const skip = await client("POST", "/api/v1/referrals/test-wait", { friendId }).catch(
        (error) => {
          if (!temporary(error)) throw error;
        },
      );
      return skip?.status === "earned";
    }
    return false;
  }

  async function reporting() {
    let sent = "";
    let at = 0;
    while (seen.steps === null) await sleep(100);
    for (;;) {
      const body = { steps: reported(seen.steps), appUrl: seen.appUrl, code };
      const text = JSON.stringify(body);
      // The page shows a quiet terminal after a while, so it hears from us regularly.
      const pause = seen.appUrl ? 2000 : 10_000;
      if (text !== sent || Date.now() - at >= pause) {
        answer = checkedAnswer(
          await patiently(() => client("POST", "/api/cli/referrals/progress", body)),
        );
        sent = text;
        at = Date.now();
        if (answer?.referral && (await follow(answer))) return "earned";
      }
      if (Date.now() >= until) return "waiting";
      await sleep(Math.min(500, Math.max(50, until - Date.now())));
    }
  }

  const both = [reporting(), looking()];
  const outcome = await Promise.race(both).finally(() => finished.abort());
  await Promise.allSettled(both);
  return {
    outcome,
    code,
    appUrl: seen.appUrl,
    customerName: theo.name,
    reward: answer?.reward ?? null,
    steps: reported(seen.steps),
  };
}
