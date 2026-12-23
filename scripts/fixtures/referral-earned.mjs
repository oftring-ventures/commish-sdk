// A reward that a customer has earned, in front of a stand-in for Commish and for Stripe.
import assert from "node:assert/strict";
import { createReferrals, FRIEND_METADATA } from "../../packages/sdk/dist/referrals.js";
import { startReferralsServer } from "./referrals-server.mjs";
import { stripeAccount } from "./stripe-account.mjs";

const key = `cm_test_rk_${"k".repeat(43)}`;
export const reward = (kind, customerAmount = 1, more = {}) => ({
  kind,
  friendAmount: 5,
  customerAmount,
  unitName: null,
  ...more,
});
export const email = "mina@example.com";

/**
 * Mina shared her link, Omar joined and paid, and Mina's reward is earned. Each `ask`
 * is a Stripe event a minute or more after the last one.
 */
export async function earned(t, given = reward("dollars", 10), { amount, older = false } = {}) {
  const server = await startReferralsServer({ keys: [key], reward: given });
  t.after(server.close);
  const account = stripeAccount();
  const people = { mina: { email }, omar: { email: "omar@example.com" } };
  const logs = [];
  const handed = new Map();
  const calls = [];
  const options = {
    key,
    apiUrl: server.apiUrl,
    log: (line) => logs.push(line),
    findPerson: async (id) => people[id] ?? null,
    // As the generated file asks: one entry for each ID, however often it is called.
    giveReward: async (gift) => {
      calls.push(gift);
      handed.set(gift.giftId, gift);
      return true;
    },
    rewardGiven: async (giftId) => handed.has(giftId),
  };
  const referrals = createReferrals(options);
  const { code } = await referrals.link({ customerId: "mina", name: "Mina" });
  await referrals.joined({ code, friendId: "omar" });
  const friend = account.subscribe(account.addCustomer({ email: people.omar.email }), {
    metadata: { [FRIEND_METADATA]: "omar" },
  });
  const invoice = account.pay(friend, { amount: amount ?? 1900 });
  const paid = { friendId: "omar", paidAt: new Date(), sameCard: false, currency: "usd" };
  await referrals.payment({ ...paid, paymentId: invoice.id, amount: invoice.amount_paid });
  await referrals.request("POST", "/test-wait", { friendId: "omar" });
  const [mine] = [...server.state.gifts.values()].filter(({ gift }) => gift.for === "customer");
  assert.equal(mine.gift.paymentId, invoice.id);
  return {
    ...server,
    account,
    people,
    logs,
    calls,
    handed,
    options,
    referrals,
    code,
    friend,
    invoice,
    mine,
    /** Claims Mina's gift without giving it, as a process that then does something else. */
    hold: () => {
      server.handOutAgain();
      return referrals.request("POST", "/gifts/claim", { stripe: true });
    },
    /** Mina's own subscription. She pays it, unless `paid` is null. */
    subscribes(more, paid = {}) {
      const { customer = account.addCustomer({ email }), ...rest } = more ?? {};
      const subscription = account.subscribe(customer, rest);
      if (paid) account.pay(subscription, paid);
      return subscription;
    },
    /** What Mina has to spend, in cents. */
    credit: () => account.state.balance.reduce((sum, entry) => sum - entry.amount, 0),
    async ask(client = account.client({ older }), app = referrals) {
      server.handOutAgain();
      await app.gifts(client, { now: true });
      return mine.answers.at(-1);
    },
  };
}
