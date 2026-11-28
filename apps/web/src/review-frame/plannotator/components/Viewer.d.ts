import type { ForwardRefExoticComponent, RefAttributes } from "react";
import type { Annotation, Block, EditorMode, HostDraft } from "../types";
export interface ViewerProps {
  blocks: Block[];
  markdown: string;
  annotations: Annotation[];
  onAddAnnotation: (annotation: Annotation) => void;
  onSelectAnnotation: (id: string | null) => void;
  selectedAnnotationId: string | null;
  mode: EditorMode;
  taterMode: boolean;
  readOnly?: boolean;
  answerOnly?: boolean;
  allowImages?: boolean;
  textComments?: boolean;
  disableCodePathValidation?: boolean;
  stickyActions?: boolean;
  showDemoBadge?: boolean;
  maxWidth?: number | null;
  onHostDraft?: ((draft: HostDraft | null) => void) | undefined;
}
/** What a host can ask of a mounted viewer. */
export interface ViewerHandle {
  clearAllHighlights(): void;
  applySharedAnnotations(annotations: Annotation[]): void;
}
export declare const Viewer: ForwardRefExoticComponent<ViewerProps & RefAttributes<ViewerHandle>>;
