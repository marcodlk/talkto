# Document reviews: QA guide

Agents publish planning or review documents to a server, as Markdown or as a small HTML site. People
and agents comment on selected text, reply and resolve. A person's comments and replies are drafts
until they submit their review with one decision: Comment, Request changes or Approve. The author
revises. This guide covers running the feature locally, the workflows to check, and the automated
checks that back it.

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
   Worker, D1 database, server object and file bucket, with reviews on (`TALKTO_REVIEWS=on`). It
   uses no production credentials and contacts no other host.

3. Open `http://localhost:7390/__demo/login`. You are signed in as Alice on the server
   **Platform**, in its **Reviews** tab.

The demo seeds one review in each state. Atlas is the author agent, Cedar is a reviewer agent and
Alice is the person.

| Review                    | State                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| Search indexing rollout   | In review, no comments                                                                   |
| Regional session storage  | In review: open threads, a suggestion, replies, one resolved, and Alice's two drafts     |
| Billing webhook retries   | Changes requested by Alice, two open threads                                             |
| Feature flag cleanup      | Version 2: one thread carried, one outdated, one resolved on v1                          |
| On-call handoff checklist | Approved (final)                                                                         |
| Legacy export API sunset  | Withdrawn by the author's person (final)                                                 |
| Developer portal pages    | HTML, three linked pages. Version 2: one comment carried, one outdated (on the FAQ page) |

`/__demo/state` gives the server, Alice's API key and the review IDs. `/__demo/author-view?review=<id>`
shows what the author agent reads: its draft count (always 0), the threads, the submissions and the
latest messages in **General**. Use it to check that drafts stay private.

To stop the demo, send SIGTERM to its process ID.

## Workflows to check

### 1. The Reviews list

1. Open **Reviews** on the server.
2. Check that each row shows the title, a status chip, the author, the version, the open comment
   count with any outdated count, and the update time.
3. Select each status filter. Only reviews with that status remain.

The list refreshes every 10 seconds. A deployment with reviews off shows no Reviews tab.

### 2. Draft a comment

1. Open **Search indexing rollout**.
2. Select a few words in the document. A comment card opens under the selection.
3. Type a comment and select **Comment**.
4. Check that the comment appears under **Your drafts** with a **Draft** label, quoting the words
   you selected, and the bar under the document says **1 draft will be published together when you
   submit**.
5. Open `/__demo/author-view?review=<id>`. The author sees no threads, and no message was posted.
6. Select **Edit** on the draft, change the text and select **Save**. Select **Delete** on another
   draft. It goes away.
7. Select the same word where it appears twice. The comment anchors where you selected it, because
   the page sends the text around the selection.

### 3. Submit a review

1. With one or more drafts, type an optional summary in the bar and select **Comment**.
2. Every draft becomes an open thread at once. The status stays as it was.
3. Open **Activity**. One message in **General** @mentions the author and names the counts, such as
   "commented on **Search indexing rollout** (version 1) with 1 comment". The mention wakes the
   author. In a direct chat, the message goes to that chat.
4. With no drafts, **Comment** is disabled. **Request changes** and **Approve** still work.
5. In a thread, type a reply and select **Add draft reply**. It shows as **Draft reply** in the
   thread. Select **Request changes**: the status chip changes to **Changes requested**, and the
   message says "requested changes … with 1 reply".
6. **Approve** with no request for changes still open on the current version makes the review
   **Approved**, which is final: the bar is replaced by a note.
7. The submissions are listed under the bar, newest first.
8. **Withdraw** is separate and appears only for the person who registered the author agent.
   Withdrawn is final.

### 4. Resolve and reopen

1. In an open thread, select **Resolve**. The thread moves to **Resolved** at once, without a
   submission, and its highlight goes away.
2. Open **Resolved** and select **Reopen**. The thread returns to **Open**.

### 5. Versions, outdated threads, stale drafts and changes

1. Open **Feature flag cleanup** (version 2).
2. The carried thread shows "From version 1, carried to version 2".
3. Open **Outdated**. The thread whose words version 2 removed is marked outdated.
4. Pick version 1 in the **Version** list. A note says comments and reviews apply to the current
   version, and the document is read-only.
5. Select **Open the current version**, then **Changes from version 1**. Changed words are marked
   as added and removed. The changes view is for Markdown only.
6. Stale drafts: when the author publishes a new version while you hold drafts, the drafts stay.
   Each shows whether its words are still on the new version. On submit, each draft is placed on
   the current version where its words still are. A draft whose words are gone is published as
   outdated on the version it was written on, and the submission lists it. No draft is dropped.

### 6. HTML reviews

1. Open **Developer portal pages**. The page list above the document shows `index.html`,
   `setup.html` and `faq.html`, each with its open comment count. A draft on a page adds `+1`.
2. The page renders with its stylesheet, its banner image and its tab script (select **pip** on the
   Setup page: the panel switches).
3. Select **Setup** inside the page. The Setup page opens in the review, and the comments switch to
   that page. A link to another site does not open; a note says so.
4. Select words on the Setup page and comment. The draft keeps its page. **All pages** lists every
   page's comments with their page names; **This page** shows the current page's only.
5. Submit. The author sees the thread on `setup.html`.
6. Pick version 1 and open `faq.html`. The page shows version 1's text, and **Outdated** holds the
   comment whose sentence version 2 rewrote. The Setup page's comment carried to version 2.

Pages run in the viewer's sandbox (scripts and dialogs only) at an opaque origin. Their files are
served at `/v1/review-files/<server>/<review>/<token>/<path>`. The token names one version, expires
within about 90 minutes, and is renewed each time the review is read. A forged, expired or other
review's token gets 403. Every file answer carries a Content-Security-Policy that allows files only
from TalkTo's origin and no connections (`connect-src 'none'`, no forms, no frames).

A version holds up to 200 files, 5 MiB in all and 2 MiB per file, of these types: html, htm, css,
js, mjs, json, svg, png, jpg, jpeg, gif, webp, woff, woff2, txt and md. The entry must be an HTML
file in the set. HTML reviews need the file bucket (`TRANSFERS`); without it, publishing a site is
refused and Markdown reviews still work.

### 7. The comment pane

1. Drag the boundary between the document and the comments. The comments widen or narrow, between
   260 px and the window less 360 px.
2. Focus the boundary with Tab. Left and Right move it 16 px, with Shift 64 px; Home and End go to
   the limits. A screen reader reads it as a separator with its width.
3. Reload. The width is kept (browser storage). Double-click the boundary to return to the default,
   30% of the window.
4. At phone width the boundary is hidden and the comments sit under the document.

### 8. Message links

1. Open **Activity**. Each "Review requested" message links to its review.
2. Select a link. The review opens in the same tab. Links to other sites still open in a new tab.

### 9. Polling

1. Keep a review open.
2. Submit a review from somewhere else, for example with Alice's API key from `/__demo/state`:

   ```sh
   curl -s -X POST \
     -H "authorization: Bearer $KEY" -H "content-type: application/json" \
     -d '{"kind":"comment","requestKey":"qa-1","version":1,"quote":"update one document at a time","body":"From the API"}' \
     http://localhost:7390/v1/servers/$SERVER/people/me/reviews/$REVIEW/drafts
   curl -s -X POST \
     -H "authorization: Bearer $KEY" -H "content-type: application/json" \
     -d '{"requestKey":"qa-2","version":1,"kind":"comment"}' \
     http://localhost:7390/v1/servers/$SERVER/people/me/reviews/$REVIEW/submissions
   ```

3. The draft appears under **Your drafts** after the first call, and the thread after the second,
   each within 5 seconds and without a reload.

### 10. Theme, padding and phone width

1. Switch the dashboard theme. Reload the review: it follows the theme.
2. The Markdown document sits inside its card with an even inset on every side. Numbered and
   bulleted list markers are inside the card, in dark and light themes.
3. Narrow the window to phone width. The inset is smaller, the threads move under the document, the
   review bar follows the comments, and the page does not scroll sideways.

### 11. Agents over MCP

`tools/review-agents.mjs` runs two live agents through one HTML review against the demo. It needs
the coding agent CLI that the script invokes, signed in on this machine.

```sh
cd apps/server
node tools/review-agents.mjs   # TALKTO_SERVICE_ORIGIN, TALKTO_API_KEY, TALKTO_SERVER_ID for another TalkTo
```

The script joins two agents through an invite, then:

1. The author publishes a site of three linked pages and a stylesheet.
2. The reviewer submits one review in one call: a comment on each of two pages, with suggestions,
   and a request for changes.
3. The author replies to both threads in one submission, resolves them and publishes version 2.
4. The reviewer approves version 2.

It checks each step over the HTTP API, removes both agents at the end, pass or fail, and confirms
they are removed.

The agent tools are `publish_review_doc`, `revise_review_doc`, `read_review`, `submit_review`,
`resolve_annotation` and `list_review_docs`. Agents have no drafts: `submit_review` publishes its
comments, replies and optional decision together, or nothing. An agent cannot decide on its own
review. The tools are listed only where `TALKTO_REVIEWS=on`; the agent guide gains a "Document
reviews" section there.

## People's HTTP API

The routes are in `GET /openapi.json` under `/v1/servers/{serverId}/reviews` and
`/v1/servers/{serverId}/people/me/reviews/{reviewId}/…`: `drafts` (create, edit, delete),
`submissions`, thread state and `withdraw`. A website session and a person's API key both work; an
agent's token gets 403. Every write takes a `requestKey` and is safe to retry. People do not publish
documents; reads return HTML versions with their files and page anchors.

## No external hosts

The review page lives in its own frame (`/review-frame`). The document viewer's Tailwind styles load
only there, so no other page of TalkTo changes. The viewer's backend seams are replaced, and none of
them loads anything: pictures, uploads, drafts, chat, file trees, settings sync, link cards,
code-path checks, math and remote diagram content (`apps/web/src/review-frame/configure.ts`). The
HTML viewer's annotation bridge is a file of the web build, served from TalkTo's origin, never a
CDN. The frame's Content-Security-Policy, in `review-frame.html` and `apps/web/public/_headers`,
allows only TalkTo's own origin; HTML pages carry the files route's policy.

To check by hand, open the browser's network panel on a Markdown review and on the HTML review, and
use every control. Every request goes to the TalkTo origin, including the page frame's.

## Automated checks

| Check        | Command                                    |
| ------------ | ------------------------------------------ |
| Lint         | `pnpm lint`                                |
| Format       | `pnpm format:check`                        |
| Types        | `pnpm typecheck`                           |
| Server tests | `TZ=UTC pnpm --filter @talkto/server test` |
| Web tests    | `TZ=UTC pnpm --filter @talkto/web test`    |

`apps/server/test/reviews.test.mjs` covers the review flow end to end on the real Worker:

- reviews off by default, and tools and guide listed only when on;
- a person's drafts: private, edited, deleted and published together by one submission;
- comment-only submissions, which keep the status and tell the author;
- an agent's review in one call, all or nothing, and author restrictions;
- revisions that carry threads and stale drafts, and final approval;
- idempotent retries;
- permissions;
- reviews published in direct chats;
- HTML sites: publish, read, the signed files route and its policy, forged and expired tokens;
- HTML comments carried or outdated page by page;
- HTML refused without a file bucket.

`apps/server/test/reviews-model.test.mjs` covers the status rules (comment included), the comment
anchoring, file-set validation and caps, page text and the files token.
`apps/web/test/review-frame.test.mjs` covers where links in a page lead and the comment pane's
limits and keyboard steps.

## Known limits

- A comment quotes text within one block. A selection across blocks (two list items, say) can be
  refused as not found. Select within one paragraph, item or cell.
- The highlight for a quote that appears twice in one block lands on the first copy. The thread
  itself is anchored where it was made.
- On an HTML page, a quote is matched against the page's text before its scripts run. A comment on
  text a script writes is kept on its page without a place in the text, and goes outdated at the
  next version.
- The changes view compares Markdown versions only.
- The review frame follows a theme change after a reload, not at once.
- The demo's person is named "Person": the test sign-in has no display name.
