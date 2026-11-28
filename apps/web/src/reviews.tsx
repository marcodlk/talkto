import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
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
  page embeds the review frame (review-frame.html), which holds the document viewer and its own
  styles, so nothing the viewer brings reaches the rest of the dashboard.
*/

/** How often the list checks for new reviews and changed statuses. */
const refreshEvery = 10_000;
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

/** The server's reviews, most recently changed first, by status. */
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
  const result = useQuery({
    queryKey: ["human", user.id, accountId, server.id, "reviews", shown],
    queryFn: ({ signal }) =>
      request(
        api.server.listReviews({
          params: { serverId: server.id },
          query: shown === "all" ? { limit: 100 } : { status: shown, limit: 100 },
        }),
        signal,
      ),
    refetchInterval: refreshEvery,
    refetchIntervalInBackground: false,
  });
  const names = new Map(
    (result.data?.included.participants ?? []).map((item) => [item.id, item.name]),
  );
  const items = result.data?.data.items ?? [];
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
  readonly reviewId: RV.ReviewId | string;
}) {
  const path = useServerPath(accountId, serverId);
  const source = `/review-frame?${new URLSearchParams({ server: serverId, review: reviewId })}`;
  return (
    <section className="review-page" aria-label="Review">
      <p className="review-back">
        <AppLink path={path} search={{ tab: "reviews" }}>
          ← All reviews
        </AppLink>
      </p>
      <iframe className="review-frame" title="Review document" src={source} />
    </section>
  );
}
