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
import { appStoreId } from "../packages/sdk/bin/setup-config.mjs";
import { openSetupProgress } from "../packages/sdk/bin/setup-progress.mjs";

const workspaceId = "wrk_123456789012",
  applicationId = "app_123456789012",
  programId = "prg_123456789012",
  address = "https://apps.apple.com/us/app/fernway/id6446901234",
  appKey = `cm_app_${"k".repeat(43)}`,
  webhookUrl = "https://app.commish.sh/api/webhooks/revenuecat/rcc_123456789012";
const config = { mode: "test", app: { address } };
// The real journal, so a step it doesn't know fails here too.
const journal = (root) =>
  openSetupProgress(root, {
    version: 1,
    application: { name: "Fernway" },
    destination: { origin: "https://fernway.example", proofFile: "public/proof.txt" },
    program: { name: "Fernway", slug: "fernway", category: "SaaS", eligibleStripeProductIds: [] },
    terms: {
      commission: { type: "percentage", basisPoints: 1500 },
      recurrence: { kind: "first_payment" },
      perSaleCap: null,
      disclosureText: "I earn a commission.",
    },
    participantConsent: "commish_hosted",
    webhook: null,
    stripe: "later",
  });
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
