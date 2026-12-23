import assert from "node:assert/strict";
import test from "node:test";
import { createReferrals, FRIEND_METADATA } from "../packages/sdk/dist/referrals.js";
import { stripeAccount } from "./fixtures/stripe-account.mjs";

const key = `cm_test_rk_${"k".repeat(43)}`;
const coupon = "commish_friend_10_usd";
/** Omar joined, and gets $10 off his first payment. */
function omar() {
  const account = stripeAccount();
  account.state.prices.set("price_usd", { id: "price_usd", currency: "usd", unit_amount: 1900 });
  account.state.prices.set("price_eur", { id: "price_eur", currency: "eur", unit_amount: 1900 });
  const logs = [];
  const people = { omar: { email: "omar@example.com" } };
  const options = {
    key,
    findPerson: async (id) => people[id] ?? null,
    log: (line) => logs.push(line),
    fetch: async () =>
      Response.json({
        data: {
          status: "already_joined",
          gifts: [],
          reward: { kind: "dollars", friendAmount: 10, customerAmount: 20, unitName: null },
        },
      }),
  };
  let referrals = createReferrals(options);
  /** Another process of the same app, which remembers nothing. */
  const restart = () => {
    referrals = createReferrals(options);
  };
  const checkout = (params = {}, client = account.client()) =>
    referrals.checkout("omar", { ...monthly, ...params }, client);
  /** One event about a subscription, from Stripe to the app. */
  const hear = (type, object, client = account.client()) =>
    referrals.stripeEvent({ id: "evt_1", type, livemode: false, data: { object } }, client);
  const credit = () =>
    account.state.balance.map(({ customer, amount, currency }) => [customer, amount, currency]);
  return { account, logs, checkout, hear, credit, people, restart };
}
const monthly = { mode: "subscription", line_items: [{ price: "price_usd", quantity: 1 }] };
const named = { subscription_data: { metadata: { [FRIEND_METADATA]: "omar" } } };
/** What the metadata says when the dollars come as credit instead. */
const promised = { commish_friend: "omar", commish_friend_dollars: "10" };

test("a friend’s dollars come off their first payment, with one coupon for everyone", async () => {
  const { account, logs, checkout } = omar();
  const offered = { ...monthly, ...named, discounts: [{ coupon }] };
  assert.deepEqual(await checkout(), offered);
  assert.deepEqual(account.state.coupons.get(coupon), {
    object: "coupon",
    id: coupon,
    amount_off: 1000,
    currency: "usd",
    duration: "once",
    name: "$10 off from a friend",
    valid: true,
  });
  // Stripe refuses a box for promotion codes beside a discount.
  assert.deepEqual(await checkout({ allow_promotion_codes: true }), offered);
  assert.deepEqual(await checkout({ discounts: [] }), offered);
  const price_data = { currency: "USD", unit_amount: 1000, product: "prod_1" };
  const line_items = [{ price_data }, monthly.line_items[0]];
  assert.deepEqual(await checkout({ line_items }), { ...offered, line_items });
  const customer = account.addCustomer({ currency: "usd" });
  assert.deepEqual(await checkout({ customer }), { ...offered, customer });
  assert.equal(account.state.asked.filter(([call]) => call === "coupons.create").length, 1);
  assert.deepEqual(logs, []);
});

const price = (unit_amount, more) => [
  { price_data: { currency: "usd", unit_amount, ...more }, quantity: 1 },
];
const eur = [{ price: "price_eur", quantity: 1 }];

test("the dollars are left out where they could stop a sale, or aren’t theirs", async () => {
  for (const [what, params, why, set = () => {}] of [
    ["a discount of the app’s own", { discounts: [{ coupon: "own" }] }, "app_has_discounts"],
    ["another currency", { line_items: eur }, "currency"],
    ["one price in another", { line_items: [...monthly.line_items, ...eur] }, "currency"],
    ["a session in another", { currency: "eur" }, "currency"],
    ["nothing to buy", { line_items: [] }, "currency"],
    [
      "a first subscription Stripe can’t confirm",
      {},
      "stripe_unavailable",
      (o) => o.account.fail("subscriptions.search"),
    ],
  ]) {
    const one = omar();
    set(one);
    const given = { allow_promotion_codes: true, ...params };
    const expected = { ...monthly, ...given, ...named };
    assert.deepEqual(await one.checkout(given), expected, what);
    assert.equal(one.logs.length, 1, what);
    assert.match(
      one.logs[0],
      new RegExp(`dollars off were left out of checkout \\(${why}\\)`),
      what,
    );
  }
  const euros = omar();
  const customer = euros.account.addCustomer({ currency: "eur" });
  assert.deepEqual((await euros.checkout({ customer })).subscription_data, named.subscription_data);
  const none = omar();
  assert.deepEqual(await none.checkout({}, null), { ...monthly, ...named });
  assert.match(none.logs[0], /stripe_client_required/);

  // Someone who subscribed before is an ordinary customer, so nothing is said.
  const back = omar();
  back.account.subscribe(back.account.addCustomer(), named.subscription_data);
  for (const given of [{ allow_promotion_codes: true }, { subscription_data: ownTrial }]) {
    const { subscription_data } = await back.checkout(given);
    assert.deepEqual(subscription_data.metadata, named.subscription_data.metadata);
  }
  assert.deepEqual(back.logs, []);
});

const ownTrial = { trial_period_days: 14 };
test("where a coupon can’t take the dollars off, the subscription says they come as credit", async () => {
  const seats = (minimum) => ({ adjustable_quantity: { enabled: true, minimum } });
  const [plan] = monthly.line_items;
  const changed = (more) => (o) =>
    o.account.state.coupons.set(coupon, {
      amount_off: 1000,
      currency: "usd",
      duration: "once",
      valid: true,
      ...more,
    });
  const refused = Object.assign(new Error(), { type: "StripePermissionError" });
  for (const [what, params, why, set = () => {}] of [
    ["a trial of the app’s own", { subscription_data: ownTrial }],
    ["a trial until a day", { subscription_data: { trial_end: 1_900_000_000 } }],
    ["a first period of another length", { subscription_data: { billing_cycle_anchor: 1.9e9 } }],
    ["billed by use", { line_items: price(5, { recurring: { usage_type: "metered" } }) }],
    ["tiers", { line_items: price(null, { billing_scheme: "tiered" }) }],
    ["packages", { line_items: price(1900, { transform_quantity: { divide_by: 5 } }) }],
    ["one unknown price of two", { line_items: [plan, ...price(null)] }],
    ["29 cents would be left", { line_items: price(1029) }],
    ["one cent would be left", { line_items: price(1001) }],
    ["49 cents would be left", { line_items: price(1049) }],
    ["less left with three", { line_items: [{ ...price(343)[0], quantity: 3 }] }],
    ["seats that can go down", { line_items: [{ ...price(343)[0], quantity: 9, ...seats(2) }] }],
    ["a line that can go away", { line_items: [...price(1020), { ...plan, ...seats() }] }],
    ["a free first month that can grow", { line_items: price(500), optional_items: [plan] }],
    ["a changed coupon", {}, "coupon_changed", changed({ duration: "forever" })],
    ["a used-up coupon", {}, "coupon_changed", changed({ valid: false })],
    ["another amount", {}, "coupon_changed", changed({ amount_off: 500 })],
    [
      "a coupon for some products only",
      {},
      "coupon_changed",
      changed({ applies_to: { products: ["prod_other"] } }),
    ],
    [
      "a coupon that can’t be made",
      {},
      "stripe_unavailable",
      (o) => o.account.fail("coupons.create"),
    ],
    [
      "no permission",
      {},
      "stripe_permission_missing",
      (o) => o.account.fail("coupons.create", refused),
    ],
  ]) {
    const one = omar();
    set(one);
    const given = { ...monthly, allow_promotion_codes: true, ...params };
    const { subscription_data, ...rest } = await one.checkout(given);
    const { subscription_data: own, ...before } = given;
    assert.deepEqual(rest, before, what);
    assert.deepEqual(subscription_data, { ...own, metadata: promised }, what);
    if (!why) assert.deepEqual(one.logs, [], what);
    else assert.match(one.logs[0], new RegExp(`as credit after this checkout \\(${why}\\)`), what);
  }
});

test("a plan the dollars cover completely, or down to 50 cents, is still sold", async () => {
  const [seat] = price(1050);
  for (const line_items of [
    ...[500, 1000, 1050].map((cents) => price(cents)),
    [{ ...price(350)[0], quantity: 3 }],
    // However many seats they take, there is enough left.
    [{ ...seat, quantity: 5, adjustable_quantity: { enabled: true } }],
  ])
    assert.deepEqual((await omar().checkout({ line_items })).discounts, [{ coupon }]);
});

test("a Stripe that never answers holds up a checkout for four seconds, no longer", async (t) => {
  const one = omar();
  one.account.fail("coupons.retrieve", "hang");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answer;
  void one.checkout().then((fields) => {
    answer = fields;
  });
  while (!one.account.state.asked.some(([call]) => call === "coupons.retrieve"))
    await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(4_000);
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(answer?.subscription_data.metadata, promised);
  assert.match(one.logs[0], /\(timeout\)/);
});

/** Omar finished a checkout whose dollars come as credit: a trial, with its first invoice. */
function trialing(one, more = {}) {
  const customer = one.account.addCustomer({ email: "omar@example.com" });
  const subscription = one.account.subscribe(customer, {
    metadata: promised,
    status: "trialing",
    ...more,
  });
  return { customer, subscription, invoice: one.account.pay(subscription, { amount: 0 }) };
}

test("the first event of that subscription credits the dollars, once", async () => {
  for (const first of ["customer.subscription.created", "invoice.paid"]) {
    const one = omar();
    const { customer, subscription, invoice } = trialing(one);
    const about = (type) => (type === "invoice.paid" ? invoice : subscription);
    await one.hear(first, about(first));
    assert.deepEqual(one.credit(), [[customer, -1000, "usd"]]);
    const [{ metadata }] = one.account.state.balance;
    assert.match(metadata.commish_gift, /^friend_[0-9a-f]{32}$/);
    assert.equal(metadata.commish_reward, "$10 for joining");
    // Every later event finds it, also after Stripe forgot its idempotency keys.
    one.account.state.answers.clear();
    for (const type of ["invoice.paid", "customer.subscription.updated", "invoice.paid"]) {
      one.restart();
      await one.hear(type, about(type));
    }
    assert.equal(one.credit().length, 1);
    // So does a second checkout, which made another customer.
    const again = trialing(one);
    one.restart();
    await one.hear("invoice.paid", again.invoice);
    assert.equal(one.credit().length, 1);
    assert.deepEqual(one.logs, []);
  }
});

test("dollars that couldn’t be credited are tried again at the next event", async () => {
  for (const [what, interrupt, code] of [
    ["finding what was given", (a) => a.fail(balance("list")), "app_unavailable"],
    ["the answer to it", (a) => a.lose(balance("create")), "app_unavailable"],
    ["creating it", (a) => a.fail(balance("create")), "app_unavailable"],
    ["their address", (a) => a.fail("customers.list"), "app_unavailable"],
  ]) {
    const one = omar();
    const { invoice } = trialing(one);
    interrupt(one.account);
    await one.hear("invoice.paid", invoice);
    assert.equal(one.logs.length, 1, what);
    const said = `tried again at the next event of their subscription \\(${code}, evt_1\\)`;
    assert.match(one.logs[0], new RegExp(said));
    assert(!one.logs[0].includes("sk_test_secret"));
    one.account.state.answers.clear();
    await one.hear("invoice.paid", invoice);
    assert.equal(one.credit().length, 1, what);
  }
  const bare = omar();
  await bare.hear("invoice.paid", trialing(bare).invoice, null);
  assert.match(bare.logs[0], /dollars weren’t credited.*\(stripe_client_required, evt_1\)/);
  function balance(verb) {
    return `customers.${verb}BalanceTransaction${verb === "list" ? "s" : ""}`;
  }
});

test("a credit that takes over 15 seconds is left for the next event", async (t) => {
  const { account, hear, credit, logs } = omar();
  const plan = account.subscribe(account.addCustomer({ email: "omar@example.com" }), {
    metadata: promised,
  });
  account.fail("customers.listBalanceTransactions", "hang");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  let done = false;
  void hear("customer.subscription.updated", plan).then(() => {
    done = true;
  });
  await settle();
  const late = () => logs.filter((line) => /dollars weren’t credited/.test(line));
  t.mock.timers.tick(14_999);
  await settle();
  assert.deepEqual([done, late()], [false, []]);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(done, true);
  assert.match(late()[0], /next event of their subscription \(timeout, evt_1\)/);
  assert.deepEqual(credit(), []);
  t.mock.timers.reset();
  await hear("customer.subscription.updated", plan);
  assert.deepEqual(credit(), [[plan.customer, -1000, "usd"]]);
});

test("once a friend has their dollars, later events don’t read their balance", async () => {
  const { account, hear, credit } = omar();
  const reads = () =>
    account.state.asked.filter(([call]) => call === "customers.listBalanceTransactions").length;
  const buys = (friend) =>
    account.subscribe(account.addCustomer(), { metadata: { ...promised, commish_friend: friend } });
  const plan = buys("lena");
  // What didn’t work isn’t remembered as done.
  account.fail("customers.createBalanceTransaction");
  await hear("customer.subscription.updated", plan);
  assert.deepEqual([credit().length, reads()], [0, 1]);
  await hear("customer.subscription.updated", plan);
  assert.deepEqual([credit().length, reads()], [1, 2]);
  for (let i = 0; i < 3; i += 1) await hear("customer.subscription.updated", plan);
  assert.deepEqual([credit().length, reads()], [1, 2]);
  // It remembers a thousand friends, and looks again for one from before those.
  for (let i = 0; i < 999; i += 1) await hear("customer.subscription.updated", buys(`f${i}`));
  await hear("customer.subscription.updated", plan);
  assert.equal(reads(), 1001);
  await hear("customer.subscription.updated", buys("one-more"));
  await hear("customer.subscription.updated", plan);
  assert.deepEqual([credit().length, reads()], [1001, 1003]);
});

test("only a friend with a running subscription in dollars is credited", async () => {
  for (const [type, more, log] of [
    ["customer.subscription.created", { status: "incomplete" }],
    ["customer.subscription.deleted", { status: "canceled" }],
    ["invoice.payment_failed", {}],
    ["invoice.paid", { currency: "eur" }, /\(currency, evt_1\)/],
    ["invoice.paid", { metadata: { commish_friend: "omar" } }],
    ["invoice.paid", { metadata: { ...promised, commish_friend_dollars: "-5" } }],
    ["invoice.paid", { metadata: { ...promised, commish_friend_dollars: "ten" } }],
  ]) {
    const one = omar();
    const { subscription, invoice } = trialing(one, more);
    await one.hear(type, type.startsWith("invoice") ? invoice : subscription);
    assert.deepEqual(one.credit(), []);
    assert.equal(one.logs.length, log ? 1 : 0);
    if (log) assert.match(one.logs[0], log);
  }
});

test("two checkouts that both need the coupon get it, also when an answer is lost", async () => {
  const both = omar();
  const client = both.account.client();
  const found = await Promise.all([both.checkout({}, client), both.checkout({}, client)]);
  for (const { discounts } of found) assert.deepEqual(discounts, [{ coupon }]);
  assert.equal(both.account.state.coupons.size, 1);

  const one = omar();
  one.account.lose("coupons.create");
  const { discounts, subscription_data } = await one.checkout();
  assert.deepEqual([discounts, subscription_data.metadata], [undefined, promised]);
  assert.deepEqual((await one.checkout()).discounts, [{ coupon }]);
  // A business that deletes it gets a new one at the next checkout, not a broken sale.
  one.account.state.coupons.clear();
  assert.deepEqual((await one.checkout()).discounts, [{ coupon }]);
  assert.equal(one.account.state.coupons.size, 1);
});
