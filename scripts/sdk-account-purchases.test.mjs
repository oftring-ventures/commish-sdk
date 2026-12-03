import assert from "node:assert/strict";
import test from "node:test";
import api from "../packages/sdk/bin/api-catalog.json" with { type: "json" };
import { Commish, CommishError } from "../packages/sdk/dist/index.js";

const secretKey = "cm_test_sk_fixture_123456789012";
const client = (respond = () => Response.json({ data: null })) => {
  const calls = [];
  const sdk = new Commish({
    secretKey,
    fetch: async (url, init) => {
      calls.push({ url, init, headers: new Headers(init.headers) });
      return respond(url, init);
    },
  });
  return { sdk, calls };
};
const base = "https://app.commish.sh/api/v1";
const claim = { attributionId: "atr_123456789012", customerId: "buyer-42" };
const claimed = {
  attributionId: claim.attributionId,
  customerId: claim.customerId,
  programId: "prg_123456789012",
  expiresAt: "2026-12-31T00:00:00.000Z",
};
const failure = (status, code) => () =>
  Response.json({ error: { code, message: code, request_id: "req_fixture" } }, { status });

// Each call must be the documented operation in the catalog bundled from the
// served OpenAPI document: same method and path, only documented body fields,
// every required one present.
function assertOperation(call, operationId, body) {
  const op = api.operations[operationId];
  assert(op, operationId);
  assert.equal(call.init.method, op.method, operationId);
  const url = new URL(call.url);
  const template = new RegExp(
    `^${(base.replace(/^https:\/\/[^/]+/, "") + op.path).replace(/\{[^}]+\}/g, "[^/]+")}$`,
  );
  assert.match(url.pathname, template, operationId);
  for (const name of url.searchParams.keys())
    assert(
      op.parameters.some((p) => p.in === "query" && p.name === name),
      `${operationId} ?${name}`,
    );
  if (op.body === null) {
    assert.equal(call.init.body, undefined, operationId);
    assert.equal(call.headers.has("idempotency-key"), false, operationId);
    return;
  }
  assert(call.headers.get("idempotency-key"), operationId);
  const sent = JSON.parse(call.init.body);
  assert.deepEqual(sent, body, operationId);
  for (const key of Object.keys(sent))
    assert(Object.hasOwn(op.body.properties, key), `${operationId}.${key}`);
  for (const key of op.body.required) assert(Object.hasOwn(sent, key), `${operationId}.${key}`);
}

test("attributions.claim posts the documented claim with its idempotency key", async () => {
  const receipt = { ...claimed, replayed: false };
  const { sdk, calls } = client(() => Response.json({ data: receipt }, { status: 201 }));
  const result = await sdk.attributions.claim(claim, {
    idempotencyKey: " claim:atr_123456789012:buyer-42 ",
  });
  assert.deepEqual(result, { data: receipt });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${base}/attributions/claim`);
  assert.equal(calls[0].headers.get("idempotency-key"), "claim:atr_123456789012:buyer-42");
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${secretKey}`);
  assertOperation(calls[0], "claimAttribution", claim);
});

test("a referral held by another customer is a typed 409, not retried", async () => {
  const { sdk, calls } = client(failure(409, "attribution_claimed"));
  await assert.rejects(
    sdk.attributions.claim(claim, { idempotencyKey: "claim-1" }),
    (error) =>
      error instanceof CommishError &&
      error.status === 409 &&
      error.code === "attribution_claimed" &&
      error.requestId === "req_fixture",
  );
  assert.equal(calls.length, 1);
  await assert.rejects(sdk.attributions.claim(claim, { idempotencyKey: " " }), TypeError);
  assert.equal(calls.length, 1, "an invalid key cannot fetch");
});

test("attributions.lookupClaim reads the earning claim, or null, without a write key", async () => {
  const { sdk, calls } = client(() => Response.json({ data: claimed }));
  assert.deepEqual(
    await sdk.attributions.lookupClaim({ customerId: "buyer /?+", programId: claimed.programId }),
    { data: claimed },
  );
  assert.equal(
    calls[0].url,
    `${base}/attributions/claims?customerId=buyer+%2F%3F%2B&programId=prg_123456789012`,
  );
  assertOperation(calls[0], "lookupClaimedAttribution");
  const none = client();
  assert.deepEqual(await none.sdk.attributions.lookupClaim({ customerId: "buyer-42" }), {
    data: null,
  });
  assert.equal(none.calls[0].url, `${base}/attributions/claims?customerId=buyer-42`);
  for (const input of [
    {},
    { customerId: "" },
    { customerId: "x".repeat(256) },
    { customerId: 42 },
    { customerId: "buyer", programId: "cnv_123456789012" },
    { customerId: "buyer", programId: "prg_short" },
    null,
  ])
    await assert.rejects(none.sdk.attributions.lookupClaim(input), TypeError);
  assert.equal(none.calls.length, 1, "invalid input cannot fetch");
});

test("refunds.reverse posts to the refund's reverse path and returns the restored amount", async () => {
  const receipt = { refundId: "rfd_123456789012", adjustment: 250 };
  const { sdk, calls } = client(() => Response.json({ data: receipt }, { status: 201 }));
  const input = { occurredAt: "2026-12-12T09:00:00Z", reason: "Store reversed the refund" };
  assert.deepEqual(
    await sdk.refunds.reverse("rfd_123456789012", input, { idempotencyKey: "reverse-1" }),
    { data: receipt },
  );
  assert.equal(calls[0].url, `${base}/refunds/rfd_123456789012/reverse`);
  assertOperation(calls[0], "reverseRefund", input);
  for (const id of ["cnv_123456789012", "rfd_short", "rfd_123456789012/../x", ""])
    assert.throws(() => sdk.refunds.reverse(id, input, { idempotencyKey: "reverse-1" }), TypeError);
  assert.equal(calls.length, 1, "an invalid refund ID cannot fetch");
  for (const [status, code] of [
    [409, "refund_already_reversed"],
    [422, "refund_not_reversible"],
  ]) {
    const refused = client(failure(status, code));
    await assert.rejects(
      refused.sdk.refunds.reverse("rfd_123456789012", input, { idempotencyKey: "reverse-1" }),
      (error) => error instanceof CommishError && error.status === status && error.code === code,
    );
  }
});

test("a sale may name only its customer, or continue an earlier sale", async () => {
  const sale = {
    externalId: "store-transaction-1",
    customerId: "buyer-42",
    amount: 2500,
    currency: "usd",
    occurredAt: "2026-12-10T15:04:05Z",
  };
  const renewal = {
    ...sale,
    externalId: "store-transaction-2",
    originConversionId: "cnv_123456789012",
  };
  const { sdk, calls } = client(() =>
    Response.json(
      { data: { id: "cnv_123456789013", commissionId: null, status: null } },
      { status: 201 },
    ),
  );
  await sdk.conversions.create(sale, { idempotencyKey: "sale:store-transaction-1" });
  await sdk.conversions.create(renewal, { idempotencyKey: "sale:store-transaction-2" });
  assertOperation(calls[0], "createConversion", sale);
  assertOperation(calls[1], "createConversion", renewal);
  for (const [status, code] of [
    [422, "no_eligible_referral"],
    [404, "origin_conversion_not_found"],
  ]) {
    const refused = client(failure(status, code));
    await assert.rejects(
      refused.sdk.conversions.create(sale, { idempotencyKey: "sale-1" }),
      (error) => error instanceof CommishError && error.status === status && error.code === code,
    );
  }
});

test("the catalog documents the account-purchase body rules the SDK types carry", () => {
  const sale = api.operations.createConversion.body;
  assert.deepEqual(sale.required, ["externalId", "customerId", "amount", "currency", "occurredAt"]);
  assert(Object.hasOwn(sale.properties, "originConversionId"));
  assert.deepEqual(api.operations.claimAttribution.body.required, ["attributionId", "customerId"]);
  assert.deepEqual(api.operations.reverseRefund.body.required, ["occurredAt"]);
  assert.deepEqual(Object.keys(api.operations.reverseRefund.body.properties), [
    "occurredAt",
    "reason",
  ]);
  assert.deepEqual(
    api.operations.lookupClaimedAttribution.parameters.map((p) => [p.name, p.required]),
    [
      ["customerId", true],
      ["programId", false],
    ],
  );
});
