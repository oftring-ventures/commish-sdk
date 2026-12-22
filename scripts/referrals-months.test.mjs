import assert from "node:assert/strict";
import test from "node:test";
import { createReferrals } from "../packages/sdk/dist/referrals.js";
import { earned, email, reward } from "./fixtures/referral-earned.mjs";

test("a month is worth what a month of their subscription costs, tax included", async (t) => {
  for (const older of [false, true])
    for (const [what, months, currency, more, credit] of [
      ["monthly", 1, "usd", (a) => ({ items: [a.item(1900)] }), 1900],
      ["three months", 3, "eur", (a) => ({ items: [a.item(1900)], taxed: 20 }), 6840],
      ["a lasting discount", 1, "usd", (a) => ({ items: [a.item(2000)], off: 50 }), 1000],
      ["yearly", 1, "usd", (a) => ({ items: [a.item(10_000, "year")] }), 833],
      ["every three months", 2, "jpy", (a) => ({ items: [quarterly(a)] }), 2000],
      ["weekly", 1, "gbp", (a) => ({ items: [a.item(700, "week")] }), 3042],
      ["a base and seats", 1, "usd", (a) => ({ items: [a.item(1900), a.item(800)] }), 2700],
      [
        "a fixed price and use on top",
        1,
        "usd",
        (a) => ({ items: [a.item(1900), a.item(5000, "month", { usage_type: "metered" })] }),
        1900,
      ],
      [
        "more fixed prices than a bill shows, and use on top",
        1,
        "usd",
        (a) => ({
          items: [
            a.item(5000, "month", { usage_type: "metered" }),
            ...Array.from({ length: 11 }, () => a.item(100)),
          ],
          taxed: 10,
        }),
        1210,
      ],
      ["whole units only", 1, "isk", (a) => ({ items: [a.item(100_000, "year")] }), 8300],
      ["three decimals", 1, "kwd", (a) => ({ items: [a.item(59_990, "year")] }), 4990],
    ]) {
      const one = await earned(t, reward("months", months), { older });
      const { customer: mina } = one.subscribes({ currency, ...more(one.account) });
      assert.equal(await one.ask(), "given", what);
      const [entry] = one.account.state.balance;
      assert.deepEqual([entry.amount, entry.currency, entry.customer], [-credit, currency, mina]);
      assert.equal(entry.metadata.commish_gift, one.mine.gift.giftId);
      assert.match(entry.metadata.commish_reward, /^\d months? for bringing a friend$/);
      assert.deepEqual(one.logs, [], what);
    }
  function quarterly(account) {
    return account.item(3000, "month", { interval_count: 3 });
  }
});

const trial = { status: "trialing" };
test("a reward waits while there is no month to give, and arrives once there is", async (t) => {
  for (const [what, set, reason] of [
    ["no customer in Stripe", () => {}, "customer_not_found"],
    ["no subscription", ({ account }) => account.addCustomer({ email }), "no_subscription"],
    ["a trial, with nothing paid", (o) => o.subscribes(trial, { amount: 0 }), "no_subscription"],
    ["a trial without an invoice", (o) => o.subscribes(trial, null), "no_subscription"],
    ["a free plan", (o) => o.subscribes({ items: [o.account.item(0)] }), "no_subscription"],
    ...[
      { cancel_at_period_end: true },
      { cancel_at: 1_900_000_000 },
      { status: "canceled" },
      { status: "past_due" },
      { pause_collection: { behavior: "void" } },
    ].map((more) => [JSON.stringify(more), (o) => o.subscribes(more), "no_subscription"]),
    [
      "billed by use only",
      (o) => o.subscribes({ items: [o.account.item(500, "month", { usage_type: "metered" })] }),
      "failed",
    ],
    [
      // Stripe's estimate only holds the monthly part.
      "monthly and yearly together",
      (o) => o.subscribes({ items: [o.account.item(1000), o.account.item(12_000, "year")] }),
      "failed",
    ],
  ]) {
    const one = await earned(t, reward("months"));
    set(one);
    assert.equal(await one.ask(), reason, what);
    assert.equal(one.credit(), 0);
    if (reason === "failed")
      assert.match(one.logs[0], /no single fixed price to take a month of \(price_unknown, rfg_/);
    else if (reason === "customer_not_found")
      assert.match(one.logs[0], /no customer for that person.*\(customer_not_found, rfg_/);
    else assert.deepEqual(one.logs, [], what);
    assert(!one.account.state.asked.some(([call]) => call === "invoices.createPreview"));
    one.people.mina = { customerId: one.subscribes().customer };
    assert.equal(await one.ask(), "given");
    assert.equal(one.credit(), 1900);
  }
});

test("a month is never worth more than was paid for one, or than one costs today", async (t) => {
  const seats = (plan, amount) => {
    plan.items.data[0].amount = amount;
  };
  /** A bigger second invoice, with the bigger plan still there. */
  const bigger = ({ account }, plan, more) => {
    seats(plan, 9900);
    return account.pay(plan, more);
  };
  for (const [what, change, credit] of [
    ["500 seats for a minute", (_, plan) => seats(plan, 950_000), 1900],
    [
      "and their part of the month paid",
      ({ account }, plan) => {
        seats(plan, 950_000);
        account.pay(plan, { lines: [account.prorated(948_100)] });
      },
      1900,
    ],
    [
      "parts of a month beside the regular line",
      ({ account }, plan) => {
        const parts = [account.prorated(70_000), account.prorated(-500)];
        account.pay(plan, { lines: [...parts, ...account.linesOf(plan)] });
        seats(plan, 950_000);
      },
      1900,
    ],
    ["fewer seats today", (_, plan) => seats(plan, 700), 700],
    [
      "a year paid, then a big monthly price on the same item",
      ({ account }, plan) => {
        const [item] = plan.items.data;
        Object.assign(item, account.item(12_000, "year"), { id: item.id });
        account.pay(plan);
        Object.assign(item, account.item(950_000), { id: item.id });
      },
      1000,
    ],
    ["a bigger plan that is paid", (o, plan) => bigger(o, plan), 1900],
    ["a bigger plan that credit paid", (o, plan) => bigger(o, plan, { credit: 9900 }), 1900],
    [
      "a bigger plan, once the first invoice went back",
      (o, plan) => {
        o.account.refund([...o.account.state.charges.values()].at(-1));
        bigger(o, plan);
      },
      9900,
    ],
    [
      "more lines than an invoice shows",
      ({ account }, plan) => {
        plan.items.data = Array.from({ length: 12 }, () => account.item(100));
        account.pay(plan);
      },
      1200,
    ],
    [
      "a trial on a plan that was paid before",
      (_, plan) => {
        plan.status = "trialing";
      },
      1900,
    ],
  ])
    for (const older of [false, true]) {
      // An older Stripe has one charge for an invoice.
      if (older && what.startsWith("paid in two parts")) continue;
      const one = await earned(t, reward("months"), { older });
      await change(one, one.subscribes());
      assert.equal(await one.ask(), "given", `${what} ${one.logs}`);
      assert.equal(one.credit(), credit, what);
    }
});

test("what went back of an invoice was never paid", async (t) => {
  for (const [what, change, credit] of [
    ["paid from credit", (o, plan) => o.account.pay(plan, { credit: 9900 }), 9900],
    ["all refunded", (o, plan) => o.account.refund(charged(o, plan)), null],
    ["disputed", (o, plan) => o.account.dispute(charged(o, plan), "needs_response"), null],
    ["a dispute lost", (o, plan) => o.account.dispute(charged(o, plan), "lost"), null],
    ["a dispute won", (o, plan) => o.account.dispute(charged(o, plan), "won"), 9900],
    ["a third refunded", (o, plan) => o.account.refund(charged(o, plan), 3300), 6600],
    ["a third back as credit", notes({ post_payment_credit_notes_amount: 3300 }), 6600],
    ["a third off before they paid", notes({ pre_payment_credit_notes_amount: 3300 }), 6600],
    [
      "both",
      notes({ pre_payment_credit_notes_amount: 3300, post_payment_credit_notes_amount: 1100 }),
      5500,
    ],
    ["a third back by a note, to the card", back({ card: 3300 }), 6600],
    ["a third to the card and a third as credit", back({ card: 3300, credit: 3300 }), 3300],
    [
      "a third refunded and a third as credit",
      (o, plan) => {
        const invoice = o.account.pay(plan);
        o.account.refund(o.account.chargeOf(invoice.id), 3300);
        o.account.creditNote(invoice, { credit: 3300 });
      },
      3300,
    ],
    ["to the card, as credit and in cash", back({ card: 3300, credit: 1100, outside: 2200 }), 3300],
    ["all of it, in two ways", back({ card: 3300, credit: 6600 }), null],
    ["everything off before", notes({ pre_payment_credit_notes_amount: 9900 }), null],
    [
      "paid in two parts, one refunded",
      (o, plan) => {
        const invoice = o.account.pay(plan);
        o.account.chargeOf(invoice.id).amount = 6600;
        o.account.refund(o.account.charge(invoice, 3300));
      },
      6600,
    ],
  ])
    for (const older of [false, true]) {
      // An older Stripe has one charge for an invoice.
      if (older && what.startsWith("paid in two parts")) continue;
      const one = await earned(t, reward("months"), { older });
      const plan = one.subscribes({ items: [one.account.item(9900)] }, null);
      change(one, plan);
      assert.equal(await one.ask(), credit ? "given" : "no_subscription", what);
      assert.equal(one.credit(), credit ?? 0, what);
      if (credit) continue;
      one.account.pay(plan);
      assert.equal(await one.ask(), "given", what);
    }
  function charged({ account }, plan) {
    return account.chargeOf(account.pay(plan).id);
  }
  function back(parts) {
    return ({ account }, plan) => account.creditNote(account.pay(plan), parts);
  }
  function notes(more) {
    return ({ account }, plan) => account.pay(plan, more);
  }
});

test("a key that may not read credit notes is told so, once it matters", async (t) => {
  const refused = Object.assign(new Error("sk_test_secret"), { type: "StripePermissionError" });
  for (const [parts, refund, answer] of [
    [{ credit: 3300 }, 3300, "failed"],
    // Stripe says enough about these without the notes.
    [{ credit: 3300 }, 0, "given"],
    [null, 3300, "given"],
  ]) {
    const one = await earned(t, reward("months"));
    const invoice = one.account.pay(one.subscribes({ items: [one.account.item(9900)] }, null));
    if (refund) one.account.refund(one.account.chargeOf(invoice.id), refund);
    if (parts) one.account.creditNote(invoice, parts);
    one.account.fail("creditNotes.list", refused);
    assert.equal(await one.ask(), answer);
    assert.equal(one.credit(), answer === "given" ? 6600 : 0);
    if (answer === "failed")
      assert.match(one.logs[0], /\(stripe_permission_missing: Credit Notes, rfg_/);
  }
});

const now = () => Math.floor(Date.now() / 1000);
/**
 * Mina paid these invoices, each so many days ago, and Omar paid 40 days ago. Asks for
 * her month with a live key unless `test`, and returns what was answered and credited.
 */
async function after(
  t,
  invoices,
  { test = false, today, taxed = 0, older, change = () => {} } = {},
) {
  const one = await earned(t, reward("months"), { older });
  const { account, mine } = one;
  const friend = now() - 40 * 86_400;
  one.invoice.status_transitions.paid_at = friend;
  account.chargeOf(one.invoice.id).created = friend;
  const plan = one.subscribes({ items: [account.item(0)], taxed }, null);
  const [item] = plan.items.data;
  for (const [days, amount, then, more] of invoices) {
    item.amount = amount;
    const other = typeof more === "function" ? more(account) : more;
    const invoice = account.pay(plan, { at: now() - days * 86_400, ...other });
    then?.(account, account.chargeOf(invoice.id));
  }
  if (today) item.amount = today;
  change(one);
  const said = [];
  const app = createReferrals({
    ...one.options,
    ...(test ? {} : { key: `cm_live_rk_${"k".repeat(43)}` }),
    fetch: async (_, { body }) => {
      said.push(JSON.parse(body));
      return Response.json({ data: { status: "recorded" } });
    },
  });
  await app.give(mine.gift, account.client({ older }));
  assert.equal(said.length, 1);
  return { ...one, answer: said[0], given: one.credit() };
}
const back = (account, charge) => account.refund(charge);

test("a month is the cheapest one since the friend paid", async (t) => {
  for (const [what, invoices, credit, more] of [
    [
      "500 seats paid now, to be refunded later",
      [
        [45, 1900],
        [0, 950_000],
      ],
      1900,
    ],
    [
      "500 seats refunded already",
      [
        [45, 1900],
        [1, 950_000, back],
      ],
      1900,
    ],
    [
      "500 seats paid now, fewer today",
      [
        [45, 1900],
        [0, 950_000],
      ],
      700,
      { today: 700 },
    ],
    [
      "500 seats paid from credit",
      [
        [45, 1900],
        [0, 950_000, null, { credit: 950_000 }],
      ],
      1900,
    ],
    [
      "500 seats, twice",
      [
        [45, 1900],
        [30, 950_000],
        [0, 950_000],
      ],
      1900,
    ],
    [
      "fewer seats in between",
      [
        [45, 9900],
        [20, 1900],
        [1, 9900],
      ],
      1900,
    ],
    [
      "cheaper long before",
      [
        [100, 500],
        [70, 700],
        [45, 1900],
        [15, 2500],
      ],
      1900,
    ],
    [
      "paid at the same moment",
      [
        [60, 500],
        [40, 1900],
        [10, 2500],
      ],
      1900,
    ],
    [
      "the one in force went back",
      [
        [70, 1900],
        [45, 9900, back],
        [10, 9900],
      ],
      1900,
    ],
    [
      "none that old, but for 30 days",
      [
        [30, 2500],
        [1, 9900],
      ],
      2500,
    ],
    [
      "a friend who was erased, so 30 days",
      [
        [50, 500],
        [31, 1900],
        [29, 2500],
      ],
      1900,
      { change: ({ mine }) => Object.assign(mine.gift, { paymentId: null }) },
    ],
    ...["id", "payment_intent"].map((name) => [
      `a payment reported by its ${name}`,
      [
        [50, 500],
        [41, 1900],
        [39, 2500],
      ],
      1900,
      {
        change: ({ account, mine, invoice }) =>
          Object.assign(mine.gift, { paymentId: account.chargeOf(invoice.id)[name] }),
      },
    ]),
  ])
    for (const older of [false, true])
      for (const test of [false, true]) {
        if (older && what.endsWith("payment_intent")) continue;
        const { answer, given, logs } = await after(t, invoices, { ...more, older, test });
        assert.deepEqual([answer, given], [{ status: "given" }, credit], `${what} ${logs}`);
      }
});

test("a customer who was a friend first gets a whole month, coupon or not", async (t) => {
  const friend = ["commish_friend_10_usd", 1000];
  for (const [coupons, amount, credit, more] of [
    [[friend], 1900, 1900],
    [[friend], 2000, 2400, { taxed: 20 }],
    // Any other coupon made that month cheaper for them, one with a like name too.
    [[["SPRING", 1000]], 1900, 900],
    [[["commish_friend_10_usd_2", 1000]], 1900, 900],
    [[["my_commish_friend_10_usd", 1000]], 1900, 900],
    [[["SPRING", 300], friend], 1900, 1600],
    // It took all of it off, so that wasn’t a payment.
    [[["commish_friend_19_usd", 1900]], 1900, 1900, { before: [[70, 1900]] }],
  ])
    for (const older of [false, true]) {
      const { before = [], ...rest } = more ?? {};
      const invoices = [...before, [45, amount, null, { coupons }], [15, amount]];
      const { answer, given, logs } = await after(t, invoices, { ...rest, older });
      assert.deepEqual([answer, given], [{ status: "given" }, credit], `${coupons} ${logs}`);
    }
});

test("someone new waits until their first paid invoice is 30 days old, except in Test", async (t) => {
  for (const invoices of [
    [[29.9, 9900]],
    [
      [60, 1900, back],
      [29.9, 9900],
      [1, 9900],
    ],
  ]) {
    const live = await after(t, invoices);
    // Commish takes these two fields and no others.
    assert.deepEqual(live.answer, { status: "later", reason: "no_subscription" });
    assert.equal(live.given, 0);
    assert.match(
      live.logs[0],
      /first invoice the customer paid is 30 days old \(no_subscription, rfg_/,
    );
    const test = await after(t, invoices, { test: true });
    assert.deepEqual([test.answer, test.given], [{ status: "given" }, 9900]);
  }
});

test("each price is looked up once, a few at a time, whatever the invoice’s length", async (t) => {
  for (const older of [false, true]) {
    const one = await earned(t, reward("months"), { older });
    const { account } = one;
    const plan = one.subscribes({ items: [account.item(24_000)] }, null);
    const old = Array.from({ length: 12 }, () => account.item(100));
    const lines = Array.from({ length: 20 }, () =>
      account.linesOf({ items: { data: old } }),
    ).flat();
    for (let i = 0; i < 2; i += 1) account.pay(plan, { lines });
    const client = account.client({ older });
    const { retrieve } = client.prices;
    let [open, most] = [0, 0];
    client.prices.retrieve = async (id) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setImmediate(resolve));
      open -= 1;
      return retrieve(id);
    };
    assert.equal(await one.ask(client), "given", one.logs.join());
    assert.equal(one.credit(), 24_000);
    const asked = (call) => account.state.asked.filter(([name]) => name === call);
    assert.equal(asked("invoices.listLineItems").length, 6);
    // An older Stripe shows the whole price on each line.
    assert.deepEqual([asked("prices.retrieve").length, most], older ? [0, 0] : [12, 5]);
  }
  // Lines without end are never taken for the whole invoice.
  const one = await earned(t, reward("months"));
  one.subscribes({ items: Array.from({ length: 12 }, () => one.account.item(100)) });
  const client = one.account.client();
  client.invoices.listLineItems = async () => ({ data: [{ id: "il_x" }], has_more: true });
  assert.equal(await one.ask(client), "failed");
  assert.match(one.logs[0], /\(too_many_lines, rfg_/);
});

test("an old invoice that was paid late counts from when it was paid", async (t) => {
  for (const older of [false, true]) {
    // The first of these is the oldest one, and was paid last.
    const { answer, given } = await after(
      t,
      [
        [10, 900],
        [45, 1900],
      ],
      { older },
    );
    assert.deepEqual([answer, given], [{ status: "given" }, 900]);
  }
});

test("invoices are read as far back as the friend’s payment, and no further", async (t) => {
  const changes = Array.from({ length: 120 }, () => [
    5,
    9900,
    null,
    (account) => ({ lines: [account.prorated(10)] }),
  ]);
  const one = await after(t, [[90, 500], [45, 1900], ...changes, [1, 9900]]);
  assert.deepEqual([one.answer, one.given], [{ status: "given" }, 1900]);
  const lists = one.account.state.asked.filter(([call]) => call === "invoices.list");
  assert.equal(lists.length, 2);
  const paid = one.account.state.asked.filter(([call]) => call === "invoicePayments.list");
  // The friend's own, the one of yesterday, and the one that was in force.
  assert.equal(paid.length, 3);
});

test("of several subscriptions, the oldest one that is paid sets the worth", async (t) => {
  const one = await earned(t, reward("months"));
  const { customer } = one.subscribes({ items: [one.account.item(0)] });
  one.subscribes({ customer, items: [one.account.item(1000)] });
  one.subscribes({ customer, items: [one.account.item(5000)] });
  assert.equal(await one.ask(), "given");
  assert.equal(one.credit(), 1000);
});

test("a price that changed between two tries can’t make a second credit", async (t) => {
  const one = await earned(t, reward("months"));
  const plan = one.subscribes();
  one.account.lose("customers.createBalanceTransaction");
  assert.equal(await one.ask(), "failed");
  plan.items.data[0].amount = 900;
  assert.equal(await one.ask(), "given");
  assert.equal(one.credit(), 1900);

  // Even if the credit couldn't be seen, Stripe refuses the same key with another amount.
  const two = await earned(t, reward("months"));
  const other = two.subscribes();
  two.account.lose("customers.createBalanceTransaction");
  await two.ask();
  other.items.data[0].amount = 900;
  const [hidden] = two.account.state.balance.splice(0);
  assert.equal(await two.ask(), "failed");
  assert.deepEqual([hidden.amount, two.account.state.balance.length], [-1900, 0]);
});
