import { posix } from "node:path";
import { applyEdits, findAll } from "./referrals-source.mjs";

// Changes to code someone else wrote. Each function reads a whole file and answers
// "present" when the work is already there, "changed" with the new source, or
// "unrecognized" for anything but the exact shape it knows. It never guesses: what
// isn't recognised is left alone, and the person gets the instruction instead.
const present = { status: "present" };
const unrecognized = { status: "unrecognized" };

export const unwrap = (node) =>
  ["TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression"].includes(node?.type)
    ? unwrap(node.expression)
    : node;
const isName = (node, name) => node?.type === "Identifier" && (!name || node.name === name);
const functions = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
]);
const inAsync = (parents) => parents.findLast((node) => functions.has(node.type))?.async === true;
/** `a.b.c(…)` as ["a", "b", "c"], when it is only plain names. */
export function calledPath(call) {
  const path = [];
  let node = call?.callee;
  while (node?.type === "MemberExpression" && !node.computed && isName(node.property)) {
    path.unshift(node.property.name);
    node = node.object;
  }
  return isName(node) ? [node.name, ...path] : ["", ...path];
}
export const callsTo = (program, ...tail) =>
  findAll(program, (node) => {
    if (node.type !== "CallExpression") return false;
    const path = calledPath(node);
    return path.length >= tail.length && tail.every((name, i) => path.at(i - tail.length) === name);
  });
export const mentions = (program, name) =>
  findAll(
    program,
    (node) => ["Identifier", "JSXIdentifier"].includes(node.type) && node.name === name,
  ).length > 0;
/** Whether the app itself already calls this, however it is written. */
export const uses = (program, name) =>
  callsTo(program, name).length > 0 ||
  findAll(program, (node) => node.type === "JSXOpeningElement" && node.name.name === name).length >
    0;
export const hasDirective = (program, value) =>
  program.directives.some((directive) => directive.value.value === value);
/** `export const runtime = …` and its like: whether it's there with a value that fits. */
const configured = (program, name, fits) =>
  findAll(
    program,
    (node, parents) =>
      node.type === "VariableDeclarator" &&
      isName(node.id, name) &&
      parents.at(-2)?.type === "ExportNamedDeclaration" &&
      fits(unwrap(node.init)?.value),
  ).length > 0;
const onEdge = (program) => configured(program, "runtime", (value) => value !== "nodejs");
/** Whether a page or layout can show something of one person, read on Next.js's Node server. */
export const rendersForOnePerson = (program) =>
  !onEdge(program) &&
  !configured(program, "dynamic", (value) => ["force-static", "error"].includes(value)) &&
  !findAll(program, (node) => node.type === "Directive" && /^use cache\b/.test(node.value.value))
    .length;

// How this file is written, so what is added reads like the rest of it.
function styleOf(code, program) {
  const imported = program.body.filter((node) => node.type === "ImportDeclaration").at(-1);
  const sample = imported ? code.slice(imported.start, imported.end) : code;
  const unit = /\n(\t+|  +)\S/.exec(code)?.[1] ?? "  ";
  return {
    quote: /'/.test(sample) && !/"/.test(sample) ? "'" : '"',
    semicolon: imported ? sample.endsWith(";") : /;[ \t]*\r?\n/.test(code),
    unit:
      unit[0] === "\t" ? "\t" : unit.slice(0, unit.length >= 4 && unit.length % 4 === 0 ? 4 : 2),
    eol: code.includes("\r\n") ? "\r\n" : "\n",
  };
}
const indentAt = (code, at) => /^[ \t]*/.exec(code.slice(code.lastIndexOf("\n", at - 1) + 1))[0];
/** Our lines, written with two spaces, double quotes and semicolons, in the file's own style. */
function styled(lines, style, indent) {
  return lines
    .map((line) => {
      const depth = /^(?: {2})*/.exec(line)[0].length / 2;
      let text = line.slice(depth * 2).replaceAll('"', style.quote);
      if (!style.semicolon) text = text.replace(/;$/, "");
      return `${indent}${style.unit.repeat(depth)}${text}`;
    })
    .join(style.eol);
}
export function importPath(from, to) {
  const path = posix.relative(posix.dirname(from), to.replace(/\.[jt]sx?$/, ""));
  return path.startsWith(".") ? path : `./${path}`;
}
function importEdit(code, program, style, name, from) {
  const line = styled([`import { ${name} } from "${from}";`], style, "");
  const last = program.body.filter((node) => node.type === "ImportDeclaration").at(-1);
  if (last) {
    // A comment after the last import stays beside it.
    const rest = /^[^\n]*/.exec(code.slice(last.end))[0].replace(/\r$/, "");
    if (!/^[ \t]*(?:\/\/.*)?$/.test(rest)) return null;
    return { start: last.end + rest.length, text: `${style.eol}${line}` };
  }
  const directive = program.directives.at(-1);
  if (directive) return { start: directive.end, text: `${style.eol}${style.eol}${line}` };
  return { start: 0, text: `${line}${style.eol}` };
}
function finish(code, path, parse, edits) {
  if (edits.some((edit) => !edit)) return unrecognized;
  const changed = applyEdits(code, edits);
  // Whatever happened above, a file that no longer parses is never written.
  return parse(changed, path) ? { status: "changed", code: changed } : unrecognized;
}

function propertiesOf(object) {
  const found = new Map();
  if (object?.type !== "ObjectExpression") return null;
  for (const property of object.properties) {
    const named = property.type === "ObjectProperty" || property.type === "ObjectMethod";
    const name = !property.computed && (property.key?.name ?? property.key?.value);
    if (!named || typeof name !== "string" || found.has(name)) return null;
    found.set(name, property);
  }
  return found;
}
/** One more property at the end of an object, whatever way the object is laid out. */
function addProperty(code, object, style, lines) {
  const last = object.properties.at(-1);
  if (!last) {
    if (code.slice(object.start + 1, object.end - 1).trim()) return null;
    const indent = indentAt(code, object.start);
    return {
      start: object.start + 1,
      end: object.end - 1,
      text: `${style.eol}${styled(lines, style, indent + style.unit)},${style.eol}${indent}`,
    };
  }
  const spread = code.slice(object.start, last.start).includes("\n");
  const indent = spread ? indentAt(code, last.start) : indentAt(code, object.start) + style.unit;
  const body = styled(
    spread ? lines : lines.filter((line) => !/^ *\/\//.test(line)),
    style,
    indent,
  );
  // A comment behind the last property belongs to it, so ours then goes first.
  if (/^,?[ \t]*\/[/*]/.test(code.slice(last.end)))
    return { start: object.start + 1, text: `${style.eol}${body},` };
  return { start: last.end, text: `,${spread ? style.eol + body : ` ${body.trimStart()}`}` };
}

export function editBetterAuth({ code, path, program, parse, lib }) {
  if (uses(program, "friendJoined")) return present;
  if (mentions(program, "friendJoined")) return unrecognized;
  const imported = program.body.some(
    (node) =>
      node.type === "ImportDeclaration" &&
      /^better-auth(?:\/minimal)?$/.test(node.source.value) &&
      node.specifiers.some(
        (item) => item.imported?.name === "betterAuth" && isName(item.local, "betterAuth"),
      ),
  );
  const calls = callsTo(program, "betterAuth").filter(({ node }) => isName(node.callee));
  if (!imported || calls.length !== 1 || calls[0].node.arguments.length !== 1) return unrecognized;
  const style = styleOf(code, program);
  // Loaded when someone signs up, because the adapter imports this file.
  let lines = [
    "// Counts a friend who came from a customer’s link.",
    "after: async (user) => {",
    `  const { friendJoined } = await import("${importPath(path, lib)}");`,
    "  await friendJoined(user);",
    "}",
  ];
  let object = calls[0].node.arguments[0];
  const levels = ["databaseHooks", "user", "create"];
  for (const [depth, name] of levels.entries()) {
    const properties = propertiesOf(object);
    if (!properties) return unrecognized;
    const next = properties.get(name);
    if (!next) {
      for (const outer of levels.slice(depth).reverse())
        lines = [
          `${outer}: {`,
          ...lines.map((line, i) => `  ${line}${i === lines.length - 1 ? "," : ""}`),
          "}",
        ];
      return finish(code, path, parse, [addProperty(code, object, style, lines)]);
    }
    object = next.value;
  }
  const hooks = propertiesOf(object);
  if (!hooks || hooks.has("after")) return unrecognized;
  return finish(code, path, parse, [addProperty(code, object, style, lines)]);
}

const supabaseCalls = (program) => [
  ...callsTo(program, "auth", "exchangeCodeForSession"),
  ...callsTo(program, "auth", "verifyOtp"),
];
export const signsInWithSupabase = (program) => supabaseCalls(program).length > 0;
/** `const { error } = await supabase.auth.verifyOtp(…); if (!error) { here }` */
export function editSupabaseRoute({ code, path, program, parse, lib }) {
  if (uses(program, "friendJoined")) return present;
  const calls = supabaseCalls(program);
  if (mentions(program, "friendJoined") || calls.length !== 1 || onEdge(program))
    return unrecognized;
  const { node: call, parents } = calls[0];
  const [awaited, declarator, declaration] = [parents.at(-1), parents.at(-2), parents.at(-3)];
  const block = parents.at(-4);
  const client = calledPath(call);
  const error =
    declarator?.type === "VariableDeclarator" && declarator.id.type === "ObjectPattern"
      ? declarator.id.properties.find((item) => item.key?.name === "error")?.value
      : null;
  if (
    awaited?.type !== "AwaitExpression" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.declarations.length !== 1 ||
    block?.type !== "BlockStatement" ||
    client.length !== 3 ||
    !client[0] ||
    !isName(error)
  )
    return unrecognized;
  const next = block.body[block.body.indexOf(declaration) + 1];
  if (
    next?.type !== "IfStatement" ||
    next.test.type !== "UnaryExpression" ||
    next.test.operator !== "!" ||
    !isName(next.test.argument, error.name) ||
    next.consequent.type !== "BlockStatement" ||
    !next.consequent.body.length
  )
    return unrecognized;
  const style = styleOf(code, program);
  const first = next.consequent.body[0];
  return finish(code, path, parse, [
    importEdit(code, program, style, "friendJoined", importPath(path, lib)),
    {
      start: first.start,
      text: styled(
        [
          "// Counts a friend who came from a customer’s link.",
          `await friendJoined((await ${client[0]}.auth.getUser()).data.user);`,
          "",
        ],
        style,
        indentAt(code, first.start),
      ).trimStart(),
    },
  ]);
}

/** One more child at the end of an element that already has some. */
function appendChild(code, element, style, tag) {
  const closing = (element.closingElement ?? element.closingFragment)?.start;
  if (!closing) return null;
  const line = code.lastIndexOf("\n", closing - 1) + 1;
  if (code.slice(line, closing).trim()) return { start: closing, text: tag };
  return { start: line, text: `${indentAt(code, closing)}${style.unit}${tag}${style.eol}` };
}
export function editLayout({ code, path, program, parse, component }) {
  if (uses(program, "ReferralJoin")) return present;
  const elements = (name) =>
    findAll(
      program,
      (node) => node.type === "JSXElement" && node.openingElement.name.name === name,
    );
  const [bodies, providers] = [elements("body"), elements("ClerkProvider")];
  if (
    mentions(program, "ReferralJoin") ||
    hasDirective(program, "use client") ||
    bodies.length !== 1 ||
    providers.length !== 1
  )
    return unrecognized;
  // It asks Clerk who is signed in, which only works inside its provider.
  const [body, provider] = [bodies[0], providers[0]];
  const inside = provider.parents.includes(body.node)
    ? provider.node
    : body.parents.includes(provider.node)
      ? body.node
      : null;
  if (!inside) return unrecognized;
  const style = styleOf(code, program);
  return finish(code, path, parse, [
    importEdit(code, program, style, "ReferralJoin", importPath(path, component)),
    appendChild(code, inside, style, "<ReferralJoin />"),
  ]);
}

/** Puts a component that shows nothing into the page’s body, after what is there. */
export function editBody({ code, path, program, parse, name, component }) {
  if (uses(program, name)) return present;
  const bodies = findAll(
    program,
    (node) => node.type === "JSXElement" && node.openingElement.name.name === "body",
  );
  if (mentions(program, name) || bodies.length !== 1) return unrecognized;
  const style = styleOf(code, program);
  return finish(code, path, parse, [
    importEdit(code, program, style, name, importPath(path, component)),
    appendChild(code, bodies[0].node, style, `<${name} />`),
  ]);
}

function defaultFunction(program) {
  const exported = program.body.find((node) => node.type === "ExportDefaultDeclaration");
  let node = exported?.declaration;
  if (isName(node)) {
    const { name } = node;
    node = program.body.find(
      (item) => item.type === "FunctionDeclaration" && item.id.name === name,
    );
    if (!node)
      for (const item of program.body)
        if (item.type === "VariableDeclaration")
          node ??= item.declarations.find((one) => isName(one.id, name))?.init;
  }
  return functions.has(node?.type) ? node : null;
}
const isNothing = (node) => !node || node.type === "NullLiteral" || isName(node, "undefined");
const sendsAway = (node) =>
  node?.type === "CallExpression" &&
  /^(?:redirect|permanentRedirect|notFound|unauthorized|forbidden)$/.test(node.callee.name);
/** `!user`, `user === null` and the like: past it, somebody is signed in. */
function saysNobody(test) {
  if (test.type === "UnaryExpression") return test.operator === "!";
  if (test.type === "BinaryExpression")
    return /^===?$/.test(test.operator) && [test.left, test.right].some(isNothing);
  if (test.type !== "LogicalExpression") return false;
  const sides = [test.left, test.right].map(saysNobody);
  return test.operator === "||" ? sides.includes(true) : !sides.includes(false);
}
/** Whether a branch ends the page by returning nothing or sending someone away. */
function endsPage(branch) {
  const last = branch?.type === "BlockStatement" ? branch.body.at(-1) : branch;
  if (last?.type === "ReturnStatement") return isNothing(last.argument) || sendsAway(last.argument);
  return last?.type === "ExpressionStatement" && sendsAway(last.expression);
}
/**
 * What a page shows to someone who is signed in: its last line, when everything
 * before it only ever ends the page for someone who isn't. Null when that isn't clear.
 */
function shownSignedIn(page) {
  if (page.body.type !== "BlockStatement") return page.body;
  const last = page.body.body.at(-1);
  if (last?.type !== "ReturnStatement") return null;
  const unclear = findAll(page.body, (node, parents) => {
    if (node === last || parents.some((parent) => functions.has(parent.type))) return false;
    if (node.type === "ReturnStatement")
      return !isNothing(node.argument) && !sendsAway(node.argument);
    if (node.type === "IfStatement")
      return (
        (endsPage(node.consequent) && !saysNobody(node.test)) ||
        (endsPage(node.alternate) && saysNobody(node.test))
      );
    return (
      node.type === "LogicalExpression" &&
      node.operator === "&&" &&
      sendsAway(node.right) &&
      !saysNobody(node.left)
    );
  });
  return unclear.length ? null : last.argument;
}
/** A page made on the server for each person, that ends in a plain element or fragment. */
export function editSettingsPage({ code, path, program, parse, component }) {
  if (uses(program, "Referrals")) return present;
  const page = defaultFunction(program);
  if (
    mentions(program, "Referrals") ||
    hasDirective(program, "use client") ||
    !rendersForOnePerson(program) ||
    !page
  )
    return unrecognized;
  const root = shownSignedIn(page);
  const tag = root?.type === "JSXElement" ? root.openingElement.name.name : "main";
  if (
    !["JSXElement", "JSXFragment"].includes(root?.type) ||
    !["main", "div", "section", "article"].includes(tag) ||
    !root.children.length
  )
    return unrecognized;
  const style = styleOf(code, program);
  return finish(code, path, parse, [
    importEdit(code, program, style, "Referrals", importPath(path, component)),
    appendChild(code, root, style, "<Referrals />"),
  ]);
}

/** The text of `stripe` or `getStripe()`, the only ways a client is passed on. */
function clientText(code, node) {
  const name = isName(node)
    ? node
    : isName(node?.callee) && !node.arguments?.length
      ? node.callee
      : null;
  return name && !/^[A-Z]/.test(name.name) ? code.slice(node.start, node.end) : null;
}
const webhookCalls = (program) => [
  ...callsTo(program, "webhooks", "constructEvent"),
  ...callsTo(program, "webhooks", "constructEventAsync"),
];
export const readsStripeEvents = (program) => webhookCalls(program).length > 0;
/** The variable that holds the webhook's signing secret, when the code names it. */
export function webhookSecretName(program) {
  const secret = unwrap(webhookCalls(program)[0]?.node.arguments[2]);
  return secret?.type === "MemberExpression" &&
    secret.object.type === "MemberExpression" &&
    isName(secret.object.object, "process") &&
    isName(secret.object.property, "env") &&
    isName(secret.property)
    ? secret.property.name
    : null;
}
/** Whether every signed event gets to this line: it's in POST itself, and nothing decides. */
function alwaysReached(parents, statement) {
  const at = parents.findLastIndex((node) => functions.has(node.type));
  const [handler, holder, declaration] = [parents[at], parents[at - 1], parents[at - 2]];
  const exported =
    handler?.type === "FunctionDeclaration"
      ? isName(handler.id, "POST") && holder.type === "ExportNamedDeclaration"
      : holder?.type === "VariableDeclarator" &&
        isName(holder.id, "POST") &&
        declaration.type === "VariableDeclaration" &&
        parents[at - 3]?.type === "ExportNamedDeclaration";
  if (!exported) return false;
  const inside = [...parents.slice(at + 1, parents.indexOf(statement)), statement];
  return inside.slice(0, -1).every((node, i) => {
    const next = inside[i + 1];
    if (node.type === "TryStatement") return node.block === next;
    if (node.type !== "BlockStatement") return false;
    return !node.body
      .slice(0, node.body.indexOf(next))
      .some((item) => ["ReturnStatement", "ThrowStatement"].includes(item.type));
  });
}
export function editWebhook({ code, path, program, parse, lib }) {
  if (uses(program, "referralPayment")) return present;
  const calls = webhookCalls(program);
  if (mentions(program, "referralPayment") || calls.length !== 1 || onEdge(program))
    return unrecognized;
  const { node: call, parents } = calls[0];
  const client = clientText(code, call.callee.object.object);
  const chain = parents.filter((node) => unwrap(node) === node && node.type !== "AwaitExpression");
  const [block, statement, holder] = chain.slice(-3);
  let event;
  if (holder?.type === "VariableDeclarator" && statement.declarations?.length === 1)
    event = holder.id;
  else if (
    holder?.type === "AssignmentExpression" &&
    holder.operator === "=" &&
    statement.type === "ExpressionStatement"
  )
    event = holder.left;
  const waits = parents
    .slice(parents.indexOf(holder))
    .some((node) => node.type === "AwaitExpression");
  if (
    !client ||
    !isName(event) ||
    block?.type !== "BlockStatement" ||
    (calledPath(call).at(-1) === "constructEventAsync" && !waits) ||
    !alwaysReached(parents, statement)
  )
    return unrecognized;
  const style = styleOf(code, program);
  // Right behind the check, inside its `try` too: what comes later may return first.
  const line = styled(
    [`referralPayment(${event.name}, ${client});`],
    style,
    indentAt(code, statement.start),
  );
  const rest = /^[^\n]*/.exec(code.slice(statement.end))[0].replace(/\r$/, "");
  if (!/^[ \t]*(?:\/\/.*)?$/.test(rest)) return unrecognized;
  return finish(code, path, parse, [
    importEdit(code, program, style, "referralPayment", importPath(path, lib)),
    { start: statement.end + rest.length, text: `${style.eol}${line}` },
  ]);
}

const checkoutCalls = (program) => callsTo(program, "checkout", "sessions", "create");
const modeOf = (object) => {
  const mode = propertiesOf(object)?.get("mode")?.value;
  return mode?.type === "StringLiteral" ? mode.value : undefined;
};
/** Whether this file starts a Checkout that could be a subscription. */
export const startsSubscriptions = (program) =>
  checkoutCalls(program).some(
    ({ node }) => !["payment", "setup"].includes(modeOf(node.arguments[0])),
  );
/** Whether a call's request options hold an idempotencyKey, or might. */
function repeats(options) {
  if (!options) return null;
  const known = propertiesOf(options);
  if (known && !known.has("idempotencyKey")) return null;
  return `It ${known ? "passes" : "may pass"} an idempotencyKey. Wrapped, the fields can differ between two clicks, and Stripe refuses a key that comes back with other fields, so make a new key for each click.`;
}
/** Whether the fields of a checkout went through withReferral, there or on the way to it. */
function wrapsFields(program, { node, parents }) {
  const wraps = (inside) => callsTo(inside, "withReferral").length > 0;
  const [fields] = node.arguments;
  if (!fields) return false;
  if (wraps(fields)) return true;
  const scopes = [program, ...parents.filter((parent) => functions.has(parent.type))].reverse();
  let known = false;
  for (const { name } of new Set(findAll(fields, (item) => isName(item)).map((item) => item.node)))
    for (const scope of scopes) {
      const made = findAll(
        scope,
        (item) =>
          (["VariableDeclarator", "FunctionDeclaration"].includes(item.type) &&
            isName(item.id, name)) ||
          (item.type === "AssignmentExpression" && isName(item.left, name)),
      );
      if (!made.length) continue;
      if (made.some((item) => wraps(item.node))) return true;
      known ||= isName(fields, name);
      break;
    }
  // Fields from somewhere else may be wrapped where this file calls withReferral for no checkout.
  return (
    !known &&
    modeOf(fields) === undefined &&
    callsTo(program, "withReferral").some(
      (call) => !checkoutCalls(program).some((other) => call.parents.includes(other.node)),
    )
  );
}
export function editCheckout({ code, path, program, parse, lib }) {
  const wrapping = uses(program, "withReferral");
  const calls = checkoutCalls(program).filter(
    (call) =>
      !["payment", "setup"].includes(modeOf(call.node.arguments[0])) &&
      !(wrapping && wrapsFields(program, call)),
  );
  if (wrapping && !calls.length) return present;
  const answer = checkoutEdits({ code, path, program, parse, lib, calls, wrapping });
  if (!wrapping || answer.status === "changed") return answer;
  const why = ["Another checkout in this file is wrapped already, but not every one.", answer.why];
  return { ...answer, why: why.filter(Boolean).join(" ") };
}
function checkoutEdits({ code, path, program, parse, lib, calls, wrapping }) {
  if (
    (!wrapping && mentions(program, "withReferral")) ||
    hasDirective(program, "use client") ||
    onEdge(program) ||
    !calls.length
  )
    return unrecognized;
  const [why] = calls.map(({ node }) => repeats(node.arguments[1])).filter(Boolean);
  if (why) return { ...unrecognized, why };
  const style = styleOf(code, program);
  const imported = findAll(
    program,
    (node) => node.type === "ImportSpecifier" && isName(node.local, "withReferral"),
  ).length;
  const edits = imported
    ? []
    : [importEdit(code, program, style, "withReferral", importPath(path, lib))];
  for (const { node, parents } of calls) {
    const [fields] = node.arguments;
    const client = clientText(code, node.callee.object.object.object);
    if (modeOf(fields) !== "subscription" || !client || !inAsync(parents)) return unrecognized;
    edits.push(
      { start: fields.start, text: "await withReferral(" },
      { start: fields.end, text: `, ${client})` },
    );
  }
  return finish(code, path, parse, edits);
}

/**
 * What an edit adds and takes away, for showing it first: [sign, line number, text].
 * Only insertions and one-line changes happen above, so a short look ahead is enough.
 */
export function changedLines(before, after) {
  const [a, b] = [before, after].map((text) => text.split(/\r?\n/));
  const lines = [];
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    let [gone, added] = [a.length - i, b.length - j];
    search: for (let far = 1; far < gone + added; far += 1)
      for (let down = 0; down <= far; down += 1)
        if (i + down < a.length && j + far - down < b.length && a[i + down] === b[j + far - down]) {
          [gone, added] = [down, far - down];
          break search;
        }
    for (let n = 0; n < gone; n += 1) lines.push(["-", i + n + 1, a[i + n]]);
    for (let n = 0; n < added; n += 1) lines.push(["+", j + n + 1, b[j + n]]);
    i += gone;
    j += added;
  }
  return lines;
}
