import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Schema } from "effect";
import * as RV from "@talkto/api/reviews";
import {
  HtmlViewer,
  projectHostThreads,
  type HtmlViewerFrame,
} from "@plannotator/ui/components/html-viewer";
import type { HostDraft } from "@plannotator/ui/types";
// The annotation bridge, served from TalkTo's own origin: the page frame loads it by address.
import bridgeScriptUrl from "@plannotator/ui/components/html-viewer/bridge-script.asset.js?url";
import { keepFrame, pageHtml } from "./api.js";
import { linkTarget } from "./links.js";
import { pendingOf, type Pending } from "./targets.js";
import type { Spot } from "./surface.js";
import type { Mode, Preset } from "./bar.js";

/*
  One page of an HTML version in the document viewer. The page's HTML comes from the version's
  signed files address; the viewer builds the framed document (the page, its annotation bridge
  and link guard), and TalkTo keeps it and serves it below the page (`frameUrl`), under the files
  route's policy (reviews/files.ts): nothing loaded from other hosts and no fetch or sockets. The
  frame is sandboxed with scripts and dialogs only (the viewer's default), so the page runs as an
  opaque origin. The page's scripts still run, and the policy does not cover WebRTC or DNS
  prefetch, so a hostile page can still send data to another host from the reader's browser.

  Annotate mode pins what is clicked: any element, a picture, a node of an inline SVG diagram
  (pinpoint: an outline and a label on hover). Interact mode leaves the page alone: links, tabs and
  forms work. Selecting words works in both. The viewer hands every pin and selection to the
  review (`onHostDraft`), which opens its own composer beside it.

  The page lays out at the width of the chosen preset (Fit: the space there is) and is scaled down
  to fit when that is wider than the space, so a 1280-pixel layout is seen whole.
*/

/** What the reader picked on the page: a selection or a pin, to compose on. */
export interface Picked {
  readonly pending: Pending;
  readonly intent: "selection" | "compose";
  readonly at: Spot;
  /** Drop the viewer's pending highlight or pin. */
  readonly cancel: () => void;
}

const BridgeRect = Schema.Struct({
  type: Schema.Literal("plannotator-bridge-selection"),
  rect: Schema.Struct({
    top: Schema.Number,
    left: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
  }),
});
const isBridgeRect = Schema.is(BridgeRect);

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
  mode,
  preset,
  onSelect,
  onOpenPage,
  onNote,
  onMode,
  onStep,
  onPicked,
  guarded,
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
  readonly mode: Mode;
  readonly preset: Preset;
  readonly onSelect: (id: string | null) => void;
  readonly onOpenPage: (path: string, hash?: string) => void;
  readonly onNote: (note: string | null) => void;
  readonly onMode: (mode: Mode | "toggle") => void;
  readonly onStep: (direction: 1 | -1) => void;
  readonly onPicked: (picked: Picked | null) => void;
  /** Whether a click-away just closed or nudged a surface: a pin or link it made is dropped. */
  readonly guarded: () => boolean;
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

  // The layout width and the scale that fits it in the space there is.
  const host = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = host.current;
    if (el === null) return;
    const measure = () => setSpace({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const layoutWidth = preset === "fit" ? space.width : Number(preset);
  const scale = preset === "fit" || space.width === 0 ? 1 : Math.min(1, space.width / layoutWidth);

  // Where the bridge last reported a selection or pin, in this window's pixels: the viewer's
  // report to the review carries no position, and the composer opens beside it.
  const lastRect = useRef<Spot | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  useEffect(() => {
    const listen = (event: MessageEvent<unknown>) => {
      const frame = host.current?.querySelector("iframe");
      if (frame === null || frame === undefined || event.source !== frame.contentWindow) return;
      if (!isBridgeRect(event.data)) return;
      const box = frame.getBoundingClientRect();
      const s = scaleRef.current;
      const r = event.data.rect;
      lastRect.current = {
        left: box.left + r.left * s,
        top: box.top + r.top * s,
        right: box.left + (r.left + r.width) * s,
        bottom: box.top + (r.top + r.height) * s,
      };
    };
    // Capture: ahead of the viewer's own listener, which reports the draft at once.
    window.addEventListener("message", listen, true);
    return () => window.removeEventListener("message", listen, true);
  }, []);
  const hostDraft = (draft: HostDraft | null) => {
    if (draft === null) {
      onPicked(null);
      return;
    }
    const pending = pendingOf(draft.annotation, draft.label, page, files);
    if (pending === null || guarded()) {
      draft.cancel();
      return;
    }
    const frame = host.current?.getBoundingClientRect();
    const corner = { left: (frame?.left ?? 0) + 24, top: (frame?.top ?? 0) + 24 };
    onPicked({
      pending,
      intent: draft.intent,
      at: lastRect.current ?? { ...corner, right: corner.left, bottom: corner.top },
      cancel: draft.cancel,
    });
  };

  const openLink = (href: string, frame?: HtmlViewerFrame) => {
    if (guarded()) return;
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
  return (
    <div ref={host} className="rv-site" data-preset={preset}>
      {failed !== null ? (
        <p className="rf-error" role="alert">
          {failed}
        </p>
      ) : html === null ? (
        <p className="rf-status">Loading the page…</p>
      ) : (
        <div
          className="rv-site-layout"
          style={
            preset === "fit"
              ? undefined
              : {
                  width: layoutWidth,
                  height: space.height / scale,
                  transform: `scale(${scale})`,
                  left: Math.max(0, (space.width - layoutWidth * scale) / 2),
                }
          }
        >
          <HtmlViewer
            rawHtml={html}
            title={`Page ${page}`}
            frameUrl={frameUrl}
            bridgeScriptUrl={bridgeScriptUrl}
            onOpenLink={openLink}
            {...(fragment === undefined ? {} : { initialFragment: fragment })}
            annotations={annotations}
            // The review saves every comment itself (`onHostDraft`); the viewer only reports.
            onAddAnnotation={() => undefined}
            onHostDraft={hostDraft}
            onSelectAnnotation={onSelect}
            selectedAnnotationId={selected}
            mode="comment"
            inputMethod="pinpoint"
            annotateModeActive={mode === "annotate"}
            onAnnotateModeExit={() => onMode("interact")}
            onAnnotateModeToggle={() => onMode("toggle")}
            onStep={onStep}
            stepInInteract
            pageNavigation
            readOnly={!writable}
            allowCommentImages={false}
            maxAdditionalTargets={0}
            frameScale={scale}
            fullViewport
            hideControls
            maxWidth={null}
          />
        </div>
      )}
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
