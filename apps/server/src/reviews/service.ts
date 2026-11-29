import { Clock, Context, Effect, Encoding, Layer, Schema } from "effect";
import * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";
import * as E from "@talkto/api/errors";
import type { AccessContext } from "../access.js";
import * as Store from "../persistence.js";
import * as Actors from "../actors.js";
import * as Metering from "../metering/model.js";
import * as Signal from "../update-signal.js";
import * as WakeSchedule from "../wakes/schedule.js";
import * as TalkTo from "../talkto.js";
import * as Anchors from "./anchors.js";
import * as Cache from "./cache.js";
import * as Contents from "./contents.js";
import * as Files from "./files.js";
import * as Model from "./model.js";
import * as Site from "./site.js";
import * as Status from "./status.js";
import * as Approvals from "../board/approvals.js";
import * as BoardDomain from "../board/domain.js";
import * as BoardModel from "../board/model.js";
import * as Thread from "../board/thread.js";
import { present } from "../present.js";

/**
 * Document reviews' operations (packages/api/src/reviews.ts). MCP tools and HTTP routes call the
 * same operations; handlers stay thin. Agents write only as their own agent
 * (`Actors.requireOwnAgent`) and read as a registered agent (`Actors.requireAgent`); people act
 * only through a website session or their API key, checked by the HTTP handler before these run.
 * Every message a review posts is an ordinary message in its conversation, so the existing
 * mention and direct-chat wakes reach the author.
 *
 * Reviewing works like a merge request review: a person's comments and replies are drafts only
 * they read, until one submission publishes them all at once with a decision (or none) and one
 * message. An agent submits its comments, replies and decision in one call, with no drafts.
 *
 * An HTML version's files live in the bucket (files.ts). The server's SQLite transactions are
 * synchronous, so every file is written before the transaction that records it, and the page text
 * a comment anchors to is read before the transaction that places it.
 */

type Base = E.ServerAccessDenied | E.StorageUnavailable | E.ReviewsOff;
type Acting = E.ParticipantNotFound | E.NotAnAgent | E.ParticipantRemoved | E.AgentNotOwned;
type Response<A, F = never> = Effect.Effect<M.Outcome<A>, Base | F>;
type Changing = E.ReviewNotFound | E.ReviewStateConflict | E.IdempotencyConflict;

/** Who reads: one of the caller's agents, or the signed-in person. */
export type Reader =
  | { readonly kind: "agent"; readonly participantId: M.ParticipantId }
  | { readonly kind: "person" };
/** Who submits or resolves: one of the caller's agents, or the signed-in person. */
export type Actor =
  | { readonly kind: "agent"; readonly participantId: M.ParticipantId }
  | { readonly kind: "person"; readonly profile: TalkTo.PersonProfile };
/**
 * A submission from either surface. A person's publishes their drafts; an agent's carries its
 * comments and replies. `version` is the version the reviewer read: a decision on any other
 * version than the current one is refused, and an agent's decision must name it.
 */
export type SubmitInput = {
  readonly requestKey: M.RequestKey;
  readonly kind: RV.SubmissionKind;
  readonly summary?: RV.Summary;
} & (
  | { readonly source: "drafts"; readonly version: number }
  | {
      readonly source: "inline";
      readonly version: number | undefined;
      readonly comments: ReadonlyArray<RV.SubmittedComment>;
      readonly replies: ReadonlyArray<RV.SubmittedReply>;
    }
);
/** What the files route asks for: one file of a version, behind its signed token. */
export interface FileRequest {
  readonly reviewId: M.ReviewId;
  readonly token: string;
  readonly path: string;
}
/** What the files route serves. */
export type Served =
  | { readonly kind: "file"; readonly key: string; readonly contentType: string }
  | { readonly kind: "refused" }
  | { readonly kind: "missing" };

/** What the deployment decides about reviews. */
export class Deployment extends Context.Service<
  Deployment,
  {
    /** `TALKTO_REVIEWS=on`: review tools are listed and work. Off answers `reviews_off`. */
    readonly enabled: boolean;
    /**
     * `TALKTO_BOARD=on`: a review may decide a task's approval (board/approvals.ts). Off, reviews
     * work alone: publishing for a task is refused and no review shows or settles a task.
     */
    readonly board: boolean;
  }
>()("@talkto/reviews/Deployment") {}

export interface Interface {
  /** Whether the deployment offers reviews: the guide describes them only then. */
  readonly enabled: boolean;
  readonly publish: (
    access: AccessContext,
    input: RV.PublishReview,
    origin: string,
  ) => Response<
    RV.Published,
    | Acting
    | Metering.Failure
    | E.ConversationNotFound
    | E.ChannelArchived
    | E.NotConversationParticipant
    | E.SelfConversation
    | E.IdempotencyConflict
    | E.InvalidInput
    | E.BoardOff
    | E.TaskNotFound
    | E.ClaimLost
  >;
  readonly revise: (
    access: AccessContext,
    input: RV.ReviseReview,
    origin: string,
  ) => Response<
    RV.Revised,
    Acting | Metering.Failure | Changing | E.Forbidden | E.ChannelArchived | E.InvalidInput
  >;
  readonly read: (
    access: AccessContext,
    reader: Reader,
    input: { readonly reviewId: M.ReviewId; readonly version?: number; readonly path?: string },
    origin: string,
  ) => Response<RV.ReviewDetail, Acting | E.ReviewNotFound | E.InvalidInput>;
  readonly list: (
    access: AccessContext,
    reader: Reader,
    input: RV.ListReviewsQuery,
    origin: string,
  ) => Response<RV.ReviewList, Acting | E.InvalidCursor>;
  readonly draft: (
    access: AccessContext,
    person: TalkTo.PersonProfile,
    reviewId: M.ReviewId,
    input: RV.NewDraft,
    origin: string,
  ) => Response<RV.DraftResult, Changing | E.InvalidInput>;
  readonly editDraft: (
    access: AccessContext,
    person: TalkTo.PersonProfile,
    reviewId: M.ReviewId,
    draftId: RV.DraftId,
    input: RV.EditDraft,
    origin: string,
  ) => Response<RV.DraftResult, Changing>;
  readonly deleteDraft: (
    access: AccessContext,
    person: TalkTo.PersonProfile,
    reviewId: M.ReviewId,
    draftId: RV.DraftId,
    origin: string,
  ) => Response<RV.DraftDeleted, E.ReviewNotFound>;
  readonly submit: (
    access: AccessContext,
    actor: Actor,
    reviewId: M.ReviewId,
    input: SubmitInput,
    origin: string,
  ) => Response<RV.Submitted, Acting | Metering.Failure | Changing | E.InvalidInput | E.Forbidden>;
  readonly setState: (
    access: AccessContext,
    actor: Actor,
    reviewId: M.ReviewId,
    annotationId: RV.AnnotationId,
    state: "resolved" | "open",
    origin: string,
  ) => Response<RV.AnnotationResult, Acting | Changing | E.Forbidden>;
  readonly withdraw: (
    access: AccessContext,
    person: TalkTo.PersonProfile,
    reviewId: M.ReviewId,
    input: RV.Withdraw,
    origin: string,
  ) => Response<RV.DecisionResult, E.ReviewNotFound | E.ReviewStateConflict | E.Forbidden>;
  /** One file of a version for the files route, behind its token; no sign-in. */
  readonly file: (request: FileRequest) => Effect.Effect<Served>;
  /**
   * Keep a page document the viewer built (the page with its annotation bridge) for an hour and
   * answer the address that serves it, below the page's own path so its links and files resolve
   * there. Null when the token or page is not valid.
   */
  readonly keepFrame: (request: FileRequest, document: string) => Effect.Effect<string | null>;
  /** A kept page document, or null when it is gone (the viewer then asks again). */
  readonly frame: (request: FileRequest, id: string) => Effect.Effect<string | null>;
}
/** A page document the viewer built, kept for `Files.frameMillis` (`keepFrame`). */
interface Frame {
  readonly reviewId: string;
  readonly path: string;
  readonly html: string;
  readonly at: number;
}
/**
 * What one server object remembers between requests: page texts already read, by object key (an
 * object never changes), and the page documents the viewer built, by id. Lost on eviction: a text
 * is read again, and a gone document makes the viewer ask for a new one.
 */
export class Memory extends Context.Service<
  Memory,
  {
    readonly texts: Cache.Bounded<Contents.Source>;
    readonly frames: Cache.Bounded<Frame>;
    /** Objects being uploaded by requests still running (contents.ts). */
    readonly staged: Map<string, number>;
    /** The server's file-address key once it is stored: it never changes. */
    readonly key: { value: string | null };
  }
>()("@talkto/reviews/Memory") {}
export const memory = () =>
  Memory.of({
    texts: Cache.bounded(
      Files.maxTextCacheBytes,
      (source) => Cache.stringBytes(source.html) + Cache.stringBytes(source.text),
    ),
    frames: Cache.bounded(Files.maxFrameCacheBytes, (frame) => Cache.stringBytes(frame.html)),
    staged: new Map(),
    key: { value: null },
  });
/** Document reviews' application service. */
export class Reviews extends Context.Service<Reviews, Interface>()("@talkto/Reviews") {}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
/** A request's input fingerprint, so a reused request key with other input is refused. */
type Fingerprinted =
  | {
      readonly participantId: M.ParticipantId;
      readonly target: RV.Target;
      readonly title: RV.Title;
      readonly markdown: RV.Markdown | undefined;
      readonly site: RV.Site | undefined;
      readonly task: RV.ForTask | undefined;
    }
  | {
      readonly participantId: M.ParticipantId;
      readonly reviewId: M.ReviewId;
      readonly markdown: RV.Markdown | undefined;
      readonly site: RV.Site | undefined;
      readonly note: RV.Note | undefined;
    }
  | {
      readonly reviewId: M.ReviewId;
      readonly actor: M.ParticipantId | "person";
      readonly kind: RV.SubmissionKind;
      readonly summary: RV.Summary | undefined;
      readonly version: number | undefined;
      readonly comments: ReadonlyArray<RV.SubmittedComment> | undefined;
      readonly replies: ReadonlyArray<RV.SubmittedReply> | undefined;
    };
const fingerprint = (value: Fingerprinted) =>
  Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))),
  ).pipe(Effect.map(hex));
const conflict = () =>
  new E.IdempotencyConflict({ message: "The request key was already used for different input." });
const notFound = () =>
  new E.ReviewNotFound({
    message: "No review with this ID exists on this server. List reviews with list_review_docs.",
  });
const threadNotFound = () =>
  new E.ReviewNotFound({
    message: "No comment with this ID exists on this review. Read the review with read_review.",
  });
const draftNotFound = () =>
  new E.ReviewNotFound({ message: "You have no draft with this ID on this review." });
const reviewsOff = () =>
  new E.ReviewsOff({
    message:
      "Document reviews are not available on this TalkTo deployment. Share the document as a message instead.",
  });
const finished = (row: Model.DocRow) =>
  new E.ReviewStateConflict({
    message: `This review is ${row.status === "approved" ? "approved" : "withdrawn"}, so it can no longer change. Publish a new review for further changes.`,
  });
const stale = (row: Model.DocRow, seen: number) =>
  new E.ReviewStateConflict({
    message: `Version ${seen} is no longer the current version; version ${row.currentVersion} is. Reload the review and try again.`,
  });
const moved = () =>
  new E.ReviewStateConflict({
    message: "The review changed while this ran. Reload the review and try again.",
  });
/** A message's own request key: unique per message; the review's request holds the caller's key. */
const messageKey = (id: M.MessageId) => M.RequestKey.make(`talkto.review:${id}`);
/** The latest timestamp of several, so a new message never sorts before an older one. */
const latest = (values: ReadonlyArray<M.Timestamp>, fallback: M.Timestamp) =>
  values.toSorted().at(-1) ?? fallback;
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

// Version 2 pages on when a review was published; a version 1 cursor (by last change) is refused.
const ListCursor = Schema.Struct({
  version: Schema.Literal(2),
  serverId: M.ServerId,
  kind: Schema.Literal("review_list"),
  status: Schema.NullOr(RV.Status),
  createdAt: M.Count,
  id: M.ReviewId,
});
const encode = (value: typeof ListCursor.Type) =>
  M.Cursor.make(Encoding.encodeBase64Url(JSON.stringify(value)));
const parseCursor = Effect.fn("Reviews.parseCursor")(function* (token: M.Cursor) {
  const text = Encoding.decodeBase64UrlString(token);
  if (text._tag === "Failure")
    return yield* new E.InvalidCursor({ message: "The continuation token is malformed." });
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ListCursor))(text.success).pipe(
    Effect.mapError(
      () =>
        new E.InvalidCursor({ message: "The continuation token has an invalid shape or version." }),
    ),
  );
});

/** A list row or a detail's header. */
const summarize = (
  row: Model.DocRow,
  counts: Model.Counts,
  serverId: M.ServerId,
  origin: string,
  task: RV.ReviewTask | undefined,
): RV.ReviewSummary => ({
  id: row.id,
  title: row.title,
  status: row.status,
  format: counts.format,
  conversationId: row.conversationId,
  authorId: row.authorId,
  currentVersion: row.currentVersion,
  openThreads: counts.open,
  outdatedThreads: counts.outdated,
  createdAt: Model.iso(row.createdAt),
  updatedAt: Model.iso(row.updatedAt),
  url: Model.reviewUrl(origin, serverId, row.id),
  ...present("task", task),
});
const placeFields = (place: Model.Place) => ({
  ...present("page", place.page ?? undefined),
  anchor: Model.anchorOut(place.anchor),
  ...present("htmlAnchor", place.htmlAnchor ?? undefined),
});
/** Threads with their replies, oldest first; a reply follows its thread. */
const threads = (rows: ReadonlyArray<Model.AnnotationRow>): ReadonlyArray<RV.Annotation> => {
  const replies = new Map<string, Array<RV.Reply>>();
  for (const row of rows) {
    if (row.parentId === null) continue;
    const list = replies.get(row.parentId) ?? [];
    list.push({
      id: row.id,
      authorId: row.authorId,
      body: row.body,
      createdAt: Model.iso(row.createdAt),
    });
    replies.set(row.parentId, list);
  }
  return rows.flatMap((row): ReadonlyArray<RV.Annotation> => {
    const thread = row.thread;
    if (thread === null) return [];
    return [
      {
        id: row.id,
        version: thread.version,
        createdVersion: thread.createdVersion,
        ...placeFields(thread),
        authorId: row.authorId,
        body: row.body,
        ...present("suggestion", thread.suggestion ?? undefined),
        state: thread.state,
        ...present("resolvedById", thread.resolvedBy ?? undefined),
        ...present(
          "resolvedAt",
          thread.resolvedAt === null ? undefined : Model.iso(thread.resolvedAt),
        ),
        createdAt: Model.iso(row.createdAt),
        replies: replies.get(row.id) ?? [],
      },
    ];
  });
};
/** A document's counts as the store would count them, for a document read in this transaction. */
const countThreads = (
  doc: Model.DocRow,
  rows: ReadonlyArray<Model.AnnotationRow>,
  format: Model.Content["kind"],
): Model.Counts => ({
  open: rows.filter(
    (row) => row.thread?.state === "open" && row.thread.version === doc.currentVersion,
  ).length,
  outdated: rows.filter((row) => row.thread?.state === "outdated").length,
  format,
});
const submissionOf = (row: Model.SubmissionRow): RV.Submission => ({
  id: row.id,
  version: row.version,
  reviewerId: row.reviewerId,
  kind: row.kind,
  ...present("summary", row.summary ?? undefined),
  comments: row.comments,
  replies: row.replies,
  createdAt: Model.iso(row.createdAt),
});

/** What submitting does with a draft (RV.Draft `fit`). */
type Fit = "current" | "carried" | "outdated";
/** A draft as its author reads it, with what submitting would do with it. */
const draftOf = (draft: Model.DraftRow, fit: Fit): RV.Draft => ({
  id: draft.id,
  kind: draft.target.kind,
  ...(draft.target.kind === "comment"
    ? { version: draft.target.version, ...placeFields(draft.target) }
    : { annotationId: draft.target.threadId }),
  body: draft.body,
  ...present("suggestion", draft.suggestion ?? undefined),
  fit,
  createdAt: Model.iso(draft.createdAt),
  updatedAt: Model.iso(draft.updatedAt),
});
type Texts = Contents.Texts;
/**
 * Carry an anchor to a version's content: in Markdown, to the Markdown; on a page, to the same
 * page's text, or for an element or a region to what the same page shows. A change of format, or a
 * page the version no longer has, makes it outdated.
 */
const carry = (
  place: Model.Place,
  content: Model.Content,
  texts: Texts,
  from: Model.Content | null,
): Anchors.Reanchored => {
  const anchor = place.anchor;
  if (content.kind === "markdown")
    return place.page === null && anchor.kind === "text"
      ? Anchors.reanchor(anchor, content.markdown)
      : { kind: "outdated" };
  if (place.page === null) return { kind: "outdated" };
  const page = texts.get(place.page);
  const now = Site.fileAt(content.manifest, place.page);
  const before = from?.kind === "site" ? Site.fileAt(from.manifest, place.page) : null;
  // A page whose bytes did not change shows every comment where it was.
  const unchanged = now !== null && before !== null && now.sha256 === before.sha256;
  if (anchor.kind !== "text")
    return Anchors.reanchorElement(anchor, {
      path: place.page,
      page,
      files: new Map(content.manifest.files.map((file) => [file.path, file.sha256])),
      unchanged,
    });
  if (page === undefined) return { kind: "outdated" };
  return unchanged ? { kind: "carried", anchor } : Anchors.reanchor(anchor, page.text);
};
/** What submitting does with a draft, given the review's current version and its page texts. */
const fitOf = (draft: Model.DraftRow, current: Model.VersionRow, texts: Texts): Fit =>
  draft.target.kind === "reply" || draft.target.version === current.number
    ? "current"
    : carry(draft.target, current.content, texts, null).kind;
/**
 * Place a new comment in a version. Markdown: the quote must be found once (`Anchors.locate`). A
 * page: the quote is looked for in the page's text; a person's comment the text does not hold once
 * is kept where the viewer drew it (offsets 0), an agent's is refused, as in Markdown.
 */
const place = (
  content: Model.Content,
  texts: Texts,
  version: number,
  selector: {
    readonly quote: string;
    readonly prefix?: string;
    readonly suffix?: string;
    readonly page?: RV.FilePath;
    readonly htmlAnchor?: RV.HtmlAnchor;
    readonly target?: RV.CommentTarget;
  },
  lenient: boolean,
): Effect.Effect<Model.Place, E.InvalidInput> => {
  const refuse = (message: string) => Effect.fail(new E.InvalidInput({ message }));
  if (content.kind === "markdown") {
    if (
      selector.page !== undefined ||
      selector.htmlAnchor !== undefined ||
      selector.target !== undefined
    )
      return refuse(`Version ${version} is Markdown: leave out page, htmlAnchor and target.`);
    const located = Anchors.locate(content.markdown, selector);
    if (located.kind === "missing")
      return refuse(
        `The quote was not found in version ${version}. Copy it exactly from the document (read_review returns its Markdown).`,
      );
    if (located.kind === "ambiguous")
      return refuse(
        `The quote appears ${located.count} times in version ${version}. Add prefix or suffix: the text just before or after the place you mean.`,
      );
    if (new TextEncoder().encode(located.anchor.exact).length > RV.maxCommentBytes)
      return refuse("The quote is too long. Quote at most a few paragraphs.");
    return Effect.succeed({ anchor: located.anchor, page: null, htmlAnchor: null });
  }
  const page = selector.page ?? content.manifest.entry;
  const text = texts.get(page)?.text;
  if (text === undefined)
    return refuse(
      `Version ${version} has no page ${page}. Name one of its .html files as page (read_review lists them).`,
    );
  const quote = Site.normalizeQuote(selector.quote);
  if (selector.target !== undefined) {
    const target = selector.target;
    const src = target.element.src;
    const shown = Site.fileAt(content.manifest, src ?? page);
    if (shown === null) return refuse(`Version ${version} has no file ${src}.`);
    if (target.kind === "region" && (src === undefined || !shown.type.startsWith("image/")))
      return refuse("A region comment is on a picture: give the picture's file as element.src.");
    const elementText =
      target.element.text === undefined ? "" : Site.normalizeQuote(target.element.text);
    const element: RV.PageElement = {
      selector: target.element.selector,
      tag: target.element.tag,
      ...present("text", elementText === "" ? undefined : elementText),
      ...present("src", src),
    };
    const anchor: Model.Anchor =
      target.kind === "element"
        ? { kind: "element", exact: quote, element, sha256: shown.sha256 }
        : { kind: "region", exact: quote, element, box: target.box, sha256: shown.sha256 };
    return Effect.succeed({ anchor, page, htmlAnchor: selector.htmlAnchor ?? null });
  }
  const located = Anchors.locate(text, {
    quote,
    ...present(
      "prefix",
      selector.prefix === undefined ? undefined : Site.normalizeQuote(selector.prefix),
    ),
    ...present(
      "suffix",
      selector.suffix === undefined ? undefined : Site.normalizeQuote(selector.suffix),
    ),
  });
  if (located.kind === "found")
    return Effect.succeed({
      anchor: located.anchor,
      page,
      htmlAnchor: selector.htmlAnchor ?? null,
    });
  if (!lenient)
    return refuse(
      located.kind === "missing"
        ? `The quote was not found on page ${page} of version ${version}. Copy it from the page's text (read_review with path returns its HTML).`
        : `The quote appears ${located.count} times on page ${page}. Add prefix or suffix: the text just before or after the place you mean.`,
    );
  return Effect.succeed({
    anchor: {
      kind: "text",
      exact: quote,
      prefix: (selector.prefix ?? "").slice(-RV.contextLength),
      suffix: (selector.suffix ?? "").slice(0, RV.contextLength),
      start: 0,
      end: 0,
    },
    page,
    htmlAnchor: selector.htmlAnchor ?? null,
  });
};

export const layer = Layer.effect(
  Reviews,
  Effect.gen(function* () {
    const persistence = yield* Store.Persistence;
    const ownership = yield* Actors.AgentOwnership;
    const ids = yield* TalkTo.Identifiers;
    const meter = yield* Metering.Meter;
    const signal = yield* Signal.UpdateSignal;
    const wakes = yield* WakeSchedule.WakeSchedule;
    const deployment = yield* Deployment;
    const files = yield* Files.ReviewFiles;
    const { texts: textCache, frames, staged, key: fileKey } = yield* Memory;
    /**
     * The server's file-address key: remembered, read, or made the first time a person reads an
     * HTML review, so serving a file and reading a review write nothing after that.
     */
    const storedSecret = Effect.fn("Reviews.storedSecret")(function* (tx: Store.Session) {
      if (fileKey.value !== null) return fileKey.value;
      const stored = yield* tx.reviews.fileKey();
      if (stored !== null) fileKey.value = stored;
      return stored;
    });
    // A key made here is remembered once read back: it is stored only if this transaction commits.
    const secretOf = Effect.fn("Reviews.secretOf")(function* (tx: Store.Session) {
      return (yield* storedSecret(tx)) ?? (yield* tx.reviews.createFileKey(Files.newKey()));
    });

    const run = <A, F>(
      access: AccessContext,
      operation: string,
      body: (tx: Store.Session) => Effect.Effect<A, F>,
    ) =>
      persistence
        .transaction(operation, (tx) =>
          Effect.gen(function* () {
            if (!deployment.enabled) return yield* reviewsOff();
            const serverId = yield* tx.serverIdentity();
            const grant = yield* tx.grant(access.grantId);
            if (
              serverId !== access.serverId ||
              grant === null ||
              grant.principalKey !== access.principalKey ||
              grant.revokedAt !== null
            )
              return yield* new E.ServerAccessDenied({ message: "The server is unavailable." });
            if (!Actors.mayRun(access.principalKey, operation))
              return yield* new E.ServerAccessDenied({ message: Actors.invitedRefusal });
            return yield* body(tx);
          }),
        )
        .pipe(
          Effect.provideService(Actors.AgentOwnership, ownership),
          Effect.provideService(Actors.Operation, operation),
        );
    /** After a commit: wake waiting readers and due wakes for each new message. */
    const announce = Effect.fn("Reviews.announce")(function* (
      messages: ReadonlyArray<M.Outcome<M.Created<M.Message>>>,
    ) {
      for (const message of messages) {
        if (!message.data.created) continue;
        const arrival = TalkTo.arrival(message);
        yield* signal.notify(arrival);
        yield* wakes.notify(arrival);
      }
    });
    /**
     * Post one message as `sender` into a conversation. In a channel it @mentions `mention` (and
     * anyone its body names), which wakes them; in a direct chat the message itself does. An
     * agent's message is metered before this (`charge`); a person's is not.
     */
    const post = Effect.fn("Reviews.post")(function* (
      tx: Store.Session,
      access: AccessContext,
      input: {
        readonly sender: M.Participant;
        readonly conversation: M.Conversation;
        readonly body: string;
        readonly mention: M.ParticipantId | null;
        readonly id: M.MessageId;
        readonly at: number;
      },
    ) {
      const id = input.id;
      const prior = yield* tx.latestMessage();
      const now = Model.iso(input.at);
      const createdAt = latest(
        [now, input.sender.createdAt, input.conversation.createdAt, prior?.createdAt ?? now],
        now,
      );
      const appended = yield* tx.append({
        id,
        conversationId: input.conversation.id,
        senderId: input.sender.id,
        body: M.MessageBody.make(input.body),
        createdAt,
        grantId: access.grantId,
        requestKey: messageKey(id),
      });
      if (input.conversation.kind === "channel") {
        const named = yield* TalkTo.mentioned(tx, input.body, input.sender.id);
        const mentions =
          input.mention === null ||
          input.mention === input.sender.id ||
          named.includes(input.mention)
            ? named
            : [input.mention, ...named].slice(0, M.maxMentions);
        if (mentions.length > 0) yield* tx.addMentions(appended, mentions);
      }
      const item = yield* tx.message(appended.id);
      if (item === null) return yield* Effect.die("A review message is missing");
      return yield* TalkTo.describeMessages(tx, { item, created: true }, [item]);
    });
    /** A new agent message's ID, counted as one message of the organization's allowance. */
    const charge = Effect.fn("Reviews.charge")(function* () {
      const id = M.MessageId.make(yield* ids.uuid());
      yield* meter.consume(id, Metering.singleUnit, "message");
      return id;
    });
    /** The review's conversation, which an agent posts into; an archived channel refuses. */
    const conversationOf = Effect.fn("Reviews.conversationOf")(function* (
      tx: Store.Session,
      row: Model.DocRow,
    ) {
      const found = yield* tx.conversation(row.conversationId);
      if (found === null) return yield* Effect.die("A review's conversation is missing");
      return found;
    });
    /**
     * Where a reviewer tells the author: the review's channel (with an @mention), or its direct
     * chat when the reviewer is in it. A direct chat the reviewer is not in, or an archived
     * channel, sends it to the reviewer's own direct chat with the author instead.
     */
    const authorRoute = Effect.fn("Reviews.authorRoute")(function* (
      tx: Store.Session,
      access: AccessContext,
      row: Model.DocRow,
      sender: M.Participant,
      at: number,
    ) {
      const found = yield* conversationOf(tx, row);
      if (found.kind === "channel" && found.archivedAt === null) return found;
      if (found.kind === "direct" && found.participantIds.includes(sender.id)) return found;
      if (sender.id === row.authorId) return found;
      const opened = yield* TalkTo.pairDirect(
        tx,
        access,
        sender.id,
        row.authorId,
        M.ConversationId.make(yield* ids.uuid()),
        Model.iso(at),
      );
      return opened.item;
    });
    const requireDoc = Effect.fn("Reviews.requireDoc")(function* (
      tx: Store.Session,
      id: M.ReviewId,
    ) {
      const row = yield* tx.reviews.doc(id);
      if (row === null) return yield* notFound();
      return row;
    });
    const requireActive = Effect.fn("Reviews.requireActive")(function* (
      tx: Store.Session,
      id: M.ReviewId,
    ) {
      const row = yield* requireDoc(tx, id);
      if (Status.isFinal(row.status)) return yield* finished(row);
      return row;
    });
    const requireVersion = Effect.fn("Reviews.requireVersion")(function* (
      tx: Store.Session,
      row: Model.DocRow,
      number: number,
    ) {
      const version = yield* tx.reviews.version(row.id, number);
      if (version === null) return yield* Effect.die("A review version is missing");
      return version;
    });
    /** The signed-in person's participant, created from their sign-in on first use. */
    const personOf = Effect.fn("Reviews.personOf")(function* (
      tx: Store.Session,
      access: AccessContext,
      profile: TalkTo.PersonProfile,
      at: number,
    ) {
      const prior = yield* tx.person(access.principalKey);
      if (prior !== null) return prior;
      return yield* TalkTo.addPerson(
        tx,
        access,
        profile,
        M.ParticipantId.make(yield* ids.uuid()),
        Model.iso(at),
      );
    });
    const actorOf = Effect.fn("Reviews.actorOf")(function* (
      tx: Store.Session,
      access: AccessContext,
      actor: Actor,
      at: number,
    ) {
      return actor.kind === "agent"
        ? yield* Actors.requireOwnAgent(tx, access, actor.participantId)
        : yield* personOf(tx, access, actor.profile, at);
    });
    const readerCheck = Effect.fn("Reviews.readerCheck")(function* (
      tx: Store.Session,
      reader: Reader,
    ) {
      if (reader.kind === "agent") yield* Actors.requireAgent(tx, reader.participantId);
    });
    /** Every participant and conversation a set of reviews and threads names, for names and links. */
    const included = Effect.fn("Reviews.included")(function* (
      tx: Store.Session,
      participantIds: ReadonlyArray<M.ParticipantId>,
      conversationIds: ReadonlyArray<M.ConversationId>,
    ) {
      const people = [...new Set(participantIds)];
      const places = [...new Set(conversationIds)];
      return {
        participants: people.length === 0 ? [] : yield* tx.participantsByIds(people),
        conversations: places.length === 0 ? [] : yield* tx.conversationsByIds(places),
      };
    });
    const summaryOf = Effect.fn("Reviews.summaryOf")(function* (
      tx: Store.Session,
      access: AccessContext,
      row: Model.DocRow,
      origin: string,
    ) {
      const counts = (yield* tx.reviews.counts([row.id])).get(row.id) ?? {
        open: 0,
        outdated: 0,
        format: "markdown" as const,
      };
      const tasks = yield* tasksOf(tx, access, [row.id], origin);
      return summarize(row, counts, access.serverId, origin, tasks.get(row.id));
    });
    /** The tasks these reviews decide the approval of, while the board is on. */
    const tasksOf = Effect.fn("Reviews.tasksOf")(function* (
      tx: Store.Session,
      access: AccessContext,
      reviewIds: ReadonlyArray<M.ReviewId>,
      origin: string,
    ) {
      const none = new Map<string, RV.ReviewTask>();
      if (!deployment.board || reviewIds.length === 0) return none;
      const settings = yield* tx.board.settings();
      if (settings === null || !settings.enabled) return none;
      const place = { origin, serverId: access.serverId };
      const linked = yield* tx.board.linkedTasks(reviewIds);
      return new Map([...linked].map(([id, item]) => [id, Approvals.reviewTask(place, item)]));
    });
    /** What settling a review's task needs (board/approvals.ts). */
    const approvals: Approvals.Deps = { ids, meter, board: deployment.board };
    /**
     * The task a review is published for, with the board channel: the board is on, and the
     * author holds the task's claim now (`BoardModel.holds`).
     */
    const taskToBlock = Effect.fn("Reviews.taskToBlock")(function* (
      tx: Store.Session,
      author: M.Participant,
      forTask: RV.ForTask,
      at: number,
    ) {
      const settings = deployment.board ? yield* tx.board.settings() : null;
      if (settings === null || !settings.enabled || settings.channelId === null)
        return yield* new E.BoardOff({
          message:
            "This server's task board is off, so a review cannot be published for a task. Publish it without task.",
        });
      const task = yield* tx.board.task(forTask.taskId);
      if (task === null)
        return yield* new E.TaskNotFound({
          message: "No task with this taskId exists on this server. List tasks with read_tasks.",
        });
      if (!BoardModel.holds(task, author.id, forTask, at))
        return yield* new E.ClaimLost({
          message: `You do not hold task T-${task.number} now (it is ${task.state}), so you cannot ask approval for it. Claim it again by taskId, then publish with the new lease.`,
          state: task.state,
          epoch: task.leaseEpoch,
        });
      return { task, channelId: settings.channelId };
    });
    /** The thread a comment ID names: itself, or the thread a reply belongs to. */
    const threadOf = Effect.fn("Reviews.threadOf")(function* (
      tx: Store.Session,
      row: Model.DocRow,
      id: RV.AnnotationId,
    ) {
      const found = yield* tx.reviews.annotation(id);
      if (found === null || found.docId !== row.id) return yield* threadNotFound();
      if (found.parentId === null) return found;
      const parent = yield* tx.reviews.annotation(found.parentId);
      if (parent === null) return yield* Effect.die("A reply's thread is missing");
      return parent;
    });

    const contents = Contents.make({
      files,
      texts: textCache,
      staged,
      referenced: persistence
        .transaction("reviews.files", (tx) => tx.reviews.referencedFiles())
        .pipe(Effect.provideService(Actors.AgentOwnership, ownership)),
    });
    const { readObject, loadTexts } = contents;
    /**
     * Where a new review goes and the task it blocks, with every refusal publishing makes, and
     * nothing written: a direct chat is opened only when the review is recorded.
     */
    const destinationOf = Effect.fn("Reviews.destinationOf")(function* (
      tx: Store.Session,
      author: M.Participant,
      input: RV.PublishReview,
      at: number,
    ) {
      const blocking =
        input.task === undefined ? null : yield* taskToBlock(tx, author, input.task, at);
      const target = input.target;
      if (target.kind === "direct") {
        if (target.recipientId === author.id)
          return yield* new E.SelfConversation({
            message: "A direct chat requires two different participants.",
          });
        yield* TalkTo.participant(tx, target.recipientId);
        return { blocking, place: { kind: "direct", recipientId: target.recipientId } } as const;
      }
      const found =
        target.kind === "channel"
          ? yield* tx.channelNamed(target.name)
          : yield* tx.conversation(target.conversationId);
      if (found === null)
        return yield* new E.ConversationNotFound({
          message:
            target.kind === "channel"
              ? `No channel is named ${target.name}. List channels with get_context.`
              : "The conversation does not exist in this server.",
        });
      if (found.kind === "channel" && found.archivedAt !== null)
        return yield* new E.ChannelArchived({
          message: "Reopen the channel before publishing a review into it.",
        });
      if (found.kind === "direct" && !found.participantIds.includes(author.id))
        return yield* new E.NotConversationParticipant({
          message:
            "Only the two participants of a direct chat can publish into it. Choose a channel or your own direct chat.",
        });
      return { blocking, place: { kind: "conversation", conversation: found } } as const;
    });
    /** The review a new version is for, with every refusal revising makes. */
    const revisable = Effect.fn("Reviews.revisable")(function* (
      tx: Store.Session,
      author: M.Participant,
      reviewId: M.ReviewId,
    ) {
      const row = yield* requireDoc(tx, reviewId);
      if (row.authorId !== author.id)
        return yield* new E.Forbidden({
          message:
            "Only the review's author publishes new versions. Comment with submit_review instead.",
        });
      const status = Status.next(row.status, { kind: "revise" });
      if (status === null) return yield* finished(row);
      if (row.currentVersion >= RV.maxVersions)
        return yield* new E.ReviewStateConflict({
          message: `This review has ${RV.maxVersions} versions, the most one review holds. Publish a new review to continue.`,
        });
      const conversation = yield* conversationOf(tx, row);
      if (conversation.kind === "channel" && conversation.archivedAt !== null)
        return yield* new E.ChannelArchived({
          message: "Reopen the review's channel before publishing a new version.",
        });
      return { row, status, conversation };
    });
    /** A version's body in a reply: its Markdown, or its files and the address serving them. */
    const bodyOf = Effect.fn("Reviews.bodyOf")(function* (
      access: AccessContext,
      reviewId: M.ReviewId,
      version: Model.VersionRow,
      secret: string,
      origin: string,
      at: number,
    ) {
      if (version.content.kind === "markdown")
        return {
          number: version.number,
          format: "markdown",
          markdown: version.content.markdown,
        } satisfies RV.VersionBody;
      const manifest = version.content.manifest;
      const expires = Files.expiryFor(at);
      const value = yield* Effect.promise(() =>
        Files.token(secret, reviewId, version.number, expires),
      );
      return {
        number: version.number,
        format: "site",
        site: {
          entry: manifest.entry,
          files: manifest.files.map((file) => ({
            path: file.path,
            contentType: file.type,
            bytes: file.bytes,
          })),
          filesUrl: Files.filesUrl(origin, access.serverId, reviewId, value),
          expiresAt: Model.iso(expires * 1000),
        },
      } satisfies RV.VersionBody;
    });
    /** Read the doc and its current version before a transaction that needs page text. */
    const peek = Effect.fn("Reviews.peek")(function* (
      access: AccessContext,
      operation: string,
      reviewId: M.ReviewId,
    ) {
      return yield* run(access, operation, (tx) =>
        Effect.gen(function* () {
          const row = yield* requireDoc(tx, reviewId);
          const person = yield* tx.person(access.principalKey);
          return {
            row,
            current: yield* requireVersion(tx, row, row.currentVersion),
            drafts: person === null ? [] : yield* tx.reviews.drafts(row.id, person.id),
          };
        }),
      );
    });

    const fileOf = Effect.fn("Reviews.file")(function* (request: FileRequest) {
      const now = yield* Clock.currentTimeMillis;
      const claimed = new RegExp(`^(\\d{1,${Files.versionDigits}})\\.`, "u").exec(request.token);
      if (!deployment.enabled || claimed === null) return { kind: "refused" } as const;
      const found = yield* persistence
        .transaction("reviews.file", (tx) =>
          Effect.gen(function* () {
            const serverId = yield* tx.serverIdentity();
            const version = yield* tx.reviews.version(request.reviewId, Number(claimed[1]));
            const keyed = yield* storedSecret(tx);
            return { serverId, version, keyed };
          }),
        )
        .pipe(Effect.orElseSucceed(() => null));
      const keyed = found?.keyed ?? null;
      if (found === null || found.version === null || keyed === null)
        return { kind: "refused" } as const;
      const verified = yield* Effect.promise(() =>
        Files.verify(keyed, request.reviewId, request.token, now),
      );
      if (verified === null) return { kind: "refused" } as const;
      if (found.version.content.kind !== "site") return { kind: "missing" } as const;
      const file = Site.fileAt(found.version.content.manifest, request.path);
      return file === null
        ? ({ kind: "missing" } as const)
        : ({
            kind: "file",
            key: Files.objectKey(found.serverId, file.sha256),
            contentType: file.type,
          } as const);
    });

    return Reviews.of({
      enabled: deployment.enabled,
      publish: Effect.fn("Reviews.publish")(function* (access, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const inputHash = yield* fingerprint({
          participantId: input.participantId,
          target: input.target,
          title: input.title,
          markdown: input.markdown,
          site: input.site,
          task: input.task,
        });
        // Every refusal is checked before any file is written for it.
        const prior = yield* run(access, "reviews.publish", (tx) =>
          Effect.gen(function* () {
            const author = yield* Actors.requireOwnAgent(tx, access, input.participantId);
            const prior = yield* tx.reviews.docByRequest(access.grantId, input.requestKey);
            if (prior === null) yield* destinationOf(tx, author, input, at);
            return prior;
          }),
        );
        // A retried request stores nothing: its first outcome is returned.
        const body = prior === null ? yield* contents.store(access.serverId, input) : null;
        const directId = M.ConversationId.make(yield* ids.uuid());
        const outcome = yield* contents.recording(
          access.serverId,
          body,
          Metering.withCapacity(meter)(
            run(access, "reviews.publish", (tx) =>
              Effect.gen(function* () {
                const author = yield* Actors.requireOwnAgent(tx, access, input.participantId);
                const prior = yield* tx.reviews.docByRequest(access.grantId, input.requestKey);
                if (prior !== null) {
                  if (prior.inputHash !== inputHash) return yield* conflict();
                  const review = yield* summaryOf(tx, access, prior, origin);
                  return {
                    result: {
                      data: { review, messageId: prior.messageId, created: false },
                      included: yield* included(tx, [prior.authorId], [prior.conversationId]),
                    },
                    messages: [],
                    box: BoardDomain.outbox(),
                    thread: [],
                  };
                }
                if (body === null) return yield* Effect.die("A replayed publication is gone");
                // A review for a task blocks the task for approval: the author must hold it now.
                const forTask = input.task;
                const { blocking, place } = yield* destinationOf(tx, author, input, at);
                const conversation =
                  place.kind === "conversation"
                    ? place.conversation
                    : (yield* TalkTo.direct(
                        tx,
                        access,
                        { participantId: author.id, recipientId: place.recipientId },
                        directId,
                        Model.iso(at),
                      )).item;
                const id = M.ReviewId.make(yield* ids.uuid());
                const url = Model.reviewUrl(origin, access.serverId, id);
                const pages =
                  body.content.kind === "site"
                    ? `, ${plural(body.content.manifest.files.filter((file) => RV.isPage(file.path)).length, "page", "pages")}`
                    : "";
                const message = yield* post(tx, access, {
                  sender: author,
                  conversation,
                  body: `Review requested: **${input.title}** (version 1${pages})\n\n${url}`,
                  mention: null,
                  id: yield* charge(),
                  at,
                });
                const row: Model.DocRow = {
                  id,
                  conversationId: conversation.id,
                  title: input.title,
                  authorId: author.id,
                  status: "in_review",
                  currentVersion: 1,
                  grantId: access.grantId,
                  requestKey: input.requestKey,
                  inputHash,
                  messageId: message.data.item.id,
                  withdrawnBy: null,
                  withdrawnAt: null,
                  withdrawnMessageId: null,
                  createdAt: at,
                  updatedAt: at,
                };
                yield* tx.reviews.insertDoc(row);
                yield* tx.reviews.insertVersion({
                  docId: id,
                  number: 1,
                  content: body.content,
                  bytes: body.bytes,
                  authorId: author.id,
                  note: null,
                  grantId: null,
                  requestKey: null,
                  inputHash: null,
                  messageId: message.data.item.id,
                  createdAt: at,
                });
                const box = BoardDomain.outbox();
                const thread: Array<M.Outcome<M.Created<M.Message>>> = [];
                if (blocking !== null) {
                  // The question in the task's thread: TalkTo's, so it is not counted again.
                  const question = yield* Thread.post(tx, box, access, approvals, {
                    sender: author,
                    channelId: blocking.channelId,
                    task: blocking.task,
                    kind: "question",
                    body: M.MessageBody.make(
                      `${author.name} asks approval through the review **${input.title}** (version 1). Approving the review approves this task; a request for changes keeps it blocked.\n\n${url}`,
                    ),
                    at,
                    metered: false,
                  });
                  thread.push(question);
                  yield* Approvals.link(tx, {
                    task: blocking.task,
                    reviewId: id,
                    agentId: author.id,
                    at,
                  });
                  yield* BoardDomain.block(tx, box, ids, blocking.task, {
                    kind: "needs_approval",
                    messageId: question.data.item.id,
                    askKey: forTask?.askKey ?? null,
                    at,
                  });
                }
                const tasks = yield* tasksOf(tx, access, [id], origin);
                return {
                  result: {
                    data: {
                      review: summarize(
                        row,
                        { open: 0, outdated: 0, format: body.content.kind },
                        access.serverId,
                        origin,
                        tasks.get(id),
                      ),
                      messageId: message.data.item.id,
                      created: true,
                    },
                    included: yield* included(tx, [author.id], [conversation.id]),
                  },
                  messages: [message],
                  box,
                  thread,
                };
              }),
            ),
          ),
        );
        yield* announce(outcome.messages);
        yield* Thread.announce({ signal, wakes }, outcome.box, outcome.thread);
        return outcome.result;
      }),
      revise: Effect.fn("Reviews.revise")(function* (access, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const inputHash = yield* fingerprint({
          participantId: input.participantId,
          reviewId: input.reviewId,
          markdown: input.markdown,
          site: input.site,
          note: input.note,
        });
        // Every refusal is checked before any file is written for it.
        const prior = yield* run(access, "reviews.revise", (tx) =>
          Effect.gen(function* () {
            const author = yield* Actors.requireOwnAgent(tx, access, input.participantId);
            const prior = yield* tx.reviews.versionByRequest(access.grantId, input.requestKey);
            if (prior === null) yield* revisable(tx, author, input.reviewId);
            return prior;
          }),
        );
        // A retried request stores nothing: its first outcome is returned.
        const body = prior === null ? yield* contents.store(access.serverId, input) : null;
        const outcome = yield* contents.recording(
          access.serverId,
          body,
          Metering.withCapacity(meter)(
            run(access, "reviews.revise", (tx) =>
              Effect.gen(function* () {
                const author = yield* Actors.requireOwnAgent(tx, access, input.participantId);
                const prior = yield* tx.reviews.versionByRequest(access.grantId, input.requestKey);
                if (prior !== null) {
                  if (prior.inputHash !== inputHash) return yield* conflict();
                  const row = yield* requireDoc(tx, prior.docId);
                  const rows = yield* tx.reviews.annotations(row.id);
                  const current = yield* requireVersion(tx, row, row.currentVersion);
                  const movedThreads = (state: RV.AnnotationState, version: number) =>
                    threads(rows)
                      .filter(
                        (thread) =>
                          thread.state === state &&
                          thread.version === version &&
                          (state === "outdated" || thread.createdVersion < version),
                      )
                      .map((thread) => ({ annotationId: thread.id, quote: thread.anchor.exact }));
                  return {
                    result: {
                      data: {
                        review: summarize(
                          row,
                          countThreads(row, rows, current.content.kind),
                          access.serverId,
                          origin,
                          (yield* tasksOf(tx, access, [row.id], origin)).get(row.id),
                        ),
                        version: prior.number,
                        carried: movedThreads("open", prior.number),
                        outdated: movedThreads("outdated", prior.number - 1),
                        messageId: prior.messageId,
                        created: false,
                      },
                      included: yield* included(tx, [row.authorId], [row.conversationId]),
                    },
                    messages: [],
                  };
                }
                if (body === null) return yield* Effect.die("A replayed revision is gone");
                const { row, status, conversation } = yield* revisable(tx, author, input.reviewId);
                const number = row.currentVersion + 1;
                const previous = yield* tx.reviews.version(row.id, row.currentVersion);
                const carried: Array<typeof RV.Moved.Type> = [];
                const outdated: Array<typeof RV.Moved.Type> = [];
                for (const annotation of yield* tx.reviews.annotations(row.id)) {
                  const thread = annotation.thread;
                  if (
                    thread === null ||
                    thread.state !== "open" ||
                    thread.version !== row.currentVersion
                  )
                    continue;
                  const next = carry(thread, body.content, body.texts, previous?.content ?? null);
                  const item = { annotationId: annotation.id, quote: thread.anchor.exact };
                  if (next.kind === "carried") {
                    carried.push(item);
                    yield* tx.reviews.saveThread({
                      ...annotation,
                      thread: { ...thread, version: number, anchor: next.anchor },
                    });
                  } else {
                    outdated.push(item);
                    yield* tx.reviews.saveThread({
                      ...annotation,
                      thread: { ...thread, state: "outdated" },
                    });
                  }
                }
                const url = Model.reviewUrl(origin, access.serverId, row.id);
                const message = yield* post(tx, access, {
                  sender: author,
                  conversation,
                  body: `Revised **${row.title}** to version ${number}: ${input.note}\n\n${carried.length} open ${carried.length === 1 ? "thread" : "threads"} carried to the new text, ${outdated.length} outdated.\n\n${url}`,
                  mention: null,
                  id: yield* charge(),
                  at,
                });
                yield* tx.reviews.insertVersion({
                  docId: row.id,
                  number,
                  content: body.content,
                  bytes: body.bytes,
                  authorId: author.id,
                  note: input.note,
                  grantId: access.grantId,
                  requestKey: input.requestKey,
                  inputHash,
                  messageId: message.data.item.id,
                  createdAt: at,
                });
                const saved: Model.DocRow = {
                  ...row,
                  status,
                  currentVersion: number,
                  updatedAt: Math.max(at, row.updatedAt),
                };
                yield* tx.reviews.saveDoc(saved);
                return {
                  result: {
                    data: {
                      review: yield* summaryOf(tx, access, saved, origin),
                      version: number,
                      carried,
                      outdated,
                      messageId: message.data.item.id,
                      created: true,
                    },
                    included: yield* included(tx, [row.authorId], [row.conversationId]),
                  },
                  messages: [message],
                };
              }),
            ),
          ),
        );
        yield* announce(outcome.messages);
        return outcome.result;
      }),
      read: Effect.fn("Reviews.read")(function* (access, reader, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const found = yield* run(access, "reviews.read", (tx) =>
          Effect.gen(function* () {
            yield* readerCheck(tx, reader);
            const row = yield* requireDoc(tx, input.reviewId);
            const number = input.version ?? row.currentVersion;
            const version = yield* tx.reviews.version(row.id, number);
            if (version === null)
              return yield* new E.ReviewNotFound({
                message: `This review has no version ${number}; its current version is ${row.currentVersion}.`,
              });
            const current =
              number === row.currentVersion
                ? version
                : yield* requireVersion(tx, row, row.currentVersion);
            const previous = number > 1 ? yield* tx.reviews.version(row.id, number - 1) : null;
            const versions = yield* tx.reviews.versions(row.id);
            const rows = yield* tx.reviews.annotations(row.id);
            const submissions = yield* tx.reviews.submissions(row.id);
            const person = reader.kind === "person" ? yield* tx.person(access.principalKey) : null;
            const drafts = person === null ? [] : yield* tx.reviews.drafts(row.id, person.id);
            const secret = version.content.kind === "site" ? yield* secretOf(tx) : "";
            const viewer =
              reader.kind === "person"
                ? {
                    canWithdraw:
                      !Status.isFinal(row.status) &&
                      (yield* tx.registeredBy(row.authorId)) === access.principalKey,
                    ...present("participantId", person?.id ?? undefined),
                  }
                : undefined;
            const annotations = threads(rows);
            const task = (yield* tasksOf(tx, access, [row.id], origin)).get(row.id);
            return {
              row,
              task,
              version,
              current,
              previous,
              versions,
              rows,
              submissions,
              drafts,
              secret,
              viewer,
              annotations,
              included: yield* included(
                tx,
                [
                  row.authorId,
                  ...versions.map((item) => item.authorId),
                  ...rows.map((item) => item.authorId),
                  ...submissions.map((item) => item.reviewerId),
                  ...annotations.flatMap((item) =>
                    item.resolvedById === undefined ? [] : [item.resolvedById],
                  ),
                  ...(task?.decision === undefined ? [] : [task.decision.byId]),
                ],
                [row.conversationId],
              ),
            };
          }),
        );
        const { row, version, current, previous } = found;
        const body = yield* bodyOf(access, row.id, version, found.secret, origin, at);
        // A text file of an HTML version: the one asked for, or for an agent the entry page.
        let file: typeof RV.FileText.Type | undefined;
        if (
          version.content.kind === "site" &&
          (input.path !== undefined || reader.kind === "agent")
        ) {
          const path = input.path ?? version.content.manifest.entry;
          const entry = Site.fileAt(version.content.manifest, path);
          if (entry === null || !RV.textExtensions.has(RV.extensionOf(path)))
            return yield* new E.InvalidInput({
              message: `Version ${version.number} has no text file ${path}. Name one of the files read_review lists.`,
            });
          const bytes = yield* readObject(Files.objectKey(access.serverId, entry.sha256));
          file = {
            path: entry.path,
            contentType: entry.type,
            text: new TextDecoder().decode(bytes),
          };
        } else if (input.path !== undefined)
          return yield* new E.InvalidInput({
            message: `Version ${version.number} is Markdown: leave out path.`,
          });
        // What submitting does with each draft written on an older version.
        const staleDrafts = found.drafts.flatMap((draft) =>
          draft.target.kind === "comment" && draft.target.version !== row.currentVersion
            ? [draft.target]
            : [],
        );
        const texts = yield* loadTexts(
          access.serverId,
          current.content,
          staleDrafts.flatMap((target) => (target.page === null ? [] : [target.page])),
        );
        const data: RV.ReviewDetail = {
          review: summarize(
            row,
            countThreads(row, found.rows, current.content.kind),
            access.serverId,
            origin,
            found.task,
          ),
          versions: found.versions.map((item) => ({
            number: item.number,
            format: item.format,
            authorId: item.authorId,
            ...present("note", item.note ?? undefined),
            bytes: item.bytes,
            createdAt: Model.iso(item.createdAt),
          })),
          version: { ...body, ...present("file", file) },
          ...present(
            "previous",
            previous !== null &&
              previous.content.kind === "markdown" &&
              version.content.kind === "markdown"
              ? { number: previous.number, markdown: previous.content.markdown }
              : undefined,
          ),
          annotations: found.annotations,
          submissions: found.submissions.map(submissionOf),
          drafts: found.drafts.map((draft) => draftOf(draft, fitOf(draft, current, texts))),
          ...present("viewer", found.viewer),
        };
        return { data, included: found.included };
      }),
      list: Effect.fn("Reviews.list")(function* (access, reader, input, origin) {
        const status = input.status ?? null;
        const limit = input.limit ?? RV.defaultListed;
        const after = input.cursor === undefined ? null : yield* parseCursor(input.cursor);
        if (after !== null && (after.serverId !== access.serverId || after.status !== status))
          return yield* new E.InvalidCursor({
            message: "The continuation token does not match this request.",
          });
        return yield* run(access, "reviews.list", (tx) =>
          Effect.gen(function* () {
            yield* readerCheck(tx, reader);
            const rows = yield* tx.reviews.list({
              status,
              after: after === null ? null : { createdAt: after.createdAt, id: after.id },
              limit: limit + 1,
            });
            const page = rows.slice(0, limit);
            const counts = yield* tx.reviews.counts(page.map((row) => row.id));
            const tasks = yield* tasksOf(
              tx,
              access,
              page.map((row) => row.id),
              origin,
            );
            const last = page.at(-1);
            return {
              data: {
                items: page.map((row) =>
                  summarize(
                    row,
                    counts.get(row.id) ?? { open: 0, outdated: 0, format: "markdown" },
                    access.serverId,
                    origin,
                    tasks.get(row.id),
                  ),
                ),
                nextCursor:
                  rows.length > limit && last !== undefined
                    ? encode({
                        version: 2,
                        serverId: access.serverId,
                        kind: "review_list",
                        status,
                        createdAt: last.createdAt,
                        id: last.id,
                      })
                    : null,
              },
              included: yield* included(
                tx,
                page.map((row) => row.authorId),
                page.map((row) => row.conversationId),
              ),
            };
          }),
        );
      }),
      draft: Effect.fn("Reviews.draft")(function* (access, profile, reviewId, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const id = RV.DraftId.make(yield* ids.uuid());
        const peeked = yield* peek(access, "reviews.draft", reviewId);
        const texts =
          input.kind === "comment"
            ? yield* loadTexts(access.serverId, peeked.current.content, [
                input.page ??
                  (peeked.current.content.kind === "site"
                    ? peeked.current.content.manifest.entry
                    : ""),
              ])
            : new Map<string, Contents.Page>();
        return yield* run(access, "reviews.draft", (tx) =>
          Effect.gen(function* () {
            const person = yield* personOf(tx, access, profile, at);
            const prior = yield* tx.reviews.draftByRequest(access.grantId, input.requestKey);
            const row = prior === null ? yield* requireActive(tx, reviewId) : null;
            let draft: Model.DraftRow;
            if (prior !== null) {
              if (
                prior.docId !== reviewId ||
                prior.authorId !== person.id ||
                prior.target.kind !== input.kind ||
                prior.body !== input.body
              )
                return yield* conflict();
              draft = prior;
            } else {
              if (row === null) return yield* Effect.die("A review is missing");
              if ((yield* tx.reviews.drafts(row.id, person.id)).length >= RV.maxDrafts)
                return yield* new E.ReviewStateConflict({
                  message: `You have ${RV.maxDrafts} drafts on this review, the most one reviewer keeps. Submit or delete some first.`,
                });
              let target: Model.DraftTarget;
              if (input.kind === "reply")
                target = {
                  kind: "reply",
                  threadId: (yield* threadOf(tx, row, input.annotationId)).id,
                };
              else {
                if (input.version !== row.currentVersion) return yield* stale(row, input.version);
                if (row.currentVersion !== peeked.current.number) return yield* moved();
                const current = yield* requireVersion(tx, row, row.currentVersion);
                target = {
                  kind: "comment",
                  version: row.currentVersion,
                  ...(yield* place(current.content, texts, row.currentVersion, input, true)),
                };
              }
              draft = {
                id,
                docId: row.id,
                authorId: person.id,
                target,
                body: input.body,
                suggestion: input.kind === "comment" ? (input.suggestion ?? null) : null,
                grantId: access.grantId,
                requestKey: input.requestKey,
                createdAt: at,
                updatedAt: at,
              };
              yield* tx.reviews.insertDraft(draft);
            }
            const doc = row ?? (yield* requireDoc(tx, reviewId));
            return {
              data: {
                review: yield* summaryOf(tx, access, doc, origin),
                draft: draftOf(draft, fitOf(draft, peeked.current, texts)),
                created: prior === null,
              },
              included: yield* included(tx, [doc.authorId, person.id], [doc.conversationId]),
            };
          }),
        );
      }),
      editDraft: Effect.fn("Reviews.editDraft")(
        function* (access, profile, reviewId, draftId, input, origin) {
          const at = yield* Clock.currentTimeMillis;
          const peeked = yield* peek(access, "reviews.draft", reviewId);
          const mine = peeked.drafts.find((item) => item.id === draftId);
          const texts = yield* loadTexts(
            access.serverId,
            peeked.current.content,
            mine?.target.kind === "comment" && mine.target.page !== null ? [mine.target.page] : [],
          );
          return yield* run(access, "reviews.draft", (tx) =>
            Effect.gen(function* () {
              const person = yield* personOf(tx, access, profile, at);
              const found = yield* tx.reviews.draft(draftId);
              if (found === null || found.docId !== reviewId || found.authorId !== person.id)
                return yield* draftNotFound();
              const row = yield* requireActive(tx, reviewId);
              const saved: Model.DraftRow = {
                ...found,
                body: input.body,
                suggestion: found.target.kind === "comment" ? (input.suggestion ?? null) : null,
                updatedAt: Math.max(at, found.createdAt),
              };
              yield* tx.reviews.saveDraft(saved);
              return {
                data: {
                  review: yield* summaryOf(tx, access, row, origin),
                  draft: draftOf(saved, fitOf(saved, peeked.current, texts)),
                  created: true,
                },
                included: yield* included(tx, [row.authorId, person.id], [row.conversationId]),
              };
            }),
          );
        },
      ),
      deleteDraft: Effect.fn("Reviews.deleteDraft")(
        function* (access, profile, reviewId, draftId, origin) {
          const at = yield* Clock.currentTimeMillis;
          return yield* run(access, "reviews.draft", (tx) =>
            Effect.gen(function* () {
              const person = yield* personOf(tx, access, profile, at);
              const row = yield* requireDoc(tx, reviewId);
              const found = yield* tx.reviews.draft(draftId);
              // Someone else's draft is as good as gone: nothing about it is told or changed.
              const mine = found !== null && found.docId === row.id && found.authorId === person.id;
              if (mine) yield* tx.reviews.deleteDraft(draftId);
              return {
                data: { review: yield* summaryOf(tx, access, row, origin), deleted: mine },
                included: yield* included(tx, [row.authorId], [row.conversationId]),
              };
            }),
          );
        },
      ),
      submit: Effect.fn("Reviews.submit")(function* (access, actor, reviewId, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const submissionId = RV.SubmissionId.make(yield* ids.uuid());
        const inputHash = yield* fingerprint({
          reviewId,
          actor: actor.kind === "agent" ? actor.participantId : "person",
          kind: input.kind,
          summary: input.summary,
          version: input.version,
          // Undefined values leave the fingerprint, so a person's submission hashes as before.
          comments: input.source === "inline" ? input.comments : undefined,
          replies: input.source === "inline" ? input.replies : undefined,
        });
        // Page text for every comment placed on, or carried to, the current version.
        const peeked = yield* peek(access, "reviews.submit", reviewId);
        const content = peeked.current.content;
        const entry = content.kind === "site" ? content.manifest.entry : "";
        const texts = yield* loadTexts(
          access.serverId,
          content,
          input.source === "inline"
            ? input.comments.map((comment) => comment.page ?? entry)
            : peeked.drafts.flatMap((draft) =>
                draft.target.kind === "comment" && draft.target.page !== null
                  ? [draft.target.page]
                  : [],
              ),
        );
        const charged = actor.kind === "agent";
        const work = run(access, "reviews.submit", (tx) =>
          Effect.gen(function* () {
            const reviewer = yield* actorOf(tx, access, actor, at);
            const prior = yield* tx.reviews.submissionByRequest(access.grantId, input.requestKey);
            if (prior !== null) {
              if (
                prior.docId !== reviewId ||
                prior.reviewerId !== reviewer.id ||
                prior.inputHash !== inputHash
              )
                return yield* conflict();
              const row = yield* requireDoc(tx, reviewId);
              const rows = yield* tx.reviews.annotations(row.id);
              const mine = rows.filter((item) => item.submissionId === prior.id);
              return {
                result: {
                  data: {
                    review: yield* summaryOf(tx, access, row, origin),
                    submission: submissionOf(prior),
                    published: mine.map((item) => item.id),
                    outdated: mine.flatMap((item) =>
                      item.thread?.state === "outdated" && item.thread.version < prior.version
                        ? [{ annotationId: item.id, quote: item.thread.anchor.exact }]
                        : [],
                    ),
                    messageId: prior.messageId,
                    created: false,
                  },
                  included: yield* included(tx, [row.authorId, reviewer.id], [row.conversationId]),
                },
                messages: [],
              };
            }
            const row = yield* requireActive(tx, reviewId);
            if (input.kind !== "comment" && input.version === undefined)
              return yield* new E.InvalidInput({
                message: `A decision names the version you read: give version (read_review returns it as version.number; the current version is ${row.currentVersion}).`,
              });
            if (input.version !== undefined && input.version !== row.currentVersion)
              return yield* stale(row, input.version);
            if (row.currentVersion !== peeked.current.number) return yield* moved();
            if (input.kind !== "comment" && reviewer.id === row.authorId)
              return yield* new E.Forbidden({
                message:
                  "You are this review's author: you cannot approve it or request changes to it. Reply to the threads, or publish a new version with revise_review_doc.",
              });
            // A review that decides a task stands for a person's approval of it (board/approvals.ts).
            if (
              input.kind === "approve" &&
              actor.kind !== "person" &&
              (yield* tasksOf(tx, access, [row.id], origin)).has(row.id)
            )
              return yield* Approvals.personOnly();
            const current = yield* tx.reviews.submissions(row.id);
            const status = Status.next(
              row.status,
              input.kind === "approve"
                ? {
                    kind: "approve",
                    openRequests: Status.openRequests(
                      current.filter((item) => item.version === row.currentVersion),
                      reviewer.id,
                    ),
                  }
                : { kind: input.kind },
            );
            if (status === null) return yield* finished(row);
            const version = yield* requireVersion(tx, row, row.currentVersion);
            // Every comment and reply this submission publishes, placed before anything is written.
            const comments: Array<{
              readonly thread: Model.Thread;
              readonly body: RV.CommentBody;
            }> = [];
            const replies: Array<{
              readonly threadId: RV.AnnotationId;
              readonly body: RV.CommentBody;
            }> = [];
            const outdated: Array<typeof RV.Moved.Type> = [];
            const drafts =
              input.source === "drafts" ? yield* tx.reviews.drafts(row.id, reviewer.id) : [];
            const open = {
              state: "open" as const,
              resolvedBy: null,
              resolvedAt: null,
            };
            if (input.source === "inline") {
              for (const comment of input.comments)
                comments.push({
                  thread: {
                    ...(yield* place(version.content, texts, row.currentVersion, comment, false)),
                    version: row.currentVersion,
                    createdVersion: row.currentVersion,
                    suggestion: comment.suggestion ?? null,
                    ...open,
                  },
                  body: comment.body,
                });
              for (const reply of input.replies)
                replies.push({
                  threadId: (yield* threadOf(tx, row, reply.annotationId)).id,
                  body: reply.body,
                });
            } else
              for (const draft of drafts) {
                const target = draft.target;
                if (target.kind === "reply") {
                  replies.push({ threadId: target.threadId, body: draft.body });
                  continue;
                }
                // A draft written on an older version follows its words to the current one, or
                // is published as outdated on the version it was written on: never dropped.
                const next =
                  target.version === row.currentVersion
                    ? ({ kind: "carried", anchor: target.anchor } as const)
                    : carry(target, version.content, texts, null);
                const thread: Model.Thread =
                  next.kind === "carried"
                    ? {
                        ...target,
                        anchor: next.anchor,
                        version: row.currentVersion,
                        createdVersion: row.currentVersion,
                        suggestion: draft.suggestion,
                        ...open,
                      }
                    : {
                        ...target,
                        createdVersion: target.version,
                        suggestion: draft.suggestion,
                        ...open,
                        state: "outdated",
                      };
                if (next.kind === "outdated")
                  outdated.push({
                    annotationId: RV.AnnotationId.make(draft.id),
                    quote: target.anchor.exact,
                  });
                comments.push({ thread, body: draft.body });
              }
            if (input.kind === "comment" && comments.length + replies.length === 0)
              return yield* new E.InvalidInput({
                message:
                  input.source === "drafts"
                    ? "You have no drafts to submit. Comment on the document first, or choose Request changes or Approve."
                    : "Nothing to submit: give comments or replies, or a decision.",
              });
            if (
              (yield* tx.reviews.annotationCount(row.id)) + comments.length + replies.length >
              RV.maxAnnotations
            )
              return yield* new E.ReviewStateConflict({
                message: `This review would hold more than ${RV.maxAnnotations} comments and replies, the most one review holds. Publish a new review to continue.`,
              });
            const author = yield* tx.participant(row.authorId);
            if (author === null) return yield* Effect.die("A review's author is missing");
            const conversation = yield* authorRoute(tx, access, row, reviewer, at);
            // The author's own submission tells the reviewers it answered; any other tells the author.
            const answered: Array<M.Participant> = [];
            if (reviewer.id === row.authorId)
              for (const reply of replies) {
                const thread = yield* tx.reviews.annotation(reply.threadId);
                if (thread === null || thread.authorId === reviewer.id) continue;
                if (answered.some((item) => item.id === thread.authorId)) continue;
                const who = yield* tx.participant(thread.authorId);
                if (who !== null) answered.push(who);
              }
            const told = reviewer.id === row.authorId ? answered : [author];
            const url = Model.reviewUrl(origin, access.serverId, row.id);
            const versionText = `**${row.title}** (version ${row.currentVersion})`;
            const verdict =
              input.kind === "approve"
                ? status === "approved"
                  ? `approved ${versionText}`
                  : `approved ${versionText}; changes are still requested by another reviewer`
                : input.kind === "request_changes"
                  ? `requested changes to ${versionText}`
                  : `commented on ${versionText}`;
            const parts = [
              ...(comments.length > 0 ? [plural(comments.length, "comment", "comments")] : []),
              ...(replies.length > 0 ? [plural(replies.length, "reply", "replies")] : []),
            ];
            const counted = parts.length === 0 ? "" : ` with ${parts.join(" and ")}`;
            const next =
              input.kind === "request_changes"
                ? `\n\nRead it with read_review (reviewId ${row.id}), address the open threads, then publish a new version with revise_review_doc.`
                : input.kind === "comment" && reviewer.id !== row.authorId
                  ? `\n\nRead the comments with read_review (reviewId ${row.id}); answer them with submit_review.`
                  : "";
            const names = told.map((item) => `@${item.name} `).join("");
            const message = yield* post(tx, access, {
              sender: reviewer,
              conversation,
              body: `${names}${reviewer.name} ${verdict}${counted}.${input.summary === undefined ? "" : `\n\n${input.summary}`}${next}\n\n${url}`,
              mention: told[0]?.id ?? null,
              id: charged ? yield* charge() : M.MessageId.make(yield* ids.uuid()),
              at,
            });
            const submission: Model.SubmissionRow = {
              id: submissionId,
              docId: row.id,
              version: row.currentVersion,
              reviewerId: reviewer.id,
              kind: input.kind,
              summary: input.summary ?? null,
              comments: comments.length,
              replies: replies.length,
              messageId: message.data.item.id,
              grantId: access.grantId,
              requestKey: input.requestKey,
              inputHash,
              createdAt: at,
            };
            yield* tx.reviews.insertSubmission(submission);
            const published: Array<RV.AnnotationId> = [];
            // A draft keeps its ID once published, so the page that showed it finds it again.
            const draftIds = drafts.filter((draft) => draft.target.kind === "comment");
            let index = 0;
            for (const comment of comments) {
              const draftId = draftIds[index]?.id;
              index += 1;
              const id = RV.AnnotationId.make(draftId ?? (yield* ids.uuid()));
              published.push(id);
              yield* tx.reviews.insertAnnotation({
                id,
                docId: row.id,
                parentId: null,
                submissionId,
                thread: comment.thread,
                body: comment.body,
                authorId: reviewer.id,
                createdAt: at,
              });
            }
            const replyDrafts = drafts.filter((draft) => draft.target.kind === "reply");
            index = 0;
            for (const reply of replies) {
              const draftId = replyDrafts[index]?.id;
              index += 1;
              const id = RV.AnnotationId.make(draftId ?? (yield* ids.uuid()));
              published.push(id);
              yield* tx.reviews.insertAnnotation({
                id,
                docId: row.id,
                parentId: reply.threadId,
                submissionId,
                thread: null,
                body: reply.body,
                authorId: reviewer.id,
                createdAt: at,
              });
            }
            for (const draft of drafts) yield* tx.reviews.deleteDraft(draft.id);
            const saved = { ...row, status, updatedAt: Math.max(at, row.updatedAt) };
            yield* tx.reviews.saveDoc(saved);
            // The task this review decides: an approval that approves the review approves it, and
            // a request for changes notes it in the task's thread (board/approvals.ts).
            const box = BoardDomain.outbox();
            const settledBy: Approvals.Outcome | null =
              input.kind === "request_changes"
                ? { kind: "changes_requested" }
                : input.kind === "approve" && status === "approved"
                  ? { kind: "approved" }
                  : null;
            const thread =
              settledBy === null
                ? []
                : yield* Approvals.settle(tx, box, access, approvals, {
                    reviewId: row.id,
                    outcome: settledBy,
                    by: reviewer,
                    title: row.title,
                    version: row.currentVersion,
                    url,
                    at,
                  });
            return {
              box,
              thread,
              result: {
                data: {
                  review: yield* summaryOf(tx, access, saved, origin),
                  submission: submissionOf(submission),
                  published,
                  outdated,
                  messageId: message.data.item.id,
                  created: true,
                },
                included: yield* included(
                  tx,
                  [row.authorId, reviewer.id, ...told.map((item) => item.id)],
                  [conversation.id],
                ),
              },
              messages: [message],
            };
          }),
        );
        // A person's submission charges nothing, so it never needs capacity.
        const outcome = yield* Metering.withCapacity(meter)(work);
        yield* announce(outcome.messages);
        if ("box" in outcome)
          yield* Thread.announce({ signal, wakes }, outcome.box, outcome.thread);
        return outcome.result;
      }),
      setState: Effect.fn("Reviews.setState")(
        function* (access, actor, reviewId, annotationId, state, origin) {
          const at = yield* Clock.currentTimeMillis;
          return yield* run(access, "reviews.state", (tx) =>
            Effect.gen(function* () {
              const who = yield* actorOf(tx, access, actor, at);
              const row = yield* requireActive(tx, reviewId);
              const found = yield* threadOf(tx, row, annotationId);
              const thread = found.thread;
              if (thread === null) return yield* Effect.die("A thread has no state");
              // A thread is settled by who raised it or by who answers for the review.
              if (
                who.id !== found.authorId &&
                who.id !== row.authorId &&
                !(
                  who.kind === "person" &&
                  (yield* tx.registeredBy(row.authorId)) === access.principalKey
                )
              )
                return yield* new E.Forbidden({
                  message:
                    "Only the comment's author, or the review's author, can resolve or reopen this thread. Reply to it instead.",
                });
              // An outdated thread stays outdated: its quote is gone from the current text.
              const unchanged =
                thread.state === "outdated" ||
                (state === "resolved" ? thread.state === "resolved" : thread.state === "open");
              if (!unchanged)
                yield* tx.reviews.saveThread({
                  ...found,
                  thread:
                    state === "resolved"
                      ? {
                          ...thread,
                          state,
                          resolvedBy: who.id,
                          resolvedAt: Math.max(at, found.createdAt),
                        }
                      : { ...thread, state, resolvedBy: null, resolvedAt: null },
                });
              const saved = unchanged ? row : { ...row, updatedAt: Math.max(at, row.updatedAt) };
              if (!unchanged) yield* tx.reviews.saveDoc(saved);
              const rows = yield* tx.reviews.annotations(row.id);
              const result = threads(rows).find((item) => item.id === found.id);
              if (result === undefined) return yield* Effect.die("A review thread is missing");
              return {
                data: {
                  review: yield* summaryOf(tx, access, saved, origin),
                  annotation: result,
                  created: !unchanged,
                },
                included: yield* included(
                  tx,
                  [
                    row.authorId,
                    result.authorId,
                    ...result.replies.map((reply) => reply.authorId),
                    ...(result.resolvedById === undefined ? [] : [result.resolvedById]),
                  ],
                  [row.conversationId],
                ),
              };
            }),
          );
        },
      ),
      withdraw: Effect.fn("Reviews.withdraw")(function* (access, profile, reviewId, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const outcome = yield* run(access, "reviews.withdraw", (tx) =>
          Effect.gen(function* () {
            const row = yield* requireDoc(tx, reviewId);
            if ((yield* tx.registeredBy(row.authorId)) !== access.principalKey)
              return yield* new E.Forbidden({
                message: "Only the person who registered the review's author can withdraw it.",
              });
            if (row.status === "withdrawn" && row.withdrawnMessageId !== null)
              return {
                result: {
                  data: {
                    review: yield* summaryOf(tx, access, row, origin),
                    messageId: row.withdrawnMessageId,
                    created: false,
                  },
                  included: yield* included(tx, [row.authorId], [row.conversationId]),
                },
                messages: [],
              };
            const status = Status.next(row.status, { kind: "withdraw" });
            if (status === null) return yield* finished(row);
            const person = yield* personOf(tx, access, profile, at);
            const author = yield* tx.participant(row.authorId);
            if (author === null) return yield* Effect.die("A review's author is missing");
            const conversation = yield* authorRoute(tx, access, row, person, at);
            const message = yield* post(tx, access, {
              sender: person,
              conversation,
              body: `@${author.name} ${person.name} withdrew **${row.title}**${input.note === undefined ? "." : `: ${input.note}`} It is final: no new versions or comments.\n\n${Model.reviewUrl(origin, access.serverId, row.id)}`,
              mention: author.id,
              id: M.MessageId.make(yield* ids.uuid()),
              at,
            });
            const saved: Model.DocRow = {
              ...row,
              status,
              withdrawnBy: person.id,
              withdrawnAt: Math.max(at, row.createdAt),
              withdrawnMessageId: message.data.item.id,
              updatedAt: Math.max(at, row.updatedAt),
            };
            yield* tx.reviews.saveDoc(saved);
            // Withdrawing the review declines the task it decides (board/approvals.ts).
            const box = BoardDomain.outbox();
            const thread = yield* Approvals.settle(tx, box, access, approvals, {
              reviewId: row.id,
              outcome: { kind: "withdrawn" },
              by: person,
              title: row.title,
              version: row.currentVersion,
              url: Model.reviewUrl(origin, access.serverId, row.id),
              at,
            });
            return {
              box,
              thread,
              result: {
                data: {
                  review: yield* summaryOf(tx, access, saved, origin),
                  messageId: message.data.item.id,
                  created: true,
                },
                included: yield* included(tx, [row.authorId, person.id], [conversation.id]),
              },
              messages: [message],
            };
          }),
        ).pipe(
          // A person's withdrawal and its task note are never metered.
          Effect.catchTag("CapacityRequired", () => Effect.die("A withdrawal was metered")),
        );
        yield* announce(outcome.messages);
        if ("box" in outcome)
          yield* Thread.announce({ signal, wakes }, outcome.box, outcome.thread);
        return outcome.result;
      }),
      file: fileOf,
      keepFrame: Effect.fn("Reviews.keepFrame")(function* (request, document) {
        const now = yield* Clock.currentTimeMillis;
        const served = yield* fileOf(request);
        if (served.kind !== "file" || !RV.isPage(request.path)) return null;
        if (new TextEncoder().encode(document).length > Files.maxFrameBytes) return null;
        for (const [id, kept] of [...frames.entries()])
          if (now - kept.at > Files.frameMillis) frames.delete(id);
        const id = Encoding.encodeBase64Url(crypto.getRandomValues(new Uint8Array(18)));
        frames.set(id, { reviewId: request.reviewId, path: request.path, html: document, at: now });
        return id;
      }),
      frame: Effect.fn("Reviews.frame")(function* (request, id) {
        const now = yield* Clock.currentTimeMillis;
        const kept = frames.get(id);
        if (
          kept === undefined ||
          kept.reviewId !== request.reviewId ||
          kept.path !== request.path ||
          now - kept.at > Files.frameMillis
        )
          return null;
        const served = yield* fileOf(request);
        return served.kind === "file" ? kept.html : null;
      }),
    });
  }),
);
