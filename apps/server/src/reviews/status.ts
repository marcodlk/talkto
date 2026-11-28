import type * as RV from "@talkto/api/reviews";

/**
 * A review's status as a transition table. Every change to a review is one event; the table says
 * which status it leads to from each status, and a status with no entry for an event refuses it.
 * Approved and withdrawn have no entries: nothing leaves them.
 */

/** What can happen to a review. */
export type Event =
  /** A reviewer published comments or replies and decided nothing: the status stays. */
  | { readonly kind: "comment" }
  /** A reviewer asked for changes to the current version. */
  | { readonly kind: "request_changes" }
  /**
   * A reviewer approved the current version. `openRequests` counts the other reviewers whose latest
   * decision on the current version still asks for changes (`openRequests`).
   */
  | { readonly kind: "approve"; readonly openRequests: number }
  /** The author published a new version. */
  | { readonly kind: "revise" }
  /** The author's person withdrew the review. */
  | { readonly kind: "withdraw" };

type Step = (event: Event) => RV.Status;
const active: Partial<Record<Event["kind"], Step>> = {
  request_changes: () => "changes_requested",
  approve: (event) =>
    event.kind === "approve" && event.openRequests > 0 ? "changes_requested" : "approved",
  // A new version clears earlier decisions for status purposes; they stay as history.
  revise: () => "in_review",
  withdraw: () => "withdrawn",
};
/** From each status, the events it allows and where each leads. */
export const transitions: Readonly<Record<RV.Status, Partial<Record<Event["kind"], Step>>>> = {
  // Comments alone lead nowhere: the review stays where it is.
  in_review: { ...active, comment: () => "in_review" },
  changes_requested: { ...active, comment: () => "changes_requested" },
  approved: {},
  withdrawn: {},
};

/** The status an event leads to, or null when the status refuses it. */
export const next = (status: RV.Status, event: Event): RV.Status | null =>
  transitions[status][event.kind]?.(event) ?? null;

/** Whether nothing leaves this status. */
export const isFinal = (status: RV.Status) => Object.keys(transitions[status]).length === 0;

/**
 * Reviewers other than `reviewer` whose latest decision on one version asks for changes.
 * Submissions are given oldest first; a reviewer's later approval replaces their own earlier
 * request, and a submission of comments only replaces nothing.
 */
export const openRequests = (
  submissions: ReadonlyArray<{ readonly reviewerId: string; readonly kind: RV.SubmissionKind }>,
  reviewer: string,
): number => {
  const latest = new Map<string, RV.SubmissionKind>();
  // Comments decide nothing: a reviewer's latest decision stands until they make another.
  for (const item of submissions)
    if (item.kind !== "comment") latest.set(item.reviewerId, item.kind);
  latest.delete(reviewer);
  return [...latest.values()].filter((kind) => kind === "request_changes").length;
};
