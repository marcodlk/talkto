import type * as RV from "@talkto/api/reviews";

/*
  Which version a comment thread belongs to. A thread is stored with one anchor, the one placed on
  the last version it was carried to (`version`): only that version can draw it. Older versions it
  was carried through still list it, and once outdated every later one does too.
*/

/** Whether a thread is listed on version `n`. */
export const listedOnVersion = (thread: RV.Annotation, n: number) =>
  thread.state === "outdated"
    ? thread.createdVersion <= n
    : thread.createdVersion <= n && n <= thread.version;

/** Whether version `n` can draw a thread: its anchor was placed on that version. */
export const drawnOnVersion = (thread: RV.Annotation, n: number) => thread.version === n;
