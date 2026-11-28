import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as M from "@talkto/api/models";
import type * as RV from "@talkto/api/reviews";
import { Viewer, type ViewerHandle } from "@plannotator/ui/components/Viewer";
import { ThemeProvider } from "@plannotator/ui/components/ThemeProvider";
import { parseMarkdownToBlocks } from "@plannotator/ui/utils/parser";
import { AnnotationType, type Annotation } from "@plannotator/ui/types";
import { ApiError } from "../api.js";
import { reviewApi, type Detail } from "./api.js";
import { rendered, sameQuote, selectionIn, type Selected } from "./quote.js";

const MarkdownDiff = lazy(() =>
  import("@plannotator/ui/components/MarkdownDiff").then((module) => ({
    default: module.MarkdownDiff,
  })),
);

/** How often an open review checks for new comments, versions and decisions. */
const pollMs = 5000;
/** A review status as people read it. */
const label = (status: string) =>
  status === "in_review"
    ? "In review"
    : status === "changes_requested"
      ? "Changes requested"
      : status === "approved"
        ? "Approved"
        : status === "withdrawn"
          ? "Withdrawn"
          : status;
const tabs = [
  ["open", "Open"],
  ["resolved", "Resolved"],
  ["outdated", "Outdated"],
] as const;
/** A failed read or write as the page shows it. */
const problem = (cause: unknown) =>
  cause instanceof ApiError ? cause.message : "TalkTo did not answer. Try again in a moment.";
const final = (status: string) => status === "approved" || status === "withdrawn";
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

type Filter = "open" | "resolved" | "outdated";

/**
 * Whether a thread belongs on version `n`: every version it was carried through and, once
 * outdated, every later one too, so a reader of a newer version sees what no longer applies.
 */
const onVersion = (thread: RV.Annotation, n: number) =>
  thread.state === "outdated"
    ? thread.createdVersion <= n
    : thread.createdVersion <= n && n <= thread.version;

export function ReviewFrame({
  serverId,
  reviewId,
}: {
  readonly serverId: M.ServerId;
  readonly reviewId: RV.ReviewId;
}) {
  const api = useMemo(() => reviewApi(serverId, reviewId), [serverId, reviewId]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("open");
  const [changes, setChanges] = useState(false);
  const pending = useRef<Annotation[]>([]);
  const [, redraw] = useState(0);

  const load = useCallback(
    async (n: number | null) => {
      try {
        const next = await api.read(n);
        setDetail(next);
        setError(null);
        return next;
      } catch (cause) {
        setError(problem(cause));
        return null;
      }
    },
    [api],
  );
  useEffect(() => {
    void load(version);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !busy) void load(version);
    }, pollMs);
    return () => clearInterval(timer);
  }, [load, version, busy]);

  /** Run a write, then reload; a refusal shows its message. */
  const act = async <A,>(work: () => Promise<A>) => {
    setBusy(true);
    try {
      await work();
      setError(null);
    } catch (cause) {
      setError(problem(cause));
    } finally {
      await load(version);
      setBusy(false);
    }
  };

  if (detail === null)
    return (
      <main className="rf-shell">
        <p className="rf-status" role="status">
          {error ?? "Loading review…"}
        </p>
      </main>
    );
  const data = detail.data;
  const review = data.review;
  const names = new Map<string, string>(
    detail.included.participants.map((item) => [item.id, item.name]),
  );
  const name = (id: string | undefined) => (id === undefined ? "Someone" : (names.get(id) ?? id));
  const shown = data.version.number;
  const current = shown === review.currentVersion;
  const writable = current && !final(review.status);
  const here = data.annotations.filter((thread) => onVersion(thread, shown));
  const counts = {
    open: here.filter((t) => t.state === "open").length,
    resolved: here.filter((t) => t.state === "resolved").length,
    outdated: here.filter((t) => t.state === "outdated").length,
  };
  const listed = here
    .filter((thread) => thread.state === filter)
    // A copy, sorted: Array.prototype.toSorted is newer than the browsers TalkTo supports.
    .slice()
    .sort((a, b) => a.anchor.start - b.anchor.start);

  return (
    <ThemeProvider defaultTheme="system" storageKey="talkto-theme">
      <main className="rf-shell">
        <header className="rf-header">
          <div className="rf-title">
            <h1>{review.title}</h1>
            <p>
              <span className={`rf-chip rf-${review.status}`}>{label(review.status)}</span>
              <span>by {name(review.authorId)}</span>
              <span>updated {when(review.updatedAt)}</span>
            </p>
          </div>
          <div className="rf-versions" role="group" aria-label="Versions">
            <label>
              Version{" "}
              <select
                value={shown}
                onChange={(event) => {
                  const n = Number(event.target.value);
                  setVersion(n === review.currentVersion ? null : n);
                  setChanges(false);
                  void load(n === review.currentVersion ? null : n);
                }}
              >
                {data.versions.map((item) => (
                  <option key={item.number} value={item.number}>
                    {item.number}
                    {item.number === review.currentVersion ? " (current)" : ""}
                    {item.note === undefined ? "" : ` · ${item.note}`}
                  </option>
                ))}
              </select>
            </label>
            {data.previous !== undefined && (
              <button
                type="button"
                className={changes ? "rf-toggle rf-on" : "rf-toggle"}
                aria-pressed={changes}
                onClick={() => setChanges((value) => !value)}
              >
                Changes from version {data.previous.number}
              </button>
            )}
          </div>
        </header>
        {!current && (
          <p className="rf-note">
            You are reading version {shown}. Comments and decisions apply to version{" "}
            {review.currentVersion}.{" "}
            <button
              type="button"
              className="rf-link"
              onClick={() => {
                setVersion(null);
                void load(null);
              }}
            >
              Open the current version
            </button>
          </p>
        )}
        {error !== null && (
          <p className="rf-error" role="alert">
            {error}
          </p>
        )}
        <div className="rf-body">
          <section className="rf-document" aria-label="Document">
            {changes && data.previous !== undefined ? (
              <Suspense fallback={<p className="rf-status">Loading changes…</p>}>
                <MarkdownDiff
                  originalMarkdown={data.previous.markdown}
                  modifiedMarkdown={data.version.markdown}
                  documentId={`${review.id}:${data.previous.number}:${shown}`}
                />
              </Suspense>
            ) : (
              <Document
                key={`${review.id}:${shown}`}
                markdown={data.version.markdown}
                // Open threads, resolved ones while that tab is open, and outdated ones only on
                // the version that still has their words.
                threads={here.filter((t) =>
                  t.state === "open"
                    ? true
                    : t.state === "resolved"
                      ? filter === "resolved"
                      : t.version === shown,
                )}
                pending={pending.current}
                name={name}
                writable={writable}
                selected={selected}
                onSelect={setSelected}
                onComment={(annotation, context) => {
                  pending.current = [...pending.current, annotation];
                  redraw((n) => n + 1);
                  void act(async () => {
                    try {
                      await api.annotate({
                        version: shown,
                        quote: context?.quote ?? annotation.originalText,
                        prefix: context?.prefix,
                        suffix: context?.suffix,
                        body: annotation.text ?? "",
                      });
                    } finally {
                      pending.current = pending.current.filter((item) => item.id !== annotation.id);
                    }
                  });
                }}
              />
            )}
          </section>
          <aside className="rf-threads" aria-label="Comments">
            <div className="rf-tabs" role="tablist">
              {tabs.map(([tab, title]) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab}
                  className={filter === tab ? "rf-tab rf-on" : "rf-tab"}
                  onClick={() => setFilter(tab)}
                >
                  {title} <span>{counts[tab]}</span>
                </button>
              ))}
            </div>
            {listed.length === 0 ? (
              <p className="rf-empty">
                {filter === "open"
                  ? writable
                    ? "No open comments. Select text in the document to comment."
                    : "No open comments."
                  : filter === "resolved"
                    ? "No resolved comments."
                    : "No outdated comments. A comment becomes outdated when a new version no longer has its text."}
              </p>
            ) : (
              <ol className="rf-list">
                {listed.map((thread) => (
                  <Thread
                    key={thread.id}
                    thread={thread}
                    name={name}
                    selected={selected === thread.id}
                    writable={writable}
                    busy={busy}
                    onSelect={() => setSelected(thread.id)}
                    onReply={(body) => act(() => api.reply(thread.id, body))}
                    onState={(state) => act(() => api.setState(thread.id, state))}
                  />
                ))}
              </ol>
            )}
          </aside>
        </div>
        <Decisions
          detail={data}
          name={name}
          busy={busy}
          onDecide={(kind, summary) => act(() => api.decide(review.currentVersion, kind, summary))}
          onWithdraw={(note) => act(() => api.withdraw(note))}
        />
      </main>
    </ThemeProvider>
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

/** The rendered document with its comments highlighted; a selection opens the comment box. */
function Document({
  markdown,
  threads,
  pending,
  name,
  writable,
  selected,
  onSelect,
  onComment,
}: {
  readonly markdown: string;
  readonly threads: ReadonlyArray<RV.Annotation>;
  readonly pending: ReadonlyArray<Annotation>;
  readonly name: (id: string | undefined) => string;
  readonly writable: boolean;
  readonly selected: string | null;
  readonly onSelect: (id: string | null) => void;
  readonly onComment: (annotation: Annotation, context: Selected | null) => void;
}) {
  const blocks = useMemo(() => parseMarkdownToBlocks(markdown), [markdown]);
  const container = useRef<HTMLDivElement>(null);
  const viewer = useRef<ViewerHandle>(null);
  const lastSelection = useRef<Selected | null>(null);
  // The viewer reports a new comment after its box closes, when the selection may be gone; keep
  // the latest selection with the text around it so repeated words anchor where they were chosen.
  useEffect(() => {
    const remember = () => {
      const root = container.current;
      if (root === null) return;
      const found = selectionIn(root, document.getSelection());
      if (found !== null) lastSelection.current = found;
    };
    document.addEventListener("selectionchange", remember);
    return () => document.removeEventListener("selectionchange", remember);
  }, []);
  const saved = threads.map((thread) => ({
    id: thread.id,
    // The block the quote starts in, so a quote that appears in several blocks is drawn where
    // it was made; the viewer finds the words inside that block.
    blockId: blockAt(blocks, markdown, thread.anchor.start),
    startOffset: 0,
    endOffset: 0,
    type: AnnotationType.COMMENT,
    text: thread.body,
    originalText: rendered(thread.anchor.exact),
    createdA: Date.parse(thread.createdAt),
    author: name(thread.authorId),
  }));
  const annotations = [...saved, ...pending];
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
  return (
    <div ref={container} className="rf-viewer">
      <Viewer
        ref={viewer}
        blocks={blocks}
        markdown={markdown}
        annotations={annotations}
        onAddAnnotation={(annotation) => {
          if (annotation.type !== AnnotationType.COMMENT || !annotation.text) return;
          const context = lastSelection.current;
          onComment(
            annotation,
            context !== null && sameQuote(context.quote, annotation.originalText) ? context : null,
          );
        }}
        onSelectAnnotation={onSelect}
        selectedAnnotationId={selected}
        mode="comment"
        taterMode={false}
        // Comments on the text only: no global comment, copy, labels or deletions. Read-only
        // once the version is past or the review is final.
        answerOnly
        textComments={writable}
        // Comments are words only: TalkTo stores no pictures with them.
        allowImages={false}
        readOnly={!writable}
        // Code paths in the text are not checked against a file server; TalkTo has none.
        disableCodePathValidation
        stickyActions={false}
        showDemoBadge={false}
        maxWidth={null}
      />
    </div>
  );
}

function Thread({
  thread,
  name,
  selected,
  writable,
  busy,
  onSelect,
  onReply,
  onState,
}: {
  readonly thread: RV.Annotation;
  readonly name: (id: string | undefined) => string;
  readonly selected: boolean;
  readonly writable: boolean;
  readonly busy: boolean;
  readonly onSelect: () => void;
  readonly onReply: (body: string) => Promise<void>;
  readonly onState: (state: "resolved" | "open") => Promise<void>;
}) {
  const [reply, setReply] = useState("");
  const item = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected) item.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected]);
  return (
    <li
      ref={item}
      className={`rf-thread rf-thread-${thread.state}${selected ? " rf-selected" : ""}`}
      onClick={onSelect}
    >
      <blockquote className="rf-quote">{rendered(thread.anchor.exact)}</blockquote>
      {thread.state === "outdated" && (
        <p className="rf-badge">Outdated: version {thread.version + 1} no longer has this text.</p>
      )}
      {thread.createdVersion < thread.version && thread.state !== "outdated" && (
        <p className="rf-badge rf-carried">
          From version {thread.createdVersion}, carried to version {thread.version}.
        </p>
      )}
      <Comment author={name(thread.authorId)} at={thread.createdAt} body={thread.body} />
      {thread.suggestion !== undefined && (
        <div className="rf-suggestion">
          <span>Suggested text</span>
          <pre>{thread.suggestion}</pre>
        </div>
      )}
      {thread.replies.map((item) => (
        <Comment
          key={item.id}
          author={name(item.authorId)}
          at={item.createdAt}
          body={item.body}
          reply
        />
      ))}
      {thread.state === "resolved" && thread.resolvedById !== undefined && (
        <p className="rf-meta">Resolved by {name(thread.resolvedById)}</p>
      )}
      {writable && thread.state !== "outdated" && (
        <form
          className="rf-reply"
          onSubmit={(event) => {
            event.preventDefault();
            const body = reply.trim();
            if (body === "") return;
            void onReply(body).then(() => setReply(""));
          }}
        >
          {thread.state === "open" && (
            <textarea
              aria-label="Reply"
              placeholder="Reply"
              rows={2}
              value={reply}
              onChange={(event) => setReply(event.target.value)}
            />
          )}
          <div className="rf-actions">
            {thread.state === "open" && (
              <button type="submit" disabled={busy || reply.trim() === ""}>
                Reply
              </button>
            )}
            <button
              type="button"
              className="rf-quiet"
              disabled={busy}
              onClick={() => void onState(thread.state === "resolved" ? "open" : "resolved")}
            >
              {thread.state === "resolved" ? "Reopen" : "Resolve"}
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

function Comment({
  author,
  at,
  body,
  reply = false,
}: {
  readonly author: string;
  readonly at: string;
  readonly body: string;
  readonly reply?: boolean;
}) {
  return (
    <div className={reply ? "rf-comment rf-reply-comment" : "rf-comment"}>
      <p className="rf-meta">
        <strong>{author}</strong> <time dateTime={at}>{when(at)}</time>
      </p>
      <p className="rf-text">{body}</p>
    </div>
  );
}

/** Approve, request changes or withdraw, with every earlier decision below. */
function Decisions({
  detail,
  name,
  busy,
  onDecide,
  onWithdraw,
}: {
  readonly detail: RV.ReviewDetail;
  readonly name: (id: string | undefined) => string;
  readonly busy: boolean;
  readonly onDecide: (kind: RV.DecisionKind, summary: string) => Promise<void>;
  readonly onWithdraw: (note: string | undefined) => Promise<void>;
}) {
  const [summary, setSummary] = useState("");
  const review = detail.review;
  const open = !final(review.status);
  const decide = (kind: RV.DecisionKind) => {
    const text = summary.trim();
    if (text === "") return;
    void onDecide(kind, text).then(() => setSummary(""));
  };
  return (
    <footer className="rf-decisions" aria-label="Decision">
      {open ? (
        <div className="rf-decide">
          <textarea
            aria-label="Decision summary"
            placeholder={`Your decision on version ${review.currentVersion}: what is good, what must change`}
            rows={2}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
          />
          <div className="rf-actions">
            <button
              type="button"
              className="rf-request"
              disabled={busy || summary.trim() === ""}
              onClick={() => decide("request_changes")}
            >
              Request changes
            </button>
            <button
              type="button"
              className="rf-approve"
              disabled={busy || summary.trim() === ""}
              onClick={() => decide("approve")}
            >
              Approve
            </button>
            {detail.viewer?.canWithdraw === true && (
              <button
                type="button"
                className="rf-quiet"
                disabled={busy}
                onClick={() => {
                  if (
                    confirm("Withdraw this review? It becomes final: no new versions or comments.")
                  )
                    void onWithdraw(summary.trim() === "" ? undefined : summary.trim());
                }}
              >
                Withdraw
              </button>
            )}
          </div>
        </div>
      ) : (
        <p className="rf-final">
          This review is {label(review.status).toLowerCase()}. It is final.
        </p>
      )}
      {detail.decisions.length > 0 && (
        <ol className="rf-history">
          {detail.decisions
            .slice()
            .reverse()
            .map((item) => (
              <li key={`${item.createdAt}:${item.reviewerId}`}>
                <span
                  className={`rf-chip rf-${item.kind === "approve" ? "approved" : "changes_requested"}`}
                >
                  {item.kind === "approve" ? "Approved" : "Requested changes"}
                </span>{" "}
                <strong>{name(item.reviewerId)}</strong> on version {item.version},{" "}
                <time dateTime={item.createdAt}>{when(item.createdAt)}</time>: {item.summary}
              </li>
            ))}
        </ol>
      )}
    </footer>
  );
}
