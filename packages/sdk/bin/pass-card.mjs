import { inflateRawSync } from "node:zlib";
import { columns, halves, photographs } from "./pass-metals.mjs";
import { fit, graphemes, lines, width } from "./pass-text.mjs";

// The pass's card, drawn in the terminal. Each character cell shows two halves in their own
// colors, so a photograph of the metal fits on it, and the words stand on top as text.
/** In columns and lines. The small one is for a window that is only 24 lines high. */
const sizes = { large: [columns, halves / 2], small: [36, 11] };
const margin = 3;
/** The card that leaves room for questions below it, or none in a very small window. */
export function cardSize({ rows, columns: wide }) {
  if (rows >= 31 && wide >= 54) return "large";
  return rows >= 24 && wide >= 40 ? "small" : null;
}

const toLight = (value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const seen = (light) => {
  const value = Math.min(1, Math.max(0, light));
  return Math.round(
    255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055),
  );
};
/** How a color looks to an eye (OKLab): how light it is, and how red and how yellow. */
function look([r, g, b]) {
  const long = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const medium = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const short = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short,
    1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short,
    0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short,
  ];
}
const lookOf = (rgb) => look(rgb.map((value) => toLight(value / 255)));
/** A business's own color as metal, by the same rules as the card on commish.sh. */
function anodised(color) {
  const light = [1, 3, 5].map((at) => toLight(Number.parseInt(color.slice(at, at + 2), 16) / 255));
  const [looks] = look(light);
  const pale = looks > 0.7;
  const lift = pale ? Math.max(0, 0.86 - looks) : 0;
  const strength = pale ? 0.86 + lift * 3.6 : 0.58;
  return {
    pale,
    base: light.map((value) => Math.max(0.016, Math.min(0.86, value * strength + lift * 0.3))),
    ink: light.map((value) => (pale ? seen(value * 0.016 + 0.002) : 250)),
  };
}
const inks = {
  commish: [250, 251, 255],
  light: [22, 27, 62],
  ink: [232, 235, 242],
  steel: [24, 27, 34],
  brass: [40, 26, 10],
};
/** The light in the two greys that a business's color is made from. */
const greys = { dark: [0.016, 0.35], pale: [0.016, 0.45] };

function photograph(name, parts) {
  const bytes = inflateRawSync(Buffer.from(photographs[name], "base64"));
  const row = columns * parts;
  for (let at = 0; at < bytes.length; at += 1)
    if (at % row >= parts) bytes[at] = (bytes[at] + bytes[at - parts]) & 255;
  return bytes;
}
/** The metal's pixels, red, green and blue, and the color of its letters. */
function metalOf(finish, color, side) {
  // Without a color of its own, a business gets Ink, as in the browser.
  if (finish !== "own" || !color) {
    const metal = finish === "own" ? "ink" : finish;
    return { pixels: photograph(`${metal} ${side}`, 3), ink: inks[metal] };
  }
  const { pale, base, ink } = anodised(color);
  const kind = pale ? "pale" : "dark";
  const [dim, bright] = greys[kind];
  const two = photograph(`${kind} ${side}`, 2);
  const pixels = Buffer.alloc((two.length / 2) * 3);
  for (let at = 0; at < two.length / 2; at += 1) {
    const [low, high] = [toLight(two[at * 2] / 255), toLight(two[at * 2 + 1] / 255)];
    const given = (high - low) / (bright - dim);
    for (let part = 0; part < 3; part += 1)
      pixels[at * 3 + part] = seen(low - given * dim + given * base[part]);
  }
  return { pixels, ink };
}

const steps = [0, 95, 135, 175, 215, 255];
/** The 256 colors that older terminals have, without the 16 that a person can change. */
let palette;
const found = new Map();
function oneOf256(rgb) {
  const name = rgb.join();
  if (!found.has(name)) found.set(name, closest(rgb));
  return found.get(name);
}
function closest(rgb) {
  palette ??= [
    ...steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => [r, g, b]))),
    ...Array.from({ length: 24 }, (_, at) => Array(3).fill(8 + at * 10)),
  ].map(lookOf);
  const [light, red, yellow] = lookOf(rgb);
  let best = 0;
  let least = Infinity;
  palette.forEach(([l, r, y], at) => {
    // A little too light or dark is fine. Another color isn't.
    const off = (l - light) ** 2 + 4 * ((r - red) ** 2 + (y - yellow) ** 2);
    if (off < least) [best, least] = [at, off];
  });
  return 16 + best;
}

/** The metal at the size of the card: each cell's two halves, as average of what they cover. */
function metalAt(finish, color, side, [across, down]) {
  const { pixels, ink } = metalOf(finish, color, side);
  const at = (x, y) => {
    const sum = [0, 0, 0];
    const area = [x, x + 1, y, y + 1].map((edge, n) =>
      n < 2 ? (edge * columns) / across : (edge * halves) / (down * 2),
    );
    let whole = 0;
    for (let b = Math.floor(area[2]); b < area[3]; b += 1)
      for (let a = Math.floor(area[0]); a < area[1]; a += 1) {
        const part =
          (Math.min(a + 1, area[1]) - Math.max(a, area[0])) *
          (Math.min(b + 1, area[3]) - Math.max(b, area[2]));
        whole += part;
        for (let c = 0; c < 3; c += 1) sum[c] += pixels[(b * columns + a) * 3 + c] * part;
      }
    return sum.map((value) => Math.round(value / whole));
  };
  return {
    ink,
    cells: Array.from({ length: down }, (_, y) =>
      Array.from({ length: across }, (_, x) => [at(x, y * 2), at(x, y * 2 + 1)]),
    ),
  };
}
// Drawn again with every key while someone types, so each one is only worked out once.
const drawn = new Map();
function metal(finish, color, side, size) {
  const name = [finish, color, side, size].join();
  if (!drawn.has(name)) drawn.set(name, metalAt(finish, color, side, sizes[size]));
  return drawn.get(name);
}

/** Text cut to what fits beside something else on its line. */
function words({ business, person, gives, until, note, from }, back, [across, down]) {
  const room = across - margin * 2;
  const last = down - 2;
  if (back)
    return [
      ...lines(note || "", room)
        .slice(0, last - 3)
        .map((text, at) => ({ row: 2 + at, text, bold: true })),
      { row: last, text: fit(from || "", room) },
    ];
  const beside = until && width(gives || "") + 2 + width(until) <= room;
  const above = until && !beside ? width(until) + 2 : 0;
  return [
    { row: 1, text: fit(business || "", room - above) },
    { row: last - 1, text: fit(person || "", room), bold: true },
    { row: last, text: fit(gives || "", room) },
    ...(until ? [{ row: beside ? last : 1, text: until, right: true }] : []),
  ];
}

/** Without colors: the same words in a frame. */
function framed(face, back, look, [across, down]) {
  const inside = across - 4;
  const row = (text = "", right = "", bold = false) => {
    const left = fit(text, inside - (right ? width(right) + 2 : 0));
    const space = " ".repeat(inside - width(left) - width(right));
    return `│ ${bold ? look.bold(left) : left}${space}${right} │`;
  };
  const { business, person, gives, until, note, from } = face;
  // Both sides are as high as the note needs, so that turning the card moves nothing.
  const written = lines(note || "", inside).slice(0, down - 5);
  while (written.length < 3) written.push("");
  const beside = until && width(gives || "") + 2 + width(until) <= inside;
  const rows = back
    ? [...written.map((text) => row(text)), row(from || "")]
    : [
        row(business || "", beside ? "" : until || ""),
        ...written.slice(2).map(() => row()),
        row(person || "", "", true),
        row(gives || "", beside ? until : ""),
      ];
  const edge = "─".repeat(across - 2);
  return [`╭${edge}╮`, ...rows, `╰${edge}╯`];
}

/**
 * The card as lines of text. `face` has what is known so far: the business, the person,
 * what it gives, until when, the note and who it's from.
 */
export function cardLines(
  look,
  { finish, color = null, ...face },
  { back = false, size = "large" } = {},
) {
  const [across, down] = sizes[size];
  if (look.depth < 8) return framed(face, back, look, sizes[size]);
  const { ink, cells } = metal(finish, color, back ? "back" : "front", size);
  const code = (rgb, ground) =>
    `${ground ? 48 : 38};${look.depth >= 24 ? `2;${rgb.join(";")}` : `5;${oneOf256(rgb)}`}`;
  const letters = Array.from({ length: down }, () => Array(across).fill(null));
  for (const { row, text, bold, right } of words(face, back, sizes[size])) {
    let x = right ? across - margin - width(text) : margin;
    for (const letter of graphemes(text)) {
      letters[row][x] = { letter, bold };
      // One that is two columns wide leaves nothing to draw in the second.
      if (width(letter) === 2) letters[row][x + 1] = { letter: "" };
      x += width(letter);
    }
  }
  return cells.map((row, y) => {
    const edge = (x) => x === 0 || x === across - 1;
    const line = row.map(([upper, lower], x) => {
      const cell = letters[y][x];
      if (cell?.letter === "") return "";
      if (cell) {
        const ground = upper.map((value, part) => Math.round((value + lower[part]) / 2));
        const weight = cell.bold ? "1;" : "";
        return `\u001b[0;${weight}${code(ink)};${code(ground, true)}m${cell.letter}`;
      }
      // Rounded: the outermost half of each corner is left to the terminal.
      if (edge(x) && y === 0) return `\u001b[0;${code(lower)}m▄`;
      if (edge(x) && y === down - 1) return `\u001b[0;${code(upper)}m▀`;
      return `\u001b[0;${code(upper)};${code(lower, true)}m▀`;
    });
    return `${line.join("")}\u001b[0m`;
  });
}
