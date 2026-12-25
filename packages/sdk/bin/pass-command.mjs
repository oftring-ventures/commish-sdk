import { spawn } from "node:child_process";
import { addAbortSignal } from "node:stream";
import { argumentsFor, CliError, fail } from "./cli-http.mjs";
import { metals } from "./pass-client.mjs";
import {
  addressInText,
  badCodes,
  codesIn,
  limits,
  makePass,
  openPasses,
  shown,
} from "./pass-make.mjs";
import { oneLine } from "./pass-screen.mjs";
import { dayAndMonth, firstName, fit, lasting, lengthOf, span, width } from "./pass-text.mjs";
import { explained, wrap } from "./referrals-look.mjs";
import {
  defaultServer,
  plain,
  runReferralsCommand,
  secondsFrom,
  serverFrom,
  sharedGuidance,
} from "./referrals-run.mjs";

export const passHelp = () => ({
  version: 1,
  status: "help",
  command: "pass <their name> [options]",
  makes:
    "A pass: a metal card with one person’s name on it, that gives them your product for a while, or for good. You get a link to send. They open it, press once to claim it, and need no Commish account. Free.",
  flags: [
    "--gives <what they get>",
    "--months <number>",
    "--for-good",
    "--note <text>",
    "--code <code>",
    "--app",
    "--metal <name>",
    "--list",
    "--before <time>",
    "--revoke <link>",
    "--sign-out",
    "--wait <seconds>",
    "--api-url <url>",
    "--json",
    "--non-interactive",
  ],
  meanings: {
    "--gives": "What the card says they get, such as a plan’s name. Up to 40 characters.",
    "--months": "For how long. 12 if you leave it out, or the same as last time.",
    "--for-good": "It never ends.",
    "--note": "A note on the back of the card. Up to 140 characters.",
    "--code":
      "A code from your checkout that makes it free. Repeat it to add more for later, or use - to read them from a pipe, which keeps them out of your shell’s history.",
    "--app": "Your app lets them in, without a code. See “commish add passes --help”.",
    "--metal": `${metals.join(", ")}. “own” is the color of your logo.`,
    "--list": "Your passes, the newest first, with who has opened and claimed theirs.",
    "--before": "With --list: older ones, from the time the last list ended with.",
    "--revoke": "Ends a pass nobody has claimed yet.",
    "--sign-out": "Ends this computer’s access. Passes it made keep working.",
    "--wait": "How long to wait for someone in the browser, in seconds.",
    "--api-url": "Another address for Commish.",
    "--json": "One result as JSON, with progress as JSON lines on stderr.",
    "--non-interactive": "Asks nothing. What is missing is named instead.",
  },
  interpretation:
    "Works in any folder, and changes nothing in it. The first time, someone opens a page in the browser: a free account, then the name and website of the business. After that this computer can make, list and revoke passes and add codes for them, for 30 days, and nothing else. Only the name is needed then: what they get, for how long, the metal and the way in are the same as last time, and a note is never repeated. --code takes one from the business’s own checkout that works once and lasts as long as the pass says. Commish can’t check it, so enter one at that checkout first, and stop before the end. For a coding agent: say what the pass will say and get a yes before making it, because it holds a person’s name. When the status is waiting, give your person the approvalUrl, and run the same command again after they are done there; it goes on with the same pass. When it is codes_needed, ask them for a code and run it again with --code. Commish never contacts the one it is for on its own: give your person the link to send. Whoever claims it first keeps it.",
  statuses: ["made", "needs_app", "codes_needed", "waiting", "listed", "revoked", "signed_out"],
  exitCodes: { 0: "done", 1: "error", 2: "resumable_action_needed", 130: "interrupted" },
});

const again = "Run the same command again";
const guidance = {
  ...sharedGuidance,
  approval_pending: `Nobody has answered in the browser yet. ${again} to go on with the same page.`,
  setup_denied: "It was refused in the browser, so no pass was made.",
  setup_expired: `The page wasn’t used within an hour. ${again} for a new one.`,
  setup_file_conflict: `Another command was running at the same time. ${again}.`,
  service_unavailable: `Commish didn’t answer. ${again}. It never makes the same pass twice.`,
  rate_limited: `Too many requests. Wait a minute, then run this again.`,
  interrupted: `Stopped. ${again} to go on.`,
  signed_out: `This computer isn’t signed in any more. ${again} to sign in.`,
  access_denied: "Only an owner or admin of the business can do this.",
  workspace_closing: "This business is closing, so it can’t make passes.",
  request_conflict: `Something else was asked with the same key. ${again}.`,
  pass_not_found: "There’s no such pass.",
  passes_not_signed_in: "This computer isn’t signed in. Make a pass first.",
  pass_claimed: ({ name }) => `${name} has claimed it, so it’s theirs to keep.`,
  pass_expired: ({ name }) => `${name}’s pass is over already.`,
  turned_off:
    "Passes are turned off for this business. Write to support@commish.sh and we’ll sort it out with you.",
  details_needed:
    "Say who your passes are from first: open Passes in Commish and press Make a pass. Then run this again.",
  daily_limit: ({ limit }) =>
    `That’s ${limit} passes today. You can make more tomorrow${limit < 200 ? ", or up to 200 a day once you verify your website in Commish" : ""}.`,
  address_in_text: ({ field, website }) =>
    Object.hasOwn(limits, field)
      ? `${{ person: "Their name", gives: "--gives", note: "--note" }[field]} holds a web address. ${addressInText(website)}`
      : "Your business’s name reads like a web address that isn’t your website. Change one of them in Settings, in Commish.",
  missing_input: ({ missing }) => `Add ${missing.join(" and ")}. See “commish pass --help”.`,
  too_long: ({ field, most }) => `${field} can be up to ${most} characters.`,
  invalid_codes: ({ reason }) => reason,
  invalid_metal: `--metal is one of ${metals.join(", ")}.`,
  invalid_months: "--months is a number from 1 to 60. For one that never ends, use --for-good.",
  invalid_pass_link: "--revoke needs the pass’s link, or its ID from --list --json.",
  invalid_request:
    "Commish can’t put this on a card. Try it again with plain words, or with the newest version: npx commish@latest pass.",
  setup_file_unavailable: ({ file }) =>
    `This computer’s sign-in can’t be saved in ${file}. Make its folder writable, or set XDG_CONFIG_HOME to one that is.`,
  unsafe_file_permissions: ({ file }) =>
    `Others on this computer can read ${file}, which holds a sign-in. Delete it, then run this again.`,
  unsafe_file_path: ({ file }) =>
    `A part of ${file} is a link to another place, and a sign-in is only kept in a folder of its own. Set XDG_CONFIG_HOME to one.`,
  invalid_setup_file: ({ file }) => `${file} can’t be read. Delete it, then run this again.`,
  invalid_pass_state: ({ file }) => `${file} can’t be read. Delete it, then run this again.`,
  invalid_arguments: "See “commish pass --help”.",
};

function checkedCodes(text) {
  const codes = codesIn(text).map(plain).filter(Boolean);
  const reason = badCodes(codes);
  if (reason) throw new CliError("invalid_codes", { reason });
  return codes;
}
function optionsFrom(args) {
  const { values, positionals } = argumentsFor(
    args,
    ["gives", "months", "note", "metal", "before", "revoke", "wait", "api-url"],
    ["help", "json", "for-good", "app", "list", "sign-out", "non-interactive"],
    ["code"],
  );
  if (values.help) return { help: true };
  const does = ["list", "revoke", "sign-out"].filter((name) => values[name] !== undefined);
  const about = ["gives", "months", "for-good", "note", "code", "app", "metal"];
  if (
    does.length > 1 ||
    positionals.length > (does.length ? 0 : 1) ||
    (does.length && about.some((name) => values[name] !== undefined)) ||
    (values.before !== undefined && does[0] !== "list") ||
    (values.months !== undefined && values["for-good"]) ||
    (values.code && values.app)
  )
    fail("invalid_arguments");
  const [person, gives, note] = [positionals[0], values.gives, values.note].map((value) =>
    value === undefined ? undefined : oneLine(value).trim(),
  );
  for (const [field, name, value] of [
    ["Their name", "person", person],
    ["--gives", "gives", gives],
    ["--note", "note", note],
  ])
    if (value && lengthOf(value) > limits[name])
      throw new CliError("too_long", { field, most: limits[name] });
  if (values.months !== undefined && !/^(?:[1-9]|[1-5]\d|60)$/.test(values.months))
    fail("invalid_months");
  if (values.metal !== undefined && !metals.includes(values.metal)) fail("invalid_metal");
  const piped = values.code?.includes("-") === true;
  const codes = values.code && checkedCodes(values.code.filter((code) => code !== "-").join(" "));
  return {
    does: does[0] ?? "make",
    before: values.before,
    revoke: values.revoke,
    piped,
    person: person || undefined,
    pass: {
      gives: gives || undefined,
      months: values["for-good"] ? null : values.months && Number(values.months),
      // An empty one is an answer too: no note.
      note: note === undefined ? undefined : note || null,
      codes,
      entry: values.app ? "app" : undefined,
      finish: values.metal,
    },
    waitSeconds: values.wait === undefined ? undefined : secondsFrom(values.wait),
    nonInteractive: values["non-interactive"] === true,
    server: serverFrom(values["api-url"] ?? defaultServer),
  };
}

/** Puts a link where the next paste takes it from. False where there is no such thing. */
export async function copyText(text, { platform = process.platform, launch = spawn } = {}) {
  const ways =
    platform === "darwin"
      ? [["pbcopy"]]
      : platform === "win32"
        ? [["clip"]]
        : [["wl-copy"], ["xclip", "-selection", "clipboard"]];
  for (const [command, ...args] of ways) {
    const done = await new Promise((resolve) => {
      const child = launch(command, args, {
        stdio: ["pipe", "ignore", "ignore"],
        shell: false,
        timeout: 3000,
      });
      child.once("error", () => resolve(false));
      child.stdin.once("error", () => {});
      // Some stay around to serve the paste, so an end of the writing is enough for those.
      child.once("exit", (code) => resolve(code === 0));
      if (command !== "pbcopy" && command !== "clip")
        child.stdin.once("finish", () => setTimeout(() => resolve(true), 200).unref());
      child.stdin.end(text);
    });
    if (done) return true;
  }
  return false;
}

async function signedIn(options, tools) {
  const passes = openPasses(options, tools);
  const here = await passes.standing();
  if (!here) fail("passes_not_signed_in");
  return { ...passes, maker: here.maker };
}
async function listPasses(options, tools) {
  const { client, maker } = await signedIn(options, tools);
  const { passes, more } = await client().list(options.before);
  return {
    version: 1,
    status: "listed",
    business: maker.business,
    passes: passes.map(shown),
    more,
    ...(more ? { before: passes.at(-1).createdAt } : {}),
  };
}
async function revokePass(options, tools) {
  const { client } = await signedIn(options, tools);
  let id = /^pas_[A-Za-z0-9_-]{12,}$/.test(options.revoke) ? options.revoke : null;
  if (!id) {
    const [, address] =
      /^(?:https?:\/\/[^/]+)?\/?(?:for\/)?([^/?#]+)\/?$/.exec(options.revoke) ?? [];
    if (!address) fail("invalid_pass_link");
    // The address says which one it is, and only the business's own list knows its ID.
    let before;
    while (!id) {
      const { passes, more } = await client().list(before);
      id = passes.find((pass) => pass.address === address)?.id;
      if (!id && !(more && passes.length)) fail("pass_not_found");
      before = passes.at(-1)?.createdAt;
    }
  }
  const answer = await client().revoke(id);
  const name = firstName(answer.pass.person ?? "") || "Someone";
  if (answer.status !== "revoked") throw new CliError(`pass_${answer.status}`, { name });
  return { version: 1, status: "revoked", pass: shown({ ...answer.pass, needsApp: false }) };
}
async function signOut(options, tools) {
  const { state, client } = openPasses(options, tools);
  if (state.key) {
    try {
      await client().signOut();
    } catch (error) {
      if (error.message !== "signed_out") throw error;
    }
  }
  state.clear();
  return { version: 1, status: "signed_out" };
}
/** With “--code -”, the codes come from whatever is piped in. */
async function makeOne(options, tools) {
  if (!options.piped) return makePass(options, tools);
  let text = "";
  if (!tools.stdin.isTTY)
    for await (const chunk of addAbortSignal(tools.signal, tools.stdin)) {
      text += chunk;
      // More than a thousand of the longest.
      if (text.length > 250_000) break;
    }
  const codes = [...options.pass.codes, ...checkedCodes(text)];
  if (!codes.length)
    throw new CliError("invalid_codes", {
      reason: "Nothing was piped in. Try: pbpaste | npx commish@latest pass … --code -",
    });
  return makePass({ ...options, pass: { ...options.pass, codes } }, tools);
}
const runners = {
  make: makeOne,
  list: listPasses,
  revoke: revokePass,
  "sign-out": signOut,
};

const howItStands = {
  made: "Not opened",
  opened: "Opened",
  claimed: "Claimed",
  revoked: "Revoked",
  expired: "Expired",
};
function listed({ passes, business, before }, look) {
  if (!passes.length)
    return [
      `${business} has no passes yet. Make the first one:`,
      `  ${look.bold('npx commish@latest pass "Maya Chen"')}`,
    ];
  const tall = passes.flatMap((pass) => {
    const date = dayAndMonth(pass.createdAt);
    const stands = pass.needsApp ? "Waits for your app" : howItStands[pass.status];
    const name = fit(pass.person ?? "Deleted", 24);
    const still = pass.link && ["made", "opened"].includes(pass.status);
    return [
      "",
      `${look.bold(name)}${" ".repeat(26 - width(name))}${stands.padEnd(20)}${date}`,
      `  ${look.dim(`${pass.gives}, ${span(pass.months)}`)}`,
      ...(still ? [`  ${look.dim(pass.link)}`] : []),
    ];
  });
  return before
    ? [...tall, "", "Older ones:", `  npx commish@latest pass --list --before ${before}`]
    : tall;
}
function ready({ pass, business, codesLeft, copied, likeLastTime, madeBefore, person }, look) {
  const name = firstName(pass.person);
  return [
    look.bold(`${name}’s pass is ready.`),
    ...(likeLastTime
      ? [
          `${pass.gives}, ${span(pass.months)}, like last time.${pass.note ? "" : " No note on the back."}`,
        ]
      : person
        ? []
        : [
            `${pass.gives}, ${span(pass.months)}, from ${business}.${pass.note ? ` On the back: “${pass.note}”` : ""}`,
          ]),
    ...(madeBefore
      ? ["It was already made the first time you asked, so it says what you wrote then."]
      : []),
    ...(codesLeft === undefined
      ? []
      : [
          codesLeft
            ? `Uses your next code. ${codesLeft.toLocaleString("en-US")} left for ${pass.gives}.`
            : `That was your last code for ${pass.gives}. The next pass will ask for more.`,
        ]),
    "",
    `${look.tone("cobalt", pass.link)}${copied ? look.dim(" (copied)") : ""}`,
    "",
    look.dim(`Nothing has been sent. Paste the link wherever you talk to ${name}.`),
  ];
}
/** The result, for a person or a coding agent that reads text. */
function resultText(result, look) {
  const text = (value) => wrap(value, look);
  const name = result.pass?.person ? firstName(result.pass.person) : "";
  switch (result.status) {
    case "help":
      return [
        `commish ${result.command}`,
        "",
        ...text(result.makes),
        "",
        ...explained(result),
        "",
        ...text(result.interpretation),
      ];
    case "made":
      return [...(result.card?.length ? [...result.card, ""] : []), ...ready(result, look)];
    case "needs_app":
      return [
        ...(result.card?.length ? [...result.card, ""] : []),
        look.bold(`${name}’s pass is made, but it can’t let ${name} in yet.`),
        ...text("Your app has to know a pass when it sees one. Run this in your project:"),
        "",
        `  ${look.bold("npx commish@latest add passes")}`,
        "",
        look.dim("The link comes after that. Nothing has been sent."),
      ];
    case "codes_needed": {
      const who = firstName(result.person);
      return [
        ...text(
          `${result.used ? "Those codes were used before" : `There are no codes left for ${result.gives}`}, so ${who}’s pass isn’t made yet.`,
        ),
        ...text(
          `Run the same command again with --code and a code that makes ${result.gives} free ${lasting(result.months)}. In Stripe, it’s a promotion code.`,
        ),
      ];
    }
    case "waiting":
      return [
        ...text(
          result.signedInBefore
            ? "This computer was signed out, as it is every 30 days. Someone has to open this page to sign it in again:"
            : "No pass is made yet. The first time, someone has to open this page:",
        ),
        "",
        `  ${look.bold(result.approvalUrl)}`,
        "",
        ...text(
          `It should show ${result.pairingCode}. ${result.signedInBefore ? "Then" : "They create a free account there and say who the pass is from. Then"} run the same command again, to go on.`,
        ),
      ];
    case "listed":
      return listed(result, look);
    case "revoked":
      return text(`${name}’s pass is revoked. Its link has stopped working.`);
    case "signed_out":
      return text("This computer is signed out. The passes it made keep working.");
    default:
      return ["", ...text(result.guidance ?? result.code)];
  }
}
/** What a run without a person says while it waits. */
const eventText = (look) => (event) =>
  event.status === "authorization_required"
    ? [
        ...wrap("Someone has to open this page. Waiting for them there:", look),
        `  ${look.bold(event.approvalUrl)}`,
        `It should show ${event.pairingCode}.`,
        "",
      ]
    : [];

/** The command as the terminal runs it. Tests give it other tools and streams. */
export const runPassCommand = (args, io) =>
  runReferralsCommand(
    args,
    {
      help: passHelp,
      optionsFrom,
      run: (_, options, tools) => runners[options.does](options, { copy: copyText, ...tools }),
      eventText,
      resultText,
      guidance,
      exitCode: ({ status }) => (["waiting", "codes_needed"].includes(status) ? 2 : 0),
    },
    io,
  );
