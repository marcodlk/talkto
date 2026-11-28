import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Schema } from "effect";
import * as RV from "@talkto/api/reviews";
import {
  HtmlViewer,
  buildPersistedHtmlAnchor,
  projectHostThreads,
  type HtmlViewerFrame,
} from "@plannotator/ui/components/html-viewer";
import { AnnotationType, type Annotation } from "@plannotator/ui/types";
// The annotation bridge, served from TalkTo's own origin: the page frame loads it by address.
import bridgeScriptUrl from "@plannotator/ui/components/html-viewer/bridge-script.asset.js?url";
import { keepFrame, pageHtml, type NewComment } from "./api.js";
import { linkTarget } from "./links.js";

/*
  One page of an HTML version in the document viewer. The page's HTML comes from the version's
  signed files address; the viewer builds the framed document (the page, its annotation bridge
  and link guard), and TalkTo keeps it and serves it below the page (`frameUrl`), under the files
  route's policy: nothing from other hosts, no connections. The frame is sandboxed with scripts
  and dialogs only (the viewer's default), so the page runs as an opaque origin.

  Comments are text selections ("drag"): each keeps its page, its quote, and the viewer's anchor
  (`buildPersistedHtmlAnchor`), which the viewer uses to draw it again (`projectHostThreads`).
  A link to another page of the version opens it here; a link elsewhere is not followed.
*/

const maxAnchorBytes = 16_384;

export function SiteDocument({
  filesUrl,
  files,
  page,
  fragment,
  threads,
  drafts,
  name,
  writable,
  selected,
  onSelect,
  onOpenPage,
  onNote,
  onComment,
}: {
  readonly filesUrl: string;
  readonly files: ReadonlyArray<string>;
  readonly page: string;
  readonly fragment: string | undefined;
  readonly threads: ReadonlyArray<RV.Annotation>;
  readonly drafts: ReadonlyArray<RV.Draft>;
  readonly name: (id: string | undefined) => string;
  readonly writable: boolean;
  readonly selected: string | null;
  readonly onSelect: (id: string | null) => void;
  readonly onOpenPage: (path: string, hash?: string) => void;
  readonly onNote: (note: string | null) => void;
  readonly onComment: (comment: Omit<NewComment, "version">) => void;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // The address changes as it is renewed; the page in the frame keeps loading from the latest.
  const address = useRef(filesUrl);
  address.current = filesUrl;
  useEffect(() => {
    let live = true;
    setHtml(null);
    pageHtml(address.current, page).then(
      (text) => {
        if (live) setHtml(text);
      },
      (cause: unknown) => {
        if (live) setFailed(cause instanceof Error ? cause.message : "The page did not load.");
      },
    );
    return () => {
      live = false;
    };
  }, [page]);
  const frameUrl = useCallback(
    (document: string) => keepFrame(address.current, page, document),
    [page],
  );
  const annotations = useMemo(
    () =>
      projectHostThreads([
        ...threads.map((thread) => ({
          ...stored(thread.htmlAnchor, thread.anchor.exact),
          id: thread.id,
          state: thread.state === "resolved" ? "resolved" : "open",
          text: thread.body,
          author: name(thread.authorId),
          createdA: Date.parse(thread.createdAt),
        })),
        ...drafts.map((draft) => ({
          ...stored(draft.htmlAnchor, draft.anchor?.exact ?? ""),
          id: draft.id,
          text: draft.body,
          author: "You (draft)",
          createdA: Date.parse(draft.createdAt),
        })),
      ]),
    [threads, drafts, name],
  );
  const openLink = (href: string, frame?: HtmlViewerFrame) => {
    const target = linkTarget(href, page, files);
    if (target.kind === "page") onOpenPage(target.path, target.hash);
    else if (target.kind === "same") frame?.reload(target.search, target.hash);
    else
      onNote(
        target.kind === "elsewhere"
          ? `Links to other sites do not open in a review: ${href}`
          : target.kind === "file"
            ? `That link opens ${target.path}, a file of this version rather than a page.`
            : `This version has no page ${target.path}.`,
      );
  };
  if (failed !== null)
    return (
      <p className="rf-error" role="alert">
        {failed}
      </p>
    );
  if (html === null) return <p className="rf-status">Loading the page…</p>;
  return (
    <div className="rf-site">
      <HtmlViewer
        rawHtml={html}
        title={`Page ${page}`}
        frameUrl={frameUrl}
        bridgeScriptUrl={bridgeScriptUrl}
        onOpenLink={openLink}
        {...(fragment === undefined ? {} : { initialFragment: fragment })}
        annotations={annotations}
        onAddAnnotation={(annotation: Annotation) => {
          if (annotation.type !== AnnotationType.COMMENT || !annotation.text) return;
          const quote = annotation.originalText.trim();
          if (quote === "") return;
          const { anchor } = buildPersistedHtmlAnchor(annotation, {
            maxBytes: maxAnchorBytes,
            maxTargets: 0,
          });
          onComment({
            quote,
            prefix: undefined,
            suffix: undefined,
            page,
            htmlAnchor: JSON.stringify(anchor),
            body: annotation.text,
          });
        }}
        onSelectAnnotation={onSelect}
        selectedAnnotationId={selected}
        mode="comment"
        // Comments on selected text only: TalkTo keeps a quote with every comment.
        inputMethod="drag"
        readOnly={!writable}
        allowCommentImages={false}
        maxAdditionalTargets={0}
        maxWidth={null}
      />
    </div>
  );
}

/** A stored anchor as the viewer reads it, or the quote alone when there is none. */
const isAnchor = Schema.is(RV.ViewerAnchor);
const stored = (json: string | undefined, quote: string): RV.ViewerAnchor => {
  if (json !== undefined)
    try {
      // The viewer's whole anchor is kept: the guard checks it without stripping its other keys.
      const value: unknown = JSON.parse(json);
      if (isAnchor(value)) return value;
    } catch {
      // A malformed anchor draws by its quote.
    }
  return { originalText: quote };
};
