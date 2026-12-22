import { createRequire } from "node:module";
import { join } from "node:path";

const fail = (code) => {
  throw new Error(code);
};
// Next.js ships the Babel parser it compiles apps with, so reading an app's code
// properly needs no dependency of ours: the project's own Next is used.
export function projectParser(root) {
  let parser;
  try {
    const require = createRequire(join(root, "package.json"));
    parser = require("next/dist/compiled/babel/parser");
  } catch {
    fail("dependencies_missing");
  }
  if (typeof parser?.parse !== "function") fail("dependencies_missing");
  return (code, filename = "file.tsx") => {
    try {
      const plugins = /\.[cm]?ts$/.test(filename)
        ? ["typescript"]
        : /\.tsx$/.test(filename)
          ? ["typescript", "jsx"]
          : ["jsx"];
      return parser.parse(code, { sourceType: "module", plugins }).program;
    } catch {
      return null;
    }
  };
}

const isNode = (value) => value !== null && typeof value?.type === "string";
/** Every node, parents first. A visitor that answers false skips what is inside. */
export function visit(node, visitor, parents = []) {
  if (visitor(node, parents) === false) return;
  for (const [name, value] of Object.entries(node)) {
    if (["loc", "leadingComments", "trailingComments", "innerComments", "extra"].includes(name))
      continue;
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) visit(child, visitor, [...parents, node]);
  }
}
export function findAll(node, matches) {
  const found = [];
  visit(node, (child, parents) => {
    if (matches(child, parents)) found.push({ node: child, parents });
  });
  return found;
}

/** Cuts and inserts by position, last one first, so everything else keeps its bytes. */
export function applyEdits(code, edits) {
  let result = code;
  for (const { start, end = start, text = "" } of [...edits].sort((a, b) => b.start - a.start))
    result = result.slice(0, start) + text + result.slice(end);
  return result;
}

// The widget is written once, in TypeScript. A JavaScript project gets the same
// source with its types cut out, so comments and layout stay as they were.
export function withoutTypes(code, parse) {
  const program = parse(code, "file.tsx") ?? fail("invalid_template");
  const cuts = [];
  const lineAfter = (end) => end + (/^[ \t]*\n/.exec(code.slice(end))?.[0].length ?? 0);
  const comma = (end) => end + (/^\s*,[ \t]*\n?[ \t]*/.exec(code.slice(end))?.[0].length ?? 0);
  visit(program, (node, parents) => {
    const cut = (start, end) => {
      cuts.push({ start, end });
      return false;
    };
    const statement =
      ["TSTypeAliasDeclaration", "TSInterfaceDeclaration"].includes(node.type) ||
      (node.type === "ImportDeclaration" && node.importKind === "type");
    if (statement) {
      const parent = parents.at(-1);
      const whole = parent?.type === "ExportNamedDeclaration" ? parent : node;
      return cut(whole.start, lineAfter(whole.end));
    }
    if (node.type === "ImportSpecifier" && node.importKind === "type")
      return cut(node.start, comma(node.end));
    if (
      ["TSTypeAnnotation", "TSTypeParameterDeclaration", "TSTypeParameterInstantiation"].includes(
        node.type,
      )
    )
      return cut(node.start, node.end);
    if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"].includes(node.type))
      cut(node.expression.end, node.end);
    // The “?” of an optional parameter sits right before its type.
    if (node.type === "Identifier" && node.optional && node.typeAnnotation)
      cut(node.typeAnnotation.start - 1, node.typeAnnotation.start);
    return true;
  });
  // “as List<T>” is one cut. The “<T>” inside it went with it.
  const whole = cuts.filter(
    (cut) =>
      !cuts.some((other) => other !== cut && other.start <= cut.start && cut.end <= other.end),
  );
  return applyEdits(code, whole).replace(/\n{3,}/g, "\n\n");
}
