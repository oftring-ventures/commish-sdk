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
    /** Every line of an invoice, which itself only shows the first ten. */
    lines: new Map(),
    charges: new Map(),
    methods: [],
    balance: [],
    prices: new Map(),
    disputes: [],
    notes: [],
    coupons: new Map(),
    discounts: new Map(),
    /** Answers kept by idempotency key, as Stripe does for a day. */
    answers: new Map(),
    asked: [],
    failures: [],
  };
  /** Makes a later call fail: with an error, or "hang" for an answer that never comes. */
  const fail = (call, how = new Error("sk_test_secret"), times = 1) =>
    state.failures.push({ call, how, times });
  /** As `fail`, but Stripe did the work and only its answer was lost. */
  const lose = (call, times = 1) => state.failures.push({ call, how: "lose", times });
  /** One method of the client, which records what it was asked. */
  const method =
    (call, answer) =>
    async (...given) => {
      state.asked.push([call, ...given]);
      const failure = state.failures.find((item) => item.times > 0 && item.call === call);
      if (failure) {
        failure.times -= 1;
        if (failure.how === "lose") await answer(...given);
        if (failure.how === "lose") throw new Error("connection reset");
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
  /** One item of a subscription, at this price in cents. */
  function item(amount, interval = "month", more = {}) {
    const price = {
      id: id("price"),
      recurring: { interval, interval_count: 1, usage_type: "licensed", ...more },
    };
    state.prices.set(price.id, price);
    return { id: id("si"), amount, price };
  }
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
      currency: "usd",
      created: 1_800_000_000 + count,
      ...more,
      items: { data: more.items ?? [item(1900)], has_more: false },
    };
    state.subscriptions.set(subscription.id, subscription);
    return subscription;
  }
  /** A line for a whole period of one item, with this much off and tax of `taxed` percent. */
  function regularLine({ id: item, amount, price }, off, taxed) {
    const tax = Math.round(((amount - off) * taxed) / 100);
    return {
      id: id("il"),
      amount,
      discount_amounts: [{ amount: off }],
      parent: { subscription_item_details: { subscription_item: item, proration: false } },
      pricing: { price_details: { price: price.id } },
      taxes: [
        { amount: tax, tax_behavior: "exclusive" },
        { amount: 7, tax_behavior: "inclusive" },
      ],
    };
  }
  const prorated = (amount) => ({
    id: id("il"),
    amount,
    discount_amounts: [],
    parent: {
      subscription_item_details: { subscription_item: id("si"), proration: true },
    },
    pricing: { price_details: { price: item(amount).price.id } },
    taxes: [],
  });
  const totalOf = (lines) =>
    lines.reduce(
      (sum, { amount, discount_amounts, taxes }) =>
        sum +
        amount -
        discount_amounts.reduce((off, one) => off + one.amount, 0) +
        (taxes[0]?.amount ?? 0),
      0,
    );
  /** The regular lines of a subscription as it is now. */
  const linesOf = ({ items, taxed = 0, off = 0 }) =>
    items.data.map((one) => regularLine(one, Math.round((one.amount * off) / 100), taxed));
  const billOf = (subscription, lines) => ({
    object: "invoice",
    currency: subscription.currency,
    total: totalOf(lines),
    lines: { data: lines.slice(0, 10), has_more: lines.length > 10 },
  });
  /**
   * A paid invoice for the subscription as it is now, with the charge that paid it. A
   * card of null was no card at all. `amount` is what was charged when that differs:
   * the rest was off, or came from `credit`. `lines` stand in for the regular ones. `at`
   * is when it was paid, in seconds, and `coupons` are pairs of an ID and what it took off.
   */
  function pay(
    subscription,
    {
      amount,
      card = "card_a",
      credit = 0,
      lines = linesOf(subscription),
      at = 1_800_000_000 + count,
      coupons = [],
      ...more
    } = {},
  ) {
    if (amount !== undefined) {
      lines = lines.slice(0, 1);
      lines[0].taxes = [];
      lines[0].amount = Math.max(amount, lines[0].amount);
      lines[0].discount_amounts = [{ amount: lines[0].amount - amount }];
    }
    const discounts = coupons.map(([coupon, off]) => {
      const discount = { id: id("di"), object: "discount", source: { type: "coupon", coupon } };
      state.discounts.set(discount.id, discount);
      return { amount: off, discount: discount.id };
    });
    if (discounts.length) {
      const [{ amount: full, discount_amounts, taxes }] = lines;
      discount_amounts.push(...discounts);
      const left = discount_amounts.reduce((sum, one) => sum - one.amount, full);
      if (taxes.length) taxes[0].amount = Math.round((left * (subscription.taxed ?? 0)) / 100);
    }
    const bill = billOf(subscription, lines);
    const invoice = {
      id: id("in"),
      ...bill,
      total_discount_amounts: discounts,
      status: "paid",
      amount_paid: bill.total - credit,
      customer: subscription.customer,
      status_transitions: { paid_at: at },
      parent: {
        subscription_details: { subscription: subscription.id, metadata: subscription.metadata },
      },
      ...more,
    };
    state.invoices.set(invoice.id, invoice);
    state.lines.set(invoice.id, lines);
    if (invoice.amount_paid > 0) charge(invoice, invoice.amount_paid, card);
    return invoice;
  }
  /** One more charge for an invoice. Several can share what it came to. */
  function charge(invoice, amount, card = "card_a") {
    const made = {
      id: id("ch"),
      object: "charge",
      currency: invoice.currency,
      created: invoice.status_transitions.paid_at,
      amount,
      amount_refunded: 0,
      refunded: false,
      disputed: false,
      invoice: invoice.id,
      payment_intent: id("pi"),
      payment_method_details: card
        ? { type: "card", card: { fingerprint: card } }
        : { type: "link", link: {} },
    };
    state.charges.set(made.id, made);
    return made;
  }
  const chargesOf = (invoice) =>
    [...state.charges.values()].filter((charge) => charge.invoice === invoice);
  const chargeOf = (invoice) => chargesOf(invoice)[0] ?? null;
  /** Gives back a charge, or a part of it. */
  function refund(charge, amount = charge.amount) {
    charge.amount_refunded += amount;
    charge.refunded = charge.amount_refunded === charge.amount;
  }
  /**
   * A credit note for a paid invoice: so much back to the card, as credit, and in some
   * other way. Stripe adds all of it up on the invoice, and the card's part on the charge.
   */
  function creditNote(invoice, { card = 0, credit = 0, outside = 0 }) {
    if (card) refund(chargeOf(invoice.id), card);
    const own = state.invoices.get(invoice.id);
    own.post_payment_credit_notes_amount =
      (own.post_payment_credit_notes_amount ?? 0) + card + credit + outside;
    state.notes.push({
      id: id("cn"),
      object: "credit_note",
      invoice: invoice.id,
      status: "issued",
      amount: card + credit + outside,
      out_of_band_amount: outside || null,
      customer_balance_transaction: credit ? { id: id("cbtxn"), amount: -credit } : null,
    });
  }
  /** Disputes a charge, or moves its dispute on. `disputed` stays true for good. */
  function dispute(charge, status, { amount = charge.amount, currency = charge.currency } = {}) {
    charge.disputed = true;
    const open = state.disputes.find((item) => item.charge === charge.id);
    if (open) return Object.assign(open, { status });
    const made = { id: id("du"), object: "dispute", charge: charge.id, status, amount, currency };
    state.disputes.push(made);
    return made;
  }

  /** The client of an app. An older one has no list of what paid an invoice. */
  function client({ older = false } = {}) {
    const shown = (charge) => {
      const { invoice, ...rest } = charge;
      return older ? charge : rest;
    };
    /** An older Stripe names the same things on a line in another way. */
    const lineOf = (line) => {
      const { parent, pricing, taxes, ...rest } = line;
      const { subscription_item, proration } = parent.subscription_item_details;
      return {
        ...rest,
        subscription_item,
        proration,
        price: state.prices.get(pricing.price_details.price),
        tax_amounts: taxes.map(({ amount, tax_behavior }) => ({
          amount,
          inclusive: tax_behavior === "inclusive",
        })),
      };
    };
    const whole = ({ amount, discount }) => {
      const { source, ...rest } = state.discounts.get(discount);
      return {
        amount,
        discount: older ? { ...rest, coupon: { id: source.coupon } } : { ...rest, source },
      };
    };
    const bill = (invoice) =>
      older
        ? {
            ...invoice,
            charge: invoice.id ? (chargeOf(invoice.id)?.id ?? null) : undefined,
            lines: { ...invoice.lines, data: invoice.lines.data.map(lineOf) },
          }
        : invoice;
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
        listBalanceTransactions: method("customers.listBalanceTransactions", (key, query) => {
          known(state.customers, key, "customer");
          return page(state.balance.filter(({ customer }) => customer === key).reverse(), query);
        }),
        createBalanceTransaction: method(
          "customers.createBalanceTransaction",
          (key, params, { idempotencyKey } = {}) => {
            const asked = JSON.stringify([key, params]);
            const before = state.answers.get(idempotencyKey);
            if (before && before.asked !== asked)
              throw Object.assign(new Error("Keys for idempotent requests"), {
                type: "StripeIdempotencyError",
              });
            if (before) return before.entry;
            const customer = known(state.customers, key, "customer");
            if (!Number.isInteger(params.amount)) throw refused("parameter_invalid_integer", "");
            customer.currency ??= params.currency;
            const entry = { id: id("cbtxn"), customer: key, type: "adjustment", ...params };
            state.balance.push(entry);
            if (idempotencyKey) state.answers.set(idempotencyKey, { asked, entry });
            return entry;
          },
        ),
      },
      prices: {
        retrieve: method("prices.retrieve", (key) => known(state.prices, key, "price")),
      },
      creditNotes: {
        list: method("creditNotes.list", (query) =>
          page(
            state.notes
              .filter(({ invoice }) => invoice === query.invoice)
              .map(({ customer_balance_transaction: entry, ...rest }) => ({
                ...rest,
                customer_balance_transaction: query.expand?.includes(
                  "data.customer_balance_transaction",
                )
                  ? entry
                  : (entry?.id ?? null),
              })),
            query,
          ),
        ),
      },
      coupons: {
        retrieve: method("coupons.retrieve", (key, { expand } = {}) => {
          // Stripe only says which products it is for when that is asked.
          const { applies_to, ...coupon } = known(state.coupons, key, "coupon");
          return applies_to && expand?.includes("applies_to") ? { ...coupon, applies_to } : coupon;
        }),
        create: method("coupons.create", (params) => {
          if (state.coupons.has(params.id)) throw refused("resource_already_exists", "exists");
          state.coupons.set(params.id, { ...params, object: "coupon", valid: true });
          return state.coupons.get(params.id);
        }),
      },
      disputes: {
        list: method("disputes.list", (query) =>
          page(
            state.disputes.filter(({ charge }) => charge === query.charge),
            query,
          ),
        ),
      },
      subscriptions: {
        search: method("subscriptions.search", ({ query, limit }) => {
          const wanted = /^metadata\["commish_friend"\]:"(.*)"$/.exec(query)[1].toLowerCase();
          return page(
            newest(state.subscriptions).filter(
              ({ metadata }) => metadata.commish_friend?.toLowerCase() === wanted,
            ),
            { limit },
          );
        }),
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
        retrieve: method("invoices.retrieve", (key) => bill(known(state.invoices, key, "invoice"))),
        listLineItems: method("invoices.listLineItems", (key, query) => {
          const { data, ...rest } = page(state.lines.get(key), query);
          return { ...rest, data: older ? data.map(lineOf) : data };
        }),
        list: method("invoices.list", (query) =>
          page(
            newest(state.invoices)
              .filter(
                ({ status, parent }) =>
                  status === query.status &&
                  parent.subscription_details.subscription === query.subscription,
              )
              .map(bill)
              .map((invoice) =>
                query.expand?.includes("data.total_discount_amounts.discount")
                  ? {
                      ...invoice,
                      total_discount_amounts: invoice.total_discount_amounts.map(whole),
                    }
                  : invoice,
              ),
            query,
          ),
        ),
        createPreview: method("invoices.createPreview", (params) => {
          const subscription = known(state.subscriptions, params.subscription, "subscription");
          if (subscription.customer !== params.customer || params.preview_mode !== "recurring")
            throw refused("parameter_invalid", "preview");
          // It only holds what is billed next, so the items with the shortest time.
          const days = ({ price: { recurring } }) =>
            ({ day: 1, week: 7, month: 30, year: 365 })[recurring.interval] *
            recurring.interval_count;
          const soonest = Math.min(...subscription.items.data.map(days));
          const next = subscription.items.data.filter((item) => days(item) === soonest);
          const lines = linesOf({ ...subscription, items: { data: next } });
          const preview = { id: id("upcoming_in"), ...billOf(subscription, lines) };
          state.lines.set(preview.id, lines);
          return bill(preview);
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
                const { payment_intent: wanted } = query.payment ?? {};
                const listed = wanted
                  ? [...state.charges.values()].filter((item) => item.payment_intent === wanted)
                  : chargesOf(query.invoice);
                const paid = listed.map(({ payment_intent, invoice }) => ({
                  invoice,
                  status: "paid",
                  payment: { type: "payment_intent", payment_intent },
                }));
                return page(paid, query);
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
  return {
    state,
    client,
    fail,
    lose,
    addCustomer,
    addCard,
    subscribe,
    item,
    prorated,
    linesOf,
    pay,
    charge,
    chargeOf,
    refund,
    creditNote,
    dispute,
  };
}
