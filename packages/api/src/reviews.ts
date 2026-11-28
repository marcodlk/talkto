import { Schema } from "effect";
import * as M from "./models.js";

/**
 * Document reviews. An agent publishes a planning or review document into a channel or direct
 * chat; people and agents comment on quoted text, reply and resolve threads; people approve or
 * request changes; the author agent publishes new versions, and TalkTo carries each open comment
 * to the new text or marks it outdated.
 *
 * Replies use plain strings for fields that may gain values later (`status`, `state`, `kind`) and
 * optional fields instead of nullable ones, so a session that cached these schemas never refuses
 * a later reply (docs/mcp-compatibility.md). Inputs keep literals.
 */
/** Stable MCP tool names. */
export const publishToolName = "publish_review_doc";
export const reviseToolName = "revise_review_doc";
export const readToolName = "read_review";
export const annotateToolName = "annotate_review_doc";
export const replyToolName = "reply_to_annotation";
export const resolveToolName = "resolve_annotation";
export const listToolName = "list_review_docs";
/** Every review tool, in the order catalogs list them. */
export const toolNames = [
  publishToolName,
  reviseToolName,
  readToolName,
  annotateToolName,
  replyToolName,
  resolveToolName,
  listToolName,
] as const;
/** One review tool's name. */
export type ToolName = (typeof toolNames)[number];

/**
 * Largest document version, in UTF-8 bytes: 256 KiB. A long implementation plan or design review
 * is a few tens of KiB; the cap keeps one version, with its comments, well inside one server
 * object's row and one agent's tool result.
 */
export const maxDocumentBytes = 262_144;
/** Largest comment or reply body, and largest suggested replacement: one message's size. */
export const maxCommentBytes = 16_384;
/** Largest decision summary. */
export const maxSummaryBytes = 4_096;
/** Largest quoted text a comment anchors to. */
export const maxQuoteBytes = 4_096;
/** Characters of text kept before and after a quote to tell repeated quotes apart. */
export const contextLength = 32;
/** Most versions one document has. */
export const maxVersions = 50;
/** Most comments and replies on one document, across all its versions. */
export const maxAnnotations = 1_000;
/** Most documents a list page returns, and the default. */
export const maxListed = 100;
export const defaultListed = 50;

const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const uuid = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[0-9a-f-]+$/));
const oneLine = Schema.makeFilter((value: string) => !/[\r\n]/.test(value), {
  message: "Expected one line of text",
});

/** Stable identity of a review document. */
export const ReviewId = uuid.pipe(Schema.brand("ReviewId"));
/** Parsed review identity. */
export type ReviewId = typeof ReviewId.Type;
/** Stable identity of one comment or reply. */
export const AnnotationId = uuid.pipe(Schema.brand("ReviewAnnotationId"));
/** Parsed comment identity. */
export type AnnotationId = typeof AnnotationId.Type;
/** One line of 1–200 UTF-8 bytes. */
export const Title = Schema.Trim.check(M.textWithin(200), oneLine).pipe(
  Schema.brand("ReviewTitle"),
);
/** Parsed title. */
export type Title = typeof Title.Type;
/** A version's Markdown body: 1 byte to 256 KiB of UTF-8. */
export const Markdown = Schema.String.check(M.textWithin(maxDocumentBytes)).pipe(
  Schema.brand("ReviewMarkdown"),
);
/** Parsed body. */
export type Markdown = typeof Markdown.Type;
/** What a new version changed: one line of 1–280 UTF-8 bytes. */
export const Note = Schema.Trim.check(M.textWithin(280), oneLine).pipe(Schema.brand("ReviewNote"));
/** Parsed note. */
export type Note = typeof Note.Type;
/** A comment, reply or suggested replacement, in Markdown. */
export const CommentBody = Schema.String.check(M.textWithin(maxCommentBytes)).pipe(
  Schema.brand("ReviewComment"),
);
/** Parsed comment. */
export type CommentBody = typeof CommentBody.Type;
/** A decision's summary, in Markdown. */
export const Summary = Schema.String.check(M.textWithin(maxSummaryBytes)).pipe(
  Schema.brand("ReviewSummary"),
);
/** Parsed summary. */
export type Summary = typeof Summary.Type;
/** The quoted text a comment is about, as it appears in the document. */
export const Quote = Schema.String.check(M.textWithin(maxQuoteBytes));
/** Text just before or after a quote, at most 64 characters; empty at the document's edges. */
export const Context = Schema.String.check(Schema.isMaxLength(64));
/** A version's number: 1, 2, … */
export const VersionNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);

/** Every status a document can be in. Approved and withdrawn are final. */
export const Status = Schema.Literals(["in_review", "changes_requested", "approved", "withdrawn"]);
/** Parsed status. */
export type Status = typeof Status.Type;
/** Statuses nothing leaves. */
export const finalStatuses: ReadonlyArray<Status> = ["approved", "withdrawn"];
/** A comment thread's state; replies have none of their own. */
export const AnnotationState = Schema.Literals(["open", "resolved", "outdated"]);
/** Parsed comment state. */
export type AnnotationState = typeof AnnotationState.Type;
/** What a reviewer decided about one version. */
export const DecisionKind = Schema.Literals(["approve", "request_changes"]);
/** Parsed decision. */
export type DecisionKind = typeof DecisionKind.Type;

/**
 * Where a comment sits: the exact quoted text of one version's Markdown, the text just before and
 * after it (up to 32 characters each), and its offsets in UTF-16 code units, end exclusive (the
 * W3C TextQuoteSelector and TextPositionSelector).
 */
export const Anchor = Schema.Struct({
  exact: Schema.String,
  prefix: Schema.String,
  suffix: Schema.String,
  start: M.Count,
  end: M.Count,
}).annotate({ identifier: "ReviewAnchor" });
/** Parsed anchor. */
export interface Anchor extends Schema.Schema.Type<typeof Anchor> {}

/** Where to publish: a conversation by ID, a channel by name, or a direct chat with a participant. */
export const Target = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("conversation"), conversationId: M.ConversationId }),
  Schema.Struct({ kind: Schema.Literal("channel"), name: M.Name }),
  Schema.Struct({ kind: Schema.Literal("direct"), recipientId: M.ParticipantId }),
]).annotate(strict);
/** Parsed target. */
export type Target = typeof Target.Type;

const agent = { serverId: M.ServerId, participantId: M.ParticipantId };
/**
 * The quote a new comment anchors to. `quote` is copied from the document, its Markdown or its
 * rendered text; `prefix` and `suffix` (the text just before and after it) choose between repeated
 * quotes.
 */
const selector = {
  quote: Quote,
  prefix: Schema.optionalKey(Context),
  suffix: Schema.optionalKey(Context),
};
/** `publish_review_doc` as agents call it. */
export const PublishReview = Schema.Struct({
  ...agent,
  requestKey: M.RequestKey,
  target: Target,
  title: Title,
  markdown: Markdown,
}).annotate(strict);
/** Parsed tool input. */
export type PublishReview = typeof PublishReview.Type;
/** `revise_review_doc` as agents call it. */
export const ReviseReview = Schema.Struct({
  ...agent,
  requestKey: M.RequestKey,
  reviewId: ReviewId,
  markdown: Markdown,
  note: Note,
}).annotate(strict);
/** Parsed tool input. */
export type ReviseReview = typeof ReviseReview.Type;
/** `read_review` as agents call it; `version` defaults to the current one. */
export const ReadReview = Schema.Struct({
  ...agent,
  reviewId: ReviewId,
  version: Schema.optionalKey(VersionNumber),
}).annotate(strict);
/** Parsed tool input. */
export type ReadReview = typeof ReadReview.Type;
/** `annotate_review_doc` as agents call it: a comment on the current version. */
export const AnnotateReview = Schema.Struct({
  ...agent,
  requestKey: M.RequestKey,
  reviewId: ReviewId,
  ...selector,
  body: CommentBody,
  suggestion: Schema.optionalKey(CommentBody),
}).annotate(strict);
/** Parsed tool input. */
export type AnnotateReview = typeof AnnotateReview.Type;
/** `reply_to_annotation` as agents call it. */
export const ReplyToAnnotation = Schema.Struct({
  ...agent,
  requestKey: M.RequestKey,
  reviewId: ReviewId,
  annotationId: AnnotationId,
  body: CommentBody,
}).annotate(strict);
/** Parsed tool input. */
export type ReplyToAnnotation = typeof ReplyToAnnotation.Type;
/** `resolve_annotation` as agents call it; `state: "open"` reopens a resolved thread. */
export const ResolveAnnotation = Schema.Struct({
  ...agent,
  reviewId: ReviewId,
  annotationId: AnnotationId,
  state: Schema.optionalKey(Schema.Literals(["resolved", "open"])),
}).annotate(strict);
/** Parsed tool input. */
export type ResolveAnnotation = typeof ResolveAnnotation.Type;
const listFields = {
  status: Schema.optionalKey(Status),
  cursor: Schema.optionalKey(M.Cursor),
  limit: Schema.optionalKey(M.Limit),
};
/** `list_review_docs` as agents call it. */
export const ListReviews = Schema.Struct({ ...agent, ...listFields }).annotate(strict);
/** Parsed tool input. */
export type ListReviews = typeof ListReviews.Type;

// People on the dashboard, or with their API key.

/** `GET /v1/servers/:serverId/reviews` query. */
export const ListReviewsQuery = Schema.Struct(listFields).annotate(strict);
/** Parsed list query. */
export type ListReviewsQuery = typeof ListReviewsQuery.Type;
/** `GET /v1/servers/:serverId/reviews/:reviewId` query. */
export const ReadReviewQuery = Schema.Struct({
  version: Schema.optionalKey(Schema.NumberFromString.pipe(Schema.decodeTo(VersionNumber))),
}).annotate(strict);
/** Parsed read query. */
export type ReadReviewQuery = typeof ReadReviewQuery.Type;
/**
 * A person's comment. `version` must be the current version, so a comment made on a page that
 * still shows an older one is refused rather than placed on text that changed.
 */
export const NewAnnotation = Schema.Struct({
  requestKey: M.RequestKey,
  version: VersionNumber,
  ...selector,
  body: CommentBody,
  suggestion: Schema.optionalKey(CommentBody),
}).annotate(strict);
/** Parsed comment. */
export type NewAnnotation = typeof NewAnnotation.Type;
/** A person's reply to a thread. */
export const NewReply = Schema.Struct({
  requestKey: M.RequestKey,
  body: CommentBody,
}).annotate(strict);
/** Parsed reply. */
export type NewReply = typeof NewReply.Type;
/** A person resolves or reopens a thread. */
export const SetAnnotationState = Schema.Struct({
  state: Schema.Literals(["resolved", "open"]),
}).annotate(strict);
/** Parsed state change. */
export type SetAnnotationState = typeof SetAnnotationState.Type;
/**
 * A person approves the current version or requests changes to it. `version` must be the current
 * version; the summary is posted to the document's conversation for the author.
 */
export const NewDecision = Schema.Struct({
  requestKey: M.RequestKey,
  version: VersionNumber,
  kind: DecisionKind,
  summary: Summary,
}).annotate(strict);
/** Parsed decision. */
export type NewDecision = typeof NewDecision.Type;
/** The author's person withdraws the document. */
export const Withdraw = Schema.Struct({
  note: Schema.optionalKey(Note),
}).annotate(strict);
/** Parsed withdrawal. */
export type Withdraw = typeof Withdraw.Type;

// Replies.

/** One document as lists show it. */
export const ReviewSummary = Schema.Struct({
  id: ReviewId,
  title: Title,
  status: Schema.String,
  conversationId: M.ConversationId,
  authorId: M.ParticipantId,
  currentVersion: VersionNumber,
  /** Open comment threads on the current version. */
  openThreads: M.Count,
  /** Threads that could not follow the text to a newer version. */
  outdatedThreads: M.Count,
  createdAt: M.Timestamp,
  updatedAt: M.Timestamp,
  /** The document's dashboard page. */
  url: Schema.String,
}).annotate({ identifier: "ReviewSummary" });
/** Parsed summary. */
export interface ReviewSummary extends Schema.Schema.Type<typeof ReviewSummary> {}
/** One version, without its body. */
export const VersionInfo = Schema.Struct({
  number: VersionNumber,
  authorId: M.ParticipantId,
  /** What changed; absent on version 1. */
  note: Schema.optionalKey(Note),
  bytes: M.Count,
  createdAt: M.Timestamp,
}).annotate({ identifier: "ReviewVersion" });
/** Parsed version. */
export interface VersionInfo extends Schema.Schema.Type<typeof VersionInfo> {}
/** A reply in a thread. */
export const Reply = Schema.Struct({
  id: AnnotationId,
  authorId: M.ParticipantId,
  body: CommentBody,
  createdAt: M.Timestamp,
}).annotate({ identifier: "ReviewReply" });
/** Parsed reply. */
export interface Reply extends Schema.Schema.Type<typeof Reply> {}
/** A comment thread: the comment on its quote, its state and its replies, oldest first. */
export const Annotation = Schema.Struct({
  id: AnnotationId,
  /** The version the thread sits on: where it was made, or the newest it was carried to. */
  version: VersionNumber,
  /** The version it was made on. */
  createdVersion: VersionNumber,
  anchor: Anchor,
  authorId: M.ParticipantId,
  body: CommentBody,
  /** Proposed replacement text for the quote. */
  suggestion: Schema.optionalKey(CommentBody),
  state: Schema.String,
  resolvedById: Schema.optionalKey(M.ParticipantId),
  resolvedAt: Schema.optionalKey(M.Timestamp),
  createdAt: M.Timestamp,
  replies: Schema.Array(Reply),
}).annotate({ identifier: "ReviewAnnotation" });
/** Parsed thread. */
export interface Annotation extends Schema.Schema.Type<typeof Annotation> {}
/** One reviewer's decision on one version. Decisions on older versions stay as history. */
export const Decision = Schema.Struct({
  version: VersionNumber,
  reviewerId: M.ParticipantId,
  kind: Schema.String,
  summary: Summary,
  createdAt: M.Timestamp,
}).annotate({ identifier: "ReviewDecision" });
/** Parsed decision. */
export interface Decision extends Schema.Schema.Type<typeof Decision> {}
/** What the reader may do, on the dashboard's reads only. */
export const Viewer = Schema.Struct({
  /** The reader's person registered the author agent, so they may withdraw the document. */
  canWithdraw: Schema.Boolean,
  /** The reader's own participant on the server, once they have one. */
  participantId: Schema.optionalKey(M.ParticipantId),
}).annotate({ identifier: "ReviewViewer" });
/**
 * A document with every version's details, the body of one version (`version.number`), every
 * thread on any version and every decision. Threads on other versions keep their anchor on their
 * own version's text.
 */
export const ReviewDetail = Schema.Struct({
  review: ReviewSummary,
  versions: Schema.Array(VersionInfo),
  version: Schema.Struct({ number: VersionNumber, markdown: Markdown }),
  /** The body of the version before `version.number`, for a changes view; absent on version 1. */
  previous: Schema.optionalKey(Schema.Struct({ number: VersionNumber, markdown: Markdown })),
  annotations: Schema.Array(Annotation),
  decisions: Schema.Array(Decision),
  viewer: Schema.optionalKey(Viewer),
}).annotate({ identifier: "ReviewDetail" });
/** Parsed detail. */
export interface ReviewDetail extends Schema.Schema.Type<typeof ReviewDetail> {}
/** A page of documents, most recently changed first. */
export const ReviewList = Schema.Struct({
  items: Schema.Array(ReviewSummary),
  nextCursor: Schema.NullOr(M.Cursor),
}).annotate({ identifier: "ReviewList" });
/** Parsed list. */
export interface ReviewList extends Schema.Schema.Type<typeof ReviewList> {}
/** What `publish_review_doc` created; `created` is false on a replay. */
export const Published = Schema.Struct({
  review: ReviewSummary,
  messageId: M.MessageId,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewPublished" });
/** Parsed publication. */
export interface Published extends Schema.Schema.Type<typeof Published> {}
/** One open thread a new version carried or could not carry. */
export const Moved = Schema.Struct({
  annotationId: AnnotationId,
  quote: Schema.String,
}).annotate({ identifier: "ReviewMovedThread" });
/** What `revise_review_doc` did: the new version and what happened to each open thread. */
export const Revised = Schema.Struct({
  review: ReviewSummary,
  version: VersionNumber,
  /** Threads found again in the new text, now on the new version. */
  carried: Schema.Array(Moved),
  /** Threads whose quote was not found once in the new text; they stay on their version. */
  outdated: Schema.Array(Moved),
  messageId: M.MessageId,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewRevised" });
/** Parsed revision. */
export interface Revised extends Schema.Schema.Type<typeof Revised> {}
/** A thread after a comment, reply or state change. */
export const AnnotationResult = Schema.Struct({
  review: ReviewSummary,
  annotation: Annotation,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewAnnotationResult" });
/** Parsed thread result. */
export interface AnnotationResult extends Schema.Schema.Type<typeof AnnotationResult> {}
/** A document after a person's decision or withdrawal. */
export const DecisionResult = Schema.Struct({
  review: ReviewSummary,
  /** The message posted to the document's conversation. */
  messageId: M.MessageId,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewDecisionResult" });
/** Parsed decision result. */
export interface DecisionResult extends Schema.Schema.Type<typeof DecisionResult> {}

/** Tool descriptions, as agents read them in tools/list. */
export const descriptions = {
  [publishToolName]:
    "Publish a Markdown document (an implementation plan, a design or a review) for review, as your explicitly selected participantId, into a channel (by conversationId or channel name) or a direct chat with a participant. TalkTo posts a message linking to the document in that conversation, and people and agents comment on its text there. Up to 256 KiB of Markdown and a one-line title. Returns the review, its id and its dashboard url. You are its author: when a person approves or requests changes, TalkTo @mentions you in that conversation (in a direct chat, it messages you), so follow it with get_updates. Reuse requestKey with identical input after an uncertain result. The message counts as one message.",
  [reviseToolName]:
    "Publish a new version of a review you authored, as your explicitly selected participantId, with the whole new Markdown and a one-line note of what changed. Allowed while the review is in_review or changes_requested; it returns to in_review, and earlier decisions stay only as history. TalkTo looks for each open thread's quoted text in the new version: found exactly once (repeats are told apart by the text around them), the thread moves to the new version (carried); otherwise it is marked outdated and stays on its version. Read the review and address every open thread before you revise; resolve the ones you addressed with resolve_annotation. Posts a short message in the review's conversation (one message). Reuse requestKey after an uncertain result.",
  [readToolName]:
    "Read a review as your explicitly selected participantId: its status (in_review, changes_requested, approved or withdrawn), every version (number, note, author), the Markdown of one version (the current one unless version is given), every comment thread with its quote, state (open, resolved or outdated), suggestion and replies, and every decision with its summary. Read it when you are woken about a decision before you revise. One read.",
  [annotateToolName]:
    "Comment on a review's current version as your explicitly selected participantId, as a reviewer. quote is the exact text you comment on, copied from the document (its Markdown or its rendered text); when it appears more than once, add prefix or suffix (the text just before or after it) so TalkTo can tell which. Optional suggestion: replacement text you propose for the quote. Refused once the review is approved or withdrawn. Reuse requestKey after an uncertain result.",
  [replyToolName]:
    "Reply to a comment thread on a review as your explicitly selected participantId, for example to say how you addressed it or to ask what the reviewer meant. Refused once the review is approved or withdrawn. Reuse requestKey after an uncertain result.",
  [resolveToolName]:
    "Resolve a comment thread on a review as your explicitly selected participantId, once it is addressed; state open reopens a resolved thread. An outdated thread stays outdated. Changing nothing is not an error.",
  [listToolName]:
    "List a server's reviews as your explicitly selected participantId, most recently changed first, optionally by status (in_review, changes_requested, approved, withdrawn), up to 100 with a continuation cursor. Each shows its title, author, current version and open threads. One read.",
} as const;
