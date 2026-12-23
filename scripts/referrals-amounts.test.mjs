import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { addHelp } from "../packages/sdk/bin/add-command.mjs";
import { createReferrals } from "../packages/sdk/dist/referrals.js";
import { earned, reward } from "./fixtures/referral-earned.mjs";

const event = (type, object) => ({ id: "evt_1", type, livemode: false, data: { object } });
/** What was sent to one address, newest last. */
const sent = ({ state }, path) =>
  state.requests.filter((one) => one.path.endsWith(path)).map(({ text }) => JSON.parse(text));

test("an amount is whole and a currency is in small letters, or nothing is sent", async () => {
  const referrals = createReferrals({
    key: `cm_test_rk_${"k".repeat(43)}`,
    fetch: () => assert.fail("nothing is sent"),
  });
  const ids = { friendId: "omar", paymentId: "in_1" };
  const paid = { ...ids, paidAt: new Date(), amount: 1900, currency: "usd", sameCard: null };
  const amount = { code: "invalid_amount", message: /whole number from 1, .*1900 for \$19/ };
  for (const wrong of [19.5, 0, -1900, "1900", Number.NaN, 2 ** 60, undefined]) {
    await assert.rejects(referrals.payment({ ...paid, amount: wrong }), amount);
    await assert.rejects(referrals.refund({ ...ids, amount: wrong }), amount);
  }
  await assert.rejects(referrals.payment({ ...paid, amount: null }), amount);
  const currency = { code: "invalid_currency", message: /three small letters, .*such as usd/ };
  for (const wrong of ["USD", "us", "usdc", "", null, undefined, ["usd"]])
    await assert.rejects(referrals.payment({ ...paid, currency: wrong }), currency);
});

test("every invoice a friend pays is reported, with what was paid of it", async (t) => {
  for (const older of [false, true]) {
    const one = await earned(t, reward("credits", 10), { older });
    const { account, friend, state } = one;
    const client = account.client({ older });
    one.state.requests.length = 0;
    const renewal = account.pay(friend);
    friend.items.data[0].amount = 2900;
    const change = account.pay(friend, { lines: [account.prorated(700), account.prorated(-200)] });
    const both = account.pay(friend, {
      lines: [account.prorated(500), ...account.linesOf(friend)],
    });
    const credited = account.pay(friend, { credit: 1000 });
    const euros = account.pay(friend, { currency: "eur" });
    const nothing = [account.pay(friend, { credit: 2900 }), account.pay(friend, { amount: 0 })];
    // Stripe sends both, and sends each again when it isn't sure.
    for (const invoice of [renewal, change, both, credited, euros, ...nothing])
      for (const type of ["invoice.paid", "invoice.payment_succeeded", "invoice.paid"])
        await one.referrals.stripeEvent(event(type, invoice), client);
    const known = [...state.payments].map(([id, paid]) => [id, paid.amount, paid.currency]);
    assert.deepEqual(known.slice(1), [
      [renewal.id, 1900, "usd"],
      [change.id, 500, "usd"],
      [both.id, 3400, "usd"],
      [credited.id, 1900, "usd"],
      [euros.id, 2900, "eur"],
    ]);
    // The friend’s first payment opened the reward, and still is the one it is about.
    assert.equal(state.friends.get("omar").paymentId, one.invoice.id);
    const names = ["amount", "currency", "friendId", "paidAt", "paymentId", "sameCard"];
    for (const body of sent(one, "/payments")) assert.deepEqual(Object.keys(body).sort(), names);
    assert(
      !/@|cus_|card|pm_|sk_/.test(
        JSON.stringify(sent(one, "/payments")).replaceAll("sameCard", ""),
      ),
    );
    assert.deepEqual(one.logs, []);
  }
});

/** One more charge of $19 for an invoice that was paid already. */
const again = (account, { invoice }) => account.charge(account.state.invoices.get(invoice), 1900);
/** What can happen to the $19 of a payment, and how much went back then. Null is all of it. */
const outcomes = [
  ["a part refunded", (a, charge) => a.refund(charge, 500), 500],
  ["all refunded", (a, charge) => a.refund(charge), null],
  ["all refunded in two parts", (a, charge) => [500, 1400].map((n) => a.refund(charge, n)), null],
  ["a dispute lost", (a, charge) => a.dispute(charge, "lost"), null],
  ["a dispute won", (a, charge) => a.dispute(charge, "won"), undefined],
  ["a part refunded, and a dispute won", (a, c) => [a.refund(c, 500), a.dispute(c, "won")], 500],
  [
    "a part refunded, and the rest lost",
    (a, c) => [a.refund(c, 500), a.dispute(c, "lost", { amount: 1400 })],
    null,
  ],
  ["a dispute about a part lost", (a, c) => a.dispute(c, "lost", { amount: 600 }), null],
  ["$17 of the $19 lost", (a, c) => a.dispute(c, "lost", { amount: 1700 }), null],
  [
    "a part refunded, and the rest lost at another rate",
    (a, c) => [a.refund(c, 500), a.dispute(c, "lost", { amount: 1200 })],
    null,
  ],
  ["paid twice, and once refunded", (a, c) => a.refund(again(a, c)), undefined],
  ["paid twice, and $5 refunded", (a, c) => a.refund(again(a, c), 500), undefined],
  ["paid twice, and both refunded", (a, c) => [a.refund(again(a, c)), a.refund(c)], null],
  [
    "$5 too much paid, and $9 refunded",
    (a, c) => {
      c.amount = 2400;
      a.refund(c, 900);
    },
    400,
  ],
  [
    "the only charge refunded, of an invoice partly paid outside Stripe",
    (a, charge) => {
      charge.amount = 1400;
      a.refund(charge);
    },
    1400,
  ],
  ["one of two charges refunded", (a, _c, second) => a.refund(second), 500, 2],
  ["one of two charges lost", (a, c) => a.dispute(c, "lost"), null, 2],
  ["the smaller of two charges lost", (a, _c, second) => a.dispute(second, "lost"), null, 2],
  ["one refunded, the other lost", (a, c, d) => [a.refund(c), a.dispute(d, "lost")], null, 2],
  ["both refunded", (a, c, d) => [a.refund(c), a.refund(d)], null, 2],
];
/** Omar paid $19, with one charge or two, and this happened to it. */
async function after(t, [, change, , charges = 1], options) {
  const one = await earned(t, reward("credits", 10), options);
  const { account, invoice } = one;
  const first = account.chargeOf(invoice.id);
  let second;
  if (charges === 2) {
    first.amount = 1400;
    second = account.charge(invoice, 500);
  }
  change(account, first, second);
  one.state.requests.length = 0;
  const all = [...account.state.charges.values()].filter((one) => one.invoice === invoice.id);
  return { ...one, all };
}
/** The events Stripe sends about a charge as it is now. */
const eventsOf = ({ account }, charge, { named = false } = {}) => {
  const { invoice, ...rest } = charge;
  return [
    ...(charge.amount_refunded
      ? [event("charge.refunded", named ? { ...rest, invoice } : rest)]
      : []),
    ...account.state.disputes
      .filter((dispute) => dispute.charge === charge.id)
      .map((dispute) => event("charge.dispute.closed", dispute)),
  ];
};

test("what went back is reported, and the look before giving agrees with it", async (t) => {
  for (const outcome of outcomes)
    for (const [older, named] of [[false], [true, true], [true, false]]) {
      const [what, , amount, charges] = outcome;
      // An older Stripe has one charge for an invoice.
      if (older && charges) continue;
      const one = await after(t, outcome, { older });
      const client = one.account.client({ older });
      const gone = amount === null;
      for (const charge of one.all)
        for (const said of eventsOf(one, charge, { named }))
          await one.referrals.stripeEvent(said, client);
      const bodies = sent(one, "/refunds");
      assert.deepEqual(one.logs, [], what);
      assert.equal(bodies.length > 0, amount !== undefined, what);
      for (const body of bodies)
        assert.deepEqual(body, { friendId: "omar", paymentId: one.invoice.id, amount }, what);
      const { refunded } = one.state.payments.get(one.invoice.id);
      assert.equal(refunded, gone ? 1900 : (amount ?? 0), what);
      assert.equal(one.state.friends.get("omar").status, gone ? "refunded" : "earned", what);

      // The same, when no event of it ever came.
      const unheard = await after(t, outcome, { older });
      assert.equal(await unheard.ask(), gone ? "refunded" : "given", what);
      assert.deepEqual(sent(unheard, "/refunds"), []);
    }
});

test("more that goes back is reported as it grows, and all of it only then", async (t) => {
  const one = await earned(t, reward("credits", 10));
  const { account, invoice, referrals, state } = one;
  const charge = account.chargeOf(invoice.id);
  const seen = [];
  for (const amount of [400, 500, 1000]) {
    account.refund(charge, amount);
    await referrals.stripeEvent(event("charge.refunded", { ...charge }), account.client());
    seen.push([sent(one, "/refunds").at(-1).amount, state.payments.get(invoice.id).refunded]);
  }
  assert.deepEqual(seen, [
    [400, 400],
    [900, 900],
    [null, 1900],
  ]);
  // An event can come late, or again. What Stripe says now counts, whether more or less.
  const two = await earned(t, reward("credits", 10));
  const now = two.account.chargeOf(two.invoice.id);
  const old = event("charge.refunded", { ...now, amount_refunded: 700 });
  await two.referrals.stripeEvent(old, two.account.client());
  assert.deepEqual(sent(two, "/refunds"), []);
  for (const amount of [300, 1200]) {
    now.amount_refunded = amount;
    await two.referrals.stripeEvent(old, two.account.client());
    assert.equal(sent(two, "/refunds").at(-1).amount, amount);
  }
});

test("a part of an invoice is no payment until all of it is paid", async (t) => {
  const one = await earned(t, reward("credits", 10));
  const { account, state, referrals } = one;
  await referrals.joined({ code: one.code, friendId: "lena" });
  const lena = account.subscribe(account.addCustomer(), { metadata: { commish_friend: "lena" } });
  const invoice = account.pay(lena);
  const first = account.chargeOf(invoice.id);
  Object.assign(first, { amount: 900 });
  Object.assign(invoice, { status: "open", amount_paid: 900 });
  one.state.requests.length = 0;
  const say = (type, object) => referrals.stripeEvent(event(type, object), account.client());
  await say("invoice.payment_succeeded", invoice);
  account.refund(first);
  // Said as all of it, it would end a reward that isn’t open yet.
  await say("charge.refunded", first);
  assert.deepEqual(sent(one, "/payments"), []);
  assert.deepEqual(
    sent(one, "/refunds").map(({ amount }) => amount),
    [900],
  );
  assert.equal(state.friends.get("lena").status, "joined");
  account.charge(invoice, 1000);
  Object.assign(invoice, { status: "paid", amount_paid: 1900 });
  // Stripe doesn’t send the refund again.
  await say("invoice.payment_succeeded", invoice);
  const { amount, refunded } = state.payments.get(invoice.id);
  assert.deepEqual([amount, refunded, state.friends.get("lena").status], [1900, 900, "waiting"]);
  assert.deepEqual(one.logs, []);
});

test("a reward waits while its invoice isn’t paid any more", async (t) => {
  const one = await after(t, ["", () => {}]);
  const { account, invoice } = one;
  // The business took the payment off the invoice, and gave it back.
  account.refund(one.all[0]);
  account.state.charges.delete(one.all[0].id);
  Object.assign(invoice, { status: "open", amount_paid: 0 });
  assert.notEqual(await one.ask(), "given");
  assert.equal(one.mine.status !== "given", true);
  assert(one.logs.some((line) => line.includes("invoice_not_paid")));
});

test("a dispute that is lost from the start is reported when it is created", async (t) => {
  const one = await after(t, ["", (a, charge) => a.dispute(charge, "lost")]);
  const [dispute] = one.account.state.disputes;
  await one.referrals.stripeEvent(event("charge.dispute.created", dispute), one.account.client());
  assert.deepEqual(
    sent(one, "/refunds").map(({ amount }) => amount),
    [null],
  );
  assert.equal(one.state.friends.get("omar").status, "refunded");
});

test("a dispute lost after the reward was given lowers what the friend paid, no more", async (t) => {
  const one = await earned(t, reward("credits", 10));
  const { account, invoice, referrals, state } = one;
  assert.equal(await one.ask(), "given");
  const renewal = account.pay(one.friend);
  await referrals.stripeEvent(event("invoice.paid", renewal), account.client());
  const dispute = account.dispute(account.chargeOf(invoice.id), "needs_response");
  account.state.asked.length = 0;
  for (const type of ["charge.dispute.created", "charge.dispute.closed"])
    await referrals.stripeEvent(event(type, dispute), account.client());
  assert.deepEqual(sent(one, "/refunds"), []);
  // One that wasn’t lost isn’t looked into.
  assert.deepEqual(account.state.asked, []);
  dispute.status = "lost";
  await referrals.stripeEvent(event("charge.dispute.closed", dispute), account.client());
  assert.equal(state.payments.get(invoice.id).refunded, 1900);
  assert.equal(state.payments.get(renewal.id).refunded, 0);
  assert.equal(one.mine.status, "given");
  assert.equal(state.friends.get("omar").status, "earned");
  // Of someone nobody sent, or without an invoice, there’s nothing to say.
  const own = account.pay(account.subscribe(account.addCustomer()));
  const other = account.dispute(account.chargeOf(own.id), "lost");
  const single = account.charge({ id: undefined, status_transitions: {} }, 500);
  account.refund(single);
  await referrals.stripeEvent(event("charge.dispute.closed", other), account.client());
  await referrals.stripeEvent(event("charge.refunded", single), account.client());
  assert.equal(sent(one, "/refunds").length, 1);
  assert.deepEqual(one.logs, []);
});

test("when Stripe can’t say how much went back, the log asks for the event again", async (t) => {
  const refused = Object.assign(new Error("sk_test_secret"), { type: "StripePermissionError" });
  for (const [call, how, code] of [
    ["charges.retrieve", undefined, "stripe_unavailable"],
    ["invoicePayments.list", undefined, "stripe_unavailable"],
    ["invoices.retrieve", undefined, "stripe_unavailable"],
    ["paymentIntents.retrieve", undefined, "stripe_unavailable"],
    ["disputes.list", refused, "stripe_permission_missing: Disputes"],
  ]) {
    const one = await after(t, ["", (a, charge) => a.dispute(charge, "lost")]);
    const [said] = eventsOf(one, one.all[0]);
    one.account.fail(call, how);
    await one.referrals.stripeEvent(said, one.account.client());
    assert.deepEqual(sent(one, "/refunds"), [], call);
    assert(one.logs[0].includes(`Resend it in Stripe (${code}, evt_1)`), one.logs[0]);
    await one.referrals.stripeEvent(said, one.account.client());
    assert.equal(sent(one, "/refunds")[0].amount, null);
  }
  const bare = await after(t, ["", (a, charge) => a.dispute(charge, "lost")]);
  await bare.referrals.stripeEvent(eventsOf(bare, bare.all[0])[0]);
  assert.match(bare.logs[0], /Resend it in Stripe \(stripe_client_required, evt_1\)/);
});

test("payments found later come with their amounts, and what went back by then", async (t) => {
  for (const [what, change, back, status] of [
    ["nothing went back", () => {}, [0, 0], "waiting"],
    ["a part of the first", (a, [first]) => a.refund(first, 600), [600, 0], "waiting"],
    ["all of the first", (a, [first]) => a.refund(first), [1900, 0], "refunded"],
    ["the first was lost", (a, [first]) => a.dispute(first, "lost"), [1900, 0], "refunded"],
    ["all of the second", (a, [, second]) => a.refund(second), [0, 2900], "waiting"],
  ]) {
    const one = await earned(t, reward("credits", 10));
    const { account, state } = one;
    await one.referrals.joined({ code: one.code, friendId: "lena" });
    state.unpaid.add("lena");
    const lena = account.subscribe(account.addCustomer(), { metadata: { commish_friend: "lena" } });
    const first = account.pay(lena);
    lena.items.data[0].amount = 2900;
    const invoices = [first, account.pay(lena)];
    change(
      account,
      invoices.map(({ id }) => account.chargeOf(id)),
    );
    const of = () => invoices.map(({ id }) => state.payments.get(id));
    // Stopped before any payment is known, they’re looked for again. What went back stays known.
    one.fail(/payments/, 503, 6);
    await one.ask();
    assert.deepEqual(of(), [undefined, undefined], what);
    await one.ask();
    assert.deepEqual(
      of().map(({ amount, currency }) => [amount, currency]),
      [
        [1900, "usd"],
        [2900, "usd"],
      ],
    );
    assert.deepEqual(
      of().map(({ refunded }) => refunded),
      back,
      what,
    );
    const { status: is, paymentId } = state.friends.get("lena");
    assert.deepEqual([is, paymentId], [status, first.id], what);
  }
});

test("one payment that can’t be reported doesn’t stop the friend’s others", async (t) => {
  for (const wrong of [0, 1, 2]) {
    const one = await earned(t, reward("credits", 10));
    const { account, state, logs } = one;
    await one.referrals.joined({ code: one.code, friendId: "lena" });
    state.unpaid.add("lena");
    const lena = account.subscribe(account.addCustomer(), { metadata: { commish_friend: "lena" } });
    const invoices = [0, 1, 2].map(() => account.pay(lena));
    invoices[wrong].currency = "USD";
    await one.ask();
    const known = invoices.map(({ id }) => state.payments.has(id));
    assert.deepEqual(
      known,
      [0, 1, 2].map((each) => each !== wrong),
    );
    const said = logs.filter((line) => /payment wasn’t reported/.test(line));
    assert.equal(said.length, 1);
    assert(said[0].includes(`then invoice.paid (invalid_currency, ${invoices[wrong].id})`));
    assert(!/lena/i.test(logs.join()));
  }
});

test("the command and the file it writes say all that is sent about a payment", () => {
  const file = new URL("../packages/sdk/templates/referrals.ts", import.meta.url);
  const comment = readFileSync(file, "utf8").replace(/\n \* /g, " ");
  for (const text of [addHelp().interpretation, comment])
    for (const part of [
      "friend’s ID in your app, the payment’s ID, the time, the amount, the currency",
      "how much went back later",
      "whether the card was one of the customer who shared",
      "a name, an email address, a card or a Stripe key",
    ])
      assert(text.includes(part), part);
});
