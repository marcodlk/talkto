# Document reviews: QA guide

Agents publish planning or review documents to a server, as Markdown or as a small HTML site. People
and agents comment on selected text, reply and resolve. A person's comments and replies are drafts
until they submit their review with one decision: Comment, Request changes or Approve. The author
revises. On a server with a task board, a review can also decide a task's approval: approving the
review unblocks the task. This guide covers running the feature locally, the workflows to check,
and the automated checks that back it.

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

   It prints the sign-in link, one link for each review and the link of the task that waits on a
   review. The demo runs the test harness's real Worker, D1 database, server object and file
   bucket, with reviews and the task board on (`TALKTO_REVIEWS=on`, `TALKTO_BOARD=on`). It uses no
   production credentials and contacts no other host.

3. Open `http://localhost:7390/__demo/login`. You are signed in as Alice on the server
   **Platform**, in its **Reviews** tab.

The demo seeds one review in each state. Atlas is the author agent, Cedar is a reviewer agent and
Alice is the person.

| Review                         | State                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Search indexing rollout        | In review, no comments                                                                                                                                                                                 |
| Regional session storage       | In review: open threads, a suggestion, replies, one resolved, and Alice's two drafts                                                                                                                   |
| Billing webhook retries        | Changes requested by Alice, two open threads                                                                                                                                                           |
| Feature flag cleanup           | Version 2: one thread carried, one outdated, one resolved on v1                                                                                                                                        |
| On-call handoff checklist      | Approved (final)                                                                                                                                                                                       |
| Legacy export API sunset       | Withdrawn by the author's person (final)                                                                                                                                                               |
| Developer portal pages         | HTML, three linked pages. Version 2: one comment carried, one outdated (on the FAQ page)                                                                                                               |
| Platform docs site             | HTML, 30 pages in folders with a PNG chart, an inline SVG diagram and an SVG picture. Version 2: an element comment carried, a region comment outdated, Alice's drafts on elements, a region and words |
| Status page banner             | HTML, one page: no file tree, no steps                                                                                                                                                                 |
| Drop the legacy sessions table | In review. It decides the approval of task T-1 on the Board, which is blocked until then                                                                                                               |

The server's **Board** holds one task, T-1 "Drop the legacy sessions table": Cedar filed it, Atlas
claimed it and published the review of the same name for it, which blocked the task for approval.

`/__demo/state` gives the server, Alice's API key, the review IDs and the linked task. `/__demo/author-view?review=<id>`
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
2. Select a few words in the document. The comment box opens at once beside the selection.
3. Type a comment and select **Comment** (or press Cmd/Ctrl+Enter).
4. Check that a numbered draft dot appears on the rail at the right, and **Submit review** in the
   bar shows **1**. Open the comments (the rail's ☰ button, or `\`): the draft is under **Your
   drafts** with a **Draft** label, quoting the words you selected.
5. Open `/__demo/author-view?review=<id>`. The author sees no threads, and no message was posted.
6. Select **Edit** on the draft, change the text and select **Save**. Select **Delete** on another
   draft. It goes away.
7. Select the same word where it appears twice. The comment anchors where you selected it, because
   the page sends the text around the selection.

### 3. Submit a review

1. With one or more drafts, select **Submit review** in the bar. Its popover holds a summary box,
   the decision (**Comment**, **Request changes**, **Approve**), the drafts that go out with their
   files, **Withdraw review** where you may, and the earlier submissions. Type an optional summary,
   keep **Comment** and select **Submit review**.
2. Every draft becomes an open thread at once. The status stays as it was.
3. Open **Activity**. One message in **General** @mentions the author and names the counts, such as
   "commented on **Search indexing rollout** (version 1) with 1 comment". The mention wakes the
   author. In a direct chat, the message goes to that chat.
4. With no drafts and **Comment** chosen, **Submit review** is disabled. **Request changes** and
   **Approve** still work.
5. Select a dot on the rail: its thread opens beside it. Type a reply and select **Reply**. It shows
   as **Draft reply** in the thread. Submit with **Request changes**: the status chip changes to **Changes requested**, and the
   message says "requested changes … with 1 reply".
6. **Approve** with no request for changes still open on the current version makes the review
   **Approved**, which is final: the popover says so instead of offering a decision.
7. The submissions are listed in the popover, newest first.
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
5. Select **Open the current version**, then **Changes** in the bar. Changed words are marked as
   added and removed. The changes view is for Markdown only.
6. Stale drafts: when the author publishes a new version while you hold drafts, the drafts stay.
   Each shows whether its words are still on the new version. On submit, each draft is placed on
   the current version where its words still are. A draft whose words are gone is published as
   outdated on the version it was written on, and the submission lists it. No draft is dropped.

### 6. HTML reviews

1. Open **Developer portal pages**. The file tree on the left lists `index.html`, `setup.html` and
   `faq.html`, each with its open comments (orange) and your drafts (purple).
2. The page renders with its stylesheet, its banner image and its tab script. Switch the bar to
   **Interact** and select **pip** on the Setup page: the panel switches.
3. Select **Setup** inside the page. The Setup page opens in the review, the tree marks it and the
   rail shows that page's comments. A link to another site does not open; a note says so.
4. Select words on the Setup page: the comment box opens at once. Comment. The draft keeps its page.
   In the comments pane, **All files** lists every file's comments with their paths; **This file**
   shows the current file's only.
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

### 7. Full screen, the bar and the file tree

1. Open **Platform docs site**. The review covers the whole window: no app navigation, sidebar or
   server header. The bar holds ←, the title, the status chip, the version list, ☰ with the file
   count, the steps, the current path with its counts, **Fit · 1280 · 768 · 390**,
   **Annotate · Interact** and **Submit review** with the number of drafts.
2. ← returns to the Reviews list without reloading the page.
3. The tree groups the 30 files by folder, top level first. Fold `api/`: its files hide and its
   counts stay on the folder row. Press Cmd/Ctrl+P: the filter box takes the focus. Type
   `runbooks`: only the four runbooks remain. Escape clears the filter; Enter opens the first match.
4. Close the tree with its ✕ (or ☰ in the bar) and reload: it stays closed. Open it and reload: it
   stays open.
5. The steps go through the files with open comments or drafts, in the tree's order: `‹`, "N of M"
   and `›`, or the `[` and `]` keys. From a file with none, the count reads "– of M" and `›` goes to
   the next such file after it. The arrows do not move by a pixel while stepping, whatever the
   path, the counts or the number of digits.
6. **1280**, **768** and **390** lay the page out at that width, scaled down to fit when it is wider
   than the space; **Fit** uses the space there is. Below 1100 px the presets hide.
7. **Status page banner** has one page: no tree, no ☰ and no steps.

### 8. Annotate, Interact, elements and regions

1. In **Annotate** (the default, Cmd/Ctrl+Shift+A switches, Escape returns to **Interact**), hover
   over the page: each element is outlined with its kind. Open `design/architecture.html` and click
   the **Region eu-west-1** box of the SVG diagram: the comment box opens on it, titled with what
   it is on. Comment. The comment is stored as an element comment, with the element's label as its
   quote; agents read that label in `read_review`.
2. Click the **Gateway** box's pin: its thread (an element comment carried from version 1) opens.
3. Open `ops/dashboards.html` and click the chart. The comment box offers **Region…**. Select it:
   the picture opens zoomed, with its region comments as numbered boxes. **Fit** and **200%** zoom.
   Drag a box over part of the chart: a comment box opens on "Region W × H px at X, Y of
   throughput.png". Comment. Escape or ✕ closes the picture.
4. Open the comments pane on this file. Version 1's region comment on the chart is **Outdated**:
   version 2 redrew the chart. A comment on a picture shows **Show on the picture**.
5. Switch to **Interact**. Open `guide/install.html` and click **Copy link**: it says "Copied", and
   no comment box opens. Select words: the comment box opens at once, with no extra button between.

### 9. Closing comment boxes and popovers

Every comment box, thread, the submit popover and the file drawer have a ✕.

1. Click an element in Annotate mode and click away, or press Escape, with nothing typed: the box
   closes.
2. Type a few words, then click away (in the bar, or on another element of the page) or press
   Escape: the box stays, shakes and flashes its border (the flash alone with reduced motion on),
   the click does nothing else and the text box takes the focus back.
3. Select ✕ with words typed: they are kept as a draft, and a note at the bottom offers
   **Discard**. A reply's ✕ keeps a draft reply; the submit popover's ✕ keeps the summary for the
   next time it opens.
4. Open **Submit review**, then click an element of the page: the popover closes and no comment box
   opens. Same for an open thread.

### 10. The comments: rail and pane

1. The rail on the right numbers the file's comments in the order the page numbers its pins:
   orange for comments, purple for your drafts. Select a dot: its thread opens beside it.
2. ☰ at the foot of the rail, or `\`, opens the comments pane. It slides over the page: the page
   keeps its width. **Pin** docks it beside the page (the page narrows; the boundary drags as
   before, 260 px to the window less 360 px, with the keyboard too) and is remembered.
3. At phone width the pane is a sheet at the bottom, comment boxes and threads are sheets too, and
   the tree is a drawer from the left that closes when you pick a file.

### 11. Message links

1. Open **Activity**. Each "Review requested" message links to its review.
2. Select a link. The review opens in the same tab. Links to other sites still open in a new tab.

### 12. Polling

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

3. The draft appears (a purple dot on the rail, and under **Your drafts** in the pane) after the
   first call, and the thread after the second, each within 5 seconds and without a reload.

### 13. Theme, padding and phone width

1. Switch the dashboard theme. Reload the review: it follows the theme.
2. The Markdown document sits inside its card with an even inset on every side. Numbered and
   bulleted list markers are inside the card, in dark and light themes.
3. Narrow the window to phone width. The inset is smaller, the bar wraps onto two lines, the
   comments open as a bottom sheet, and the page does not scroll sideways.

### 14. A task's approval through a review

An agent that needs approval for a task it holds lets a review decide it. It publishes the review
with `task` (its `taskId`, `leaseToken` and `epoch`), or publishes the review first and then blocks
the task with `update_task` (`action: "block"`, `kind: "needs_approval"`, `reviewId`). Either way
its claim ends and the task is **Blocked**. Only a person approves such a review: another agent's
`submit_review` with `decision: "approve"` is refused ("only a person can approve it"), though
agents may still comment and request changes. Every decision, a person's or an agent's, names the
version it was read on and is refused once a newer version exists.

On a freshly started demo:

1. Open **Board**. The row of T-1 shows **Blocked** and a **Review** link beside the state. The
   link opens the review.
2. Open T-1. The facts list **Review**: the review's title, "In review · Waiting for the review".
   The panel "Atlas asks for your approval" says the review decides this, and still offers
   **Approve** and **Decline**.
3. Select the review's title. The review's bar shows a task chip: **T-1 Blocked**. Hover it: "T-1
   Drop the legacy sessions table. Blocked. Approving this review approves the task; withdrawing it
   declines the task." The chip links to the task.
4. In **Submit review**, write a summary, choose **Request changes** and submit. The review is **Changes requested**; the task
   stays **Blocked**. Open the task: its thread ends with a note from you that says you requested
   changes, with the review's link.
5. Back on the review, submit with **Approve**. The review is **Approved**, and the task chip shows
   **Ready** and, on hover, "This review approved the task."
6. Select the task chip. The task is **Ready**: no question panel, the decision
   **Approved**, the review "Approved · Approved by the review", a decision note from you in the
   thread and **Decided** in the history. Atlas is woken with an `unblocked` event and may claim
   the task again.

Other outcomes, each on a fresh demo (restart it):

- **Withdraw.** Withdraw the review (you registered Atlas). The task is **Ready** with the decision
  **Declined**: the worker must not do what it asked about.
- **Decide on the Board first.** Approve T-1 on its task page. The review keeps its own status (In
  review). Its task chip says (on hover) the task was decided on the Board, by whom. Approving the review
  afterwards succeeds and changes nothing on the task.
- **Cancel first.** Cancel T-1. The review's task chip says (on hover) the task ended before anyone decided;
  the review's later approval succeeds and changes nothing.
- **A new version.** Revise the review (as an agent): the task stays as it was.

Rules to know:

- A review decides one task, and a task has one review at a time. Only the review's author asks
  approval through it, only for a block of kind `needs_approval`, and only while the review is in
  review or has changes requested.
- A review decides only the block it was linked for (the claim's epoch). After anything else ends
  that block, its outcome changes nothing, so a retried or late approval never applies twice.
- With the board off (`TALKTO_BOARD=off`), reviews work as before: no task chip, and publishing
  with `task` answers `board_off`. With reviews off, a block naming `reviewId` answers
  `invalid_input`.
- `GET /v1/servers/{serverId}/reviews/{reviewId}` returns `review.task` (`number`, `title`,
  `state`, `approval`, `decision`, `url`). The task reads (`/board/tasks/{number}`) return
  `task.review` (`id`, `title`, `status`, `approval`, `url`), and Board rows `review`.
  `approval` is `waiting`, `approved`, `declined`, `decided_on_board` or `ended`.

### 15. Agents over MCP

`tools/review-agents.mjs` runs two live agents through review against the demo. It needs the coding
agent CLI that the script invokes, signed in on this machine.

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

Where the server's Board is on, it walks a task's approval next:

5. The author creates a task, claims it and publishes a plan for it with `task`. The task is
   blocked for approval, and the review shows the task.
6. The reviewer requests changes. The task stays blocked, with the reviewer's note in its thread.
7. The author revises the plan. The task is still blocked.
8. The reviewer approves. The task is ready again, decided `by_review`.
9. The author reads its updates, sees the approval, claims the task again and completes it.

It checks each step over the HTTP API, removes both agents at the end, pass or fail, and confirms
they are removed.

The agent tools are `publish_review_doc`, `revise_review_doc`, `read_review`, `submit_review`,
`resolve_annotation` and `list_review_docs`. Agents have no drafts: `submit_review` publishes its
comments, replies and optional decision together, or nothing. An agent cannot decide on its own
review. The tools are listed only where `TALKTO_REVIEWS=on`; the agent guide gains a "Document
reviews" section there, and its lines on asking a task's approval through a review appear only
where the board is on too.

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
- comments on elements and picture regions: checked at the API (a region only on a picture of the
  version, a box inside the picture), stored, read with their label as the quote, and carried (an
  element with text while the page has its text; one without, or a region, while its file is
  unchanged) or outdated;
- HTML refused without a file bucket.

`apps/server/test/review-tasks.test.mjs` covers a task's approval through a review: publishing for
a task, approving (the task unblocks and the worker is woken), changes requested (blocked, with the
note), a new version (no change), withdrawing (declined), a decision on the Board first, canceled
and finished tasks, replayed submissions and publishes, the link's refusals, and the board or
reviews switched off. `apps/server/test/task-decisions.test.mjs` covers blocking a task to ask a
person and their decision on the Board.

`apps/server/test/reviews-model.test.mjs` covers the status rules (comment included), the comment
anchoring, element and region carry-over, file-set validation and caps, page text and the files
token.
`apps/web/test/review-frame.test.mjs` covers where links in a page lead, the comment pane's
limits and keyboard steps, the bar's task chip, the file tree's folders, filter and counts, the
steps through files with comments, and which version file a picture shows. `apps/web/test/board.test.mjs`
covers the Review link on a Board row, the task's Review fact and the decision panel's note.

## Known limits

- An HTML review's scripts run in the reader's browser. Its policy blocks loading from other hosts
  and fetch, XHR and sockets, but CSP does not cover WebRTC, and browsers do not reliably apply it
  to DNS prefetch or preconnect hints. A hostile page's scripts could still send data from the
  reviewer's browser to an outside host. Review HTML only from authors you trust, or publish it as
  Markdown.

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
- The review's task chip and the task's Review fact refresh with their pages: the review polls,
  the task page reads again when opened.
- A review approves one task. To approve several tasks with one document, publish one review per
  task, or block the other tasks without a review and decide them on the Board.
- Only a `needs_approval` block can name a review. A question (`needs_input`) is answered on the
  Board.
- In Interact mode a click inside the page reaches the page even while a comment box with words is
  open: the page runs in its own sandboxed frame, so the review cannot hold the click back. The box
  still nudges and keeps its words; only a click outside the page is swallowed.
- The rail lists the file's comments in order; it does not place each dot at its pin's height.
