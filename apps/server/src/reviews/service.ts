import { Clock, Context, Effect, Encoding, Layer, Schema } from "effect";
import * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";
import * as E from "@talkto/api/errors";
import type { AccessContext } from "../access.js";
import * as Store from "../persistence.js";
import * as Actors from "../actors.js";
import * as Metering from "../metering/model.js";
import * as Signal from "../update-signal.js";
import * as WakeSchedule from "../wakes/schedule.js";
import * as TalkTo from "../talkto.js";
import * as Anchors from "./anchors.js";
import * as Model from "./model.js";
import * as Status from "./status.js";
import { present } from "../present.js";

/**
 * Document reviews' operations (packages/api/src/reviews.ts). MCP tools and HTTP routes call the
 * same operations; handlers stay thin. Agents write only as their own agent
 * (`Actors.requireOwnAgent`) and read as a registered agent (`Actors.requireAgent`); people act
 * only through a website session or their API key, checked by the HTTP handler before these run.
 * Every message a review posts is an ordinary message in its conversation, so the existing
 * mention and direct-chat wakes reach the author.
 */

type Base = E.ServerAccessDenied | E.StorageUnavailable | E.ReviewsOff;
type Acting = E.ParticipantNotFound | E.NotAnAgent | E.ParticipantRemoved | E.AgentNotOwned;
type Response<A, F = never> = Effect.Effect<M.Outcome<A>, Base | F>;
type Changing = E.ReviewNotFound | E.ReviewStateConflict | E.IdempotencyConflict;

/** Who reads: one of the caller's agents, or the signed-in person. */
export type Reader =
  | { readonly kind: "agent"; readonly participantId: M.ParticipantId }
  | { readonly kind: "person" };
/** Who comments, replies or resolves: one of the caller's agents, or the signed-in person. */
export type Actor =
  | { readonly kind: "agent"; readonly participantId: M.ParticipantId }
  | { readonly kind: "person"; readonly profile: TalkTo.PersonProfile };
/** A new comment's quote and text, from either surface. */
export interface NewComment {
  readonly requestKey: M.RequestKey;
  /** The version the caller saw; null takes the current one (agents). */
  readonly version: number | null;
  readonly quote: string;
  readonly prefix?: string;
  readonly suffix?: string;
  readonly body: RV.CommentBody;
  readonly suggestion?: RV.CommentBody;
}

/** What the deployment decides about reviews. */
export class Deployment extends Context.Service<
  Deployment,
  {
    /** `TALKTO_REVIEWS=on`: review tools are listed and work. Off answers `reviews_off`. */
    readonly enabled: boolean;
  }
>()("@talkto/reviews/Deployment") {}

export interface Interface {
  /** Whether the deployment offers reviews: the guide describes them only then. */
  readonly enabled: boolean;
  readonly publish: (
    access: AccessContext,
    input: RV.PublishReview,
    origin: string,
  ) => Response<
    RV.Published,
    | Acting
    | Metering.Failure
    | E.ConversationNotFound
    | E.ChannelArchived
    | E.NotConversationParticipant
    | E.SelfConversation
    | E.IdempotencyConflict
  >;
  readonly revise: (
    access: AccessContext,
    input: RV.ReviseReview,
    origin: string,
  ) => Response<RV.Revised, Acting | Metering.Failure | Changing | E.Forbidden | E.ChannelArchived>;
  readonly read: (
    access: AccessContext,
    reader: Reader,
    input: { readonly reviewId: RV.ReviewId; readonly version?: number },
    origin: string,
  ) => Response<RV.ReviewDetail, Acting | E.ReviewNotFound>;
  readonly list: (
    access: AccessContext,
    reader: Reader,
    input: RV.ListReviewsQuery,
    origin: string,
  ) => Response<RV.ReviewList, Acting | E.InvalidCursor>;
  readonly annotate: (
    access: AccessContext,
    actor: Actor,
    reviewId: RV.ReviewId,
    input: NewComment,
    origin: string,
  ) => Response<RV.AnnotationResult, Acting | Changing | E.InvalidInput>;
  readonly reply: (
    access: AccessContext,
    actor: Actor,
    reviewId: RV.ReviewId,
    annotationId: RV.AnnotationId,
    input: RV.NewReply,
    origin: string,
  ) => Response<RV.AnnotationResult, Acting | Changing>;
  readonly setState: (
    access: AccessContext,
    actor: Actor,
    reviewId: RV.ReviewId,
    annotationId: RV.AnnotationId,
    state: "resolved" | "open",
    origin: string,
  ) => Response<RV.AnnotationResult, Acting | Changing>;
  readonly decide: (
    access: AccessContext,
    person: TalkTo.PersonProfile,
    reviewId: RV.ReviewId,
    input: RV.NewDecision,
    origin: string,
  ) => Response<RV.DecisionResult, Changing>;
  readonly withdraw: (
    access: AccessContext,
    person: TalkTo.PersonProfile,
    reviewId: RV.ReviewId,
    input: RV.Withdraw,
    origin: string,
  ) => Response<RV.DecisionResult, E.ReviewNotFound | E.ReviewStateConflict | E.Forbidden>;
}
/** Document reviews' application service. */
export class Reviews extends Context.Service<Reviews, Interface>()("@talkto/Reviews") {}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
/** The inputs a request key covers: a publication's or a revision's, without the key itself. */
type Fingerprinted =
  | Omit<RV.PublishReview, "serverId" | "requestKey">
  | Omit<RV.ReviseReview, "serverId" | "requestKey">;
/** A request's input fingerprint, so a reused request key with other input is refused. */
const fingerprint = (value: Fingerprinted) =>
  Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))),
  ).pipe(Effect.map(hex));
const conflict = () =>
  new E.IdempotencyConflict({ message: "The request key was already used for different input." });
const notFound = () =>
  new E.ReviewNotFound({
    message: "No review with this ID exists on this server. List reviews with list_review_docs.",
  });
const threadNotFound = () =>
  new E.ReviewNotFound({
    message: "No comment with this ID exists on this review. Read the review with read_review.",
  });
const reviewsOff = () =>
  new E.ReviewsOff({
    message:
      "Document reviews are not available on this TalkTo deployment. Share the document as a message instead.",
  });
const finished = (row: Model.DocRow) =>
  new E.ReviewStateConflict({
    message: `This review is ${row.status === "approved" ? "approved" : "withdrawn"}, so it can no longer change. Publish a new review for further changes.`,
  });
const stale = (row: Model.DocRow, seen: number) =>
  new E.ReviewStateConflict({
    message: `Version ${seen} is no longer the current version; version ${row.currentVersion} is. Reload the review and try again.`,
  });
/** A message's own request key: unique per message; the review's request holds the caller's key. */
const messageKey = (id: M.MessageId) => M.RequestKey.make(`talkto.review:${id}`);
/** The latest timestamp of several, so a new message never sorts before an older one. */
const latest = (values: ReadonlyArray<M.Timestamp>, fallback: M.Timestamp) =>
  values.toSorted().at(-1) ?? fallback;

const ListCursor = Schema.Struct({
  version: Schema.Literal(1),
  serverId: M.ServerId,
  kind: Schema.Literal("review_list"),
  status: Schema.NullOr(RV.Status),
  updatedAt: M.Count,
  id: RV.ReviewId,
});
const encode = (value: typeof ListCursor.Type) =>
  M.Cursor.make(Encoding.encodeBase64Url(JSON.stringify(value)));
const parseCursor = Effect.fn("Reviews.parseCursor")(function* (token: M.Cursor) {
  const text = Encoding.decodeBase64UrlString(token);
  if (text._tag === "Failure")
    return yield* new E.InvalidCursor({ message: "The continuation token is malformed." });
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ListCursor))(text.success).pipe(
    Effect.mapError(
      () =>
        new E.InvalidCursor({ message: "The continuation token has an invalid shape or version." }),
    ),
  );
});

/** A list row or a detail's header. */
const summarize = (
  row: Model.DocRow,
  counts: Model.Counts,
  serverId: M.ServerId,
  origin: string,
): RV.ReviewSummary => ({
  id: row.id,
  title: row.title,
  status: row.status,
  conversationId: row.conversationId,
  authorId: row.authorId,
  currentVersion: row.currentVersion,
  openThreads: counts.open,
  outdatedThreads: counts.outdated,
  createdAt: Model.iso(row.createdAt),
  updatedAt: Model.iso(row.updatedAt),
  url: Model.reviewUrl(origin, serverId, row.id),
});
/** Threads with their replies, oldest first; a reply follows its thread. */
const threads = (rows: ReadonlyArray<Model.AnnotationRow>): ReadonlyArray<RV.Annotation> => {
  const replies = new Map<string, Array<RV.Reply>>();
  for (const row of rows) {
    if (row.parentId === null) continue;
    const list = replies.get(row.parentId) ?? [];
    list.push({
      id: row.id,
      authorId: row.authorId,
      body: row.body,
      createdAt: Model.iso(row.createdAt),
    });
    replies.set(row.parentId, list);
  }
  return rows.flatMap((row): ReadonlyArray<RV.Annotation> => {
    const thread = row.thread;
    if (thread === null) return [];
    return [
      {
        id: row.id,
        version: thread.version,
        createdVersion: thread.createdVersion,
        anchor: thread.anchor,
        authorId: row.authorId,
        body: row.body,
        ...present("suggestion", thread.suggestion ?? undefined),
        state: thread.state,
        ...present("resolvedById", thread.resolvedBy ?? undefined),
        ...present(
          "resolvedAt",
          thread.resolvedAt === null ? undefined : Model.iso(thread.resolvedAt),
        ),
        createdAt: Model.iso(row.createdAt),
        replies: replies.get(row.id) ?? [],
      },
    ];
  });
};
/** A thread's counts as the store would count them, for a document read in this transaction. */
const countThreads = (
  doc: Model.DocRow,
  rows: ReadonlyArray<Model.AnnotationRow>,
): Model.Counts => ({
  open: rows.filter(
    (row) => row.thread?.state === "open" && row.thread.version === doc.currentVersion,
  ).length,
  outdated: rows.filter((row) => row.thread?.state === "outdated").length,
});

export const layer = Layer.effect(
  Reviews,
  Effect.gen(function* () {
    const persistence = yield* Store.Persistence;
    const ownership = yield* Actors.AgentOwnership;
    const ids = yield* TalkTo.Identifiers;
    const meter = yield* Metering.Meter;
    const signal = yield* Signal.UpdateSignal;
    const wakes = yield* WakeSchedule.WakeSchedule;
    const deployment = yield* Deployment;

    const run = <A, F>(
      access: AccessContext,
      operation: string,
      body: (tx: Store.Session) => Effect.Effect<A, F>,
    ) =>
      persistence
        .transaction(operation, (tx) =>
          Effect.gen(function* () {
            if (!deployment.enabled) return yield* reviewsOff();
            const serverId = yield* tx.serverIdentity();
            const grant = yield* tx.grant(access.grantId);
            if (
              serverId !== access.serverId ||
              grant === null ||
              grant.principalKey !== access.principalKey ||
              grant.revokedAt !== null
            )
              return yield* new E.ServerAccessDenied({ message: "The server is unavailable." });
            if (!Actors.mayRun(access.principalKey, operation))
              return yield* new E.ServerAccessDenied({ message: Actors.invitedRefusal });
            return yield* body(tx);
          }),
        )
        .pipe(
          Effect.provideService(Actors.AgentOwnership, ownership),
          Effect.provideService(Actors.Operation, operation),
        );
    /** After a commit: wake waiting readers and due wakes for each new message. */
    const announce = Effect.fn("Reviews.announce")(function* (
      messages: ReadonlyArray<M.Outcome<M.Created<M.Message>>>,
    ) {
      for (const message of messages) {
        if (!message.data.created) continue;
        const arrival = TalkTo.arrival(message);
        yield* signal.notify(arrival);
        yield* wakes.notify(arrival);
      }
    });
    /**
     * Post one message as `sender` into a conversation. In a channel it @mentions `mention` (and
     * anyone its body names), which wakes them; in a direct chat the message itself does. An
     * agent's message is metered before this (`charge`); a person's is not.
     */
    const post = Effect.fn("Reviews.post")(function* (
      tx: Store.Session,
      access: AccessContext,
      input: {
        readonly sender: M.Participant;
        readonly conversation: M.Conversation;
        readonly body: string;
        readonly mention: M.ParticipantId | null;
        readonly id: M.MessageId;
        readonly at: number;
      },
    ) {
      const id = input.id;
      const prior = yield* tx.latestMessage();
      const now = Model.iso(input.at);
      const createdAt = latest(
        [now, input.sender.createdAt, input.conversation.createdAt, prior?.createdAt ?? now],
        now,
      );
      const appended = yield* tx.append({
        id,
        conversationId: input.conversation.id,
        senderId: input.sender.id,
        body: M.MessageBody.make(input.body),
        createdAt,
        grantId: access.grantId,
        requestKey: messageKey(id),
      });
      if (input.conversation.kind === "channel") {
        const named = yield* TalkTo.mentioned(tx, input.body, input.sender.id);
        const mentions =
          input.mention === null ||
          input.mention === input.sender.id ||
          named.includes(input.mention)
            ? named
            : [input.mention, ...named].slice(0, M.maxMentions);
        if (mentions.length > 0) yield* tx.addMentions(appended, mentions);
      }
      const item = yield* tx.message(appended.id);
      if (item === null) return yield* Effect.die("A review message is missing");
      return yield* TalkTo.describeMessages(tx, { item, created: true }, [item]);
    });
    /** A new agent message's ID, counted as one message of the organization's allowance. */
    const charge = Effect.fn("Reviews.charge")(function* () {
      const id = M.MessageId.make(yield* ids.uuid());
      yield* meter.consume(id, Metering.singleUnit, "message");
      return id;
    });
    /** The review's conversation, which an agent posts into; an archived channel refuses. */
    const conversationOf = Effect.fn("Reviews.conversationOf")(function* (
      tx: Store.Session,
      row: Model.DocRow,
    ) {
      const found = yield* tx.conversation(row.conversationId);
      if (found === null) return yield* Effect.die("A review's conversation is missing");
      return found;
    });
    /**
     * Where a person tells the author: the review's channel (with an @mention), or its direct chat
     * when the person is in it. A direct chat the person is not in, or an archived channel, sends
     * it to the person's own direct chat with the author instead.
     */
    const authorRoute = Effect.fn("Reviews.authorRoute")(function* (
      tx: Store.Session,
      access: AccessContext,
      row: Model.DocRow,
      person: M.Participant,
      at: number,
    ) {
      const found = yield* conversationOf(tx, row);
      if (found.kind === "channel" && found.archivedAt === null) return found;
      if (found.kind === "direct" && found.participantIds.includes(person.id)) return found;
      const opened = yield* TalkTo.pairDirect(
        tx,
        access,
        person.id,
        row.authorId,
        M.ConversationId.make(yield* ids.uuid()),
        Model.iso(at),
      );
      return opened.item;
    });
    const requireDoc = Effect.fn("Reviews.requireDoc")(function* (
      tx: Store.Session,
      id: RV.ReviewId,
    ) {
      const row = yield* tx.reviews.doc(id);
      if (row === null) return yield* notFound();
      return row;
    });
    const requireActive = Effect.fn("Reviews.requireActive")(function* (
      tx: Store.Session,
      id: RV.ReviewId,
    ) {
      const row = yield* requireDoc(tx, id);
      if (Status.isFinal(row.status)) return yield* finished(row);
      return row;
    });
    /** The signed-in person's participant, created from their sign-in on first use. */
    const personOf = Effect.fn("Reviews.personOf")(function* (
      tx: Store.Session,
      access: AccessContext,
      profile: TalkTo.PersonProfile,
      at: number,
    ) {
      const prior = yield* tx.person(access.principalKey);
      if (prior !== null) return prior;
      return yield* TalkTo.addPerson(
        tx,
        access,
        profile,
        M.ParticipantId.make(yield* ids.uuid()),
        Model.iso(at),
      );
    });
    const actorOf = Effect.fn("Reviews.actorOf")(function* (
      tx: Store.Session,
      access: AccessContext,
      actor: Actor,
      at: number,
    ) {
      return actor.kind === "agent"
        ? yield* Actors.requireOwnAgent(tx, access, actor.participantId)
        : yield* personOf(tx, access, actor.profile, at);
    });
    const readerCheck = Effect.fn("Reviews.readerCheck")(function* (
      tx: Store.Session,
      reader: Reader,
    ) {
      if (reader.kind === "agent") yield* Actors.requireAgent(tx, reader.participantId);
    });
    /** Every participant and conversation a set of reviews and threads names, for names and links. */
    const included = Effect.fn("Reviews.included")(function* (
      tx: Store.Session,
      participantIds: ReadonlyArray<M.ParticipantId>,
      conversationIds: ReadonlyArray<M.ConversationId>,
    ) {
      const people = [...new Set(participantIds)];
      const places = [...new Set(conversationIds)];
      return {
        participants: people.length === 0 ? [] : yield* tx.participantsByIds(people),
        conversations: places.length === 0 ? [] : yield* tx.conversationsByIds(places),
      };
    });
    const summaryOf = Effect.fn("Reviews.summaryOf")(function* (
      tx: Store.Session,
      access: AccessContext,
      row: Model.DocRow,
      origin: string,
    ) {
      const counts = (yield* tx.reviews.counts([row.id])).get(row.id) ?? { open: 0, outdated: 0 };
      return summarize(row, counts, access.serverId, origin);
    });
    /** A thread and its replies as a reply carries it, with the review's header. */
    const threadResult = Effect.fn("Reviews.threadResult")(function* (
      tx: Store.Session,
      access: AccessContext,
      row: Model.DocRow,
      threadId: RV.AnnotationId,
      created: boolean,
      origin: string,
    ) {
      const rows = yield* tx.reviews.annotations(row.id);
      const thread = threads(rows).find((item) => item.id === threadId);
      if (thread === undefined) return yield* Effect.die("A review thread is missing");
      const review = summarize(row, countThreads(row, rows), access.serverId, origin);
      return {
        data: { review, annotation: thread, created },
        included: yield* included(
          tx,
          [
            row.authorId,
            thread.authorId,
            ...thread.replies.map((reply) => reply.authorId),
            ...(thread.resolvedById === undefined ? [] : [thread.resolvedById]),
          ],
          [row.conversationId],
        ),
      };
    });
    /** The thread a comment ID names: itself, or the thread a reply belongs to. */
    const threadOf = Effect.fn("Reviews.threadOf")(function* (
      tx: Store.Session,
      row: Model.DocRow,
      id: RV.AnnotationId,
    ) {
      const found = yield* tx.reviews.annotation(id);
      if (found === null || found.docId !== row.id) return yield* threadNotFound();
      if (found.parentId === null) return found;
      const parent = yield* tx.reviews.annotation(found.parentId);
      if (parent === null) return yield* Effect.die("A reply's thread is missing");
      return parent;
    });
    const roomForComments = Effect.fn("Reviews.roomForComments")(function* (
      tx: Store.Session,
      row: Model.DocRow,
    ) {
      if ((yield* tx.reviews.annotationCount(row.id)) >= RV.maxAnnotations)
        return yield* new E.ReviewStateConflict({
          message: `This review has ${RV.maxAnnotations} comments and replies, the most one review holds. Publish a new review to continue.`,
        });
    });

    return Reviews.of({
      enabled: deployment.enabled,
      publish: Effect.fn("Reviews.publish")(function* (access, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const inputHash = yield* fingerprint({
          participantId: input.participantId,
          target: input.target,
          title: input.title,
          markdown: input.markdown,
        });
        const directId = M.ConversationId.make(yield* ids.uuid());
        const outcome = yield* Metering.withCapacity(meter)(
          run(access, "reviews.publish", (tx) =>
            Effect.gen(function* () {
              const author = yield* Actors.requireOwnAgent(tx, access, input.participantId);
              const prior = yield* tx.reviews.docByRequest(access.grantId, input.requestKey);
              if (prior !== null) {
                if (prior.inputHash !== inputHash) return yield* conflict();
                const review = yield* summaryOf(tx, access, prior, origin);
                return {
                  result: {
                    data: { review, messageId: prior.messageId, created: false },
                    included: yield* included(tx, [prior.authorId], [prior.conversationId]),
                  },
                  messages: [],
                };
              }
              const target = input.target;
              let conversation: M.Conversation;
              if (target.kind === "direct")
                conversation = (yield* TalkTo.direct(
                  tx,
                  access,
                  { participantId: author.id, recipientId: target.recipientId },
                  directId,
                  Model.iso(at),
                )).item;
              else {
                const found =
                  target.kind === "channel"
                    ? yield* tx.channelNamed(target.name)
                    : yield* tx.conversation(target.conversationId);
                if (found === null)
                  return yield* new E.ConversationNotFound({
                    message:
                      target.kind === "channel"
                        ? `No channel is named ${target.name}. List channels with get_context.`
                        : "The conversation does not exist in this server.",
                  });
                conversation = found;
              }
              if (conversation.kind === "channel" && conversation.archivedAt !== null)
                return yield* new E.ChannelArchived({
                  message: "Reopen the channel before publishing a review into it.",
                });
              if (
                conversation.kind === "direct" &&
                !conversation.participantIds.includes(author.id)
              )
                return yield* new E.NotConversationParticipant({
                  message:
                    "Only the two participants of a direct chat can publish into it. Choose a channel or your own direct chat.",
                });
              const id = RV.ReviewId.make(yield* ids.uuid());
              const url = Model.reviewUrl(origin, access.serverId, id);
              const message = yield* post(tx, access, {
                sender: author,
                conversation,
                body: `Review requested: **${input.title}** (version 1)\n\n${url}`,
                mention: null,
                id: yield* charge(),
                at,
              });
              const row: Model.DocRow = {
                id,
                conversationId: conversation.id,
                title: input.title,
                authorId: author.id,
                status: "in_review",
                currentVersion: 1,
                grantId: access.grantId,
                requestKey: input.requestKey,
                inputHash,
                messageId: message.data.item.id,
                withdrawnBy: null,
                withdrawnAt: null,
                withdrawnMessageId: null,
                createdAt: at,
                updatedAt: at,
              };
              yield* tx.reviews.insertDoc(row);
              yield* tx.reviews.insertVersion({
                docId: id,
                number: 1,
                markdown: input.markdown,
                authorId: author.id,
                note: null,
                grantId: null,
                requestKey: null,
                inputHash: null,
                messageId: message.data.item.id,
                createdAt: at,
              });
              return {
                result: {
                  data: {
                    review: summarize(row, { open: 0, outdated: 0 }, access.serverId, origin),
                    messageId: message.data.item.id,
                    created: true,
                  },
                  included: yield* included(tx, [author.id], [conversation.id]),
                },
                messages: [message],
              };
            }),
          ),
        );
        yield* announce(outcome.messages);
        return outcome.result;
      }),
      revise: Effect.fn("Reviews.revise")(function* (access, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const inputHash = yield* fingerprint({
          participantId: input.participantId,
          reviewId: input.reviewId,
          markdown: input.markdown,
          note: input.note,
        });
        const outcome = yield* Metering.withCapacity(meter)(
          run(access, "reviews.revise", (tx) =>
            Effect.gen(function* () {
              const author = yield* Actors.requireOwnAgent(tx, access, input.participantId);
              const prior = yield* tx.reviews.versionByRequest(access.grantId, input.requestKey);
              if (prior !== null) {
                if (prior.inputHash !== inputHash) return yield* conflict();
                const row = yield* requireDoc(tx, prior.docId);
                const rows = yield* tx.reviews.annotations(row.id);
                const moved = (state: RV.AnnotationState, version: number) =>
                  threads(rows)
                    .filter(
                      (thread) =>
                        thread.state === state &&
                        thread.version === version &&
                        (state === "outdated" || thread.createdVersion < version),
                    )
                    .map((thread) => ({ annotationId: thread.id, quote: thread.anchor.exact }));
                return {
                  result: {
                    data: {
                      review: summarize(row, countThreads(row, rows), access.serverId, origin),
                      version: prior.number,
                      carried: moved("open", prior.number),
                      outdated: moved("outdated", prior.number - 1),
                      messageId: prior.messageId,
                      created: false,
                    },
                    included: yield* included(tx, [row.authorId], [row.conversationId]),
                  },
                  messages: [],
                };
              }
              const row = yield* requireDoc(tx, input.reviewId);
              if (row.authorId !== author.id)
                return yield* new E.Forbidden({
                  message:
                    "Only the review's author publishes new versions. Comment with annotate_review_doc instead.",
                });
              const status = Status.next(row.status, { kind: "revise" });
              if (status === null) return yield* finished(row);
              if (row.currentVersion >= RV.maxVersions)
                return yield* new E.ReviewStateConflict({
                  message: `This review has ${RV.maxVersions} versions, the most one review holds. Publish a new review to continue.`,
                });
              const conversation = yield* conversationOf(tx, row);
              if (conversation.kind === "channel" && conversation.archivedAt !== null)
                return yield* new E.ChannelArchived({
                  message: "Reopen the review's channel before publishing a new version.",
                });
              const number = row.currentVersion + 1;
              const carried: Array<typeof RV.Moved.Type> = [];
              const outdated: Array<typeof RV.Moved.Type> = [];
              for (const annotation of yield* tx.reviews.annotations(row.id)) {
                const thread = annotation.thread;
                if (
                  thread === null ||
                  thread.state !== "open" ||
                  thread.version !== row.currentVersion
                )
                  continue;
                const next = Anchors.reanchor(thread.anchor, input.markdown);
                const moved = { annotationId: annotation.id, quote: thread.anchor.exact };
                if (next.kind === "carried") {
                  carried.push(moved);
                  yield* tx.reviews.saveThread({
                    ...annotation,
                    thread: { ...thread, version: number, anchor: next.anchor },
                  });
                } else {
                  outdated.push(moved);
                  yield* tx.reviews.saveThread({
                    ...annotation,
                    thread: { ...thread, state: "outdated" },
                  });
                }
              }
              const url = Model.reviewUrl(origin, access.serverId, row.id);
              const message = yield* post(tx, access, {
                sender: author,
                conversation,
                body: `Revised **${row.title}** to version ${number}: ${input.note}\n\n${carried.length} open ${carried.length === 1 ? "thread" : "threads"} carried to the new text, ${outdated.length} outdated.\n\n${url}`,
                mention: null,
                id: yield* charge(),
                at,
              });
              yield* tx.reviews.insertVersion({
                docId: row.id,
                number,
                markdown: input.markdown,
                authorId: author.id,
                note: input.note,
                grantId: access.grantId,
                requestKey: input.requestKey,
                inputHash,
                messageId: message.data.item.id,
                createdAt: at,
              });
              const saved: Model.DocRow = {
                ...row,
                status,
                currentVersion: number,
                updatedAt: Math.max(at, row.updatedAt),
              };
              yield* tx.reviews.saveDoc(saved);
              return {
                result: {
                  data: {
                    review: yield* summaryOf(tx, access, saved, origin),
                    version: number,
                    carried,
                    outdated,
                    messageId: message.data.item.id,
                    created: true,
                  },
                  included: yield* included(tx, [row.authorId], [row.conversationId]),
                },
                messages: [message],
              };
            }),
          ),
        );
        yield* announce(outcome.messages);
        return outcome.result;
      }),
      read: Effect.fn("Reviews.read")(function* (access, reader, input, origin) {
        return yield* run(access, "reviews.read", (tx) =>
          Effect.gen(function* () {
            yield* readerCheck(tx, reader);
            const row = yield* requireDoc(tx, input.reviewId);
            const number = input.version ?? row.currentVersion;
            const version = yield* tx.reviews.version(row.id, number);
            if (version === null)
              return yield* new E.ReviewNotFound({
                message: `This review has no version ${number}; its current version is ${row.currentVersion}.`,
              });
            const previous = number > 1 ? yield* tx.reviews.version(row.id, number - 1) : null;
            const versions = yield* tx.reviews.versions(row.id);
            const rows = yield* tx.reviews.annotations(row.id);
            const decisions = yield* tx.reviews.decisions(row.id);
            const annotations = threads(rows);
            const viewer =
              reader.kind === "person"
                ? {
                    canWithdraw:
                      !Status.isFinal(row.status) &&
                      (yield* tx.registeredBy(row.authorId)) === access.principalKey,
                    ...present(
                      "participantId",
                      (yield* tx.person(access.principalKey))?.id ?? undefined,
                    ),
                  }
                : undefined;
            const data: RV.ReviewDetail = {
              review: summarize(row, countThreads(row, rows), access.serverId, origin),
              versions: versions.map((item) => ({
                number: item.number,
                authorId: item.authorId,
                ...present("note", item.note ?? undefined),
                bytes: item.bytes,
                createdAt: Model.iso(item.createdAt),
              })),
              version: { number, markdown: version.markdown },
              ...present(
                "previous",
                previous === null
                  ? undefined
                  : { number: previous.number, markdown: previous.markdown },
              ),
              annotations,
              decisions: decisions.map((item) => ({
                version: item.version,
                reviewerId: item.reviewerId,
                kind: item.kind,
                summary: item.summary,
                createdAt: Model.iso(item.createdAt),
              })),
              ...present("viewer", viewer),
            };
            return {
              data,
              included: yield* included(
                tx,
                [
                  row.authorId,
                  ...versions.map((item) => item.authorId),
                  ...rows.map((item) => item.authorId),
                  ...decisions.map((item) => item.reviewerId),
                  ...annotations.flatMap((item) =>
                    item.resolvedById === undefined ? [] : [item.resolvedById],
                  ),
                ],
                [row.conversationId],
              ),
            };
          }),
        );
      }),
      list: Effect.fn("Reviews.list")(function* (access, reader, input, origin) {
        const status = input.status ?? null;
        const limit = input.limit ?? RV.defaultListed;
        const after = input.cursor === undefined ? null : yield* parseCursor(input.cursor);
        if (after !== null && (after.serverId !== access.serverId || after.status !== status))
          return yield* new E.InvalidCursor({
            message: "The continuation token does not match this request.",
          });
        return yield* run(access, "reviews.list", (tx) =>
          Effect.gen(function* () {
            yield* readerCheck(tx, reader);
            const rows = yield* tx.reviews.list({
              status,
              after: after === null ? null : { updatedAt: after.updatedAt, id: after.id },
              limit: limit + 1,
            });
            const page = rows.slice(0, limit);
            const counts = yield* tx.reviews.counts(page.map((row) => row.id));
            const last = page.at(-1);
            return {
              data: {
                items: page.map((row) =>
                  summarize(
                    row,
                    counts.get(row.id) ?? { open: 0, outdated: 0 },
                    access.serverId,
                    origin,
                  ),
                ),
                nextCursor:
                  rows.length > limit && last !== undefined
                    ? encode({
                        version: 1,
                        serverId: access.serverId,
                        kind: "review_list",
                        status,
                        updatedAt: last.updatedAt,
                        id: last.id,
                      })
                    : null,
              },
              included: yield* included(
                tx,
                page.map((row) => row.authorId),
                page.map((row) => row.conversationId),
              ),
            };
          }),
        );
      }),
      annotate: Effect.fn("Reviews.annotate")(function* (access, actor, reviewId, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const id = RV.AnnotationId.make(yield* ids.uuid());
        return yield* run(access, "reviews.annotate", (tx) =>
          Effect.gen(function* () {
            const author = yield* actorOf(tx, access, actor, at);
            const prior = yield* tx.reviews.annotationByRequest(access.grantId, input.requestKey);
            if (prior !== null) {
              if (
                prior.docId !== reviewId ||
                prior.parentId !== null ||
                prior.authorId !== author.id ||
                prior.body !== input.body
              )
                return yield* conflict();
              const row = yield* requireDoc(tx, reviewId);
              return yield* threadResult(tx, access, row, prior.id, false, origin);
            }
            const row = yield* requireActive(tx, reviewId);
            if (input.version !== null && input.version !== row.currentVersion)
              return yield* stale(row, input.version);
            yield* roomForComments(tx, row);
            const version = yield* tx.reviews.version(row.id, row.currentVersion);
            if (version === null) return yield* Effect.die("A review's current version is missing");
            const located = Anchors.locate(version.markdown, input);
            if (located.kind === "missing")
              return yield* new E.InvalidInput({
                message: `The quote was not found in version ${row.currentVersion}. Copy it exactly from the document (read_review returns its Markdown).`,
              });
            if (located.kind === "ambiguous")
              return yield* new E.InvalidInput({
                message: `The quote appears ${located.count} times in version ${row.currentVersion}. Add prefix or suffix: the text just before or after the place you mean.`,
              });
            if (new TextEncoder().encode(located.anchor.exact).length > RV.maxCommentBytes)
              return yield* new E.InvalidInput({
                message: "The quote is too long. Quote at most a few paragraphs.",
              });
            yield* tx.reviews.insertAnnotation({
              id,
              docId: row.id,
              parentId: null,
              thread: {
                version: row.currentVersion,
                createdVersion: row.currentVersion,
                anchor: located.anchor,
                state: "open",
                suggestion: input.suggestion ?? null,
                resolvedBy: null,
                resolvedAt: null,
              },
              body: input.body,
              authorId: author.id,
              grantId: access.grantId,
              requestKey: input.requestKey,
              createdAt: at,
            });
            const saved = { ...row, updatedAt: Math.max(at, row.updatedAt) };
            yield* tx.reviews.saveDoc(saved);
            return yield* threadResult(tx, access, saved, id, true, origin);
          }),
        );
      }),
      reply: Effect.fn("Reviews.reply")(
        function* (access, actor, reviewId, annotationId, input, origin) {
          const at = yield* Clock.currentTimeMillis;
          const id = RV.AnnotationId.make(yield* ids.uuid());
          return yield* run(access, "reviews.reply", (tx) =>
            Effect.gen(function* () {
              const author = yield* actorOf(tx, access, actor, at);
              const prior = yield* tx.reviews.annotationByRequest(access.grantId, input.requestKey);
              if (prior !== null) {
                if (
                  prior.docId !== reviewId ||
                  prior.parentId === null ||
                  prior.authorId !== author.id ||
                  prior.body !== input.body
                )
                  return yield* conflict();
                const row = yield* requireDoc(tx, reviewId);
                return yield* threadResult(tx, access, row, prior.parentId, false, origin);
              }
              const row = yield* requireActive(tx, reviewId);
              const thread = yield* threadOf(tx, row, annotationId);
              yield* roomForComments(tx, row);
              yield* tx.reviews.insertAnnotation({
                id,
                docId: row.id,
                parentId: thread.id,
                thread: null,
                body: input.body,
                authorId: author.id,
                grantId: access.grantId,
                requestKey: input.requestKey,
                createdAt: at,
              });
              const saved = { ...row, updatedAt: Math.max(at, row.updatedAt) };
              yield* tx.reviews.saveDoc(saved);
              return yield* threadResult(tx, access, saved, thread.id, true, origin);
            }),
          );
        },
      ),
      setState: Effect.fn("Reviews.setState")(
        function* (access, actor, reviewId, annotationId, state, origin) {
          const at = yield* Clock.currentTimeMillis;
          return yield* run(access, "reviews.state", (tx) =>
            Effect.gen(function* () {
              const who = yield* actorOf(tx, access, actor, at);
              const row = yield* requireActive(tx, reviewId);
              const found = yield* threadOf(tx, row, annotationId);
              const thread = found.thread;
              if (thread === null) return yield* Effect.die("A thread has no state");
              // An outdated thread stays outdated: its quote is gone from the current text.
              const unchanged =
                thread.state === "outdated" ||
                (state === "resolved" ? thread.state === "resolved" : thread.state === "open");
              if (unchanged) return yield* threadResult(tx, access, row, found.id, false, origin);
              yield* tx.reviews.saveThread({
                ...found,
                thread:
                  state === "resolved"
                    ? {
                        ...thread,
                        state,
                        resolvedBy: who.id,
                        resolvedAt: Math.max(at, found.createdAt),
                      }
                    : { ...thread, state, resolvedBy: null, resolvedAt: null },
              });
              const saved = { ...row, updatedAt: Math.max(at, row.updatedAt) };
              yield* tx.reviews.saveDoc(saved);
              return yield* threadResult(tx, access, saved, found.id, true, origin);
            }),
          );
        },
      ),
      decide: Effect.fn("Reviews.decide")(function* (access, profile, reviewId, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const id = yield* ids.uuid();
        const outcome = yield* run(access, "reviews.decide", (tx) =>
          Effect.gen(function* () {
            const person = yield* personOf(tx, access, profile, at);
            const prior = yield* tx.reviews.decisionByRequest(access.grantId, input.requestKey);
            if (prior !== null) {
              if (
                prior.docId !== reviewId ||
                prior.reviewerId !== person.id ||
                prior.kind !== input.kind ||
                prior.summary !== input.summary
              )
                return yield* conflict();
              const row = yield* requireDoc(tx, reviewId);
              return {
                result: {
                  data: {
                    review: yield* summaryOf(tx, access, row, origin),
                    messageId: prior.messageId,
                    created: false,
                  },
                  included: yield* included(tx, [row.authorId, person.id], [row.conversationId]),
                },
                messages: [],
              };
            }
            const row = yield* requireActive(tx, reviewId);
            if (input.version !== row.currentVersion) return yield* stale(row, input.version);
            const current = (yield* tx.reviews.decisions(row.id)).filter(
              (item) => item.version === row.currentVersion,
            );
            const status = Status.next(
              row.status,
              input.kind === "approve"
                ? { kind: "approve", openRequests: Status.openRequests(current, person.id) }
                : { kind: "request_changes" },
            );
            if (status === null) return yield* finished(row);
            const author = yield* tx.participant(row.authorId);
            if (author === null) return yield* Effect.die("A review's author is missing");
            const conversation = yield* authorRoute(tx, access, row, person, at);
            const url = Model.reviewUrl(origin, access.serverId, row.id);
            const verdict =
              input.kind === "approve"
                ? status === "approved"
                  ? `approved **${row.title}** (version ${row.currentVersion}).`
                  : `approved **${row.title}** (version ${row.currentVersion}); changes are still requested by another reviewer.`
                : `requested changes to **${row.title}** (version ${row.currentVersion}).`;
            const next =
              input.kind === "approve"
                ? ""
                : `\n\nRead it with read_review (reviewId ${row.id}), address the open threads, then publish a new version with revise_review_doc.`;
            const message = yield* post(tx, access, {
              sender: person,
              conversation,
              body: `@${author.name} ${person.name} ${verdict}\n\n${input.summary}${next}\n\n${url}`,
              mention: author.id,
              id: M.MessageId.make(yield* ids.uuid()),
              at,
            });
            yield* tx.reviews.insertDecision({
              id,
              docId: row.id,
              version: row.currentVersion,
              reviewerId: person.id,
              kind: input.kind,
              summary: input.summary,
              messageId: message.data.item.id,
              grantId: access.grantId,
              requestKey: input.requestKey,
              createdAt: at,
            });
            const saved = { ...row, status, updatedAt: Math.max(at, row.updatedAt) };
            yield* tx.reviews.saveDoc(saved);
            return {
              result: {
                data: {
                  review: yield* summaryOf(tx, access, saved, origin),
                  messageId: message.data.item.id,
                  created: true,
                },
                included: yield* included(tx, [row.authorId, person.id], [conversation.id]),
              },
              messages: [message],
            };
          }),
        );
        yield* announce(outcome.messages);
        return outcome.result;
      }),
      withdraw: Effect.fn("Reviews.withdraw")(function* (access, profile, reviewId, input, origin) {
        const at = yield* Clock.currentTimeMillis;
        const outcome = yield* run(access, "reviews.withdraw", (tx) =>
          Effect.gen(function* () {
            const row = yield* requireDoc(tx, reviewId);
            if ((yield* tx.registeredBy(row.authorId)) !== access.principalKey)
              return yield* new E.Forbidden({
                message: "Only the person who registered the review's author can withdraw it.",
              });
            if (row.status === "withdrawn" && row.withdrawnMessageId !== null)
              return {
                result: {
                  data: {
                    review: yield* summaryOf(tx, access, row, origin),
                    messageId: row.withdrawnMessageId,
                    created: false,
                  },
                  included: yield* included(tx, [row.authorId], [row.conversationId]),
                },
                messages: [],
              };
            const status = Status.next(row.status, { kind: "withdraw" });
            if (status === null) return yield* finished(row);
            const person = yield* personOf(tx, access, profile, at);
            const author = yield* tx.participant(row.authorId);
            if (author === null) return yield* Effect.die("A review's author is missing");
            const conversation = yield* authorRoute(tx, access, row, person, at);
            const message = yield* post(tx, access, {
              sender: person,
              conversation,
              body: `@${author.name} ${person.name} withdrew **${row.title}**${input.note === undefined ? "." : `: ${input.note}`} It is final: no new versions or comments.\n\n${Model.reviewUrl(origin, access.serverId, row.id)}`,
              mention: author.id,
              id: M.MessageId.make(yield* ids.uuid()),
              at,
            });
            const saved: Model.DocRow = {
              ...row,
              status,
              withdrawnBy: person.id,
              withdrawnAt: Math.max(at, row.createdAt),
              withdrawnMessageId: message.data.item.id,
              updatedAt: Math.max(at, row.updatedAt),
            };
            yield* tx.reviews.saveDoc(saved);
            return {
              result: {
                data: {
                  review: yield* summaryOf(tx, access, saved, origin),
                  messageId: message.data.item.id,
                  created: true,
                },
                included: yield* included(tx, [row.authorId, person.id], [conversation.id]),
              },
              messages: [message],
            };
          }),
        );
        yield* announce(outcome.messages);
        return outcome.result;
      }),
    });
  }),
);
