import {
  type AttributionClaim,
  type ClaimedAttribution,
  Commish,
  type ConversionCreateInput,
  type CustomerIdentifyInput,
  type PublicPayout,
  type PublicWebhookDelivery,
  type RefundReversalReceipt,
} from "@commish/sdk";
import { Passes, PassesError, passes, type RedeemedPass } from "@commish/sdk/passes";
import { createReferrals, type ReferralCustomer } from "@commish/sdk/referrals";

const customer: CustomerIdentifyInput = { externalId: "buyer" };
const sale: ConversionCreateInput = {
  externalId: "sale",
  programId: "prg_123456789012",
  customerId: "buyer",
  amount: 100,
  currency: "usd",
  occurredAt: "2026-09-03T00:00:00Z",
};
async function read(commish: Commish) {
  const identified = await commish.customers.identify(customer, { idempotencyKey: "customer" });
  const customerId: string = identified.data.id;
  const converted = await commish.conversions.create(sale, { idempotencyKey: "sale" });
  const conversionId: string = converted.data.id;
  // @ts-expect-error Mutation options must contain an idempotency key.
  void commish.conversions.create(sale, {});
  void [customerId, conversionId];
  const deliveryDetail: { data: PublicWebhookDelivery } =
    await commish.webhookDeliveries.retrieve("evt_123456789012");
  // @ts-expect-error Delivery details contain no destination URL.
  void deliveryDetail.data.url;
  const deliveries = await commish.webhookDeliveries.list({ status: "failed" });
  for await (const delivery of commish.webhookDeliveries.iterate({
    endpointId: "whe_123456789012",
  })) {
    const metadata: PublicWebhookDelivery = delivery;
    const status: "pending" | "processing" | "delivered" | "failed" = metadata.status;
    // @ts-expect-error Raw event payloads are not public delivery metadata.
    void metadata.payload;
    void status;
  }
  void deliveries;
  const payout: PublicPayout = (await commish.payouts.retrieve("pay_123456789012")).data;
  const payoutMode: "test" | "live" = payout.mode;
  if (payout.status === "pending") {
    const pendingTime: null = payout.processedAt;
    void pendingTime;
  } else {
    const processedTime: string = payout.processedAt;
    void processedTime;
  }
  // @ts-expect-error Consolidated payout amounts are not public.
  void payout.amount;
  void payoutMode;
  const result = await commish.memberships.retrieve("mbr_123456789012");
  const version: number | undefined = result.data.termsAcceptance?.terms?.version;
  const program = await commish.programs.retrieve("prg_123456789012");
  const returnWindow: number | undefined = program.data.terms?.returnWindowDays;
  const term = program.data.terms;
  if (term) {
    // @ts-expect-error The return window is optional: a present term may not report one.
    const required: number = term.returnWindowDays;
    const window: number | undefined = term.returnWindowDays;
    void [required, window];
  }
  void returnWindow;
  const members = await commish.memberships.list({ limit: 1 });
  const next: string | null = members.next_cursor;
  for await (const member of commish.memberships.iterate()) {
    const mode: "test" | "live" = member.mode;
    void mode;
  }
  void next;
  for await (const entry of commish.conversions.iterateCommissions("cnv_123456789012")) {
    const cents: number = entry.amount;
    void cents;
  }
  return version;
}
// A sale may name only its customer; a renewal continues an earlier sale.
const saleByCustomer: ConversionCreateInput = {
  externalId: "store-transaction-1",
  customerId: "buyer",
  amount: 100,
  currency: "usd",
  occurredAt: "2026-12-10T00:00:00Z",
};
const renewal: ConversionCreateInput = {
  ...saleByCustomer,
  externalId: "store-transaction-2",
  originConversionId: "cnv_123456789012",
};
async function accountPurchases(commish: Commish) {
  const claim: AttributionClaim = (
    await commish.attributions.claim(
      { attributionId: "atr_123456789012", customerId: "buyer" },
      { idempotencyKey: "claim" },
    )
  ).data;
  const replayed: boolean = claim.replayed;
  // @ts-expect-error A claim is a write and needs an idempotency key.
  void commish.attributions.claim({ attributionId: "atr_123456789012", customerId: "buyer" });
  const found = await commish.attributions.lookupClaim({
    customerId: "buyer",
    programId: "prg_123456789012",
  });
  // @ts-expect-error No claimed referral may earn: data is nullable.
  void found.data.attributionId;
  const earning: ClaimedAttribution | null = found.data;
  // @ts-expect-error The lookup answers the claim, not a replay flag.
  void earning?.replayed;
  const reversal: RefundReversalReceipt = (
    await commish.refunds.reverse(
      "rfd_123456789012",
      { occurredAt: "2026-12-12T00:00:00Z" },
      { idempotencyKey: "reverse" },
    )
  ).data;
  const restored: number = reversal.adjustment;
  // @ts-expect-error A reversal is a write and needs an idempotency key.
  void commish.refunds.reverse("rfd_123456789012", { occurredAt: "2026-12-12T00:00:00Z" });
  await commish.conversions.create(saleByCustomer, { idempotencyKey: "sale-by-customer" });
  await commish.conversions.create(renewal, { idempotencyKey: "renewal" });
  void [replayed, restored];
}
void [read, accountPurchases];
void [Commish, customer, sale];

async function referrals() {
  const widget = createReferrals({ key: "fixture" });
  const customer: ReferralCustomer = await widget.customer("buyer");
  // @ts-expect-error A customer without a link has no code.
  void customer.code;
  if (customer.status === "found") void customer.friends.map((friend) => friend.waitsUntil);
  // Checkout fields keep the type the app gave them.
  const params: { mode: "subscription"; customer: string } = await widget.checkout("buyer", {
    mode: "subscription" as const,
    customer: "cus_fixture",
  });
  void params;
}
void referrals;

async function pass(params: { pass?: string | string[] }) {
  const pass: RedeemedPass | null = await passes.redeem(params.pass, "user_42");
  const until: Date | null | undefined = pass?.until;
  try {
    await new Passes({ key: "cm_pass_…" }).redeem("ticket", 42);
  } catch (error) {
    if (error instanceof PassesError) return error.code;
  }
  return until?.toISOString();
}
void pass;
