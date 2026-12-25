import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";

// A terminal for tests: it keeps what a person would see, line by line, and takes keys.
const cellWidth = (letter) => (/\p{Emoji_Presentation}/u.test(letter) ? 2 : 1);
export function openTerminal({ columns = 90, rows = 40, depth = 4 } = {}) {
  const lines = [""];
  let [row, column] = [0, 0];
  const raw = [];
  const put = (letter) => {
    const line = [...(lines[row] ?? "").padEnd(column, " ")];
    line[column] = letter;
    lines[row] = line.join("");
    column += cellWidth(letter);
  };
  const act = {
    A: (n) => (row = Math.max(0, row - (n || 1))),
    B: (n) => (row += n || 1),
    C: (n) => (column += n || 1),
    H: () => ([row, column] = [0, 0]),
    K: () => (lines[row] = [...(lines[row] ?? "")].slice(0, column).join("")),
    J: (n) => {
      if (n === 2) lines.splice(0, lines.length, "");
      else {
        act.K();
        lines.length = row + 1;
      }
    },
    m: () => {},
    h: () => {},
    l: () => {},
  };
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows,
    getColorDepth: () => depth,
    write(text) {
      raw.push(text);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: this reads a terminal's own codes.
      for (const [, code, letter] of text.matchAll(/\u001b\[\??([\d;]*[A-Za-z])|([\s\S])/gu)) {
        if (code) act[code.at(-1)](Number.parseInt(code, 10));
        else if (letter === "\n") {
          row += 1;
          column = 0;
          lines[row] ??= "";
        } else if (letter === "\r") column = 0;
        else put(letter);
      }
      return true;
    },
  });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    raw: false,
    setRawMode: (on) => (stdin.raw = on),
  });
  const terminal = {
    stdout,
    stdin,
    raw,
    get text() {
      return stripVTControlCharacters(lines.map((line) => line.trimEnd()).join("\n"));
    },
    get cursor() {
      return { row, column };
    },
    out: (text) => stdout.write(`${text}\n`),
    /** Waits until it shows this, and says all of it when it never does. */
    async shows(pattern) {
      const matches = () =>
        typeof pattern === "string" ? terminal.text.includes(pattern) : pattern.test(terminal.text);
      const until = Date.now() + 5000;
      while (!matches()) {
        if (Date.now() > until) throw new Error(`never showed ${pattern}:\n${terminal.text}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    /** The window gets another size, and shows nothing of what was there. */
    resize(size) {
      Object.assign(stdout, size);
      stdout.emit("resize");
    },
    type: (text) => stdin.write(text),
    paste: (text) => stdin.write(`\u001b[200~${text}\u001b[201~`),
    press: (key) =>
      stdin.write(
        { enter: "\r", esc: "\u001b", right: "\u001b[C", left: "\u001b[D", ctrlC: "\u0003" }[key],
      ),
  };
  return terminal;
}
