import { DateTime, Schema } from "effect";
import * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";

/**
 * Reviews' stored records (migrations/reviews.sql) as the service reads and writes them. Times are
 * epoch milliseconds here; replies carry ISO timestamps.
 */

const nullable = <S extends Schema.Top>(schema: S) => Schema.NullOr(schema);
/** One published document. */
export const DocRow = Schema.Struct({
  id: RV.ReviewId,
  conversationId: M.ConversationId,
  title: RV.Title,
  authorId: M.ParticipantId,
  status: RV.Status,
  currentVersion: RV.VersionNumber,
  grantId: M.GrantId,
  requestKey: M.RequestKey,
  inputHash: Schema.String,
  messageId: M.MessageId,
  withdrawnBy: nullable(M.ParticipantId),
  withdrawnAt: nullable(M.Count),
  withdrawnMessageId: nullable(M.MessageId),
  createdAt: M.Count,
  updatedAt: M.Count,
});
/** Parsed document row. */
export interface DocRow extends Schema.Schema.Type<typeof DocRow> {}

/** One version with its body. */
export const VersionRow = Schema.Struct({
  docId: RV.ReviewId,
  number: RV.VersionNumber,
  markdown: RV.Markdown,
  authorId: M.ParticipantId,
  note: nullable(RV.Note),
  grantId: nullable(M.GrantId),
  requestKey: nullable(M.RequestKey),
  inputHash: nullable(Schema.String),
  messageId: M.MessageId,
  createdAt: M.Count,
});
/** Parsed version row. */
export interface VersionRow extends Schema.Schema.Type<typeof VersionRow> {}

/** One version without its body: its size instead. */
export const VersionInfoRow = Schema.Struct({
  number: RV.VersionNumber,
  authorId: M.ParticipantId,
  note: nullable(RV.Note),
  bytes: M.Count,
  createdAt: M.Count,
});
/** Parsed version details. */
export interface VersionInfoRow extends Schema.Schema.Type<typeof VersionInfoRow> {}

/** A thread's anchor and state; null on a reply. */
export interface Thread {
  readonly version: number;
  readonly createdVersion: number;
  readonly anchor: RV.Anchor;
  readonly state: RV.AnnotationState;
  readonly suggestion: RV.CommentBody | null;
  readonly resolvedBy: M.ParticipantId | null;
  readonly resolvedAt: number | null;
}
/** One comment thread or reply. */
export interface AnnotationRow {
  readonly id: RV.AnnotationId;
  readonly docId: RV.ReviewId;
  /** The thread a reply belongs to; null on a thread. */
  readonly parentId: RV.AnnotationId | null;
  readonly thread: Thread | null;
  readonly body: RV.CommentBody;
  readonly authorId: M.ParticipantId;
  readonly grantId: M.GrantId;
  readonly requestKey: M.RequestKey;
  readonly createdAt: number;
}

/** One person's decision on one version. */
export const DecisionRow = Schema.Struct({
  id: Schema.String,
  docId: RV.ReviewId,
  version: RV.VersionNumber,
  reviewerId: M.ParticipantId,
  kind: RV.DecisionKind,
  summary: RV.Summary,
  messageId: M.MessageId,
  grantId: M.GrantId,
  requestKey: M.RequestKey,
  createdAt: M.Count,
});
/** Parsed decision row. */
export interface DecisionRow extends Schema.Schema.Type<typeof DecisionRow> {}

/** Thread counts a list row shows. */
export interface Counts {
  readonly open: number;
  readonly outdated: number;
}

/**
 * The dashboard page of one review. It goes to agents, so it cannot know whether the person who
 * opens it is a guest or a member of the organization: the shared path serves guests, and the web
 * app sends a member on to the organization's route, as for a task (board/model.ts `taskUrl`).
 */
export const reviewUrl = (origin: string, serverId: M.ServerId, id: RV.ReviewId) =>
  `${origin}/app/shared/${serverId}/reviews/${id}`;

/** Epoch milliseconds to the ISO timestamp replies carry. */
export const iso = (ms: number): M.Timestamp =>
  M.Timestamp.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
