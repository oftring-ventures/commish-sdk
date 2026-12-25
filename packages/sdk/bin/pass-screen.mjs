import { emitKeypressEvents } from "node:readline";
import { CliError, fail } from "./cli-http.mjs";
import { graphemes, lengthOf, lines, width } from "./pass-text.mjs";
import { plain } from "./referrals-run.mjs";

// A part of the terminal that is drawn again in place, and questions on it. Only for a
// person at a terminal: everyone else gives the answers as options.
const esc = "\u001b[";
/** The answer of someone who pressed Escape. “For good” is null, so null can’t be it. */
export const wentBack = Symbol("went back");

/** Draws lines over the ones before them. */
export function openScreen(stdout) {
  let at = 0;
  let last = null;
  const start = () => `\r${at ? `${esc}${at}A` : ""}`;
  const paint = () => {
    const { lines: all, cursor } = last();
    // What is above the window's top can't be reached again.
    const cut = Math.max(0, all.length - ((stdout.rows || 24) - 1));
    const shown = all.slice(cut);
    const row = cursor ? cursor.row - cut : shown.length - 1;
    const up = shown.length - 1 - row;
    stdout.write(
      `${esc}?2026h${esc}?25l${start()}${shown.map((line) => `${line}${esc}K`).join("\n")}${esc}J` +
        `${up ? `${esc}${up}A` : ""}\r${cursor?.column ? `${esc}${cursor.column}C` : ""}` +
        `${cursor ? `${esc}?25h` : ""}${esc}?2026l`,
    );
    at = row;
  };
  // A window that changes its width moves every line, so nothing can be drawn over.
  const resized = () => {
    stdout.write(`${esc}2J${esc}H`);
    at = 0;
    if (last) paint();
  };
  stdout.on?.("resize", resized);
  return {
    /** How many lines and columns there are to draw on. */
    get size() {
      return { rows: stdout.rows || 24, columns: stdout.columns || 80 };
    },
    /**
     * Shows the lines `draw` gives, now and again when the window gets another size.
     * `cursor` is where typing goes on.
     */
    show(draw) {
      last = draw;
      paint();
    },
    /** Takes it all away, so that what comes next stands in its place. */
    close() {
      stdout.write(`${start()}${esc}J${esc}?25h`);
      at = 0;
      last = null;
      stdout.removeListener?.("resize", resized);
    },
  };
}

/**
 * One key press at a time, or everything that was pasted at once. Control C is `stop`, at
 * any moment: also while nobody asks for a key, such as during a request.
 */
export function openKeyboard(stdin, stdout, { signal, stop }) {
  const waiting = [];
  const pressed = [];
  let pasted = null;
  let direct = null;
  const give = (key) => {
    if (key.ctrl && key.name === "c") stop();
    else if (direct) direct(key);
    else if (waiting.length) waiting.shift()(key);
    else pressed.push(key);
  };
  const listen = (text, key = {}) => {
    if (key.name === "paste-start") pasted = "";
    else if (key.name === "paste-end") {
      give({ name: "paste", text: pasted ?? "" });
      pasted = null;
    } else if (pasted !== null) pasted += text ?? "";
    else give({ name: key.name, ctrl: key.ctrl === true, meta: key.meta === true, text });
  };
  // Escape is also how every arrow key starts, so it is only sure after a moment.
  emitKeypressEvents(stdin, { escapeCodeTimeout: 60 });
  stdin.on("keypress", listen);
  stdin.setRawMode(true);
  stdin.resume();
  stdout.write(`${esc}?2004h`);
  const stopped = () => {
    direct?.({ name: "stop" });
    for (const next of waiting.splice(0)) next({ name: "stop" });
  };
  const ends = ({ name, ctrl }) => name === "stop" || (ctrl && name === "d");
  signal.addEventListener("abort", stopped);
  return {
    async next() {
      const key = signal.aborted
        ? { name: "stop" }
        : (pressed.shift() ?? (await new Promise((resolve) => waiting.push(resolve))));
      if (ends(key)) fail("interrupted");
      return key;
    },
    /** Every key as it comes, beside something else that is going on, until `work` ends. */
    async during(work, each) {
      try {
        return await new Promise((resolve, reject) => {
          direct = (key) => (ends(key) ? reject(new CliError("interrupted")) : each(key, resolve));
          if (signal.aborted) stopped();
          for (const key of pressed.splice(0)) direct(key);
          work.then(resolve, reject);
        });
      } finally {
        direct = null;
      }
    },
    close() {
      signal.removeEventListener("abort", stopped);
      stdin.removeListener("keypress", listen);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write(`${esc}?2004l`);
    },
  };
}

/** Text for one line of a card, however it was typed, pasted or copied. */
export const oneLine = (text) => plain(text.replace(/\s+/g, " ")).normalize("NFC");

/** A line of text that is being typed, with a place in it. */
function editor(value) {
  let letters = graphemes(value);
  let at = letters.length;
  const put = (text) => {
    const clean = graphemes(oneLine(text));
    letters.splice(at, 0, ...clean);
    at += clean.length;
    // Two that belong together, such as a letter and its accent, become one.
    at = graphemes(letters.slice(0, at).join("")).length;
    letters = graphemes(letters.join(""));
  };
  const wordStart = () => {
    let to = at;
    while (to > 0 && letters[to - 1] === " ") to -= 1;
    while (to > 0 && letters[to - 1] !== " ") to -= 1;
    return to;
  };
  const cut = (from, to) => {
    letters.splice(from, to - from);
    at = from;
  };
  const moves = {
    left: () => (at = Math.max(0, at - 1)),
    right: () => (at = Math.min(letters.length, at + 1)),
    home: () => (at = 0),
    end: () => (at = letters.length),
    backspace: () => at && cut(at - 1, at),
    delete: () => cut(at, Math.min(letters.length, at + 1)),
  };
  const controls = {
    a: moves.home,
    e: moves.end,
    b: moves.left,
    f: moves.right,
    h: moves.backspace,
    u: () => cut(0, at),
    k: () => letters.splice(at),
    w: () => cut(wordStart(), at),
  };
  return {
    get value() {
      return letters.join("");
    },
    get at() {
      return at;
    },
    letters: () => letters,
    press({ name, ctrl, meta, text }) {
      if (name === "paste") return put(text);
      if (ctrl) return controls[name]?.();
      if (meta && name === "backspace") return controls.w();
      if (Object.hasOwn(moves, name ?? "")) return moves[name]();
      if (!meta && text) put(text);
    },
  };
}
/** What was typed, on as many lines as it needs, and where its cursor is. */
function typed(edit, room, most) {
  const rows = [""];
  let cursor = { row: 0, column: 0 };
  edit.letters().forEach((letter, at) => {
    if (width(rows.at(-1) + letter) > room) rows.push("");
    if (at === edit.at) cursor = { row: rows.length - 1, column: width(rows.at(-1)) };
    // The space where a line was broken isn’t shown on the next one.
    if (letter !== " " || rows.length === 1 || rows.at(-1)) rows[rows.length - 1] += letter;
  });
  if (edit.at === edit.letters().length) {
    if (width(rows.at(-1)) === room) rows.push("");
    cursor = { row: rows.length - 1, column: width(rows.at(-1)) };
  }
  // A thousand pasted codes don't fit. The part around the cursor does.
  const from = Math.max(0, Math.min(cursor.row - most + 1, rows.length - most));
  return {
    rows: rows.slice(from, from + most),
    cursor: { row: cursor.row - from, column: cursor.column },
  };
}

/** Title and hint on one line if they fit, and one below the other if they don't. */
function heading(look, title, hint, room) {
  if (hint && width(title) + 2 + width(hint) <= room)
    return [`${look.bold(title)}  ${look.dim(hint)}`];
  return [
    ...lines(title, room).map(look.bold),
    ...(hint ? lines(hint, room).map((line) => look.dim(line)) : []),
  ];
}
/** What the keys do, on as many lines as that needs: the screen counts them. */
function foot(look, parts, room) {
  const rows = [];
  for (const part of parts.filter(Boolean)) {
    const longer = `${rows.at(-1)}  ·  ${part}`;
    if (rows.length && width(longer) <= room) rows[rows.length - 1] = longer;
    else rows.push(...lines(part, room));
  }
  return rows.map(look.dim);
}

/**
 * Asks one question below `above()`, which is drawn again with every key. Answers with
 * the value, or `wentBack`.
 */
export async function askText({ screen, keyboard, look }, question) {
  const { title, hint, value = "", most, check, above, back, problem, leave } = question;
  const edit = editor(value);
  let wrong = problem;
  const count = () => lengthOf(edit.value.trim());
  const draw = () => {
    const room = Math.min(screen.size.columns, 76) - 4;
    const top = [...above(edit.value), "", ...heading(look, title, hint, room)];
    const { rows, cursor } = typed(edit, room, 4);
    const counted = most && (most > 60 || count() > most) ? `${count()} / ${most}` : "";
    return {
      lines: [
        ...top,
        ...rows.map((row, at) => `${at ? " " : look.bold("›")} ${row}`),
        "",
        ...(wrong
          ? lines(wrong, room).map((line) => look.tone("coral", line))
          : foot(look, ["Enter to go on", back && "Esc to go back", counted], room)),
      ],
      cursor: { row: top.length + cursor.row, column: 2 + cursor.column },
    };
  };
  for (;;) {
    screen.show(draw);
    const key = await keyboard.next();
    if (key.name === "escape") {
      if (back) {
        // What was typed is there again when they come back to it.
        leave?.(edit.value);
        return wentBack;
      }
    } else if (key.name === "return" || key.name === "enter") {
      const answer = edit.value.trim().normalize("NFC");
      wrong =
        most && count() > most
          ? `That’s ${count()} characters. ${most} fit on the card.`
          : check?.(answer);
      if (!wrong) return answer;
    } else {
      edit.press(key);
      wrong = undefined;
    }
  }
}

/** One of a few, picked with the arrow keys. */
export async function askPick({ screen, keyboard, look }, question) {
  const { title, options, value, above, back } = question;
  let at = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const draw = () => {
    const room = Math.min(screen.size.columns, 76) - 4;
    const shown = options.map(({ label }, n) =>
      n === at ? `${look.tone("cobalt", "●")} ${look.bold(label)}` : look.dim(`○ ${label}`),
    );
    const across = options.reduce((sum, { label }) => sum + width(label) + 5, -3) <= room;
    return {
      lines: [
        ...above(options[at].value),
        "",
        ...heading(look, title, "", room),
        ...(across ? [`  ${shown.join("   ")}`] : shown.map((line) => `  ${line}`)),
        "",
        ...foot(look, ["Arrow keys to choose", "Enter to go on", back && "Esc to go back"], room),
      ],
    };
  };
  for (;;) {
    screen.show(draw);
    const { name, text } = await keyboard.next();
    if (name === "escape" && back) return wentBack;
    if (name === "return" || name === "enter") return options[at].value;
    if (["right", "down", "tab"].includes(name)) at = (at + 1) % options.length;
    if (["left", "up"].includes(name)) at = (at + options.length - 1) % options.length;
    if (options[Number(text) - 1]) at = Number(text) - 1;
  }
}
