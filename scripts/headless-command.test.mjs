import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeAuth, runAuthCommand } from "../packages/sdk/bin/auth-command.mjs";
import { runDoctorCommand } from "../packages/sdk/bin/doctor-command.mjs";
import { executeKeys, runKeysCommand } from "../packages/sdk/bin/keys-command.mjs";
import { managementClient, tokenHash } from "../packages/sdk/bin/management-client.mjs";
import {
  executeManagement,
  managementHelp,
  runManagementCommand,
} from "../packages/sdk/bin/management-command.mjs";
import { executeTest } from "../packages/sdk/bin/test-command.mjs";

const token = `cm_mgmt_test_${"s".repeat(43)}`;
const env = { COMMISH_MANAGEMENT_TOKEN: token };
const proposal = {
  challengeHash: tokenHash(token),
  workspaceId: "wrk_123456789012",
  applicationId: "app_123456789012",
  mode: "test",
  kind: "session",
  scopes: ["credentials.read", "credentials.write"],
  expiresIn: 600,
};
// The credential file of an application key: the plain names, then the public
// values again under the Next.js adapter's names and the API it calls.
const keyFileLayout = new RegExp(
  `^COMMISH_MODE=test\\nCOMMISH_APPLICATION_ID=(${proposal.applicationId})\\n` +
    "COMMISH_PUBLISHABLE_KEY=(cm_test_pk_[A-Za-z0-9_-]{32})\\n" +
    "COMMISH_SECRET_KEY=cm_test_sk_[A-Za-z0-9_-]{43}\\n" +
    "NEXT_PUBLIC_COMMISH_APPLICATION_ID=\\1\\nNEXT_PUBLIC_COMMISH_PUBLISHABLE_KEY=\\2\\n" +
    "COMMISH_API_URL=https://app\\.commish\\.sh/api/v1\\n$",
);
const grantFor = (input, status = "authorized") => ({
  protocol: "commish-management-v1",
  requestId: input.challengeHash,
  id: `mgt_${input.challengeHash.slice(0, 24)}`,
  pairingCode:
    `${input.challengeHash.slice(0, 4)}-${input.challengeHash.slice(4, 8)}`.toUpperCase(),
  ...Object.fromEntries(Object.entries(input).filter(([key]) => key !== "challengeHash")),
  status,
  requestExpiresAt: "2099-01-01T00:00:00Z",
  expiresAt: status === "pending" ? null : "2099-01-01T01:00:00Z",
});
const respond = (data) => Response.json({ data });
const envelope = (operation, result, patch = {}) =>
  respond({
    protocol: "commish-management-v1",
    operation,
    workspaceId: proposal.workspaceId,
    applicationId: proposal.applicationId,
    mode: "test",
    result,
    ...patch,
  });
const noRequest = () => assert.fail("Unexpected network access");
function directory(t) {
  const root = mkdtempSync(join(tmpdir(), "commish-headless-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("new commands and their schemas are discoverable by the installed entry point without network", () => {
  for (const args of [
    ["auth", "--help"],
    ["manage", "list"],
    ["manage", "schema", "terms.create"],
    ["keys", "--help"],
    ["doctor", "--help"],
    ["test", "--help"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [new URL("../packages/sdk/bin/init.mjs", import.meta.url).pathname, ...args, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
  }
});
test("authorization persists privately before begin, sends only the hash, and resumes the same request", async (t) => {
  const root = directory(t),
    notices = [];
  let input,
    rawToken,
    calls = 0;
  const fetcher = async (_url, init) => {
    calls++;
    input = JSON.parse(init.body);
    const file = `.commish/management/${input.challengeHash.slice(0, 24)}/authorization.json`;
    const saved = JSON.parse(readFileSync(join(root, file)));
    rawToken = saved.token;
    assert.equal(tokenHash(rawToken), input.challengeHash);
    assert(!init.body.includes(rawToken));
    assert.equal(statSync(join(root, file)).mode & 0o777, 0o600);
    return respond(grantFor(input, "pending"));
  };
  const result = await executeAuth(
    [
      "login",
      "--workspace",
      proposal.workspaceId,
      "--application",
      proposal.applicationId,
      "--scopes",
      "diagnostics.read",
      "--automation",
      "--wait",
      "0",
    ],
    { root, env: {}, fetcher, notify: (value) => notices.push(value) },
  );
  assert.equal(result.status, "pending");
  assert.equal(notices.length, 1);
  assert.equal(calls, 1);
  assert(!JSON.stringify([result, notices]).includes(rawToken));
  const resumed = await executeAuth(
    ["login", "--auth-file", result.authorizationFile, "--wait", "0"],
    { root, env: {}, fetcher },
  );
  assert.equal(resumed.grant.requestId, result.grant.requestId);
  await assert.rejects(
    executeAuth(
      [
        "login",
        "--auth-file",
        result.authorizationFile,
        "--management-url",
        "https://other.example/api/management/v1",
      ],
      { root, env: {}, fetcher: noRequest },
    ),
    /authorization_context_mismatch/,
  );
});
test("onboarding requests Test writes for a day and refuses anything wider before network", async (t) => {
  const root = directory(t);
  const scopes = "programs.write,destinations.write,diagnostics.read";
  let sent;
  const fetcher = async (_url, init) => {
    sent = JSON.parse(init.body);
    return respond(grantFor(sent, "pending"));
  };
  const result = await executeAuth(
    [
      "login",
      "--workspace",
      proposal.workspaceId,
      "--workspace-scope",
      "--scopes",
      scopes,
      "--onboarding",
      "--wait",
      "0",
    ],
    { root, env: {}, fetcher, notify: () => {} },
  );
  assert.equal(result.status, "pending");
  assert.equal(result.grant.kind, "onboarding");
  assert.deepEqual(
    {
      kind: sent.kind,
      mode: sent.mode,
      expiresIn: sent.expiresIn,
      applicationId: sent.applicationId,
    },
    { kind: "onboarding", mode: "test", expiresIn: 86400, applicationId: null },
  );
  for (const args of [
    ["--scopes", scopes, "--onboarding", "--automation"],
    ["--scopes", scopes, "--onboarding", "--mode", "live"],
    ["--scopes", scopes, "--onboarding", "--expires-in", "86401"],
    ["--scopes", "programs.write,invitations.write", "--onboarding"],
  ])
    await assert.rejects(
      executeAuth(["login", "--workspace", proposal.workspaceId, "--workspace-scope", ...args], {
        root,
        env: {},
        fetcher: noRequest,
      }),
      /invalid_arguments/,
    );
  // A server receipt that widens onboarding is never accepted.
  for (const change of [{ mode: "live" }, { expiresIn: 86401 }, { scopes: ["invitations.write"] }])
    await assert.rejects(
      executeAuth(
        [
          "login",
          "--workspace",
          proposal.workspaceId,
          "--workspace-scope",
          "--scopes",
          scopes,
          "--onboarding",
          "--wait",
          "0",
        ],
        {
          root: directory(t),
          env: {},
          fetcher: async (_url, init) =>
            respond({ ...grantFor(JSON.parse(init.body), "pending"), ...change }),
        },
      ),
      /invalid_response|authorization_context_mismatch/,
    );
});
test("read-only automation holds reports for the workspace and pages through them", async (t) => {
  const root = directory(t);
  const login = await executeAuth(
    [
      "login",
      "--workspace",
      proposal.workspaceId,
      "--workspace-scope",
      "--scopes",
      "reports.read",
      "--automation",
      "--expires-in",
      "2592000",
      "--mode",
      "live",
    ],
    {
      root,
      env: {},
      fetcher: async (_url, init) => respond(grantFor(JSON.parse(init.body))),
    },
  );
  assert.deepEqual(login.grant.scopes, ["reports.read"]);
  assert.equal(login.grant.applicationId, null);
  const seen = [];
  const read = (args, result) =>
    executeManagement([...args, "--mode", "live", "--auth-file", login.authorizationFile], {
      root,
      env: {},
      fetcher: async (url) => {
        seen.push(`${new URL(url).pathname.split("/").at(-1)}${new URL(url).search}`);
        return envelope(args[0], result(seen.length), { applicationId: null, mode: "live" });
      },
    });
  const statement = await read(["statement.list", "--limit", "1", "--all"], (call) => ({
    items: [{ commissionId: `com_${call}` }],
    nextCursor: call === 1 ? "1766397600123456_com_1" : null,
  }));
  assert.deepEqual(statement.data, [{ commissionId: "com_1" }, { commissionId: "com_2" }]);
  assert.equal(statement.complete, true);
  await read(
    ["activity.get", "--query", "days=90", "--query", "creatorId=cr_123456789012"],
    () => ({ days: 90 }),
  );
  assert.deepEqual(seen, [
    "statement.list?limit=1",
    "statement.list?limit=1&cursor=1766397600123456_com_1",
    "activity.get?days=90&creatorId=cr_123456789012",
  ]);
  await assert.rejects(
    read(["activity.get", "--query", "days=31"], () => assert.fail("Unexpected request")),
    /invalid_arguments/,
  );
});
test("automation writes, implicit LIVE and app-scoped workspace webhooks and reports fail before network", async (t) => {
  const root = directory(t);
  for (const args of [
    ["--automation", "--scopes", "credentials.write"],
    ["--scopes", "webhooks.read"],
    ["--scopes", "reports.read"],
  ])
    await assert.rejects(
      executeAuth(
        [
          "login",
          "--workspace",
          proposal.workspaceId,
          "--application",
          proposal.applicationId,
          ...args,
        ],
        { root, env: {}, fetcher: noRequest },
      ),
      /invalid_arguments/,
    );
  assert.throws(
    () =>
      managementClient({ env: { COMMISH_MANAGEMENT_TOKEN: token.replace("_test_", "_live_") } }),
    /key_mode_mismatch/,
  );
});
test("revoking an already denied request confirms authority is removed", async () => {
  const output = [];
  const code = await runAuthCommand(["revoke"], {
    env,
    out: (value) => output.push(JSON.parse(value)),
    diagnostic: noRequest,
    fetcher: async (_url, init) => {
      assert.equal(init.method, "DELETE");
      return respond(grantFor(proposal, "denied"));
    },
  });
  assert.equal(code, 0);
  assert.equal(output[0].status, "revoked");
  assert.equal(output[0].grant.status, "denied");
});
test("management calls preserve bounded pagination and reject wrong mode or repeated cursors", async () => {
  let calls = 0;
  const result = await executeManagement(
    ["programs.list", "--all", "--max-pages", "2", "--application", proposal.applicationId],
    {
      env,
      fetcher: async (url) => {
        calls++;
        assert.equal(new URL(url).searchParams.get("applicationId"), proposal.applicationId);
        return envelope("programs.list", { items: [{ id: calls }], nextCursor: `cursor${calls}` });
      },
    },
  );
  assert.equal(result.pages, 2);
  assert.equal(result.complete, false);
  assert.equal(result.data.length, 2);
  await assert.rejects(
    executeManagement(["programs.list"], {
      env,
      fetcher: async () =>
        envelope("programs.list", { items: [], nextCursor: null }, { mode: "live" }),
    }),
    /invalid_response/,
  );
  await assert.rejects(
    executeManagement(["programs.list", "--all", "--cursor", "same"], {
      env,
      fetcher: async () => envelope("programs.list", { items: [], nextCursor: "same" }),
    }),
    /invalid_response/,
  );
  await assert.rejects(
    executeManagement(["programs.activate"], { env, fetcher: noRequest }),
    /mutation_input_required/,
  );
  await assert.rejects(
    executeManagement(["programs.list", "--query", "actorId=untrusted"], {
      env,
      fetcher: noRequest,
    }),
    /invalid_arguments/,
  );
});
test("manage runs products.list from the catalog and names a missing Stripe connection", async () => {
  const pages = [
    { items: [{ id: "prod_a", name: "Pro", active: true, prices: [], pricesTruncated: false }] },
    { items: [{ id: "prod_b", name: "Team", active: true, prices: [], pricesTruncated: false }] },
  ];
  const seen = [];
  const result = await executeManagement(
    ["products.list", "--limit", "1", "--query", "active=true", "--all"],
    {
      env,
      fetcher: async (url, init) => {
        const query = new URL(url).searchParams;
        assert.equal(init.method, "GET");
        assert.equal(new URL(url).pathname, "/api/management/v1/products.list");
        seen.push(Object.fromEntries(query));
        const page = pages[seen.length - 1];
        return envelope("products.list", {
          ...page,
          nextCursor: seen.length < pages.length ? page.items[0].id : null,
        });
      },
    },
  );
  assert.deepEqual(seen, [
    { limit: "1", active: "true" },
    { limit: "1", active: "true", cursor: "prod_a" },
  ]);
  assert.deepEqual(
    [result.complete, result.pages, result.data.map((item) => item.id)],
    [true, 2, ["prod_a", "prod_b"]],
  );
  // The server allows ten calls a minute: a bounded run returns its pages and where to resume.
  const bounded = await executeManagement(["products.list", "--all", "--max-pages", "1"], {
    env,
    fetcher: async () => envelope("products.list", { ...pages[0], nextCursor: "prod_a" }),
  });
  assert.deepEqual(
    [bounded.complete, bounded.nextCursor, bounded.data.length],
    [false, "prod_a", 1],
  );
  // An unbounded run that reaches the limit fails whole, as any failed later page does.
  let requests = 0;
  await assert.rejects(
    executeManagement(["products.list", "--all"], {
      env,
      fetcher: async () =>
        ++requests < 11
          ? envelope("products.list", { ...pages[0], nextCursor: `prod_${requests}` })
          : Response.json(
              { error: { code: "rate_limited" } },
              { status: 429, headers: { "retry-after": "60" } },
            ),
    }),
    (error) =>
      error.message === "rate_limited" && error.detail.retryAfter === 60 && requests === 11,
  );
  // The server caps a page at 20 products and the filter at Stripe's two values.
  for (const args of [
    ["--limit", "21"],
    ["--query", "stripeAccountId=acct_123"],
  ])
    await assert.rejects(
      executeManagement(["products.list", ...args], { env, fetcher: noRequest }),
      /invalid_arguments/,
    );
  await assert.rejects(
    executeManagement(["products.list"], {
      env,
      fetcher: async () =>
        Response.json({ error: { code: "stripe_connection_required" } }, { status: 409 }),
    }),
    (error) => error.message === "stripe_connection_required" && error.detail.httpStatus === 409,
  );
});
test("a refused body file says why with fixed reasons, before any request and without echoing it", async (t) => {
  const root = directory(t),
    outside = directory(t),
    body = {
      programId: "prg_123456789012",
      termVersion: 1,
      expectedCurrentTermVersion: null,
      expectedCurrentStatus: "draft",
    };
  writeFileSync(join(outside, "private-fixture.json"), JSON.stringify(body));
  writeFileSync(join(root, "activate.json"), JSON.stringify(body));
  writeFileSync(join(root, "broken.json"), '{"programId": "private-fixture"');
  writeFileSync(join(root, "binary.json"), Buffer.from([0xff, 0xfe, 0x00]));
  writeFileSync(join(root, "large.json"), " ".repeat(1_048_577));
  mkdirSync(join(root, "folder"));
  symlinkSync(join(outside, "private-fixture.json"), join(root, "linked.json"));
  for (const [name, content] of [
    ["list.json", "[]"],
    ["text.json", '"private-fixture"'],
    ["null.json", "null"],
  ])
    writeFileSync(join(root, name), content);
  const attempt = async (path) => {
    const output = [],
      errors = [];
    const code = await runManagementCommand(["programs.activate", "--body-file", path], {
      root,
      env,
      fetcher: noRequest,
      out: (value) => output.push(value),
      diagnostic: (value) => errors.push(value),
    });
    assert.deepEqual([code, output, errors.length], [1, [], 1], path);
    assert(!errors[0].includes("private-fixture"), path);
    assert(!errors[0].includes(outside), path);
    return JSON.parse(errors[0]);
  };
  for (const [path, reason] of [
    [join(outside, "private-fixture.json"), "path_not_repository_relative"],
    [join(root, "activate.json"), "path_not_repository_relative"],
    ["../private-fixture.json", "path_not_repository_relative"],
    ["folder/../../private-fixture.json", "path_not_repository_relative"],
    ["linked.json", "path_not_repository_relative"],
    ["missing.json", "file_missing"],
    ["folder/missing.json", "file_missing"],
    ["folder", "file_unreadable"],
    ["binary.json", "file_unreadable"],
    ["large.json", "file_unreadable"],
    ["broken.json", "invalid_json"],
    ["list.json", "json_object_required"],
    ["text.json", "json_object_required"],
    ["null.json", "json_object_required"],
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
  assert.match(
    (await attempt("/etc/hosts")).guidance,
    /relative path inside the current repository/,
  );
  assert.deepEqual(managementHelp().bodyFile.errorReasons, [
    "path_not_repository_relative",
    "file_missing",
    "file_unreadable",
    "invalid_json",
    "json_object_required",
  ]);
  // The same file by its repository-relative path is read and sent unchanged.
  const requests = [];
  const result = await executeManagement(["programs.activate", "--body-file", "activate.json"], {
    root,
    env,
    fetcher: async (url, init) => {
      if (url.endsWith("/grants"))
        return respond(grantFor({ ...proposal, scopes: ["programs.write"] }));
      requests.push(JSON.parse(init.body));
      return envelope("programs.activate", { program: { id: body.programId, status: "active" } });
    },
  });
  assert.deepEqual(requests, [body]);
  assert.equal(result.status, "ok");
});
test("manage sends destinations.set_primary from the catalog under destinations.write", async (t) => {
  const root = directory(t);
  const body = { applicationId: proposal.applicationId, originId: "org_123456789012" };
  writeFileSync(join(root, "primary.json"), JSON.stringify(body));
  // Listed and described offline, like every other operation.
  const schema = await executeManagement(["schema", "destinations.set_primary"], {
    env,
    fetcher: noRequest,
  });
  assert.deepEqual(schema.data.input.required, ["applicationId", "originId"]);
  const requests = [];
  const result = await executeManagement(
    ["destinations.set_primary", "--body-file", "primary.json"],
    {
      root,
      env,
      fetcher: async (url, init) => {
        if (url.endsWith("/grants"))
          return respond(grantFor({ ...proposal, scopes: ["destinations.write"] }));
        assert.equal(init.method, "POST");
        assert.equal(new URL(url).pathname, "/api/management/v1/destinations.set_primary");
        requests.push(JSON.parse(init.body));
        return envelope("destinations.set_primary", {
          origin: { id: body.originId, primary: true },
        });
      },
    },
  );
  assert.deepEqual(requests, [body]);
  assert.equal(result.status, "ok");
});
test("credentials retain exact private material across a lost response; changed business choices never issue another key", async (t) => {
  const root = directory(t),
    requests = [],
    output = [],
    errors = [];
  let lost = true;
  const args = [
    "create",
    "--application",
    proposal.applicationId,
    "--label",
    "CI key",
    "--idempotency-key",
    "fixture-credential-1",
  ];
  const fetcher = async (url, init) => {
    if (url.endsWith("/grants")) return respond(grantFor(proposal));
    const input = JSON.parse(init.body);
    requests.push(input);
    assert(!init.body.includes("cm_test_sk_"));
    if (lost) {
      lost = false;
      throw new Error("untrusted provider detail");
    }
    return envelope("credentials.create", {
      apiKey: {
        id: "key_123456789012",
        mode: "test",
        applicationId: input.applicationId,
        publishableKey: input.publishableKey,
        revokedAt: null,
      },
      replayed: true,
    });
  };
  assert.equal(
    await runKeysCommand(args, {
      root,
      env,
      fetcher,
      out: (x) => output.push(x),
      diagnostic: (x) => errors.push(x),
    }),
    1,
  );
  assert.equal(output.length, 0);
  assert(!errors.join().includes("untrusted"));
  const result = await executeKeys(args, { root, env, fetcher });
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(statSync(join(root, result.credentialFile)).mode & 0o777, 0o600);
  assert(!JSON.stringify(result).includes("cm_test_sk_"));
  // An application key's file also carries the names the Next.js adapter reads.
  assert.match(readFileSync(join(root, result.credentialFile), "utf8"), keyFileLayout);
  const changed = args.map((value) => (value === "CI key" ? "Different intent" : value));
  await assert.rejects(executeKeys(changed, { root, env, fetcher }), /credential_intent_conflict/);
  assert.equal(requests.length, 2);
});
test("a key retry keeps the shorter credential file an earlier CLI wrote, and no other content", async (t) => {
  const root = directory(t);
  const args = [
    "create",
    "--application",
    proposal.applicationId,
    "--label",
    "CI key",
    "--idempotency-key",
    "fixture-credential-2",
  ];
  const fetcher = async (url, init) => {
    if (url.endsWith("/grants")) return respond(grantFor(proposal));
    const input = JSON.parse(init.body);
    return envelope("credentials.create", {
      apiKey: {
        id: "key_123456789012",
        mode: "test",
        applicationId: input.applicationId,
        publishableKey: input.publishableKey,
        revokedAt: null,
      },
      replayed: true,
    });
  };
  const { credentialFile } = await executeKeys(args, { root, env, fetcher });
  const path = join(root, credentialFile),
    full = readFileSync(path, "utf8"),
    earlier = full.split("\n").slice(0, 4).join("\n") + "\n";
  assert.match(full, keyFileLayout);
  assert.match(earlier, /^COMMISH_MODE=test\n(?:[A-Z_]+=[^\n]+\n){2}COMMISH_SECRET_KEY=[^\n]+\n$/);
  writeFileSync(path, earlier, { mode: 0o600 });
  assert.equal((await executeKeys(args, { root, env, fetcher })).credentialFile, credentialFile);
  assert.equal(readFileSync(path, "utf8"), earlier);
  writeFileSync(path, earlier + "EXTRA=1\n", { mode: 0o600 });
  await assert.rejects(executeKeys(args, { root, env, fetcher }), /setup_file_conflict/);
});
test("rotation preflights the explicit application context before changing authority", async () => {
  const fetcher = async (url) =>
    url.endsWith("/grants")
      ? respond(grantFor(proposal))
      : envelope("credentials.list", {
          items: [{ id: "key_123456789012", applicationId: "app_other123456789", mode: "test" }],
          nextCursor: null,
        });
  await assert.rejects(
    executeKeys(
      [
        "rotate",
        "--application",
        proposal.applicationId,
        "--key",
        "key_123456789012",
        "--label",
        "Rotated",
        "--idempotency-key",
        "fixture-rotation",
      ],
      { env, fetcher },
    ),
    /credential_context_mismatch/,
  );
});
test("webhook signing material uses a bound binary response and a private output file", async (t) => {
  const root = directory(t),
    input = { endpointId: "whe_123456789012", idempotencyKey: "fixture-webhook" };
  writeFileSync(join(root, "webhook.json"), JSON.stringify(input));
  const grant = grantFor({ ...proposal, applicationId: null, scopes: ["webhooks.write"] });
  const fetcher = async (url) =>
    url.endsWith("/grants")
      ? respond(grant)
      : new Response(`whsec_${"w".repeat(43)}`, {
          headers: {
            "content-type": "application/octet-stream",
            "x-commish-workspace-id": proposal.workspaceId,
            "x-commish-mode": "test",
            "x-commish-webhook-id": input.endpointId,
            "x-commish-management-id": grant.id,
          },
        });
  const args = ["webhooks.secret", "--body-file", "webhook.json"];
  await assert.rejects(
    executeManagement([...args, "--output-file", "public.env"], { root, env, fetcher: noRequest }),
    /unsafe_file_path/,
  );
  const result = await executeManagement([...args, "--output-file", ".commish/webhook.env"], {
    root,
    env,
    fetcher,
  });
  assert.equal(statSync(join(root, result.secretFile)).mode & 0o777, 0o600);
  assert(!JSON.stringify(result).includes("whsec_"));
});
test("doctor preserves unmet conditions and uses a non-success exit for incomplete evidence", async () => {
  const stdout = [];
  const code = await runDoctorCommand(["--program", "prg_123456789012"], {
    env,
    out: (x) => stdout.push(x),
    fetcher: async () =>
      envelope("diagnostics.get", {
        report: {
          version: 1,
          programId: "prg_123456789012",
          mode: "test",
          status: "incomplete",
          integrationVerified: false,
          unmetConditions: [{ code: "commission_observed" }],
        },
      }),
  });
  assert.equal(code, 2);
  assert.equal(JSON.parse(stdout[0]).integrationVerified, false);
});
test("TEST helpers forbid LIVE and remote receivers; webhook signatures match the exact body", async () => {
  await assert.rejects(
    executeTest(["conversion", "--mode", "live"], { env: {}, fetcher: noRequest }),
    /test_mode_required/,
  );
  await assert.rejects(
    executeTest(["webhook", "--url", "https://remote.example/hook"], {
      env: {},
      fetcher: noRequest,
    }),
    /loopback_url_required/,
  );
  const secret = `whsec_${"w".repeat(43)}`;
  const result = await executeTest(["webhook", "--url", "http://127.0.0.1:3000/hook"], {
    env: { COMMISH_WEBHOOK_SIGNING_SECRET: secret },
    fetcher: async (_url, init) => {
      const [timestamp, signature] = init.headers["commish-signature"]
        .split(",")
        .map((part) => part.split("=")[1]);
      assert.equal(
        signature,
        createHmac("sha256", secret).update(`${timestamp}.${init.body}`).digest("hex"),
      );
      assert.equal(JSON.parse(init.body).mode, "test");
      return new Response("do not echo receiver data", { status: 200 });
    },
  });
  assert.equal(result.synthetic, true);
  assert.equal(result.integrationVerified, false);
  assert(!JSON.stringify(result).includes(secret));
});

test("rehearsal creates the owner's Test partnership with a management grant and names human steps", async () => {
  const env = { COMMISH_MANAGEMENT_TOKEN: token };
  const partnership = {
    membershipId: "mbr_123456789012",
    workspaceId: proposal.workspaceId,
    programId: "prg_123456789012",
    programSlug: "pixel-partners",
    creatorId: "cr_123456789012",
    creatorHandle: "pixelcraft-test",
    status: "active",
    activatedAt: "2026-11-12T12:00:00.000Z",
    replayed: false,
    referralUrl: "https://commish.sh/p/test/pixel-partners/pixelcraft-test",
  };
  let sent;
  const result = await executeTest(
    ["rehearsal", "--program", "prg_123456789012", "--handle", "pixelcraft-test"],
    {
      env,
      fetcher: async (url, init) => {
        sent = { url, body: JSON.parse(init.body) };
        return envelope("programs.rehearse", partnership);
      },
    },
  );
  assert.equal(sent.url, "https://app.commish.sh/api/management/v1/programs.rehearse");
  assert.deepEqual(sent.body, { programId: "prg_123456789012", handle: "pixelcraft-test" });
  assert.equal(result.status, "ok");
  assert.equal(result.data.referralUrl, partnership.referralUrl);
  assert.deepEqual(result.data, partnership);
  assert.equal(result.integrationVerified, false);
  assert(!JSON.stringify(result).includes(token));
  // Only validated fields are printed, even if the server adds one carrying the bearer.
  const extra = await executeTest(["rehearsal", "--program", "prg_123456789012"], {
    env,
    fetcher: async (_url, init) =>
      envelope("programs.rehearse", {
        ...partnership,
        debugAuthorization: init.headers.authorization,
      }),
  });
  assert.deepEqual(extra.data, partnership);
  assert(!JSON.stringify(extra).includes(token));
  const refused = (code, status) => async () => Response.json({ error: { code } }, { status });
  const role = await executeTest(["rehearsal", "--program", "prg_123456789012"], {
    env,
    fetcher: refused("creator_role_required", 403),
  });
  assert.deepEqual(
    [role.status, role.code, role.humanAction, role.url],
    [
      "action_required",
      "creator_role_required",
      "add_creator_role",
      "https://app.commish.sh/account/roles?role=creator",
    ],
  );
  const handle = await executeTest(["rehearsal", "--program", "prg_123456789012"], {
    env,
    fetcher: refused("creator_handle_required", 422),
  });
  assert.equal(handle.humanAction, "choose_creator_handle");
  const taken = await executeTest(["rehearsal", "--program", "prg_123456789012"], {
    env,
    fetcher: refused("creator_handle_unavailable", 409),
  });
  assert.deepEqual(
    [taken.status, taken.code, taken.humanAction],
    ["action_required", "creator_handle_unavailable", "choose_creator_handle"],
  );
  assert.equal(
    (
      await executeTest(["rehearsal", "--program", "prg_123456789012"], {
        env,
        fetcher: refused("program_not_active", 409),
      })
    ).code,
    "program_not_active",
  );
  // Anything else stays an error, and a tampered receipt is refused.
  await assert.rejects(
    executeTest(["rehearsal", "--program", "prg_123456789012"], {
      env,
      fetcher: refused("scope_denied", 403),
    }),
    /scope_denied/,
  );
  for (const patch of [
    { referralUrl: "http://attacker.example/p/test/x/y" },
    { referralUrl: "https://commish.sh/p/test/other-program/pixelcraft-test" },
    { referralUrl: "https://commish.sh/p/test/pixel-partners/pixelcraft-test?next=/x" },
    { workspaceId: "wrk_other123456789" },
    { programId: "prg_other1234567" },
    { status: "pending" },
  ])
    await assert.rejects(
      executeTest(["rehearsal", "--program", "prg_123456789012"], {
        env,
        fetcher: async () => envelope("programs.rehearse", { ...partnership, ...patch }),
      }),
      /invalid_response/,
    );
  for (const args of [
    ["rehearsal", "--program", "private-fixture"],
    ["rehearsal", "--program", "prg_123456789012", "--handle", "No"],
    ["rehearsal", "--program", "prg_123456789012", "--url", "http://127.0.0.1:1/hook"],
    ["fixture", "--program", "prg_123456789012", "--handle", "pixelcraft-test"],
  ])
    await assert.rejects(executeTest(args, { env, fetcher: noRequest }), /invalid_arguments/);
  await assert.rejects(
    executeTest(["rehearsal", "--program", "prg_123456789012", "--mode", "live"], {
      env,
      fetcher: noRequest,
    }),
    /test_mode_required/,
  );
});

test("login keeps waiting through gateway errors and names its authorization file on failure", async (t) => {
  const root = directory(t),
    notices = [];
  let input,
    calls = 0;
  const answers = [
    () => new Response("<html>Bad gateway</html>", { status: 502 }),
    () =>
      Response.json(
        { error: { code: "rate_limited" } },
        { status: 429, headers: { "retry-after": "1" } },
      ),
    () => respond(grantFor(input, "authorized")),
  ];
  const fetcher = async (_url, init) => {
    if (init.method === "POST") {
      input = JSON.parse(init.body);
      return respond(grantFor(input, "pending"));
    }
    return answers[calls++]();
  };
  const result = await executeAuth(
    [
      "login",
      "--workspace",
      proposal.workspaceId,
      "--application",
      proposal.applicationId,
      "--scopes",
      "diagnostics.read",
      "--wait",
      "30",
    ],
    { root, env: {}, fetcher, wait: async () => {}, notify: (value) => notices.push(value) },
  );
  assert.equal(result.status, "authorized");
  assert.equal(calls, 3);
  assert.deepEqual(
    notices.map(({ status, code }) => [status, code]),
    [
      ["authorization_required", undefined],
      ["waiting", "request_failed"],
      ["waiting", "rate_limited"],
    ],
  );
  assert(notices.every((notice) => notice.authorizationFile === result.authorizationFile));
  const denied = async (_url, init) =>
    init.method === "POST"
      ? respond(grantFor(JSON.parse(init.body), "pending"))
      : Response.json({ error: { code: "forbidden" } }, { status: 403 });
  await assert.rejects(
    executeAuth(
      [
        "login",
        "--workspace",
        proposal.workspaceId,
        "--application",
        proposal.applicationId,
        "--scopes",
        "diagnostics.read",
        "--wait",
        "30",
      ],
      { root: directory(t), env: {}, fetcher: denied, wait: async () => {} },
    ),
    (error) =>
      error.message === "forbidden" &&
      /^\.commish\/management\/[a-f0-9]{24}\/authorization\.json$/.test(
        error.detail.authorizationFile,
      ),
  );
  const output = [],
    diagnostics = [],
    controller = new AbortController();
  const interrupted = async (_url, init) => {
    if (init.method === "POST") return respond(grantFor(JSON.parse(init.body), "pending"));
    controller.abort();
    throw new Error("private transport detail");
  };
  assert.equal(
    await runAuthCommand(
      [
        "login",
        "--workspace",
        proposal.workspaceId,
        "--application",
        proposal.applicationId,
        "--scopes",
        "diagnostics.read",
        "--wait",
        "30",
      ],
      {
        root: directory(t),
        env: {},
        fetcher: interrupted,
        wait: async () => {},
        signal: controller.signal,
        out: (value) => output.push(value),
        diagnostic: (value) => diagnostics.push(value),
      },
    ),
    130,
  );
  const receipt = JSON.parse(diagnostics.pop());
  assert.equal(receipt.code, "interrupted");
  assert.match(receipt.authorizationFile, /authorization\.json$/);
  assert(!JSON.stringify([output, diagnostics]).includes("private transport detail"));
});
