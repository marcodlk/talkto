import type { Effect } from "effect";
import type * as M from "@talkto/api/models";
import type * as RV from "@talkto/api/reviews";
import type { StorageUnavailable } from "@talkto/api/errors";
import type * as Model from "./model.js";

type Read<A> = Effect.Effect<A, StorageUnavailable>;

/** Filters of a review list: a status or all, after a (updated_at, id) key, most recent first. */
export interface ListFilter {
  readonly status: RV.Status | null;
  readonly after: { readonly updatedAt: number; readonly id: M.ReviewId } | null;
  readonly limit: number;
}

/**
 * Reviews' tables inside one synchronous transaction (migrations/reviews.sql). Every operation is
 * one or a few local statements; the rules live in reviews/service.ts.
 */
export interface ReviewStore {
  readonly doc: (id: M.ReviewId) => Read<Model.DocRow | null>;
  /** The document a publishing call created, by its grant and request key. */
  readonly docByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.DocRow | null>;
  readonly insertDoc: (row: Model.DocRow) => Read<void>;
  /** Write a document's status, current version, withdrawal and update time. */
  readonly saveDoc: (row: Model.DocRow) => Read<void>;
  readonly list: (filter: ListFilter) => Read<ReadonlyArray<Model.DocRow>>;
  /** Open threads on each document's current version, its outdated threads and its format. */
  readonly counts: (ids: ReadonlyArray<M.ReviewId>) => Read<ReadonlyMap<string, Model.Counts>>;

  readonly version: (docId: M.ReviewId, number: number) => Read<Model.VersionRow | null>;
  /** The version a revising call created, by its grant and request key. */
  readonly versionByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.VersionRow | null>;
  readonly versions: (docId: M.ReviewId) => Read<ReadonlyArray<Model.VersionInfoRow>>;
  readonly insertVersion: (row: Model.VersionRow) => Read<void>;

  /** Every published thread and reply of a document, oldest first. */
  readonly annotations: (docId: M.ReviewId) => Read<ReadonlyArray<Model.AnnotationRow>>;
  readonly annotation: (id: RV.AnnotationId) => Read<Model.AnnotationRow | null>;
  readonly annotationCount: (docId: M.ReviewId) => Read<number>;
  readonly insertAnnotation: (row: Model.AnnotationRow) => Read<void>;
  /** Write a thread's version, anchor, state and resolution. */
  readonly saveThread: (row: Model.AnnotationRow) => Read<void>;

  /** One reviewer's drafts on a document, oldest first. */
  readonly drafts: (
    docId: M.ReviewId,
    authorId: M.ParticipantId,
  ) => Read<ReadonlyArray<Model.DraftRow>>;
  readonly draft: (id: RV.DraftId) => Read<Model.DraftRow | null>;
  readonly draftByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.DraftRow | null>;
  readonly insertDraft: (row: Model.DraftRow) => Read<void>;
  /** Write a draft's body, suggestion and update time. */
  readonly saveDraft: (row: Model.DraftRow) => Read<void>;
  readonly deleteDraft: (id: RV.DraftId) => Read<void>;

  /** Every submission on a document, oldest first. */
  readonly submissions: (docId: M.ReviewId) => Read<ReadonlyArray<Model.SubmissionRow>>;
  readonly submissionByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.SubmissionRow | null>;
  readonly insertSubmission: (row: Model.SubmissionRow) => Read<void>;

  /** The SHA-256 of every file a version of any review holds. */
  readonly referencedFiles: () => Read<ReadonlySet<string>>;

  /** The server's file-address key, or null before the first HTML review is read. */
  readonly fileKey: () => Read<string | null>;
  /** Make the server's file-address key from `fresh`, unless it has one; the key it holds. */
  readonly createFileKey: (fresh: string) => Read<string>;
}
