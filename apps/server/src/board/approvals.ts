import { Effect } from "effect";
import * as M from "@talkto/api/models";
import * as E from "@talkto/api/errors";
import type * as T from "@talkto/api/tasks";
import type * as RV from "@talkto/api/reviews";
import type { AccessContext } from "../access.js";
import type * as Store from "../persistence.js";
import * as ReviewModel from "../reviews/model.js";
import * as ReviewStatus from "../reviews/status.js";
import { present } from "../present.js";
import * as Domain from "./domain.js";
import * as Model from "./model.js";
import * as Thread from "./thread.js";

/**
 * A task's approval through a document review (migrations/task-reviews.sql). The agent that blocks
 * a task for approval names a review it authored (update_task block with reviewId), or publishes
 * the review for a task it holds (publish_review_doc with task). The board owns the link: the
 * review's own rules stay in reviews/, and what a review's outcome does to the task is decided here
 * and applied through the board's domain (`Domain.decide`), inside the review's own transaction.
 *
 * - The review is approved: the block is approved, as a person approving it on the Board would.
 * - Changes are requested: the task stays blocked, and a note in its thread points at the review.
 * - The review is withdrawn: the block is declined.
 * - A new version changes nothing on the task.
 *
 * A link is live while the task is blocked by the claim it was made for (`epoch`). Anything else
 * that ends the block (a person deciding it on the Board, a cancel) leaves the link in place for
 * both sides to show, and the review's later outcome changes nothing on the task. So settling is
 * idempotent: a retried or repeated outcome finds no live link and does nothing.
 */

/** Where a task's approval through its review stands (`T.TaskReview.approval`). */
export type Approval = "waiting" | "approved" | "declined" | "decided_on_board" | "ended";
/** The link still decides the task's block: it is blocked by the claim the link was made for. */
export const isLive = (link: Model.ReviewLink, task: Model.TaskRow) =>
  task.state === "blocked" && task.blockKind === "needs_approval" && task.leaseEpoch === link.epoch;
export const approval = (link: Model.ReviewLink, task: Model.TaskRow): Approval =>
  link.settled !== null
    ? link.settled
    : isLive(link, task)
      ? "waiting"
      : task.decidedAt !== null && task.decidedAt >= link.linkedAt
        ? "decided_on_board"
        : "ended";

/** What settling needs from its caller's composition. */
export interface Deps extends Thread.PostDeps {
  /** `TALKTO_BOARD=on`: off, a review settles nothing on the task. */
  readonly board: boolean;
}
/** What happened to a review that may settle its task. */
export type Outcome =
  | { readonly kind: "approved" }
  | { readonly kind: "changes_requested" }
  | { readonly kind: "withdrawn" };

const refused = (message: string) => new E.InvalidInput({ message });
/** A review that decides a task is approved by a person only, as the task itself is on the Board. */
export const personOnly = () =>
  new E.Forbidden({
    message:
      "This review decides a task's approval, so only a person can approve it, on the TalkTo dashboard. You can still comment or request changes.",
  });
const taskName = (row: Pick<Model.TaskRow, "number">) => `T-${row.number}`;

/**
 * Link `reviewId` to the claimed task its author blocks (or is about to block) for approval. The
 * review must be the agent's own and still open; a review approves one task. A task's earlier link
 * is replaced. Refusals write nothing.
 */
export const link = Effect.fn("Approvals.link")(function* (
  tx: Store.Session,
  input: {
    readonly task: Model.TaskRow;
    readonly reviewId: M.ReviewId;
    readonly agentId: M.ParticipantId;
    readonly at: number;
  },
) {
  const review = yield* tx.reviews.doc(input.reviewId);
  if (review === null)
    return yield* refused(
      "No review with this reviewId exists on this server. Publish it with publish_review_doc first, or publish it with task to block this task in one call.",
    );
  if (review.authorId !== input.agentId)
    return yield* refused(
      "Only the review's author can ask approval through it. Publish your own review for this task.",
    );
  if (ReviewStatus.isFinal(review.status))
    return yield* refused(
      `This review is ${review.status}, so it can no longer decide anything. Publish a new review for this task.`,
    );
  const prior = yield* tx.board.reviewLinkOf(input.reviewId);
  if (prior !== null && prior.taskId !== input.task.id) {
    const other = yield* tx.board.task(prior.taskId);
    return yield* refused(
      `This review already decides the approval of task ${other === null ? "another task" : taskName(other)}; a review approves one task. Publish another review for this one.`,
    );
  }
  yield* tx.board.putReviewLink({
    taskId: input.task.id,
    reviewId: input.reviewId,
    epoch: input.task.leaseEpoch,
    linkedBy: input.agentId,
    linkedAt: input.at,
    settled: null,
    settledAt: null,
  });
});

/**
 * What a review's outcome does to the task it approves, inside the review's transaction: nothing
 * unless the link is live and the board is on. Returns the thread messages to announce, and fills
 * `box` with what the board must announce after the commit (`Thread.announce`).
 */
export const settle = Effect.fn("Approvals.settle")(function* (
  tx: Store.Session,
  box: Domain.Outbox,
  access: AccessContext,
  deps: Deps,
  input: {
    readonly reviewId: M.ReviewId;
    readonly outcome: Outcome;
    /** Who approved, requested changes or withdrew. */
    readonly by: M.Participant;
    readonly title: string;
    readonly version: number;
    readonly url: string;
    readonly at: number;
  },
) {
  const none: ReadonlyArray<M.Outcome<M.Created<M.Message>>> = [];
  if (!deps.board) return none;
  const settings = yield* tx.board.settings();
  if (settings === null || !settings.enabled || settings.channelId === null) return none;
  const found = yield* tx.board.reviewLinkOf(input.reviewId);
  if (found === null) return none;
  const task = yield* tx.board.task(found.taskId);
  if (task === null || !isLive(found, task)) return none;
  const named = `**${input.title}** (version ${input.version})`;
  const body =
    input.outcome.kind === "approved"
      ? `${input.by.name} approved the review ${named}, so this task's approval is granted.\n\n${input.url}`
      : input.outcome.kind === "withdrawn"
        ? `${input.by.name} withdrew the review ${named}, so this task's approval is declined.\n\n${input.url}`
        : `${input.by.name} requested changes to the review ${named}. The task stays blocked until the review is approved: revise it with revise_review_doc.\n\n${input.url}`;
  const message = yield* Thread.post(tx, box, access, deps, {
    sender: input.by,
    channelId: settings.channelId,
    task,
    kind: input.outcome.kind === "changes_requested" ? "note" : "decision",
    body: M.MessageBody.make(body),
    at: input.at,
    // TalkTo's echo of a submission or withdrawal that was already counted.
    metered: false,
  });
  if (input.outcome.kind === "changes_requested") return [message];
  if (input.by.kind !== "person") return yield* personOnly();
  const decision = input.outcome.kind === "approved" ? "approved" : "declined";
  yield* Domain.decide(
    tx,
    box,
    deps.ids,
    task,
    decision,
    { kind: "person", id: input.by.id },
    "by_review",
    input.at,
  );
  yield* tx.board.settleReviewLink(task.id, decision, input.at);
  return [message];
});

/** Where links point: the dashboard origin and the server. */
export interface Place {
  readonly origin: string;
  readonly serverId: M.ServerId;
}
/** A task's review, as the task side shows it. */
export const taskReview = (
  place: Place,
  linked: Model.LinkedReview,
  task: Model.TaskRow,
): T.TaskReview => ({
  id: linked.link.reviewId,
  title: linked.title,
  status: linked.status,
  approval: approval(linked.link, task),
  url: ReviewModel.reviewUrl(place.origin, place.serverId, linked.link.reviewId),
});
/** A review's task, as the review side shows it. */
export const reviewTask = (place: Place, linked: Model.LinkedTask): RV.ReviewTask => {
  const { task } = linked;
  return {
    id: task.id,
    number: task.number,
    title: task.title,
    state: task.state,
    approval: approval(linked.link, task),
    ...present(
      "decision",
      task.decision !== null && task.decidedBy !== null && task.decidedAt !== null
        ? { kind: task.decision, byId: task.decidedBy, at: Model.iso(task.decidedAt) }
        : null,
    ),
    url: Model.taskUrl(place.origin, place.serverId, task.number),
  };
};
