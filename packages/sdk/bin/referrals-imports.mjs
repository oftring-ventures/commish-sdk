import { posix } from "node:path";
import { findAll } from "./referrals-source.mjs";

// Which files the app really runs: those under its app folder, and what they import.
// A checkout in a script or an edge function looks the same, but can't use the app's
// cookies or sessions, so nothing there is ever edited.
const endings = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];
const isTest =
  /\.(?:test|spec|stories|d)\.|(?:^|\/)__(?:tests|mocks)__\/|^(?:src\/)?(?:tests?|e2e|cypress|playwright)\//;

/** Files that never belong to the running app: tests, scripts, functions, other packages. */
export function outsideApp(paths) {
  const packages = paths
    .filter((path) => path.endsWith("/package.json"))
    .map((path) => path.slice(0, -"package.json".length));
  return (path) =>
    isTest.test(path) ||
    /^(?:src\/)?scripts\/|(?:^|\/)supabase\/functions\//.test(path) ||
    packages.some((folder) => path.startsWith(folder));
}

/** The plain value a literal stands for, so a config with comments can be read. */
function literal(node) {
  if (node?.type === "ObjectExpression")
    return Object.fromEntries(
      node.properties.map((item) => [item.key?.value ?? item.key?.name, literal(item.value)]),
    );
  if (node?.type === "ArrayExpression") return node.elements.map(literal);
  return node?.value;
}
/**
 * The short names of tsconfig.json and package.json, as [pattern, targets]. As in
 * TypeScript, a name without a star comes first, then the one with the most before it.
 */
function aliasesOf({ paths, manifest, readText, parse }) {
  const found = [];
  let base = null;
  const read = (path, depth) => {
    const config = literal(
      parse(`(${readText(path) ?? "{}"}\n)`, "config.js")?.body[0]?.expression,
    );
    const options = config?.compilerOptions ?? {};
    const at = (target) => posix.join(posix.dirname(path), options.baseUrl ?? ".", target);
    if (typeof options.baseUrl === "string") base ??= at(".");
    if (options.paths && !found.length)
      for (const [name, targets] of Object.entries(options.paths))
        if (Array.isArray(targets)) found.push([name, targets.map(at)]);
    for (const next of [config?.extends ?? []].flat()) {
      if (depth > 5 || typeof next !== "string" || !next.startsWith(".")) continue;
      const parent = posix.join(posix.dirname(path), next);
      const file = [parent, `${parent}.json`].find((item) => paths.includes(item));
      if (file) read(file, depth + 1);
    }
  };
  const config = ["tsconfig.json", "jsconfig.json"].find((path) => paths.includes(path));
  if (config) read(config, 0);
  for (const [name, target] of Object.entries(manifest.imports ?? {})) {
    const file = typeof target === "string" ? target : target?.default;
    if (typeof file === "string") found.push([name, [posix.join(".", file)]]);
  }
  const before = ([pattern]) => (pattern.includes("*") ? pattern.indexOf("*") : Infinity);
  // Sorted by comparing, as Infinity - Infinity isn't a number.
  found.sort((a, b) => (before(a) === before(b) ? 0 : before(b) > before(a) ? 1 : -1));
  return { names: found, base: base === null ? [] : [["*", [posix.join(base, "*")]]] };
}

function importsOf(program) {
  return findAll(program, (node) =>
    ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)
      ? node.source && node.importKind !== "type" && node.exportKind !== "type"
      : node.type === "ImportExpression" ||
        (node.type === "CallExpression" &&
          (node.callee.type === "Import" || node.callee.name === "require")),
  )
    .map(({ node }) => (node.source ?? node.arguments[0])?.value)
    .filter((name) => typeof name === "string");
}

/** Every file the app folder leads to, by its own imports. */
export function reachedFiles({ paths, manifest, appRoot, source, readText, parse }) {
  const known = new Set(paths);
  const outside = outsideApp(paths);
  const aliases = aliasesOf({ paths, manifest, readText, parse });
  const file = (path) => {
    // TypeScript lets “./a.js” stand for a.ts.
    const plain = path.replace(/\.([cm]?)jsx?$/, "");
    return [
      ...endings.map((end) => path + end),
      ...endings.slice(1).map((end) => plain + end),
      ...endings.slice(1).map((end) => `${path}/index${end}`),
    ].find((item) => known.has(item));
  };
  const resolve = (from, name) => {
    if (name.startsWith(".")) return file(posix.join(posix.dirname(from), name));
    const fits = ([pattern]) => {
      const [start, end] = pattern.split("*");
      return end === undefined
        ? name === pattern
        : name.length >= start.length + end.length && name.startsWith(start) && name.endsWith(end);
    };
    // Only the first name that fits counts. After it comes the folder names start from.
    for (const [pattern, targets] of [...aliases.names.filter(fits).slice(0, 1), ...aliases.base]) {
      const [start, end] = pattern.split("*");
      const rest = end === undefined ? "" : name.slice(start.length, name.length - end.length);
      const hit = targets.map((target) => file(target.replaceAll("*", () => rest))).find(Boolean);
      if (hit) return hit;
    }
    return undefined;
  };
  const reached = new Set(
    paths.filter(
      (path) => path.startsWith(`${appRoot}/`) && /\.[jt]sx?$/.test(path) && !outside(path),
    ),
  );
  // Files found on the way join the end of the same set, so this ends once all are read.
  for (const path of reached)
    for (const name of importsOf(source(path)?.program ?? { type: "Program", body: [] })) {
      const next = resolve(path, name);
      if (next && !outside(next) && /\.[cm]?[jt]sx?$/.test(next)) reached.add(next);
    }
  return reached;
}
