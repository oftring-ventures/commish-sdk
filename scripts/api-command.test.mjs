import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import catalog from "../packages/sdk/bin/api-catalog.json" with { type: "json" };
import {
  apiHelp,
  executeApi,
  resourceCommands,
  runApiCommand,
} from "../packages/sdk/bin/api-command.mjs";
import { managementHelp } from "../packages/sdk/bin/management-command.mjs";
import { executeTest } from "../packages/sdk/bin/test-command.mjs";

const env = { COMMISH_SECRET_KEY: "cm_test_sk_fixture123456789" };
const response = (data) => Response.json(data);
const noRequest = () => assert.fail("unexpected network request");
test("operation and schema discovery work offline without credentials", async () => {
  const result = await executeApi(["api", "list", "--json"], { env: {}, fetcher: noRequest });
  assert.equal(Object.keys(result.data).length, 21);
  for (const [name] of Object.values(resourceCommands)) assert(catalog.operations[name]);
  assert(
    (
      await executeApi(["api", "schema", "createConversion"], { fetcher: noRequest })
    ).data.body.required.includes("externalId"),
  );
});
test("resource aliases and generic API preserve documented paths and queries", async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, init });
    return response({ data: null });
  };
  await executeApi(["conversions", "lookup", "invoice with/slash", "--json"], { env, fetcher });
  assert.equal(
    requests[0].url,
    "https://app.commish.sh/api/v1/conversions?externalId=invoice+with%2Fslash",
  );
  await executeApi(["api", "getProgram", "--param", "programId=prg_123456789012"], {
    env,
    fetcher,
  });
  assert.equal(requests[1].url, "https://app.commish.sh/api/v1/programs/prg_123456789012");
  assert.equal(requests[1].init.redirect, "error");
  assert.equal(requests[1].init.cache, "no-store");
});
test("LIVE is explicit and secrets, unknown arguments and invalid contexts are rejected before network", async () => {
  const live = { COMMISH_SECRET_KEY: "cm_live_sk_fixture123456789" };
  await assert.rejects(
    executeApi(["customers", "list"], { env: live, fetcher: noRequest }),
    /key_mode_mismatch/,
  );
  for (const flags of [
    ["--api-url", "https://evil.example/other"],
    ["--api-url", "http://remote.example/api/v1"],
    ["--secret", "private-fixture"],
    ["--limit", "0"],
    ["--mode", "test", "--mode", "live"],
    ["--query", "unknown=x"],
  ])
    await assert.rejects(executeApi(["customers", "list", ...flags], { env, fetcher: noRequest }));
  const result = await executeApi(["customers", "list", "--mode", "live"], {
    env: live,
    fetcher: async () => response({ data: [], next_cursor: null }),
  });
  assert.equal(result.context.mode, "live");
});
test("a LIVE write needs --mode live on the command line, never the environment alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-api-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "conversion.json"), JSON.stringify({ externalId: "order-1" }));
  const live = { COMMISH_SECRET_KEY: "cm_live_sk_fixture123456789", COMMISH_MODE: "live" };
  const write = [
    "conversions",
    "create",
    "--body-file",
    "conversion.json",
    "--idempotency-key",
    "order-1",
  ];
  await assert.rejects(
    executeApi(write, { root, env: live, fetcher: noRequest }),
    /live_mode_flag_required/,
  );
  let calls = 0;
  const result = await executeApi([...write, "--mode", "live"], {
    root,
    env: live,
    fetcher: async () => {
      calls++;
      return response({ data: { id: "cnv_123456789012" } });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.context.mode, "live");
  const read = await executeApi(["customers", "list"], {
    env: live,
    fetcher: async () => response({ data: [], next_cursor: null }),
  });
  assert.equal(read.context.mode, "live");
});
test("server request IDs, retry hints and gateway failures survive in error receipts", async () => {
  const ok = await executeApi(["customers", "list"], {
    env,
    fetcher: async () =>
      new Response(JSON.stringify({ data: [], next_cursor: null }), {
        headers: { "x-request-id": "req_01HZXK7Q2M" },
      }),
  });
  assert.equal(ok.requestId, "req_01HZXK7Q2M");
  await assert.rejects(
    executeApi(["customers", "list"], {
      env,
      fetcher: async () =>
        Response.json(
          { error: { code: "busy" } },
          { status: 503, headers: { "retry-after": "5", "x-request-id": "req_busy" } },
        ),
    }),
    (error) =>
      error.message === "busy" &&
      error.detail.retryable === true &&
      error.detail.retryAfter === 5 &&
      error.detail.requestId === "req_busy",
  );
  await assert.rejects(
    executeApi(["customers", "list"], {
      env,
      fetcher: async () => new Response("<html>Bad gateway</html>", { status: 502 }),
    }),
    (error) =>
      error.message === "request_failed" &&
      error.detail.httpStatus === 502 &&
      error.detail.retryable === true,
  );
  await assert.rejects(
    executeApi(["customers", "list"], {
      env,
      fetcher: async () => new Response("<html>Gateway timeout</html>", { status: 504 }),
    }),
    (error) => error.message === "request_failed" && error.detail.retryable === true,
  );
  await assert.rejects(
    executeApi(["customers", "list"], {
      env,
      fetcher: async () =>
        new Response("{}", { headers: { "x-request-id": "bad id with spaces" } }),
    }),
    /invalid_response/,
  );
});
test("pagination is bounded, preserves filters and returns a resumable cursor", async () => {
  let calls = 0;
  const fetcher = async (url) => {
    const query = new URL(url).searchParams;
    assert.equal(query.get("createdAfter"), "2026-01-01T00:00:00Z");
    if (calls) assert.equal(query.get("cursor"), `cursor${calls}`);
    return response({ data: [{ id: ++calls }], next_cursor: `cursor${calls}` });
  };
  const result = await executeApi(
    ["customers", "list", "--created-after", "2026-01-01T00:00:00Z", "--all", "--max-pages", "2"],
    { env, fetcher },
  );
  assert.equal(calls, 2);
  assert.equal(result.complete, false);
  assert.equal(result.next_cursor, "cursor2");
  assert.equal(result.data.length, 2);
  await assert.rejects(
    executeApi(["customers", "list", "--all", "--cursor", "repeated"], {
      env,
      fetcher: async () => response({ data: [], next_cursor: "repeated" }),
    }),
    /invalid_response/,
  );
});
test("errors on later pages do not emit misleading partial successes or leak provider messages", async () => {
  let calls = 0;
  const stdout = [],
    stderr = [];
  const exit = await runApiCommand(["customers", "list", "--all"], {
    env,
    out: (x) => stdout.push(x),
    diagnostic: (x) => stderr.push(x),
    fetcher: async () =>
      ++calls === 1
        ? response({ data: [{ id: "customer" }], next_cursor: "next" })
        : Response.json(
            { error: { code: "private-fixture", message: env.COMMISH_SECRET_KEY } },
            { status: 403 },
          ),
  });
  assert.equal(exit, 1);
  assert.deepEqual(stdout, []);
  assert.equal(JSON.parse(stderr[0]).code, "request_failed");
  assert(!stderr.join().includes("private-fixture"));
  assert(!stderr.join().includes(env.COMMISH_SECRET_KEY));
});
test("mutations require an explicit file and reusable identity, never retry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-api-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    executeApi(["customers", "identify"], { root, env, fetcher: noRequest }),
    /mutation_input_required/,
  );
  writeFileSync(join(root, "customer.json"), JSON.stringify({ externalId: "example-customer" }));
  let calls = 0;
  await assert.rejects(
    executeApi(
      ["customers", "identify", "--body-file", "customer.json", "--idempotency-key", "customer-1"],
      {
        root,
        env,
        fetcher: async (_url, init) => {
          calls++;
          assert.equal(init.headers["idempotency-key"], "customer-1");
          assert.deepEqual(JSON.parse(init.body), { externalId: "example-customer" });
          return Response.json({ error: { code: "service_unavailable" } }, { status: 503 });
        },
      },
    ),
    /service_unavailable/,
  );
  assert.equal(calls, 1);
});
test("account purchases: claim, claim lookup and refund reversal keep their documented paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-api-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sale = (await executeApi(["api", "schema", "createConversion"], { fetcher: noRequest }))
    .data.body;
  assert(!sale.required.includes("programId"), "a sale may name only its customer");
  assert.equal(sale.properties.originConversionId.pattern, "^cnv_[A-Za-z0-9_-]{12,}$");
  writeFileSync(
    join(root, "claim.json"),
    JSON.stringify({ attributionId: "atr_123456789012", customerId: "buyer-42" }),
  );
  writeFileSync(
    join(root, "reversal.json"),
    JSON.stringify({ occurredAt: "2026-12-12T09:00:00Z" }),
  );
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, init });
    return response({ data: null });
  };
  await executeApi(
    ["attributions", "claim", "--body-file", "claim.json", "--idempotency-key", "claim-1"],
    { root, env, fetcher },
  );
  await executeApi(
    ["attributions", "lookup-claim", "buyer/42", "--query", "programId=prg_123456789012"],
    { root, env, fetcher },
  );
  await executeApi(
    [
      "refunds",
      "reverse",
      "rfd_123456789012",
      "--body-file",
      "reversal.json",
      "--idempotency-key",
      "reverse-1",
    ],
    { root, env, fetcher },
  );
  assert.deepEqual(
    requests.map(({ url, init }) => [init.method, url, init.headers["idempotency-key"], init.body]),
    [
      [
        "POST",
        "https://app.commish.sh/api/v1/attributions/claim",
        "claim-1",
        JSON.stringify({ attributionId: "atr_123456789012", customerId: "buyer-42" }),
      ],
      [
        "GET",
        "https://app.commish.sh/api/v1/attributions/claims?programId=prg_123456789012&customerId=buyer%2F42",
        undefined,
        undefined,
      ],
      [
        "POST",
        "https://app.commish.sh/api/v1/refunds/rfd_123456789012/reverse",
        "reverse-1",
        JSON.stringify({ occurredAt: "2026-12-12T09:00:00Z" }),
      ],
    ],
  );
  for (const command of [
    ["attributions", "lookup-claim", "buyer", "--query", "programId=not-a-program"],
    ["refunds", "reverse", "cnv_123456789012", "--body-file", "reversal.json"],
  ])
    await assert.rejects(
      executeApi([...command, "--idempotency-key", "x"], { root, env, fetcher: noRequest }),
    );
  await assert.rejects(
    executeApi(["attributions", "lookup-claim"], { root, env, fetcher: noRequest }),
    /missing_input|<customerId>/,
  );
});
test("a refused body file says why with the same fixed reasons as manage, before any request", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-api-")),
    outside = mkdtempSync(join(tmpdir(), "commish-api-outside-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  writeFileSync(join(outside, "private-fixture.json"), '{"externalId":"private-fixture"}');
  writeFileSync(join(root, "customer.json"), '{"externalId":"private-fixture"}');
  writeFileSync(join(root, "broken.json"), '{"externalId": "private-fixture"');
  writeFileSync(join(root, "binary.json"), Buffer.from([0xff, 0xfe, 0x00]));
  writeFileSync(join(root, "list.json"), '["private-fixture"]');
  mkdirSync(join(root, "folder"));
  symlinkSync(join(outside, "private-fixture.json"), join(root, "linked.json"));
  const attempt = async (path, command = ["customers", "identify"]) => {
    const output = [],
      errors = [];
    const code = await runApiCommand(
      [...command, "--body-file", path, "--idempotency-key", "customer-1"],
      {
        root,
        env,
        fetcher: noRequest,
        out: (value) => output.push(value),
        diagnostic: (value) => errors.push(value),
      },
    );
    assert.deepEqual([code, output, errors.length], [1, [], 1], path);
    assert(!errors[0].includes("private-fixture"), path);
    assert(!errors[0].includes(outside), path);
    return JSON.parse(errors[0]);
  };
  for (const [path, reason] of [
    [join(outside, "private-fixture.json"), "path_not_repository_relative"],
    [join(root, "customer.json"), "path_not_repository_relative"],
    ["../private-fixture.json", "path_not_repository_relative"],
    ["linked.json", "path_not_repository_relative"],
    ["missing.json", "file_missing"],
    ["folder", "file_unreadable"],
    ["binary.json", "file_unreadable"],
    ["broken.json", "invalid_json"],
    ["list.json", "json_object_required"],
  ]) {
    const receipt = await attempt(path);
    assert.deepEqual(Object.keys(receipt), ["version", "status", "code", "reason", "guidance"]);
    assert.deepEqual(
      [receipt.version, receipt.status, receipt.code, receipt.reason],
      [1, "error", "invalid_body_file", reason],
      path,
    );
    assert(receipt.guidance.length > 0 && receipt.guidance.length < 300, path);
  }
  // The generic form and the TEST conversion fixture read the file the same way.
  assert.equal((await attempt("missing.json", ["api", "identifyCustomer"])).reason, "file_missing");
  await assert.rejects(
    executeTest(["conversion", "--body-file", "/etc/hosts", "--idempotency-key", "order-1"], {
      root,
      env,
      fetcher: noRequest,
    }),
    (error) =>
      error.message === "invalid_body_file" &&
      error.detail.reason === "path_not_repository_relative",
  );
  assert.deepEqual(apiHelp().bodyFile, managementHelp().bodyFile);
  assert.deepEqual(apiHelp().bodyFile.errorReasons, [
    "path_not_repository_relative",
    "file_missing",
    "file_unreadable",
    "invalid_json",
    "json_object_required",
  ]);
});
test("invalid response envelopes and oversized bodies fail closed", async () => {
  for (const body of [
    {},
    { data: [], next_cursor: "../x" },
    { data: [], next_cursor: "x".repeat(513) },
  ])
    await assert.rejects(
      executeApi(["customers", "list"], { env, fetcher: async () => response(body) }),
      /invalid_response/,
    );
  await assert.rejects(
    executeApi(["customers", "list"], {
      env,
      fetcher: async () => new Response("x".repeat(1_048_577)),
    }),
    /invalid_response/,
  );
});
test("executable exposes the versioned guide and standard CLI exit behavior", () => {
  const executable = new URL("../packages/sdk/bin/init.mjs", import.meta.url);
  for (const args of [
    ["api", "list", "--json"],
    ["agent", "--json"],
    ["customers", "--help", "--json"],
  ]) {
    const result = spawnSync(process.execPath, [executable.pathname, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
  }
});
