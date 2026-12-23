import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";

/** One line of a .dockerignore as Docker reads it: a pattern takes all that is under it too. */
function ruleFrom(line) {
  const text = line.trim();
  if (!text || text.startsWith("#")) return null;
  const keeps = text.startsWith("!");
  const pattern = posix.normalize(text.slice(keeps ? 1 : 0).trim()).replace(/^\/+|\/+$/g, "");
  const source = pattern.replace(
    /\*\*\/?|\*|\?|\[\^?[^\]/]+\]|\\?[\s\S]/g,
    (part) =>
      ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[part] ??
      (/^\[.+\]$/.test(part) ? part : part.at(-1).replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")),
  );
  try {
    return { keeps, matches: new RegExp(`^${source}(?:/.*)?$`, "s") };
  } catch {
    return null; // Docker refuses it as well.
  }
}
const namesIn = (folder) => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};
const textOf = (path) => {
  try {
    return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
};

/**
 * The .dockerignore that would let a build copy one of these private files into an image,
 * or null. `folders` are the project's own and those above it: a build can start in each, and
 * its Dockerfile can be there or in a folder named docker.
 */
export function openDockerignore(root, folders, paths) {
  const base = realpathSync(root);
  for (const folder of folders) {
    const files = [".", "docker", ".docker"]
      .flatMap((place) => namesIn(join(folder, place)).map((name) => posix.join(place, name)))
      .filter((name) =>
        /^(?:(?:Dockerfile|Containerfile)(?:\..+)?|.+\.Dockerfile)$/i.test(posix.basename(name)),
      );
    for (const file of files.filter((name) => !name.endsWith(".dockerignore"))) {
      // One of its own counts instead of the shared one.
      const own = `${file}.dockerignore`;
      const ownText = textOf(join(folder, own));
      const text = ownText ?? textOf(join(folder, ".dockerignore")) ?? "";
      const rules = text.split(/\r?\n/).map(ruleFrom).filter(Boolean);
      const isCopied = paths.some((path) => {
        const local = relative(folder, join(base, path)).split(sep).join("/");
        return rules.findLast(({ matches }) => matches.test(local))?.keeps ?? true;
      });
      if (isCopied)
        return relative(base, join(folder, ownText === null ? ".dockerignore" : own))
          .split(sep)
          .join("/");
    }
  }
  return null;
}
