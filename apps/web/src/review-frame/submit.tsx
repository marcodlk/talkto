import type * as RV from "@talkto/api/reviews";
import { statusLabel } from "./bar.js";
import { plural, when } from "./comments.js";

/*
  Submit review: the reader's summary, the decision and the drafts it publishes. A decision is on
  the version on screen, so Approve and Request changes wait while an older version is shown.
*/

const final = (status: string) => status === "approved" || status === "withdrawn";

// Submission kinds arrive as strings (a newer server may add one): unknown kinds read generically.
const verbs = new Map([
  ["comment", "Commented"],
  ["request_changes", "Requested changes"],
  ["approve", "Approved"],
]);
const chips = new Map([
  ["comment", "in_review"],
  ["request_changes", "changes_requested"],
  ["approve", "approved"],
]);
const decisions = [
  ["comment", "Comment", "Publish your drafts; the status stays."],
  ["request_changes", "Request changes", "The author revises before approval."],
  ["approve", "Approve", "Approve this version."],
] as const;

/**
 * Why a decision cannot be made on the version shown, or null when it can: a decision is on the
 * version the reader read, and only the current version is decided.
 */
export const decisionHold = (shown: number, current: number): string | null =>
  shown === current
    ? null
    : `You are reading version ${shown}. Open version ${current} to approve it or request changes.`;

/**
 * The reader's review: an optional summary, Comment, Request changes or Approve, and the drafts it
 * publishes. Withdraw is for the person who registered the author. Earlier submissions follow.
 */
export function SubmitSurface({
  data,
  shown,
  name,
  busy,
  text,
  onText,
  decision,
  onDecision,
  onSubmit,
  onWithdraw,
}: {
  readonly data: RV.ReviewDetail;
  /** The version on screen: a decision is on it. */
  readonly shown: number;
  readonly name: (id: string | undefined) => string;
  readonly busy: boolean;
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly decision: RV.SubmissionKind;
  readonly onDecision: (kind: RV.SubmissionKind) => void;
  readonly onSubmit: () => void;
  readonly onWithdraw: () => void;
}) {
  const review = data.review;
  const open = !final(review.status);
  const drafts = data.drafts;
  const outdated = drafts.filter((item) => item.fit === "outdated").length;
  const quoteOf = (draft: RV.Draft) =>
    draft.anchor?.exact ??
    data.annotations.find((thread) => thread.id === draft.annotationId)?.anchor.exact ??
    "";
  const files = new Set(drafts.flatMap((item) => (item.page === undefined ? [] : [item.page])));
  const hold = decisionHold(shown, review.currentVersion);
  const held = hold !== null && decision !== "comment";
  return (
    <div className="rv-submit-pop">
      {open ? (
        <>
          <textarea
            aria-label="Review summary"
            placeholder={`Summary of your review of version ${review.currentVersion} (optional)`}
            rows={3}
            value={text}
            onChange={(event) => onText(event.target.value)}
          />
          <fieldset className="rv-decisions">
            <legend className="rv-visually-hidden">Decision</legend>
            {decisions.map(([kind, title, about]) => (
              <label key={kind} className={`rv-decision rv-decision-${kind}`}>
                <input
                  type="radio"
                  name="decision"
                  value={kind}
                  checked={decision === kind}
                  disabled={hold !== null && kind !== "comment"}
                  onChange={() => onDecision(kind)}
                />
                <span>
                  <b>{title}</b> <span className="rv-muted">{about}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {hold !== null && (
            <p className="rf-note" role="status">
              {hold}
            </p>
          )}
          <div className="rv-going">
            <p>
              <strong>
                {drafts.length === 0 ? "No drafts" : plural(drafts.length, "draft", "drafts")}
              </strong>
              {drafts.length > 0
                ? ` ${files.size > 1 ? `across ${files.size} files ` : ""}go out with this review`
                : " to publish"}
              {outdated > 0
                ? `; ${plural(outdated, "is", "are")} no longer in version ${review.currentVersion} and go out as outdated`
                : ""}
              .
            </p>
            {drafts.length > 0 && (
              <ul>
                {drafts.map((item) => (
                  <li key={item.id}>
                    {item.page !== undefined && <span className="rv-path-small">{item.page}</span>}{" "}
                    {item.kind === "reply" ? "Reply on " : ""}
                    {quoteOf(item).slice(0, 60)}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="rv-foot">
            {data.viewer?.canWithdraw === true ? (
              <button
                type="button"
                className="rf-quiet rv-withdraw"
                disabled={busy}
                onClick={onWithdraw}
              >
                Withdraw review
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              className="rv-primary"
              disabled={busy || held || (decision === "comment" && drafts.length === 0)}
              title={
                held
                  ? hold
                  : decision === "comment" && drafts.length === 0
                    ? "Comment on the document first"
                    : undefined
              }
              onClick={onSubmit}
            >
              Submit review
            </button>
          </div>
        </>
      ) : (
        <p className="rf-final">
          This review is {statusLabel(review.status).toLowerCase()}. It is final.
        </p>
      )}
      {data.submissions.length > 0 && (
        <ol className="rf-history" aria-label="Earlier reviews">
          {data.submissions
            .slice()
            .reverse()
            .map((item) => (
              <li key={item.id}>
                <span className={`rf-chip rf-${chips.get(item.kind) ?? "in_review"}`}>
                  {verbs.get(item.kind) ?? "Reviewed"}
                </span>{" "}
                <strong>{name(item.reviewerId)}</strong> on version {item.version},{" "}
                <time dateTime={item.createdAt}>{when(item.createdAt)}</time>
                {item.comments + item.replies > 0
                  ? `, ${[
                      ...(item.comments > 0 ? [plural(item.comments, "comment", "comments")] : []),
                      ...(item.replies > 0 ? [plural(item.replies, "reply", "replies")] : []),
                    ].join(" and ")}`
                  : ""}
                {item.summary === undefined ? "" : `: ${item.summary}`}
              </li>
            ))}
        </ol>
      )}
    </div>
  );
}
