import assert from "node:assert/strict";
import test from "node:test";
import { cardLines, cardSize } from "../packages/sdk/bin/pass-card.mjs";
import {
  dayAndMonth,
  firstName,
  fit,
  goodThrough,
  lines,
  monthAndYear,
  span,
  width,
} from "../packages/sdk/bin/pass-text.mjs";

// biome-ignore lint/suspicious/noControlCharactersInRegex: the colors a terminal reads.
const plain = (line) => line.replace(/\u001b\[[\d;]*m/g, "");

test("words are measured the way a terminal shows them", () => {
  assert.equal(width("Maya"), 4);
  assert.equal(width("e\u0301"), 1);
  assert.equal(width("👩‍🚀"), 2);
  assert.equal(width("陳美雅"), 6);
  assert.equal(fit("Driftnote Pro", 13), "Driftnote Pro");
  assert.equal(fit("Driftnote Pro", 11), "Driftnote…");
  assert.equal(width(fit("陳美雅陳美雅", 6)) <= 6, true);
});

test("lines break between words, and inside one only when it is longer than a line", () => {
  assert.deepEqual(lines("Thank you for showing us", 10), ["Thank you", "for", "showing us"]);
  assert.deepEqual(lines("abcdefghijkl", 5), ["abcde", "fghij", "kl"]);
  assert.deepEqual(lines("", 10), [""]);
});

test("a gift's length and last day are named as on the pass", () => {
  assert.deepEqual([1, 3, 12, 18, 24, null].map(span), [
    "a month",
    "3 months",
    "a year",
    "18 months",
    "2 years",
    "for good",
  ]);
  const now = new Date("2026-12-23T23:30:00Z");
  assert.equal(monthAndYear(goodThrough(12, now)), "Dec 2027");
  assert.equal(dayAndMonth(goodThrough(2, now)), "Feb 28, 2027");
  // From the last day of a long month to a short one.
  assert.equal(dayAndMonth(goodThrough(1, new Date("2027-01-31T12:00:00Z"))), "Feb 28, 2027");
  assert.equal(goodThrough(null, now), null);
});

test("a title isn’t taken for a first name", () => {
  assert.equal(firstName(" Maya  Chen "), "Maya");
  assert.equal(firstName("Dr. Chen"), "Dr. Chen");
  assert.equal(firstName("Maya"), "Maya");
});

test("every card has the size that was promised, whatever stands on it", () => {
  assert.equal(cardSize({ rows: 40, columns: 90 }), "large");
  assert.equal(cardSize({ rows: 24, columns: 80 }), "small");
  assert.equal(cardSize({ rows: 23, columns: 80 }), null);
  assert.equal(cardSize({ rows: 40, columns: 39 }), null);
  const face = {
    business: "陳".repeat(60),
    person: "Alexandria Papadopoulos-Montgomery the Third of Somewhere",
    gives: "👩‍🚀".repeat(40),
    until: "Dec 2027",
    note: "A long note. ".repeat(12).trim(),
    from: "Dana, Driftnote",
  };
  for (const finish of ["commish", "light", "own", "ink", "steel", "brass"])
    for (const depth of [24, 8, 1])
      for (const back of [false, true])
        for (const [size, across, down] of [
          ["large", 50, 15],
          ["small", 36, 11],
        ]) {
          const what = `${finish} ${depth} ${size} ${back ? "back" : "front"}`;
          const card = cardLines(
            { depth, bold: (text) => text },
            { ...face, finish, color: finish === "own" ? "#f2c94c" : null },
            { back, size },
          ).map(plain);
          if (depth >= 8) assert.equal(card.length, down, what);
          assert.deepEqual([...new Set(card.map(width))], [across], what);
        }
});

test("without colors, both sides are equally high, however long the note is", () => {
  const look = { depth: 1, bold: (text) => text };
  const high = (note, size) =>
    [false, true].map((back) => cardLines(look, { finish: "ink", note }, { back, size }).length);
  for (const size of ["large", "small"])
    for (const note of ["", "Thank you."]) assert.deepEqual(high(note, size), [6, 6]);
  // The longest note there can be, in narrow and in wide letters.
  assert.deepEqual(high("A long note. ".repeat(11).slice(0, 140), "small"), [8, 8]);
  assert.deepEqual(high("陳".repeat(140), "large"), [10, 10]);
  assert.deepEqual(high("陳".repeat(140), "small"), [9, 9]);
});
