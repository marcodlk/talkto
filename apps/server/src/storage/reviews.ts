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
const versionColumns = `doc_id AS docId, number, markdown, site, bytes,
 author_participant_id AS authorId, note, created_by_grant_id AS grantId,
 request_key AS requestKey, input_hash AS inputHash, message_id AS messageId,
 created_at AS createdAt`;
const placeColumns = `page, exact, prefix, suffix, start_offset AS start, end_offset AS end,
 html_anchor AS htmlAnchor, target`;
const annotationColumns = `id, doc_id AS docId, parent_id AS parentId,
 submission_id AS submissionId, version, created_version AS createdVersion, ${placeColumns}, body,
 suggestion, author_participant_id AS authorId, state, resolved_by_participant_id AS resolvedBy,
 resolved_at AS resolvedAt, created_at AS createdAt`;
const draftColumns = `id, doc_id AS docId, author_participant_id AS authorId, parent_id AS parentId,
 version, ${placeColumns}, body, suggestion, created_by_grant_id AS grantId,
 request_key AS requestKey, created_at AS createdAt, updated_at AS updatedAt`;
const submissionColumns = `id, doc_id AS docId, version, reviewer_participant_id AS reviewerId,
 kind, summary, comments, replies, message_id AS messageId, created_by_grant_id AS grantId,
 request_key AS requestKey, input_hash AS inputHash, created_at AS createdAt`;

const nullable = <S extends Schema.Top>(schema: S) => Schema.NullOr(schema);
const versionRow = Schema.Struct({
  docId: M.ReviewId,
  number: RV.VersionNumber,
  markdown: nullable(RV.Markdown),
  site: nullable(Schema.fromJsonString(Model.Manifest)),
  bytes: M.Count,
  authorId: M.ParticipantId,
  note: nullable(RV.Note),
  grantId: nullable(M.GrantId),
  requestKey: nullable(M.RequestKey),
  inputHash: nullable(Schema.String),
  messageId: M.MessageId,
  createdAt: M.Count,
});
/** A stored version; the table's check keeps exactly one of its Markdown and its manifest. */
const toVersion = ({ markdown, site, ...row }: typeof versionRow.Type): Model.VersionRow | null =>
  markdown !== null
    ? { ...row, content: { kind: "markdown", markdown } }
    : site !== null
      ? { ...row, content: { kind: "site", manifest: site } }
      : null;
/** An element or region comment's own fields, as JSON in `target`; NULL on a comment on text. */
const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const StoredTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("element"), element: RV.PageElement, sha256 }),
  Schema.Struct({
    kind: Schema.Literal("region"),
    element: RV.PageElement,
    box: RV.ImageBox,
    sha256,
  }),
]);
const place = {
  page: nullable(RV.FilePath),
  exact: nullable(Schema.String),
  prefix: nullable(Schema.String),
  suffix: nullable(Schema.String),
  start: nullable(M.Count),
  end: nullable(M.Count),
  htmlAnchor: nullable(RV.HtmlAnchor),
  target: nullable(Schema.fromJsonString(StoredTarget)),
};
type StoredPlace = { readonly [K in keyof typeof place]: (typeof place)[K]["Type"] };
/** A stored place, when its quote columns are all set; the tables' checks keep them together. */
const placeOf = (row: StoredPlace): Model.Place | null =>
  row.exact !== null &&
  row.prefix !== null &&
  row.suffix !== null &&
  row.start !== null &&
  row.end !== null
    ? {
        anchor:
          row.target === null
            ? {
                kind: "text",
                exact: row.exact,
                prefix: row.prefix,
                suffix: row.suffix,
                start: row.start,
                end: row.end,
              }
            : { ...row.target, exact: row.exact },
        page: row.page,
        htmlAnchor: row.htmlAnchor,
      }
    : null;
const encodeTarget = Schema.encodeSync(Schema.fromJsonString(StoredTarget));
/** The quote columns and `target` of an anchor: an element or region keeps empty context. */
const anchorBindings = (anchor: Model.Anchor): ReadonlyArray<SqlStorageValue> =>
  anchor.kind === "text"
    ? [anchor.exact, anchor.prefix, anchor.suffix, anchor.start, anchor.end, null]
    : [
        anchor.exact,
        "",
        "",
        0,
        0,
        encodeTarget(
          anchor.kind === "element"
            ? { kind: "element", element: anchor.element, sha256: anchor.sha256 }
            : { kind: "region", element: anchor.element, box: anchor.box, sha256: anchor.sha256 },
        ),
      ];
const placeBindings = (value: Model.Place | null): ReadonlyArray<SqlStorageValue> => {
  const [exact, prefix, suffix, start, end, target] =
    value === null ? [null, null, null, null, null, null] : anchorBindings(value.anchor);
  return [
    value?.page ?? null,
    exact ?? null,
    prefix ?? null,
    suffix ?? null,
    start ?? null,
    end ?? null,
    value?.htmlAnchor ?? null,
    target ?? null,
  ];
};

const annotationRow = Schema.Struct({
  id: RV.AnnotationId,
  docId: M.ReviewId,
  parentId: nullable(RV.AnnotationId),
  submissionId: RV.SubmissionId,
  version: nullable(RV.VersionNumber),
  createdVersion: nullable(RV.VersionNumber),
  ...place,
  body: RV.CommentBody,
  suggestion: nullable(RV.CommentBody),
  authorId: M.ParticipantId,
  state: nullable(RV.AnnotationState),
  resolvedBy: nullable(M.ParticipantId),
  resolvedAt: nullable(M.Count),
  createdAt: M.Count,
});
const toAnnotation = (row: typeof annotationRow.Type): Model.AnnotationRow => {
  const at = placeOf(row);
  return {
    id: row.id,
    docId: row.docId,
    parentId: row.parentId,
    submissionId: row.submissionId,
    thread:
      row.parentId === null &&
      at !== null &&
      row.version !== null &&
      row.createdVersion !== null &&
      row.state !== null
        ? {
            ...at,
            version: row.version,
            createdVersion: row.createdVersion,
            state: row.state,
            suggestion: row.suggestion,
            resolvedBy: row.resolvedBy,
            resolvedAt: row.resolvedAt,
          }
        : null,
    body: row.body,
    authorId: row.authorId,
    createdAt: row.createdAt,
  };
};
const draftRow = Schema.Struct({
  id: RV.DraftId,
  docId: M.ReviewId,
  authorId: M.ParticipantId,
  parentId: nullable(RV.AnnotationId),
  version: nullable(RV.VersionNumber),
  ...place,
  body: RV.CommentBody,
  suggestion: nullable(RV.CommentBody),
  grantId: M.GrantId,
  requestKey: M.RequestKey,
  createdAt: M.Count,
  updatedAt: M.Count,
});
const toDraft = (row: typeof draftRow.Type): Model.DraftRow | null => {
  const at = placeOf(row);
  const target: Model.DraftTarget | null =
    row.parentId !== null
      ? { kind: "reply", threadId: row.parentId }
      : at !== null && row.version !== null
        ? { kind: "comment", version: row.version, ...at }
        : null;
  return target === null
    ? null
    : {
        id: row.id,
        docId: row.docId,
        authorId: row.authorId,
        target,
        body: row.body,
        suggestion: row.suggestion,
        grantId: row.grantId,
        requestKey: row.requestKey,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
};
const countRow = Schema.Struct({
  docId: M.ReviewId,
  open: M.Count,
  outdated: M.Count,
  site: M.Count,
});

/** Reviews' tables in the SQLite session (storage/sqlite.ts). */
export const make = ({
  execute,
  all,
  one,
}: Omit<Helpers, "allocateSequence">): Store.ReviewStore => {
  const run = (query: string, bindings: ReadonlyArray<SqlStorageValue>) =>
    execute(query, bindings).pipe(Effect.asVoid);
  const oneVersion = (query: string, bindings: ReadonlyArray<SqlStorageValue>) =>
    one(versionRow, query, bindings).pipe(
      Effect.map((row) => (row === null ? null : toVersion(row))),
    );
  const secret = () =>
    one(
      Schema.Struct({ secret: Schema.String }),
      "SELECT secret FROM review_keys WHERE singleton=1",
    ).pipe(Effect.map((row) => row?.secret ?? null));
  const oneDraft = (query: string, bindings: ReadonlyArray<SqlStorageValue>) =>
    one(draftRow, query, bindings).pipe(Effect.map((row) => (row === null ? null : toDraft(row))));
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
        where.push("(created_at<? OR (created_at=? AND id<?))");
        bindings.push(filter.after.createdAt, filter.after.createdAt, filter.after.id);
      }
      return all(
        Model.DocRow,
        `SELECT ${docColumns} FROM review_docs ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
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
               AND a.state='outdated') AS outdated,
             (SELECT COUNT(*) FROM review_versions v WHERE v.doc_id=d.id
               AND v.number=d.current_version AND v.site IS NOT NULL) AS site
             FROM review_docs d WHERE d.id IN (SELECT value FROM json_each(?))`,
            [JSON.stringify(ids)],
          ).pipe(
            Effect.map(
              (rows) =>
                new Map(
                  rows.map((row) => [
                    row.docId,
                    {
                      open: row.open,
                      outdated: row.outdated,
                      format: row.site > 0 ? ("site" as const) : ("markdown" as const),
                    },
                  ]),
                ),
            ),
          ),
    version: (docId, number) =>
      oneVersion(`SELECT ${versionColumns} FROM review_versions WHERE doc_id=? AND number=?`, [
        docId,
        number,
      ]),
    versionByRequest: (grantId, requestKey) =>
      oneVersion(
        `SELECT ${versionColumns} FROM review_versions WHERE created_by_grant_id=? AND request_key=?`,
        [grantId, requestKey],
      ),
    versions: (docId) =>
      all(
        Model.VersionInfoRow,
        `SELECT number, CASE WHEN site IS NULL THEN 'markdown' ELSE 'site' END AS format,
         author_participant_id AS authorId, note, bytes, created_at AS createdAt
         FROM review_versions WHERE doc_id=? ORDER BY number`,
        [docId],
      ),
    insertVersion: (row) =>
      run(
        `INSERT INTO review_versions(doc_id,number,markdown,site,bytes,author_participant_id,note,
         created_by_grant_id,request_key,input_hash,message_id,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          row.docId,
          row.number,
          row.content.kind === "markdown" ? row.content.markdown : null,
          row.content.kind === "site" ? JSON.stringify(row.content.manifest) : null,
          row.bytes,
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
    annotationCount: (docId) =>
      one(
        Schema.Struct({ count: M.Count }),
        "SELECT COUNT(*) AS count FROM review_annotations WHERE doc_id=?",
        [docId],
      ).pipe(Effect.map((row) => row?.count ?? 0)),
    insertAnnotation: (row) =>
      run(
        `INSERT INTO review_annotations(id,doc_id,parent_id,submission_id,version,created_version,
         page,exact,prefix,suffix,start_offset,end_offset,html_anchor,target,body,suggestion,
         author_participant_id,state,resolved_by_participant_id,resolved_at,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          row.id,
          row.docId,
          row.parentId,
          row.submissionId,
          row.thread?.version ?? null,
          row.thread?.createdVersion ?? null,
          ...placeBindings(row.thread),
          row.body,
          row.thread?.suggestion ?? null,
          row.authorId,
          row.thread?.state ?? null,
          row.thread?.resolvedBy ?? null,
          row.thread?.resolvedAt ?? null,
          row.createdAt,
        ],
      ),
    saveThread: (row) =>
      row.thread === null
        ? Effect.die("Only a thread has a state")
        : run(
            `UPDATE review_annotations SET version=?, exact=?, prefix=?, suffix=?, start_offset=?,
             end_offset=?, target=?, state=?, resolved_by_participant_id=?, resolved_at=?
             WHERE id=? AND parent_id IS NULL`,
            [
              row.thread.version,
              ...anchorBindings(row.thread.anchor),
              row.thread.state,
              row.thread.resolvedBy,
              row.thread.resolvedAt,
              row.id,
            ],
          ),
    drafts: (docId, authorId) =>
      all(
        draftRow,
        `SELECT ${draftColumns} FROM review_drafts WHERE doc_id=? AND author_participant_id=?
         ORDER BY created_at, rowid`,
        [docId, authorId],
      ).pipe(
        // The table's checks make every row a reply or a placed comment: one that is neither is
        // a defect, never a draft dropped from the list while it still counts toward the limit.
        Effect.flatMap((rows) =>
          Effect.forEach(rows, (row) => {
            const draft = toDraft(row);
            return draft === null
              ? Effect.die(`Draft ${row.id} is neither a reply nor placed`)
              : Effect.succeed(draft);
          }),
        ),
      ),
    draft: (id) => oneDraft(`SELECT ${draftColumns} FROM review_drafts WHERE id=?`, [id]),
    draftByRequest: (grantId, requestKey) =>
      oneDraft(
        `SELECT ${draftColumns} FROM review_drafts WHERE created_by_grant_id=? AND request_key=?`,
        [grantId, requestKey],
      ),
    insertDraft: (row) =>
      run(
        `INSERT INTO review_drafts(id,doc_id,author_participant_id,parent_id,version,page,exact,
         prefix,suffix,start_offset,end_offset,html_anchor,target,body,suggestion,
         created_by_grant_id,request_key,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          row.id,
          row.docId,
          row.authorId,
          row.target.kind === "reply" ? row.target.threadId : null,
          row.target.kind === "comment" ? row.target.version : null,
          ...placeBindings(row.target.kind === "comment" ? row.target : null),
          row.body,
          row.suggestion,
          row.grantId,
          row.requestKey,
          row.createdAt,
          row.updatedAt,
        ],
      ),
    saveDraft: (row) =>
      run("UPDATE review_drafts SET body=?, suggestion=?, updated_at=? WHERE id=?", [
        row.body,
        row.suggestion,
        row.updatedAt,
        row.id,
      ]),
    deleteDraft: (id) => run("DELETE FROM review_drafts WHERE id=?", [id]),
    submissions: (docId) =>
      all(
        Model.SubmissionRow,
        `SELECT ${submissionColumns} FROM review_submissions WHERE doc_id=?
         ORDER BY created_at, rowid`,
        [docId],
      ),
    submissionByRequest: (grantId, requestKey) =>
      one(
        Model.SubmissionRow,
        `SELECT ${submissionColumns} FROM review_submissions
         WHERE created_by_grant_id=? AND request_key=?`,
        [grantId, requestKey],
      ),
    insertSubmission: (row) =>
      run(
        `INSERT INTO review_submissions(id,doc_id,version,reviewer_participant_id,kind,summary,
         comments,replies,message_id,created_by_grant_id,request_key,input_hash,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          row.id,
          row.docId,
          row.version,
          row.reviewerId,
          row.kind,
          row.summary,
          row.comments,
          row.replies,
          row.messageId,
          row.grantId,
          row.requestKey,
          row.inputHash,
          row.createdAt,
        ],
      ),
    referencedFiles: () =>
      all(
        Schema.Struct({ sha256: Schema.String }),
        `SELECT DISTINCT json_extract(file.value, '$.sha256') AS sha256
         FROM review_versions, json_each(review_versions.site, '$.files') AS file
         WHERE review_versions.site IS NOT NULL`,
        [],
      ).pipe(Effect.map((rows) => new Set(rows.map((row) => row.sha256)))),
    fileKey: () => secret(),
    createFileKey: (fresh) =>
      run("INSERT OR IGNORE INTO review_keys(singleton, secret) VALUES(1, ?)", [fresh]).pipe(
        Effect.andThen(secret()),
        Effect.map((found) => found ?? fresh),
      ),
  };
};
