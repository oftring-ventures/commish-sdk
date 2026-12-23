import { environmentFiles, everyValue, readEnvironment } from "./referrals-project.mjs";

const testKey = /^[sr]k_test_[A-Za-z0-9_]{8,}$/;
/**
 * The project's own Stripe key, and only a test one. It is read from the files the
 * app reads, used from this computer to Stripe, and never printed or sent to Commish.
 */
export function stripeTestKey(root) {
  const secrets = (values) =>
    values
      .filter(({ name, value }) => /^STRIPE_[A-Z0-9_]*$/.test(name) && /^[sr]k_/.test(value))
      .map(({ value }) => value);
  const exported = Object.entries(process.env).map(([name, value]) => ({ name, value }));
  // One Live key anywhere is reason enough to leave Stripe alone, also where it isn’t used now.
  if (secrets([...everyValue(root), ...exported]).some((value) => !testKey.test(value)))
    return { problem: "live_key" };
  const used = [...readEnvironment(root)].map(([name, { value }]) => ({
    name,
    value: process.env[name] ?? value,
  }));
  const [key] = secrets([...used, ...exported]);
  return key ? { key } : { problem: "no_key" };
}
export const keyProblems = {
  live_key:
    "A Stripe key in this project’s env files or in this terminal isn’t a test key, so the free month isn’t skipped.",
  no_key: `There’s no Stripe test key in ${environmentFiles.at(1)}, so the free month isn’t skipped.`,
  refused:
    "Stripe refused this project’s test key, so the free month isn’t skipped. A restricted key has to read and write subscriptions for that.",
};

/**
 * Ends the free month of one friend's test subscription, found by the metadata the
 * app gave it. Answers "ended", "active" when none is left to end, "not_found" yet, or
 * a problem to tell the developer.
 */
export async function endTrial({ root, friendId, stripeUrl = "https://api.stripe.com", signal }) {
  const { key, problem } = stripeTestKey(root);
  if (!key) return problem;
  const ask = async (path, body) => {
    const response = await fetch(`${stripeUrl}/v1/subscriptions${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${key}`,
        ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if ([401, 403].includes(response.status)) return { refused: true };
    if (!response.ok) throw new Error("stripe_unavailable");
    return response.json();
  };
  try {
    const find = async (status) => {
      for (let after = ""; ; ) {
        const list = await ask(`?status=${status}&limit=100${after}`);
        if (list.refused) return list;
        const own = list.data?.find(
          (item) =>
            item.livemode === false &&
            item.status === status &&
            item.metadata?.commish_friend === friendId &&
            /^sub_[A-Za-z0-9_]+$/.test(item.id),
        );
        const last = list.data?.at(-1)?.id;
        if (own || !list.has_more || !last) return own;
        after = `&starting_after=${encodeURIComponent(last)}`;
      }
    };
    const own = await find("trialing");
    if (own?.refused) return "refused";
    if (!own) return (await find("active"))?.id ? "active" : "not_found";
    const ended = await ask(`/${own.id}`, { trial_end: "now" });
    return ended.refused ? "refused" : "ended";
  } catch {
    return "not_found";
  }
}
