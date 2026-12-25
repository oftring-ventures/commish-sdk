import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CliError } from "../packages/sdk/bin/cli-http.mjs";
import { tokenHash } from "../packages/sdk/bin/management-client.mjs";
import {
  heldRevenueCatValue,
  setRevenueCatValue,
  setupApp,
} from "../packages/sdk/bin/setup-app.mjs";
import { parseSetupArguments } from "../packages/sdk/bin/setup-arguments.mjs";
import { runSetupCommand } from "../packages/sdk/bin/setup-command.mjs";
import { appStoreId, parseSetupConfig } from "../packages/sdk/bin/setup-config.mjs";
import {
  proposeSetupOnboarding,
  setupAppOnboardingScopes,
  setupOnboardingScopes,
} from "../packages/sdk/bin/setup-onboarding.mjs";
import { planSetup } from "../packages/sdk/bin/setup-plan.mjs";
import { openSetupProgress, setupFingerprint } from "../packages/sdk/bin/setup-progress.mjs";
import { provisionSetup } from "../packages/sdk/bin/setup-provisioning.mjs";
import { runSetup } from "../packages/sdk/bin/setup-workflow.mjs";
import { executeStatus, runStatusCommand } from "../packages/sdk/bin/status-command.mjs";
import { executeTest } from "../packages/sdk/bin/test-command.mjs";

const workspaceId = "wrk_123456789012",
  applicationId = "app_123456789012",
  programId = "prg_123456789012",
  address = "https://apps.apple.com/us/app/fernway/id6446901234",
  appKey = `cm_app_${"k".repeat(43)}`,
  webhookUrl = "https://app.commish.sh/api/webhooks/revenuecat/rcc_123456789012";
const input = {
  version: 1,
  application: { name: "Fernway" },
  app: { address },
  program: { name: "Fernway", slug: "fernway", category: "Education" },
  terms: {
    commission: { type: "percentage", basisPoints: 2000 },
    recurrence: { kind: "fixed_months", months: 12 },
    perSaleCap: null,
    disclosureText: "I earn a commission.",
  },
  participantConsent: "commish_hosted",
};
const config = parseSetupConfig(input).config;
// The real journal, so a step it doesn't know fails here too.
const journal = (root) => openSetupProgress(root, input);
const directory = (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-app-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
// The server's side of the six operations, as far as setup depends on it.
function server({ value = null, listing = null, answer = (_, next) => next() } = {}) {
  const requests = [],
    state = { value, listing, checkoutKind: null, reachedAt: null, appKey: null, keysMade: 0 };
  const connection = () =>
    state.value && {
      id: "rcc_123456789012",
      address: webhookUrl,
      valueNumber: state.value.number,
      valueSetAt: "2026-12-29T12:00:00.000Z",
      reachedAt: state.reachedAt,
      lastDeliveryAt: state.reachedAt,
    };
  const operations = {
    "diagnostics.get": () => ({
      report: {
        version: 1,
        mode: "test",
        programId,
        status: "incomplete",
        integrationVerified: false,
        unmetConditions: [],
      },
      ...(state.checkoutKind ? { app: { listing: state.listing } } : {}),
    }),
    "applications.set_checkout": ({ checkoutKind }) => {
      state.checkoutKind = checkoutKind;
      return { checkoutKind };
    },
    "applications.set_app": () => {
      state.listing = {
        store: "app_store",
        storeAppId: "6446901234",
        bundleId: "com.fernway.app",
        name: "Fernway",
      };
      return { app: state.listing };
    },
    // One key a product: asked again, the server answers with the one it made.
    "app_keys.create": () => {
      if (!state.appKey) state.keysMade += 1;
      state.appKey ??= { key: appKey, createdAt: "2026-12-29T12:00:00.000Z" };
      return { appKey: state.appKey };
    },
    "revenuecat.get": () => ({ connection: connection() }),
    "revenuecat.set_value": ({ valueHash, replaces }) => {
      if (state.value?.hash !== valueHash) {
        if ((state.value?.number ?? null) !== replaces) throw new Error("revenuecat_value_changed");
        state.value = { hash: valueHash, number: (replaces ?? 0) + 1 };
        state.reachedAt = null;
      }
      return { connection: connection() };
    },
  };
  const call = async (operation, body = {}) => {
    requests.push([operation, body]);
    return answer(operation, () => operations[operation](body), requests);
  };
  return {
    requests,
    state,
    call,
    // Commands reach it through a management client.
    client: () => ({ mode: "test", call: async (...args) => ({ data: await call(...args) }) }),
    names: () => requests.map(([name]) => name),
  };
}
const held = (root, number) =>
  readFileSync(join(root, `.commish/revenuecat/${workspaceId}-${number}.txt`), "utf8");

test("an app stands in for the website and Stripe, in Test alone", () => {
  assert.equal(config.mode, "test");
  assert.deepEqual(config.app, { address });
  assert.deepEqual(config.program.eligibleStripeProductIds, []);
  assert.equal(config.webhook, null);
  for (const absent of ["destination", "stripe"]) assert(!Object.hasOwn(config, absent));
  for (const [change, field] of [
    [{ mode: "live" }, "mode"],
    [{ stripe: "later" }, "stripe"],
    [{ destination: { origin: "https://fernway.app", proofFile: "a.txt" } }, "destination"],
    [{ app: { address, bundleId: "x" } }, "app"],
    [{ app: { address: "https://play.google.com/store/apps/details?id=x" } }, "app.address"],
    [
      { program: { ...input.program, eligibleStripeProductIds: ["prod_x"] } },
      "program.eligibleStripeProductIds",
    ],
    [{ program: { ...input.program, eligibleStripeProductIds: null } }, "program"],
  ])
    assert.deepEqual(parseSetupConfig({ ...input, ...change }), {
      kind: "invalid_config",
      fields: [field],
      inApp: true,
    });
  assert.deepEqual(parseSetupConfig({ ...input, app: {} }), {
    kind: "input_required",
    fields: ["app.address"],
    inApp: true,
  });
});

test("the App Store ID is read from the ways people copy an address, and from no other", () => {
  for (const good of [
    address,
    "apps.apple.com/app/id6446901234",
    "https://itunes.apple.com/de/app/fernway/id6446901234?mt=8",
    `${address}?l=de#reviews`,
    "https://apps.apple.com/us/app/fernway/id006446901234/",
  ])
    assert.equal(appStoreId(good), "6446901234", good);
  for (const bad of [
    "https://apps.apple.com.example/app/id6446901234",
    "https://example.com/?u=https://apps.apple.com/app/id6446901234",
    "http://apps.apple.com/app/id6446901234",
    "https://apps.apple.com/us/developer/id6446901234",
    "6446901234",
    `${address}\n`,
    null,
  ])
    assert.equal(appStoreId(bad), null, String(bad));
});

test("a corrected address goes on with the same setup, and other choices don't", () => {
  const fingerprint = (value) => setupFingerprint(value).fingerprint;
  const other = { ...input, app: { address: "https://apps.apple.com/app/id1" } };
  assert.equal(fingerprint(input), fingerprint(other));
  assert.notEqual(fingerprint(input), fingerprint({ ...input, application: { name: "Fern" } }));
});

test("the flags reach the configuration, and those that can't apply are named", (t) => {
  const root = directory(t),
    { app: _, ...rest } = input;
  writeFileSync(join(root, "commish.setup.json"), JSON.stringify(rest));
  const parsed = parseSetupArguments(root, ["--app-address", address, "--new-revenuecat-value"]);
  assert.equal(parsed.config.app.address, address);
  assert.equal(parsed.options.newRevenueCatValue, true);
  assert.deepEqual(
    parseSetupArguments(root, ["--app-address", address, "--no-onboarding"]).fields,
    ["--no-onboarding"],
  );
  const website = {
    ...rest,
    destination: { origin: "https://fernway.app", proofFile: "public/a.txt" },
    program: { ...input.program, eligibleStripeProductIds: [] },
    webhook: null,
    stripe: "later",
  };
  writeFileSync(join(root, "commish.setup.json"), JSON.stringify(website));
  assert.deepEqual(parseSetupArguments(root, ["--new-revenuecat-value"]).fields, [
    "--new-revenuecat-value",
  ]);
});

test("the plan names an app as the other way, and its own steps", (t) => {
  const root = directory(t);
  const empty = planSetup(root, parseSetupConfig({ version: 1 })).configuration;
  assert.deepEqual(
    empty.alternatives.map((other) => [other.field, other.insteadOf]),
    [["app.address", ["destination", "stripe"]]],
  );
  const plan = planSetup(root, parseSetupConfig(input));
  assert.deepEqual(plan.repository.warnings, []);
  assert.deepEqual(plan.configuration.alternatives, []);
  assert(plan.humanActions.includes("add_the_webhook_in_revenuecat"));
  assert(!plan.nextSteps.some((step) => /sdk|destination|checkout/.test(step)));
  const { program: _, ...unfinished } = input;
  const missing = planSetup(root, parseSetupConfig(unfinished));
  assert.deepEqual(
    missing.configuration.missingInputs.map((item) => item.field),
    ["program.name", "program.slug", "program.category"],
  );
  assert.deepEqual(missing.nextSteps, ["supply_missing_inputs", "rerun_setup_plan"]);
});

test("only an app's approval asks to create credentials", () => {
  assert.deepEqual(proposeSetupOnboarding().request.scopes, setupOnboardingScopes);
  const { scopes } = proposeSetupOnboarding({ app: true }).request;
  assert.deepEqual(scopes, setupAppOnboardingScopes);
  assert.deepEqual(
    scopes.filter((scope) => !setupOnboardingScopes.includes(scope)),
    ["credentials.write"],
  );
});

test("the RevenueCat value is kept before it is sent, and a lost answer sends the same one", async (t) => {
  const root = directory(t);
  let lose = true;
  const f = server({
    answer: (operation, next) => {
      const result = next();
      if (operation === "revenuecat.set_value" && lose) {
        lose = false;
        throw new Error("service_unavailable");
      }
      return result;
    },
  });
  await assert.rejects(setRevenueCatValue(root, f.call, { workspaceId }), /service_unavailable/);
  const value = held(root, 1);
  assert.match(value, /^cm_rc_[A-Za-z0-9_-]{43}\n$/);
  assert.equal(f.state.value.hash, tokenHash(value.trim()));
  const path = `.commish/revenuecat/${workspaceId}-1.txt`;
  assert.equal(statSync(join(root, path)).mode & 0o777, 0o600);
  const again = await setRevenueCatValue(root, f.call, { workspaceId });
  assert.equal(again.valueFile, path);
  assert.equal(held(root, 1), value);
  assert.equal(f.state.value.number, 1);
  // Only the hash ever leaves this computer.
  assert(!JSON.stringify([f.requests, again]).includes(value.trim()));
});

test("a value in use elsewhere stays, unless a new one is asked for", async (t) => {
  const root = directory(t),
    theirs = { hash: "a".repeat(64), number: 3 },
    f = server({ value: theirs });
  const kept = await setRevenueCatValue(root, f.call, { workspaceId });
  assert.deepEqual([kept.valueFile, kept.connection.valueNumber], [null, 3]);
  assert.deepEqual(f.names(), ["revenuecat.get"]);
  assert(!existsSync(join(root, ".commish/revenuecat")));
  const renewed = await setRevenueCatValue(root, f.call, { workspaceId, renew: true });
  assert.equal(renewed.connection.valueNumber, 4);
  assert.equal(f.state.value.hash, tokenHash(held(root, 4).trim()));
  // Running the same command again replaces nothing: this folder holds the value now.
  await setRevenueCatValue(root, f.call, { workspaceId, renew: true });
  assert.equal(f.state.value.number, 4);
  // A file of the same number that is another value is not the one in use.
  f.state.value = { hash: "b".repeat(64), number: 4 };
  assert.equal((await setRevenueCatValue(root, f.call, { workspaceId })).valueFile, null);
  assert.equal(
    (await setRevenueCatValue(root, f.call, { workspaceId, renew: true })).connection.valueNumber,
    5,
  );
  assert.equal(
    readdirSync(join(root, ".commish/revenuecat")).filter((name) => name.endsWith(".txt")).length,
    2,
  );
});

test("a file counts as the value in use only once Commish has taken it", async (t) => {
  const root = directory(t),
    f = server();
  // Two folders start at once, and the other one's value arrives first.
  const race = async (operation, body) => {
    if (operation === "revenuecat.set_value" && !f.state.value)
      f.state.value = { hash: "a".repeat(64), number: 1 };
    return f.call(operation, body);
  };
  await assert.rejects(
    setRevenueCatValue(root, race, { workspaceId }),
    /^Error: revenuecat_value_changed$/,
  );
  assert.match(held(root, 1), /^cm_rc_/);
  assert.equal(heldRevenueCatValue(root, workspaceId, 1), null);
  const { valueFile } = await setRevenueCatValue(root, f.call, { workspaceId, renew: true });
  assert.equal(heldRevenueCatValue(root, workspaceId, 2), valueFile);
  // A file somebody changed since is not it either.
  writeFileSync(join(root, valueFile), `cm_rc_${"x".repeat(43)}\n`);
  assert.equal(heldRevenueCatValue(root, workspaceId, 2), null);
  assert.equal(heldRevenueCatValue(root, workspaceId, 3), null);
});

test("a file that is no value stops setup before anything is sent", async (t) => {
  const root = directory(t),
    f = server();
  mkdirSync(join(root, ".commish/revenuecat"), { recursive: true });
  writeFileSync(join(root, `.commish/revenuecat/${workspaceId}-1.txt`), "mine\n", { mode: 0o600 });
  await assert.rejects(
    setRevenueCatValue(root, f.call, { workspaceId }),
    /^Error: setup_file_conflict$/,
  );
  assert.deepEqual(f.names(), ["revenuecat.get"]);
});

const provisioned = {
  mode: "test",
  workspaceId,
  applicationId,
  programId,
  credentialsFile: null,
  webhookFile: null,
  readiness: { actions: ["activate_program"] },
  readinessInput: { programId, credentialId: "key_cli_setup_unissued" },
  integrationVerified: false,
};
// One run of the app's part, on a clock that only sleeping moves.
async function run(root, f, { onSleep = () => {}, waitSeconds = 30, ...options } = {}) {
  let time = 0;
  const notices = [],
    order = [],
    saved = [];
  const result = await setupApp(
    root,
    config,
    {
      workspaceId,
      authFile: "a.json",
      progress: {
        save: (...entry) => {
          journal(root).save(...entry);
          saved.push(entry);
        },
      },
      provision: async () => {
        order.push(...f.names());
        return structuredClone(provisioned);
      },
      waitSeconds,
      ...options,
    },
    {
      notify: (notice) => notices.push(notice),
      now: () => time,
      sleep: async (ms) => {
        time += ms;
        onSleep(time);
      },
      client: f.client,
    },
  );
  return { result, notices, order, saved, time };
}

test("setup sets the value first, then the app and its key, and waits for RevenueCat", async (t) => {
  const root = directory(t),
    f = server();
  const { result, notices, order, saved } = await run(root, f, {
    onSleep: (time) => {
      if (time >= 10_000) f.state.reachedAt = "2026-12-29T12:01:00.000Z";
    },
  });
  assert.deepEqual(saved, [["app", { id: applicationId }]]);
  // The value has the shortest time after the authenticator check.
  assert.deepEqual(order, ["revenuecat.get", "revenuecat.set_value"]);
  assert.deepEqual(f.names().slice(2), [
    "diagnostics.get",
    "applications.set_checkout",
    "applications.set_app",
    "app_keys.create",
    "revenuecat.get",
    "revenuecat.get",
  ]);
  assert.deepEqual(
    notices.map((notice) => notice.status),
    ["provisioned", "browser_action_required", "revenuecat_connected"],
  );
  const file = `.commish/revenuecat/${workspaceId}-1.txt`;
  assert.deepEqual(notices[1], {
    status: "browser_action_required",
    mode: "test",
    action: "connect_revenuecat",
    url: "https://app.revenuecat.com",
    webhookUrl,
    authorizationHeaderFile: file,
  });
  assert.equal(result.status, "configured");
  assert.deepEqual(result.app, {
    storeAppId: "6446901234",
    name: "Fernway",
    bundleId: "com.fernway.app",
    appKey,
  });
  assert.deepEqual(result.revenuecat, {
    connected: true,
    webhookUrl,
    authorizationHeaderFile: file,
  });
  for (const absent of ["readinessInput", "browserActions", "code"])
    assert(!Object.hasOwn(result, absent), absent);
  assert(!JSON.stringify([result, notices]).includes(held(root, 1).trim()));
});

test("a second run repeats no write that isn't needed", async (t) => {
  const root = directory(t),
    f = server();
  await run(root, f, { waitSeconds: 0 });
  f.state.reachedAt = "2026-12-29T12:01:00.000Z";
  f.requests.length = 0;
  const { result, notices } = await run(root, f);
  assert.deepEqual(f.names(), [
    "revenuecat.get",
    "revenuecat.set_value",
    "diagnostics.get",
    "app_keys.create",
  ]);
  assert.equal(result.status, "configured");
  // The key is asked for again, and is the one the app already carries.
  assert.deepEqual([result.app.appKey, f.state.keysMade], [appKey, 1]);
  assert.deepEqual(
    notices.map((notice) => notice.status),
    ["provisioned"],
  );
  // Another app at the address takes the place of the one on record.
  f.state.listing = { ...f.state.listing, storeAppId: "1" };
  f.requests.length = 0;
  assert.equal((await run(root, f)).result.app.storeAppId, "6446901234");
  assert(f.names().includes("applications.set_app"));
});

test("a wait that ends repeats what goes into RevenueCat, and says when the value isn't here", async (t) => {
  const root = directory(t),
    f = server({ value: { hash: "a".repeat(64), number: 1 } });
  const { result } = await run(root, f, { waitSeconds: 12 });
  assert.equal(result.status, "action_required");
  assert.equal(result.code, "revenuecat_value_not_here");
  assert.deepEqual(result.browserActions, [
    {
      action: "connect_revenuecat",
      url: "https://app.revenuecat.com",
      webhookUrl,
      authorizationHeaderFile: null,
    },
  ]);
});

test("a value replaced during the wait takes its file with it", async (t) => {
  const root = directory(t),
    f = server();
  const { result, notices } = await run(root, f, {
    waitSeconds: 12,
    onSleep: () => {
      f.state.value = { hash: "b".repeat(64), number: 2 };
    },
  });
  assert.deepEqual(
    notices.slice(1).map((notice) => notice.authorizationHeaderFile),
    [`.commish/revenuecat/${workspaceId}-1.txt`, null],
  );
  assert.equal(result.code, "revenuecat_value_not_here");
  assert.equal(result.browserActions[0].authorizationHeaderFile, null);
});

test("busy is waited out, a passing failure keeps waiting, and a refusal ends setup", async (t) => {
  let busy = 2;
  const patient = server({
    answer: (operation, next) => {
      if (operation === "applications.set_app" && busy-- > 0) throw new Error("busy");
      return next();
    },
  });
  const settled = await run(directory(t), patient, { waitSeconds: 0 });
  assert.equal(patient.names().filter((name) => name === "applications.set_app").length, 3);
  assert.equal(settled.time, 10_000);

  const flaky = server({
    answer: (operation, next, requests) => {
      if (operation === "revenuecat.get" && requests.length > 6) {
        flaky.state.reachedAt = "2026-12-29T12:01:00.000Z";
        // A gateway's own page, which has no code of Commish's.
        if (requests.length === 7) throw new CliError("request_failed", { httpStatus: 502 });
      }
      return next();
    },
  });
  const { notices } = await run(directory(t), flaky);
  assert.deepEqual(notices.slice(2), [
    { status: "waiting", code: "service_unavailable" },
    { status: "revenuecat_connected" },
  ]);

  const refusing = server({
    answer: (operation, next) => {
      if (operation === "applications.set_app")
        throw new CliError("app_not_found", { httpStatus: 404 });
      return next();
    },
  });
  await assert.rejects(run(directory(t), refusing), /^Error: app_not_found$/);
  const lying = server({
    answer: (operation, next) =>
      operation === "app_keys.create" ? { appKey: { key: "cm_test_sk_x" } } : next(),
  });
  await assert.rejects(run(directory(t), lying), /^Error: invalid_response$/);
});

test("an app gets no destination and no server credential", async (t) => {
  const root = directory(t),
    calls = [];
  const record = (name, value) => async (body) => {
    calls.push([name, body]);
    return value;
  };
  const session = {
    createApplication: record("application", { application: { id: applicationId } }),
    createProgram: record("program", { program: { id: programId } }),
    createTerms: record("terms", { term: { version: 1, effectiveAt: "2026-12-29T12:00:00Z" } }),
    readReadiness: record("readiness", {
      program: { id: programId, applicationId },
      credentialActive: false,
      testEvidence: {},
      actions: ["replace_revoked_credential", "activate_program"],
      integrationVerified: false,
    }),
  };
  const result = await provisionSetup(root, config, openSetupProgress(root, config), session, {
    status: "authorized",
    mode: "test",
    workspaceId,
  });
  assert.deepEqual(
    calls.map(([name]) => name),
    ["application", "program", "terms", "readiness"],
  );
  assert.equal(calls[3][1].credentialId, "key_cli_setup_unissued");
  assert.equal(result.credentialsFile, null);
  assert.deepEqual(result.readiness.actions, ["activate_program"]);
  assert.equal(result.readiness.credentialActive, null);
  assert(!existsSync(join(root, ".commish/setup/test/credentials.env")));
});

test("setup asks for no website access, and goes nowhere without onboarding access", async () => {
  const outcomes = [];
  const attempt = async ({ onboarding, authorize } = {}) => {
    const requests = [],
      seen = [];
    let revoked = 0;
    const result = await runSetup(
      "/repo",
      config,
      { appUrl: "https://app.commish.sh", noOpen: true, waitSeconds: 0 },
      {
        progress: () => ({ read: () => null }),
        notify: () => {},
        now: () => 0,
        authorize: async (request) => {
          requests.push(request);
          if (authorize) return authorize();
          return {
            session: {
              revoke: async () => {
                revoked++;
              },
            },
            receipt: { workspaceId, expiresAt: "2026-12-29T12:10:00Z" },
            onboarding: { scopes: ["programs.write"], expiresIn: 86400 },
          };
        },
        onboarding: {
          propose: (options) => {
            seen.push(options);
            return { token: "t", request: { scopes: [] } };
          },
          store: async () =>
            onboarding ?? { authorizationFile: "stored.json", status: "authorized" },
        },
        provision: async () => assert.fail("the app's part decides when to provision"),
        app: async (_root, _config, context) => {
          seen.push(context.authFile);
          await assert.rejects(context.provision(), /the app's part decides/);
          return { status: "configured", mode: "test" };
        },
      },
    ).catch((error) => error);
    outcomes.push({ result, requests, seen, revoked });
    return outcomes.at(-1);
  };
  const { result, requests, seen, revoked } = await attempt();
  assert.deepEqual(requests[0].operations, [
    "workspace.read",
    "application.write",
    "program.write",
    "terms.write",
    "readiness.read",
  ]);
  assert.deepEqual(seen, [{ app: true }, "stored.json"]);
  assert.equal(result.onboarding.authorizationFile, "stored.json");
  assert.equal(revoked, 1);
  // Nothing was made yet, so a grant that couldn't be kept ends it here.
  const lost = await attempt({
    onboarding: { authorizationFile: null, status: "unavailable", code: "service_unavailable" },
  });
  assert.equal(lost.result.message, "service_unavailable");
  assert.equal(lost.revoked, 1);
  // A server that doesn't know that access is not asked a second time without it.
  const old = await attempt({
    authorize: () => {
      throw new Error("invalid_request");
    },
  });
  assert.equal(old.result.message, "invalid_request");
  assert.equal(old.requests.length, 1);
});

test("the text names the file with the value, the key for the app, and each refusal", async (t) => {
  const root = directory(t);
  writeFileSync(join(root, "commish.setup.json"), JSON.stringify(input));
  const text = async (execute, args = []) => {
    const out = [],
      notes = [];
    const code = await runSetupCommand(args, {
      root,
      execute,
      out: (line) => out.push(line),
      diagnostic: (line) => notes.push(line),
    });
    return [code, out.join("\n"), notes.join("\n")];
  };
  const action = {
    action: "connect_revenuecat",
    url: "https://app.revenuecat.com",
    webhookUrl,
    authorizationHeaderFile: ".commish/revenuecat/x-1.txt",
  };
  const [code, out, notes] = await text(async (_root, _config, _options, { notify }) => {
    notify({ status: "browser_action_required", mode: "test", ...action });
    return {
      ...provisioned,
      status: "action_required",
      app: { name: "Fernway", bundleId: "com.fernway.app", appKey },
      browserActions: [{ ...action, authorizationHeaderFile: null }],
    };
  });
  assert.equal(code, 2);
  assert.match(notes, /Webhook URL: https:\/\/app\.commish\.sh\/api\/webhooks\/revenuecat\//);
  assert.match(notes, /the line in \.commish\/revenuecat\/x-1\.txt/);
  assert.match(out, new RegExp(`App key, for CommishKit in the app: ${appKey}`));
  assert.match(out, /--new-revenuecat-value, which stops the old one at once/);
  assert.match(out, /Run commish status for the next step/);
  assert(!/Credentials file/.test(out));
  for (const [refusal, expected] of [
    ["app_not_found", /app\.address/],
    ["application_app_locked", /second product/],
    ["checkout_kind_locked", /second product/],
    ["app_store_unavailable", /in a minute/],
    ["revenuecat_value_changed", /without --new-revenuecat-value/],
    ["access_denied", /must approve\. An app is set up with the onboarding access/],
  ]) {
    const [failed, said] = await text(async () => {
      throw new Error(refusal);
    });
    assert.equal(failed, 1);
    assert.match(said, expected, refusal);
  }
});

// What setup leaves for an app, and a server that answers status.
const statusServer = (facts) => {
  const token = `cm_mgmt_test_${"a".repeat(43)}`,
    hash = tokenHash(token),
    base = "https://app.commish.sh/api/management/v1",
    requests = [];
  const proposal = {
    challengeHash: hash,
    workspaceId,
    applicationId: null,
    mode: "test",
    kind: "onboarding",
    scopes: facts.scopes ?? setupAppOnboardingScopes,
    expiresIn: 86400,
  };
  const path = `.commish/management/${hash.slice(0, 24)}/authorization.json`;
  const envelope = (operation, result) =>
    Response.json({
      data: {
        protocol: "commish-management-v1",
        operation,
        workspaceId,
        applicationId: null,
        mode: "test",
        result,
      },
    });
  return {
    path,
    file: `${JSON.stringify({ version: 1, baseUrl: base, token, proposal })}\n`,
    requests,
    fetcher: async (url) => {
      const route = url.slice(base.length);
      requests.push(route);
      if (route === "/grants")
        return Response.json({
          data: {
            protocol: "commish-management-v1",
            requestId: hash,
            id: `mgt_${hash.slice(0, 24)}`,
            pairingCode: `${hash.slice(0, 4)}-${hash.slice(4, 8)}`.toUpperCase(),
            workspaceId,
            applicationId: null,
            mode: "test",
            kind: "onboarding",
            scopes: proposal.scopes,
            expiresIn: 86400,
            status: "authorized",
            requestExpiresAt: "2099-01-01T00:00:00Z",
            expiresAt: "2099-01-01T01:00:00Z",
          },
        });
      if (route === "/revenuecat.get")
        return envelope("revenuecat.get", {
          connection: { address: webhookUrl, valueNumber: 1, reachedAt: null },
        });
      const check = (code, met) => ({ code, status: met ? "met" : "unmet" });
      return envelope("diagnostics.get", {
        report: {
          version: 1,
          mode: "test",
          programId,
          status: "incomplete",
          integrationVerified: false,
          unmetConditions: [],
          testActivatedAt: facts.activatedAt ?? null,
          checks: [
            check("program_active", facts.active),
            check("active_terms", facts.active),
            check("app_listing", true),
            check("app_key", true),
            check("revenuecat_connected", facts.connected),
            check("app_test_purchase", facts.test?.purchase),
            { code: "verified_origin", status: "not_applicable" },
            { code: "related_webhook_delivered", status: "not_applicable" },
          ],
        },
        appTest: {
          programId,
          code: null,
          entry: null,
          purchase: null,
          unmatched: null,
          activation: null,
          ready: false,
          ...facts.test,
        },
      });
    },
  };
};
function installed(t, { withConfig = true, finished = true } = {}) {
  const root = directory(t);
  if (withConfig) writeFileSync(join(root, "commish.setup.json"), JSON.stringify(input));
  const progress = openSetupProgress(root, config);
  progress.save("workspace", { id: workspaceId });
  progress.save("application", { id: applicationId });
  progress.save("checkout", { kind: "app" });
  progress.save("program", { id: programId });
  if (finished) progress.save("app", { id: applicationId });
  return root;
}
const place = (root, path, text) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text, { mode: 0o600 });
};
async function status(root, facts) {
  const f = statusServer(facts);
  place(root, f.path, f.file);
  const result = await executeStatus([], { root, env: {}, fetcher: f.fetcher });
  return {
    result,
    requests: f.requests,
    tail: ` --auth-file ${f.path} --mode test --json`,
    steps: Object.fromEntries(result.steps.map((step) => [step.step, step])),
    options: { root, env: {}, fetcher: f.fetcher },
  };
}

test("status names an app's own steps, from RevenueCat to the recorded test", async (t) => {
  const root = installed(t),
    value = `cm_rc_${"v".repeat(43)}`,
    file = `.commish/revenuecat/${workspaceId}-1.txt`;
  place(root, file, `${value}\n`);
  // Not taken by Commish yet, as far as this folder knows.
  assert.equal((await status(root, {})).result.next.authorizationHeaderFile, null);
  place(root, file.replace("txt", "json"), `${JSON.stringify({ valueHash: tokenHash(value) })}\n`);
  const waiting = await status(root, {});
  assert.deepEqual(
    waiting.result.steps.map((step) => `${step.step}:${step.status}`),
    [
      "configuration:met",
      "setup_approved:met",
      "resources_provisioned:met",
      "management_access:met",
      "app_on_record:met",
      "app_key:met",
      "revenuecat_connected:unmet",
      "program_active:unmet",
      "rehearsal:unmet",
      "app_test_purchase:unmet",
      "integration_activated:unmet",
      "webhook_delivery:not_applicable",
    ],
  );
  assert.equal(waiting.result.nextStep, "revenuecat_connected");
  assert.deepEqual(waiting.result.next, {
    kind: "browser",
    url: "https://app.revenuecat.com",
    actor: "workspace_owner_or_admin",
    action: "add_the_webhook_and_send_its_test_event",
    webhookUrl,
    authorizationHeaderFile: file,
  });
  const lines = [];
  await runStatusCommand([], { ...waiting.options, out: (line) => lines.push(line) });
  assert.match(lines[0], new RegExp(`Webhook URL: ${webhookUrl}\\n.*the line in ${file}`));
  assert(!`${JSON.stringify(waiting.result)}${lines[0]}`.includes(value));

  // Connected: nothing more is read, and the rehearsal gives the code.
  const connected = await status(root, { connected: true, active: true });
  assert.deepEqual(connected.requests, ["/grants", `/diagnostics.get?programId=${programId}`]);
  assert.equal(connected.result.nextStep, "rehearsal");
  assert.equal(
    connected.result.next.command,
    `commish test rehearsal --program ${programId}${connected.tail}`,
  );
  assert.match(connected.result.next.followedBy.guidance, /testCode in the app on an iPhone/);

  const at = "2026-12-29T12:00:00.000Z",
    later = "2026-12-29T12:05:00.000Z",
    entry = { at, customer: "private-fixture", signed: true, listedApp: true };
  for (const [test, expected] of [
    [{ entry: null }, /Enter the test code/],
    [{ entry: { ...entry, signed: false, listedApp: false } }, /simulator/],
    [{ entry: { ...entry, listedApp: false } }, /another bundle ID/],
    [{ entry }, /Buy in Apple's sandbox/],
    [{ entry, unmatched: { at: later, customer: "private-fixture" } }, /who had entered none/],
    // Somebody's older purchase says nothing about this test.
    [{ entry, unmatched: { at, customer: "private-fixture" } }, /^Buy in Apple's sandbox/],
    [{ entry, purchase: { at, trial: true } }, /isn't reaching Commish/],
  ]) {
    const { result } = await status(root, {
      connected: true,
      active: true,
      test: { code: "TEST-ABCDE", ...test },
    });
    assert.equal(result.nextStep, "app_test_purchase");
    assert.match(result.next.guidance, expected);
    assert(!JSON.stringify(result).includes("private-fixture"));
  }
  const passed = { code: "TEST-ABCDE", entry, purchase: { at, trial: true } };
  const ready = await status(root, {
    connected: true,
    active: true,
    test: { ...passed, ready: true },
  });
  assert.equal(ready.steps.app_test_purchase.status, "met");
  assert.deepEqual(ready.result.next, {
    kind: "command",
    command: `commish manage programs.mark_tested --body-file commish-tested.json${ready.tail}`,
    bodyFile: "commish-tested.json",
    body: { programId },
  });
  const done = await status(root, {
    connected: true,
    active: true,
    activatedAt: at,
    test: { ...passed, activation: { id: "pia_123456789012", activatedAt: at } },
  });
  assert.deepEqual([done.result.status, done.result.next], ["complete", null]);
});

test("status says to run setup again when it stopped before the app was in place", async (t) => {
  const { result, steps } = await status(installed(t, { finished: false }), {});
  assert.equal(steps.resources_provisioned.status, "unmet");
  assert.equal(result.nextStep, "resources_provisioned");
  assert.match(result.next.command, /^commish setup /);
  // Before setup began, an unfinished configuration already says which steps there are.
  const root = directory(t),
    { terms: _, ...unfinished } = input;
  writeFileSync(join(root, "commish.setup.json"), JSON.stringify(unfinished));
  const early = await executeStatus([], {
    root,
    env: {},
    fetcher: () => assert.fail("no request"),
  });
  assert(early.steps.some((step) => step.step === "app_key"));
  assert(!early.steps.some((step) => step.step === "stripe_connected"));
});

test("status goes on without the configuration, the value's file or the scope to read it", async (t) => {
  const root = installed(t, { withConfig: false });
  const { steps } = await status(root, {});
  assert.equal(steps.app_key.status, "met");
  assert(!Object.hasOwn(steps, "stripe_connected"));
  assert.equal(steps.revenuecat_connected.next.authorizationHeaderFile, null);
  const narrow = await status(installed(t), { scopes: ["diagnostics.read"] });
  assert(!narrow.requests.includes("/revenuecat.get"));
  assert.match(narrow.steps.revenuecat_connected.next.command, /^commish setup /);
});

test("the rehearsal prints an app's test code and what to do with it", async (t) => {
  const answer = (testCode) => ({
    root: directory(t),
    env: { COMMISH_MANAGEMENT_TOKEN: `cm_mgmt_test_${"a".repeat(43)}` },
    fetcher: async () =>
      Response.json({
        data: {
          protocol: "commish-management-v1",
          operation: "programs.rehearse",
          workspaceId,
          applicationId: null,
          mode: "test",
          result: {
            workspaceId,
            programId,
            membershipId: "mbr_123456789012",
            status: "active",
            programSlug: "fernway",
            creatorHandle: "fern-test",
            referralUrl: "https://app.commish.sh/p/test/fernway/fern-test",
            testCode,
          },
        },
      }),
  });
  const args = ["rehearsal", "--program", programId];
  const { data, nextAction } = await executeTest(args, answer("TEST-ABCDE"));
  assert.equal(data.testCode, "TEST-ABCDE");
  assert.match(nextAction, /^Enter testCode in the app on an iPhone/);
  await assert.rejects(executeTest(args, answer("private-fixture")), /invalid_response/);
});
