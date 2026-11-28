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
  /** On an HTML page: where the viewer drew it (opaque to the frame; persisted as given). */
  htmlAnchor?: unknown;
  htmlAdditionalTargets?: unknown;
  elementContext?: unknown;
}
/** A parsed Markdown block; opaque to the frame. */
export interface Block {
  readonly id: string;
  /** 1-based line in the Markdown where the block starts. */
  readonly startLine: number;
}
