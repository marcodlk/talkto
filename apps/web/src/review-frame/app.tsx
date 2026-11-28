import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as M from "@talkto/api/models";
import type * as RV from "@talkto/api/reviews";
import { Viewer, type ViewerHandle } from "@plannotator/ui/components/Viewer";
import { ThemeProvider } from "@plannotator/ui/components/ThemeProvider";
import { parseMarkdownToBlocks } from "@plannotator/ui/utils/parser";
import { AnnotationType, type Annotation } from "@plannotator/ui/types";
import { ApiError } from "../api.js";
import { reviewApi, type Detail, type NewComment } from "./api.js";
import { TaskLine } from "./task-line.js";
import { rendered, sameQuote, selectionIn, startOf, type Selected } from "./quote.js";
import { Divider, usePaneWidth } from "./pane.js";
import { isPage } from "./links.js";

const MarkdownDiff = lazy(() =>
  import("@plannotator/ui/components/MarkdownDiff").then((module) => ({
    default: module.MarkdownDiff,
  })),
);
// The HTML viewer and its bridge load only for an HTML review.
const SiteDocument = lazy(() =>
  import("./site.js").then((module) => ({ default: module.SiteDocument })),
);

/** How often an open review checks for new comments, versions and submissions. */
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
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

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
  readonly reviewId: M.ReviewId;
}) {
  const api = useMemo(() => reviewApi(serverId, reviewId), [serverId, reviewId]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("open");
  const [changes, setChanges] = useState(false);
  // An HTML version: the page shown, the fragment to scroll to, and whether the comments list
  // shows this page's or every page's.
  const [page, setPage] = useState<string | null>(null);
  const [fragment, setFragment] = useState<string | undefined>(undefined);
  const [everyPage, setEveryPage] = useState(false);
  const pane = usePaneWidth();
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
  const me = data.viewer?.participantId;
  const name = (id: string | undefined) =>
    id === undefined ? "Someone" : id === me ? "You" : (names.get(id) ?? id);
  const shown = data.version.number;
  const current = shown === review.currentVersion;
  const writable = current && !final(review.status);
  const site = data.version.site;
  const pages = site === undefined ? [] : site.files.filter((file) => isPage(file.path));
  const shownPage =
    site === undefined
      ? null
      : page !== null && pages.some((file) => file.path === page)
        ? page
        : site.entry;
  const here = data.annotations.filter((thread) => onVersion(thread, shown));
  // A page's threads; a thread without a page belongs to a Markdown version.
  const onPage = (item: { readonly page?: string }) =>
    shownPage === null || everyPage || item.page === shownPage;
  const counts = {
    open: here.filter((t) => t.state === "open" && onPage(t)).length,
    resolved: here.filter((t) => t.state === "resolved" && onPage(t)).length,
    outdated: here.filter((t) => t.state === "outdated" && onPage(t)).length,
  };
  const listed = here
    .filter((thread) => thread.state === filter && onPage(thread))
    // A copy, sorted: Array.prototype.toSorted is newer than the browsers TalkTo supports.
    .slice()
    .sort((a, b) => (a.page ?? "").localeCompare(b.page ?? "") || startOf(a.anchor) - startOf(b.anchor));
  const drafts = data.drafts;
  const commentDrafts = drafts.filter((item) => item.kind === "comment");
  const listedDrafts = commentDrafts.filter(onPage);
  // Drafts drawn on the document: those written on the version shown.
  const drawnDrafts = commentDrafts.filter(
    (item) => item.version === shown && (shownPage === null || item.page === shownPage),
  );
  // The threads drawn on the document: open ones, resolved ones while that tab is open, and
  // outdated ones only on the version that still has their words.
  const drawn = here.filter(
    (t) =>
      (shownPage === null || t.page === shownPage) &&
      (t.state === "open"
        ? true
        : t.state === "resolved"
          ? filter === "resolved"
          : t.version === shown),
  );
  const comment = (input: Omit<NewComment, "version">, local: Annotation | null) => {
    if (local !== null) {
      pending.current = [...pending.current, local];
      redraw((n) => n + 1);
    }
    void act(async () => {
      try {
        await api.comment({ version: shown, ...input });
      } finally {
        if (local !== null)
          pending.current = pending.current.filter((item) => item.id !== local.id);
      }
    });
  };
  const openPage = (path: string, hash?: string) => {
    setPage(path);
    setFragment(hash);
    setNote(null);
  };
  /** Select a thread or draft; on an HTML version, show its page first. */
  const choose = (id: string, itemPage: string | undefined) => {
    if (itemPage !== undefined && itemPage !== shownPage) openPage(itemPage);
    setSelected(id);
  };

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
            {review.task !== undefined && <TaskLine task={review.task} name={name} />}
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
                    {item.format === "site" ? " · HTML" : ""}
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
            You are reading version {shown}. Comments and reviews apply to version{" "}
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
        {note !== null && (
          <p className="rf-note" role="status">
            {note}
          </p>
        )}
        <div className="rf-body" style={pane.style}>
          <section className="rf-document" aria-label="Document">
            {site !== undefined && shownPage !== null ? (
              <>
                <nav className="rf-pages" aria-label="Pages">
                  {pages.map((file) => {
                    const threads = here.filter(
                      (t) => t.page === file.path && t.state === "open",
                    ).length;
                    const mine = commentDrafts.filter((d) => d.page === file.path).length;
                    return (
                      <button
                        key={file.path}
                        type="button"
                        className={file.path === shownPage ? "rf-page rf-on" : "rf-page"}
                        aria-current={file.path === shownPage ? "page" : undefined}
                        onClick={() => openPage(file.path)}
                      >
                        {file.path}
                        <span
                          className="rf-count"
                          aria-label={`${plural(threads, "open comment", "open comments")}${mine > 0 ? `, ${plural(mine, "draft", "drafts")}` : ""}`}
                        >
                          {threads}
                          {mine > 0 ? ` +${mine}` : ""}
                        </span>
                      </button>
                    );
                  })}
                </nav>
                <Suspense fallback={<p className="rf-status">Loading the page…</p>}>
                  <SiteDocument
                    key={`${review.id}:${shown}:${shownPage}`}
                    filesUrl={site.filesUrl}
                    files={site.files.map((file) => file.path)}
                    page={shownPage}
                    fragment={fragment}
                    threads={drawn}
                    drafts={drawnDrafts}
                    name={name}
                    writable={writable}
                    selected={selected}
                    onSelect={setSelected}
                    onOpenPage={openPage}
                    onNote={setNote}
                    onComment={(input) => comment(input, null)}
                  />
                </Suspense>
              </>
            ) : changes && data.previous !== undefined && data.version.markdown !== undefined ? (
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
                markdown={data.version.markdown ?? ""}
                threads={drawn}
                drafts={drawnDrafts}
                pending={pending.current}
                name={name}
                writable={writable}
                selected={selected}
                onSelect={setSelected}
                onComment={(annotation, context) =>
                  comment(
                    {
                      quote: context?.quote ?? annotation.originalText,
                      prefix: context?.prefix,
                      suffix: context?.suffix,
                      page: undefined,
                      htmlAnchor: undefined,
                      body: annotation.text ?? "",
                    },
                    annotation,
                  )
                }
              />
            )}
          </section>
          <Divider pane={pane} />
          <aside className="rf-threads" aria-label="Comments">
            {site !== undefined && (
              <div className="rf-scope" role="group" aria-label="Which pages' comments">
                <button
                  type="button"
                  className={everyPage ? "rf-tab" : "rf-tab rf-on"}
                  aria-pressed={!everyPage}
                  onClick={() => setEveryPage(false)}
                >
                  This page
                </button>
                <button
                  type="button"
                  className={everyPage ? "rf-tab rf-on" : "rf-tab"}
                  aria-pressed={everyPage}
                  onClick={() => setEveryPage(true)}
                >
                  All pages
                </button>
              </div>
            )}
            {listedDrafts.length > 0 && (
              <section className="rf-drafts" aria-label="Your drafts">
                <h2>
                  Your drafts <span>only you see them until you submit</span>
                </h2>
                <ol className="rf-list">
                  {listedDrafts.map((item) => (
                    <DraftCard
                      key={`${item.id}:${item.updatedAt}`}
                      draft={item}
                      current={review.currentVersion}
                      everyPage={everyPage && site !== undefined}
                      selected={selected === item.id}
                      busy={busy}
                      onSelect={() => choose(item.id, item.page)}
                      onEdit={(body) => act(() => api.edit(item.id, body, item.suggestion))}
                      onDelete={() => act(() => api.remove(item.id))}
                    />
                  ))}
                </ol>
              </section>
            )}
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
                    drafts={drafts.filter(
                      (item) => item.kind === "reply" && item.annotationId === thread.id,
                    )}
                    name={name}
                    everyPage={everyPage && site !== undefined}
                    selected={selected === thread.id}
                    writable={writable}
                    busy={busy}
                    onSelect={() => choose(thread.id, thread.page)}
                    onReply={(body) => act(() => api.reply(thread.id, body))}
                    onEditDraft={(id, body) => act(() => api.edit(id, body, undefined))}
                    onDeleteDraft={(id) => act(() => api.remove(id))}
                    onState={(state) => act(() => api.setState(thread.id, state))}
                  />
                ))}
              </ol>
            )}
          </aside>
        </div>
        <SubmitBar
          detail={data}
          name={name}
          busy={busy}
          onSubmit={(kind, summary) => act(() => api.submit(review.currentVersion, kind, summary))}
          onWithdraw={(text) => act(() => api.withdraw(text))}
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
  drafts,
  pending,
  name,
  writable,
  selected,
  onSelect,
  onComment,
}: {
  readonly markdown: string;
  readonly threads: ReadonlyArray<RV.Annotation>;
  readonly drafts: ReadonlyArray<RV.Draft>;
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

/** The quote a thread or draft comments on, with its page when the list shows every page. */
function Quote({
  exact,
  page,
  everyPage,
}: {
  readonly exact: string;
  readonly page: string | undefined;
  readonly everyPage: boolean;
}) {
  return (
    <>
      {everyPage && page !== undefined && <p className="rf-on-page">{page}</p>}
      <blockquote className="rf-quote">{page === undefined ? rendered(exact) : exact}</blockquote>
    </>
  );
}

/** A draft's text with Edit and Delete, or its editor. */
function DraftBody({
  draft,
  busy,
  onEdit,
  onDelete,
}: {
  readonly draft: RV.Draft;
  readonly busy: boolean;
  readonly onEdit: (body: string) => Promise<void>;
  readonly onDelete: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState<string>(draft.body);
  if (editing)
    return (
      <form
        className="rf-reply"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          if (body.trim() === "") return;
          void onEdit(body.trim()).then(() => setEditing(false));
        }}
      >
        <textarea
          aria-label="Edit draft"
          rows={3}
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
        <div className="rf-actions">
          <button
            type="button"
            className="rf-quiet"
            onClick={() => {
              setBody(draft.body);
              setEditing(false);
            }}
          >
            Cancel
          </button>
          <button type="submit" disabled={busy || body.trim() === ""}>
            Save
          </button>
        </div>
      </form>
    );
  return (
    <>
      <p className="rf-text">{draft.body}</p>
      <div className="rf-actions rf-draft-actions">
        <button
          type="button"
          className="rf-quiet"
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            setBody(draft.body);
            setEditing(true);
          }}
        >
          Edit
        </button>
        <button
          type="button"
          className="rf-quiet"
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            void onDelete();
          }}
        >
          Delete
        </button>
      </div>
    </>
  );
}

/** A comment the person has not submitted yet: only they see it, and they may change it. */
function DraftCard({
  draft,
  current,
  everyPage,
  selected,
  busy,
  onSelect,
  onEdit,
  onDelete,
}: {
  readonly draft: RV.Draft;
  readonly current: number;
  readonly everyPage: boolean;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly onSelect: () => void;
  readonly onEdit: (body: string) => Promise<void>;
  readonly onDelete: () => Promise<void>;
}) {
  const item = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected) item.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected]);
  return (
    <li
      ref={item}
      className={`rf-thread rf-draft${selected ? " rf-selected" : ""}`}
      onClick={onSelect}
    >
      <p className="rf-draft-label">Draft</p>
      {draft.anchor !== undefined && (
        <Quote exact={draft.anchor.exact} page={draft.page} everyPage={everyPage} />
      )}
      {draft.fit === "carried" && (
        <p className="rf-badge rf-carried">
          Written on version {draft.version}; its text is still in version {current}, where it will
          be published.
        </p>
      )}
      {draft.fit === "outdated" && (
        <p className="rf-badge">
          Version {current} no longer has this text: it will be published as outdated on version{" "}
          {draft.version}.
        </p>
      )}
      <DraftBody draft={draft} busy={busy} onEdit={onEdit} onDelete={onDelete} />
      {draft.suggestion !== undefined && (
        <div className="rf-suggestion">
          <span>Suggested text</span>
          <pre>{draft.suggestion}</pre>
        </div>
      )}
    </li>
  );
}

function Thread({
  thread,
  drafts,
  name,
  everyPage,
  selected,
  writable,
  busy,
  onSelect,
  onReply,
  onEditDraft,
  onDeleteDraft,
  onState,
}: {
  readonly thread: RV.Annotation;
  readonly drafts: ReadonlyArray<RV.Draft>;
  readonly name: (id: string | undefined) => string;
  readonly everyPage: boolean;
  readonly selected: boolean;
  readonly writable: boolean;
  readonly busy: boolean;
  readonly onSelect: () => void;
  readonly onReply: (body: string) => Promise<void>;
  readonly onEditDraft: (id: RV.DraftId, body: string) => Promise<void>;
  readonly onDeleteDraft: (id: RV.DraftId) => Promise<void>;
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
      <Quote exact={thread.anchor.exact} page={thread.page} everyPage={everyPage} />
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
      {drafts.map((draft) => (
        <div
          key={`${draft.id}:${draft.updatedAt}`}
          className="rf-comment rf-reply-comment rf-draft"
        >
          <p className="rf-draft-label">Draft reply</p>
          <DraftBody
            draft={draft}
            busy={busy}
            onEdit={(body) => onEditDraft(draft.id, body)}
            onDelete={() => onDeleteDraft(draft.id)}
          />
        </div>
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
              placeholder="Reply (a draft until you submit your review)"
              rows={2}
              value={reply}
              onChange={(event) => setReply(event.target.value)}
            />
          )}
          <div className="rf-actions">
            {thread.state === "open" && (
              <button type="submit" disabled={busy || reply.trim() === ""}>
                Add draft reply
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

// Submission kinds arrive as strings (a newer server may add one): unknown kinds read generically.
const verbs = new Map([
  ["comment", "Commented"],
  ["request_changes", "Requested changes"],
  ["approve", "Approved"],
]);
const chips = new Map([
  ["comment", "in_review"],
  ["request_changes", "changes_requested"],
  ["approve", "approved"],
]);

/**
 * The person's review: how many drafts it publishes, an optional summary, and Comment, Request
 * changes or Approve. Withdraw stays apart, for the person who registered the author. Every
 * earlier submission is listed below.
 */
function SubmitBar({
  detail,
  name,
  busy,
  onSubmit,
  onWithdraw,
}: {
  readonly detail: RV.ReviewDetail;
  readonly name: (id: string | undefined) => string;
  readonly busy: boolean;
  readonly onSubmit: (kind: RV.SubmissionKind, summary: string | undefined) => Promise<void>;
  readonly onWithdraw: (note: string | undefined) => Promise<void>;
}) {
  const [summary, setSummary] = useState("");
  const review = detail.review;
  const open = !final(review.status);
  const drafts = detail.drafts.length;
  const outdated = detail.drafts.filter((item) => item.fit === "outdated").length;
  const submit = (kind: RV.SubmissionKind) => {
    const text = summary.trim();
    void onSubmit(kind, text === "" ? undefined : text).then(() => setSummary(""));
  };
  return (
    <footer className="rf-decisions" aria-label="Your review">
      {open ? (
        <div className="rf-decide">
          <div className="rf-submit-text">
            <p className="rf-draft-count" aria-live="polite">
              <strong>{drafts === 0 ? "No drafts" : plural(drafts, "draft", "drafts")}</strong>
              {drafts > 0 ? " will be published together when you submit." : ""}
              {outdated > 0
                ? ` ${plural(outdated, "draft's", "drafts'")} text is no longer in version ${review.currentVersion}: published as outdated.`
                : ""}
            </p>
            <textarea
              aria-label="Review summary"
              placeholder={`Summary of your review of version ${review.currentVersion} (optional)`}
              rows={2}
              value={summary}
              onChange={(event) => setSummary(event.target.value)}
            />
          </div>
          <div className="rf-actions">
            <button
              type="button"
              disabled={busy || drafts === 0}
              title={drafts === 0 ? "Comment on the document first" : undefined}
              onClick={() => submit("comment")}
            >
              Comment
            </button>
            <button
              type="button"
              className="rf-request"
              disabled={busy}
              onClick={() => submit("request_changes")}
            >
              Request changes
            </button>
            <button
              type="button"
              className="rf-approve"
              disabled={busy}
              onClick={() => submit("approve")}
            >
              Approve
            </button>
            {detail.viewer?.canWithdraw === true && (
              <button
                type="button"
                className="rf-quiet rf-withdraw"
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
      {detail.submissions.length > 0 && (
        <ol className="rf-history">
          {detail.submissions
            .slice()
            .reverse()
            .map((item) => (
              <li key={item.id}>
                <span className={`rf-chip rf-${chips.get(item.kind) ?? "in_review"}`}>
                  {verbs.get(item.kind) ?? "Reviewed"}
                </span>{" "}
                <strong>{name(item.reviewerId)}</strong> on version {item.version},{" "}
                <time dateTime={item.createdAt}>{when(item.createdAt)}</time>
                {item.comments + item.replies > 0
                  ? `, ${[
                      ...(item.comments > 0 ? [plural(item.comments, "comment", "comments")] : []),
                      ...(item.replies > 0 ? [plural(item.replies, "reply", "replies")] : []),
                    ].join(" and ")}`
                  : ""}
                {item.summary === undefined ? "" : `: ${item.summary}`}
              </li>
            ))}
        </ol>
      )}
    </footer>
  );
}
