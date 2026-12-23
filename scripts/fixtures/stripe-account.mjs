// An in-memory stand-in for one Stripe account and the client an app has for it. It
// answers as Stripe's documentation says, and refuses what Stripe refuses.
const refused = (code, message, statusCode = 400) =>
  Object.assign(new Error(message), { type: "StripeInvalidRequestError", code, statusCode });
const missing = (what) => refused("resource_missing", `No such ${what}`, 404);

export function stripeAccount() {
  let count = 0;
  const id = (prefix) => {
    count += 1;
    return `${prefix}_${String(count).padStart(4, "0")}`;
  };
  const state = {
    customers: new Map(),
    subscriptions: new Map(),
    invoices: new Map(),
    charges: new Map(),
    methods: [],
    asked: [],
    failures: [],
  };
  /** Makes a later call fail: with an error, or "hang" for an answer that never comes. */
  const fail = (call, how = new Error("sk_test_secret"), times = 1) =>
    state.failures.push({ call, how, times });
  /** One method of the client, which records what it was asked. */
  const method =
    (call, answer) =>
    async (...given) => {
      state.asked.push([call, ...given]);
      const failure = state.failures.find((item) => item.times > 0 && item.call === call);
      if (failure) {
        failure.times -= 1;
        if (failure.how === "hang") return new Promise(() => {});
        throw failure.how;
      }
      return structuredClone(await answer(...given));
    };
  const known = (map, key, what) => {
    if (!map.has(key)) throw missing(what);
    return map.get(key);
  };
  const page = (items, { limit = 10, starting_after } = {}) => {
    const rest = starting_after
      ? items.slice(1 + items.findIndex((item) => item.id === starting_after))
      : items;
    return { object: "list", data: rest.slice(0, limit), has_more: rest.length > limit };
  };
  const newest = (map) => [...map.values()].reverse();

  function addCustomer({ email = null, card, ...more } = {}) {
    const customer = { id: id("cus"), object: "customer", email, currency: null, ...more };
    state.customers.set(customer.id, customer);
    if (card) addCard(customer.id, card);
    return customer.id;
  }
  const addCard = (customer, fingerprint) =>
    state.methods.push({ id: id("pm"), type: "card", customer, card: { fingerprint } });
  function subscribe(customer, more = {}) {
    const subscription = {
      id: id("sub"),
      object: "subscription",
      customer,
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      pause_collection: null,
      metadata: {},
      ...more,
    };
    state.subscriptions.set(subscription.id, subscription);
    return subscription;
  }
  /** A paid invoice, with the charge that paid it. A card of null was no card at all. */
  function pay(subscription, { amount = 1900, card = "card_a", ...more } = {}) {
    const charge = {
      id: id("ch"),
      object: "charge",
      amount,
      refunded: false,
      payment_intent: id("pi"),
      payment_method_details: card
        ? { type: "card", card: { fingerprint: card } }
        : { type: "link", link: {} },
    };
    const invoice = {
      id: id("in"),
      object: "invoice",
      status: "paid",
      amount_paid: amount,
      customer: subscription.customer,
      status_transitions: { paid_at: 1_800_000_000 + count },
      parent: {
        subscription_details: { subscription: subscription.id, metadata: subscription.metadata },
      },
      ...more,
    };
    if (amount > 0) state.charges.set(charge.id, { ...charge, invoice: invoice.id });
    state.invoices.set(invoice.id, invoice);
    return invoice;
  }
  const chargeOf = (invoice) =>
    [...state.charges.values()].find((charge) => charge.invoice === invoice) ?? null;

  /** The client of an app. An older one has no list of what paid an invoice. */
  function client({ older = false } = {}) {
    const shown = (charge) => {
      const { invoice, ...rest } = charge;
      return older ? charge : rest;
    };
    return {
      customers: {
        retrieve: method("customers.retrieve", (key) => known(state.customers, key, "customer")),
        list: method("customers.list", (query) =>
          page(
            newest(state.customers).filter(
              ({ email, deleted }) => !deleted && email === query.email,
            ),
            query,
          ),
        ),
        listPaymentMethods: method("customers.listPaymentMethods", (key, query) => {
          known(state.customers, key, "customer");
          return page(
            state.methods.filter(({ customer, type }) => customer === key && type === query.type),
            query,
          );
        }),
      },
      subscriptions: {
        list: method("subscriptions.list", (query) =>
          page(
            newest(state.subscriptions).filter(
              ({ customer, status }) =>
                customer === query.customer && (query.status === "all" || status !== "canceled"),
            ),
            query,
          ),
        ),
      },
      invoices: {
        retrieve: method("invoices.retrieve", (key) => {
          const invoice = known(state.invoices, key, "invoice");
          return older ? { ...invoice, charge: chargeOf(key)?.id ?? null } : invoice;
        }),
      },
      charges: {
        retrieve: method("charges.retrieve", (key) => shown(known(state.charges, key, "charge"))),
      },
      ...(older
        ? {}
        : {
            invoicePayments: {
              list: method("invoicePayments.list", (query) => {
                const charge = chargeOf(query.invoice);
                return page(
                  charge
                    ? [
                        {
                          invoice: query.invoice,
                          status: "paid",
                          payment: {
                            type: "payment_intent",
                            payment_intent: charge.payment_intent,
                          },
                        },
                      ]
                    : [],
                  query,
                );
              }),
            },
            paymentIntents: {
              retrieve: method("paymentIntents.retrieve", (key, { expand }) => {
                const charge = [...state.charges.values()].find(
                  (item) => item.payment_intent === key,
                );
                if (!charge) throw missing("payment_intent");
                return {
                  id: key,
                  latest_charge: expand?.includes("latest_charge") ? shown(charge) : charge.id,
                };
              }),
            },
          }),
    };
  }
  return { state, client, fail, addCustomer, addCard, subscribe, pay, chargeOf };
}
