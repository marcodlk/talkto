import { useEffect, useMemo, useRef, type MouseEvent, type ReactNode } from "react";
import type * as RV from "@talkto/api/reviews";
import { Viewer, type ViewerHandle } from "@plannotator/ui/components/Viewer";
import { parseMarkdownToBlocks } from "@plannotator/ui/utils/parser";
import { AnnotationType, type HostDraft } from "@plannotator/ui/types";
import { markdownLink } from "./links.js";
import { rendered, sameQuote, selectionIn, startOf, type Selected } from "./quote.js";
import type { Picked } from "./site.js";
import { spotOf, type Spot } from "./surface.js";

/*
  A Markdown version, rendered, with its comments highlighted. Selecting words reports them to the
  review (`onHostDraft`), which opens its composer beside the selection; the viewer draws no
  composer of its own. Its links open nothing (`GuardLinks`): the review says where they lead.
*/

/**
 * Holds every click on a link inside it but a fragment, middle clicks included, and reports where
 * it led: the viewer renders a document's links as ordinary new-tab links.
 */
export function GuardLinks({
  onNote,
  className,
  children,
}: {
  readonly onNote: (note: string) => void;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const hold = (event: MouseEvent<HTMLDivElement>) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (link === null || !event.currentTarget.contains(link)) return;
    const target = markdownLink(link.getAttribute("href") ?? "");
    if (target.kind === "fragment") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "click") onNote(target.note);
  };
  return (
    <div className={className} onClickCapture={hold} onAuxClickCapture={hold}>
      {children}
    </div>
  );
}

/** The viewer's block holding the Markdown at `offset`: the last block starting on or before its line. */
const blockAt = (
  blocks: ReadonlyArray<{ readonly id: string; readonly startLine: number }>,
  markdown: string,
  offset: number,
) => {
  const line = markdown.slice(0, offset).split("\n").length;
  let found = "";
  for (const block of blocks) if (block.startLine <= line) found = block.id;
  return found;
};

export function MarkdownDocument({
  markdown,
  threads,
  drafts,
  name,
  writable,
  selected,
  onSelect,
  onPicked,
  onNote,
  guarded,
}: {
  readonly markdown: string;
  readonly threads: ReadonlyArray<RV.Annotation>;
  readonly drafts: ReadonlyArray<RV.Draft>;
  readonly name: (id: string | undefined) => string;
  readonly writable: boolean;
  readonly selected: string | null;
  readonly onSelect: (id: string | null) => void;
  readonly onPicked: (picked: Picked | null) => void;
  readonly onNote: (note: string) => void;
  readonly guarded: () => boolean;
}) {
  const blocks = useMemo(() => parseMarkdownToBlocks(markdown), [markdown]);
  const container = useRef<HTMLDivElement>(null);
  const viewer = useRef<ViewerHandle>(null);
  const lastSelection = useRef<Selected | null>(null);
  // Where the latest selection was drawn: the viewer may have turned it into its pending highlight
  // (and cleared the page's selection) by the time it reports it.
  const lastRect = useRef<Spot | null>(null);
  // The viewer reports a selection once it settles; keep the latest one with the text around it
  // so repeated words anchor where they were chosen.
  useEffect(() => {
    const remember = () => {
      const root = container.current;
      if (root === null) return;
      const selection = document.getSelection();
      const found = selectionIn(root, selection);
      if (found === null || selection === null || selection.rangeCount === 0) return;
      lastSelection.current = found;
      lastRect.current = spotOf(selection.getRangeAt(0).getBoundingClientRect());
    };
    document.addEventListener("selectionchange", remember);
    return () => document.removeEventListener("selectionchange", remember);
  }, []);
  const place = (id: string, anchor: RV.Anchor, body: string, author: string, at: string) => ({
    id,
    // The block the quote starts in, so a quote that appears in several blocks is drawn where
    // it was made; the viewer finds the words inside that block.
    blockId: blockAt(blocks, markdown, startOf(anchor)),
    startOffset: 0,
    endOffset: 0,
    type: AnnotationType.COMMENT,
    text: body,
    originalText: rendered(anchor.exact),
    createdA: Date.parse(at),
    author,
  });
  const saved = [
    ...threads.map((thread) =>
      place(thread.id, thread.anchor, thread.body, name(thread.authorId), thread.createdAt),
    ),
    ...drafts.flatMap((item) =>
      item.anchor === undefined
        ? []
        : [place(item.id, item.anchor, item.body, "You (draft)", item.createdAt)],
    ),
  ];
  // The viewer draws given comments only when asked: repaint whenever the threads change.
  const drawn = saved.map((item) => `${item.id}:${item.blockId}:${item.originalText}`).join("\n");
  const latest = useRef(saved);
  latest.current = saved;
  useEffect(() => {
    const handle = viewer.current;
    if (handle === null) return;
    handle.clearAllHighlights();
    handle.applySharedAnnotations(latest.current);
  }, [drawn]);
  const hostDraft = (draft: HostDraft | null) => {
    if (draft === null) {
      onPicked(null);
      return;
    }
    const quote = draft.annotation.originalText;
    const at = lastRect.current;
    if (quote.trim() === "" || guarded() || at === null) {
      draft.cancel();
      return;
    }
    const context = lastSelection.current;
    const around = context !== null && sameQuote(context.quote, quote) ? context : null;
    onPicked({
      pending: { kind: "text", quote, prefix: around?.prefix, suffix: around?.suffix },
      intent: draft.intent,
      at,
      cancel: draft.cancel,
    });
  };
  return (
    <div ref={container} className="rf-viewer">
      <GuardLinks onNote={onNote}>
        <Viewer
          ref={viewer}
          blocks={blocks}
          markdown={markdown}
          annotations={saved}
          // The review saves every comment itself (`onHostDraft`); the viewer only reports.
          onAddAnnotation={() => undefined}
          onHostDraft={writable ? hostDraft : undefined}
          onSelectAnnotation={onSelect}
          selectedAnnotationId={selected}
          mode="selection"
          taterMode={false}
          // The review composes (`onHostDraft` turns the viewer's own toolbar and composer off; it
          // needs authoring on, so no `answerOnly`). Read-only once the version is past or the
          // review is final.
          // Comments are words only: TalkTo stores no pictures with them.
          allowImages={false}
          readOnly={!writable}
          // Code paths in the text are not checked against a file server; TalkTo has none.
          disableCodePathValidation
          stickyActions={false}
          showDemoBadge={false}
          maxWidth={null}
        />
      </GuardLinks>
    </div>
  );
}
