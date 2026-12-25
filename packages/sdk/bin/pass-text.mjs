// Words on a terminal: how wide they are, where they break, and what a pass's gift is called.
const letters = new Intl.Segmenter("en", { granularity: "grapheme" });
/** The characters a person sees: “é” and “👩‍🚀” are one each. */
export const graphemes = (text) => Array.from(letters.segment(text), ({ segment }) => segment);
/** How long Commish finds a text. An emoji can be several characters to it. */
export const lengthOf = (text) => [...text].length;
const wide =
  /^(?:\p{Emoji_Presentation}|[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{20000}-\u{3fffd}])/u;
/** How many columns one of them takes. */
const widthOf = (letter) => (wide.test(letter) || letter.includes("\ufe0f") ? 2 : 1);
export const width = (text) => graphemes(text).reduce((sum, letter) => sum + widthOf(letter), 0);

/** The text, or as much of it as fits with “…” after it. */
export function fit(text, columns) {
  if (width(text) <= columns) return text;
  let kept = "";
  let used = 0;
  for (const letter of graphemes(text)) {
    used += widthOf(letter);
    if (used > columns - 1) break;
    kept += letter;
  }
  return `${kept.trimEnd()}…`;
}
/** Lines of at most this many columns, broken between words, or inside one that is longer. */
export function lines(text, columns) {
  const done = [];
  let line = "";
  for (let word of text.split(" ")) {
    if (line && width(line) + 1 + width(word) <= columns) {
      line += ` ${word}`;
      continue;
    }
    if (line) done.push(line);
    while (word && width(word) > columns) {
      let part = "";
      for (const letter of graphemes(word)) {
        // One at least, however narrow the window is.
        if (part && width(part + letter) > columns) break;
        part += letter;
      }
      done.push(part);
      word = word.slice(part.length);
    }
    line = word;
  }
  return [...done, line];
}

/** “Maya” for Maya Chen, and all of it when it starts with a title: “Dr. Chen”. */
export function firstName(person) {
  const [first = ""] = person.trim().split(/\s+/);
  return first.endsWith(".") ? person.trim() : first;
}
/** “a year”, “18 months”, “for good”. */
export function span(months) {
  if (months === null) return "for good";
  if (months === 1) return "a month";
  if (months === 12) return "a year";
  return months % 12 ? `${months} months` : `${months / 12} years`;
}
export const lasting = (months) => (months === null ? "for good" : `for ${span(months)}`);
const dateIn = (options) => {
  const words = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options });
  return (date) => words.format(new Date(date));
};
export const monthAndYear = dateIn({ month: "short", year: "numeric" });
export const dayAndMonth = dateIn({ month: "short", day: "numeric", year: "numeric" });
/** The last day of a gift that starts today, as Commish counts it: the end of a month. */
export const goodThrough = (months, now = new Date()) =>
  months === null
    ? null
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months + 1, 0));
