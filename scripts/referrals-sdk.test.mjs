import assert from "node:assert/strict";
import test from "node:test";
import {
  createReferrals,
  FRIEND_METADATA,
  REFERRAL_COOKIE_SECONDS,
  ReferralsError,
} from "../packages/sdk/dist/referrals.js";
import { startReferralsServer } from "./fixtures/referrals-server.mjs";
import { stripeAccount } from "./fixtures/stripe-account.mjs";

const key = `cm_test_rk_${"k".repeat(43)}`;
async function fixture(t, options = {}) {
  const server = await startReferralsServer({ keys: [key], ...options });
  t.after(() => server.close());
  const logs = [];
  const referrals = createReferrals({
    key,
    apiUrl: server.apiUrl,
    log: (line) => logs.push(line),
  });
  return { server, referrals, logs, ...server };
}
async function friendOf(referrals, friendId = "friend-1") {
  const { code } = await referrals.link({ customerId: "customer-1", name: "Mina Okafor" });
  await referrals.joined({ code, friendId });
  return code;
}
const invoice = (extra = {}) => ({
  id: "in_1",
  object: "invoice",
  status: "paid",
  amount_paid: 1900,
  currency: "usd",
  status_transitions: { paid_at: 1_800_000_000 },
  parent: { subscription_details: { metadata: { [FRIEND_METADATA]: "friend-1" } } },
  ...extra,
});
const event = (type, object, extra = {}) => ({
  id: "evt_1",
  type,
  livemode: false,
  created: 1_800_000_001,
  data: { object },
  ...extra,
});
const paths = (state) => state.requests.map(({ method, path }) => `${method} ${path.slice(17)}`);

test("typed methods follow a referral from the link to its reward", async (t) => {
  const { referrals } = await fixture(t);
  assert.equal(referrals.mode, "test");
  assert.equal((await referrals.reward()).reward.kind, "months");
  assert.deepEqual(await referrals.link({ customerId: "customer-1", name: "Mina Okafor" }), {
    code: "mina",
    created: true,
  });
  assert.equal((await referrals.open("mina")).firstName, "Mina");
  assert.deepEqual(await referrals.open("nobody"), { status: "unknown_link" });
  assert.equal((await referrals.joined({ code: "mina", friendId: "friend-1" })).status, "joined");
  const paid = {
    friendId: "friend-1",
    paymentId: "in_1",
    amount: 1900,
    currency: "usd",
    sameCard: false,
  };
  const first = await referrals.payment({ ...paid, paidAt: new Date(1_800_000_000_000) });
  assert.equal(first.status, "recorded");
  assert.equal(first.reward.waitsUntil, "2027-02-14T08:00:00.000Z");
  assert.equal((await referrals.customer("customer-1")).friends[0].status, "waiting");
  const refund = { friendId: "friend-1", paymentId: "in_1" };
  assert.deepEqual(await referrals.refund({ ...refund, amount: 900 }), { status: "reward_kept" });
  assert.deepEqual(await referrals.refund({ ...refund, amount: null }), { status: "reward_ended" });
  assert.deepEqual(await referrals.erase("customer-1"), { status: "erased" });
  assert.deepEqual(await referrals.customer("customer-1"), { status: "no_link" });
});

test("an email address never leaves the app, as an ID or as a name", async (t) => {
  const { referrals, state } = await fixture(t);
  await referrals.link({ customerId: "customer-1", name: "mina@example.com" });
  for (const call of [
    () => referrals.link({ customerId: "mina@example.com" }),
    () => referrals.joined({ code: "mina", friendId: "omar@example.com" }),
    () => referrals.customer("mina@example.com"),
    () => referrals.erase("../../links"),
  ])
    await assert.rejects(call, { code: "invalid_id" });
  assert.deepEqual(await referrals.checkout("omar@example.com", { mode: "subscription" }), {
    mode: "subscription",
  });
  assert(!JSON.stringify(state.requests).includes("@"));
});

test("retries what may pass, refuses at once what won’t, and never shows the key", async (t) => {
  const { referrals, state, fail } = await fixture(t);
  fail(/links/, "drop");
  fail(/links/, 503);
  assert.equal((await referrals.link({ customerId: "customer-1" })).created, true);
  assert.equal(state.requests.length, 3);
  fail(/customers/, 429);
  assert.equal((await referrals.customer("customer-1")).status, "found");
  state.requests.length = 0;
  const wrong = createReferrals({ key: `cm_test_rk_${"x".repeat(43)}`, apiUrl: `${referrals}` });
  await assert.rejects(wrong.reward(), { code: "invalid_api_url" });
  const refused = createReferrals({
    key: `cm_test_rk_${"x".repeat(43)}`,
    apiUrl: referrals.options.apiUrl,
  });
  const error = await refused.reward().catch((reason) => reason);
  assert(error instanceof ReferralsError);
  assert.deepEqual(
    [error.code, error.status, error.requestId],
    ["invalid_referral_key", 401, "req_1"],
  );
  assert.equal(state.requests.length, 1);
  assert(!`${error.stack}${JSON.stringify(error)}`.includes("xxxx"));
  const leaky = createReferrals({
    key,
    fetch: async (_url, init) => {
      throw new Error(`failed with ${init.headers.authorization}`);
    },
  });
  const thrown = await leaky.open("mina").catch((reason) => reason);
  assert.equal(thrown.code, "unreachable");
  assert(!`${thrown.stack}${thrown.cause}${JSON.stringify(thrown)}`.includes(key));
});

test("sends the key only over HTTPS or to this computer", async () => {
  for (const apiUrl of [
    "http://app.example.test/api/v1",
    "https://user:pass@app.example.test/api/v1",
    "ftp://localhost/api/v1",
    "nonsense",
  ])
    await assert.rejects(
      createReferrals({ key, apiUrl, fetch: () => assert.fail("no request") }).reward(),
      { code: "invalid_api_url" },
    );
});

test("without a key every function the app calls does nothing", async () => {
  for (const missing of ["", "cm_test_sk_not_a_referral_key"]) {
    const off = createReferrals({ key: missing, fetch: () => assert.fail("no request") });
    assert.equal(off.mode, null);
    assert.equal(off.remember("mina"), null);
    assert.equal((await off.signedUp({ cookie: "x", friendId: "a", createdAt: 0 })).done, false);
    const params = { mode: "subscription" };
    assert.equal(await off.checkout("friend-1", params), params);
    await off.stripeEvent(event("invoice.paid", invoice()));
    await assert.rejects(off.reward(), ReferralsError);
  }
});

test("the cookie keeps the first opening and refuses anything altered or old", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const referrals = createReferrals({ key });
  const cookie = referrals.remember("Mina");
  assert.deepEqual(referrals.recall(cookie), { code: "mina", openedAt: 1_800_000_000_000 });
  t.mock.timers.tick(60_000);
  assert.equal(referrals.remember("mina", cookie), cookie);
  assert.equal(referrals.recall(referrals.remember("omar", cookie)).code, "omar");
  for (const bad of ["../x", "a", "-", "a".repeat(41), "mina.1"])
    assert.equal(referrals.remember(bad), null);
  const [code, seconds, signature] = cookie.split(".");
  for (const bad of [
    `${code}.${Number(seconds) - 86_400}.${signature}`,
    `omar.${seconds}.${signature}`,
    `${code}.${seconds}`,
    `${cookie}.x`,
    `${code}.${seconds}.é${signature.slice(1)}`,
    "x".repeat(500),
    "",
    null,
  ])
    assert.equal(referrals.recall(bad), null);
  assert.equal(createReferrals({ key: `cm_test_rk_${"z".repeat(43)}` }).recall(cookie), null);
  t.mock.timers.tick(REFERRAL_COOKIE_SECONDS * 1000);
  assert.equal(referrals.recall(cookie), null);
});

test("only an account made after the link was opened joins", async (t) => {
  const { referrals, state } = await fixture(t);
  const { code } = await referrals.link({ customerId: "customer-1", name: "Mina" });
  const cookie = referrals.remember(code);
  const sign = (friendId, createdAt) => referrals.signedUp({ cookie, friendId, createdAt });
  for (const createdAt of [new Date(Date.now() - 3_600_000), "not a date", null, undefined])
    assert.deepEqual(await sign("old-1", createdAt), { done: true, status: "existing_customer" });
  assert.equal(state.friends.size, 0);
  assert.deepEqual(await sign("friend-1", new Date()), { done: true, status: "joined" });
  assert.deepEqual(await sign("friend-1", Date.now()), { done: true, status: "already_joined" });
  assert.deepEqual(await sign("customer-1", new Date()), { done: true, status: "own_link" });
});

test("a failing Commish can’t stop a sign-up, and the join can be sent later", async (t) => {
  const { referrals, state, fail, logs } = await fixture(t);
  const { code } = await referrals.link({ customerId: "customer-1", name: "Mina" });
  const input = { cookie: referrals.remember(code), friendId: "friend-1", createdAt: new Date() };
  fail(/friends/, 500, 3);
  const started = Date.now();
  assert.deepEqual(await referrals.signedUp(input), { done: false, status: "unavailable" });
  assert(Date.now() - started < 5_500);
  assert.match(logs[0], /sign-up wasn’t reported \(service_unavailable\)/);
  assert.equal((await referrals.signedUp(input)).status, "joined");
  assert.equal(state.friends.size, 1);
  // A server that accepts the connection and never answers is cut off too.
  const silent = createReferrals({
    key,
    log: () => {
      throw new Error("a broken logger");
    },
    fetch: (_url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const waited = Date.now();
  assert.equal((await silent.signedUp(input)).done, false);
  assert(Date.now() - waited < 6_000);
});

/** The app's Stripe client, as far as a checkout asks it anything. */
const stripeWith = ({ own = [], named = [], ...more } = {}) => {
  const asked = [];
  return {
    asked,
    subscriptions: {
      list: async (query) => {
        asked.push(query);
        return { data: own };
      },
      search: async (query) => {
        asked.push(query);
        return { data: named };
      },
      ...more,
    },
  };
};
const noon = Date.UTC(2027, 0, 31, 12);
/** A friend whose reward is known, without a server, at a fixed time. */
function friendAt(t, reward = {}, now = noon) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const logs = [];
  const referrals = createReferrals({
    key,
    log: (line) => logs.push(line),
    fetch: async () =>
      Response.json({
        data: {
          status: "already_joined",
          reward: { kind: "months", friendAmount: 1, customerAmount: 1, unitName: null, ...reward },
        },
      }),
  });
  return { referrals, logs };
}

test("checkout adds a friend’s month without touching what the app set", async (t) => {
  const { referrals, state } = await fixture(t);
  const params = { mode: "subscription", line_items: [{ price: "price_1", quantity: 1 }] };
  assert.equal(await referrals.checkout("friend-1", params, stripeWith()), params);
  await friendOf(referrals);
  const added = await referrals.checkout("friend-1", params, stripeWith());
  assert.deepEqual(added.line_items, params.line_items);
  assert.deepEqual(added.subscription_data.metadata, { [FRIEND_METADATA]: "friend-1" });
  const days = added.subscription_data.trial_period_days;
  assert(days >= 28 && days <= 31, `${days}`);
  assert.equal(params.subscription_data, undefined);
  const own = await referrals.checkout(
    "friend-1",
    {
      ...params,
      subscription_data: { trial_period_days: 14, description: "Pro", metadata: { plan: "pro" } },
    },
    stripeWith(),
  );
  const { trial_period_days: withOwn, ...kept } = own.subscription_data;
  assert(withOwn >= 28 + 14 && withOwn <= 31 + 14, `${withOwn}`);
  assert.deepEqual(kept, {
    description: "Pro",
    metadata: { plan: "pro", [FRIEND_METADATA]: "friend-1" },
  });
  const once = { mode: "payment" };
  assert.equal(await referrals.checkout("friend-1", once, stripeWith()), once);
  const anchored = await referrals.checkout(
    "friend-1",
    { subscription_data: { billing_cycle_anchor: 1_900_000_000 } },
    stripeWith(),
  );
  assert.equal(anchored.subscription_data.trial_period_days, undefined);
  // Asking who someone is never makes them a friend.
  assert.equal(state.friends.size, 1);
});

test("a checkout tried again later the same day asks Stripe for the same thing", async (t) => {
  const { referrals } = friendAt(t);
  const params = { mode: "subscription", subscription_data: { trial_period_days: 14 } };
  const first = await referrals.checkout("friend-1", params, stripeWith());
  // January 31 to February 28, and the app's own two weeks.
  assert.equal(first.subscription_data.trial_period_days, 28 + 14);
  assert.equal(first.subscription_data.trial_end, undefined);
  // The month starts when the app's own trial ends: March 2 to April 2, not February's 28 days.
  const longer = { mode: "subscription", subscription_data: { trial_period_days: 30 } };
  const after = await referrals.checkout("friend-1", longer, stripeWith());
  assert.equal(after.subscription_data.trial_period_days, 30 + 31);
  t.mock.timers.tick(3 * 3_600_000);
  assert.deepEqual(await referrals.checkout("friend-1", params, stripeWith()), first);
  const ends = Date.UTC(2027, 2, 31, 9) / 1000;
  const fixed = await referrals.checkout(
    "friend-1",
    { subscription_data: { trial_end: ends } },
    stripeWith(),
  );
  assert.equal(fixed.subscription_data.trial_end, Date.UTC(2027, 3, 30, 9) / 1000);
  assert.equal(fixed.subscription_data.trial_period_days, undefined);
});

test("long rewards stay inside Stripe’s two years", async (t) => {
  const { referrals } = friendAt(t, { friendAmount: 900 });
  const data = async (subscription_data) =>
    (await referrals.checkout("friend-1", { subscription_data }, stripeWith())).subscription_data;
  assert.equal((await data({ trial_period_days: 300 })).trial_period_days, 730);
  const { trial_end } = await data({ trial_end: noon / 1000 + 40 * 86_400 });
  assert(trial_end * 1000 <= noon + 730 * 86_400_000, `${trial_end}`);
  assert(trial_end * 1000 > noon + 690 * 86_400_000, `${trial_end}`);
});

test("only a first subscription gets the month, and only when Stripe says it is one", async (t) => {
  const { referrals, logs } = friendAt(t);
  const checkout = async (stripe, params = { mode: "subscription", customer: "cus_1" }) => {
    logs.length = 0;
    const { subscription_data } = await referrals.checkout("friend-1", params, stripe);
    assert.equal(subscription_data.metadata[FRIEND_METADATA], "friend-1");
    return subscription_data.trial_period_days;
  };
  const named = (friend) => ({ id: "sub_0", metadata: { [FRIEND_METADATA]: friend } });

  const fresh = stripeWith();
  assert.equal(await checkout(fresh), 28);
  assert.deepEqual(fresh.asked, [
    { customer: "cus_1", status: "all", limit: 1 },
    { query: `metadata["${FRIEND_METADATA}"]:"friend-1"`, limit: 100 },
  ]);
  assert.equal(await checkout(stripeWith({ own: [{ id: "sub_0" }] })), undefined);
  // Each checkout can make a new customer, so the friend's own name is looked for too.
  assert.equal(await checkout(stripeWith({ named: [named("friend-1")] })), undefined);
  assert.equal(
    await checkout(stripeWith({ named: [named("friend-1")] }), { mode: "subscription" }),
    undefined,
  );
  // Stripe's search takes "Friend-1" for the same word.
  assert.equal(await checkout(stripeWith({ named: [named("Friend-1")] })), 28);
  assert.deepEqual(logs, []);

  const down = async () => {
    throw new Error("sk_test_secret");
  };
  for (const [stripe, why] of [
    [undefined, /left out \(stripe_client_required\)/],
    [stripeWith({ search: undefined }), /stripe_client_required/],
    [stripeWith({ list: down }), /left out \(stripe_unavailable\)/],
    [stripeWith({ search: down }), /stripe_unavailable/],
    [stripeWith({ search: async () => ({}) }), /stripe_unavailable/],
  ]) {
    assert.equal(await checkout(stripe), undefined);
    assert.equal(logs.length, 1);
    assert.match(logs[0], why);
  }
});

test("whoever checks out while Commish is down is named, and only a friend’s payment counts", async (t) => {
  const { referrals, fail, state, logs } = await fixture(t);
  const cookie = referrals.remember(await friendOf(referrals));
  const asked = () => state.requests.filter(({ path }) => path.endsWith("/friends")).length;
  const params = { mode: "subscription", line_items: [{ price: "price_1", quantity: 1 }] };
  const checkout = (id, value) =>
    referrals.checkout(id, params, stripeWith(), { cookie: value, createdAt: new Date() });
  const named = (id) => ({ ...params, subscription_data: { metadata: { [FRIEND_METADATA]: id } } });
  const before = asked();
  // One try without a cookie, two with one.
  fail(/friends/, 503);
  assert.deepEqual(await checkout("friend-1"), named("friend-1"));
  assert.match(logs[0], /without an answer about a referral \(service_unavailable\)/);
  assert.equal(asked(), before + 1);
  // It would answer now, but every checkout of an outage mustn't wait to find out.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 29_000 });
  assert.deepEqual(await checkout("friend-1", cookie), named("friend-1"));
  assert.deepEqual(await checkout("stranger-1"), named("stranger-1"));
  assert.equal(await checkout("mina@example.com"), params);
  assert.equal(asked(), before + 1);
  t.mock.timers.tick(2_000);
  // An answer that says this isn't a friend still changes nothing.
  assert.equal(await checkout("stranger-1"), params);
  const later = await checkout("friend-1");
  assert.equal(typeof later.subscription_data.trial_period_days, "number");
  fail(/friends/, 503, 2);
  assert.deepEqual(await checkout("friend-1", cookie), named("friend-1"));
  assert.equal(asked(), before + 5);

  // What Stripe says once each of those two has paid.
  const pays = (id, { subscription_data }) =>
    referrals.stripeEvent(
      event("invoice.paid", invoice({ id, parent: { subscription_details: subscription_data } })),
      stripeAccount().client(),
    );
  logs.length = 0;
  await pays("in_2", named("stranger-1"));
  assert.deepEqual([...state.friends.keys()], ["friend-1"]);
  assert.equal(state.friends.get("friend-1").status, "joined");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /If nobody sent them, there’s nothing to do \(not_referred, evt_1\)/);
  assert(!logs[0].includes("stranger"));
  await pays("in_1", named("friend-1"));
  assert.equal(state.friends.get("friend-1").status, "waiting");
  assert.equal(logs.length, 1);
});

test("only an outage makes later checkouts skip Commish", async () => {
  const answer =
    (status, body = { error: { code: "invalid_request" } }) =>
    () =>
      Response.json(body, { status });
  const broken = () => {
    throw new TypeError("fetch failed");
  };
  // The status arrived, and then the connection stalled or broke.
  const cutOff = () =>
    new Response(
      new ReadableStream({
        start: (body) => body.error(new DOMException("timed out", "TimeoutError")),
      }),
    );
  for (const [first, pauses] of [
    [broken, true],
    [cutOff, true],
    [() => new Response("<html>"), false],
    [answer(500), true],
    [answer(503), true],
    [answer(429), true],
    [answer(400), false],
    [answer(401), false],
    [answer(422), false],
    [answer(200, {}), false],
  ]) {
    let requests = 0;
    const referrals = createReferrals({
      key,
      log: () => {},
      fetch: async () => {
        requests += 1;
        return first();
      },
    });
    const params = { mode: "subscription" };
    await referrals.checkout("friend-1", params, stripeWith());
    await referrals.checkout("friend-2", params, stripeWith());
    assert.equal(requests, pauses ? 1 : 2, `${first}`);
  }
});

test("a checkout waits a second and a half for Commish, or twice that with a cookie", async (t) => {
  const slow = () => {
    const state = { requests: 0 };
    state.referrals = createReferrals({
      key,
      log: () => {},
      fetch: (_url, { signal }) => {
        state.requests += 1;
        return new Promise((_, reject) => {
          // A real request keeps Node.js running. A timeout signal on its own doesn’t.
          const open = setTimeout(() => {}, 10_000);
          signal.addEventListener("abort", () => {
            clearTimeout(open);
            reject(signal.reason);
          });
        });
      },
    });
    return state;
  };
  for (const [referred, requests, atMost] of [
    [false, 1, 1_900],
    [true, 2, 3_400],
  ]) {
    const silent = slow();
    const cookie = referred ? silent.referrals.remember("mina") : undefined;
    const joining = { cookie, createdAt: new Date(), done: () => assert.fail("not sent yet") };
    const started = Date.now();
    await silent.referrals.checkout("friend-1", { mode: "subscription" }, stripeWith(), joining);
    assert(Date.now() - started < atMost);
    assert.equal(silent.requests, requests);
  }

  // The join that sign-up couldn't send and the question who this is are one request.
  const { referrals, state } = await fixture(t);
  const { code } = await referrals.link({ customerId: "customer-1", name: "Mina" });
  let done = 0;
  const late = {
    cookie: referrals.remember(code),
    createdAt: new Date(),
    done: () => {
      done += 1;
      throw new Error("a page can’t delete a cookie");
    },
  };
  state.requests.length = 0;
  const added = await referrals.checkout("friend-1", { mode: "subscription" }, stripeWith(), late);
  assert.equal(typeof added.subscription_data.trial_period_days, "number");
  assert.deepEqual(paths(state), ["POST /friends"]);
  assert.equal(state.friends.get("friend-1").code, code);
  assert.equal(done, 1);
  const old = { ...late, createdAt: new Date(Date.now() - 3_600_000) };
  const params = { mode: "subscription" };
  assert.equal(await referrals.checkout("old-1", params, stripeWith(), old), params);
  assert.equal(state.friends.size, 1);
});

test("a link’s code that isn’t one is never handed to the app", async () => {
  for (const code of ["../admin", "a", "\u001b[2Jmina", "MINA", "x".repeat(41), undefined]) {
    const referrals = createReferrals({
      key,
      fetch: async () => Response.json({ data: { status: "found", code, created: true } }),
    });
    await assert.rejects(referrals.link({ customerId: "a" }), { code: "invalid_response" });
    await assert.rejects(referrals.customer("a"), { code: "invalid_response" });
  }
});

test("paid invoices count in both shapes; free ones and strangers don’t", async (t) => {
  const { referrals, state } = await fixture(t);
  await friendOf(referrals);
  await referrals.stripeEvent(event("invoice.paid", invoice({ amount_paid: 0 })));
  await referrals.stripeEvent(event("invoice.paid", invoice({ parent: null })));
  await referrals.stripeEvent(event("customer.created", { id: "cus_1" }));
  assert.equal(state.friends.get("friend-1").status, "joined");
  const older = invoice({
    parent: undefined,
    subscription_details: { metadata: { [FRIEND_METADATA]: "friend-1" } },
  });
  await referrals.stripeEvent(event("invoice.payment_succeeded", older));
  await referrals.stripeEvent(event("invoice.paid", invoice()));
  const friend = state.friends.get("friend-1");
  assert.deepEqual([friend.status, friend.paymentId], ["waiting", "in_1"]);
  assert.equal(friend.paidAt, "2027-01-15T08:00:00.000Z");
  // Every event proves Stripe reaches the app, but it's said once a minute.
  assert.equal(paths(state).filter((path) => path === "POST /checks").length, 1);
});

test("a webhook answers whatever goes wrong, and test money never reaches Live", async (t) => {
  const { referrals, state, fail, logs } = await fixture(t);
  await friendOf(referrals);
  const charge = event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: "pi_1" });
  await referrals.stripeEvent(charge);
  assert.match(logs.at(-1), /stripe_client_required/);
  await referrals.stripeEvent(charge, {
    invoices: {},
    invoicePayments: {
      list: async () => {
        throw new Error("sk_test_secret");
      },
    },
  });
  assert(!logs.join().includes("sk_test_secret"));
  for (const odd of [null, "event", {}, event("invoice.paid", null), event("invoice.paid", [])])
    await referrals.stripeEvent(odd);
  fail(/payments/, 500, 3);
  await referrals.stripeEvent(event("invoice.paid", invoice()));
  assert.match(logs.at(-1), /Resend it in Stripe \(service_unavailable, evt_1\)/);
  const stranger = invoice({
    parent: { subscription_details: { metadata: { [FRIEND_METADATA]: "omar.okafor" } } },
  });
  await referrals.stripeEvent(event("invoice.paid", stranger));
  assert.match(logs.at(-1), /isn’t known as a referred friend.*\(not_referred, evt_1\)/);
  await referrals.stripeEvent(event("invoice.paid", stranger, { id: "omar@example.com" }));
  assert.match(logs.at(-1), /\(not_referred\)\.$/);
  assert(!/omar|friend-1/.test(logs.join()));
  assert.equal(state.friends.get("friend-1").status, "joined");
  await referrals.stripeEvent(event("invoice.paid", invoice(), { livemode: true }));
  assert.equal(state.friends.get("friend-1").status, "joined");
  const live = createReferrals({
    key: `cm_live_rk_${"k".repeat(43)}`,
    fetch: () => assert.fail("a test event must not reach Live"),
  });
  await live.stripeEvent(event("invoice.paid", invoice()));
});

test("before Go Live a Live key works quietly: nothing is added, read, retried or logged", async (t) => {
  const { server, state } = await fixture(t);
  const liveKey = `cm_live_rk_${"k".repeat(43)}`;
  const known = server.allowLiveKey(liveKey);
  const logs = [];
  const live = createReferrals({
    key: liveKey,
    apiUrl: server.apiUrl,
    log: (line) => logs.push(line),
  });
  const sent = () =>
    state.requests.splice(0).map(({ method, path }) => `${method} ${path.slice(17)}`);
  assert.deepEqual(await live.reward(), { mode: "live", on: false, reward: null });
  sent();

  const fields = { mode: "subscription", allow_promotion_codes: true };
  const noStripe = new Proxy({}, { get: (_, name) => assert.fail(`Stripe was asked: ${name}`) });
  assert.equal(await live.checkout("friend-1", fields, noStripe), fields);
  // The next one asks again, because the button may have been pressed since.
  assert.equal(await live.checkout("friend-1", fields, noStripe), fields);
  assert.deepEqual(sent(), ["POST /friends", "POST /friends"]);
  const cookie = live.remember("mina");
  assert.deepEqual(await live.signedUp({ cookie, friendId: "friend-1", createdAt: new Date() }), {
    done: false,
    status: "unavailable",
  });
  assert.deepEqual(sent(), ["POST /friends"]);

  const charge = { id: "ch_1", refunded: true, payment_intent: "pi_1" };
  await live.stripeEvent(event("charge.refunded", charge, { livemode: true }), noStripe);
  await live.stripeEvent(event("invoice.paid", invoice(), { livemode: true }));
  assert.deepEqual(sent(), ["GET ", "GET "]);
  await live.gifts();
  assert.deepEqual(sent(), ["POST /gifts/claim"]);
  await assert.rejects(live.link({ customerId: "customer-1" }), {
    code: "not_live",
    message: /works once someone presses Go Live in Commish/,
  });
  // Commish may refuse the question whether it's on just as well.
  let asked = 0;
  const refused = createReferrals({
    key: liveKey,
    log: (line) => logs.push(line),
    fetch: async () => {
      asked += 1;
      return Response.json({ error: { code: "not_live" } }, { status: 409 });
    },
  });
  await refused.stripeEvent(event("invoice.paid", invoice(), { livemode: true }), noStripe);
  assert.equal(asked, 1);
  assert.deepEqual(logs, []);

  known.live = true;
  const { code } = await live.link({ customerId: "customer-1", name: "Mina" });
  await live.joined({ code, friendId: "friend-1" });
  sent();
  await live.stripeEvent(event("invoice.paid", invoice(), { livemode: true }));
  // Once it's on, an event no longer asks whether it is.
  assert.equal(sent()[0], "GET /friends/friend-1");
  assert.equal(state.friends.get("friend-1").status, "waiting");
  // Now that rewards are there, a missing Stripe client is worth saying.
  assert.match(logs.join(), /referralPayment gets your Stripe client/);
});

test("an event isn’t lost when Commish can’t say whether referrals are on", async (t) => {
  const { server, state } = await fixture(t);
  const liveKey = `cm_live_rk_${"k".repeat(43)}`;
  server.allowLiveKey(liveKey, { live: true });
  const options = { key: liveKey, apiUrl: server.apiUrl, log: () => {} };
  await friendOf(createReferrals(options));
  server.fail(/referrals$/, 503, 3);
  await createReferrals(options).stripeEvent(event("invoice.paid", invoice(), { livemode: true }));
  assert.equal(state.friends.get("friend-1").status, "waiting");
});
