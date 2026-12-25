// How the referral command looks in a terminal: the mark, and one colour for each of
// the five things it adds. Colour only ever repeats what the words already say.
const tones = {
  cobalt: ["34", "64;85;255"],
  cyan: ["36", "56;200;242"],
  mint: ["32", "75;215;161"],
  gold: ["33", "244;198;78"],
  coral: ["31", "255;101;88"],
  pink: ["35", "245;91;183"],
};
export const stepTones = ["cyan", "mint", "gold", "coral", "pink"];

/** What a stream can show. Files, pipes and simple terminals get plain text. */
export function lookFor(stream, env = process.env) {
  const terminal = stream?.isTTY === true && env.TERM !== "dumb";
  const colour = terminal && !env.NO_COLOR;
  const full = /^(?:truecolor|24bit)$/.test(env.COLORTERM ?? "");
  const paint = (code, text) => (colour ? `\u001b[${code}m${text}\u001b[0m` : text);
  return {
    terminal,
    /** How many bits of color it has: 24 and 8 can show a picture, 0 none at all. */
    depth: colour ? (full ? 24 : (stream.getColorDepth?.(env) ?? 4)) : 0,
    width: Math.max(40, Math.min(stream?.columns || 80, 100)),
    tone: (name, text) => paint(full ? `38;2;${tones[name][1]}` : tones[name][0], text),
    bold: (text) => paint("1", text),
    dim: (text) => paint("2", text),
  };
}

/** One line in, five out. Only on a terminal, where it is a picture. */
export function mark(look) {
  if (!look.terminal) return [];
  const rows = [
    ["──────╮  ", "  ╭"],
    ["─────╮│  ", "  │╭"],
    ["─────┼┼──", "──┼┼"],
    ["─────╯│  ", "  │╰"],
    ["──────╯  ", "  ╰"],
  ];
  return rows.map(([left, right], i) => {
    const middle = i === 2 ? look.bold("◆") : " ";
    const line = right.padEnd(44, "─");
    return `  ${look.tone("cobalt", left)} ${middle} ${look.tone(stepTones[i], line)}`;
  });
}

/** Text broken between words to fit, with every line indented alike. */
export function wrap(text, look, indent = "") {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && indent.length + line.length + 1 + word.length > look.width) {
      lines.push(indent + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, indent + line];
}

/** Every option of a command, with what it does below it. */
export const explained = ({ flags, meanings }) =>
  flags.flatMap((flag) => [`  ${flag}`, `      ${meanings[flag.split(" ")[0]]}`]);

/** “● Test keys    .env.local”, with the file below when it doesn't fit beside. */
export function item(look, index, sign, title, file) {
  const start = `  ${look.tone(stepTones[index], sign)} ${title}`;
  if (!file) return [start];
  const column = 38;
  if (column + file.length > look.width) return [start, `    ${look.dim(file)}`];
  return [`${start}${" ".repeat(Math.max(2, column - 4 - title.length))}${look.dim(file)}`];
}

/** A change to a file, line by line, the way a diff shows it. */
export function change(look, path, lines) {
  const digits = String(Math.max(...lines.map(([, number]) => number))).length;
  return [
    `  ${look.bold(path)}`,
    ...lines.map(([sign, number, text]) => {
      const row = `  ${String(number).padStart(digits)} ${sign} ${text}`;
      return look.tone(sign === "+" ? "mint" : "coral", row);
    }),
  ];
}
