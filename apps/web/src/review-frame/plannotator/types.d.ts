export declare enum AnnotationType {
  DELETION = "DELETION",
  COMMENT = "COMMENT",
  GLOBAL_COMMENT = "GLOBAL_COMMENT",
}
export type EditorMode = "selection" | "comment" | "redline" | "quickLabel";
/** One comment or deletion the viewer highlights; the fields the review frame sets. */
export interface Annotation {
  id: string;
  blockId: string;
  startOffset: number;
  endOffset: number;
  type: AnnotationType;
  text?: string;
  originalText: string;
  createdA: number;
  author?: string;
  /** On an HTML page: where the viewer drew it (persisted as given). */
  htmlAnchor?: HtmlElementAnchor;
  htmlAdditionalTargets?: unknown;
  elementContext?: HtmlElementContext;
  /** A comment on a box of a picture (the image viewer's). */
  imageRegion?: ImageRegion;
}
/** A pinned element's anchor, built in the page's bridge. */
export interface HtmlElementAnchor {
  selector: string;
  tagName: string;
  text?: string;
}
/** A pinned element as the bridge describes it; every field is the page's. */
export interface HtmlElementContext {
  tag: string;
  id?: string;
  name?: string;
  text?: string;
  attrs?: Array<[string, string]>;
  rect?: { x: number; y: number; w: number; h: number; vw: number; vh: number };
}
/** A box on a picture, in the picture's own pixels. */
export interface ImageRegion {
  readonly v: 1;
  readonly src: string;
  readonly sourceLine: number | null;
  readonly box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly naturalWidth: number;
  readonly naturalHeight: number;
}
/** The composer handed to the host: what a comment here would be on. */
export interface HostDraft {
  annotation: Annotation;
  intent: "selection" | "compose";
  label?: string;
  cancel: () => void;
}
/** A parsed Markdown block; opaque to the frame. */
export interface Block {
  readonly id: string;
  /** 1-based line in the Markdown where the block starts. */
  readonly startLine: number;
}
