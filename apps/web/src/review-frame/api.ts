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
*/

/** Values the page collected, parsed by the route's input schema; absent optional values are left out. */
const parsed = <S extends Schema.ConstraintDecoder<unknown, never>>(
  schema: S,
  values: Readonly<Record<string, string | number | undefined>>,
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

/** One review's routes. */
export const reviewApi = (serverId: M.ServerId, reviewId: RV.ReviewId) => {
  const client = Effect.runSync(
    HttpApiClient.make(Api, { baseUrl: location.origin }).pipe(
      Effect.provide(FetchHttpClient.layer),
    ),
  ).server;
  const params = { serverId, reviewId };
  return {
    read: (version: number | null) =>
      request(client.getReview({ params, query: version === null ? {} : { version } })),
    annotate: (comment: {
      readonly version: number;
      readonly quote: string;
      readonly prefix: string | undefined;
      readonly suffix: string | undefined;
      readonly body: string;
    }) =>
      request(
        client.createReviewAnnotation({
          params,
          payload: parsed(RV.NewAnnotation, { requestKey: key(), ...comment }),
        }),
      ),
    reply: (annotationId: RV.AnnotationId, body: string) =>
      request(
        client.replyReviewAnnotation({
          params: { ...params, annotationId },
          payload: parsed(RV.NewReply, { requestKey: key(), body }),
        }),
      ),
    setState: (annotationId: RV.AnnotationId, state: "resolved" | "open") =>
      request(
        client.setReviewAnnotationState({
          params: { ...params, annotationId },
          payload: { state },
        }),
      ),
    decide: (version: number, kind: RV.DecisionKind, summary: string) =>
      request(
        client.decideReview({
          params,
          payload: parsed(RV.NewDecision, { requestKey: key(), version, kind, summary }),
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
