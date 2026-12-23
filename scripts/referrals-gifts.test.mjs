import assert from "node:assert/strict";
import test from "node:test";
import { createReferrals } from "../packages/sdk/dist/referrals.js";
import { earned, email, reward } from "./fixtures/referral-earned.mjs";

/** Every way a reward is given. */
const kinds = ["dollars", "credits"];
const refund = ({ account, invoice }) => account.refund(account.chargeOf(invoice.id));

test("while a payment is disputed its reward waits, and a lost dispute ends it", async (t) => {
  for (const kind of kinds)
    for (const older of [false, true])
      for (const [status, answer] of [
        ["needs_response", "failed"],
        ["under_review", "failed"],
        ["warning_needs_response", "failed"],
        ["appeal_under_review", "failed"],
        ["a status of later years", "failed"],
        ["won", "given"],
        ["warning_closed", "given"],
        ["prevented", "given"],
        ["lost", "refunded"],
      ]) {
        const one = await earned(t, reward(kind, 10), { older });
        one.subscribes();
        const charge = one.account.chargeOf(one.invoice.id);
        one.account.dispute(charge, status);
        assert.equal(await one.ask(), answer, status);
        if (answer !== "given") {
          assert.equal(one.credit(), 0);
          assert(!one.calls.some(({ personId }) => personId === "mina"));
        }
        if (answer !== "failed") continue;
        assert.match(one.logs[0], /tried again later \(dispute_open, rfg_/);
        one.account.dispute(charge, "won");
        assert.equal(await one.ask(), "given");
      }
});

test("a key that may not read disputes is told so, and nothing is given", async (t) => {
  const one = await earned(t);
  one.subscribes();
  one.account.dispute(one.account.chargeOf(one.invoice.id), "won");
  const refused = Object.assign(new Error("sk_test_secret"), { type: "StripePermissionError" });
  one.account.fail("disputes.list", refused);
  assert.equal(await one.ask(), "failed");
  assert.match(one.logs[0], /\(stripe_permission_missing: Disputes, rfg_/);
  one.account.fail("disputes.list");
  assert.equal(await one.ask(), "failed");
  assert.equal(one.credit(), 0);
  // A payment nobody disputed never needs that permission.
  const plain = await earned(t);
  plain.subscribes();
  plain.account.fail("disputes.list", refused);
  assert.equal(await plain.ask(), "given");
});

test("a payment that only went back in part still earns the reward", async (t) => {
  const part = await earned(t, reward("credits", 10));
  part.account.refund(part.account.chargeOf(part.invoice.id), 1899);
  assert.equal(await part.ask(), "given");

  const several = await earned(t, reward("credits", 10));
  const [first] = several.account.state.charges.values();
  several.account.charge(several.invoice, 500);
  several.account.refund(first);
  assert.equal(await several.ask(), "given");
  const all = await earned(t, reward("credits", 10));
  const second = all.account.charge(all.invoice, 500);
  for (const charge of [all.account.chargeOf(all.invoice.id), second]) all.account.refund(charge);
  assert.equal(await all.ask(), "refunded");
});

test("a reward that takes over 15 seconds is left for later", async (t) => {
  const one = await earned(t);
  one.subscribes();
  one.account.fail("customers.list", "hang");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  void one.ask();
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  while (!one.account.state.asked.some(([call]) => call === "customers.list")) await settle();
  t.mock.timers.tick(14_999);
  await settle();
  assert.deepEqual(one.logs, []);
  t.mock.timers.tick(1);
  await settle();
  assert.match(one.logs[0], /\(timeout, rfg_/);
});

test("no reward is started 45 seconds after they were handed out", async (t) => {
  for (const [ms, given] of [
    [44_999, 2],
    [45_000, 1],
  ]) {
    const one = await earned(t, reward("credits", 10));
    await one.referrals.joined({ code: one.code, friendId: "lena" });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let calls = 0;
    const slow = createReferrals({
      ...one.options,
      giveReward: async () => {
        calls += 1;
        if (calls === 1) t.mock.timers.tick(ms);
        return true;
      },
    });
    // Two friends joined. What each gets needs no Stripe.
    await slow.gifts(undefined, { now: true });
    assert.equal(calls, given);
    t.mock.timers.reset();
  }
});

test("the made-up customer of the setup needs nothing, and only in Test", async (t) => {
  const personId = "commish-test-theo";
  for (const kind of kinds) {
    const one = await earned(t, reward(kind, 10));
    one.mine.gift.personId = personId;
    assert.equal(await one.ask(), "given");
    assert.deepEqual(one.account.state.asked, []);
    assert(!one.calls.some((gift) => gift.personId === personId));
    assert.deepEqual(one.logs, []);

    const said = [];
    const live = createReferrals({
      ...one.options,
      key: `cm_live_rk_${"k".repeat(43)}`,
      giveReward: async (gift) => gift.personId !== personId,
      fetch: async (_, { body }) => {
        said.push(JSON.parse(body));
        return Response.json({ data: { status: "recorded" } });
      },
    });
    await live.give(one.mine.gift, one.account.client());
    const reason = kind === "credits" ? "not_set_up" : "customer_not_found";
    assert.deepEqual(said, [{ status: "later", reason }]);
  }
});

test("dollars are credit in US dollars, and nothing else", async (t) => {
  for (const [what, set, answer] of [
    ["a dollar subscription", (a, mina) => a.subscribe(mina), "given"],
    ["another currency", (a, mina) => a.subscribe(mina, { currency: "eur" }), "currency"],
    [
      "one of each",
      (a, mina) => {
        a.subscribe(mina, { currency: "eur" });
        a.subscribe(mina);
      },
      "given",
    ],
    ["no subscription, paid in dollars before", (a, mina) => paidIn(a, mina, "usd"), "given"],
    ["no subscription, paid in euros before", (a, mina) => paidIn(a, mina, "eur"), "currency"],
    ["never paid anything", () => {}, "no_subscription"],
  ]) {
    const one = await earned(t, reward("dollars", 10));
    const mina = one.account.addCustomer({ email });
    set(one.account, mina);
    assert.equal(await one.ask(), answer, what);
    assert.equal(one.credit(), answer === "given" ? 1000 : 0, what);
    if (answer === "no_subscription")
      assert.equal(one.account.state.customers.get(mina).currency, null);
  }
  function paidIn(account, customer, currency) {
    account.state.customers.get(customer).currency = currency;
  }
});

test("a payment refunded in full gives nothing, whatever the kind", async (t) => {
  for (const kind of kinds)
    for (const older of [false, true]) {
      const one = await earned(t, reward(kind, 10), { older });
      one.subscribes();
      refund(one);
      // Only a full refund counts.
      assert.equal(await one.ask(), "refunded");
      assert.equal(one.state.friends.get("omar").status, "refunded");
      assert.equal(one.credit(), 0);
      assert(!one.calls.some(({ personId }) => personId === "mina"));
      assert.equal(await one.ask(), "refunded");
      assert.equal(one.mine.answers.length, 1);
    }
});

test("a refund after a reward was given doesn’t undo that it was", async (t) => {
  for (const kind of kinds) {
    const one = await earned(t, reward(kind, 10));
    one.subscribes();
    // It is given, and the process stops before it can say so.
    one.fail(/gifts\/rfg/, 503, 3);
    await one.ask();
    refund(one);
    one.account.state.answers.clear();
    assert.equal(await one.ask(), "given", kind);
    assert.equal(one.state.friends.get("omar").status, "earned");
    assert.equal(one.account.state.balance.length, kind === "credits" ? 0 : 1);
    assert.equal(
      one.calls.filter(({ personId }) => personId === "mina").length,
      kind === "credits" ? 1 : 0,
    );
  }
});

test("while Stripe can’t say whether it was refunded, nothing is given", async (t) => {
  for (const kind of kinds)
    for (const [older, call] of [
      [false, "invoices.retrieve"],
      [false, "invoicePayments.list"],
      [false, "paymentIntents.retrieve"],
      [true, "charges.retrieve"],
    ]) {
      const one = await earned(t, reward(kind, 10), { older });
      one.subscribes();
      one.account.fail(call);
      assert.equal(await one.ask(), "failed", call);
      assert.equal(one.credit(), 0);
      assert(!one.calls.some(({ personId }) => personId === "mina"));
      assert.match(one.logs[0], /wasn’t given. It’s tried again later \(\w+, rfg_/);
      assert(!one.logs.join().includes("sk_test_secret"));
      assert.equal(await one.ask(), "given", call);
    }
  // A payment from another Stripe account, or one that isn't Stripe's at all.
  for (const paymentId of ["in_elsewhere", "order-1"]) {
    const one = await earned(t, reward("credits", 10));
    one.mine.gift.paymentId = paymentId;
    assert.equal(await one.ask(), "failed");
  }
  // A friend who was erased leaves nothing to look up.
  const erased = await earned(t, reward("credits", 10));
  erased.mine.gift.paymentId = null;
  assert.equal(await erased.ask(), "given");
});

test("payments the app reported by hand are looked up too", async (t) => {
  for (const refunded of [false, true]) {
    const one = await earned(t, reward("credits", 10));
    const charge = one.account.chargeOf(one.invoice.id);
    charge.refunded = refunded;
    for (const id of [charge.id, charge.payment_intent]) {
      one.mine.gift.paymentId = id;
      one.mine.status = "waiting";
      assert.equal(await one.ask(), refunded ? "refunded" : "given");
    }
  }
});

test("a credit is given once, wherever giving it is interrupted", async (t) => {
  const restarted = (one) => createReferrals(one.options);
  for (const kind of kinds.filter((name) => name !== "credits"))
    for (const [what, interrupt, first] of [
      ["asking what is waiting", (o) => o.fail(/claim/, "drop", 3), undefined],
      ["finding the person", (o) => o.account.fail("customers.list"), "failed"],
      ["finding what was given", (o) => o.account.fail(balance("list")), "failed"],
      ["finding the subscription", (o) => o.account.fail("subscriptions.list"), "failed"],
      ["creating it", (o) => o.account.fail(balance("create")), "failed"],
      ["Stripe’s answer to it", (o) => o.account.lose(balance("create")), "failed"],
      ["saying it was given", (o) => o.fail(/gifts\/rfg/, 503, 3), undefined],
    ])
      for (const days of [0, 2]) {
        const one = await earned(t, reward(kind, 10));
        one.subscribes();
        interrupt(one);
        assert.equal(await one.ask(), first, what);
        // Stripe forgets its idempotency keys after a day.
        if (days) one.account.state.answers.clear();
        assert.equal(await one.ask(undefined, restarted(one)), "given", what);
        assert.equal(one.credit(), 1000, what);
        assert.equal(one.account.state.balance.length, 1, what);
        assert.equal(await one.ask(), "given");
        assert.equal(one.mine.answers.filter((answer) => answer === "given").length, 1);
      }
  function balance(verb) {
    return `customers.${verb}BalanceTransaction${verb === "list" ? "s" : ""}`;
  }
});

test("two processes with the same gift create one credit", async (t) => {
  const one = await earned(t);
  one.subscribes();
  const { gift } = one.mine;
  const stray = () => createReferrals(one.options).give(gift, one.account.client());
  await Promise.all([stray(), stray(), stray()]);
  assert.equal(one.account.state.balance.length, 1);
  assert.equal(one.mine.answers.length, 1);
});

test("a credit is found however long ago it was, and by any customer they were", async (t) => {
  const one = await earned(t);
  const mina = one.account.addCustomer({ email });
  one.account.subscribe(mina);
  const entry = (more) => ({ customer: mina, amount: 1, currency: "usd", metadata: {}, ...more });
  one.account.state.balance.push(
    entry({ id: "old", metadata: { commish_gift: one.mine.gift.giftId } }),
    ...Array.from({ length: 250 }, (_, i) => entry({ id: `later-${i}` })),
  );
  assert.equal(await one.ask(), "given");
  assert.equal(one.account.state.balance.length, 251);

  const moved = await earned(t);
  const first = moved.subscribes();
  moved.fail(/gifts\/rfg/, 503, 3);
  await moved.ask();
  // Their next checkout made another customer, with the subscription that goes on.
  first.status = "canceled";
  moved.subscribes();
  moved.account.state.answers.clear();
  assert.equal(await moved.ask(), "given");
  assert.equal(moved.account.state.balance.length, 1);
});

test("a history too long to read is never taken as “not given”", async (t) => {
  const one = await earned(t);
  one.subscribes();
  const client = one.account.client();
  client.customers.listBalanceTransactions = async () => ({
    data: [{ id: "cbtxn_x", metadata: {} }],
    has_more: true,
  });
  assert.equal(await one.ask(client), "failed");
  assert.equal(one.credit(), 0);
});

test("one of several customers is only credited when it can be told which", async (t) => {
  const one = await earned(t);
  const both = [one.account.addCustomer({ email }), one.account.addCustomer({ email })];
  for (const customer of both) one.subscribes({ customer });
  assert.equal(await one.ask(), "customer_not_found");
  one.account.state.subscriptions.get(
    [...one.account.state.subscriptions.keys()].at(-1),
  ).cancel_at_period_end = true;
  assert.equal(await one.ask(), "given");
  assert.equal(one.account.state.balance[0].customer, both[0]);
});

test("credits, seats and the rest are handed to the app, once for each ID", async (t) => {
  for (const given of [
    reward("credits", 500),
    reward("gigabytes", 5),
    reward("seats", 1),
    reward("other", 3, { unitName: "Exports" }),
  ]) {
    const one = await earned(t, given);
    // Without a Stripe client only what a friend gets for joining is handed out.
    await one.referrals.gifts(undefined, { now: true });
    assert.deepEqual(one.calls, [
      {
        giftId: one.calls[0].giftId,
        personId: "omar",
        kind: given.kind,
        amount: 5,
        unitName: given.unitName,
      },
    ]);
    one.fail(/gifts\/rfg/, 503, 3);
    await one.ask();
    assert.equal(await one.ask(), "given");
    assert.equal(one.calls.length, 2);
    assert.equal(one.handed.size, 2);
    assert.equal(one.handed.get(one.mine.gift.giftId).amount, given.customerAmount);
    assert.deepEqual(one.account.state.balance, []);
  }
});

test("a reward the app can’t hand over yet waits, and the log says for what", async (t) => {
  for (const [giveReward, answer, said] of [
    [undefined, "not_set_up", /write giveReward.*\(not_set_up, rfg_/],
    [async () => false, "not_set_up", /write giveReward/],
    [async () => {}, "not_set_up", /for it to return true/],
    [() => Promise.reject(new Error("db password")), "failed", /\(app_unavailable, rfg_/],
  ]) {
    const one = await earned(t, reward("credits", 500));
    const app = createReferrals({ ...one.options, giveReward });
    assert.equal(await one.ask(undefined, app), answer);
    assert.match(one.logs[0], said);
    assert(!one.logs.join().includes("db password"));
    assert.equal(await one.ask(), "given");
  }
});

test("a customer’s reward is never given without a Stripe client to check the payment", async (t) => {
  for (const kind of kinds) {
    const one = await earned(t, reward(kind, 10));
    one.subscribes();
    // Commish doesn't hand these out then. If it did, they'd still wait.
    await one.hold();
    await one.referrals.give(one.mine.gift, undefined);
    assert.deepEqual(one.mine.answers, ["failed"]);
    assert.match(one.logs[0], /stripe_client_required/);
    assert.equal(one.credit(), 0);
  }
});

test("a reward in months waits, and the log says so", async (t) => {
  const one = await earned(t, reward("months"));
  one.subscribes();
  assert.equal(await one.ask(), "failed");
  assert.match(one.logs[0], /tried again later \(months, rfg_/);
  assert.equal(one.credit(), 0);
});

test("gifts that make no sense are left alone", async (t) => {
  const one = await earned(t);
  one.subscribes();
  const { gift } = one.mine;
  for (const odd of [
    { amount: 0 },
    { amount: -5 },
    { amount: 1.5 },
    { amount: "1" },
    { kind: "euros" },
    { personId: 5 },
    // Given at checkout already.
    { for: "friend" },
  ]) {
    await one.hold();
    await one.referrals.give({ ...gift, ...odd }, one.account.client());
  }
  assert.equal(one.mine.answers.length, 7);
  assert.deepEqual(new Set(one.mine.answers), new Set(["failed"]));
  one.mine.answers.length = 0;
  for (const giftId of ["../payments", "rfg_1", undefined, 5])
    await one.referrals.give({ ...gift, giftId }, one.account.client());
  assert.deepEqual(one.mine.answers, []);
  assert.equal(one.credit(), 0);
});

test("a payment that was never reported is found by the name in its metadata", async (t) => {
  const one = await earned(t);
  const { account, state, referrals, code } = one;
  for (const friendId of ["lena", "Lena", "sam"]) {
    await referrals.joined({ code, friendId });
    state.unpaid.add(friendId);
  }
  const lena = account.subscribe(account.addCustomer(), { metadata: { commish_friend: "lena" } });
  account.pay(lena, { amount: 0 });
  const first = account.pay(lena);
  // More than Stripe shows at once.
  for (let i = 0; i < 101; i += 1) account.pay(lena);
  account.fail("subscriptions.search");
  await one.ask();
  assert.equal(state.friends.get("lena").status, "joined");
  assert.match(one.logs.at(-1), /friend whose payment is missing \(stripe_unavailable\)/);
  assert(!/lena|sam/i.test(one.logs.join()));
  await one.ask();
  const found = state.friends.get("lena");
  assert.deepEqual([found.status, found.paymentId], ["waiting", first.id]);
  assert.equal(found.paidAt, new Date(first.status_transitions.paid_at * 1000).toISOString());
  assert.equal(state.friends.get("Lena").status, "joined");
  assert.equal(state.friends.get("sam").status, "joined");
});

test("rewards are asked for once a minute, sooner after a sign-up, and not in an outage", async (t) => {
  const one = await earned(t);
  const claims = () =>
    one.state.requests.filter(({ path }) => path.endsWith("/claim")).map(({ text }) => text);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const event = { id: "evt_1", type: "customer.updated", livemode: false, data: { object: {} } };
  await one.referrals.stripeEvent(event, one.account.client());
  await one.referrals.stripeEvent(event, one.account.client());
  assert.deepEqual(claims(), ['{"stripe":true}']);
  // A busy widget doesn't use up the minute of the events that customers wait for.
  await one.referrals.gifts();
  await one.referrals.gifts();
  assert.deepEqual(claims(), ['{"stripe":true}', '{"stripe":false}']);
  await one.referrals.gifts(undefined, { now: true });
  t.mock.timers.tick(60_000);
  await one.referrals.stripeEvent(event, one.account.client());
  assert.equal(claims().length, 4);
  one.fail(/friends/, 503);
  await one.referrals.checkout("omar", { mode: "subscription" });
  await one.referrals.gifts(undefined, { now: true });
  assert.equal(claims().length, 4);
  t.mock.timers.tick(30_000);
  await one.referrals.gifts(undefined, { now: true });
  assert.equal(claims().length, 5);
  await createReferrals({ key: "", fetch: () => assert.fail("no request") }).gifts();
  await one.referrals.stripeEvent({ ...event, livemode: true }, one.account.client());
  assert.equal(claims().length, 5);
});
