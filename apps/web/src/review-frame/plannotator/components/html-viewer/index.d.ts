import type { ForwardRefExoticComponent, RefAttributes } from "react";
import type { Annotation, EditorMode, HostDraft } from "../../types";
/** The frame a link was clicked in (bridge protocol 2). */
export interface HtmlViewerFrame {
  reload(search: string, hash?: string): boolean;
}
export interface HtmlViewerProps {
  rawHtml: string;
  annotations: Annotation[];
  onAddAnnotation: (annotation: Annotation) => void;
  onSelectAnnotation: (id: string | null) => void;
  selectedAnnotationId: string | null;
  mode: EditorMode;
  inputMethod: "drag" | "pinpoint";
  readOnly?: boolean;
  sandbox?: string;
  frameUrl?: (document: string) => Promise<string | null>;
  bridgeScriptUrl?: string;
  onOpenLink?: (href: string, frame?: HtmlViewerFrame) => void;
  initialFragment?: string;
  onUnanchoredChange?: (ids: string[]) => void;
  allowCommentImages?: boolean;
  maxAdditionalTargets?: number;
  maxWidth?: number | null;
  title?: string;
  annotateModeActive?: boolean;
  onAnnotateModeExit?: () => void;
  onAnnotateModeToggle?: () => void;
  onHostDraft?: ((draft: HostDraft | null) => void) | undefined;
  onStep?: (dir: 1 | -1) => void;
  stepInInteract?: boolean;
  onPageEscape?: () => void;
  pageNavigation?: boolean;
  frameScale?: number;
  fullViewport?: boolean;
  hideControls?: boolean;
  scrollBehavior?: "smooth" | "auto";
}
/** What a host can ask of a mounted HTML viewer. */
export interface HtmlViewerHandle {
  clearAllHighlights(): void;
  applySharedAnnotations(annotations: Annotation[]): void;
}
export declare const HtmlViewer: ForwardRefExoticComponent<
  HtmlViewerProps & RefAttributes<HtmlViewerHandle>
>;
/** A comment's place on the page, bounded for storage. */
export interface PersistedHtmlAnchor {
  originalText: string;
  htmlAnchor?: unknown;
  htmlAdditionalTargets?: unknown;
  elementContext?: unknown;
}
export declare function buildPersistedHtmlAnchor(
  source: {
    originalText: string;
    htmlAnchor?: unknown;
    htmlAdditionalTargets?: unknown;
    elementContext?: unknown;
  },
  options?: { maxBytes?: number; maxTargets?: number },
): { anchor: PersistedHtmlAnchor; droppedTargets: number };
/** A stored comment as the viewer draws it. */
export interface HostThread {
  id: string;
  originalText: string;
  htmlAnchor?: unknown;
  htmlAdditionalTargets?: unknown;
  elementContext?: unknown;
  state?: string;
  text?: string;
  author?: string;
  createdA?: number;
}
export declare function projectHostThreads(
  threads: readonly HostThread[],
  options?: { openOnly?: boolean; documentLevel?: "global" | "unanchored"; maxTargets?: number },
): Annotation[];
