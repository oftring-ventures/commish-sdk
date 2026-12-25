# Purchases outside the browser

Use this when a buyer follows a partner's link on the web but pays somewhere the
browser's referral cannot follow: a native in-app purchase through an app store,
or a checkout on another device. The referral travels with the buyer's account
instead. Your server claims it for your customer when the buyer verifies an
account, and every later sale for that customer finds it.

**An iPhone app that uses RevenueCat needs no server code.** Add
[CommishKit](https://github.com/oftring-ventures/commish-swift) to the app: the
customer enters the partner's code there, and RevenueCat reports the purchases.
Set it up with `commish setup` and `app.address`. Choose that or this guide for a
product, never both: a purchase reported both ways would be counted twice.

Commish trusts what your server reports, as it does for every sale that does not
come through Stripe. Commish is USD-only. Every call below runs on your server
with an application-scoped secret key (`new Commish({ secretKey })` from
`@commish/sdk`), and every write takes an idempotency key. Keep the key and the
referral ID out of browser code. Use the `@commish/sdk` version that matches
this package; the HTTP equivalents are in the OpenAPI document under
`claimAttribution`, `lookupClaimedAttribution` and `reverseRefund`.

## 1. Capture as today

Partner links go to your verified website, and the capture route stores the
referral (`atr_…`) in an HttpOnly cookie. Nothing changes here. A link cannot
reach an installed app directly: make the buyer an account holder on the web
before the purchase.

## 2. Claim the referral when you know the buyer

When a visitor holding a captured referral verifies an account, by signing up
or signing in, claim it for your customer ID in that server handler:

```ts
import { getCommishAttribution } from "@commish/next";

const attributionId = await getCommishAttribution();
if (attributionId)
  await commish.attributions.claim(
    { attributionId, customerId: user.id },
    { idempotencyKey: `claim:${attributionId}:${user.id}` },
  );
```

The answer is `{ data: { attributionId, customerId, programId, expiresAt, replayed } }`;
`replayed` is true when the referral was already claimed for this customer. Any
customer ID format works; send the same string with every sale.

- One customer per referral. A referral claimed by, or already converted for,
  another customer is a 409 `attribution_claimed`. A customer may claim several
  referrals; Commish picks between them at each sale.
- Keep a failed claim and retry it. Send pending claims before you report a sale.
- A claim moves no money. An expired referral can be claimed but earns nothing
  after its expiry, as on the web. If the referral converts first for another
  customer, for example through the browser, the claim stops crediting.

## 3. Carry your customer ID into the store purchase

On Apple, set `appAccountToken` to a UUID you map to your customer. On Google
Play, use the obfuscated account ID. Verify the store's signed transaction on
your server before you report it.

## 4. Report each paid transaction as its own sale

```ts
const sale = await commish.conversions.create(
  {
    externalId: transaction.originalTransactionId,
    customerId: user.id,
    amount: 2500,
    currency: "usd",
    occurredAt: "2026-12-10T15:04:05Z",
  },
  { idempotencyKey: `sale:${transaction.originalTransactionId}` },
);
```

Without `attributionToken`, `couponCode` or `emailHash`, the sale earns for the
referral this customer claimed, under the offer's rules: clicked at or before
the sale, and active and unexpired at the sale time, or already converted for
this customer. The offer must be active then; a paused offer keeps earning only
on referrals already converted for the customer. If the claims span several
offers, the offer of the most recently clicked referral wins; within it, the
offer's first-click or last-click policy picks. `programId` is optional; send it
to count only that offer's referrals.

- `amount` is what the buyer paid in US cents, excluding tax and before the
  store's cut, the same way Stripe sales count before Stripe's fee.
- For a one-time purchase, use the original transaction ID as `externalId`, so
  a restore or a repeated notification replays the same sale.
- For a renewal, use the renewal's own transaction ID and add
  `originConversionId: sale.data.id`, the first sale's ID. The renewal keeps that
  sale's partner, offer and accepted terms, and the offer's recurring limits
  count it: an upfront-only offer earns nothing on a renewal.
- Report only US-dollar sales, and only purchases the customer made themselves,
  not a family-shared copy.

Answers to act on (`CommishError` carries `status` and `code`):

| Answer                            | Meaning                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| 201                               | Recorded, or an exact replay                                                                    |
| 422 `no_eligible_referral`        | Nothing recorded. The sale is organic; retry only if a claim for this customer is still pending |
| 404 `origin_conversion_not_found` | `originConversionId` is not an earlier API sale of this customer                                |
| 409 `idempotency_conflict`        | The key was used with a different request; do not retry blindly                                 |

## 5. Refunds and refund reversals

Record each store refund with `commish.refunds.create`; a prorated refund sends
its prorated amount. When the store reverses a refund (Apple sends
`REFUND_REVERSED`), reverse the refund you recorded:

```ts
await commish.refunds.reverse(
  refundId,
  { occurredAt: "2026-12-12T09:00:00Z", reason: "Store reversed the refund" },
  { idempotencyKey: `reverse:${refundId}` },
);
```

Commish restores the commission the refund reversed and answers
`{ data: { refundId, adjustment } }`, where `adjustment` is the restored amount
in cents. Reversals are whole: to change a partial amount, reverse the refund
and record a new one. A second reversal is a 409 `refund_already_reversed`.
Refunds that came from Stripe events cannot be reversed here (422
`refund_not_reversible`).

## 6. A web checkout on another device

When the buyer pays on the web but the browser no longer holds a referral, read
the claim and put it on the Stripe Checkout as you would a captured referral:

```ts
import { applyCommishStripeMetadata, getCommishAttribution } from "@commish/next";

const attribution =
  (await getCommishAttribution()) ??
  (await commish.attributions.lookupClaim({ customerId: user.id })).data?.attributionId ??
  null;
const params = applyCommishStripeMetadata(
  { ...checkoutParams, client_reference_id: user.id },
  attribution,
);
```

`lookupClaim` answers the referral that would earn on a sale now, or `null`.

## 7. Later Stripe charges

A one-off Stripe charge that continues a store sale, such as a fee charged
later, earns under the store sale's terms when its PaymentIntent metadata
includes `commish_payment_kind=continuation_v1`,
`commish_origin_conversion=<the store sale's cnv_ ID>` and
`commish_customer_id=<your customer ID>`. First link the buyer's Stripe customer
to your customer ID with `commish.customers.identify` (`externalId` and
`stripe.customerId`).

## What this does not cover

A buyer who clicks a link, never verifies an account in that browser, and later
installs from the store is not attributed. That matches the web, where a buyer
who switches browsers before checkout is also lost. iOS offers no reliable
install referrer.

## Verify in TEST

With TEST keys and a TEST partner link, capture, verify an account and claim,
report a sale and see one commission, replay the sale and the claim, report a
renewal with `originConversionId`, record a refund and reverse it, and report a
sale for a customer with no claim to see `no_eligible_referral`.
