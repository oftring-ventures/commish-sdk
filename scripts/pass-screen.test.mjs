import assert from "node:assert/strict";
import test from "node:test";
import { askPick, askText, openKeyboard, openScreen } from "../packages/sdk/bin/pass-screen.mjs";
import { width } from "../packages/sdk/bin/pass-text.mjs";
import { openTerminal } from "./fixtures/terminal.mjs";

const same = (text) => text;
/** Someone at a terminal of this size, and what a question needs to be asked there. */
function atTerminal(t, size) {
  const terminal = openTerminal(size);
  const { stdin, stdout } = terminal;
  const keyboard = openKeyboard(stdin, stdout, { signal: new AbortController().signal, stop() {} });
  t.after(() => keyboard.close());
  const look = { bold: same, dim: same, tone: (_, text) => text };
  return { terminal, desk: { screen: openScreen(stdout), keyboard, look } };
}
const above = () => ["The card"];

test("no line is wider than the window, so a question is drawn over in place", async (t) => {
  const { terminal, desk } = atTerminal(t, { columns: 40 });
  const fits = () => {
    for (const line of terminal.text.split("\n")) assert(width(line) <= 40, line);
  };
  const options = [
    { label: "A year", value: 12 },
    { label: "For good", value: null },
  ];
  const picked = askPick(desk, { title: "For how long?", options, above, back: true });
  await terminal.shows("● A year");
  fits();
  const lines = terminal.text;
  terminal.press("right");
  await terminal.shows("● For good");
  terminal.press("right");
  await terminal.shows("● A year");
  assert.equal(terminal.text, lines);
  terminal.press("enter");
  assert.equal(await picked, 12);

  const note = askText(desk, { title: "A note", most: 140, above, back: true });
  await terminal.shows("0 / 140");
  fits();
  terminal.type("Hi");
  terminal.press("enter");
  assert.equal(await note, "Hi");
});

test("a window that is too narrow for anything still takes keys", async (t) => {
  for (const columns of [1, 2, 4, 5]) {
    const { terminal, desk } = atTerminal(t, { columns });
    const name = askText(desk, { title: "Name", hint: "Such as Maya", above, back: true });
    terminal.type("陳M");
    terminal.press("enter");
    assert.equal(await name, "陳M");
  }
});

test("typing goes on where it was when letters become one", async (t) => {
  const { terminal, desk } = atTerminal(t);
  for (const [first, second, answer] of [
    ["ab", ["\u0301", "X"], "áXb"],
    ["👩🚀", ["\u200d", "X"], "👩‍🚀X"],
  ]) {
    const typed = askText(desk, { title: "Name", above });
    terminal.type(first);
    terminal.press("left");
    for (const letter of second) terminal.type(letter);
    terminal.press("enter");
    assert.equal(await typed, answer);
  }
});
