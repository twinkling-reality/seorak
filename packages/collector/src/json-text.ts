/**
 * json-text.ts: change one value inside a JSON file that a person also edits,
 * and leave every other byte as they wrote it: indentation, line ends, key
 * order, the spelling of numbers, and comments where the file may hold them.
 *
 * Parsing and printing the whole document again would keep the data and lose
 * all of that, and a comment could not be kept at all.
 */

/** A step into the document: a member's name or an element's index. */
export type JsonPath = readonly (string | number)[];

export type JsonEdit =
  /** Give the value at `path` this value. Adds the last member when missing. */
  | { op: "set"; path: JsonPath; value: unknown }
  /** Take the member or element at `path` out. */
  | { op: "remove"; path: JsonPath }
  /** Put `value` behind the last element of the array at `path`. */
  | { op: "append"; path: JsonPath; value: unknown };

interface Span {
  /** Where the value begins and ends. */
  start: number;
  end: number;
}

interface Item extends Span {
  /** Where the member or element begins: its name, or the value itself. */
  from: number;
  name: string | null;
  value: Node;
}

interface Node extends Span {
  items: Item[] | null;
}

interface Document {
  text: string;
  /** `text` with every comment as spaces, so that offsets stay the same. */
  bare: string;
  root: Node;
}

const SPACE = /[\t\n\r ]/;

/** Replace comments, and a byte order mark, with spaces of the same length. */
function withoutComments(text: string): string {
  let out = "";
  let at = 0;
  if (text.charCodeAt(0) === 0xfeff) {
    out = " ";
    at = 1;
  }
  while (at < text.length) {
    const char = text[at]!;
    if (char === '"') {
      const end = endOfString(text, at);
      out += text.slice(at, end);
      at = end;
      continue;
    }
    if (char === "/" && (text[at + 1] === "/" || text[at + 1] === "*")) {
      const line = text[at + 1] === "/";
      const found = line ? text.slice(at).search(/[\r\n]/) : text.indexOf("*/", at + 2);
      const end = found === -1 ? text.length : line ? at + found : found + 2;
      // An unfinished block comment stays, so that the parser refuses it.
      if (!line && found === -1) return out + text.slice(at);
      out += text.slice(at, end).replace(/[^\r\n]/g, " ");
      at = end;
      continue;
    }
    out += char;
    at += 1;
  }
  return out;
}

/** The offset behind the string that opens at `at`. */
function endOfString(text: string, at: number): number {
  let end = at + 1;
  while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
  return Math.min(end + 1, text.length);
}

/** Read the shape of `bare`, which `JSON.parse` has already accepted. */
function readNode(bare: string, from: number): Node {
  let at = from;
  const skip = () => {
    while (SPACE.test(bare[at] ?? "")) at += 1;
  };
  skip();
  const start = at;
  const open = bare[at];
  if (open === '"') return { start, end: endOfString(bare, at), items: null };
  if (open !== "{" && open !== "[") {
    while (at < bare.length && !/[\t\n\r ,\]}]/.test(bare[at]!)) at += 1;
    return { start, end: at, items: null };
  }
  const close = open === "{" ? "}" : "]";
  const items: Item[] = [];
  at += 1;
  skip();
  while (bare[at] !== close) {
    const itemFrom = at;
    let name: string | null = null;
    if (open === "{") {
      const end = endOfString(bare, at);
      name = JSON.parse(bare.slice(at, end)) as string;
      at = end;
      skip();
      at += 1; // the colon
    }
    const value = readNode(bare, at);
    items.push({ from: itemFrom, start: value.start, end: value.end, name, value });
    at = value.end;
    skip();
    if (bare[at] === ",") {
      at += 1;
      skip();
    }
  }
  return { start, end: at + 1, items };
}

function read(text: string, comments: boolean): { document: Document; value: unknown } {
  const bare = comments
    ? withoutComments(text)
    : text.charCodeAt(0) === 0xfeff
      ? ` ${text.slice(1)}`
      : text;
  const value: unknown = JSON.parse(bare);
  return { document: { text, bare, root: readNode(bare, 0) }, value };
}

/** Parse JSON, with `//` and block comments when `comments` allows them. */
export function parseJsonText(text: string, options: { comments?: boolean } = {}): unknown {
  return read(text, options.comments === true).value;
}

/** Whether a comment stands inside the value at `path`. */
export function holdsComment(text: string, path: JsonPath): boolean {
  const { document } = read(text, true);
  const { start, end } = nodeAt(document.root, path);
  return document.bare.slice(start, end) !== text.slice(start, end);
}

function itemIndex(node: Node, step: string | number): number {
  if (typeof step === "number") return node.items?.[step] === undefined ? -1 : step;
  // The last of two members with one name is the one that JSON.parse keeps.
  return node.items?.map((item) => item.name).lastIndexOf(step) ?? -1;
}

function nodeAt(root: Node, path: JsonPath): Node {
  let node = root;
  for (const step of path) {
    const item = node.items?.[itemIndex(node, step)];
    if (!item) throw new Error(`no value at ${path.join(".")}`);
    node = item.value;
  }
  return node;
}

/** The white space that the line holding `at` begins with. */
function indentAt(text: string, at: number): string {
  const line = Math.max(text.lastIndexOf("\n", at - 1), text.lastIndexOf("\r", at - 1)) + 1;
  return /^[\t ]*/.exec(text.slice(line))![0];
}

interface Layout {
  /** The line end of the file, or null for a file written on one line. */
  line: string | null;
  unit: string;
}

function layoutOf({ text, root }: Document): Layout {
  const line = /\r\n|\n|\r/.exec(text.trimEnd())?.[0] ?? null;
  const first = root.items?.[0];
  if (line === null) {
    // Nothing to imitate yet, so an empty document gets the usual two spaces.
    return first === undefined
      ? { line: /\r\n|\n|\r/.exec(text)?.[0] ?? "\n", unit: "  " }
      : { line: null, unit: "" };
  }
  const indent = first === undefined ? "" : indentAt(text, first.from);
  return { line, unit: indent === "" ? "  " : indent };
}

function print(value: unknown, layout: Layout, indent: string): string {
  if (layout.line === null) return JSON.stringify(value);
  return JSON.stringify(value, null, layout.unit).replaceAll("\n", layout.line + indent);
}

function insert(document: Document, node: Node, name: string | null, value: unknown): string {
  const { text, bare } = document;
  const layout = layoutOf(document);
  const label = name === null ? "" : `${JSON.stringify(name)}:${layout.line === null ? "" : " "}`;
  const last = node.items!.at(-1);
  const close = node.end - 1;
  // Behind whatever stands last, which can be a comment.
  let tail = close;
  while (SPACE.test(text[tail - 1]!)) tail -= 1;
  const afterComment = bare[tail - 1] !== text[tail - 1];
  if (last === undefined) {
    if (layout.line === null) return text.slice(0, tail) + label + print(value, layout, "") + text.slice(close);
    const outer = indentAt(text, node.start);
    const inner = outer + layout.unit;
    return (
      text.slice(0, tail) +
      layout.line + inner + label + print(value, layout, inner) +
      layout.line + outer +
      text.slice(close)
    );
  }
  const lead = /[\t\n\r ]*$/.exec(text.slice(0, last.from))![0];
  const ownLine = /[\r\n]/.test(lead) || afterComment;
  const indent = indentAt(text, last.from);
  const printed = ownLine
    ? (layout.line ?? "\n") + indent + label + print(value, layout, indent)
    : lead + label + JSON.stringify(value);
  return (
    text.slice(0, last.end) + "," + text.slice(last.end, tail) + printed +
    (afterComment && !/[\r\n]/.test(text.slice(tail, close)) ? "\n" : "") +
    text.slice(tail)
  );
}

function removeItem({ text, bare }: Document, node: Node, index: number): string {
  const items = node.items!;
  const item = items[index]!;
  let from = item.from;
  while (SPACE.test(text[from - 1]!)) from -= 1;
  const behind = text.slice(item.end);
  const endsLine = /^[\t ]*(?:[\r\n]|$)/.test(behind);
  // A line comment in front has to keep the line end that closes it.
  const joinsComment = bare[from - 1] !== text[from - 1] && !endsLine;
  const head = text.slice(0, joinsComment ? item.from : from);
  if (items.length === 1) {
    const rest = text.slice(item.end, node.end - 1);
    const empty = head.length === node.start + 1 && rest.trim() === "";
    return head + (empty ? "" : rest) + text.slice(node.end - 1);
  }
  if (index === items.length - 1) {
    const before = items[index - 1]!;
    const comma = bare.indexOf(",", before.end);
    return text.slice(0, comma) + head.slice(comma + 1) + behind;
  }
  const comma = bare.indexOf(",", item.end);
  return text.slice(0, item.from) + text.slice(item.end, comma) + text.slice(comma + 1).replace(/^[\t\n\r ]+/, "");
}

function editText(text: string, edit: JsonEdit, comments: boolean): string {
  const { document } = read(text, comments);
  if (edit.op === "append") {
    const array = nodeAt(document.root, edit.path);
    return insert(document, array, null, edit.value);
  }
  const parent = nodeAt(document.root, edit.path.slice(0, -1));
  const step = edit.path.at(-1)!;
  const index = itemIndex(parent, step);
  if (edit.op === "remove") {
    if (index === -1) throw new Error(`no value at ${edit.path.join(".")}`);
    return removeItem(document, parent, index);
  }
  if (index === -1) {
    if (typeof step !== "string" || text[parent.start] !== "{") {
      throw new Error(`no value at ${edit.path.join(".")}`);
    }
    return insert(document, parent, step, edit.value);
  }
  const item = parent.items![index]!;
  return (
    text.slice(0, item.start) +
    print(edit.value, layoutOf(document), indentAt(text, item.from)) +
    text.slice(item.end)
  );
}

function editValue(value: unknown, edit: JsonEdit): void {
  let target = value as Record<string | number, unknown>;
  const path = edit.op === "append" ? edit.path : edit.path.slice(0, -1);
  for (const step of path) target = target[step] as Record<string | number, unknown>;
  if (edit.op === "append") {
    if (!Array.isArray(target)) throw new Error(`${path.join(".")} is not a list`);
    target.push(edit.value);
  }
  else if (edit.op === "set") target[edit.path.at(-1)!] = edit.value;
  else if (Array.isArray(target)) target.splice(Number(edit.path.at(-1)), 1);
  else delete target[edit.path.at(-1)!];
}

/** The parsed document after `edits`, in order. The input stays as it is. */
export function applyJsonEdits(value: unknown, edits: readonly JsonEdit[]): unknown {
  const next: unknown = structuredClone(value);
  for (const edit of edits) editValue(next, structuredClone(edit));
  return next;
}

/**
 * The text after `edits`, in order. Everything that no edit names keeps its
 * bytes. Throws, rather than return a text that says something else than the
 * edits do.
 */
export function editJsonText(
  text: string,
  edits: readonly JsonEdit[],
  options: { comments?: boolean } = {},
): string {
  const comments = options.comments === true;
  const wanted = applyJsonEdits(parseJsonText(text, options), edits);
  let next = text;
  for (const edit of edits) next = editText(next, edit, comments);
  if (JSON.stringify(parseJsonText(next, options)) !== JSON.stringify(wanted)) {
    throw new Error("the file could not be changed without touching the rest of it");
  }
  return next;
}
