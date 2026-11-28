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
  id: M.ReviewId,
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

/** One file of an HTML version as its manifest records it; `sha256` names its object. */
export const ManifestFile = Schema.Struct({
  path: RV.FilePath,
  type: Schema.String,
  bytes: M.Count,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
/** Parsed manifest file. */
export interface ManifestFile extends Schema.Schema.Type<typeof ManifestFile> {}
/** An HTML version's files: the page it opens on and every file, in the order they were sent. */
export const Manifest = Schema.Struct({
  entry: RV.FilePath,
  files: Schema.Array(ManifestFile),
});
/** Parsed manifest. */
export interface Manifest extends Schema.Schema.Type<typeof Manifest> {}

/** A version's body: Markdown, or the manifest of its files. */
export type Content =
  | { readonly kind: "markdown"; readonly markdown: RV.Markdown }
  | { readonly kind: "site"; readonly manifest: Manifest };
/** One version with its body. */
export interface VersionRow {
  readonly docId: M.ReviewId;
  readonly number: number;
  readonly content: Content;
  readonly bytes: number;
  readonly authorId: M.ParticipantId;
  readonly note: RV.Note | null;
  readonly grantId: M.GrantId | null;
  readonly requestKey: M.RequestKey | null;
  readonly inputHash: string | null;
  readonly messageId: M.MessageId;
  readonly createdAt: number;
}

/** One version without its body: its format and size instead. */
export const VersionInfoRow = Schema.Struct({
  number: RV.VersionNumber,
  format: Schema.Literals(["markdown", "site"]),
  authorId: M.ParticipantId,
  note: nullable(RV.Note),
  bytes: M.Count,
  createdAt: M.Count,
});
/** Parsed version details. */
export interface VersionInfoRow extends Schema.Schema.Type<typeof VersionInfoRow> {}

/**
 * A comment on an element or a picture's region as stored: with the SHA-256 of the file it showed
 * when it was made (its picture, or else its page), which decides whether it carries to a new
 * version (anchors.ts `reanchorElement`). Readers never see the hash.
 */
export interface ElementAnchor extends RV.ElementAnchor {
  readonly sha256: string;
}
export interface RegionAnchor extends RV.RegionAnchor {
  readonly sha256: string;
}
/** Where a stored comment sits: on text, on an element, or on a region of a picture. */
export type Anchor = RV.TextAnchor | ElementAnchor | RegionAnchor;
/** An anchor as readers see it. */
export const anchorOut = (anchor: Anchor): RV.Anchor => {
  switch (anchor.kind) {
    case "text":
      return anchor;
    case "element":
      return { kind: "element", exact: anchor.exact, element: anchor.element };
    case "region":
      return { kind: "region", exact: anchor.exact, element: anchor.element, box: anchor.box };
  }
};

/** Where a comment sits: its anchor and, on an HTML version, its page and the viewer's record. */
export interface Place {
  readonly anchor: Anchor;
  readonly page: RV.FilePath | null;
  readonly htmlAnchor: RV.HtmlAnchor | null;
}
/** A thread's anchor and state; null on a reply. */
export interface Thread extends Place {
  readonly version: number;
  readonly createdVersion: number;
  readonly state: RV.AnnotationState;
  readonly suggestion: RV.CommentBody | null;
  readonly resolvedBy: M.ParticipantId | null;
  readonly resolvedAt: number | null;
}
/** One published comment thread or reply. */
export interface AnnotationRow {
  readonly id: RV.AnnotationId;
  readonly docId: M.ReviewId;
  /** The thread a reply belongs to; null on a thread. */
  readonly parentId: RV.AnnotationId | null;
  readonly submissionId: RV.SubmissionId;
  readonly thread: Thread | null;
  readonly body: RV.CommentBody;
  readonly authorId: M.ParticipantId;
  readonly createdAt: number;
}

/** What a draft is: a comment on a quote of the version it was written on, or a reply. */
export type DraftTarget =
  | ({ readonly kind: "comment"; readonly version: number } & Place)
  | { readonly kind: "reply"; readonly threadId: RV.AnnotationId };
/** One unsubmitted draft; only its author reads it. */
export interface DraftRow {
  readonly id: RV.DraftId;
  readonly docId: M.ReviewId;
  readonly authorId: M.ParticipantId;
  readonly target: DraftTarget;
  readonly body: RV.CommentBody;
  readonly suggestion: RV.CommentBody | null;
  readonly grantId: M.GrantId;
  readonly requestKey: M.RequestKey;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** One submitted review. */
export const SubmissionRow = Schema.Struct({
  id: RV.SubmissionId,
  docId: M.ReviewId,
  version: RV.VersionNumber,
  reviewerId: M.ParticipantId,
  kind: RV.SubmissionKind,
  summary: nullable(RV.Summary),
  comments: M.Count,
  replies: M.Count,
  messageId: M.MessageId,
  grantId: M.GrantId,
  requestKey: M.RequestKey,
  inputHash: Schema.String,
  createdAt: M.Count,
});
/** Parsed submission row. */
export interface SubmissionRow extends Schema.Schema.Type<typeof SubmissionRow> {}

/** Thread counts a list row shows, and the current version's format. */
export interface Counts {
  readonly open: number;
  readonly outdated: number;
  readonly format: "markdown" | "site";
}

/**
 * The dashboard page of one review. It goes to agents, so it cannot know whether the person who
 * opens it is a guest or a member of the organization: the shared path serves guests, and the web
 * app sends a member on to the organization's route, as for a task (board/model.ts `taskUrl`).
 */
export const reviewUrl = (origin: string, serverId: M.ServerId, id: M.ReviewId) =>
  `${origin}/app/shared/${serverId}/reviews/${id}`;

/** Epoch milliseconds to the ISO timestamp replies carry. */
export const iso = (ms: number): M.Timestamp =>
  M.Timestamp.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
