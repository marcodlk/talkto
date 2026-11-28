import * as RV from "@talkto/api/reviews";
import type { Annotation } from "@plannotator/ui/types";
import { buildPersistedHtmlAnchor } from "@plannotator/ui/components/html-viewer";
import { fileOfSrc, nameOf } from "./files.js";
import type { NewComment } from "./api.js";

/*
  What a new comment is on, from the moment the reader picks it until the draft is saved: words of
  the text, an element of a page (a picture, a diagram node, a button), or a box on a picture. The
  server keeps the same three kinds (RV.Anchor); an element or region goes with a label, which the
  composer shows and agents read as the quote.
*/

export type Pending =
  | {
      readonly kind: "text";
      readonly quote: string;
      readonly prefix?: string | undefined;
      readonly suffix?: string | undefined;
      /** On an HTML page: the viewer's anchor, as JSON. */
      readonly htmlAnchor?: string | undefined;
    }
  | {
      readonly kind: "element";
      readonly label: string;
      readonly element: RV.PageElement;
      readonly htmlAnchor: string;
    }
  | {
      readonly kind: "region";
      readonly label: string;
      readonly element: RV.PageElement;
      readonly box: RV.ImageBox;
      readonly htmlAnchor: string;
    };

const maxAnchorBytes = RV.maxHtmlAnchorBytes;
const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const cut = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`;
const bytes = (text: string) => new TextEncoder().encode(text).length;

/** The composer's heading for a pending comment: the quote, or the element's or region's label. */
export const headingOf = (pending: Pending) =>
  pending.kind === "text" ? `“${cut(oneLine(pending.quote), 120)}”` : pending.label;

/** A pending comment as the drafts route takes it. */
export const commentOf = (
  pending: Pending,
  page: string | undefined,
  body: string,
): Omit<NewComment, "version"> =>
  pending.kind === "text"
    ? {
        quote: pending.quote,
        prefix: pending.prefix,
        suffix: pending.suffix,
        page,
        htmlAnchor: pending.htmlAnchor,
        target: undefined,
        body,
      }
    : {
        quote: pending.label,
        prefix: undefined,
        suffix: undefined,
        page,
        htmlAnchor: pending.htmlAnchor,
        target:
          pending.kind === "element"
            ? { kind: "element", element: pending.element }
            : { kind: "region", element: pending.element, box: pending.box },
        body,
      };

/** The viewer's anchor of a comment it reported, bounded for storage, as JSON. */
const persisted = (annotation: Annotation) =>
  JSON.stringify(
    buildPersistedHtmlAnchor(annotation, { maxBytes: maxAnchorBytes, maxTargets: 0 }).anchor,
  );

/**
 * What a report of the page viewer is on: a pinned element (it has an element anchor), or the
 * words of a selection. `label` is the viewer's name for a pinned element ("Image", "Heading").
 * A picture's `src` is resolved to the version's file it shows.
 */
export const pendingOf = (
  annotation: Annotation,
  label: string | undefined,
  page: string,
  files: ReadonlyArray<string>,
): Pending | null => {
  const anchor = annotation.htmlAnchor;
  if (anchor === undefined || bytes(anchor.selector) > RV.maxSelectorBytes) {
    const quote = oneLine(annotation.originalText);
    return quote === "" ? null : { kind: "text", quote, htmlAnchor: persisted(annotation) };
  }
  const context = annotation.elementContext;
  const written = context?.attrs?.find(([name]) => name === "src")?.[1];
  const src = written === undefined ? null : fileOfSrc(written, page, files);
  const text = oneLine(anchor.text ?? "");
  const tag = anchor.tagName.toLowerCase();
  let element: RV.PageElement = {
    selector: anchor.selector,
    tag: /^[a-z][a-z0-9-]{0,63}$/iu.test(tag) ? tag : "element",
  };
  if (text !== "") element = { ...element, text: cut(text, RV.maxElementText) };
  if (src !== null) element = { ...element, src: RV.FilePath.make(src) };
  const kind = label ?? context?.name ?? tag;
  const detail = src !== null ? nameOf(src) : text !== "" ? `“${cut(text, 60)}”` : context?.name;
  return {
    kind: "element",
    label: detail === undefined || detail === kind ? kind : `${kind} · ${detail}`,
    element,
    htmlAnchor: persisted(annotation),
  };
};

/** Whether an element is a picture a box can be drawn on. */
export const isPicture = (element: RV.PageElement) =>
  element.src !== undefined && /\.(png|jpe?g|gif|webp|avif|svg)$/iu.test(element.src);

/** A box drawn on a pinned picture. */
export const regionOf = (
  picture: Extract<Pending, { kind: "element" }>,
  box: RV.ImageBox,
): Pending => ({
  kind: "region",
  label: `Region ${box.w} × ${box.h} px at ${box.x}, ${box.y} of ${nameOf(picture.element.src ?? picture.element.tag)}`,
  element: picture.element,
  box,
  htmlAnchor: picture.htmlAnchor,
});
