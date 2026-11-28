import type * as RV from "@talkto/api/reviews";

/*
  Quotes between the page and the server. Comments anchor to the Markdown source (the server's
  reviews/anchors.ts); the page shows rendered text. A new comment sends the rendered selection
  with the text around it, and the server finds it in the Markdown. An existing comment's quote is
  Markdown, so the page strips its inline syntax to find it among the rendered words.
*/

/** Where an anchor starts in its text: an element or a picture's region sits at the start. */
export const startOf = (anchor: RV.Anchor) => (anchor.kind === "text" ? anchor.start : 0);

/** How much text around a selection tells repeated quotes apart (RV.contextLength). */
export const contextLength = 32;

/**
 * Markdown as the page shows its words: inline markers, link targets, heading and list markers
 * removed, whitespace collapsed. An approximation, good enough to find a quote's words.
 */
export const rendered = (markdown: string) =>
  markdown
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/gu, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gmu, "")
    .replace(/[*_~`]/gu, "")
    .replace(/<[^>\n]*>/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

/** The selected text with up to `contextLength` characters of the container's text around it. */
export interface Selected {
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
}

/** The current selection inside `container`, or null when there is none there. */
export function selectionIn(container: Node, selection: Selection | null): Selected | null {
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  const before = document.createRange();
  before.setStart(container, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const after = document.createRange();
  after.setStart(range.endContainer, range.endOffset);
  after.setEnd(container, container.childNodes.length);
  const quote = range.toString();
  if (quote.trim() === "") return null;
  return {
    quote,
    prefix: before.toString().slice(-contextLength),
    suffix: after.toString().slice(0, contextLength),
  };
}

/** Whether a remembered selection is the one a new comment quotes (whitespace aside). */
export const sameQuote = (a: string, b: string) =>
  a.replace(/\s+/gu, " ").trim() === b.replace(/\s+/gu, " ").trim();
