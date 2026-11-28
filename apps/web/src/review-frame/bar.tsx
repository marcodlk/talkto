import type { ReactNode } from "react";
import type * as RV from "@talkto/api/reviews";
import { rowState } from "../board-model.js";
import { folderOf, nameOf } from "./files.js";
import { spotOf, type Spot } from "./surface.js";

/*
  The review's slim top bar: back to the reviews, the title, its status and the task it decides,
  the version, the steps through files with comments, the page width presets and the Annotate or
  Interact switch for HTML, and Submit review with the number of drafts it publishes.
*/

/** Annotate: a click comments on what it lands on. Interact: the page works as it does anywhere. */
export type Mode = "annotate" | "interact";
/** The widths an HTML page lays out at: the room there is, or a screen's width scaled to fit. */
export const presets = ["fit", "1280", "768", "390"] as const;
export type Preset = (typeof presets)[number];

const mod =
  typeof navigator !== "undefined" && /Mac|iP(hone|ad)/u.test(navigator.platform) ? "⌘" : "Ctrl+";

/** A review status as people read it. */
export const statusLabel = (status: string) =>
  status === "in_review"
    ? "In review"
    : status === "changes_requested"
      ? "Changes requested"
      : status === "approved"
        ? "Approved"
        : status === "withdrawn"
          ? "Withdrawn"
          : status;

/** Where a task's approval through this review stands, in one sentence. */
const approvalText = (task: RV.ReviewTask, name: (id: string | undefined) => string) => {
  const decided =
    task.decision === undefined
      ? ""
      : ` ${name(task.decision.byId)} ${task.decision.kind} it on the Board.`;
  return task.approval === "waiting"
    ? "Approving this review approves the task; withdrawing it declines the task."
    : task.approval === "approved"
      ? "This review approved the task."
      : task.approval === "declined"
        ? "Withdrawing this review declined the task."
        : task.approval === "decided_on_board"
          ? `The task was decided on the Board, not by this review.${decided}`
          : "The task ended before anyone decided.";
};

/** The task this review decides, as a small chip that opens it on the Board. */
export function TaskChip({
  task,
  name,
}: {
  readonly task: RV.ReviewTask;
  readonly name: (id: string | undefined) => string;
}) {
  // As the Board names it: a blocked task "needs you".
  const state = rowState({ state: task.state, stalled: false }).label;
  const about = approvalText(task, name);
  return (
    // The frame shares the dashboard's origin: the task opens in the dashboard itself.
    <a
      className={`rv-task rf-task-${task.approval}`}
      href={task.url}
      target="_top"
      title={`T-${task.number} ${task.title}. ${state}. ${about}`}
      aria-label={`Task T-${task.number} ${task.title}, ${state}. ${about}`}
    >
      T-{task.number}
      <span className="rv-task-state">{state}</span>
    </a>
  );
}

/**
 * Previous, "N of M", next: the files with comments or drafts. The arrows never move while
 * stepping: the count sits in a slot of fixed width in tabular figures, and nothing else sits
 * between the arrows.
 */
export function Steps({
  index,
  total,
  onStep,
}: {
  readonly index: number | null;
  readonly total: number;
  readonly onStep: (direction: 1 | -1) => void;
}) {
  return (
    <div
      className="rv-steps"
      role="group"
      aria-label="Files with comments or drafts"
      title="Files with comments or drafts ( [ and ] )"
    >
      <button
        type="button"
        aria-label="Previous file with comments"
        disabled={total === 0}
        onClick={() => onStep(-1)}
      >
        ‹
      </button>
      <span className="rv-steps-slot" aria-live="polite">
        {index ?? "–"} of {total}
      </span>
      <button
        type="button"
        aria-label="Next file with comments"
        disabled={total === 0}
        onClick={() => onStep(1)}
      >
        ›
      </button>
    </div>
  );
}

export function TopBar({
  backHref,
  onBack,
  review,
  name,
  version,
  files,
  steps,
  path,
  counts,
  preset,
  onPreset,
  mode,
  onMode,
  drafts,
  submitOpen,
  onSubmit,
}: {
  readonly backHref: string | null;
  readonly onBack: () => void;
  readonly review: RV.ReviewSummary;
  readonly name: (id: string | undefined) => string;
  readonly version: ReactNode;
  /** The tree button of a review with many files. */
  readonly files: {
    readonly total: number;
    readonly open: boolean;
    readonly onToggle: () => void;
  } | null;
  readonly steps: ReactNode;
  readonly path: string | null;
  readonly counts: ReactNode;
  readonly preset: Preset | null;
  readonly onPreset: (preset: Preset) => void;
  readonly mode: Mode | null;
  readonly onMode: (mode: Mode) => void;
  readonly drafts: number;
  readonly submitOpen: boolean;
  readonly onSubmit: (at: Spot) => void;
}) {
  return (
    <header className="rv-bar">
      <a
        className="rv-back"
        href={backHref ?? "/app"}
        target="_top"
        aria-label="All reviews"
        title="All reviews"
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
          event.preventDefault();
          onBack();
        }}
      >
        ←
      </a>
      <div className="rv-title">
        <h1 title={review.title}>{review.title}</h1>
        <span className={`rf-chip rf-${review.status}`}>{statusLabel(review.status)}</span>
        {review.task !== undefined && <TaskChip task={review.task} name={name} />}
      </div>
      <span className="rv-sep" aria-hidden />
      {version}
      {files !== null && (
        <button
          type="button"
          className="rv-files"
          aria-pressed={files.open}
          aria-label={`Files, ${files.total}`}
          title={`Files (${mod}P filters)`}
          onClick={files.onToggle}
        >
          ☰ <span className="rv-muted">{files.total}</span>
        </button>
      )}
      {steps}
      {path !== null && (
        <span className="rv-path" title={path}>
          {folderOf(path) !== "" && <span className="rv-dir">{folderOf(path)}/</span>}
          <b>{nameOf(path)}</b>
          {counts}
        </span>
      )}
      <span className="rv-grow" />
      {preset !== null && (
        <div className="rv-seg rv-presets" role="group" aria-label="Page width">
          {presets.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={preset === value}
              title={
                value === "fit"
                  ? "The page at the width there is"
                  : `The page at ${value} pixels, scaled to fit`
              }
              onClick={() => onPreset(value)}
            >
              {value === "fit" ? "Fit" : value}
            </button>
          ))}
        </div>
      )}
      {mode !== null && (
        <div
          className="rv-seg rv-mode"
          role="group"
          aria-label="Annotate or interact"
          title={`${mod}⇧A switches. Escape returns to Interact.`}
        >
          <button
            type="button"
            data-mode="annotate"
            aria-pressed={mode === "annotate"}
            onClick={() => onMode("annotate")}
          >
            ✎ Annotate
          </button>
          <button
            type="button"
            data-mode="interact"
            aria-pressed={mode === "interact"}
            onClick={() => onMode("interact")}
          >
            ↖ Interact
          </button>
        </div>
      )}
      <button
        type="button"
        className={drafts > 0 ? "rv-submit rv-has" : "rv-submit"}
        aria-expanded={submitOpen}
        onClick={(event) => onSubmit(spotOf(event.currentTarget.getBoundingClientRect()))}
      >
        Submit review{drafts > 0 && <span className="rv-n">{drafts}</span>}
      </button>
    </header>
  );
}
