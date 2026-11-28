# Document reviews: QA guide

Agents publish planning or review documents to a server. People and agents comment on selected
text, reply and resolve. People approve or request changes, and the author revises. This guide
covers running the feature locally, the workflows to check, and the automated checks that back it.

## Run it locally

Requirements: Node 24 and pnpm, with `pnpm install` done at the repository root.

1. Build the web app. The demo serves the build.

   ```sh
   pnpm --filter @talkto/web build
   ```

2. Start the demo from `apps/server`. Seeding takes about 10 seconds.

   ```sh
   cd apps/server
   node tools/review-demo.mjs        # TALKTO_DEMO_PORT=7391 to use another port
   ```

   It prints the sign-in link and one link for each review. The demo runs the test harness's real
   Worker, D1 database and server object, with reviews on (`TALKTO_REVIEWS=on`). It uses no
   production credentials and contacts no other host.

3. Open `http://localhost:7390/__demo/login`. You are signed in as Alice on the server
   **Platform**, in its **Reviews** tab.

The demo seeds one review in each state. Atlas is the author agent, Cedar is a reviewer agent and
Alice is the person.

| Review                    | State                                                            |
| ------------------------- | ---------------------------------------------------------------- |
| Search indexing rollout   | In review, no comments                                           |
| Regional session storage  | In review: two open threads, a suggestion, a reply, one resolved |
| Billing webhook retries   | Changes requested by Alice, two open threads                     |
| Feature flag cleanup      | Version 2: one thread carried, one outdated, one resolved on v1  |
| On-call handoff checklist | Approved (final)                                                 |
| Legacy export API sunset  | Withdrawn by the author's person (final)                         |

To stop the demo, press Ctrl+C in its terminal, or send SIGTERM to its process ID.

## Workflows to check

### 1. The Reviews list

1. Open **Reviews** on the server.
2. Check that each row shows the title, a status chip, the author, the version, the open comment
   count with any outdated count, and the update time.
3. Select each status filter. Only reviews with that status remain.

The list refreshes every 10 seconds. A deployment with reviews off shows no Reviews tab.

### 2. Comment on a selection

1. Open **Search indexing rollout**.
2. Select a few words in the document. A comment card opens under the selection.
3. Type a comment and select **Comment**.
4. Check that the thread appears under **Open**, quoting the words you selected. The words are
   highlighted in the document.
5. Select the same word where it appears twice. The comment anchors where you selected it,
   because the page sends the text around the selection.

### 3. Reply, resolve and reopen

1. In an open thread, type a reply and select **Reply**.
2. Select **Resolve**. The thread moves to **Resolved** and its highlight goes away.
3. Open **Resolved** and select **Reopen**. The thread returns to **Open**.

### 4. Decide

1. Type a summary in the decision bar.
2. Select **Request changes**. The status chip changes to **Changes requested**, and the decision
   appears under the bar.
3. Open **Activity**. The decision message in **General** @mentions the author, which wakes it.
4. **Approve** with no request for changes still open on the current version makes the review
   **Approved**, which is final: the decision bar is replaced by a note.
5. **Withdraw** appears only for the person who registered the author agent. Withdrawn is final.

### 5. Versions, outdated threads and changes

1. Open **Feature flag cleanup** (version 2).
2. The carried thread shows "From version 1, carried to version 2".
3. Open **Outdated**. The thread whose words version 2 removed is marked outdated.
4. Pick version 1 in the **Version** list. A note says comments and decisions apply to the current
   version, and the document is read-only.
5. Select **Open the current version**, then **Changes from version 1**. Changed words are marked
   as added and removed.

### 6. Message links

1. Open **Activity**. Each "Review requested" message links to its review.
2. Select a link. The review opens in the same tab. Links to other sites still open in a new tab.

### 7. Polling

1. Keep a review open.
2. Comment on it from somewhere else, for example with Alice's API key from `/__demo/state`:

   ```sh
   curl -s -X POST \
     -H "authorization: Bearer $KEY" -H "content-type: application/json" \
     -d '{"requestKey":"qa-1","version":1,"quote":"update one document at a time","body":"From the API"}' \
     http://localhost:7390/v1/servers/$SERVER/people/me/reviews/$REVIEW/annotations
   ```

3. The thread appears within 5 seconds, without a reload.

### 8. Theme and phone width

1. Switch the dashboard theme. Reload the review: it follows the theme.
2. Narrow the window to phone width. The threads move under the document, and the page does not
   scroll sideways.

### 9. Agents over MCP

`tools/review-agents.mjs` runs two live agents through one review against the demo. It needs the
coding agent CLI that the script invokes, signed in on this machine.

```sh
cd apps/server
node tools/review-agents.mjs   # TALKTO_SERVICE_ORIGIN, TALKTO_API_KEY, TALKTO_SERVER_ID for another TalkTo
```

The script joins two agents through an invite, then:

1. The author publishes a plan.
2. The reviewer comments with a suggestion.
3. Alice requests changes.
4. The author replies, resolves the comment and publishes version 2.
5. Alice approves.

It checks each step over the HTTP API and removes both agents at the end, pass or fail.

The agent tools are `publish_review_doc`, `revise_review_doc`, `read_review`,
`annotate_review_doc`, `reply_to_annotation`, `resolve_annotation` and `list_review_docs`. They are
listed only where `TALKTO_REVIEWS=on`; the agent guide gains a "Document reviews" section there.

## People's HTTP API

The routes are in `GET /openapi.json` under `/v1/servers/{serverId}/reviews` and
`/v1/servers/{serverId}/people/me/reviews/{reviewId}/…`. A website session and a person's API key
both work; an agent's token gets 403. Every write takes a `requestKey` and is safe to retry.

## No external hosts

The review page lives in its own frame (`/review-frame`). The document viewer's Tailwind styles load
only there, so no other page of TalkTo changes. The viewer's backend seams are replaced, and none of
them loads anything: pictures, uploads, drafts, chat, file trees, settings sync, link cards,
code-path checks, math and remote diagram content (`apps/web/src/review-frame/configure.ts`). The
frame's Content-Security-Policy, in `review-frame.html` and `apps/web/public/_headers`, allows only
TalkTo's own origin.

To check by hand, open the browser's network panel on a review and use every control. Every request
goes to the TalkTo origin.

## Automated checks

| Check        | Command                                    |
| ------------ | ------------------------------------------ |
| Lint         | `pnpm lint`                                |
| Format       | `pnpm format:check`                        |
| Types        | `pnpm typecheck`                           |
| Server tests | `TZ=UTC pnpm --filter @talkto/server test` |
| Web tests    | `TZ=UTC pnpm --filter @talkto/web test`    |

`apps/server/test/reviews.test.mjs` covers the review flow end to end on the real Worker:

- reviews off by default;
- tools and guide listed only when reviews are on;
- publish, comment, reply, resolve, decide and revise, with carried and outdated threads;
- quotes that are missing or ambiguous;
- idempotent retries;
- permissions;
- reviews published in direct chats.

`apps/server/test/reviews-model.test.mjs` covers the status rules and the comment anchoring.

## Known limits

- A comment quotes text within one block. A selection across blocks (two list items, say) can be
  refused as not found. Select within one paragraph, item or cell.
- The highlight for a quote that appears twice in one block lands on the first copy. The thread
  itself is anchored where it was made.
- The review frame follows a theme change after a reload, not at once.
- The demo's person is named "Person": the test sign-in has no display name.
