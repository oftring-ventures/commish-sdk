import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { Passes, PassesError } from "../packages/sdk/dist/passes.js";

const key = `cm_pass_${"k".repeat(43)}`;
const ticket = "t".repeat(43);
const pass = {
  id: `pas_${"a".repeat(32)}`,
  gives: "Driftnote Pro",
  months: 12,
  goodThrough: "2027-12-31",
};
/** Answers each request with the next of these, and keeps what was asked. */
async function answering(t, ...answers) {
  const asked = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    asked.push({ path: request.url, key: request.headers.authorization, body: JSON.parse(body) });
    const [status, answer, headers = {}] = answers.length > 1 ? answers.shift() : answers[0];
    if (status === 0) return request.socket.destroy();
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof answer === "string" ? answer : JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const apiUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  return { asked, passes: new Passes({ key, apiUrl }) };
}
const redeemed = [200, { data: { status: "redeemed", pass } }];

test("the customer who arrived with a pass gets what it gives", async (t) => {
  const { asked, passes } = await answering(t, redeemed);
  assert.deepEqual(await passes.redeem(ticket, "user_42"), {
    id: pass.id,
    gives: "Driftnote Pro",
    months: 12,
    until: new Date("2028-01-01T12:00:00Z"),
  });
  assert.deepEqual(asked, [
    {
      path: "/api/v1/passes/redeem",
      key: `Bearer ${key}`,
      // The ID itself stays in the app.
      body: { ticket, customer: createHash("sha256").update("user_42").digest("hex") },
    },
  ]);
  await passes.redeem(ticket, 42);
  assert.equal(asked[1].body.customer, createHash("sha256").update("42").digest("hex"));
});

test("a pass for good has no end", async (t) => {
  const { passes } = await answering(t, [
    200,
    { data: { status: "redeemed", pass: { ...pass, months: null, goodThrough: null } } },
  ]);
  const { months, until } = await passes.redeem(ticket, "user_42");
  assert.deepEqual([months, until], [null, null]);
});

test("a visit without a ticket asks nobody, and needs no key and no customer", async (t) => {
  const { asked } = await answering(t, redeemed);
  const passes = new Passes({ key: "" });
  for (const nothing of [
    undefined,
    null,
    "",
    "short",
    [ticket],
    `${ticket}x`,
    `${ticket.slice(1)}/`,
  ])
    assert.equal(await passes.redeem(nothing, undefined), null);
  assert.equal(asked.length, 0);
});

test("there is nothing to give when someone else has it, it is over, or the ticket is old", async (t) => {
  for (const status of ["taken", "ended", "unknown"]) {
    const { passes } = await answering(t, [200, { data: { status } }]);
    assert.equal(await passes.redeem(ticket, "user_42"), null);
  }
});

test("everyone who isn’t signed in is never taken for one customer", async (t) => {
  const { asked, passes } = await answering(t, redeemed);
  for (const nobody of [undefined, null, "", "  ", Number.NaN, {}])
    await assert.rejects(passes.redeem(ticket, nobody), { code: "missing_customer" });
  assert.equal(asked.length, 0);
});

test("a short outage is waited out, and a longer one is said", async (t) => {
  const short = await answering(
    t,
    [0],
    [503, { error: { code: "service_unavailable" } }],
    redeemed,
  );
  assert.equal((await short.passes.redeem(ticket, "user_42")).gives, "Driftnote Pro");
  assert.equal(short.asked.length, 3);
  const long = await answering(t, [0]);
  await assert.rejects(long.passes.redeem(ticket, "user_42"), { code: "unreachable" });
  const busy = await answering(t, [
    429,
    { error: { code: "rate_limited" } },
    { "retry-after": "60" },
  ]);
  await assert.rejects(busy.passes.redeem(ticket, "user_42"), {
    code: "rate_limited",
    status: 429,
  });
  assert.equal(busy.asked.length, 1);
});

test("a refusal is said once, without the key, the ticket or the server's words", async (t) => {
  const { asked, passes } = await answering(t, [
    401,
    { error: { code: "invalid_pass_key", message: `no ${key} ${ticket}`, request_id: "req_1" } },
  ]);
  await assert.rejects(passes.redeem(ticket, "user_42"), (error) => {
    assert.equal(error instanceof PassesError, true);
    assert.deepEqual(
      [error.code, error.status, error.requestId],
      ["invalid_pass_key", 401, "req_1"],
    );
    assert.equal(`${error.stack}${JSON.stringify(error)}`.includes(ticket), false);
    assert.equal(`${error.stack}${JSON.stringify(error)}`.includes(key), false);
    return true;
  });
  assert.equal(asked.length, 1);
});

test("an answer that can’t be read gives nothing away for free", async (t) => {
  for (const odd of [
    "not json",
    { data: { status: "redeemed" } },
    { data: { status: "redeemed", pass: { ...pass, months: 0 } } },
    { data: { status: "redeemed", pass: { ...pass, goodThrough: undefined } } },
    { data: { status: "redeemed", pass: { ...pass, goodThrough: "2027-13-45" } } },
    { data: { status: "later" } },
  ]) {
    const { passes } = await answering(t, [200, odd]);
    await assert.rejects(passes.redeem(ticket, "user_42"), { code: "invalid_response" });
  }
});

test("the key is only ever sent to Commish, over https", async () => {
  const fetch = () => assert.fail("asked anyway");
  for (const apiUrl of ["http://app.commish.sh/api/v1", "https://a:b@app.commish.sh", "nowhere"])
    await assert.rejects(new Passes({ key, apiUrl, fetch }).redeem(ticket, "user_42"), {
      code: "invalid_api_url",
    });
  await assert.rejects(new Passes({ key: "", fetch }).redeem(ticket, "user_42"), {
    code: "missing_key",
  });
  await assert.rejects(new Passes({ key: "cm_test_sk_1", fetch }).redeem(ticket, "user_42"), {
    code: "invalid_key",
  });
});
