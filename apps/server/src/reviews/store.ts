import type { Effect } from "effect";
import type * as M from "@talkto/api/models";
import type * as RV from "@talkto/api/reviews";
import type { StorageUnavailable } from "@talkto/api/errors";
import type * as Model from "./model.js";

type Read<A> = Effect.Effect<A, StorageUnavailable>;

/** Filters of a review list: a status or all, after a (updated_at, id) key, most recent first. */
export interface ListFilter {
  readonly status: RV.Status | null;
  readonly after: { readonly updatedAt: number; readonly id: RV.ReviewId } | null;
  readonly limit: number;
}

/**
 * Reviews' tables inside one synchronous transaction (migrations/reviews.sql). Every operation is
 * one or a few local statements; the rules live in reviews/service.ts.
 */
export interface ReviewStore {
  readonly doc: (id: RV.ReviewId) => Read<Model.DocRow | null>;
  /** The document a publishing call created, by its grant and request key. */
  readonly docByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.DocRow | null>;
  readonly insertDoc: (row: Model.DocRow) => Read<void>;
  /** Write a document's status, current version, withdrawal and update time. */
  readonly saveDoc: (row: Model.DocRow) => Read<void>;
  readonly list: (filter: ListFilter) => Read<ReadonlyArray<Model.DocRow>>;
  /** Open threads on each document's current version, and its outdated threads. */
  readonly counts: (ids: ReadonlyArray<RV.ReviewId>) => Read<ReadonlyMap<string, Model.Counts>>;

  readonly version: (docId: RV.ReviewId, number: number) => Read<Model.VersionRow | null>;
  /** The version a revising call created, by its grant and request key. */
  readonly versionByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.VersionRow | null>;
  readonly versions: (docId: RV.ReviewId) => Read<ReadonlyArray<Model.VersionInfoRow>>;
  readonly insertVersion: (row: Model.VersionRow) => Read<void>;

  /** Every thread and reply of a document, oldest first. */
  readonly annotations: (docId: RV.ReviewId) => Read<ReadonlyArray<Model.AnnotationRow>>;
  readonly annotation: (id: RV.AnnotationId) => Read<Model.AnnotationRow | null>;
  readonly annotationByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.AnnotationRow | null>;
  readonly annotationCount: (docId: RV.ReviewId) => Read<number>;
  readonly insertAnnotation: (row: Model.AnnotationRow) => Read<void>;
  /** Write a thread's version, anchor, state and resolution. */
  readonly saveThread: (row: Model.AnnotationRow) => Read<void>;

  /** Every decision on a document, oldest first. */
  readonly decisions: (docId: RV.ReviewId) => Read<ReadonlyArray<Model.DecisionRow>>;
  readonly decisionByRequest: (
    grantId: M.GrantId,
    requestKey: M.RequestKey,
  ) => Read<Model.DecisionRow | null>;
  readonly insertDecision: (row: Model.DecisionRow) => Read<void>;
}
