import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

// An in-memory stand-in for the referral addresses of Commish, strict about what
// it accepts. Tests start it; nothing here talks to a network.
const keyPattern = /^cm_(?:test|live)_rk_[A-Za-z0-9_-]{43}$/;
const hashOf = (key) => createHash("sha256").update(key).digest("hex");
const id = (value) => typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const count = (value) => Number.isInteger(value) && value >= 1 && value <= 1e12;
const only = (value, names) =>
  value !== null &&
  typeof value === "object" &&
  Object.keys(value).every((name) => names.includes(name));
const month = { kind: "months", friendAmount: 1, customerAmount: 1, unitName: null };
const stepNames = ["keys", "widget", "links", "signups", "payments"];
const reasons = [
  "app_not_running",
  "not_connected",
  "stripe_cli_missing",
  "stripe_not_forwarding",
  "edit_needed",
];
// A detail that isn't one of these is left out of the answer, without a word.
const filePath =
  /^(?![/~])(?:[\p{L}\p{N}._@()[\]+$-]+\/)*(?:[\p{L}\p{N}._@()[\]+$-]+\.(?:[cm]?[jt]sx?|css)|\.env(?:\.[a-z]+)*)$/u;
const details = {
  app_not_running:
    /^(?:npm|pnpm|yarn|bun)(?: run)? (?:dev|develop|start|serve)(?:[:_-](?:web|app|site|next|local|turbo|server|client|frontend))?$/,
  stripe_not_forwarding:
    /^(?:--all-snapshot --forward-to )?(?:localhost|127\.0\.0\.1|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,4}localhost)(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._-]+)*\/?$/,
  stripe_cli_missing: null,
  not_connected: filePath,
  edit_needed: filePath,
};
function kept({ detail, ...step }) {
  const allowed = step.reason ? details[step.reason] : filePath;
  return detail !== undefined && allowed?.test(detail) ? { ...step, detail } : step;
}
const ownKinds = ["credits", "gigabytes", "seats", "other"];
const laterReasons = ["no_subscription", "customer_not_found", "currency", "not_set_up", "failed"];
const invalid = () => Object.assign(new Error("invalid"), { status: 400, code: "invalid_request" });
const refuse = (status, code) => Object.assign(new Error(code), { status, code });

export async function startReferralsServer({
  reward = month,
  approve = "at_once",
  keys = [],
  port = 0,
} = {}) {
  const state = {
    reward,
    approve,
    requests: [],
    setups: new Map(),
    keys: new Set(keys),
    /** The request for each Live key, by the key's hash. */
    live: new Map(),
    /** Whether this workspace may not use Live. */
    suspended: false,
    code: null,
    customers: new Map(),
    friends: new Map(),
    /** What went back so far of each payment, by friend and payment. Null is all of it. */
    refunds: new Map(),
    /** Every payment of a friend, by its ID: whose, how much, and how much went back. */
    payments: new Map(),
    gifts: new Map(),
    /** Friends who joined a while ago without a payment. */
    unpaid: new Set(),
    opens: 0,
    checks: 0,
    progress: [],
    failures: [],
  };
  /** Makes the next matching requests fail: a status, or "drop" to cut the line. */
  const fail = (path, how, times = 1) => state.failures.push({ path, how, times });
  /** Something the app still has to hand over. */
  function addGift(person, friend) {
    const { kind, unitName, friendAmount, customerAmount } = friend.reward;
    const gift = {
      giftId: `rfg_${randomBytes(16).toString("hex")}`,
      for: person.for,
      personId: person.id,
      kind,
      amount: person.for === "friend" ? friendAmount : customerAmount,
      unitName,
      paymentId: person.for === "friend" ? null : friend.paymentId,
    };
    state.gifts.set(gift.giftId, { gift, friend, status: "waiting", freeAt: 0, answers: [] });
    return gift;
  }
  function earn(friend) {
    friend.status = "earned";
    const owner = [...state.customers].find(([, item]) => item.code === friend.code);
    if (owner) addGift({ for: "customer", id: owner[0] }, friend);
  }
  /** As if the time a gift is kept for one process, or waits after “later”, were over. */
  const handOutAgain = () => {
    for (const item of state.gifts.values()) item.freeAt = 0;
  };
  const newest = (code) =>
    [...state.friends.entries()].filter(([, friend]) => friend.code === code).at(-1);

  function setupAnswer(key) {
    const setup = state.setups.get(key);
    if (!setup) throw refuse(404, "not_found");
    if (setup.status === "pending" && Date.now() > Date.parse(setup.expiresAt))
      setup.status = "expired";
    if (setup.status === "pending" && state.approve === "at_once") approveSetup(setup.requestId);
    return { ...setup };
  }
  function approveSetup(requestId, status = "approved") {
    for (const [key, setup] of state.setups)
      if (setup.requestId === requestId) {
        setup.status = status;
        if (status === "approved") {
          setup.workspace = { id: "wrk_fixture000001", name: setup.projectName };
          state.keys.add(key);
        }
      }
  }
  /** A Live key that was allowed. `live` is whether Go Live was pressed. */
  const allowLiveKey = (key, { live = false } = {}) => {
    state.live.set(hashOf(key), { status: "approved", used: false, live });
    return state.live.get(hashOf(key));
  };
  /** Ends every Test key, as someone does on the Referrals page. */
  const revokeTestKeys = () => {
    for (const key of state.keys) if (key.startsWith("cm_test_")) state.keys.delete(key);
  };
  /** Ends every Live key, as turning Live off does. */
  const turnOff = () => {
    for (const request of state.live.values()) Object.assign(request, { ended: true, live: false });
  };
  /** Answers the newest request for a Live key, as a person would in the browser. */
  const answerLive = (status = "approved") => {
    const request = [...state.live.values()].at(-1);
    if (request?.status === "pending") request.status = status;
    return request;
  };
  function liveRequest(method, path, key, body) {
    const hash = path === "" && method === "POST" ? body?.keyHash : hashOf(key);
    if (path === "" && method === "POST") {
      if (key.startsWith("cm_live_")) throw refuse(403, "test_only");
      if (!state.keys.has(key)) throw refuse(401, "invalid_referral_key");
      if (state.suspended) throw refuse(403, "workspace_suspended");
      if (!only(body, ["keyHash"]) || !/^[a-f0-9]{64}$/.test(hash)) throw invalid();
      if (state.live.has(hash) && state.live.get(hash).project !== key)
        throw refuse(409, "setup_conflict");
      if (!state.live.has(hash)) {
        const live = [...state.live.values()].some((item) => item.live);
        for (const [other, item] of state.live)
          if (item.project === key && item.status === "pending") state.live.delete(other);
        state.live.set(hash, {
          project: key,
          requestId: `rlr_${hash.slice(0, 32)}`,
          projectName: "Fixture",
          pairingCode: `${hash.slice(32, 36)}-${hash.slice(36, 40)}`.toUpperCase(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          status: "pending",
          workspaceId: "wrk_fixture000001",
          applicationId: "app_fixture000001",
          saved: null,
          used: false,
          live,
        });
        const { project: _, ...first } = state.live.get(hash);
        return first;
      }
    }
    const request = state.live.get(hash);
    const begins = path === "" && method === "POST";
    if (!request || (request.ended && !begins)) throw refuse(401, "invalid_referral_key");
    if (request.status === "pending" && Date.now() > Date.parse(request.expiresAt))
      request.status = "expired";
    if (state.approve === "at_once") answerLive();
    if (path === "/saved" && method === "POST") {
      if (request.status !== "approved") throw refuse(409, "setup_not_approved");
      const named = /^https:\/\/(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/;
      if (
        !only(body, ["on", "site"]) ||
        !["vercel", "file"].includes(body.on) ||
        !(body.site === null || named.test(body.site))
      )
        throw refuse(422, "invalid_request");
      request.saved = body;
    }
    const { project: _, ...answer } = request;
    return answer;
  }
  function report(method, path, body, liveKey) {
    if (liveKey) liveKey.used = true;
    const on = liveKey?.live ?? true;
    if (method === "GET" && path === "")
      return { mode: liveKey ? "live" : "test", on, reward: on ? state.reward : null };
    if (!on) throw refuse(409, "not_live");
    if (method === "POST" && path === "/links") {
      if (!only(body, ["customerId", "name"]) || !id(body.customerId)) throw invalid();
      if (body.name !== undefined && typeof body.name !== "string") throw invalid();
      const known = state.customers.get(body.customerId);
      if (known) return { code: known.code, created: false };
      const stem = (body.name ?? "")
        .split(" ")[0]
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
      const taken = new Set([...state.customers.values()].map((customer) => customer.code));
      let code = stem.length >= 3 ? stem : randomBytes(4).toString("hex");
      for (let n = 2; taken.has(code); n += 1) code = `${stem}-${n}`;
      state.customers.set(body.customerId, { code, name: body.name ?? null });
      return { code, created: true };
    }
    if (method === "POST" && path === "/opens") {
      if (!only(body, ["code"]) || typeof body.code !== "string") throw invalid();
      const customer = [...state.customers.values()].find((item) => item.code === body.code);
      if (!customer) return { status: "unknown_link" };
      state.opens += 1;
      return {
        status: "found",
        code: customer.code,
        firstName: customer.name?.split(" ")[0] || null,
        reward: state.reward,
      };
    }
    if (method === "POST" && path === "/friends") {
      if (!only(body, ["code", "friendId"]) || typeof body.code !== "string" || !id(body.friendId))
        throw invalid();
      const known = state.friends.get(body.friendId);
      if (known) return { status: "already_joined", reward: known.reward };
      const owner = [...state.customers].find(([, item]) => item.code === body.code);
      if (!owner) return { status: "unknown_link", reward: null };
      if (owner[0] === body.friendId) return { status: "own_link", reward: null };
      const friend = {
        code: body.code,
        status: "joined",
        joinedAt: new Date().toISOString(),
        paidAt: null,
        waitsUntil: null,
        paymentId: null,
        reward: state.reward,
      };
      state.friends.set(body.friendId, friend);
      if (ownKinds.includes(state.reward.kind))
        addGift({ for: "friend", id: body.friendId }, friend);
      return { status: "joined", reward: state.reward };
    }
    const asked = /^\/friends\/([A-Za-z0-9._:-]+)$/.exec(path)?.[1];
    if (asked && method === "GET") {
      const friend = state.friends.get(asked);
      if (!friend) return { status: "not_referred" };
      const owner = [...state.customers].find(([, item]) => item.code === friend.code);
      return {
        status: "referred",
        customerId: owner?.[0] ?? null,
        rewardOpened: friend.paymentId !== null,
      };
    }
    if (method === "POST" && path === "/payments") {
      if (
        !only(body, ["friendId", "paymentId", "paidAt", "amount", "currency", "sameCard"]) ||
        !id(body.friendId) ||
        !id(body.paymentId) ||
        !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(body.paidAt) ||
        !count(body.amount) ||
        !/^[a-z]{3}$/.test(body.currency) ||
        ![true, false, null].includes(body.sameCard)
      )
        throw invalid();
      const friend = state.friends.get(body.friendId);
      if (!friend) return { status: "not_referred" };
      const { friendId, paymentId, amount, currency } = body;
      const known = state.payments.get(paymentId);
      if (known && known.friendId !== friendId) throw invalid();
      const back = state.refunds.get(`${friendId} ${paymentId}`);
      const refunded = back === undefined ? 0 : Math.min(amount, back ?? amount);
      if (!known) state.payments.set(paymentId, { friendId, amount, currency, refunded });
      if (friend.status === "joined") {
        friend.paymentId = body.paymentId;
        friend.paidAt = body.paidAt;
        friend.waitsUntil = new Date(Date.parse(body.paidAt) + 30 * 86_400_000).toISOString();
        friend.sameCard = body.sameCard;
        friend.status = refunded === amount ? "refunded" : body.sameCard ? "review" : "waiting";
      }
      return {
        status: known ? "already_recorded" : "recorded",
        reward: { status: friend.status, waitsUntil: friend.waitsUntil },
      };
    }
    if (method === "POST" && path === "/refunds") {
      if (
        !only(body, ["friendId", "paymentId", "amount"]) ||
        !id(body.friendId) ||
        !id(body.paymentId) ||
        !(body.amount === null || count(body.amount))
      )
        throw invalid();
      const friend = state.friends.get(body.friendId);
      if (!friend) return { status: "not_referred" };
      const about = `${body.friendId} ${body.paymentId}`;
      const before = state.refunds.get(about);
      // Reports can come in any order, and what went back only grows.
      if (before !== null && (body.amount === null || body.amount > (before ?? 0)))
        state.refunds.set(about, body.amount);
      const payment = state.payments.get(body.paymentId);
      if (payment?.friendId !== body.friendId) return { status: "no_reward" };
      const back = Math.min(payment.amount, body.amount ?? payment.amount);
      payment.refunded = Math.max(payment.refunded, back);
      if (friend.paymentId !== body.paymentId) return { status: "no_reward" };
      if (friend.status === "refunded") return { status: "reward_ended" };
      if (payment.refunded < payment.amount) return { status: "reward_kept" };
      const mine = [...state.gifts.values()].find(
        (item) => item.friend === friend && item.gift.for === "customer",
      );
      if (mine?.status === "given") return { status: "reward_kept" };
      if (mine) mine.status = "refunded";
      friend.status = "refunded";
      return { status: "reward_ended" };
    }
    if (method === "POST" && path === "/test-wait") {
      const friend = state.friends.get(body.friendId);
      if (!friend) return { status: "not_referred" };
      if (friend.status === "joined") return { status: "no_reward" };
      if (friend.status === "waiting") earn(friend);
      return { status: friend.status };
    }
    if (method === "POST" && path === "/checks") {
      if (!only(body, ["check"]) || body.check !== "payments") throw invalid();
      state.checks += 1;
      return { status: "recorded" };
    }
    if (method === "POST" && path === "/gifts/claim") {
      if (!only(body, ["stripe"]) || typeof body.stripe !== "boolean") throw invalid();
      const free = [...state.gifts.values()].filter(
        ({ gift, status, freeAt }) =>
          status === "waiting" && freeAt <= Date.now() && (body.stripe || gift.for === "friend"),
      );
      const claimed = free.slice(0, 10);
      for (const item of claimed) Object.assign(item, { freeAt: Date.now() + 300_000, held: true });
      return {
        gifts: claimed.map(({ gift }) => gift),
        unpaidFriends: body.stripe ? [...state.unpaid].slice(0, 10) : [],
      };
    }
    const giftId = /^\/gifts\/(rfg_[0-9a-f]{32})$/.exec(path)?.[1];
    if (giftId && method === "POST") {
      const { status, reason } = body ?? {};
      const item = state.gifts.get(giftId);
      if (
        !only(body, status === "later" ? ["status", "reason"] : ["status"]) ||
        !["given", "refunded", "later"].includes(status) ||
        (status === "later" && !laterReasons.includes(reason)) ||
        (status === "refunded" && item?.gift.for !== "customer")
      )
        throw invalid();
      if (!item) return { status: "unknown_gift" };
      if (item.status === "given") return { status: "already_given" };
      // Whoever comes late says nothing about the one who has it now.
      if (status === "later" && !item.held) return { status: "recorded" };
      item.held = false;
      item.answers.push(reason ?? status);
      if (status === "later") item.freeAt = Date.now() + 3_600_000;
      else item.status = status;
      if (status === "refunded") item.friend.status = "refunded";
      return { status: "recorded" };
    }
    const person = /^\/customers\/([A-Za-z0-9._:-]+)$/.exec(path)?.[1];
    if (person && method === "DELETE") {
      const known = [state.customers, state.friends]
        .map((people) => people.delete(person))
        .includes(true);
      return { status: known ? "erased" : "not_found" };
    }
    if (person && method === "GET") {
      const customer = state.customers.get(person);
      if (!customer) return { status: "no_link" };
      const friends = [...state.friends].filter(([, friend]) => friend.code === customer.code);
      const earned = friends.filter(([, friend]) => friend.status === "earned");
      return {
        status: "found",
        code: customer.code,
        reward: state.reward,
        friendCount: friends.length,
        earned: earned.length
          ? [
              {
                kind: state.reward.kind,
                unitName: state.reward.unitName,
                amount: earned.length * state.reward.customerAmount,
                rewards: earned.length,
              },
            ]
          : [],
        friends: friends.map(([friendId, friend]) => ({
          friendId,
          joinedAt: friend.joinedAt,
          status: friend.status,
          paidAt: friend.paidAt,
          waitsUntil: friend.waitsUntil,
          reward: friend.reward,
        })),
      };
    }
    throw refuse(404, "not_found");
  }
  function progress(body) {
    const sent = body?.steps;
    if (
      !only(body, ["steps", "appUrl", "code"]) ||
      !only(sent, stepNames) ||
      !stepNames.every((name) => sent[name]) ||
      !(body.code === null || typeof body.code === "string") ||
      !(
        body.appUrl === null ||
        /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9.-]+\.localhost)(?::\d+)?$/.test(
          body.appUrl,
        )
      )
    )
      throw invalid();
    for (const step of Object.values(sent))
      if (
        !only(step, ["status", "detail", "reason"]) ||
        !["waiting", "working", "done", "blocked"].includes(step.status) ||
        (step.status === "blocked") !== reasons.includes(step.reason) ||
        (step.detail !== undefined &&
          (step.detail.length > 120 || /\n|^\/|cm_test_rk_|sk_test_|whsec_/.test(step.detail)))
      )
        throw invalid();
    // The page only ever opens a link this key has made.
    const customer = [...state.customers.values()].find((item) => item.code === body.code);
    if (body.code !== null && !customer) throw refuse(422, "invalid_request");
    state.progress.push(body);
    state.code = body.code ?? state.code;
    const { code } = state;
    const steps = Object.fromEntries(
      Object.entries(body.steps).map(([name, step]) => [name, kept(step)]),
    );
    const friend = code ? newest(code) : undefined;
    return {
      projectName: "Fixture",
      reward: state.reward,
      appUrl: body.appUrl,
      code,
      customerName: [...state.customers.values()].find((item) => item.code === code)?.name ?? null,
      terminal: "running",
      steps: {
        ...steps,
        payments: state.checks
          ? { ...steps.payments, status: "done", reason: undefined }
          : steps.payments,
      },
      referral: {
        opened: state.opens > 0,
        friendId: friend?.[0] ?? null,
        status: friend?.[1].status ?? null,
      },
    };
  }

  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const { pathname } = new URL(request.url, "http://fixture");
    const key = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
    state.requests.push({ method: request.method, path: pathname, text });
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const failure = state.failures.find((item) => item.times > 0 && item.path.test(pathname));
    if (failure) {
      failure.times -= 1;
      if (failure.how === "drop") return request.socket.destroy();
      return send(failure.how, { error: { code: "service_unavailable", message: "fixture" } });
    }
    try {
      if (request.method === "GET" && /^\/cli\/referrals\/rsr_[a-f0-9]{32}$/.test(pathname)) {
        approveSetup(pathname.split("/").at(-1));
        response.writeHead(200, { "content-type": "text/plain" });
        return response.end("Connected. Go back to your terminal.");
      }
      // The first visit allows the newest Live key, and one after the site uses it goes Live.
      if (
        request.method === "GET" &&
        /^\/dashboard\/workspace\/setup\/\w+\/referrals$/.test(pathname)
      ) {
        const newest = answerLive();
        if (newest?.used) newest.live = true;
        response.writeHead(200, { "content-type": "text/plain" });
        return response.end(newest?.live ? "Live." : "Allowed. Go back to your terminal.");
      }
      if (!keyPattern.test(key)) throw refuse(401, "invalid_referral_key");
      if (request.method === "POST" && request.headers["content-type"] !== "application/json")
        throw refuse(415, "invalid_request");
      const body = text ? JSON.parse(text) : null;
      if (pathname === "/api/cli/referrals") {
        if (request.method === "POST") {
          if (!only(body, ["projectName"]) || !body.projectName?.trim()) throw invalid();
          const known = state.setups.get(key);
          if (known?.status === "approved" && !state.keys.has(key))
            throw refuse(401, "invalid_referral_key");
          if (known && known.projectName !== body.projectName) throw refuse(409, "setup_conflict");
          if (!known) {
            const hash = createHash("sha256").update(key).digest("hex");
            state.setups.set(key, {
              requestId: `rsr_${hash.slice(0, 32)}`,
              mode: "test",
              projectName: body.projectName,
              pairingCode: `${hash.slice(32, 36)}-${hash.slice(36, 40)}`.toUpperCase(),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              status: "pending",
              workspace: null,
            });
            const { ...first } = state.setups.get(key);
            return send(200, { data: first });
          }
        }
        return send(200, { data: setupAnswer(key) });
      }
      const forLive = /^\/api\/cli\/referrals\/live(|\/saved)$/.exec(pathname)?.[1];
      if (forLive !== undefined)
        return send(200, { data: liveRequest(request.method, forLive, key, body) });
      const liveKey = state.live.get(hashOf(key));
      if (liveKey?.status !== "approved" && !state.keys.has(key))
        throw refuse(401, "invalid_referral_key");
      if (pathname === "/api/cli/referrals/progress" && request.method === "POST")
        return send(200, { data: progress(body) });
      const path = /^\/api\/v1\/referrals(\/.*)?$/.exec(pathname);
      if (!path) throw refuse(404, "not_found");
      return send(200, { data: report(request.method, path[1] ?? "", body, liveKey) });
    } catch (error) {
      return send(error.status ?? 400, {
        error: { code: error.code ?? "invalid_request", message: "fixture", request_id: "req_1" },
      });
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    apiUrl: `${url}/api/v1`,
    state,
    fail,
    approveSetup,
    allowLiveKey,
    answerLive,
    revokeTestKeys,
    turnOff,
    handOutAgain,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
