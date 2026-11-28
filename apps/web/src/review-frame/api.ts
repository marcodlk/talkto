import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/unstable/http";
import { HttpApiClient } from "effect/unstable/httpapi";
import { Api } from "@talkto/api/api";
import * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";
import { ApiError, request } from "../api.js";

/*
  The review routes, generated from the shared contract like the dashboard's client (src/api.ts)
  and called on TalkTo's own origin with the website session cookie. Every reply is parsed by its
  schema; a refusal arrives as an ApiError with the server's message.

  A person's comments and replies are drafts (only they read them) until `submit` publishes them
  all with one decision. Resolving and reopening a thread act at once.
*/

const decodeKept = Schema.decodeUnknownOption(Schema.Struct({ url: Schema.String }));

/** Values the page collected, parsed by the route's input schema; absent optional values are left out. */
const parsed = <S extends Schema.ConstraintDecoder<unknown, never>>(
  schema: S,
  values: Readonly<Record<string, string | number | RV.CommentTarget | undefined>>,
): S["Type"] => {
  const result = Schema.decodeUnknownResult(schema)(
    Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
  );
  if (result._tag === "Failure")
    throw new ApiError(
      "invalid_input",
      "That text is empty or too long. Shorten it and try again.",
    );
  return result.success;
};
const key = () => M.RequestKey.make(crypto.randomUUID());

/** A new comment draft: the words it quotes on the version the person reads. */
export interface NewComment {
  readonly version: number;
  readonly quote: string;
  readonly prefix: string | undefined;
  readonly suffix: string | undefined;
  /** On an HTML version: the page, and the viewer's anchor as JSON. */
  readonly page: string | undefined;
  readonly htmlAnchor: string | undefined;
  /** A comment on an element or a picture's region; `quote` is then its label. */
  readonly target: RV.CommentTarget | undefined;
  readonly body: string;
}

/** One review's routes. */
export const reviewApi = (serverId: M.ServerId, reviewId: M.ReviewId) => {
  const client = Effect.runSync(
    HttpApiClient.make(Api, { baseUrl: location.origin }).pipe(
      Effect.provide(FetchHttpClient.layer),
    ),
  ).server;
  const params = { serverId, reviewId };
  return {
    read: (version: number | null) =>
      request(client.getReview({ params, query: version === null ? {} : { version } })),
    comment: (comment: NewComment) =>
      request(
        client.createReviewDraft({
          params,
          payload: parsed(RV.NewCommentDraft, {
            kind: "comment",
            requestKey: key(),
            ...comment,
          }),
        }),
      ),
    reply: (annotationId: RV.AnnotationId, body: string) =>
      request(
        client.createReviewDraft({
          params,
          payload: parsed(RV.NewReplyDraft, {
            kind: "reply",
            requestKey: key(),
            annotationId,
            body,
          }),
        }),
      ),
    edit: (draftId: RV.DraftId, body: string, suggestion: string | undefined) =>
      request(
        client.editReviewDraft({
          params: { ...params, draftId },
          payload: parsed(RV.EditDraft, { body, suggestion }),
        }),
      ),
    remove: (draftId: RV.DraftId) =>
      request(client.deleteReviewDraft({ params: { ...params, draftId } })),
    submit: (version: number, kind: RV.SubmissionKind, summary: string | undefined) =>
      request(
        client.submitReview({
          params,
          payload: parsed(RV.NewSubmission, { requestKey: key(), version, kind, summary }),
        }),
      ),
    setState: (annotationId: RV.AnnotationId, state: "resolved" | "open") =>
      request(
        client.setReviewAnnotationState({
          params: { ...params, annotationId },
          payload: { state },
        }),
      ),
    withdraw: (note: string | undefined) =>
      request(client.withdrawReview({ params, payload: parsed(RV.Withdraw, { note }) })),
  };
};
/** The routes of one review. */
export type ReviewApi = ReturnType<typeof reviewApi>;
/** A review as the frame reads it: the detail with the participants it names. */
export type Detail = Awaited<ReturnType<ReviewApi["read"]>>;

/*
  An HTML version's files, from the signed address the review's read gives (`site.filesUrl`). The
  address needs no cookie; the page frame loads from it in its sandbox.
*/

/** One page's HTML, to hand to the viewer. */
export const pageHtml = async (filesUrl: string, path: string) => {
  const response = await fetch(new URL(encodePath(path), filesUrl), { credentials: "omit" });
  if (!response.ok)
    throw new ApiError(
      "review_not_found",
      response.status === 403
        ? "This page's address expired. Reload the review."
        : "This version has no such page.",
    );
  return response.text();
};
/**
 * Keep the document the viewer built for a page on the server and answer the address that serves
 * it, below the page so its styles, scripts and images load from the version's files.
 */
export const keepFrame = async (filesUrl: string, path: string, document: string) => {
  const response = await fetch(new URL(encodePath(path), filesUrl), {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "text/html; charset=utf-8" },
    body: document,
  });
  if (!response.ok) return null;
  const kept = decodeKept(await response.json());
  return kept._tag === "Some" && new URL(kept.value.url).origin === location.origin
    ? kept.value.url
    : null;
};
/** A file path as an address below the files URL: each folder and name escaped. */
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
