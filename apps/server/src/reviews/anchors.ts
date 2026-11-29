import type * as RV from "@talkto/api/reviews";
import * as Dom from "./dom.js";
import type * as Model from "./model.js";

/**
 * Where review comments sit in a document, after the W3C TextQuoteSelector: the exact text of one
 * version's Markdown, up to `contextLength` characters on each side, and the offsets (UTF-16 code
 * units, end exclusive). Pure, so the rules are tested without a server (test/reviews-model.test.mjs).
 */

/** Characters kept on each side of a quote (`RV.contextLength`). */
export const contextLength = 32;
/**
 * Context characters that must agree before a quote that appears more than once is taken to be
 * one of its places, when the text around the places differs.
 */
export const confidentContext = 8;
/** Longest quote matched across Markdown syntax; longer ones must match the Markdown exactly. */
const tolerantLimit = 2_000;

/** The anchor of `body[start, end)`. */
export const anchorAt = (body: string, start: number, end: number): RV.TextAnchor => ({
  kind: "text",
  exact: body.slice(start, end),
  prefix: body.slice(Math.max(0, start - contextLength), start),
  suffix: body.slice(end, end + contextLength),
  start,
  end,
});

/** Every place `quote` appears in `body`, overlapping ones included. */
const occurrences = (body: string, quote: string) => {
  const found: Array<{ readonly start: number; readonly end: number }> = [];
  if (quote.length === 0) return found;
  for (let at = body.indexOf(quote); at !== -1; at = body.indexOf(quote, at + 1))
    found.push({ start: at, end: at + quote.length });
  return found;
};

/** Block markers a page drops next to the whitespace between words: headings, quotes, bullets. */
const isMarker = (char: string) => char === "#" || char === ">" || char === "+" || char === "-";
const isSpace = (char: string) => /\s/u.test(char);
const isDigit = (char: string) => char >= "0" && char <= "9";
/** Inline Markdown characters a rendered page drops: emphasis marks, code ticks, link brackets. */
const isInline = (char: string) =>
  char === "*" || char === "_" || char === "~" || char === "`" || char === "[" || char === "]";

/** For each position, the index of the next character that `test` accepts, or the length. */
const nextWhere = (text: string, test: (char: string) => boolean) => {
  const next = new Int32Array(text.length + 1);
  next[text.length] = text.length;
  for (let i = text.length - 1; i >= 0; i--) next[i] = test(text[i] ?? "") ? i : (next[i + 1] ?? 0);
  return next;
};

/**
 * What a rendered page shows of some Markdown, with where each of its characters came from: inline
 * syntax (emphasis, code ticks, link brackets and targets, tags) dropped, and every run of
 * whitespace and block markers (`#`, `>`, bullets, `1.`) that holds whitespace read as one space.
 * One pass over the text, so a quote is matched in time proportional to the text.
 */
const project = (text: string) => {
  const nextClose = nextWhere(text, (char) => char === ">" || char === "\n");
  const nextParen = nextWhere(text, (char) => char === ")" || isSpace(char));
  const chars: Array<string> = [];
  /** The text offsets a projected character starts and ends at. */
  const starts: Array<number> = [];
  const ends: Array<number> = [];
  const emit = (char: string, from: number, to: number) => {
    chars.push(char);
    starts.push(from);
    ends.push(to);
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i] ?? "";
    // A link target `](…)` or a tag `<…>` on one line: dropped whole.
    if (char === "]" && text[i + 1] === "(") {
      const close = nextParen[i + 2] ?? text.length;
      if (text[close] === ")") {
        i = close + 1;
        continue;
      }
    }
    if (char === "<") {
      const close = nextClose[i + 1] ?? text.length;
      if (text[close] === ">") {
        i = close + 1;
        continue;
      }
    }
    if (isInline(char)) {
      i += 1;
      continue;
    }
    // A run of whitespace, markers and list numbers: one space when it holds whitespace.
    let j = i;
    let spaced = false;
    for (;;) {
      const at = text[j] ?? "";
      if (isSpace(at)) {
        spaced = true;
        j += 1;
      } else if (isMarker(at) || at === "*") j += 1;
      else if (isDigit(at)) {
        let k = j;
        while (isDigit(text[k] ?? "")) k += 1;
        if (text[k] !== ".") break;
        j = k + 1;
      } else break;
    }
    if (spaced) {
      emit(" ", i, j);
      i = j;
      continue;
    }
    emit(char, i, i + 1);
    i += 1;
  }
  return { text: chars.join(""), starts, ends };
};

/**
 * The places a quote copied from the rendered page appears in the Markdown: the quote and the
 * Markdown compared as the page shows them (`project`), each place mapped back to the Markdown.
 */
const tolerantOccurrences = (body: string, quote: string) => {
  if (quote.length > tolerantLimit) return [];
  const wanted = project(quote).text.trim();
  if (wanted === "") return [];
  const shown = project(body);
  return occurrences(shown.text, wanted).map((place) => ({
    start: shown.starts[place.start] ?? 0,
    end: shown.ends[place.end - 1] ?? 0,
  }));
};

/** What a page shows of some Markdown: inline syntax gone and whitespace runs as one space. */
export const plain = (text: string) =>
  text
    .replace(/\]\([^)\s]*\)/g, "")
    .replace(/[*_~\x60[\]]/g, "")
    .replace(/\s+/g, " ");

/** How many characters two strings share at their ends (`fromEnd`) or starts. */
const shared = (a: string, b: string, fromEnd: boolean) => {
  let n = 0;
  const limit = Math.min(a.length, b.length);
  while (n < limit) {
    const x = fromEnd ? a[a.length - 1 - n] : a[n];
    const y = fromEnd ? b[b.length - 1 - n] : b[n];
    if (x !== y) break;
    n += 1;
  }
  return n;
};
/** How well the text around one place agrees with a prefix and suffix: matching characters. */
const agreement = (
  body: string,
  place: { readonly start: number; readonly end: number },
  prefix: string,
  suffix: string,
  normalize: (text: string) => string,
) =>
  shared(
    normalize(body.slice(Math.max(0, place.start - 2 * contextLength), place.start)),
    normalize(prefix),
    true,
  ) +
  shared(normalize(body.slice(place.end, place.end + 2 * contextLength)), normalize(suffix), false);

/** The one place whose context agrees best, if it is clearly the best; otherwise null. */
const best = <P extends { readonly start: number; readonly end: number }>(
  places: ReadonlyArray<P>,
  score: (place: P) => number,
  minimum: number,
): P | null => {
  const ranked = places
    .map((place) => ({ place, score: score(place) }))
    .toSorted((a, b) => b.score - a.score);
  const [first, second] = ranked;
  if (first === undefined || first.score < minimum) return null;
  if (second !== undefined && second.score === first.score) return null;
  return first.place;
};

/** Where a new comment's quote sits in a version, or why it cannot be placed. */
export type Located =
  | { readonly kind: "found"; readonly anchor: RV.TextAnchor }
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous"; readonly count: number };

/**
 * Place a new comment's quote in a version's Markdown. The quote is matched exactly first, then
 * across Markdown syntax (a quote selected on the rendered page). A quote found more than once is
 * placed only where its prefix and suffix agree better than anywhere else.
 */
export const locate = (
  body: string,
  selector: { readonly quote: string; readonly prefix?: string; readonly suffix?: string },
): Located => {
  const exact = occurrences(body, selector.quote);
  const places = exact.length > 0 ? exact : tolerantOccurrences(body, selector.quote);
  if (places.length === 0) return { kind: "missing" };
  const [only] = places;
  if (places.length === 1 && only !== undefined)
    return { kind: "found", anchor: anchorAt(body, only.start, only.end) };
  const prefix = selector.prefix ?? "";
  const suffix = selector.suffix ?? "";
  const chosen = best(places, (place) => agreement(body, place, prefix, suffix, plain), 1);
  return chosen === null
    ? { kind: "ambiguous", count: places.length }
    : { kind: "found", anchor: anchorAt(body, chosen.start, chosen.end) };
};

/** What a new version does to one open thread. */
export type Reanchored<A extends Model.Anchor = Model.Anchor> =
  | { readonly kind: "carried"; readonly anchor: A }
  | { readonly kind: "outdated" };

/**
 * Carry an open thread's anchor to a new version: its exact quote must appear in the new text, and
 * when it appears more than once, its stored prefix and suffix must pick one place with at least
 * `confidentContext` matching characters and more than any other place. Anything else is outdated.
 */
export const reanchor = (anchor: RV.TextAnchor, body: string): Reanchored<RV.TextAnchor> => {
  const places = occurrences(body, anchor.exact);
  const [only] = places;
  if (places.length === 1 && only !== undefined)
    return { kind: "carried", anchor: anchorAt(body, only.start, only.end) };
  const chosen = best(
    places,
    (place) => agreement(body, place, anchor.prefix, anchor.suffix, (text) => text),
    confidentContext,
  );
  return chosen === null
    ? { kind: "outdated" }
    : { kind: "carried", anchor: anchorAt(body, chosen.start, chosen.end) };
};

/** What a new version shows on the page a comment is on. */
export interface PageFacts {
  readonly path: string;
  /** The page's text and HTML, or undefined when the version has no such page. */
  readonly page: { readonly text: string; readonly dom: () => Dom.Element } | undefined;
  /** Its files' SHA-256 by path. */
  readonly files: ReadonlyMap<string, string>;
  /** Whether the page's bytes are those of the version the comment is on. */
  readonly unchanged: boolean;
}
/**
 * Carry a comment on an element or a picture's region to a new version's same page. On a page
 * whose bytes did not change it carries as it is, unless it is on a picture that changed. Otherwise its selector must pick exactly one
 * element of its tag in the new page: one that still shows its text, or, for a picture and a box
 * drawn on one, that still shows the same picture, byte for byte. Anything else is outdated.
 */
export const reanchorElement = (
  anchor: Model.ElementAnchor | Model.RegionAnchor,
  facts: PageFacts,
): Reanchored => {
  if (facts.page === undefined) return { kind: "outdated" };
  const src = anchor.element.src;
  // A picture's comment is on its bytes: an unchanged page can show a redrawn picture.
  if (facts.unchanged)
    return src === undefined || facts.files.get(src) === anchor.sha256
      ? carried(anchor)
      : { kind: "outdated" };
  const [found, ...more] = Dom.select(facts.page.dom(), anchor.element.selector);
  if (found === undefined || more.length > 0) return { kind: "outdated" };
  if (anchor.element.tag !== "element" && found.tag !== anchor.element.tag)
    return { kind: "outdated" };
  if (src !== undefined) {
    const shown = found.attrs.get("src");
    return shown !== undefined &&
      Dom.fileOfSrc(facts.path, shown) === src &&
      facts.files.get(src) === anchor.sha256
      ? carried(anchor)
      : { kind: "outdated" };
  }
  const text = anchor.kind === "element" ? anchor.element.text : undefined;
  // The viewer cuts a long text with an ellipsis (targets.ts).
  const wanted = text?.replace(/…$/u, "");
  return wanted !== undefined && wanted !== "" && Dom.textOf(found).includes(wanted)
    ? carried(anchor)
    : { kind: "outdated" };
};
const carried = (anchor: Model.Anchor): Reanchored => ({ kind: "carried", anchor });
