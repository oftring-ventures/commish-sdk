import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

// A link a partner shared before the business moved to Commish, as in `?aff=1042`.
const options = {
  publishableKey: "cm_live_pk_123456789012",
  applicationId: "app_123456789012",
};
const originals = {
  fetch: globalThis.fetch,
  performance: Object.getOwnPropertyDescriptor(globalThis, "performance"),
};
let copies = 0;
let storage;
let requests;
let reply;

/** Opens a page, as a browser would: a fresh copy of the code, the same storage. */
async function open(address, { type = "navigate", referrer = "", opened = address } = {}) {
  const local = (map) => ({
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
  });
  globalThis.window = {
    location: { href: address },
    localStorage: local(storage),
    sessionStorage: local(new Map()),
    history: {
      state: null,
      replaceState: (_state, _title, url) => {
        window.location.href = String(url);
      },
    },
  };
  globalThis.document = { referrer };
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { getEntriesByType: () => [{ type, name: opened }] },
  });
  copies += 1;
  const { captureReferral } = await import(`../packages/sdk/dist/browser.js?page=${copies}`);
  return (more) => captureReferral({ ...options, ...more });
}
const bodies = () => requests.map(({ body }) => body);
const visit = (code) => ({
  code,
  origin: "https://brand.example",
  applicationId: options.applicationId,
});

beforeEach(() => {
  storage = new Map();
  requests = [];
  reply = () => Response.json({ data: { captured: true } });
  globalThis.fetch = async (url, init) => {
    requests.push({
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    });
    return reply();
  };
});
afterEach(() => {
  globalThis.fetch = originals.fetch;
  Object.defineProperty(globalThis, "performance", originals.performance);
  delete globalThis.window;
  delete globalThis.document;
});

test("an old link's code is sent once, and stays in the address", async () => {
  const capture = await open("https://brand.example/pricing?aff=CY-Old&x=1");
  assert.deepEqual(await Promise.all([capture(), capture()]), [true, true]);
  assert.equal(await capture(), true);
  assert.deepEqual(bodies(), [visit("cy-old")]);
  assert.equal(requests[0].url, "https://brand.example/api/commish/attribution");
  assert.equal(requests[0].headers.get("x-commish-publishable-key"), options.publishableKey);
  assert.match(requests[0].headers.get("x-commish-capture-id"), /^[0-9a-f]{32}$/);
  assert.equal(window.location.href, "https://brand.example/pricing?aff=CY-Old&x=1");
});

test("a reload, Back, a link within the website and the same hour are no new visit", async () => {
  await (await open("https://brand.example/?aff=1042"))();
  for (const [address, how] of [
    ["https://brand.example/?aff=1042", { type: "reload" }],
    ["https://brand.example/?aff=1042", { type: "back_forward" }],
    ["https://brand.example/buy?aff=1042", { referrer: "https://brand.example/?aff=1042" }],
    ["https://brand.example/?aff=1042", { referrer: "https://blog.example/" }],
  ])
    assert.equal(await (await open(address, how))(), true);
  // Another partner's code, but no partner's link was clicked to get there.
  assert.equal(
    await (
      await open("https://brand.example/?aff=77", { opened: "https://brand.example/?aff=1042" })
    )(),
    false,
  );
  assert.deepEqual(bodies(), [visit("1042")]);
});

test("another partner's link is a new visit, and so is the same one later", async () => {
  await (await open("https://brand.example/?aff=1042"))();
  await (await open("https://brand.example/?aff=77"))();
  await (await open("https://brand.example/?aff=1042"))();
  const kept = JSON.parse(storage.get("commish_old_code"));
  storage.set("commish_old_code", JSON.stringify({ ...kept, at: kept.at - 3_600_001 }));
  await (await open("https://brand.example/?aff=1042"))();
  assert.deepEqual(bodies(), [visit("1042"), visit("77"), visit("1042"), visit("1042")]);
  assert.equal(new Set(requests.map(({ headers }) => headers.get("x-commish-capture-id"))).size, 4);
});

test("a Commish link wins over an old code, and is not undone by it", async () => {
  await (await open("https://brand.example/?aff=1042"))();
  const capture = await open("https://brand.example/?aff=1042&commish_ref=token.signature");
  assert.equal(await capture(), true);
  assert.deepEqual(bodies()[1], {
    token: "token.signature",
    applicationId: options.applicationId,
  });
  assert.equal(window.location.href, "https://brand.example/?aff=1042");
  assert.equal(await capture(), true);
  await (await open("https://brand.example/?commish_ref=other.signature"))();
  assert.equal(
    await (await open("https://brand.example/?aff=1042", { type: "back_forward" }))(),
    false,
  );
  assert.equal(requests.length, 3);
});

test("a Commish link is not undone by an old code nobody earned from before", async () => {
  reply = () => Response.json({ data: { captured: false } });
  assert.equal(await (await open("https://brand.example/?aff=1042"))(), false);
  reply = () => Response.json({ data: { captured: true } });
  assert.equal(await (await open("https://brand.example/?commish_ref=token.signature"))(), true);
  for (const how of [{ type: "reload" }, { referrer: "https://brand.example/" }])
    assert.equal(await (await open("https://brand.example/?aff=1042", how))(), false);
  assert.equal(requests.length, 2);
  // In Test nothing is kept: old codes are not read there.
  storage.clear();
  await (await open("https://brand.example/?commish_ref=test.signature"))({
    publishableKey: "cm_test_pk_123456789012",
  });
  assert.equal(storage.size, 0);
});

test("a page that was no new visit stays that way while it is open", async () => {
  await (await open("https://brand.example/?aff=1042"))();
  const capture = await open("https://brand.example/?aff=1042");
  assert.equal(await capture(), true);
  // Meanwhile, in another tab: a Commish link. Then the first tab is used again.
  storage.set(
    "commish_old_code",
    JSON.stringify({ applicationId: options.applicationId, code: null, at: Date.now() }),
  );
  assert.equal(await capture(), true);
  // Or an hour goes by.
  storage.set(
    "commish_old_code",
    JSON.stringify({ applicationId: options.applicationId, code: "1042", at: 0 }),
  );
  assert.equal(await capture(), true);
  assert.deepEqual(bodies(), [visit("1042")]);
});

test("a Commish link wins over the old code beside it while its answer is on the way", async () => {
  let answer;
  reply = () => new Promise((resolve) => (answer = resolve));
  const capture = await open("https://brand.example/?aff=1042&commish_ref=token.signature");
  window.localStorage.getItem = window.localStorage.setItem = () => {
    throw new Error("off");
  };
  const first = capture();
  window.location.href = "https://brand.example/pricing?aff=1042";
  const second = capture();
  answer(Response.json({ data: { captured: true } }));
  assert.deepEqual(await Promise.all([first, second, capture()]), [true, true, true]);
  assert.equal(requests.length, 1);
});

test("a visit that ran out is no longer remembered", async () => {
  for (const address of ["?aff=1042", "?commish_ref=token.signature"]) {
    storage.clear();
    requests = [];
    reply = () =>
      Response.json({
        data: { captured: true, expiresAt: new Date(Date.now() - 1).toISOString() },
      });
    await (await open(`https://brand.example/${address}`))();
    await (await open("https://brand.example/?aff=1042", { type: "reload" }))();
    assert.equal(requests.length, 2);
  }
});

test("a route of the business's own may answer in its own way", async () => {
  for (const answer of [
    () => new Response(null, { status: 204 }),
    () => new Response("ok"),
    () => Response.json({ ok: true }),
    () => Response.json({ data: { token: "atr_123456789012" } }),
  ]) {
    storage.clear();
    requests = [];
    reply = answer;
    const capture = await open("https://brand.example/?aff=1042");
    assert.deepEqual([await capture(), await capture()], [true, true]);
    assert.equal(await (await open("https://brand.example/?aff=1042", { type: "reload" }))(), true);
    assert.equal(requests.length, 1);
  }
});

test("a slow answer doesn't hold up a buyer, and still counts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answer;
  reply = () => new Promise((resolve) => (answer = resolve));
  const capture = await open("https://brand.example/?aff=1042");
  const waiting = capture();
  t.mock.timers.tick(2_500);
  assert.equal(await waiting, false);
  answer(Response.json({ data: { captured: true } }));
  assert.equal(await capture(), true);
  assert.equal(requests.length, 1);
});

test("a code nobody earns from is asked once a page and remembered nowhere", async () => {
  for (const answer of [
    () => Response.json({ data: { captured: false } }),
    () => Response.json({ error: { code: "not_found" } }, { status: 404 }),
  ]) {
    reply = answer;
    requests = [];
    const capture = await open("https://brand.example/?aff=2042");
    assert.equal(await capture(), false);
    assert.equal(await capture(), false);
    assert.equal(requests.length, 1);
    assert.equal(storage.size, 0);
  }
});

test("an outage is tried again, as the same visit", async () => {
  const capture = await open("https://brand.example/?aff=1042");
  for (const down of [
    () => Response.json({}, { status: 503 }),
    () => Response.json({}, { status: 429 }),
    () => Promise.reject(new TypeError("network")),
  ]) {
    reply = down;
    assert.equal(await capture(), false);
  }
  reply = () => Response.json({ data: { captured: true } });
  assert.equal(await capture(), true);
  assert.equal(requests.length, 4);
  assert.equal(new Set(requests.map(({ headers }) => headers.get("x-commish-capture-id"))).size, 1);
});

test("trying again after an outage doesn't undo a newer link in another tab", async () => {
  const capture = await open("https://brand.example/?aff=1042");
  globalThis.performance.timeOrigin = Date.now() - 60_000;
  reply = () => Response.json({}, { status: 503 });
  assert.equal(await capture(), false);
  reply = () => Response.json({ data: { captured: true } });
  const kept = (at) =>
    storage.set(
      "commish_old_code",
      JSON.stringify({ applicationId: options.applicationId, code: null, at }),
    );
  kept(Date.now() - 1_000);
  assert.equal(await capture(), false);
  assert.equal(requests.length, 1);
  // One kept before this page was opened is the older one.
  const later = await open("https://brand.example/?aff=1042");
  globalThis.performance.timeOrigin = Date.now() - 500;
  assert.equal(await later(), true);
  assert.equal(requests.length, 2);
});

test("a Commish link kept while an old code is still being sent stays", async () => {
  // A browser drops the late answer, and the cookie in it, once the request is given up.
  const lateFor = { signal: undefined };
  const hold = async () => {
    globalThis.fetch = (url, init) => {
      requests.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body) });
      if ("token" in JSON.parse(init.body)) return Promise.resolve(reply());
      lateFor.signal = init.signal;
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason)),
      );
    };
    return open("https://brand.example/?aff=1042");
  };
  const kept = () => JSON.parse(storage.get("commish_old_code") ?? "null");

  // On the same page, reached without loading it again.
  let capture = await hold();
  let old = capture();
  window.location.href = "https://brand.example/?commish_ref=token.signature";
  assert.equal(await capture(), true);
  assert.equal(await old, false);
  assert.equal(lateFor.signal.aborted, true);
  assert.deepEqual([kept().code, kept().commishLink], [null, true]);
  window.location.href = "https://brand.example/?aff=1042";
  assert.equal(await capture(), false);
  assert.equal(requests.length, 2);

  // In another tab. An old link opened there, or another product's Commish link, ends nothing.
  const listeners = new Set();
  globalThis.addEventListener = (type, listener) => type === "storage" && listeners.add(listener);
  try {
    storage.clear();
    capture = await hold();
    old = capture();
    void capture();
    assert.equal(listeners.size, 1);
    const elsewhere = (key, value) => {
      for (const listener of listeners) listener({ key, newValue: value });
    };
    const link = { applicationId: options.applicationId, code: null, commishLink: true };
    elsewhere("other", JSON.stringify(link));
    elsewhere("commish_old_code", null);
    elsewhere("commish_old_code", "{");
    elsewhere("commish_old_code", JSON.stringify({ ...link, commishLink: undefined, code: "77" }));
    elsewhere("commish_old_code", JSON.stringify({ ...link, applicationId: "app_other" }));
    assert.equal(lateFor.signal.aborted, false);
    elsewhere("commish_old_code", JSON.stringify(link));
    assert.equal(lateFor.signal.aborted, true);
    assert.equal(await old, false);
    assert.equal(storage.size, 0);
  } finally {
    delete globalThis.addEventListener;
  }
});

test("old codes count in Live, on a secure website, when they are codes", async () => {
  assert.equal(
    await (await open("https://brand.example/?aff=1042"))({
      publishableKey: "cm_test_pk_123456789012",
    }),
    false,
  );
  for (const address of [
    "http://brand.example/?aff=1042",
    "https://brand.example/?aff=",
    "https://brand.example/?aff=a%20b",
    `https://brand.example/?aff=${"x".repeat(65)}`,
  ])
    assert.equal(await (await open(address))(), false);
  assert.equal(requests.length, 0);
});

test("works where the browser keeps nothing", async () => {
  const capture = await open("https://brand.example/?aff=1042");
  window.localStorage.getItem = window.localStorage.setItem = () => {
    throw new Error("off");
  };
  assert.equal(await capture(), true);
  assert.equal(await capture(), true);
  assert.equal(requests.length, 1);
});
