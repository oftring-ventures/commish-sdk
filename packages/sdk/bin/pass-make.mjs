import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { CliError, fail } from "./cli-http.mjs";
import { cardLines, cardSize } from "./pass-card.mjs";
import { passClient } from "./pass-client.mjs";
import { askPick, askText, openKeyboard, openScreen, wentBack } from "./pass-screen.mjs";
import { openPassState, passFile, samePerson } from "./pass-state.mjs";
import {
  firstName,
  fit,
  goodThrough,
  lasting,
  lengthOf,
  lines,
  monthAndYear,
  width,
} from "./pass-text.mjs";
import { defaultServer, temporary } from "./referrals-run.mjs";

// Makes one pass. The first time, everything about the pass is asked here and everything
// about the business in the browser. After that, only the note is asked.
export const limits = { person: 40, gives: 40, note: 140 };
const terms = [
  { value: 3, label: "3 months" },
  { value: 6, label: "6 months" },
  { value: 12, label: "1 year" },
  { value: null, label: "For good" },
];
const entries = [
  { value: "code", label: "With a code from your checkout" },
  { value: "app", label: "My app lets them in" },
];
const inStripe = "In Stripe, it’s a promotion code.";
export const codesIn = (text) => [...new Set(text.split(/[\s,;]+/).filter(Boolean))];
export function badCodes(codes) {
  if (codes.length > 1000) return "Paste up to 1,000 codes at a time.";
  return codes.some((code) => lengthOf(code) > 200)
    ? "A code can be up to 200 characters."
    : undefined;
}
export const addressInText = (website) =>
  `Take out the web address. Only your own${website ? `, ${new URL(website).hostname},` : ""} can be on a pass. If it isn’t one, add a space after the dot.`;

/** What an owner or admin will know this computer by. */
export function computerName(name = hostname()) {
  const [first] = name.split(".");
  return /[^\d]/.test(first) ? first.slice(0, 60) : "This computer";
}

/** This computer's state, and how it stands with Commish. */
export function openPasses(options, tools) {
  const { env, home = homedir() } = tools;
  const state = openPassState(
    passFile(options.server, defaultServer, { env, home }),
    options.server,
  );
  const client = () => passClient(options.server, state.key, tools);
  return {
    state,
    client,
    /** What making a pass starts from, or null while nobody allowed this computer. */
    async standing() {
      for (let tries = 2; state.key && tries; tries -= 1) {
        let answer;
        try {
          answer = await client().read();
        } catch (error) {
          if (error.message !== "signed_out") throw error;
        }
        if (answer?.status === "signed_in") {
          state.allowed(answer.settled);
          return answer;
        }
        if (answer?.status === "waiting") return null;
        // Another command may have signed in again since this one started.
        if (!state.renew()) continue;
        if (answer) fail("setup_denied");
        return null;
      }
      return null;
    },
  };
}

/** Looks every two seconds, until someone has answered in the browser. */
async function answered(passes, { until, sleep, stopped = () => false }) {
  const expires = Date.parse(passes.state.request.expiresAt);
  while (!stopped()) {
    let pause = 2000;
    try {
      const answer = await passes.client().read();
      if (answer.status !== "waiting") return answer;
    } catch (error) {
      if (error.message === "signed_out") fail("setup_expired");
      if (!temporary(error)) throw error;
      pause = (error.detail.retryAfter ?? 5) * 1000;
    }
    if (Date.now() >= expires) fail("setup_expired");
    if (Date.now() >= until) return null;
    await sleep(Math.max(0, Math.min(pause, Math.min(until, expires) - Date.now())));
  }
  return null;
}
/** The page for this computer, with what its first pass will say. The same again gets the same. */
async function askForAccess(passes, pass, agent) {
  const { state } = passes;
  const wanted = pass && {
    requestId: pass.requestId,
    person: pass.person,
    gives: pass.gives,
    months: pass.months,
    note: pass.note,
    finish: pass.finish,
    entry: pass.entry,
  };
  const asked = JSON.stringify(wanted);
  for (let tries = 4; ; tries -= 1) {
    const open = state.request;
    // Allowing is for the whole computer, so one page is enough for all a script makes.
    const same = open?.asked === asked;
    if (open && (same || (agent && open.requestId !== wanted?.requestId)))
      return { request: open, isNew: !same };
    if (open) {
      // The pass is another one now. Nobody should allow the old one.
      await passes
        .client()
        .signOut()
        .catch(() => {});
      if (!state.renew()) continue;
    }
    if (!state.key) {
      state.renew();
      // Another command was here first after all.
      if (state.request) continue;
    }
    try {
      const request = await passes.client().signIn({
        computer: computerName(),
        agent,
        pass: wanted && {
          ...wanted,
          needsCode: agent && pass.entry === "code" && !pass.codes.length,
        },
      });
      const kept = { ...request, asked, requestId: wanted?.requestId ?? null };
      if (state.asked(kept)) return { request: kept, isNew: true };
    } catch (error) {
      if (!["request_conflict", "request_decided"].includes(error.message) || tries === 1)
        throw error;
      // This key has asked for something else: in another command, or in an earlier one that
      // never heard the answer.
      state.renew();
    }
    if (tries === 1) fail("setup_file_conflict");
  }
}
function settle(passes, answer) {
  if (answer.status === "denied") {
    passes.state.renew();
    fail("setup_denied");
  }
  passes.state.allowed(answer.settled);
  return answer;
}

/** The part of the terminal where a person is asked, with the card above it. */
function openDesk({ look, stdin, stdout, openBrowser, stop }, signal) {
  const screen = openScreen(stdout);
  const keyboard = openKeyboard(stdin, stdout, { signal, stop });
  const desk = { look, screen, keyboard };
  const card = (face, back) => {
    const size = cardSize(screen.size);
    if (!size) return [];
    // A small window has no line to spare.
    return [...(size === "large" ? [""] : []), ...cardLines(look, face, { back, size })];
  };
  const room = () => Math.min(screen.size.columns, 76) - 2;
  const words = (text) => lines(text, room());
  return {
    ...desk,
    card,
    words,
    openBrowser,
    say: (face, text) => screen.show(() => ({ lines: [...card(face), "", look.dim(text)] })),
    close() {
      keyboard.close();
      screen.close();
    },
  };
}
/** What a pass being made looks like. What nobody has said yet says what goes there. */
function faceOf(pass, maker) {
  const sender = maker?.sender;
  const business = maker?.business ?? "Your business";
  const until = pass.months === undefined ? null : goodThrough(pass.months);
  return {
    business,
    person: pass.person || "Their name",
    gives: pass.gives ?? "",
    until: until ? monthAndYear(until) : "",
    note: pass.note ?? "",
    from: maker ? (sender?.firstName ? `${sender.firstName}, ${business}` : business) : "",
    finish: pass.finish ?? "commish",
    color: sender?.color ?? null,
  };
}

/** The questions about a pass, in order. */
function questionsFor(pass, { again = false, out = false, going = false } = {}) {
  const name = firstName(pass.person ?? "") || "they";
  return [
    {
      id: "person",
      title: "Who is it for?",
      hint: going ? "This one isn’t made yet" : "Their first and last name",
      most: limits.person,
      check: (value) => (value ? undefined : "Say who gets it. Their name goes on the card."),
    },
    {
      id: "gives",
      title: `What does ${name} get?`,
      hint: "Such as Driftnote Pro",
      most: limits.gives,
      check: (value) => (value ? undefined : "Say what they get, such as a plan name."),
    },
    { id: "months", title: "For how long?", options: terms, start: 12 },
    {
      id: "note",
      title: "A note for the back of the card",
      hint: again ? "Optional. Everything else is like last time." : "Optional",
      most: limits.note,
      back: true,
      check: () => undefined,
    },
    { id: "entry", title: `How does ${name} get in?`, options: entries, start: "code" },
    ...(pass.entry === "code"
      ? [
          {
            id: "codes",
            title: out
              ? "Paste one or more"
              : `Paste a code that makes ${pass.gives} free ${lasting(pass.months)}`,
            hint: out
              ? `Each should work once. ${inStripe}`
              : `It should work once. Paste several for later passes. ${inStripe}`,
            check: (value) =>
              codesIn(value).length
                ? badCodes(codesIn(value))
                : out
                  ? "Paste a code to go on, or press Control C to stop."
                  : `Paste a code, so ${name} can get in.`,
          },
        ]
      : []),
  ];
}
const labelOf = (options, value) => options.find((option) => option.value === value)?.label;
/** An answered question, folded to one line. */
function foldedLine(look, question, pass, room) {
  const { id, title } = question;
  const value = pass[id];
  let said = value;
  let asked = title;
  if (question.options) said = labelOf(question.options, value) ?? "";
  if (id === "note") said = value ? `“${value}”` : "No note";
  if (id === "codes") {
    asked = value.length > 1 ? "Codes" : "Code";
    const name = firstName(pass.person);
    said =
      value.length > 1 ? `${value.length} codes. ${name} gets the first.` : `1 code, for ${name}`;
  }
  const left = Math.max(12, room - 4 - width(asked));
  return `${look.tone("mint", "✓")} ${look.dim(asked)}  ${fit(said, left)}`;
}

/**
 * Asks everything in `ids`, with a way back. `atEnd` starts at the last one, for someone
 * who came back to change it.
 */
async function askFor(desk, pass, ids, { maker, atEnd = false, intro = [], wrong, ...how } = {}) {
  const listed = () => questionsFor(pass, how).filter(({ id }) => ids.includes(id));
  const { look } = desk;
  let at = atEnd ? listed().length - 1 : 0;
  let problem = wrong;
  const drafts = {};
  while (at < listed().length) {
    const all = listed();
    const question = all[at];
    const { id } = question;
    const above = (value) => {
      const now = { ...pass, [id]: id === "codes" ? pass.codes : value };
      // Only what is known is on the card, and the rest as it is being typed.
      for (const later of all.slice(at + 1)) if (later.id !== "codes") delete now[later.id];
      const room = Math.min(desk.screen.size.columns, 76);
      return [
        // Someone who gave only a name sees it on the card until they write the note.
        ...desk.card(faceOf(now, maker), question.back && (Boolean(value) || !how.again)),
        ...intro.flatMap((text) => ["", ...desk.words(text)]),
        ...(at ? [""] : []),
        ...all.slice(0, at).map((earlier) => foldedLine(look, earlier, pass, room)),
      ];
    };
    const value = drafts[id] ?? (id === "codes" ? pass.codes.join(" ") : pass[id]);
    const answer = await (question.options ? askPick : askText)(desk, {
      ...question,
      value: value === undefined ? question.start : (value ?? (question.options ? null : "")),
      above,
      back: at > 0,
      problem,
      leave: (typed) => {
        drafts[id] = typed;
      },
    });
    problem = undefined;
    if (answer === wentBack) at -= 1;
    else {
      delete drafts[id];
      if (id === "codes") pass.codes = codesIn(answer);
      else pass[id] = id === "note" ? answer || null : answer;
      at += 1;
    }
  }
}

/** Sends a person to the browser and waits for them. False when they went back instead. */
async function visitPage(desk, passes, pass, { until, sleep, mayGoBack, maker, back }) {
  const { look } = desk;
  const { request } = await askForAccess(passes, pass, false);
  const face = pass && faceOf(pass, maker);
  const name = pass && firstName(pass.person);
  const page = look.bold(request.url.replace(/^https:\/\//, ""));
  let opened = false;
  let over = false;
  const lines = () => {
    const first = back
      ? desk.words("This computer was signed out, as it is every 30 days.")
      : [
          look.bold("That’s the pass. Next, who it’s from."),
          ...desk.words("In your browser: a free account, then your business name and website."),
          ...desk.words(`You do this once. ${name} gets nothing until you send it.`),
        ];
    return [
      ...(face && !back ? [...desk.card(face), ""] : []),
      ...(opened
        ? [
            "Waiting for you in the browser.",
            "",
            look.dim("Closed it? Press Enter to open it again:"),
          ]
        : [...first, "", `Press ${look.bold("Enter")} to ${back ? "sign in at" : "open"}`]),
      page,
      look.dim(`The page should show ${request.code}.`),
      ...(mayGoBack && !opened ? ["", look.dim("Esc to go back")] : []),
    ];
  };
  const draw = () => desk.screen.show(() => ({ lines: lines() }));
  draw();
  const answer = await desk.keyboard
    .during(answered(passes, { until, sleep, stopped: () => over }), (key, resolve) => {
      if (key.name === "return" || key.name === "enter") {
        void desk.openBrowser(request.url);
        opened = true;
        draw();
      } else if (key.name === "escape" && mayGoBack && !opened) resolve(false);
    })
    .finally(() => {
      over = true;
    });
  if (answer === false) return false;
  if (!answer) fail("approval_pending");
  return settle(passes, answer);
}

/** What an earlier run left for the same person, with what this one says instead. */
function startPass(options, kept, person = options.person) {
  const given = Object.fromEntries(
    Object.entries(options.pass).filter(([, value]) => value !== undefined),
  );
  const entry = given.codes?.length ? "code" : (given.entry ?? kept?.entry);
  const codes = given.codes?.length ? given.codes : (kept?.codes ?? []);
  return {
    pass: {
      requestId: randomUUID(),
      ...kept,
      ...given,
      ...(person ? { person } : {}),
      ...(entry ? { entry } : {}),
      codes,
    },
    /** Said this time, or for this very pass: not simply the same as the last one. */
    own: Boolean(kept?.gives || given.gives || given.months !== undefined),
  };
}
const without = (pass, ids) =>
  ids.filter((id) => (id === "codes" ? !pass.codes.length : pass[id] === undefined));
const everything = ["person", "gives", "months", "note", "entry", "codes"];

export async function makePass(options, tools) {
  const { person, notify, sleep, signal, copy } = tools;
  const started = Date.now();
  const passes = openPasses(options, tools);
  const { state } = passes;
  const desk = person && openDesk(person, signal);
  // Without a person to ask, a pass is only gone on with when it is named.
  const kept = desk || options.person ? state.unfinished(options.person) : null;
  // The one that a page in the browser is about. Going on with it needs no question.
  const onPage = Boolean(kept) && state.request?.requestId === kept.requestId;
  let { pass, own } = startPass(options, kept);
  const missing = (names) => {
    if (names.length) throw new CliError("missing_input", { missing: names });
  };
  // An agent can't be left waiting for an hour: its shell gives up long before that.
  const patience = (isNew) =>
    started + 1000 * (options.waitSeconds ?? (person ? 3600 : isNew ? 0 : 100));
  /** Nobody named someone, and there is a pass that was never made: is it for them? */
  const whose = async (how) => {
    if (!desk || !kept || options.person || onPage) return;
    const draft = { ...pass };
    await askFor(desk, draft, ["person"], { ...how, going: true });
    if (samePerson(draft.person, kept.person)) pass.person = draft.person;
    else ({ pass, own } = startPass(options, null, draft.person));
  };
  try {
    let here = await passes.standing();
    let intro = [];
    let first = false;
    if (!here && state.signedIn) {
      if (desk) {
        if (options.person) state.start(pass);
        here = await visitPage(desk, passes, null, { until: patience(), sleep, back: true });
      } else {
        missing(pass.person ? [] : ["<their name>"]);
        state.start(pass);
        const { request, isNew } = await askForAccess(passes, null, true);
        here = await waitWithout(passes, request, patience(isNew), { notify, sleep, back: true });
        if (!here.maker) return here;
      }
      intro = ["Signed in for another 30 days."];
    } else if (!here) {
      first = true;
      if (desk) {
        // Said now, and not after every question: this computer can keep what it is told.
        if (!state.key) state.renew();
        await whose();
        const ids = without(pass, everything);
        await askFor(desk, pass, ids);
        fillIn(pass);
        while (!here) {
          state.start(pass);
          here = await visitPage(desk, passes, pass, {
            until: patience(),
            sleep,
            mayGoBack: questionsFor(pass).some(({ id }) => ids.includes(id)),
          });
          if (!here) await askFor(desk, pass, ids, { atEnd: true });
        }
      } else {
        missing([...(pass.person ? [] : ["<their name>"]), ...(pass.gives ? [] : ["--gives"])]);
        fillIn(pass);
        state.start(pass);
        const { request, isNew } = await askForAccess(passes, pass, true);
        here = await waitWithout(passes, request, patience(isNew), { notify, sleep });
        if (!here.maker) return here;
      }
    }

    const { maker } = here;
    if (maker.turnedOff) fail("turned_off");
    const { last } = maker;
    if (!first) {
      await whose({ maker, intro });
      const asks = pass.person ? [] : ["person"];
      if (last) {
        pass.gives ??= last.gives;
        if (pass.months === undefined) pass.months = last.months;
        pass.entry ??= last.entry;
        pass.finish ??= last.finish;
      } else asks.push(...without(pass, ["gives", "months"]));
      asks.push(...without(pass, ["note"]));
      if (!last) asks.push(...without(pass, ["entry"]));
      if (!desk)
        missing([...(pass.person ? [] : ["<their name>"]), ...(pass.gives ? [] : ["--gives"])]);
      if (desk && asks.length)
        await askFor(desk, pass, asks, { maker, intro, again: Boolean(last) && !own });
      fillIn(pass, maker);
    }
    // What someone chose on the page is newer than what the command says again.
    const settled = state.settled(pass.requestId);
    pass.entry = settled.entry ?? pass.entry;
    pass.finish = settled.finish ?? pass.finish;
    const website = maker.sender?.website ?? null;
    const left =
      maker.codes.find(
        (list) =>
          list.months === pass.months && list.gives.toLowerCase() === pass.gives.toLowerCase(),
      )?.left ?? 0;
    // One that was asked for before can be made already, with the last code: Commish knows.
    const goesOn = pass.requestId === kept?.requestId;
    let codesNeeded = pass.entry === "code" && !left && !pass.codes.length && !goesOn;
    let used = false;
    for (;;) {
      if (codesNeeded) {
        if (!desk) {
          state.start(pass);
          return { version: 1, status: "codes_needed", used, ...wordsOf(pass) };
        }
        pass.codes = [];
        await askFor(desk, pass, ["codes"], {
          maker,
          out: true,
          intro: [
            used
              ? "Those codes were used before."
              : `No codes left for ${pass.gives}, so ${firstName(pass.person)}’s pass isn’t made yet.`,
          ],
        });
        codesNeeded = false;
      }
      // Kept first: when the answer gets lost, the same pass is asked for again.
      state.start(pass);
      desk?.say(faceOf(pass, maker), `Making ${firstName(pass.person)}’s pass…`);
      const answer = await passes.client().make({
        requestId: pass.requestId,
        person: pass.person,
        gives: pass.gives,
        months: pass.months,
        note: pass.note,
        finish: pass.finish,
        color: pass.finish === "own" ? (maker.sender?.color ?? null) : null,
        entry: pass.entry,
        codes: pass.entry === "code" ? pass.codes : [],
      });
      if (answer.status === "made") {
        const made = answer.pass;
        try {
          state.finish(pass.requestId);
        } catch {
          // The pass is made, and its link matters more. Asked for again, it is the same one.
        }
        const { business } = maker;
        return {
          version: 1,
          status: made.needsApp ? "needs_app" : "made",
          business,
          pass: shown(made),
          ...(made.entry === "app" || pass.entry === "app" ? {} : { codesLeft: answer.codesLeft }),
          likeLastTime: !first && Boolean(last) && !own,
          // An answer that got lost: the pass was made then, with what it was told then.
          madeBefore:
            pass.requestId === kept?.requestId &&
            ["gives", "months", "note"].some((name) => (made[name] ?? null) !== pass[name]),
          copied: Boolean(desk && !made.needsApp && (await copy(made.link))),
          ...(desk
            ? { card: desk.card(faceOf({ ...pass, ...made }, maker)), person: made.person }
            : {}),
        };
      }
      if (answer.status === "codes_needed") {
        used = pass.codes.length > 0;
        codesNeeded = true;
      } else if (answer.status === "address_in_text") {
        if (!desk || !Object.hasOwn(limits, answer.field))
          throw new CliError("address_in_text", { field: answer.field, website });
        await askFor(desk, pass, [answer.field], { maker, wrong: addressInText(website) });
      } else throw new CliError(answer.status, answer.limit ? { limit: answer.limit } : {});
    }
  } finally {
    desk?.close();
  }
}
/** What nobody has to say, because most passes are alike. */
function fillIn(pass, maker) {
  if (pass.months === undefined) pass.months = 12;
  pass.note ??= null;
  pass.entry ??= "code";
  pass.finish ??= maker?.sender?.color ? "own" : "commish";
}
const wordsOf = ({ person, gives, months }) => ({ person, gives, months });
/** What a script gets. A pass that can't let anyone in yet has no link to send. */
export const shown = (pass) => ({
  id: pass.id,
  status: pass.status,
  person: pass.person,
  gives: pass.gives,
  months: pass.months,
  goodThrough: pass.goodThrough ?? null,
  note: pass.note ?? null,
  finish: pass.finish,
  ...(pass.needsApp ? { needsApp: true } : { link: pass.link }),
  createdAt: pass.createdAt,
});

/** The same wait for a script or a coding agent, which has to pass the page on. */
async function waitWithout(passes, request, until, { notify, sleep, back = false }) {
  const page = {
    approvalUrl: request.url,
    pairingCode: request.code,
    requestExpiresAt: request.expiresAt,
    signedInBefore: back,
  };
  if (until > Date.now()) notify({ status: "authorization_required", ...page });
  const answer = await answered(passes, { until, sleep });
  return answer ? settle(passes, answer) : { version: 1, status: "waiting", ...page };
}
