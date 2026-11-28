import { Effect, Schema } from "effect";
import * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";
import * as Model from "../reviews/model.js";
import type * as Store from "../reviews/store.js";
import type { Helpers } from "./board.js";

const docColumns = `id, conversation_id AS conversationId, title, author_participant_id AS authorId,
 status, current_version AS currentVersion, created_by_grant_id AS grantId,
 request_key AS requestKey, input_hash AS inputHash, message_id AS messageId,
 withdrawn_by_participant_id AS withdrawnBy, withdrawn_at AS withdrawnAt,
 withdrawn_message_id AS withdrawnMessageId, created_at AS createdAt, updated_at AS updatedAt`;
const versionColumns = `doc_id AS docId, number, markdown, author_participant_id AS authorId, note,
 created_by_grant_id AS grantId, request_key AS requestKey, input_hash AS inputHash,
 message_id AS messageId, created_at AS createdAt`;
const annotationColumns = `id, doc_id AS docId, parent_id AS parentId, version,
 created_version AS createdVersion, exact, prefix, suffix, start_offset AS start,
 end_offset AS end, body, suggestion, author_participant_id AS authorId, state,
 resolved_by_participant_id AS resolvedBy, resolved_at AS resolvedAt,
 created_by_grant_id AS grantId, request_key AS requestKey, created_at AS createdAt`;
const decisionColumns = `id, doc_id AS docId, version, reviewer_participant_id AS reviewerId, kind,
 summary, message_id AS messageId, created_by_grant_id AS grantId, request_key AS requestKey,
 created_at AS createdAt`;

const nullable = <S extends Schema.Top>(schema: S) => Schema.NullOr(schema);
const annotationRow = Schema.Struct({
  id: RV.AnnotationId,
  docId: RV.ReviewId,
  parentId: nullable(RV.AnnotationId),
  version: nullable(RV.VersionNumber),
  createdVersion: nullable(RV.VersionNumber),
  exact: nullable(Schema.String),
  prefix: nullable(Schema.String),
  suffix: nullable(Schema.String),
  start: nullable(M.Count),
  end: nullable(M.Count),
  body: RV.CommentBody,
  suggestion: nullable(RV.CommentBody),
  authorId: M.ParticipantId,
  state: nullable(RV.AnnotationState),
  resolvedBy: nullable(M.ParticipantId),
  resolvedAt: nullable(M.Count),
  grantId: M.GrantId,
  requestKey: M.RequestKey,
  createdAt: M.Count,
});
type StoredAnnotation = typeof annotationRow.Type;
/** A stored row as the model's thread or reply; the table's checks keep thread columns together. */
const toAnnotation = (row: StoredAnnotation): Model.AnnotationRow => ({
  id: row.id,
  docId: row.docId,
  parentId: row.parentId,
  thread:
    row.parentId === null &&
    row.version !== null &&
    row.createdVersion !== null &&
    row.exact !== null &&
    row.prefix !== null &&
    row.suffix !== null &&
    row.start !== null &&
    row.end !== null &&
    row.state !== null
      ? {
          version: row.version,
          createdVersion: row.createdVersion,
          anchor: {
            exact: row.exact,
            prefix: row.prefix,
            suffix: row.suffix,
            start: row.start,
            end: row.end,
          },
          state: row.state,
          suggestion: row.suggestion,
          resolvedBy: row.resolvedBy,
          resolvedAt: row.resolvedAt,
        }
      : null,
  body: row.body,
  authorId: row.authorId,
  grantId: row.grantId,
  requestKey: row.requestKey,
  createdAt: row.createdAt,
});
const countRow = Schema.Struct({ docId: RV.ReviewId, open: M.Count, outdated: M.Count });

/** Reviews' tables in the SQLite session (storage/sqlite.ts). */
export const make = ({
  execute,
  all,
  one,
}: Omit<Helpers, "allocateSequence">): Store.ReviewStore => {
  const run = (query: string, bindings: ReadonlyArray<SqlStorageValue>) =>
    execute(query, bindings).pipe(Effect.asVoid);
  return {
    doc: (id) => one(Model.DocRow, `SELECT ${docColumns} FROM review_docs WHERE id=?`, [id]),
    docByRequest: (grantId, requestKey) =>
      one(
        Model.DocRow,
        `SELECT ${docColumns} FROM review_docs WHERE created_by_grant_id=? AND request_key=?`,
        [grantId, requestKey],
      ),
    insertDoc: (row) =>
      run(
        `INSERT INTO review_docs(id,conversation_id,title,author_participant_id,status,
         current_version,created_by_grant_id,request_key,input_hash,message_id,
         withdrawn_by_participant_id,withdrawn_at,withdrawn_message_id,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          row.id,
          row.conversationId,
          row.title,
          row.authorId,
          row.status,
          row.currentVersion,
          row.grantId,
          row.requestKey,
          row.inputHash,
          row.messageId,
          row.withdrawnBy,
          row.withdrawnAt,
          row.withdrawnMessageId,
          row.createdAt,
          row.updatedAt,
        ],
      ),
    saveDoc: (row) =>
      run(
        `UPDATE review_docs SET status=?, current_version=?, withdrawn_by_participant_id=?,
         withdrawn_at=?, withdrawn_message_id=?, updated_at=? WHERE id=?`,
        [
          row.status,
          row.currentVersion,
          row.withdrawnBy,
          row.withdrawnAt,
          row.withdrawnMessageId,
          row.updatedAt,
          row.id,
        ],
      ),
    list: (filter) => {
      const where: string[] = [];
      const bindings: SqlStorageValue[] = [];
      if (filter.status !== null) {
        where.push("status=?");
        bindings.push(filter.status);
      }
      if (filter.after !== null) {
        where.push("(updated_at<? OR (updated_at=? AND id<?))");
        bindings.push(filter.after.updatedAt, filter.after.updatedAt, filter.after.id);
      }
      return all(
        Model.DocRow,
        `SELECT ${docColumns} FROM review_docs ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
         ORDER BY updated_at DESC, id DESC LIMIT ?`,
        [...bindings, filter.limit],
      );
    },
    counts: (ids) =>
      ids.length === 0
        ? Effect.succeed(new Map())
        : all(
            countRow,
            `SELECT d.id AS docId,
             (SELECT COUNT(*) FROM review_annotations a WHERE a.doc_id=d.id AND a.parent_id IS NULL
               AND a.state='open' AND a.version=d.current_version) AS open,
             (SELECT COUNT(*) FROM review_annotations a WHERE a.doc_id=d.id AND a.parent_id IS NULL
               AND a.state='outdated') AS outdated
             FROM review_docs d WHERE d.id IN (SELECT value FROM json_each(?))`,
            [JSON.stringify(ids)],
          ).pipe(
            Effect.map(
              (rows) =>
                new Map(rows.map((row) => [row.docId, { open: row.open, outdated: row.outdated }])),
            ),
          ),
    version: (docId, number) =>
      one(
        Model.VersionRow,
        `SELECT ${versionColumns} FROM review_versions WHERE doc_id=? AND number=?`,
        [docId, number],
      ),
    versionByRequest: (grantId, requestKey) =>
      one(
        Model.VersionRow,
        `SELECT ${versionColumns} FROM review_versions WHERE created_by_grant_id=? AND request_key=?`,
        [grantId, requestKey],
      ),
    versions: (docId) =>
      all(
        Model.VersionInfoRow,
        `SELECT number, author_participant_id AS authorId, note,
         length(CAST(markdown AS BLOB)) AS bytes, created_at AS createdAt
         FROM review_versions WHERE doc_id=? ORDER BY number`,
        [docId],
      ),
    insertVersion: (row) =>
      run(
        `INSERT INTO review_versions(doc_id,number,markdown,author_participant_id,note,
         created_by_grant_id,request_key,input_hash,message_id,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [
          row.docId,
          row.number,
          row.markdown,
          row.authorId,
          row.note,
          row.grantId,
          row.requestKey,
          row.inputHash,
          row.messageId,
          row.createdAt,
        ],
      ),
    annotations: (docId) =>
      all(
        annotationRow,
        `SELECT ${annotationColumns} FROM review_annotations WHERE doc_id=?
         ORDER BY created_at, rowid`,
        [docId],
      ).pipe(Effect.map((rows) => rows.map(toAnnotation))),
    annotation: (id) =>
      one(annotationRow, `SELECT ${annotationColumns} FROM review_annotations WHERE id=?`, [
        id,
      ]).pipe(Effect.map((row) => (row === null ? null : toAnnotation(row)))),
    annotationByRequest: (grantId, requestKey) =>
      one(
        annotationRow,
        `SELECT ${annotationColumns} FROM review_annotations
         WHERE created_by_grant_id=? AND request_key=?`,
        [grantId, requestKey],
      ).pipe(Effect.map((row) => (row === null ? null : toAnnotation(row)))),
    annotationCount: (docId) =>
      one(
        Schema.Struct({ count: M.Count }),
        "SELECT COUNT(*) AS count FROM review_annotations WHERE doc_id=?",
        [docId],
      ).pipe(Effect.map((row) => row?.count ?? 0)),
    insertAnnotation: (row) =>
      run(
        `INSERT INTO review_annotations(id,doc_id,parent_id,version,created_version,exact,prefix,
         suffix,start_offset,end_offset,body,suggestion,author_participant_id,state,
         resolved_by_participant_id,resolved_at,created_by_grant_id,request_key,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          row.id,
          row.docId,
          row.parentId,
          row.thread?.version ?? null,
          row.thread?.createdVersion ?? null,
          row.thread?.anchor.exact ?? null,
          row.thread?.anchor.prefix ?? null,
          row.thread?.anchor.suffix ?? null,
          row.thread?.anchor.start ?? null,
          row.thread?.anchor.end ?? null,
          row.body,
          row.thread?.suggestion ?? null,
          row.authorId,
          row.thread?.state ?? null,
          row.thread?.resolvedBy ?? null,
          row.thread?.resolvedAt ?? null,
          row.grantId,
          row.requestKey,
          row.createdAt,
        ],
      ),
    saveThread: (row) =>
      row.thread === null
        ? Effect.die("Only a thread has a state")
        : run(
            `UPDATE review_annotations SET version=?, exact=?, prefix=?, suffix=?, start_offset=?,
             end_offset=?, state=?, resolved_by_participant_id=?, resolved_at=?
             WHERE id=? AND parent_id IS NULL`,
            [
              row.thread.version,
              row.thread.anchor.exact,
              row.thread.anchor.prefix,
              row.thread.anchor.suffix,
              row.thread.anchor.start,
              row.thread.anchor.end,
              row.thread.state,
              row.thread.resolvedBy,
              row.thread.resolvedAt,
              row.id,
            ],
          ),
    decisions: (docId) =>
      all(
        Model.DecisionRow,
        `SELECT ${decisionColumns} FROM review_decisions WHERE doc_id=? ORDER BY created_at, rowid`,
        [docId],
      ),
    decisionByRequest: (grantId, requestKey) =>
      one(
        Model.DecisionRow,
        `SELECT ${decisionColumns} FROM review_decisions WHERE created_by_grant_id=? AND request_key=?`,
        [grantId, requestKey],
      ),
    insertDecision: (row) =>
      run(
        `INSERT INTO review_decisions(id,doc_id,version,reviewer_participant_id,kind,summary,
         message_id,created_by_grant_id,request_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [
          row.id,
          row.docId,
          row.version,
          row.reviewerId,
          row.kind,
          row.summary,
          row.messageId,
          row.grantId,
          row.requestKey,
          row.createdAt,
        ],
      ),
  };
};
