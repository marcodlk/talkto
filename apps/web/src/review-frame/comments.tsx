import { useEffect, useRef, useState } from "react";
import type * as RV from "@talkto/api/reviews";
import { rendered } from "./quote.js";
import { spotOf, type Spot } from "./surface.js";

/*
  The comments of a review: the numbered rail beside the page, the pane that slides over the page
  (or docks beside it once pinned), and the cards in it: threads with their replies and the reader's
  drafts, which only they see until they submit.
*/

export const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** One numbered mark of the page: a thread or one of the reader's drafts. */
export interface Mark {
  readonly id: string;
  readonly number: number;
  readonly draft: boolean;
  readonly title: string;
}

/** The numbered dots of the page's comments, in the order the page numbers them. */
export function Rail({
  marks,
  selected,
  count,
  paneOpen,
  onMark,
  onPane,
}: {
  readonly marks: ReadonlyArray<Mark>;
  readonly selected: string | null;
  /** Comments the pane lists for this file. */
  readonly count: number;
  readonly paneOpen: boolean;
  readonly onMark: (id: string, at: Spot) => void;
  readonly onPane: () => void;
}) {
  return (
    <nav className="rv-rail" aria-label="Comments on this page">
      <ol>
        {marks.map((mark) => (
          <li key={mark.id}>
            <button
              type="button"
              className={`rv-dot${mark.draft ? " rv-dot-draft" : ""}${selected === mark.id ? " rv-on" : ""}`}
              title={mark.title}
              aria-label={`Comment ${mark.number}${mark.draft ? " (draft)" : ""}: ${mark.title}`}
              onClick={(event) =>
                onMark(mark.id, spotOf(event.currentTarget.getBoundingClientRect()))
              }
            >
              {mark.number}
            </button>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="rv-rail-pane"
        aria-pressed={paneOpen}
        aria-label={paneOpen ? "Close comments" : "Open comments"}
        title="Comments (\\)"
        onClick={onPane}
      >
        <span aria-hidden>☰</span>
        <span>{count}</span>
      </button>
    </nav>
  );
}

/** What a thread or draft is on: a quote, or an element's or region's label, with its page. */
export function Quote({
  anchor,
  page,
  showPage,
  draft = false,
}: {
  readonly anchor: RV.Anchor;
  readonly page: string | undefined;
  readonly showPage: boolean;
  readonly draft?: boolean;
}) {
  return (
    <>
      {showPage && page !== undefined && <p className="rf-on-page">{page}</p>}
      <blockquote className={draft ? "rf-quote rv-quote-draft" : "rf-quote"}>
        {anchor.kind !== "text" && (
          <span className="rv-kind">{anchor.kind === "region" ? "Region" : "Element"}</span>
        )}
        {anchor.kind === "text" && page === undefined ? rendered(anchor.exact) : anchor.exact}
      </blockquote>
    </>
  );
}

/** A draft's text with Edit and Delete, or its editor. */
export function DraftBody({
  draft,
  busy,
  onEdit,
  onDelete,
}: {
  readonly draft: RV.Draft;
  readonly busy: boolean;
  readonly onEdit: (body: string) => Promise<boolean>;
  readonly onDelete: () => Promise<boolean>;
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
          // A failed save keeps the editor and its text; the review shows why.
          void onEdit(body.trim()).then((saved) => {
            if (saved) setEditing(false);
          });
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
export function DraftCard({
  draft,
  number,
  current,
  showPage,
  selected,
  busy,
  onSelect,
  onZoom,
  onEdit,
  onDelete,
}: {
  readonly draft: RV.Draft;
  readonly number: number | undefined;
  readonly current: number;
  readonly showPage: boolean;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly onSelect: () => void;
  readonly onZoom: (() => void) | undefined;
  readonly onEdit: (body: string) => Promise<boolean>;
  readonly onDelete: () => Promise<boolean>;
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
      <p className="rf-draft-label">
        {number !== undefined && <span className="rv-num rv-num-draft">{number}</span>}Draft
      </p>
      {draft.anchor !== undefined && (
        <Quote anchor={draft.anchor} page={draft.page} showPage={showPage} draft />
      )}
      {draft.fit === "carried" && (
        <p className="rf-badge rf-carried">
          Written on version {draft.version}; it is still in version {current}, where it will be
          published.
        </p>
      )}
      {draft.fit === "outdated" && (
        <p className="rf-badge">
          Version {current} no longer has this: it will be published as outdated on version{" "}
          {draft.version}.
        </p>
      )}
      <DraftBody draft={draft} busy={busy} onEdit={onEdit} onDelete={onDelete} />
      {onZoom !== undefined && <ZoomButton onZoom={onZoom} />}
      {draft.suggestion !== undefined && (
        <div className="rf-suggestion">
          <span>Suggested text</span>
          <pre>{draft.suggestion}</pre>
        </div>
      )}
    </li>
  );
}

function ZoomButton({ onZoom }: { readonly onZoom: () => void }) {
  return (
    <button
      type="button"
      className="rf-quiet rv-zoom"
      onClick={(event) => {
        event.stopPropagation();
        onZoom();
      }}
    >
      Show on the picture
    </button>
  );
}

export function Thread({
  thread,
  number,
  drafts,
  name,
  showPage,
  selected,
  writable,
  busy,
  onSelect,
  onZoom,
  onReply,
  onEditDraft,
  onDeleteDraft,
  onState,
}: {
  readonly thread: RV.Annotation;
  readonly number: number | undefined;
  readonly drafts: ReadonlyArray<RV.Draft>;
  readonly name: (id: string | undefined) => string;
  readonly showPage: boolean;
  readonly selected: boolean;
  readonly writable: boolean;
  readonly busy: boolean;
  readonly onSelect: () => void;
  readonly onZoom: (() => void) | undefined;
  readonly onReply: (body: string) => Promise<boolean>;
  readonly onEditDraft: (id: RV.DraftId, body: string) => Promise<boolean>;
  readonly onDeleteDraft: (id: RV.DraftId) => Promise<boolean>;
  readonly onState: (state: "resolved" | "open") => Promise<boolean>;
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
      <ThreadBody
        thread={thread}
        number={number}
        drafts={drafts}
        name={name}
        showPage={showPage}
        busy={busy}
        onEditDraft={onEditDraft}
        onDeleteDraft={onDeleteDraft}
      />
      {onZoom !== undefined && <ZoomButton onZoom={onZoom} />}
      {writable && thread.state !== "outdated" && (
        <form
          className="rf-reply"
          onSubmit={(event) => {
            event.preventDefault();
            const body = reply.trim();
            if (body === "") return;
            void onReply(body).then((saved) => {
              if (saved) setReply("");
            });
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

/** A thread's quote, state, comment, suggestion, replies and the reader's draft replies. */
export function ThreadBody({
  thread,
  number,
  drafts,
  name,
  showPage,
  busy,
  onEditDraft,
  onDeleteDraft,
}: {
  readonly thread: RV.Annotation;
  readonly number: number | undefined;
  readonly drafts: ReadonlyArray<RV.Draft>;
  readonly name: (id: string | undefined) => string;
  readonly showPage: boolean;
  readonly busy: boolean;
  readonly onEditDraft: (id: RV.DraftId, body: string) => Promise<boolean>;
  readonly onDeleteDraft: (id: RV.DraftId) => Promise<boolean>;
}) {
  return (
    <>
      {number !== undefined && <span className="rv-num">{number}</span>}
      <Quote anchor={thread.anchor} page={thread.page} showPage={showPage} />
      {thread.state === "outdated" && (
        <p className="rf-badge">Outdated: version {thread.version + 1} no longer has this.</p>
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
    </>
  );
}

export function Comment({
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
