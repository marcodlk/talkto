import type * as RV from "@talkto/api/reviews";
import { rowState } from "../board-model.js";

/*
  The task a review decides the approval of, in the review's header (board/approvals.ts on the
  server): its number and title linking to its Board page, its state, and where the approval stands.
*/

/** The task whose approval this review decides, and where that approval stands. */
export function TaskLine({
  task,
  name,
}: {
  readonly task: RV.ReviewTask;
  readonly name: (id: string | undefined) => string;
}) {
  const decided =
    task.decision === undefined
      ? ""
      : ` ${name(task.decision.byId)} ${task.decision.kind} it on the Board.`;
  const approval =
    task.approval === "waiting"
      ? "Approving this review approves the task; withdrawing it declines the task."
      : task.approval === "approved"
        ? "This review approved the task."
        : task.approval === "declined"
          ? "Withdrawing this review declined the task."
          : task.approval === "decided_on_board"
            ? `The task was decided on the Board, not by this review.${decided}`
            : "The task ended before anyone decided.";
  return (
    <p className="rf-task">
      <span className={`rf-chip rf-task-${task.approval}`}>Task</span>
      {/* The frame shares the dashboard's origin: the task opens in the dashboard itself. */}
      <a href={task.url} target="_top">
        T-{task.number} {task.title}
      </a>
      {/* As the Board names it: a blocked task "needs you". */}
      <span>{rowState({ state: task.state, stalled: false }).label}</span>
      <span>{approval}</span>
    </p>
  );
}
