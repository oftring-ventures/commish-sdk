import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

// An in-memory stand-in for the addresses of Commish that a terminal makes passes with,
// strict about what it accepts. Tests start it; nothing here talks to a network.
const only = (value, names) =>
  value !== null &&
  typeof value === "object" &&
  Object.keys(value).every((name) => names.includes(name));
const text = (value, most) =>
  typeof value === "string" && value.trim() !== "" && [...value].length <= most;
const months = (value) => value === null || (Number.isInteger(value) && value >= 1 && value <= 60);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const finishes = ["commish", "light", "own", "ink", "steel", "brass"];
const words = (pass) =>
  uuid.test(pass.requestId) &&
  text(pass.person, 40) &&
  text(pass.gives, 40) &&
  months(pass.months) &&
  (pass.note === null || text(pass.note, 140)) &&
  finishes.includes(pass.finish) &&
  ["code", "app"].includes(pass.entry);
const letters = "23456789abcdefghjkmnpqrstvwxyz";
const random = (length) => Array.from(randomBytes(length), (n) => letters[n % 30]).join("");
const address = /\b[a-z0-9-]+\.(?:com|app|io)\b/i;
const refuse = (status, code) => Object.assign(new Error(code), { status, code });

export async function startPassesServer({ approve = "at_once", maker = {} } = {}) {
  const state = {
    approve,
    maker: {
      business: "Driftnote",
      logo: true,
      sender: {
        website: "https://driftnote.app",
        firstName: "Dana",
        about: null,
        color: "#1f7a5c",
      },
      website: null,
      turnedOff: false,
      app: false,
      last: null,
      ...maker,
    },
    settled: { entry: null, finish: null },
    /** Every key that asked, with how it stands. */
    terminals: new Map(),
    apps: new Map(),
    /** What pressing the button on a pass brought: the pass, by its ticket. */
    tickets: new Map(),
    /** Who used a pass, by the pass's ID. */
    customers: new Map(),
    codes: [],
    usedCodes: new Set(),
    passes: [],
    limit: 20,
    /** What was asked, without the key. */
    calls: [],
    failures: [],
    /** While this isn’t done, nothing is answered. */
    hold: null,
  };
  const fail = (path, how, times = 1) => state.failures.push({ path, how, times });
  /** Someone presses the button in the browser. */
  const answer = (status = "signed_in", settled = state.settled) => {
    for (const terminal of state.terminals.values())
      if (terminal.status === "waiting") Object.assign(terminal, { status, settled });
  };
  const signOutAll = () => state.terminals.clear();
  /** Someone allows every app that asks, or refuses it. */
  const answerApps = (status = "connected") => {
    for (const app of state.apps.values()) if (app.status === "waiting") app.status = status;
  };
  /** Someone presses the button on a pass. Answers with what they arrive with. */
  const press = (pass) => {
    const ticket = randomBytes(32).toString("base64url");
    state.tickets.set(ticket, { goodThrough: null, ...pass });
    return ticket;
  };
  const left = ({ gives, months: length }) =>
    state.codes.filter(
      (item) => item.gives.toLowerCase() === gives.toLowerCase() && item.months === length,
    );
  const addCodes = (gives, length, codes) => {
    for (const code of codes)
      if (!state.usedCodes.has(code) && !state.codes.some((item) => item.code === code))
        state.codes.push({ gives, months: length, code });
  };
  const signedIn = (key) => {
    const terminal = state.terminals.get(key);
    if (terminal?.status !== "signed_in") throw refuse(401, "signed_out");
    return terminal;
  };
  const makerNow = () => {
    const lists = new Map();
    for (const { gives, months: length } of state.codes) {
      const name = `${gives.toLowerCase()} ${length}`;
      const list = lists.get(name) ?? { gives, months: length, left: 0 };
      list.left += 1;
      lists.set(name, list);
    }
    return { ...state.maker, codes: [...lists.values()] };
  };
  const shown = ({ requestId: _, code: __, ...pass }) => ({
    ...pass,
    needsApp: pass.entry === "app" && !state.maker.app && pass.status !== "revoked",
    link: `${server.origin}/for/${pass.address}`,
  });

  function signIn(key, body) {
    const { pass } = body;
    if (
      !only(body, ["computer", "agent", "pass"]) ||
      !text(body.computer, 60) ||
      typeof body.agent !== "boolean" ||
      !(
        pass === null ||
        (only(pass, [
          "requestId",
          "person",
          "gives",
          "months",
          "note",
          "finish",
          "entry",
          "needsCode",
        ]) &&
          words(pass) &&
          typeof pass.needsCode === "boolean")
      )
    )
      throw refuse(422, "invalid_request");
    let terminal = state.terminals.get(key);
    if (terminal?.status === "signed_in") throw refuse(409, "request_decided");
    // The same key asks for the same thing, or for nothing.
    if (terminal && JSON.stringify(terminal.body) !== JSON.stringify(body))
      throw refuse(409, "request_conflict");
    if (!terminal) {
      const id = random(12);
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      terminal = { status: "waiting", id, expiresAt, body, settled: null };
      state.terminals.set(key, terminal);
    }
    if (state.approve === "at_once") answer();
    const { id, expiresAt } = terminal;
    return {
      id,
      kind: "terminal",
      agent: body.agent,
      status: "waiting",
      expiresAt,
      pass: null,
      ...link(id),
    };
  }
  function read(key) {
    const terminal = state.terminals.get(key);
    if (!terminal || Date.parse(terminal.expiresAt) < Date.now()) throw refuse(401, "signed_out");
    if (terminal.status !== "signed_in") return { status: terminal.status };
    return {
      status: "signed_in",
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      settled: terminal.settled,
      maker: makerNow(),
    };
  }
  const link = (id) => ({
    url: `${server.origin}/passes/${id}`,
    code: `${id.slice(0, 4)}-${id.slice(4, 8)}`.toUpperCase(),
  });
  function connect(key, body) {
    if (!only(body, ["project"]) || !text(body.project, 60)) throw refuse(422, "invalid_request");
    let app = state.apps.get(key);
    if (app && app.status !== "revoked" && app.project !== body.project)
      throw refuse(409, "request_conflict");
    if (!app || app.status === "revoked") {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      app = { status: "waiting", id: random(12), expiresAt, project: body.project };
      state.apps.set(key, app);
    }
    if (state.approve === "at_once") answerApps();
    const { id, status, expiresAt } = app;
    return { id, kind: "app", agent: false, status, expiresAt, pass: null, ...link(id) };
  }
  function appNow(key) {
    const app = state.apps.get(key);
    if (!app || app.status === "revoked") throw refuse(401, "invalid_pass_key");
    if (app.status !== "connected") return { status: app.status };
    const { business, sender } = state.maker;
    return { status: "connected", business, website: sender?.website ?? null };
  }
  function redeem(key, body) {
    if (state.apps.get(key)?.status !== "connected") throw refuse(401, "invalid_pass_key");
    if (
      !only(body, ["ticket", "customer"]) ||
      !/^[A-Za-z0-9_-]{43}$/.test(body.ticket) ||
      !/^[a-f0-9]{64}$/.test(body.customer)
    )
      throw refuse(422, "invalid_request");
    const pass = state.tickets.get(body.ticket);
    if (!pass) return { status: "unknown" };
    const owner = state.customers.get(pass.id) ?? body.customer;
    if (owner !== body.customer) return { status: "taken" };
    state.customers.set(pass.id, owner);
    return { status: "redeemed", pass };
  }
  function make(body) {
    const { action: _, codes, color, ...pass } = body;
    if (
      !only(pass, ["requestId", "person", "gives", "months", "note", "finish", "entry"]) ||
      !words(pass) ||
      !(color === null || /^#[0-9a-f]{6}$/.test(color)) ||
      !Array.isArray(codes) ||
      !codes.every((code) => /^\S{1,200}$/.test(code))
    )
      throw refuse(422, "invalid_request");
    const before = state.passes.find((made) => made.requestId === pass.requestId);
    if (before) {
      if (before.person !== pass.person) throw refuse(409, "request_conflict");
      return { status: "made", pass: shown(before), codesLeft: left(pass).length };
    }
    if (state.maker.turnedOff) return { status: "turned_off" };
    if (!state.maker.sender) return { status: "details_needed" };
    const bad = ["person", "gives", "note"].find((name) =>
      address.test((pass[name] ?? "").replaceAll("driftnote.app", "")),
    );
    if (bad) return { status: "address_in_text", field: bad };
    if (state.passes.length >= state.limit) return { status: "daily_limit", limit: state.limit };
    addCodes(pass.gives, pass.months, codes);
    let code = null;
    if (pass.entry === "code") {
      const [next] = left(pass);
      if (!next) return { status: "codes_needed" };
      state.codes.splice(state.codes.indexOf(next), 1);
      state.usedCodes.add(next.code);
      code = next.code;
    }
    const made = {
      ...pass,
      id: `pas_${randomBytes(16).toString("hex")}`,
      status: "made",
      address: `driftnote-${random(10)}`,
      color,
      code,
      goodThrough: pass.months === null ? null : "2027-12-31",
      createdAt: new Date(Date.now() + state.passes.length).toISOString(),
      openedAt: null,
      claimedAt: null,
      revokedAt: null,
    };
    state.passes.push(made);
    state.maker.last = {
      gives: pass.gives,
      months: pass.months,
      finish: pass.finish,
      entry: pass.entry,
    };
    return { status: "made", pass: shown(made), codesLeft: left(pass).length };
  }
  function revoke({ id }) {
    const pass = state.passes.find((made) => made.id === id);
    if (!pass) throw refuse(404, "pass_not_found");
    if (["claimed", "expired"].includes(pass.status))
      return { status: pass.status, pass: shown(pass) };
    pass.status = "revoked";
    if (pass.code) state.codes.unshift({ gives: pass.gives, months: pass.months, code: pass.code });
    return { status: "revoked", pass: shown(pass) };
  }
  function list(before) {
    const all = [...state.passes]
      .reverse()
      .filter((pass) => !before || pass.createdAt < before)
      .map((pass) => ({ ...shown(pass), logoOf: null }));
    return { passes: all.slice(0, 50), more: all.length > 50, turnedOff: false };
  }

  const http = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const failure = state.failures.find(({ path }) => url.pathname.endsWith(path));
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    state.calls.push({ method: request.method, path: url.pathname, body });
    const [, key, of] =
      /^Bearer (cm_(term|pass)_[A-Za-z0-9_-]{43})$/.exec(request.headers.authorization) ?? [];
    try {
      const run = () => {
        const at = `${request.method} ${url.pathname}`;
        if (of === "pass") {
          if (at === "POST /api/cli/passes/app") return connect(key, body);
          if (at === "GET /api/cli/passes/app") return appNow(key);
          if (at === "POST /api/v1/passes/redeem") return redeem(key, body);
        }
        if (of !== "term") throw refuse(401, "signed_out");
        if (at === "POST /api/cli/passes/sign-in") return signIn(key, body);
        if (at === "GET /api/cli/passes/sign-in") return read(key);
        if (at === "DELETE /api/cli/passes/sign-in") {
          if (!state.terminals.delete(key)) throw refuse(401, "signed_out");
          return { status: "signed_out" };
        }
        signedIn(key);
        if (at === "GET /api/cli/passes") return list(url.searchParams.get("before"));
        if (at === "POST /api/cli/passes")
          return body.action === "revoke" ? revoke(body) : make(body);
        throw refuse(404, "not_found");
      };
      await state.hold;
      if (failure) {
        failure.times -= 1;
        if (!failure.times) state.failures.splice(state.failures.indexOf(failure), 1);
        // The answer that gets lost: the work is done, and nobody hears of it.
        if (failure.how === "lost") {
          run();
          return request.socket.destroy();
        }
        throw refuse(failure.how, failure.how === 429 ? "rate_limited" : "service_unavailable");
      }
      send(200, { data: run() });
    } catch (error) {
      if (!error.status) throw error;
      send(error.status, { error: { code: error.code, message: error.code } });
    }
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const server = {
    origin: `http://127.0.0.1:${http.address().port}`,
    state,
    fail,
    answer,
    answerApps,
    press,
    signOutAll,
    addCodes,
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections();
        http.close(resolve);
      }),
  };
  return server;
}
