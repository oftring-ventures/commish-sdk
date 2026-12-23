import assert from "node:assert/strict";
import test from "node:test";
import { createReferrals, FRIEND_METADATA } from "../packages/sdk/dist/referrals.js";
import { startReferralsServer } from "./fixtures/referrals-server.mjs";
import { stripeAccount } from "./fixtures/stripe-account.mjs";

const key = `cm_test_rk_${"k".repeat(43)}`;
const event = (object) => ({
  id: "evt_1",
  type: "invoice.paid",
  livemode: false,
  data: { object },
});

/** Mina shared her link and has a card. Omar joined with it, and pays next. */
async function pair(t, { people = { mina: { email: "mina@example.com" } }, findPerson } = {}) {
  const server = await startReferralsServer({ keys: [key] });
  t.after(server.close);
  const account = stripeAccount();
  const logs = [];
  const referrals = createReferrals({
    key,
    apiUrl: server.apiUrl,
    log: (line) => logs.push(line),
    findPerson: findPerson ?? (async (id) => people[id] ?? null),
  });
  const { code } = await referrals.link({ customerId: "mina", name: "Mina" });
  await referrals.joined({ code, friendId: "omar" });
  const friend = account.subscribe(account.addCustomer({ email: "omar@example.com" }), {
    metadata: { [FRIEND_METADATA]: "omar" },
  });
  server.state.requests.length = 0;
  return {
    ...server,
    account,
    logs,
    referrals,
    friend,
    /** Omar pays with this card. Answers what was reported about it. */
    async pays(card, { client = account.client(), ...more } = {}) {
      const invoice = account.pay(friend, { card, ...more });
      await referrals.stripeEvent(event(invoice), client);
      const sent = server.state.requests.filter(({ path }) => path.endsWith("/payments"));
      assert.equal(sent.length, 1, "the payment is reported once");
      return JSON.parse(sent[0].text).sameCard;
    },
  };
}

test("a friend who pays with a card of the customer who shared is noticed", async (t) => {
  for (const older of [false, true])
    for (const [card, same] of [
      ["card_mina", true],
      ["card_second", true],
      ["card_omar", false],
      [null, null],
    ]) {
      const { account, pays, state, logs } = await pair(t);
      const mina = account.addCustomer({ email: "mina@example.com", card: "card_mina" });
      account.addCard(mina, "card_second");
      assert.equal(await pays(card, { client: account.client({ older }) }), same);
      assert.equal(state.friends.get("omar").status, same ? "review" : "waiting");
      assert.deepEqual(logs, []);
    }
});

test("more cards than Stripe shows at once are only compared when one matches", async (t) => {
  for (const [card, same] of [
    ["card_0", true],
    ["card_100", null],
    ["card_omar", null],
  ]) {
    const { account, pays } = await pair(t);
    const mina = account.addCustomer({ email: "mina@example.com" });
    for (let i = 0; i < 101; i += 1) account.addCard(mina, `card_${i}`);
    assert.equal(await pays(card), same);
  }
});

test("nobody’s address, card or name in Stripe is sent to Commish or logged", async (t) => {
  const { account, pays, state, logs } = await pair(t);
  account.addCustomer({ email: "mina@example.com", card: "card_mina" });
  await pays("card_mina");
  assert.doesNotMatch(JSON.stringify([state.requests, logs]), /example\.com|card_mina|cus_/);
});

test("a customer is one person in Stripe or nobody, never a guess", async (t) => {
  const email = "mina@example.com";
  for (const [what, set, same] of [
    ["no customer has the address", () => ({}), null],
    ["the only customer", (a) => a.addCustomer({ email, card: "card_x" }) && {}, true],
    [
      "two customers, and one has a subscription",
      (a) => {
        a.addCustomer({ email, card: "card_y" });
        a.subscribe(a.addCustomer({ email, card: "card_x" }));
        a.subscribe(a.addCustomer({ email, card: "card_y" }), { status: "canceled" });
        return {};
      },
      true,
    ],
    [
      "two customers, both without one",
      (a) => {
        a.addCustomer({ email, card: "card_x" });
        a.addCustomer({ email, card: "card_x" });
        return {};
      },
      null,
    ],
    [
      "two customers, both with one",
      (a) => {
        a.subscribe(a.addCustomer({ email, card: "card_x" }));
        a.subscribe(a.addCustomer({ email, card: "card_x" }));
        return {};
      },
      null,
    ],
    [
      "two customers with one, which is behind a hundred others that end",
      (a) => {
        a.subscribe(a.addCustomer({ email, card: "card_x" }));
        const second = a.addCustomer({ email, card: "card_x" });
        a.subscribe(second);
        for (let i = 0; i < 100; i += 1) a.subscribe(second, { cancel_at_period_end: true });
        return {};
      },
      null,
    ],
    [
      "too many customers to tell",
      (a) => {
        for (let i = 0; i < 21; i += 1) a.addCustomer({ email, card: "card_x" });
        // Among those Stripe shows, one has a subscription. So could one it doesn't show.
        a.subscribe([...a.state.customers.keys()].at(-1));
        return {};
      },
      null,
    ],
    [
      "an address the app keeps with capitals",
      (a) => {
        a.addCustomer({ email, card: "card_x" });
        return { email: "Mina@Example.com" };
      },
      true,
    ],
    [
      "the ID the app keeps, whatever the address says",
      (a) => {
        a.addCustomer({ email, card: "card_y" });
        return { customerId: a.addCustomer({ card: "card_x" }), email };
      },
      true,
    ],
    [
      "a deleted customer",
      (a) => ({ customerId: a.addCustomer({ deleted: true, card: "card_x" }), email }),
      null,
    ],
    ["an ID from another account", () => ({ customerId: "cus_elsewhere", email }), null],
  ]) {
    const people = {};
    const { account, pays, logs } = await pair(t, { people });
    people.mina = { email, ...set(account) };
    assert.equal(await pays("card_x"), same, what);
    assert.deepEqual(logs, [], what);
  }
});

test("nothing is compared for a stranger, a later payment or an erased customer", async (t) => {
  const stranger = await pair(t);
  stranger.state.friends.clear();
  const invoice = stranger.account.pay(stranger.friend);
  await stranger.referrals.stripeEvent(event(invoice), stranger.account.client());
  assert.deepEqual(
    stranger.state.requests.map(({ method, path }) => `${method} ${path.slice(17)}`).sort(),
    ["GET /friends/omar", "POST /checks", "POST /gifts/claim"],
  );
  assert.match(stranger.logs.join(), /\(not_referred, evt_1\)/);

  for (const change of [
    ({ state }) => {
      Object.assign(state.friends.get("omar"), { paymentId: "in_before", status: "waiting" });
    },
    ({ state }) => state.customers.clear(),
    // The made-up customer of the setup has no card.
    ({ state }) => {
      state.customers = new Map([["commish-test-theo", state.customers.get("mina")]]);
    },
  ]) {
    const one = await pair(t, { findPerson: () => assert.fail("nobody is looked up") });
    change(one);
    assert.equal(await one.pays("card_mina"), null);
    assert(!one.account.state.asked.some(([call]) => /Card|PaymentMethods/.test(call)));
    assert.deepEqual(one.logs, []);
  }
});

test("whatever goes wrong with the card, the payment is still reported", async (t) => {
  const older = { older: true };
  for (const [what, options, set, given = {}] of [
    ["Commish can’t say who this is", {}, ({ fail }) => fail(/friends\/omar/, 503, 3)],
    ["the app’s database is down", { findPerson: () => Promise.reject(new Error("db")) }],
    ["a client without what is needed", {}, undefined, { client: { invoices: {} } }],
    ["Stripe can’t look anyone up", {}, ({ account }) => account.fail("customers.list")],
    ["Stripe can’t list cards", {}, (o) => o.account.fail("customers.listPaymentMethods")],
    ["Stripe can’t list payments", {}, ({ account }) => account.fail("invoicePayments.list")],
    ["Stripe can’t show the payment", {}, (o) => o.account.fail("paymentIntents.retrieve")],
    ["an older Stripe can’t", {}, ({ account }) => account.fail("charges.retrieve"), older],
  ]) {
    const one = await pair(t, options);
    one.account.addCustomer({ email: "mina@example.com", card: "card_mina" });
    set?.(one);
    const client = "client" in given ? given.client : one.account.client(given);
    const invoice = one.account.pay(one.friend, { card: "card_mina" });
    await one.referrals.stripeEvent(event(invoice), client);
    const friend = one.state.friends.get("omar");
    assert.deepEqual([friend.status, friend.sameCard], ["waiting", null], what);
    assert.equal(one.logs.length, 1, what);
    assert.match(one.logs[0], /card wasn’t compared\. Their payment still counts \(\w+, evt_1\)/);
    assert(!one.logs[0].includes("sk_test_secret"));
  }
});

test("a webhook without the Stripe client says so once, and still reports", async (t) => {
  const one = await pair(t);
  assert.equal(await one.pays("card_mina", { client: null }), null);
  await one.referrals.stripeEvent(event({}), undefined);
  assert.equal(one.logs.length, 2);
  assert.match(one.logs[0], /card wasn’t compared.*\(stripe_client_required, evt_1\)/);
  assert.match(one.logs[1], /Customers who bring friends can’t get.*second argument/);
});

test("a restricted key without a permission is told apart from an outage", async (t) => {
  const { account, pays, logs } = await pair(t);
  account.fail("customers.list", Object.assign(new Error("no"), { type: "StripePermissionError" }));
  assert.equal(await pays("card_mina"), null);
  assert.match(logs[0], /\(stripe_permission_missing, evt_1\)/);
});

test("a Stripe that never answers holds up the payment for eight seconds, no longer", async (t) => {
  const one = await pair(t);
  one.account.addCustomer({ email: "mina@example.com", card: "card_mina" });
  one.account.fail("customers.listPaymentMethods", "hang");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const invoice = one.account.pay(one.friend, { card: "card_mina" });
  const working = one.referrals.stripeEvent(event(invoice), one.account.client());
  while (!one.account.state.asked.some(([call]) => call === "customers.listPaymentMethods"))
    await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(8_000);
  await working;
  assert.equal(one.state.friends.get("omar").status, "waiting");
  assert.match(one.logs[0], /\(timeout, evt_1\)/);
});
