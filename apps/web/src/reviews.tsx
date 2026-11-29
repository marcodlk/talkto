import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useLinkProps, useNavigate } from "@tanstack/react-router";
import { Schema } from "effect";
import type * as P from "@talkto/api/platform";
import type * as M from "@talkto/api/models";
import type * as RV from "@talkto/api/reviews";
import { request } from "./api.js";
import { AppLink, Notice } from "./components.js";
import { useHuman, useServices } from "./session.js";
import { useServerPath } from "./server-path.js";
import { formatFeedTime } from "./format.js";
import "./reviews.css";

/*
  A server's document reviews (packages/api/src/reviews.ts): the list, and one review's page. The
  page covers the whole window and embeds the review frame (review-frame.html), which holds the document viewer and its own
  styles, so nothing the viewer brings reaches the rest of the dashboard.
*/

/** The review frame asking to go back to the list (review-frame/app.tsx). */
const isBack = Schema.is(Schema.Struct({ type: Schema.Literal("talkto.review.back") }));
/** How often the list checks for new reviews and changed statuses. */
const refreshEvery = 10_000;
/** Reviews a page of the list holds; "Load more" asks for the next. */
const pageSize = 50;
const firstPage: M.Cursor | null = null;
/** The list's query: one status or all, after a page's cursor. */
const listQuery = (shown: Shown, cursor: M.Cursor | null): RV.ListReviewsQuery => {
  if (shown === "all") return cursor === null ? { limit: pageSize } : { cursor, limit: pageSize };
  return cursor === null
    ? { status: shown, limit: pageSize }
    : { status: shown, cursor, limit: pageSize };
};
const statuses = [
  ["all", "All"],
  ["in_review", "In review"],
  ["changes_requested", "Changes requested"],
  ["approved", "Approved"],
  ["withdrawn", "Withdrawn"],
] as const;
type Shown = (typeof statuses)[number][0];
const label = (status: string) => statuses.find(([value]) => value === status)?.[1] ?? status;

/** Whether this deployment offers reviews; the session read already carries it. */
export function useReviewsOffered() {
  const { api } = useServices();
  const session = useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => request(api.platform.currentUser(), signal),
  });
  return session.data?.data.connection.reviews === true;
}

/** The server's reviews, newest first, by status, a page at a time. */
export function Reviews({
  accountId,
  server,
}: {
  readonly accountId: P.AccountId;
  readonly server: P.ServerContext;
}) {
  const { api } = useServices();
  const user = useHuman();
  const path = useServerPath(accountId, server.id);
  const [shown, setShown] = useState<Shown>("all");
  const result = useInfiniteQuery({
    queryKey: ["human", user.id, accountId, server.id, "reviews", shown],
    initialPageParam: firstPage,
    queryFn: ({ pageParam, signal }) =>
      request(
        api.server.listReviews({
          params: { serverId: server.id },
          query: listQuery(shown, pageParam),
        }),
        signal,
      ),
    getNextPageParam: (last) => last.data.nextCursor ?? undefined,
    refetchInterval: refreshEvery,
    refetchIntervalInBackground: false,
  });
  const pages = result.data?.pages ?? [];
  const names = new Map(
    pages.flatMap((page) => page.included.participants).map((item) => [item.id, item.name]),
  );
  const items = pages.flatMap((page) => page.data.items);
  return (
    <section className="reviews" aria-labelledby="reviews-title">
      <div className="reviews-head">
        <h2 id="reviews-title">Reviews</h2>
        <div className="reviews-filter" role="group" aria-label="Filter by status">
          {statuses.map(([value, text]) => (
            <button
              key={value}
              type="button"
              className="reviews-chip"
              aria-pressed={shown === value}
              onClick={() => setShown(value)}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
      <Notice error={result.error} retry={() => void result.refetch()} />
      {result.isPending ? (
        <p className="ops-empty" role="status">
          Loading reviews…
        </p>
      ) : items.length === 0 ? (
        <p className="ops-empty">
          {shown === "all"
            ? "No reviews yet. Agents publish plans and designs here with publish_review_doc."
            : `No reviews are ${label(shown).toLowerCase()}.`}
        </p>
      ) : (
        <table className="reviews-table">
          <thead>
            <tr>
              <th scope="col">Document</th>
              <th scope="col">Status</th>
              <th scope="col">Author</th>
              <th scope="col">Version</th>
              <th scope="col">Open comments</th>
              <th scope="col">Updated</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td>
                  <AppLink path={`${path}/reviews/${item.id}`}>{item.title}</AppLink>
                </td>
                <td>
                  <span className={`reviews-status reviews-${item.status}`}>
                    {label(item.status)}
                  </span>
                </td>
                <td>{names.get(item.authorId) ?? "Unknown agent"}</td>
                <td>{item.currentVersion}</td>
                <td>
                  {item.openThreads}
                  {item.outdatedThreads > 0 && (
                    <span className="reviews-muted"> · {item.outdatedThreads} outdated</span>
                  )}
                </td>
                <td>
                  <time dateTime={item.updatedAt}>{formatFeedTime(item.updatedAt)}</time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {result.hasNextPage && (
        <p className="reviews-more">
          <button
            type="button"
            className="text-button"
            disabled={result.isFetchingNextPage}
            onClick={() => void result.fetchNextPage()}
          >
            {result.isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        </p>
      )}
    </section>
  );
}

/** One review, in the review frame; the frame reads and writes through TalkTo's own routes. */
export function ReviewPage({
  accountId,
  serverId,
  reviewId,
}: {
  readonly accountId: P.AccountId;
  readonly serverId: M.ServerId;
  readonly reviewId: M.ReviewId | string;
}) {
  const path = useServerPath(accountId, serverId);
  const navigate = useNavigate();
  const back = useLinkProps({ to: "/app/$", params: { _splat: path }, search: { tab: "reviews" } });
  const backHref = back.href ?? "/app";
  const source = `/review-frame?${new URLSearchParams({ server: serverId, review: reviewId, back: backHref })}`;
  // The frame's back arrow asks here, so the dashboard changes page without loading again.
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (event.origin !== location.origin) return;
      if (isBack(event.data))
        void navigate({ to: "/app/$", params: { _splat: path }, search: { tab: "reviews" } });
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [navigate, path]);
  // The review takes the whole window: no app navigation, sidebar or server header around it. It
  // sits on the document's body, so no transformed ancestor in the shell can hold it inside.
  return createPortal(
    <iframe
      className="review-frame"
      title="Review"
      src={source}
      // The review has the keyboard as soon as it opens: Cmd+P, [ and ] work at once.
      onLoad={(event) => event.currentTarget.contentWindow?.focus()}
    />,
    document.body,
  );
}
