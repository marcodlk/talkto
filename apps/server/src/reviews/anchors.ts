import type * as RV from "@talkto/api/reviews";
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

const escape = (char: string) => char.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
/** Inline Markdown a rendered page drops: emphasis marks, code ticks, link brackets and targets. */
const inlineSyntax = String.raw`(?:[*_~\x60]|\]\([^)\s]*\)|[[\]]|<[^>\n]*>)*`;
/** Between words: whitespace, with block markers (`#`, `>`, list bullets and numbers) a page drops. */
const blockGap = String.raw`(?:\s|[#>*+-]|\d+\.)*\s(?:\s|[#>*+-]|\d+\.)*`;
/**
 * The places a quote copied from the rendered page appears in the Markdown: each word's characters
 * in order, with inline syntax allowed between them and whitespace matching any block gap.
 */
const tolerantOccurrences = (body: string, quote: string) => {
  const words = quote.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || quote.length > tolerantLimit) return [];
  const pattern = words
    .map((word) => [...word].map(escape).join(inlineSyntax))
    .join(`${inlineSyntax}${blockGap}${inlineSyntax}`);
  const found: Array<{ readonly start: number; readonly end: number }> = [];
  const expression = new RegExp(pattern, "gu");
  for (const match of body.matchAll(expression))
    found.push({ start: match.index, end: match.index + match[0].length });
  return found;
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

/** What a new version shows on the page a comment is on: its text and its files' SHA-256 by path. */
export interface PageFacts {
  readonly path: string;
  /** The page's text, or undefined when the version has no such page. */
  readonly text: string | undefined;
  readonly files: ReadonlyMap<string, string>;
}
/**
 * Carry a comment on an element or a picture's region to a new version's same page. An element
 * that shows text carries while the page still shows that text. A region, and an element without
 * text, carries while the file it shows (its picture, or else the page itself) is unchanged, byte
 * for byte: a box drawn on one picture means nothing on another. Anything else is outdated.
 */
export const reanchorElement = (
  anchor: Model.ElementAnchor | Model.RegionAnchor,
  page: PageFacts,
): Reanchored => {
  if (page.text === undefined) return { kind: "outdated" };
  const text = anchor.kind === "element" ? anchor.element.text : undefined;
  if (text !== undefined) return page.text.includes(text) ? carried(anchor) : { kind: "outdated" };
  return page.files.get(anchor.element.src ?? page.path) === anchor.sha256
    ? carried(anchor)
    : { kind: "outdated" };
};
const carried = (anchor: Model.Anchor): Reanchored => ({ kind: "carried", anchor });
