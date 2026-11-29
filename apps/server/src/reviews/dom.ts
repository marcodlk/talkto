import { decodeEntities } from "./site.js";

/*
  A page's elements as its HTML builds them before scripts run, and the CSS selectors the page
  viewer writes for an element it anchors to (`#id`, `tag[attr="value"]`, `tag.class`, and
  `tag:nth-of-type(n)` steps joined by `>`). A comment on an element follows it to a new version
  only when its selector still picks exactly one element there (anchors.ts). Anything this does not
  read the way a browser would fails closed: no element, so the comment is outdated.

  Pure and one pass over the HTML, so it is tested without a server (test/reviews-model.test.mjs)
  and takes time in proportion to the page whatever it holds.
*/

/** Text between a page's tags, its entities decoded. */
export interface Text {
  readonly kind: "text";
  readonly text: string;
}
export interface Element {
  readonly kind: "element";
  readonly tag: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly children: Array<Element | Text>;
  readonly parent: Element | null;
  /** Its place among its parent's children of its tag, from 1, as `:nth-of-type` counts. */
  readonly index: number;
  /** How many children of each tag it holds so far, while the page is read. */
  readonly kinds: Map<string, number>;
}

/** Elements that never hold content. */
const voids = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
/** Elements whose content is text up to their end tag. */
const rawText = new Set(["script", "style", "textarea", "title"]);
const blockish = [
  ..."address article aside blockquote details div dl fieldset figure footer form h1 h2 h3".split(
    " ",
  ),
  ..."h4 h5 h6 header hr main nav ol p pre section table ul".split(" "),
];
/** An open element a new start tag ends, as HTML's optional end tags do. */
const ends = new Map<string, ReadonlySet<string>>([
  ["li", new Set(["li"])],
  ["dt", new Set(["dt", "dd"])],
  ["dd", new Set(["dt", "dd"])],
  ["tr", new Set(["tr", "td", "th"])],
  ["td", new Set(["td", "th"])],
  ["th", new Set(["td", "th"])],
  ["option", new Set(["option"])],
  ["thead", new Set(["thead", "tbody", "tfoot", "tr", "td", "th"])],
  ["tbody", new Set(["thead", "tbody", "tfoot", "tr", "td", "th"])],
  ["tfoot", new Set(["thead", "tbody", "tfoot", "tr", "td", "th"])],
  ...blockish.map((tag) => [tag, new Set(["p"])] as const),
]);
const isNameChar = (char: string | undefined) => char !== undefined && /[A-Za-z0-9:_-]/u.test(char);
const isSpace = (char: string | undefined) => char !== undefined && /\s/u.test(char);

/** A start tag's attributes, between its name and `>`. */
const attributesOf = (source: string) => {
  const attrs = new Map<string, string>();
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of source.matchAll(pattern)) {
    const name = (match[1] ?? "").toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return attrs;
};

/** The page's root, whose children are its top-level elements and text. */
export const parse = (html: string): Element => {
  const lower = html.toLowerCase();
  const lastQuote = { '"': html.lastIndexOf('"'), "'": html.lastIndexOf("'") };
  const root: Element = {
    kind: "element",
    tag: "#root",
    attrs: new Map(),
    children: [],
    parent: null,
    index: 1,
    kinds: new Map(),
  };
  const stack: Array<Element> = [root];
  const open = new Map<string, number>();
  const top = () => stack[stack.length - 1] ?? root;
  const pop = () => {
    const done = stack.pop();
    if (done !== undefined) open.set(done.tag, (open.get(done.tag) ?? 1) - 1);
  };
  const text = (value: string) => {
    if (value !== "") top().children.push({ kind: "text", text: decodeEntities(value) });
  };
  /** Where the tag starting at `from` ends, past its `>`, skipping quoted attribute values. */
  const tagEnd = (from: number) => {
    for (let at = from; at < html.length; at++) {
      const char = html[at];
      if (char === ">") return at + 1;
      if (char === '"' || char === "'") {
        if (at >= lastQuote[char]) break;
        at = html.indexOf(char, at + 1);
      }
    }
    const close = html.indexOf(">", from);
    return close === -1 ? -1 : close + 1;
  };
  let at = 0;
  while (at < html.length) {
    const start = html.indexOf("<", at);
    if (start === -1) {
      text(html.slice(at));
      break;
    }
    text(html.slice(at, start));
    if (html.startsWith("<!--", start)) {
      const close = html.indexOf("-->", start + 4);
      if (close === -1) break;
      at = close + 3;
      continue;
    }
    const next = html[start + 1];
    if (next === "!" || next === "?") {
      const close = html.indexOf(">", start);
      if (close === -1) break;
      at = close + 1;
      continue;
    }
    const closing = next === "/";
    let nameEnd = start + (closing ? 2 : 1);
    while (isNameChar(html[nameEnd])) nameEnd += 1;
    const tag = lower.slice(start + (closing ? 2 : 1), nameEnd);
    if (tag === "") {
      text("<");
      at = start + 1;
      continue;
    }
    const end = tagEnd(nameEnd);
    if (end === -1) {
      text(html.slice(start));
      break;
    }
    at = end;
    if (closing) {
      // An end tag closes the nearest open element of its name, and those inside it.
      if ((open.get(tag) ?? 0) === 0) continue;
      while (stack.length > 1 && top().tag !== tag) pop();
      pop();
      continue;
    }
    const closes = ends.get(tag);
    while (closes !== undefined && stack.length > 1 && closes.has(top().tag)) pop();
    const parent = top();
    const index = (parent.kinds.get(tag) ?? 0) + 1;
    parent.kinds.set(tag, index);
    const element: Element = {
      kind: "element",
      tag,
      attrs: attributesOf(html.slice(nameEnd, end - 1)),
      children: [],
      parent,
      index,
      kinds: new Map(),
    };
    parent.children.push(element);
    if (voids.has(tag) || html[end - 2] === "/") continue;
    if (rawText.has(tag)) {
      const close = lower.indexOf(`</${tag}`, end);
      const stop = close === -1 ? html.length : close;
      if (stop > end)
        element.children.push({ kind: "text", text: decodeEntities(html.slice(end, stop)) });
      const after = close === -1 ? -1 : html.indexOf(">", close);
      at = after === -1 ? html.length : after + 1;
      continue;
    }
    stack.push(element);
    open.set(tag, (open.get(tag) ?? 0) + 1);
  }
  return root;
};

/** One step of a selector: a tag, an ID, classes, attributes and a position among its kind. */
interface Step {
  readonly tag: string | null;
  readonly id: string | null;
  readonly classes: ReadonlyArray<string>;
  readonly attrs: ReadonlyArray<readonly [string, string | null]>;
  readonly nth: number | null;
}

/** A CSS identifier at `at` with its escapes undone (CSS.escape writes them), and where it ends. */
const identAt = (source: string, at: number): readonly [string, number] => {
  let value = "";
  let i = at;
  while (i < source.length) {
    const char = source[i] ?? "";
    if (char === "\\") {
      const hex = /^[0-9a-fA-F]{1,6}/u.exec(source.slice(i + 1, i + 7))?.[0];
      if (hex !== undefined) {
        value += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 1 + hex.length;
        if (isSpace(source[i])) i += 1;
      } else {
        value += source[i + 1] ?? "";
        i += 2;
      }
    } else if (/[A-Za-z0-9_-]/u.test(char) || char.charCodeAt(0) > 0x7f) {
      value += char;
      i += 1;
    } else break;
  }
  return [value, i];
};

/** The steps of a selector joined by `>`, or null for anything else (a selector it cannot read). */
export const parseSelector = (selector: string): ReadonlyArray<Step> | null => {
  const steps: Array<Step> = [];
  let i = 0;
  const skip = () => {
    while (isSpace(selector[i])) i += 1;
  };
  skip();
  while (i < selector.length) {
    let tag: string | null = null;
    let id: string | null = null;
    const classes: Array<string> = [];
    const attrs: Array<readonly [string, string | null]> = [];
    let nth: number | null = null;
    if (selector[i] === "*") i += 1;
    else if (/[A-Za-z]/u.test(selector[i] ?? "")) {
      const [name, next] = identAt(selector, i);
      tag = name.toLowerCase();
      i = next;
    }
    for (;;) {
      const char = selector[i];
      if (char === "#" || char === ".") {
        const [name, next] = identAt(selector, i + 1);
        if (name === "") return null;
        if (char === "#") id = name;
        else classes.push(name);
        i = next;
      } else if (char === "[") {
        const [name, next] = identAt(selector, i + 1);
        i = next;
        if (name === "") return null;
        if (selector[i] === "]") {
          attrs.push([name.toLowerCase(), null]);
          i += 1;
          continue;
        }
        if (selector[i] !== "=" || selector[i + 1] !== '"') return null;
        i += 2;
        let value = "";
        while (i < selector.length && selector[i] !== '"') {
          if (selector[i] === "\\") i += 1;
          value += selector[i] ?? "";
          i += 1;
        }
        if (selector[i] !== '"' || selector[i + 1] !== "]") return null;
        i += 2;
        attrs.push([name.toLowerCase(), value]);
      } else if (selector.startsWith(":nth-of-type(", i)) {
        const match = /^:nth-of-type\((\d{1,6})\)/u.exec(selector.slice(i));
        if (match === null) return null;
        nth = Number(match[1]);
        i += match[0].length;
      } else break;
    }
    if (tag === null && id === null && classes.length === 0 && attrs.length === 0) return null;
    steps.push({ tag, id, classes, attrs, nth });
    skip();
    if (i >= selector.length) break;
    // Only the child combinator: a descendant one is not what the viewer writes.
    if (selector[i] !== ">") return null;
    i += 1;
    skip();
  }
  return steps.length === 0 ? null : steps;
};

const elementsOf = (node: Element) =>
  node.children.filter((child): child is Element => child.kind === "element");
const matchesStep = (element: Element, step: Step) => {
  if (step.tag !== null && element.tag !== step.tag) return false;
  if (step.id !== null && element.attrs.get("id") !== step.id) return false;
  const classes = new Set((element.attrs.get("class") ?? "").split(/\s+/u));
  if (step.classes.some((name) => !classes.has(name))) return false;
  if (
    step.attrs.some(([name, value]) =>
      value === null ? !element.attrs.has(name) : element.attrs.get(name) !== value,
    )
  )
    return false;
  return step.nth === null || element.index === step.nth;
};
const matchesFrom = (element: Element, steps: ReadonlyArray<Step>, index: number): boolean => {
  const step = steps[index];
  if (step === undefined || !matchesStep(element, step)) return false;
  if (index === 0) return true;
  const parent = element.parent;
  return parent !== null && parent.tag !== "#root" && matchesFrom(parent, steps, index - 1);
};

/** Every element the selector picks, in document order; none for a selector it cannot read. */
export const select = (root: Element, selector: string): ReadonlyArray<Element> => {
  const steps = parseSelector(selector);
  if (steps === null) return [];
  const found: Array<Element> = [];
  const pending: Array<Element> = elementsOf(root).toReversed();
  for (let element = pending.pop(); element !== undefined; element = pending.pop()) {
    if (matchesFrom(element, steps, steps.length - 1)) found.push(element);
    pending.push(...elementsOf(element).toReversed());
  }
  return found;
};

/** An element's text as the page shows it, its whitespace runs as one space. */
export const textOf = (element: Element): string => {
  const parts: Array<string> = [];
  const pending: Array<Element | Text> = [element];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.kind === "text") parts.push(node.text);
    else pending.push(...node.children.toReversed());
  }
  return parts.join("").replace(/\s+/gu, " ").trim();
};

/** The file a page's `src` attribute names, as a path in the version, or null for another site. */
export const fileOfSrc = (page: string, src: string): string | null => {
  let url: URL;
  try {
    url = new URL(src, `https://page.invalid/${page}`);
  } catch {
    return null;
  }
  if (url.origin !== "https://page.invalid") return null;
  try {
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
};
