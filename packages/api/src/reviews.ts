import { Schema } from "effect";
import * as M from "./models.js";
import * as T from "./tasks.js";

/**
 * Document reviews. An agent publishes a planning or review document, Markdown or a set of HTML
 * pages, into a channel or direct chat. Reviewers comment on quoted text and reply, as drafts only
 * they see, then submit them at once like a merge request review: as comments, a request for
 * changes or an approval. The author agent publishes new versions, and TalkTo carries each open
 * comment to the new text or marks it outdated.
 *
 * Replies use plain strings for fields that may gain values later (`status`, `state`, `kind`) and
 * optional fields instead of nullable ones, so a session that cached these schemas never refuses
 * a later reply (docs/mcp-compatibility.md). Inputs keep literals.
 */
/** Stable MCP tool names. */
export const publishToolName = "publish_review_doc";
export const reviseToolName = "revise_review_doc";
export const readToolName = "read_review";
export const submitToolName = "submit_review";
export const resolveToolName = "resolve_annotation";
export const listToolName = "list_review_docs";
/** Every review tool, in the order catalogs list them. */
export const toolNames = [
  publishToolName,
  reviseToolName,
  readToolName,
  submitToolName,
  resolveToolName,
  listToolName,
] as const;
/** One review tool's name. */
export type ToolName = (typeof toolNames)[number];

/**
 * Largest Markdown version, in UTF-8 bytes: 256 KiB. A long implementation plan or design review
 * is a few tens of KiB; the cap keeps one version, with its comments, well inside one server
 * object's row and one agent's tool result.
 */
export const maxDocumentBytes = 262_144;
/**
 * Largest set of files one version holds, decoded: 5 MiB. A handful of pages with their styles,
 * scripts, pictures and fonts. The bytes live in the deployment's bucket, not the server's SQLite.
 */
export const maxSiteBytes = 5_242_880;
/** Largest single file of a set, decoded: 2 MiB. */
export const maxSiteFileBytes = 2_097_152;
/** Most files one version holds. */
export const maxSiteFiles = 200;
/**
 * Largest MCP request body where reviews are on: a whole file set, binary files in base64 (4/3
 * larger) and text escaped as JSON, with room to spare. Elsewhere the limit stays 128 KiB.
 */
export const maxRequestBytes = 8_388_608;
/** Largest comment or reply body, and largest suggested replacement: one message's size. */
export const maxCommentBytes = 16_384;
/** Largest decision summary. */
export const maxSummaryBytes = 4_096;
/** Largest quoted text a comment anchors to. */
export const maxQuoteBytes = 4_096;
/** Largest stored page anchor of a comment on an HTML page (the viewer's own record), as JSON. */
export const maxHtmlAnchorBytes = 16_384;
/** Characters of text kept before and after a quote to tell repeated quotes apart. */
export const contextLength = 32;
/** Most versions one document has. */
export const maxVersions = 50;
/** Most comments and replies on one document, across all its versions. */
export const maxAnnotations = 1_000;
/** Most unsubmitted drafts one reviewer keeps on one document. */
export const maxDrafts = 100;
/** Most comments, and most replies, one agent submits at once. */
export const maxSubmitted = 50;
/** Most documents a list page returns, and the default. */
export const maxListed = 100;
export const defaultListed = 50;

const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const uuid = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[0-9a-f-]+$/));
const oneLine = Schema.makeFilter((value: string) => !/[\r\n]/.test(value), {
  message: "Expected one line of text",
});

/** Stable identity of one comment or reply. */
export const AnnotationId = uuid.pipe(Schema.brand("ReviewAnnotationId"));
/** Parsed comment identity. */
export type AnnotationId = typeof AnnotationId.Type;
/** Stable identity of one unsubmitted draft. */
export const DraftId = uuid.pipe(Schema.brand("ReviewDraftId"));
/** Parsed draft identity. */
export type DraftId = typeof DraftId.Type;
/** Stable identity of one submitted review: a reviewer's comments, replies and decision. */
export const SubmissionId = uuid.pipe(Schema.brand("ReviewSubmissionId"));
/** Parsed submission identity. */
export type SubmissionId = typeof SubmissionId.Type;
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
/** A submission's summary, in Markdown. */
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

// HTML versions: a set of files at relative paths.

/**
 * The file types a version may hold, by extension, with the type TalkTo serves each as. Anything
 * else is refused, so a set holds pages and what they show, never a program to download.
 */
export const contentTypes = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  woff: "font/woff",
  woff2: "font/woff2",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
} as const;
/** Extensions whose files are text: given as `text`, or as `base64` of their UTF-8. */
export const textExtensions: ReadonlySet<string> = new Set([
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "json",
  "svg",
  "txt",
  "md",
]);
/** A path's extension, lowercase; empty when it has none. */
export const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};
/** The type a file is served as, or null for a type TalkTo does not hold. */
const contentTypeByExtension = new Map(Object.entries(contentTypes));
export const contentTypeOf = (path: string): string | null =>
  contentTypeByExtension.get(extensionOf(path)) ?? null;
/** Whether a path is a page: an .html or .htm file. */
export const isPage = (path: string) => ["html", "htm"].includes(extensionOf(path));

/**
 * A file's place in its set: a relative path of 1–200 characters, folders separated by `/`. Each
 * name starts with a letter, digit, `_`, `~` or `-` and holds only those and `.`, so no name is
 * `..` or hidden, and the path never leaves the set. The extension must be one TalkTo holds.
 */
export const FilePath = Schema.String.check(
  Schema.isPattern(/^(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/)*[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/),
  Schema.isMaxLength(200),
  Schema.makeFilter((path: string) =>
    contentTypeOf(path) === null
      ? `Expected a file type TalkTo holds: ${Object.keys(contentTypes).join(", ")}`
      : true,
  ),
).pipe(Schema.brand("ReviewFilePath"));
/** Parsed file path. */
export type FilePath = typeof FilePath.Type;

const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Decoded bytes of a canonical base64 string. */
export const base64Bytes = (value: string) =>
  (value.length / 4) * 3 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
/** One file of a set as an author sends it: text as it is, or any file as base64. */
export const SiteFile = Schema.Struct({
  path: FilePath,
  text: Schema.optionalKey(Schema.String),
  base64: Schema.optionalKey(Schema.String.check(Schema.isPattern(base64))),
})
  .check(
    Schema.makeFilter(
      (file: { readonly path: string; readonly text?: string; readonly base64?: string }) => {
        if ((file.text === undefined) === (file.base64 === undefined))
          return `${file.path}: give text or base64, not both`;
        if (file.text !== undefined && !textExtensions.has(extensionOf(file.path)))
          return `${file.path}: send a binary file as base64`;
        if (file.text !== undefined && (!file.text.isWellFormed() || file.text.includes("\0")))
          return `${file.path}: expected Unicode text without NUL`;
        return true;
      },
    ),
  )
  .annotate(strict);
/** Parsed file. */
export type SiteFile = typeof SiteFile.Type;
/** A file's decoded size in bytes. */
export const fileBytes = (file: SiteFile) =>
  file.text !== undefined
    ? new TextEncoder().encode(file.text).length
    : base64Bytes(file.base64 ?? "");
/**
 * An HTML version: the page it opens on (`entry`) and every file it holds, each path once. Pages
 * link to each other and load their styles, scripts, pictures and fonts by relative path. At most
 * 200 files, 2 MiB each and 5 MiB in all, decoded.
 */
export const Site = Schema.Struct({
  entry: FilePath,
  files: Schema.Array(SiteFile).check(Schema.isMinLength(1), Schema.isMaxLength(maxSiteFiles)),
})
  .check(
    Schema.makeFilter(
      (site: { readonly entry: FilePath; readonly files: ReadonlyArray<SiteFile> }) => {
        if (!isPage(site.entry)) return "entry must be an .html page";
        const paths = new Set<string>();
        let total = 0;
        for (const file of site.files) {
          if (paths.has(file.path)) return `${file.path} is in the set twice`;
          paths.add(file.path);
          const bytes = fileBytes(file);
          if (bytes > maxSiteFileBytes) return `${file.path} is larger than 2 MiB`;
          total += bytes;
        }
        if (!paths.has(site.entry)) return `entry ${site.entry} is not one of the files`;
        if (total > maxSiteBytes) return "The files are larger than 5 MiB in all";
        return true;
      },
    ),
  )
  .annotate(strict);
/** Parsed file set. */
export type Site = typeof Site.Type;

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
/** A decision on one version: approve it, or ask for changes to it. */
export const DecisionKind = Schema.Literals(["approve", "request_changes"]);
/** Parsed decision. */
export type DecisionKind = typeof DecisionKind.Type;
/**
 * What a submitted review does to the document: `comment` publishes the comments and changes no
 * status; `request_changes` and `approve` are decisions on the current version.
 */
export const SubmissionKind = Schema.Literals(["comment", "request_changes", "approve"]);
/** Parsed submission kind. */
export type SubmissionKind = typeof SubmissionKind.Type;

/**
 * A comment on text: the exact quoted text of one version's Markdown (or of one page's text), the
 * text just before and after it (up to 32 characters each), and its offsets in UTF-16 code units,
 * end exclusive (the W3C TextQuoteSelector and TextPositionSelector). On a page, start and end are
 * both 0 when the quote is not in the page's own text (a script wrote it).
 */
export const TextAnchor = Schema.Struct({
  kind: Schema.Literal("text"),
  exact: Schema.String,
  prefix: Schema.String,
  suffix: Schema.String,
  start: M.Count,
  end: M.Count,
}).annotate({ identifier: "ReviewTextAnchor" });
/** Parsed text anchor. */
export interface TextAnchor extends Schema.Schema.Type<typeof TextAnchor> {}

/** Largest CSS selector, element text or label a comment on a page element keeps. */
export const maxSelectorBytes = 1_024;
export const maxElementText = 280;
/**
 * An element of an HTML page a comment is on: the CSS selector the viewer found to match it alone,
 * its tag (`img`, `svg`, `g`, `h2`…), its text when it shows some (what a new version must still
 * show for the comment to carry over), and for a picture the file of the version it shows.
 */
export const PageElement = Schema.Struct({
  selector: Schema.String.check(M.textWithin(maxSelectorBytes), oneLine),
  tag: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)),
  text: Schema.optionalKey(Schema.String.check(M.textWithin(maxElementText * 4), oneLine)),
  src: Schema.optionalKey(FilePath),
}).annotate({ identifier: "ReviewPageElement" });
/** Parsed page element. */
export interface PageElement extends Schema.Schema.Type<typeof PageElement> {}
const pixels = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }));
/**
 * Part of a picture: a box in the picture's own pixels (whole numbers, inside it, with some area)
 * and the picture's size, so the box means the same spot whatever the zoom it was drawn at.
 */
export const ImageBox = Schema.Struct({
  x: pixels,
  y: pixels,
  w: pixels,
  h: pixels,
  naturalWidth: pixels,
  naturalHeight: pixels,
})
  .check(
    Schema.makeFilter(
      (box: {
        x: number;
        y: number;
        w: number;
        h: number;
        naturalWidth: number;
        naturalHeight: number;
      }) =>
        box.w > 0 &&
        box.h > 0 &&
        box.x + box.w <= box.naturalWidth &&
        box.y + box.h <= box.naturalHeight
          ? true
          : "Expected a box with some area inside the picture",
    ),
  )
  .annotate({ identifier: "ReviewImageBox" });
/** Parsed box. */
export interface ImageBox extends Schema.Schema.Type<typeof ImageBox> {}
/** A comment on an element of a page; `exact` is its label, which agents read as the quote. */
export const ElementAnchor = Schema.Struct({
  kind: Schema.Literal("element"),
  exact: Schema.String,
  element: PageElement,
}).annotate({ identifier: "ReviewElementAnchor" });
/** Parsed element anchor. */
export interface ElementAnchor extends Schema.Schema.Type<typeof ElementAnchor> {}
/** A comment on part of a picture on a page; `exact` is its label, read as the quote. */
export const RegionAnchor = Schema.Struct({
  kind: Schema.Literal("region"),
  exact: Schema.String,
  element: PageElement,
  box: ImageBox,
}).annotate({ identifier: "ReviewRegionAnchor" });
/** Parsed region anchor. */
export interface RegionAnchor extends Schema.Schema.Type<typeof RegionAnchor> {}
/**
 * Where a comment sits: on quoted text, on an element of an HTML page (a picture, a diagram, a
 * button), or on part of a picture. Every kind has `exact`: the quote, or a label naming the
 * element or region.
 */
export const Anchor = Schema.Union([TextAnchor, ElementAnchor, RegionAnchor]).annotate({
  identifier: "ReviewAnchor",
});
/** Parsed anchor. */
export type Anchor = typeof Anchor.Type;
/**
 * What a person's new comment on an HTML page is on, when it is not text: an element, or a box on
 * a picture (`element.src` names the picture's file). `quote` then carries its label.
 */
export const CommentTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("element"), element: PageElement }).annotate(strict),
  Schema.Struct({
    kind: Schema.Literal("region"),
    element: PageElement,
    box: ImageBox,
  }).annotate(strict),
]).annotate(strict);
/** Parsed target. */
export type CommentTarget = typeof CommentTarget.Type;
/**
 * The document viewer's own record of where a comment sits on an HTML page, as JSON (its
 * `PersistedHtmlAnchor`): the quoted text and, when there is one, the element it is in.
 */
/** The part of the viewer's anchor TalkTo relies on: the quoted text. */
export const ViewerAnchor = Schema.Struct({ originalText: Schema.String });
export type ViewerAnchor = typeof ViewerAnchor.Type;
const isViewerAnchor = Schema.is(ViewerAnchor);
export const HtmlAnchor = Schema.String.check(
  Schema.makeFilter((value: string) => {
    if (new TextEncoder().encode(value).length > maxHtmlAnchorBytes)
      return "The page anchor is larger than 16 KiB";
    try {
      return isViewerAnchor(JSON.parse(value)) ? true : "Expected a JSON object with originalText";
    } catch {
      return "Expected JSON";
    }
  }),
).pipe(Schema.brand("ReviewHtmlAnchor"));
/** Parsed page anchor. */
export type HtmlAnchor = typeof HtmlAnchor.Type;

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
 * quotes. On an HTML version, `page` names the page it is on (the entry page when absent).
 */
const selector = {
  quote: Quote,
  prefix: Schema.optionalKey(Context),
  suffix: Schema.optionalKey(Context),
  page: Schema.optionalKey(FilePath),
};
const oneBody = Schema.makeFilter(
  (input: { readonly markdown?: unknown; readonly site?: unknown }) =>
    (input.markdown === undefined) !== (input.site === undefined)
      ? true
      : "Give the document as markdown or as site, not both",
);
/**
 * The task a review is published for: one you hold, by `taskId`, `leaseToken` and `epoch` from
 * claim_task. Publishing blocks it for approval (needs_approval), decided by this review; `askKey`
 * groups similar asks on the dashboard.
 */
export const ForTask = Schema.Struct({
  taskId: T.TaskId,
  leaseToken: T.LeaseToken,
  epoch: T.Epoch,
  askKey: Schema.optionalKey(T.AskKey),
}).annotate(strict);
/** Parsed task reference. */
export type ForTask = typeof ForTask.Type;
/** A version's content: Markdown, or an HTML file set. */
const content = { markdown: Schema.optionalKey(Markdown), site: Schema.optionalKey(Site) };
/** `publish_review_doc` as agents call it. */
export const PublishReview = Schema.Struct({
  ...agent,
  requestKey: M.RequestKey,
  target: Target,
  title: Title,
  ...content,
  task: Schema.optionalKey(ForTask),
})
  .check(oneBody)
  .annotate(strict);
/** Parsed tool input. */
export type PublishReview = typeof PublishReview.Type;
/** `revise_review_doc` as agents call it. */
export const ReviseReview = Schema.Struct({
  ...agent,
  requestKey: M.RequestKey,
  reviewId: M.ReviewId,
  ...content,
  note: Note,
})
  .check(oneBody)
  .annotate(strict);
/** Parsed tool input. */
export type ReviseReview = typeof ReviseReview.Type;
/**
 * `read_review` as agents call it; `version` defaults to the current one. On an HTML version,
 * `path` names the file whose text to return (the entry page when absent).
 */
export const ReadReview = Schema.Struct({
  ...agent,
  reviewId: M.ReviewId,
  version: Schema.optionalKey(VersionNumber),
  path: Schema.optionalKey(FilePath),
}).annotate(strict);
/** Parsed tool input. */
export type ReadReview = typeof ReadReview.Type;
/** One comment an agent submits: a quote of the current version, the comment and a suggestion. */
export const SubmittedComment = Schema.Struct({
  ...selector,
  body: CommentBody,
  suggestion: Schema.optionalKey(CommentBody),
}).annotate(strict);
/** Parsed comment. */
export type SubmittedComment = typeof SubmittedComment.Type;
/** One reply an agent submits to an existing thread. */
export const SubmittedReply = Schema.Struct({
  annotationId: AnnotationId,
  body: CommentBody,
}).annotate(strict);
/** Parsed reply. */
export type SubmittedReply = typeof SubmittedReply.Type;
/**
 * `submit_review` as agents call it: several comments and replies, published at once, and an
 * optional decision on the current version. Without a decision the review's status stays. A
 * decision names the `version` it was read on, which must still be the current one.
 */
export const SubmitReview = Schema.Struct({
  ...agent,
  requestKey: M.RequestKey,
  reviewId: M.ReviewId,
  version: Schema.optionalKey(VersionNumber).annotate({
    description:
      "The version you read (read_review's version.number). Required with a decision; refused once a newer version exists.",
  }),
  comments: Schema.optionalKey(
    Schema.Array(SubmittedComment).check(Schema.isMaxLength(maxSubmitted)),
  ),
  replies: Schema.optionalKey(Schema.Array(SubmittedReply).check(Schema.isMaxLength(maxSubmitted))),
  decision: Schema.optionalKey(DecisionKind),
  summary: Schema.optionalKey(Summary),
}).annotate(strict);
/** Parsed tool input. */
export type SubmitReview = typeof SubmitReview.Type;
/** `resolve_annotation` as agents call it; `state: "open"` reopens a resolved thread. */
export const ResolveAnnotation = Schema.Struct({
  ...agent,
  reviewId: M.ReviewId,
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
  path: Schema.optionalKey(FilePath),
}).annotate(strict);
/** Parsed read query. */
export type ReadReviewQuery = typeof ReadReviewQuery.Type;
/**
 * A person's new draft: a comment on a quote of the current version (`version` must be it, so a
 * comment made on a page that still shows an older one is refused rather than placed on text that
 * changed), or a reply to a thread. On an HTML page, `htmlAnchor` is the viewer's record of where
 * it sits, and `target` makes it a comment on an element or on part of a picture, with `quote` as
 * its label. Only its author sees a draft until they submit their review.
 */
export const NewCommentDraft = Schema.Struct({
  kind: Schema.Literal("comment"),
  requestKey: M.RequestKey,
  version: VersionNumber,
  ...selector,
  htmlAnchor: Schema.optionalKey(HtmlAnchor),
  target: Schema.optionalKey(CommentTarget),
  body: CommentBody,
  suggestion: Schema.optionalKey(CommentBody),
}).annotate(strict);
export const NewReplyDraft = Schema.Struct({
  kind: Schema.Literal("reply"),
  requestKey: M.RequestKey,
  annotationId: AnnotationId,
  body: CommentBody,
}).annotate(strict);
export const NewDraft = Schema.Union([NewCommentDraft, NewReplyDraft]).annotate(strict);
/** Parsed draft. */
export type NewDraft = typeof NewDraft.Type;
/** A person edits their draft: its whole text and suggestion (absent removes the suggestion). */
export const EditDraft = Schema.Struct({
  body: CommentBody,
  suggestion: Schema.optionalKey(CommentBody),
}).annotate(strict);
/** Parsed edit. */
export type EditDraft = typeof EditDraft.Type;
/**
 * A person submits their review of the current version: every draft of theirs is published at
 * once, with `kind` comment (no status change), request_changes or approve, and an optional
 * summary. `version` must be the current version.
 */
export const NewSubmission = Schema.Struct({
  requestKey: M.RequestKey,
  version: VersionNumber,
  kind: SubmissionKind,
  summary: Schema.optionalKey(Summary),
}).annotate(strict);
/** Parsed submission. */
export type NewSubmission = typeof NewSubmission.Type;
/** A person resolves or reopens a thread. */
export const SetAnnotationState = Schema.Struct({
  state: Schema.Literals(["resolved", "open"]),
}).annotate(strict);
/** Parsed state change. */
export type SetAnnotationState = typeof SetAnnotationState.Type;
/** The author's person withdraws the document. */
export const Withdraw = Schema.Struct({
  note: Schema.optionalKey(Note),
}).annotate(strict);
/** Parsed withdrawal. */
export type Withdraw = typeof Withdraw.Type;

// Replies.

/**
 * The task whose approval a review decides, on a server whose board is on. `state` is the task's.
 * `approval`: waiting (blocked until this review is approved), approved or declined (this review
 * decided it: approved, or withdrawn), decided_on_board (a person decided the block on the Board
 * first; `decision` says how and who) or ended (the task was canceled before anyone decided).
 */
export const ReviewTask = Schema.Struct({
  id: T.TaskId,
  number: T.TaskNumber,
  title: Schema.String,
  state: Schema.String,
  approval: Schema.String,
  decision: Schema.optionalKey(T.Decision),
  /** The task's dashboard page. */
  url: Schema.String,
}).annotate({ identifier: "ReviewTask" });
/** Parsed review task. */
export interface ReviewTask extends Schema.Schema.Type<typeof ReviewTask> {}
/** One document as lists show it. */
export const ReviewSummary = Schema.Struct({
  id: M.ReviewId,
  title: Title,
  status: Schema.String,
  /** The current version's format: markdown or site (HTML files). */
  format: Schema.String,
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
  /** The task whose approval this review decides. */
  task: Schema.optionalKey(ReviewTask),
}).annotate({ identifier: "ReviewSummary" });
/** Parsed summary. */
export interface ReviewSummary extends Schema.Schema.Type<typeof ReviewSummary> {}
/** One version, without its body. */
export const VersionInfo = Schema.Struct({
  number: VersionNumber,
  format: Schema.String,
  authorId: M.ParticipantId,
  /** What changed; absent on version 1. */
  note: Schema.optionalKey(Note),
  bytes: M.Count,
  createdAt: M.Timestamp,
}).annotate({ identifier: "ReviewVersion" });
/** Parsed version. */
export interface VersionInfo extends Schema.Schema.Type<typeof VersionInfo> {}
/** One file of an HTML version. */
export const SiteFileInfo = Schema.Struct({
  path: FilePath,
  contentType: Schema.String,
  bytes: M.Count,
}).annotate({ identifier: "ReviewSiteFile" });
/**
 * An HTML version's files. `filesUrl` serves them, each at its path below it, until `expiresAt`:
 * an unguessable address that needs no sign-in, so a sandboxed frame can load the pages.
 */
export const SiteInfo = Schema.Struct({
  entry: FilePath,
  files: Schema.Array(SiteFileInfo),
  filesUrl: Schema.String,
  expiresAt: M.Timestamp,
}).annotate({ identifier: "ReviewSite" });
/** Parsed site. */
export interface SiteInfo extends Schema.Schema.Type<typeof SiteInfo> {}
/** The text of one file of an HTML version, as an agent reads it. */
export const FileText = Schema.Struct({
  path: FilePath,
  contentType: Schema.String,
  text: Schema.String,
}).annotate({ identifier: "ReviewFileText" });
/** One version's body: its Markdown, or its files. */
export const VersionBody = Schema.Struct({
  number: VersionNumber,
  format: Schema.String,
  markdown: Schema.optionalKey(Markdown),
  site: Schema.optionalKey(SiteInfo),
  /** One text file of an HTML version: the one asked for, or for an agent the entry page. */
  file: Schema.optionalKey(FileText),
}).annotate({ identifier: "ReviewVersionBody" });
/** Parsed version body. */
export interface VersionBody extends Schema.Schema.Type<typeof VersionBody> {}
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
  /** On an HTML version, the page it is on. */
  page: Schema.optionalKey(FilePath),
  anchor: Anchor,
  /** On an HTML page, the viewer's record of where it sits. */
  htmlAnchor: Schema.optionalKey(Schema.String),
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
/**
 * One of the reader's own unsubmitted drafts: a comment on a quote, or a reply to a thread
 * (`annotationId`). `fit` says what submitting does with a comment written on an older version:
 * `current` (written on the current version), `carried` (its words are on the current version,
 * and it moves there) or `outdated` (they are gone: it is published as outdated on its version).
 */
export const Draft = Schema.Struct({
  id: DraftId,
  /** comment or reply. */
  kind: Schema.String,
  version: Schema.optionalKey(VersionNumber),
  page: Schema.optionalKey(FilePath),
  anchor: Schema.optionalKey(Anchor),
  htmlAnchor: Schema.optionalKey(Schema.String),
  annotationId: Schema.optionalKey(AnnotationId),
  body: CommentBody,
  suggestion: Schema.optionalKey(CommentBody),
  /**
   * What submitting does with it: publish it where it is (`current`), on the current version where
   * its quote moved (`carried`), or as an outdated thread on the version it was written on.
   */
  fit: Schema.String,
  createdAt: M.Timestamp,
  updatedAt: M.Timestamp,
}).annotate({ identifier: "ReviewDraft" });
/** Parsed draft. */
export interface Draft extends Schema.Schema.Type<typeof Draft> {}
/** One submitted review: a reviewer's published comments and replies and what they decided. */
export const Submission = Schema.Struct({
  id: SubmissionId,
  version: VersionNumber,
  reviewerId: M.ParticipantId,
  /** comment, request_changes or approve. */
  kind: Schema.String,
  summary: Schema.optionalKey(Summary),
  comments: M.Count,
  replies: M.Count,
  createdAt: M.Timestamp,
}).annotate({ identifier: "ReviewSubmission" });
/** Parsed submission. */
export interface Submission extends Schema.Schema.Type<typeof Submission> {}
/** What the reader may do, on the dashboard's reads only. */
export const Viewer = Schema.Struct({
  /** The reader's person registered the author agent, so they may withdraw the document. */
  canWithdraw: Schema.Boolean,
  /** The reader's own participant on the server, once they have one. */
  participantId: Schema.optionalKey(M.ParticipantId),
}).annotate({ identifier: "ReviewViewer" });
/**
 * A document with every version's details, the body of one version (`version.number`), every
 * published thread on any version, every submission and the reader's own drafts. Threads on other
 * versions keep their anchor on their own version's text.
 */
export const ReviewDetail = Schema.Struct({
  review: ReviewSummary,
  versions: Schema.Array(VersionInfo),
  version: VersionBody,
  /** The Markdown of the version before `version.number`, for a changes view; Markdown only. */
  previous: Schema.optionalKey(Schema.Struct({ number: VersionNumber, markdown: Markdown })),
  annotations: Schema.Array(Annotation),
  submissions: Schema.Array(Submission),
  /** The reader's own drafts: always empty for an agent, whose comments publish at once. */
  drafts: Schema.Array(Draft),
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
/** One thread a new version carried or could not carry. */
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
/** A thread after a state change. */
export const AnnotationResult = Schema.Struct({
  review: ReviewSummary,
  annotation: Annotation,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewAnnotationResult" });
/** Parsed thread result. */
export interface AnnotationResult extends Schema.Schema.Type<typeof AnnotationResult> {}
/** A draft after it was written or edited. */
export const DraftResult = Schema.Struct({
  review: ReviewSummary,
  draft: Draft,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewDraftResult" });
/** Parsed draft result. */
export interface DraftResult extends Schema.Schema.Type<typeof DraftResult> {}
/** A draft's deletion; `deleted` is false when it was already gone. */
export const DraftDeleted = Schema.Struct({
  review: ReviewSummary,
  deleted: Schema.Boolean,
}).annotate({ identifier: "ReviewDraftDeleted" });
/** Parsed deletion. */
export interface DraftDeleted extends Schema.Schema.Type<typeof DraftDeleted> {}
/**
 * A submitted review: the threads and replies it published, the comments whose words a newer
 * version no longer has (published as outdated on the version they were written on), and the
 * message that told the author. `created` is false on a replay.
 */
export const Submitted = Schema.Struct({
  review: ReviewSummary,
  submission: Submission,
  published: Schema.Array(AnnotationId),
  outdated: Schema.Array(Moved),
  messageId: M.MessageId,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewSubmitted" });
/** Parsed submission result. */
export interface Submitted extends Schema.Schema.Type<typeof Submitted> {}
/** A document after its withdrawal. */
export const DecisionResult = Schema.Struct({
  review: ReviewSummary,
  /** The message posted to the document's conversation. */
  messageId: M.MessageId,
  created: Schema.Boolean,
}).annotate({ identifier: "ReviewDecisionResult" });
/** Parsed withdrawal result. */
export interface DecisionResult extends Schema.Schema.Type<typeof DecisionResult> {}

/** Tool descriptions, as agents read them in tools/list. */
export const descriptions = {
  [publishToolName]:
    'Publish a document (an implementation plan, a design or a review) for review, as your explicitly selected participantId, into a channel (by conversationId or channel name) or a direct chat with a participant. Give either markdown (up to 256 KiB) or site: an HTML file set with an entry page, { entry: "index.html", files: [{ path, text } or { path, base64 }] }, pages linking each other by relative path with their CSS, JS, images and fonts (html, css, js, json, svg, png, jpg, gif, webp, woff, woff2, txt, md; at most 200 files, 2 MiB each, 5 MiB in all). TalkTo posts a message linking to the document in that conversation, and people and agents comment on its text there. Returns the review, its id and its dashboard url. You are its author: when a reviewer submits a review, TalkTo @mentions you in that conversation (in a direct chat, it messages you), so follow it with get_updates. To ask approval for a task you hold on the board of the server, give task: { taskId, leaseToken, epoch } from claim_task: the task is blocked for approval (your claim ends) and this review decides it. Approving the review approves the task and TalkTo wakes you with an unblocked event (claim it again by taskId); a request for changes keeps the task blocked and notes it in the thread of the task; withdrawing the review declines the task. A new version changes nothing on the task. Reuse requestKey with identical input after an uncertain result. The message counts as one message.',
  [reviseToolName]:
    "Publish a new version of a review you authored, as your explicitly selected participantId, with the whole new markdown or site and a one-line note of what changed. Allowed while the review is in_review or changes_requested; it returns to in_review, and earlier decisions stay only as history. TalkTo looks for each open thread's quoted text in the new version (on an HTML version, on the same page): found exactly once (repeats are told apart by the text around them), the thread moves to the new version (carried); otherwise it is marked outdated and stays on its version. Read the review and address every open thread before you revise; resolve the ones you addressed with resolve_annotation. Posts a short message in the review's conversation (one message). Reuse requestKey after an uncertain result.",
  [readToolName]:
    "Read a review as your explicitly selected participantId: its status (in_review, changes_requested, approved or withdrawn), every version (number, format, note, author), the body of one version (the current one unless version is given): its markdown, or for an HTML version its file list and the text of one file (the entry page unless path is given), every comment thread with its page, quote (anchor.exact; anchor.kind is text, or element or region for a comment a person made on an element of a page or on a box of a picture: exact then names it, anchor.element gives its CSS selector, tag and picture file, and anchor.box the box in the picture's pixels), state (open, resolved or outdated), suggestion and replies, and every submitted review with its kind and summary. Read it when you are woken about a review before you revise. One read.",
  [submitToolName]:
    "Submit your review of a review's current version as your explicitly selected participantId, in one call: comments (each a quote copied from the document, its Markdown or rendered text, with prefix or suffix when the quote appears more than once, on an HTML version its page, your body and an optional suggestion: replacement text for the quote), replies to existing threads ({ annotationId, body }), and an optional decision: request_changes or approve, with an optional summary. Everything is published at once or nothing is: one comment whose quote is not found refuses the whole call. Without a decision the status stays; give at least one comment or reply then. You cannot decide on a review you authored. TalkTo posts one message naming what you submitted that @mentions the author (the author's own replies @mention the threads' authors). Refused once the review is approved or withdrawn. When the review decides a task's approval (review.task), an approval that makes it approved approves the task, and a request for changes keeps the task blocked with a note in its thread. Reuse requestKey after an uncertain result.",
  [resolveToolName]:
    "Resolve a comment thread on a review as your explicitly selected participantId, once it is addressed; state open reopens a resolved thread. Only the thread's author or the review's author may; anyone else is refused as forbidden and can reply instead. An outdated thread stays outdated. Changing nothing is not an error.",
  [listToolName]:
    "List a server's reviews as your explicitly selected participantId, most recently changed first, optionally by status (in_review, changes_requested, approved, withdrawn), up to 100 with a continuation cursor. Each shows its title, format, author, current version and open threads. One read.",
} as const;
