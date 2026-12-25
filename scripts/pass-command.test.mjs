import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { copyText, passHelp, runPassCommand } from "../packages/sdk/bin/pass-command.mjs";
import { startPassesServer } from "./fixtures/passes-server.mjs";
import { openTerminal } from "./fixtures/terminal.mjs";

const key = /cm_term_[A-Za-z0-9_-]{43}/;
/** A computer that never made a pass, and a Commish that has never heard of it. */
async function start(t, options) {
  const home = mkdtempSync(join(tmpdir(), "commish-passes-"));
  const server = await startPassesServer(options);
  t.after(async () => {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  });
  const io = (tools) => ({
    env: { TERM: "xterm-256color" },
    home,
    signals: new EventEmitter(),
    openBrowser: async () => true,
    copy: async () => true,
    ...tools,
  });
  /** As a script or a coding agent runs it. */
  const run = async (args, tools) => {
    const said = { out: [], events: [] };
    const code = await runPassCommand(
      [...args, "--api-url", server.origin],
      io({
        stdout: { isTTY: false },
        stdin: { isTTY: false },
        out: (text) => said.out.push(text),
        diagnostic: (text) => said.events.push(JSON.parse(text)),
        ...tools,
      }),
    );
    const text = said.out.join("\n");
    assert.doesNotMatch(text + JSON.stringify(said.events), key, "a key was printed");
    return {
      exit: code,
      text,
      events: said.events,
      ...(args.includes("--json") && JSON.parse(text)),
    };
  };
  /** As a person runs it. */
  const sit = (args, { tools, ...size } = {}) => {
    const terminal = openTerminal(size);
    const opened = [];
    const copied = [];
    const signals = new EventEmitter();
    // One that a failed test leaves open would go on waiting for its page.
    t.after(() => signals.emit("SIGTERM"));
    const done = runPassCommand(
      [...args, "--api-url", server.origin],
      io({
        stdin: terminal.stdin,
        stdout: terminal.stdout,
        out: terminal.out,
        signals,
        openBrowser: async (url) => opened.push(url) > 0,
        copy: async (text) => copied.push(text) > 0,
        ...tools,
      }),
    );
    return Object.assign(terminal, { done, opened, copied });
  };
  const folder = join(home, ".config/commish");
  const saved = () => {
    const [name] = readdirSync(folder);
    return JSON.parse(readFileSync(join(folder, name), "utf8"));
  };
  return { home, folder, server, run, sit, saved };
}
/** With its own message: Node takes forever to write one for a file with such quotes. */
const has = (text, part) => assert.equal(text.includes(part), true, `${part} isn’t in:\n${text}`);
const maya = ["Maya Chen"];
const full = [...maya, "--gives", "Driftnote Pro", "--note", "Thank you."];
/** Signed in, with one pass made and codes for two more. */
async function regular(t, options) {
  const all = await start(t, options);
  const first = await all.run([...full, "--code", "D-1,D-2,D-3", "--wait", "5", "--json"]);
  assert.equal(first.status, "made");
  return { ...all, first };
}

test("the first pass is asked for in the terminal, and finished after the browser", async (t) => {
  const { server, sit, saved, folder } = await start(t, { approve: "by_hand" });
  const desk = sit(maya);
  await desk.shows("What does Maya get?");
  assert.match(desk.text, /Your business [\s\S]*Maya Chen /);
  desk.press("enter");
  await desk.shows("Say what they get, such as a plan name.");
  desk.type("Driftnote Pro");
  await desk.shows("› Driftnote Pro");
  // The card fills in while they type.
  assert.match(desk.text, /Maya Chen .*\n│ Driftnote Pro /);
  desk.press("enter");
  await desk.shows("For how long?");
  await desk.shows("✓ What does Maya get?  Driftnote Pro");
  desk.press("left");
  await desk.shows("● 6 months");
  desk.press("right");
  await desk.shows("● 1 year");
  desk.press("enter");
  await desk.shows("A note for the back of the card  Optional");
  desk.type("Thank you.");
  await desk.shows("10 / 140");
  desk.press("esc");
  await desk.shows(/For how long\?\n/);
  desk.press("enter");
  await desk.shows("› Thank you.");
  desk.press("enter");
  await desk.shows("● With a code from your checkout");
  desk.press("enter");
  await desk.shows("Paste a code that makes Driftnote Pro free for a year");
  desk.press("enter");
  await desk.shows("Paste a code, so Maya can get in.");
  desk.paste("GIFT-1\nGIFT-2\nGIFT-3\n");
  await desk.shows("› GIFT-1 GIFT-2 GIFT-3");
  desk.press("enter");
  await desk.shows("That’s the pass. Next, who it’s from.");
  const [terminal] = server.state.terminals.values();
  const page = `${server.origin}/passes/${terminal.id}`;
  assert.match(desk.text, /You do this once\./);
  assert.match(desk.text, /Maya gets nothing until you send it\./);
  has(desk.text, page);
  has(desk.text, terminal.id.slice(0, 4).toUpperCase());
  assert.deepEqual(terminal.body, {
    computer: terminal.body.computer,
    agent: false,
    pass: {
      requestId: terminal.body.pass.requestId,
      person: "Maya Chen",
      gives: "Driftnote Pro",
      months: 12,
      note: "Thank you.",
      finish: "commish",
      entry: "code",
      needsCode: false,
    },
  });
  assert.doesNotMatch(terminal.body.computer, /\.|^$/);
  assert.deepEqual(desk.opened, []);
  desk.press("enter");
  await desk.shows("Waiting for you in the browser.");
  assert.deepEqual(desk.opened, [page]);
  // Only for this person, in a folder of their own.
  assert.equal(lstatSync(folder).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(folder, readdirSync(folder)[0])).mode & 0o777, 0o600);
  assert.deepEqual(saved().unfinished[0].codes, ["GIFT-1", "GIFT-2", "GIFT-3"]);
  server.answer("signed_in", { entry: "code", finish: "own" });
  assert.equal(await desk.done, 0);
  const [pass] = server.state.passes;
  assert.equal(pass.requestId, terminal.body.pass.requestId);
  assert.equal(pass.finish, "own");
  assert.equal(pass.color, "#1f7a5c");
  assert.equal(pass.code, "GIFT-1");
  assert.match(desk.text, /│ Driftnote [\s\S]*Maya’s pass is ready\.\n/);
  assert.match(desk.text, /Uses your next code\. 2 left for Driftnote Pro\.\n/);
  has(desk.text, `${server.origin}/for/${pass.address} (copied)`);
  assert.match(desk.text, /Nothing has been sent\. Paste the link wherever you talk to Maya\./);
  assert.doesNotMatch(desk.text, /That’s the pass|Waiting for you/);
  assert.deepEqual(desk.copied, [`${server.origin}/for/${pass.address}`]);
  assert.equal(desk.stdin.raw, false);
  assert.deepEqual(saved().unfinished, []);
});

test("going back from the page changes the pass, and the page with it", async (t) => {
  const { server, sit } = await start(t, { approve: "by_hand" });
  const desk = sit([...maya, "--note", "", "--app"]);
  await desk.shows("What does Maya get?");
  desk.type("Driftnote");
  desk.press("enter");
  await desk.shows("For how long?");
  desk.press("enter");
  await desk.shows("Next, who it’s from.");
  const [before] = server.state.terminals.values();
  desk.press("esc");
  await desk.shows("For how long?");
  desk.press("right");
  await desk.shows("● For good");
  desk.press("enter");
  await desk.shows("Next, who it’s from.");
  // Nobody can allow the first one any more.
  const [after, ...none] = server.state.terminals.values();
  assert.deepEqual(none, []);
  assert.notEqual(after.id, before.id);
  assert.equal(after.body.pass.months, null);
  assert.equal(after.body.pass.note, null);
  desk.press("ctrlC");
  assert.equal(await desk.done, 130);
  assert.match(desk.text, /Stopped\. Run the same command again to go on\./);
  assert.equal(desk.stdin.raw, false);
});

test("a closed terminal goes on with the same page and the same pass", async (t) => {
  const { server, sit } = await start(t, { approve: "by_hand" });
  const first = sit([...full, "--months", "12", "--code", "A-1"]);
  await first.shows("Next, who it’s from.");
  // Nothing was asked, so there is nothing to go back to.
  assert.doesNotMatch(first.text, /Esc to go back/);
  first.press("ctrlC");
  await first.done;
  const second = sit([]);
  await second.shows("Next, who it’s from.");
  assert.equal(server.state.terminals.size, 1);
  server.answer();
  assert.equal(await second.done, 0);
  assert.equal(server.state.passes[0].code, "A-1");
  assert.equal(server.state.passes[0].note, "Thank you.");
});

test("the next pass only asks for a note", async (t) => {
  const { server, sit } = await regular(t);
  const desk = sit(["Sam Rivera"]);
  await desk.shows("Optional. Everything else is like last time.");
  // An old note is never used again.
  assert.doesNotMatch(desk.text, /Thank you/);
  desk.type("You found the bug.");
  await desk.shows(/You found the bug\.[\s\S]*Dana, Driftnote/);
  desk.press("enter");
  assert.equal(await desk.done, 0);
  assert.match(desk.text, /Sam’s pass is ready\.\nDriftnote Pro, a year, like last time\.\n/);
  assert.match(desk.text, /1 left for Driftnote Pro\./);
  assert.equal(server.state.passes[1].code, "D-2");
  assert.equal(server.state.passes[1].note, "You found the bug.");
  const quick = sit(["Kim Lee", "--note", ""]);
  assert.equal(await quick.done, 0);
  assert.match(quick.text, /like last time\. No note on the back\./);
  assert.match(quick.text, /That was your last code for Driftnote Pro\. The next pass will ask/);
});

test("without a code left, it asks for more and goes on", async (t) => {
  const { server, sit, run, saved } = await regular(t);
  server.state.codes.length = 0;
  const agent = await run(["Sam Rivera", "--note", "Hi", "--json"]);
  assert.equal(agent.exit, 2);
  assert.equal(agent.status, "codes_needed");
  assert.equal(server.state.passes.length, 1);
  assert.equal(saved().unfinished[0].person, "Sam Rivera");
  assert.match(
    (await run(["Sam Rivera"])).text,
    /no codes left for Driftnote Pro, so Sam’s pass isn’t\s+made\s+yet\.[\s\S]*--code/,
  );
  const desk = sit(["Sam Rivera"]);
  await desk.shows("No codes left for Driftnote Pro, so Sam’s pass isn’t made yet.");
  desk.press("enter");
  await desk.shows("Paste a code to go on, or press Control C to stop.");
  // The one the first pass took. It isn’t new.
  desk.paste("D-1");
  desk.press("enter");
  await desk.shows("Those codes were used before.");
  desk.paste("E-1, E-2");
  desk.press("enter");
  assert.equal(await desk.done, 0);
  assert.equal(server.state.passes[1].code, "E-1");
  assert.equal(server.state.passes[1].note, "Hi");
});

test("a coding agent gets the page at once, and goes on after it", async (t) => {
  const { server, run } = await start(t, { approve: "by_hand" });
  const missing = await run(["Maya Chen", "--json"]);
  assert.equal(missing.exit, 1);
  assert.deepEqual([missing.exit, missing.missing], [1, ["--gives"]]);
  assert.equal(server.state.calls.length, 0);
  const first = await run([...full, "--json"]);
  assert.equal(first.exit, 2);
  assert.equal(first.status, "waiting");
  const [terminal] = server.state.terminals.values();
  assert.equal(first.approvalUrl, `${server.origin}/passes/${terminal.id}`);
  assert.equal(terminal.body.agent, true);
  assert.equal(terminal.body.pass.needsCode, true);
  const text = await run([...full, "--wait", "0"]);
  assert.match(text.text, /No pass is made yet\. The first time, someone has to open this page:/);
  has(text.text, first.approvalUrl);
  assert.match(text.text, /run\s+the\s+same\s+command\s+again/);
  assert.equal(server.state.terminals.size, 1);
  // The page asked for the code.
  server.addCodes("Driftnote Pro", 12, ["WEB-1"]);
  server.answer("signed_in", { entry: "code", finish: null });
  const made = await run([...full, "--json"]);
  assert.equal(made.exit, 0);
  assert.equal(made.status, "made");
  assert.equal(made.pass.id, server.state.passes[0].id);
  assert.equal(made.pass.link, `${server.origin}/for/${server.state.passes[0].address}`);
  assert.equal(made.codesLeft, 0);
  assert.equal(server.state.passes[0].requestId, terminal.body.pass.requestId);
  assert.equal(made.business, "Driftnote");
  for (const inside of ["card", "copied"]) assert(!made[inside], inside);
});

test("what someone chose on the page counts, whenever the command goes on", async (t) => {
  const { server, run, sit } = await start(t, { approve: "by_hand" });
  assert.equal((await run([...full, "--metal", "steel", "--json"])).status, "waiting");
  server.answer("signed_in", { entry: "app", finish: "brass" });
  const made = await run([...full, "--metal", "steel", "--json"]);
  assert.equal(made.status, "needs_app");
  assert.equal(server.state.passes[0].entry, "app");
  assert.equal(server.state.passes[0].finish, "brass");
  // Only that pass. The next one has its own.
  const next = await run(["Sam Rivera", "--metal", "ink", "--code", "S-1", "--json"]);
  assert.equal(next.status, "made");
  assert.equal(server.state.passes[1].finish, "ink");
  assert.equal(server.state.passes[1].entry, "code");
  // Someone who stopped, allowed it, and came back.
  server.signOutAll();
  await run(["--sign-out"]);
  const first = sit([...maya, "--gives", "Pro", "--months", "3", "--note", "", "--code", "P-1"]);
  await first.shows("Next, who it’s from.");
  first.press("ctrlC");
  assert.equal(await first.done, 130);
  server.answer("signed_in", { entry: "code", finish: "own" });
  assert.equal(await sit([]).done, 0);
  assert.equal(server.state.passes[2].finish, "own");
});

test("a sign-in whose answer got lost doesn’t stand in the way", async (t) => {
  const { server, run, saved } = await start(t, { approve: "by_hand" });
  server.fail("/api/cli/passes/sign-in", "lost");
  assert.equal((await run([...full, "--json"])).exit, 2);
  // What was said is kept, so the same command gets the same page.
  assert.equal(saved().unfinished[0].gives, "Driftnote Pro");
  const [terminal] = server.state.terminals.values();
  const again = await run([...full, "--json"]);
  assert.equal(again.approvalUrl, `${server.origin}/passes/${terminal.id}`);
  // And another command gets another one.
  await run(["--sign-out"]);
  server.fail("/api/cli/passes/sign-in", "lost");
  await run([...full, "--json"]);
  const other = await run([...full, "--months", "3", "--json"]);
  assert.equal(other.status, "waiting");
  assert.equal([...server.state.terminals.values()].at(-1).body.pass.months, 3);
});

test("two commands at once each show their own pass", async (t) => {
  const { server, run, saved } = await regular(t);
  let go;
  server.state.hold = new Promise((resolve) => (go = resolve));
  const both = ["Sam Rivera", "Kim Lee"].map((name) => run([name, "--note", "Hi", "--json"]));
  setTimeout(go, 100);
  const made = await Promise.all(both);
  assert.deepEqual(
    made.map(({ status, pass }) => [status, pass?.person]),
    [
      ["made", "Sam Rivera"],
      ["made", "Kim Lee"],
    ],
  );
  assert.equal(server.state.passes.length, 3);
  assert.deepEqual(saved().unfinished, []);
});

test("the first time, one page is enough for every pass a script makes", async (t) => {
  const { server, run } = await start(t, { approve: "by_hand" });
  const names = ["Maya Chen", "Sam Rivera", "Kim Lee"];
  const all = () =>
    Promise.all(names.map((name) => run([name, "--gives", "Pro", "--app", "--json"])));
  const pages = await all();
  for (const page of pages) assert.equal(page.status, "waiting");
  const later = await run(["Lou Park", "--gives", "Pro", "--app", "--json"]);
  // The page that was shown last is the one that counts, and it does.
  assert.equal(pages.map((page) => page.approvalUrl).includes(later.approvalUrl), true);
  server.answer();
  for (const made of await all()) assert.equal(made.status, "needs_app");
  assert.deepEqual(server.state.passes.map((pass) => pass.person).sort(), [...names].sort());
});

test("an option said after the page counts, when nobody chose there", async (t) => {
  const { server, run } = await start(t, { approve: "by_hand" });
  await run([...full, "--json"]);
  server.answer("signed_in", { entry: "code", finish: null });
  assert.equal((await run([...full, "--json"])).status, "codes_needed");
  assert.equal((await run([...full, "--app", "--json"])).status, "needs_app");
});

test("a pass that was never made is asked about first, and forgotten after a day", async (t) => {
  const { server, run, sit, saved, folder } = await regular(t);
  server.state.codes.length = 0;
  await run(["Sam Rivera", "--note", "Hi", "--json"]);
  server.addCodes("Driftnote Pro", 12, ["L-1", "L-2"]);
  const other = sit([]);
  await other.shows("Who is it for?  This one isn’t made yet");
  await other.shows("› Sam Rivera");
  assert.equal(server.state.passes.length, 1);
  other.type("\u0015Kim Lee");
  other.press("enter");
  // Nothing of Sam’s goes to Kim.
  await other.shows("A note for the back of the card");
  assert.doesNotMatch(other.text, /› Hi/);
  other.press("enter");
  assert.equal(await other.done, 0);
  assert.equal(server.state.passes[1].person, "Kim Lee");
  assert.equal(server.state.passes[1].note, null);
  const same = sit([]);
  await same.shows("› Sam Rivera");
  same.press("enter");
  assert.equal(await same.done, 0);
  assert.equal(server.state.passes[2].note, "Hi");
  // A script always says who it is for.
  const [name] = readdirSync(folder);
  const file = join(folder, name);
  server.state.codes.length = 0;
  await run(["Lou Park", "--note", "Hey", "--json"]);
  assert.deepEqual((await run(["--json"])).missing, ["<their name>"]);
  const state = saved();
  state.unfinished[0].at = new Date(Date.now() - 90_000_000).toISOString();
  writeFileSync(file, JSON.stringify(state));
  const late = sit([]);
  await late.shows("Who is it for?  Their first and last name");
  assert.doesNotMatch(late.text, /Lou/);
  late.press("ctrlC");
  assert.equal(await late.done, 130);
});

test("Control C stops at once, also while Commish is asked", async (t) => {
  const { server, sit } = await regular(t);
  let go;
  server.state.hold = new Promise((resolve) => (go = resolve));
  const asked = server.state.calls.length;
  const desk = sit(["Sam Rivera", "--note", ""]);
  while (server.state.calls.length === asked) await new Promise((next) => setTimeout(next, 5));
  desk.press("ctrlC");
  assert.equal(await desk.done, 130);
  assert.equal(desk.stdin.raw, false);
  go();
  assert.equal(server.state.passes.length, 1);
  // On the page’s wait too, without the rest of its two seconds.
  server.signOutAll();
  server.state.hold = null;
  server.state.approve = "by_hand";
  const waits = sit(["Sam Rivera"]);
  await waits.shows("This computer was signed out");
  const started = Date.now();
  waits.press("ctrlC");
  assert.equal(await waits.done, 130);
  assert.equal(Date.now() - started < 1000, true);
});

test("another window size shows the same again", async (t) => {
  const { server, sit } = await start(t, { approve: "by_hand" });
  const desk = sit([...full, "--app", "--months", "12"]);
  await desk.shows("Next, who it’s from.");
  const [terminal] = server.state.terminals.values();
  const code = `${terminal.id.slice(0, 4)}-${terminal.id.slice(4, 8)}`.toUpperCase();
  desk.resize({ columns: 60, rows: 30 });
  has(desk.text, `/passes/${terminal.id}`);
  has(desk.text, `The page should show ${code}.`);
  assert.deepEqual(desk.opened, []);
  // Nothing was asked, so Escape leads nowhere.
  assert.doesNotMatch(desk.text, /Esc to go back/);
  desk.press("esc");
  await new Promise((next) => setTimeout(next, 120));
  has(desk.text, `The page should show ${code}.`);
  desk.press("ctrlC");
  await desk.done;
  const typing = sit(["Sam Rivera", "--gives", "Pro", "--months", "3"]);
  await typing.shows("A note for the back");
  typing.type("Hello");
  await typing.shows("› Hello");
  typing.resize({ columns: 50, rows: 24 });
  has(typing.text, "› Hello");
  assert.equal(typing.cursor.column, 7);
  typing.press("ctrlC");
  await typing.done;
});

test("codes can be piped in, and nothing in an option can steer the terminal", async (t) => {
  const { server, run } = await start(t);
  const piped = (text) => Object.assign(Readable.from([text]), { isTTY: false });
  const args = ["Maya\u001b[2J Chen", "--gives", "Pro", "--code", "-", "--wait", "5"];
  const none = await run([...args, "--json"], { stdin: piped("\n") });
  assert.match(none.guidance, /^Nothing was piped in\./);
  const made = await run([...args, "--json"], { stdin: piped("P-1\nP-2\n") });
  assert.equal(made.status, "made");
  assert.equal(made.pass.person, "Maya Chen");
  assert.equal(made.codesLeft, 1);
  assert.equal(server.state.passes[0].code, "P-1");
  // As long as Commish finds it: this heart is two characters there.
  const heart = await run(["Maya Chen", "--note", `${"n".repeat(139)}\u2764\ufe0f`, "--json"]);
  assert.match(heart.guidance, /up to 140 characters/);
});

test("a command that waits for piped codes can be stopped", async (t) => {
  const { run } = await start(t);
  const signals = new EventEmitter();
  const stdin = Object.assign(new PassThrough(), { isTTY: false });
  stdin.write("P-1\n");
  const args = ["Maya Chen", "--gives", "Pro", "--code", "-", "--json"];
  const stopped = run(args, { stdin, signals });
  setTimeout(() => signals.emit("SIGTERM"), 20);
  assert.equal((await stopped).exit, 130);
});

test("a note that changed after the pass was made is said to be too late", async (t) => {
  const { server, run } = await regular(t);
  server.fail("/api/cli/passes", "lost");
  await run(["Sam Rivera", "--note", "Hi", "--json"]);
  const late = await run(["Sam Rivera", "--note", "Hello there"]);
  assert.match(late.text, /On the back: “Hi”/);
  assert.match(late.text, /already made the first time you asked/);
  assert.equal(server.state.passes.length, 2);
});

test("a folder that can’t be written to is said before anything is asked", async (t) => {
  const { sit, home } = await start(t);
  writeFileSync(join(home, ".config"), "");
  const desk = sit(maya);
  assert.equal(await desk.done, 1);
  assert.match(desk.text.replaceAll("\n", " "), /sign-in can’t be saved in .*passes-/);
  assert.doesNotMatch(desk.text, /What does Maya get/);
});

test("after thirty days it signs in again, and goes on with the pass", async (t) => {
  const { server, sit, run } = await regular(t);
  server.signOutAll();
  server.state.approve = "by_hand";
  const desk = sit(["Sam Rivera"]);
  await desk.shows("This computer was signed out, as it is every 30 days.");
  assert.match(desk.text, /Press Enter to sign in at\n/);
  // Only the computer asks. The page has no pass to show.
  assert.equal([...server.state.terminals.values()][0].body.pass, null);
  desk.press("enter");
  await desk.shows("Waiting for you in the browser.");
  server.answer();
  await desk.shows("Signed in for another 30 days.");
  await desk.shows("Everything else is like last time.");
  desk.press("enter");
  assert.equal(await desk.done, 0);
  assert.equal(server.state.passes[1].person, "Sam Rivera");
  server.signOutAll();
  const agent = await run(["Kim Lee", "--json"]);
  assert.equal(agent.status, "waiting");
  assert.equal(agent.signedInBefore, true);
  server.answer();
  const made = await run(["Kim Lee", "--json"]);
  assert.equal(made.status, "made");
});

test("a pass for an app that isn’t connected has no link yet", async (t) => {
  const { server, run, sit } = await start(t);
  const args = ["Maya Chen", "--gives", "Pro", "--app", "--note", "Hi", "--wait", "5"];
  const agent = await run([...args, "--json"]);
  assert.equal(agent.exit, 0);
  assert.equal(agent.status, "needs_app");
  assert.equal(agent.pass.needsApp, true);
  assert.equal(agent.codesLeft, undefined);
  assert(!JSON.stringify(agent).includes("/for/"));
  const desk = sit(["Sam Rivera", "--note", ""]);
  assert.equal(await desk.done, 0);
  assert.match(desk.text, /Sam’s pass is made, but it can’t let Sam in yet\./);
  assert.match(desk.text, /npx commish@latest add passes/);
  assert.doesNotMatch(desk.text, /\/for\//);
  assert.deepEqual(desk.copied, []);
  assert.doesNotMatch((await run(["--list"])).text, /\/for\//);
  server.state.maker.app = true;
  assert.match((await run(["--list"])).text, /\/for\//);
});

test("a lost answer never makes the pass twice", async (t) => {
  const { server, run } = await regular(t);
  server.fail("/api/cli/passes", "lost");
  const lost = await run(["Sam Rivera", "--note", "Hi", "--json"]);
  assert.equal(lost.exit, 2);
  assert.equal(lost.status, "error");
  assert.match(lost.guidance, /It never makes the same pass twice/);
  const again = await run(["Sam Rivera", "--note", "Hi", "--json"]);
  assert.equal(again.status, "made");
  assert.equal(server.state.passes.length, 2);
  // The one after is another one, for the same person too.
  assert.equal((await run(["Sam Rivera", "--json"])).status, "made");
  assert.equal(server.state.passes.length, 3);
});

test("a lost answer that took the last code still gives the pass", async (t) => {
  const { server, run } = await regular(t);
  server.state.codes.length = 1;
  server.fail("/api/cli/passes", "lost");
  assert.equal((await run(["Sam Rivera", "--note", "Hi", "--json"])).status, "error");
  assert.equal(server.state.codes.length, 0);
  const again = await run(["Sam Rivera", "--note", "Hi", "--json"]);
  assert.equal(again.status, "made");
  assert.equal(again.pass.id, server.state.passes[1].id);
  assert.equal(server.state.passes.length, 2);
});

test("a web address is taken out where it was typed", async (t) => {
  const { server, sit, run } = await regular(t);
  const desk = sit(["Sam Rivera"]);
  await desk.shows("A note for the back");
  desk.type("See other.com");
  desk.press("enter");
  await desk.shows(
    /Take out the web address\. Only your own, driftnote\.app, can be on a\s+pass\./,
  );
  desk.type("\u0015Hello");
  desk.press("enter");
  assert.equal(await desk.done, 0);
  assert.equal(server.state.passes[1].note, "Hello");
  const agent = await run(["Kim Lee", "--note", "See other.com", "--json"]);
  assert.equal(agent.exit, 1);
  assert.equal(agent.field, "note");
  assert.match(agent.guidance, /^--note holds a web address\. Take out/);
});

test("it says why a pass can’t be made", async (t) => {
  const { server, run } = await regular(t);
  const refused = async (change, pattern) => {
    const before = { ...server.state.maker };
    change();
    const answer = await run(["Sam Rivera", "--json"]);
    assert.equal(answer.exit, 1);
    assert.match(answer.guidance, pattern);
    Object.assign(server.state.maker, before);
  };
  await refused(() => (server.state.maker.turnedOff = true), /turned off for this business/);
  await refused(() => (server.state.maker.sender = null), /Say who your passes are from first/);
  await refused(
    () => (server.state.limit = 1),
    /^That’s 1 passes today\. You can make more tomorrow, or up to 200/,
  );
  assert.equal(server.state.passes.length, 1);
  server.state.limit = 20;
  server.state.approve = "by_hand";
  server.signOutAll();
  await run(["Sam Rivera", "--json"]);
  server.answer("denied");
  const denied = await run(["Sam Rivera", "--json"]);
  assert.match(denied.guidance, /refused in the browser, so no pass was made/);
});

test("passes are listed, revoked, and the computer signed out", async (t) => {
  const { server, run, first, folder } = await regular(t);
  const { passes, more } = await run(["--list", "--json"]);
  assert.equal(more, false);
  assert.deepEqual(passes, [first.pass]);
  assert.match(
    (await run(["--list"])).text,
    /^\nMaya Chen +Not opened +\w{3} \d+, \d{4}\n {2}Driftnote Pro, a year\n {2}http/,
  );
  const revoked = await run(["--revoke", first.pass.link, "--json"]);
  assert.equal(revoked.status, "revoked");
  assert.equal(server.state.passes[0].status, "revoked");
  const second = await run(["Sam Rivera", "--json"]);
  server.state.passes[1].status = "claimed";
  const claimed = await run(["--revoke", second.pass.id, "--json"]);
  assert.equal(claimed.exit, 1);
  assert.equal(claimed.guidance, "Sam has claimed it, so it’s theirs to keep.");
  assert.equal((await run(["--revoke", "https://commish.sh/for/none", "--json"])).exit, 1);
  assert.equal((await run(["--sign-out", "--json"])).status, "signed_out");
  assert.equal(server.state.terminals.size, 0);
  assert.deepEqual(readdirSync(folder), []);
  assert.match((await run(["--list"])).text, /This computer isn’t signed in\. Make a pass first\./);
  assert.match((await run(["--sign-out"])).text, /signed out/);
});

test("fifty at a time, with a way to the older ones", async (t) => {
  const { server, run } = await regular(t);
  const [pass] = server.state.passes;
  for (let n = 1; n < 60; n += 1)
    server.state.passes.push({
      ...pass,
      id: `pas_${String(n).padStart(32, "0")}`,
      address: `driftnote-${n}`,
      createdAt: new Date(Date.parse(pass.createdAt) + n * 1000).toISOString(),
    });
  const page = await run(["--list", "--json"]);
  assert.equal(page.passes.length, 50);
  const older = await run(["--list", "--before", page.before, "--json"]);
  assert.equal(older.passes.length, 10);
  assert.match(
    (await run(["--list"])).text,
    /Older ones:\n +npx commish@latest pass --list --before/,
  );
  // Its ID isn’t known, and it is on the second page.
  assert.equal((await run(["--revoke", pass.address, "--json"])).pass.id, pass.id);
  // However many there are.
  for (let n = 60; n < 2_100; n += 1)
    server.state.passes.push({
      ...pass,
      id: `pas_${String(n).padStart(32, "0")}`,
      address: `driftnote-${n}`,
      createdAt: new Date(Date.parse(pass.createdAt) + n * 1000).toISOString(),
    });
  assert.equal((await run(["--revoke", "driftnote-1", "--json"])).status, "revoked");
  const none = await run(["--revoke", "driftnote-none", "--json"]);
  assert.equal(none.code, "pass_not_found");
});

test("options that don’t go together are refused before anything is asked", async (t) => {
  const { server, run } = await start(t);
  for (const [args, pattern] of [
    [["Maya", "Chen"], /See “commish pass --help”/],
    [["Maya", "--months", "0"], /from 1 to 60/],
    [["Maya", "--months", "61"], /from 1 to 60/],
    [["Maya", "--months", "3", "--for-good"], /--help/],
    [["Maya", "--code", "A", "--app"], /--help/],
    [["Maya", "--metal", "gold"], /commish, light, own, ink, steel, brass/],
    [["Maya", "--list"], /--help/],
    [["--list", "--revoke", "x"], /--help/],
    [["--list", "--note", "x"], /--help/],
    [["Maya", "--before", "x"], /--help/],
    [["M".repeat(41)], /^Their name can be up to 40 characters/],
    [["Maya", "--note", "n".repeat(141)], /^--note can be up to 140/],
    [["Maya", "--code", "c".repeat(201)], /up to 200 characters/],
  ]) {
    const { exit, guidance } = await run([...args, "--json"]);
    assert.equal(exit, 1, args.join(" "));
    assert.match(guidance, pattern);
  }
  assert.equal(server.state.calls.length, 0);
  const help = passHelp();
  assert.deepEqual(
    help.flags.map((flag) => flag.split(" ")[0]).sort(),
    Object.keys(help.meanings).sort(),
  );
});

test("a small window gets a smaller card, and plain words where nothing can be drawn", async (t) => {
  const { sit } = await regular(t);
  for (const [size, height] of [
    [{ rows: 40, columns: 100, depth: 8 }, 16],
    [{ rows: 24, columns: 80, depth: 8 }, 11],
    [{ rows: 16, columns: 80, depth: 8 }, 0],
    [{ rows: 40, columns: 100, depth: 1 }, 7],
  ]) {
    const desk = sit(["Sam Rivera"], size);
    await desk.shows("A note for the back of the card");
    const at = desk.text.split("\n").findIndex((line) => line.startsWith("A note for the back"));
    assert.equal(at, height + 1, JSON.stringify(size));
    // Never more than fits: what has scrolled away can’t be drawn over.
    assert(desk.text.split("\n").length < size.rows);
    desk.press("ctrlC");
    await desk.done;
  }
});

test("a link is put where the next paste takes it from, or nothing is said about it", async () => {
  const launched = [];
  const launch = (works) => (command, args) => {
    launched.push([command, ...args]);
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {
      end: (text) => {
        child.text = text;
        setImmediate(() =>
          works.includes(command) ? child.emit("exit", 0) : child.emit("error", new Error("none")),
        );
      },
    });
    return child;
  };
  assert.equal(await copyText("x", { platform: "darwin", launch: launch(["pbcopy"]) }), true);
  assert.equal(await copyText("x", { platform: "linux", launch: launch(["xclip"]) }), true);
  assert.equal(await copyText("x", { platform: "linux", launch: launch([]) }), false);
  assert.deepEqual(launched[0], ["pbcopy"]);
  assert.deepEqual(launched[2], ["xclip", "-selection", "clipboard"]);
});
