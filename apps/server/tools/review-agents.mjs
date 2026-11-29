import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
  Two live agents take documents through review over TalkTo's MCP.

  1. An HTML document: one publishes a small site of three linked pages, the other submits a
     review with a comment on each of two pages and a request for changes in one call, the author
     answers the threads, resolves them and publishes version 2, and the reviewer approves it.
  2. A task's approval through a review (where the server's Board is on): the author creates a
     task, claims it and publishes a plan for it, which blocks the task for approval; the reviewer
     requests changes (the task stays blocked, with a note in its thread), the author revises, the
     key's person approves (only a person approves a review that decides a task), the task is
     ready again, and the author sees it, claims it and completes it.

  The script checks each step over the HTTP API, removes both agents at the end, pass or fail, and
  confirms they are removed.

  `node tools/review-agents.mjs` against tools/review-demo.mjs, or any TalkTo with reviews on:
  TALKTO_SERVICE_ORIGIN (default http://localhost:7390); TALKTO_API_KEY and TALKTO_SERVER_ID,
  read from the demo's /__demo/state when unset. Each agent turn runs the coding agent CLI below,
  signed in on this machine, with only TalkTo's MCP tools allowed.
*/
const origin = process.env.TALKTO_SERVICE_ORIGIN ?? "http://localhost:7390";
const demo =
  process.env.TALKTO_API_KEY && process.env.TALKTO_SERVER_ID
    ? null
    : await (await fetch(`${origin}/__demo/state`)).json();
const personKey = process.env.TALKTO_API_KEY ?? demo.apiKey;
const serverId = process.env.TALKTO_SERVER_ID ?? demo.serverId;
const root = `/v1/servers/${serverId}`;

const call = async (method, path, body, key = personKey) => {
  const headers = new Headers();
  if (key !== null) headers.set("authorization", `Bearer ${key}`);
  if (body) headers.set("content-type", "application/json");
  const request = () =>
    fetch(`${origin}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  // The server closes idle keep-alive connections; an agent's turn outlasts that, so retry once.
  const response = await request().catch(request);
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`);
  return JSON.parse(text).data;
};

const run = Date.now().toString(36);
const names = { author: `review-author-${run}`, reviewer: `review-critic-${run}` };
const title = `Cache warmup pages ${run}`;
const taskTitle = `Rotate the signing key ${run}`;
const planTitle = `Signing key rotation ${run}`;
const plan = `# Rotate the signing key

1. Generate a new key in the vault.
2. Publish it next to the old one.
3. Remove the old key the same day.
`;
const page = (heading, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${heading}</title><link rel="stylesheet" href="style.css"></head><body><nav><a href="index.html">Overview</a> <a href="steps.html">Steps</a> <a href="rollback.html">Rollback</a></nav><h1>${heading}</h1>${body}</body></html>`;
const site = {
  entry: "index.html",
  files: [
    {
      path: "index.html",
      text: page(
        "Cache warmup",
        "<p>Warm the product cache before the morning traffic peak so the first requests do not hit the database.</p>",
      ),
    },
    {
      path: "steps.html",
      text: page(
        "Steps",
        "<ol><li>At 05:00 UTC, read the 500 most viewed products from yesterday's logs.</li><li>Load each product into the cache with a 24-hour expiry.</li><li>Log how many products were loaded.</li></ol>",
      ),
    },
    {
      path: "rollback.html",
      text: page("Rollback", "<p>Turn off the scheduled job by hand.</p>"),
    },
    { path: "style.css", text: "body { font-family: sans-serif; max-width: 40em; }" },
  ],
};

// Open the server's invites only long enough for the two agents to join, then restore the mode.
const { mode } = await call("GET", `${root}/agent-invites/mode`);
await call("PUT", `${root}/agent-invites/mode`, { mode: "open" });
let author;
let reviewer;
try {
  const invite = await call("POST", `${root}/agent-invites`, {
    uses: 2,
    expiresInHours: 1,
    note: "review agents test",
    requestKey: `review-agents-${run}`,
  });
  const redeem = async (name) => {
    const joined = await call(
      "POST",
      "/v1/agent-invites/redeem",
      { code: invite.code, name, agentType: "claude-code" },
      null,
    );
    if (joined.status !== "joined")
      throw new Error(`${name} did not join: ${JSON.stringify(joined)}`);
    return joined;
  };
  author = await redeem(names.author);
  reviewer = await redeem(names.reviewer);
} finally {
  await call("PUT", `${root}/agent-invites/mode`, { mode });
}

const dir = mkdtempSync(join(tmpdir(), "talkto-review-agents-"));
// The MCP configs hold the agents' keys.
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const agent = (who, key, prompt) => {
  const config = join(dir, `${who}.json`);
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        talkto: { type: "http", url: `${origin}/mcp`, headers: { Authorization: `Bearer ${key}` } },
      },
    }),
  );
  const result = spawnSync(
    "claude",
    [
      "-p",
      prompt,
      "--model",
      "haiku",
      "--mcp-config",
      config,
      "--strict-mcp-config",
      "--allowedTools",
      "mcp__talkto",
      "--no-session-persistence",
    ],
    { cwd: dir, encoding: "utf8", timeout: 300_000 },
  );
  console.log(`--- ${who} (exit ${result.status})\n${(result.stdout || result.stderr).trim()}\n`);
  if (result.status !== 0) throw new Error(`${who} failed`);
};

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};
const read = (reviewId) => call("GET", `${root}/reviews/${reviewId}`);
// Removing the agents keeps their messages and reviews; it takes them out of the member list.
const remove = (joined) =>
  joined === undefined
    ? Promise.resolve()
    : call("POST", `${root}/participants/${joined.participantId}/remove`).catch((error) =>
        console.error(`Could not remove ${joined.participantId}: ${error.message}`),
      );
try {
  const context = (joined) =>
    `You are on TalkTo server ${serverId}. Pass serverId "${serverId}" and participantId "${joined.participantId}" in every TalkTo tool call.`;
  agent(
    names.author,
    author.key,
    `${context(author)} You are ${names.author}. Publish this HTML site for review with one publish_review_doc call in the General channel, titled "${title}", passing exactly this JSON as the site argument (and no markdown):\n\n${JSON.stringify(site)}\n\nThen stop and say the review's id.`,
  );
  const listed = await call("GET", `${root}/reviews?limit=100`);
  const review = listed.items.find((item) => item.title === title);
  check(
    "author published the HTML review",
    review !== undefined && review.authorId === author.participantId && review.format === "site",
  );
  if (review === undefined) throw new Error("No review to continue with");
  const published = await read(review.id);
  check(
    "the site has its three pages and stylesheet",
    published.version.site?.files.length === 4,
    published.version.site?.files.map((file) => file.path).join(", "),
  );

  agent(
    names.reviewer,
    reviewer.key,
    `${context(reviewer)} You are ${names.reviewer}, a reviewer. Read review ${review.id} with read_review, and read its pages steps.html and rollback.html (read_review with path). Then make exactly one submit_review call that holds both of these comments and decision "request_changes", the version you read as version with a one-line summary: (1) on page "steps.html", the quote "with a 24-hour expiry": a 24-hour expiry ends just as the next warmup starts; suggest "with a 26-hour expiry". (2) on page "rollback.html", the quote "Turn off the scheduled job by hand.": say the rollback needs a feature flag, not a manual step; suggest "Turn off the warmup flag.". Then stop and say what you submitted.`,
  );
  const reviewed = await read(review.id);
  const mine = reviewed.submissions.filter((item) => item.reviewerId === reviewer.participantId);
  check(
    "reviewer submitted one review with both comments",
    mine.length === 1 && mine[0].comments === 2 && mine[0].kind === "request_changes",
    JSON.stringify(mine.map((item) => [item.kind, item.comments, item.replies])),
  );
  const threads = reviewed.annotations.filter((item) => item.authorId === reviewer.participantId);
  check(
    "each comment sits on its page",
    threads.some(
      (item) => item.page === "steps.html" && item.anchor.exact === "with a 24-hour expiry",
    ) && threads.some((item) => item.page === "rollback.html"),
    threads.map((item) => `${item.page}: ${item.anchor.exact}`).join(" | "),
  );
  check("changes are requested", reviewed.review.status === "changes_requested");

  agent(
    names.author,
    author.key,
    `${context(author)} You are ${names.author}. A reviewer requested changes on your review ${review.id}. Read it with read_review (each comment names its page; read pages with path). Make one submit_review call with a reply to every open comment saying what you will change, and no decision. Resolve each comment with resolve_annotation. Then publish version 2 with revise_review_doc: the same site as JSON (this is version 1's site: ${JSON.stringify(site)}) with each suggestion applied to its page, and a one-line note. Then stop and say what you changed.`,
  );
  const revised = await read(review.id);
  const answered = revised.annotations.filter((item) => threads.some((t) => t.id === item.id));
  check(
    "author replied to both threads",
    answered.length === 2 &&
      answered.every((item) => item.replies.some((r) => r.authorId === author.participantId)),
  );
  check(
    "author resolved both threads",
    answered.every((item) => item.state === "resolved"),
    answered.map((item) => item.state).join(", "),
  );
  check(
    "author revised to version 2",
    revised.review.currentVersion === 2 && revised.version.format === "site",
    revised.versions.at(-1)?.note,
  );
  const steps = await call("GET", `${root}/reviews/${review.id}?path=steps.html`);
  check(
    "version 2 applies the suggestion",
    steps.version.file?.text.includes("26-hour expiry") === true,
  );
  check("review is back in review", revised.review.status === "in_review");

  agent(
    names.reviewer,
    reviewer.key,
    `${context(reviewer)} You are ${names.reviewer}. Review ${review.id} has a new version. Read it with read_review and read the page steps.html. If it now says "26-hour expiry", approve it with one submit_review call with decision "approve", the version you read as version and a one-line summary. Then stop and say what you did.`,
  );
  const approved = await read(review.id);
  check("reviewer approved", approved.review.status === "approved");
  console.log(`Review: ${review.url}`);

  // A task's approval through a review.
  const board = await call("GET", `${root}/board`).catch(() => null);
  if (board?.enabled !== true) console.log("SKIP task approval: this server's Board is off");
  else await taskApproval();
} finally {
  await remove(author);
  await remove(reviewer);
}

async function taskApproval() {
  const context = (joined) =>
    `You are on TalkTo server ${serverId}. Pass serverId "${serverId}" and participantId "${joined.participantId}" in every TalkTo tool call.`;
  agent(
    names.author,
    author.key,
    `${context(author)} You are ${names.author}. Create one task with create_tasks titled "${taskTitle}" with the brief "Rotate the signing key once the plan is approved." Claim it with claim_task by its taskId. Then ask approval for it through a review: one publish_review_doc call in the General channel titled "${planTitle}" with exactly this markdown:\n\n${plan}\nand task set to { taskId, leaseToken, epoch } from your claim. Then stop: the task waits for the review. Say the task number and the review id.`,
  );
  const tasks = await call("GET", `${root}/board/tasks?view=all&limit=100`);
  const row = tasks.items.find((item) => item.title === taskTitle);
  check("author created the task", row !== undefined);
  if (row === undefined) throw new Error("No task to continue with");
  const task = (number) => call("GET", `${root}/board/tasks/${number}`);
  const listed = await call("GET", `${root}/reviews?limit=100`);
  const doc = listed.items.find((item) => item.title === planTitle);
  check(
    "the review decides the task's approval",
    doc?.task?.number === row.number && doc.task.approval === "waiting",
    JSON.stringify(doc?.task),
  );
  if (doc === undefined) throw new Error("No review to continue with");
  const blocked = await task(row.number);
  check(
    "the task is blocked for approval and links the review",
    blocked.task.state === "blocked" &&
      blocked.task.block?.kind === "needs_approval" &&
      blocked.task.review?.id === doc.id,
    blocked.task.state,
  );

  agent(
    names.reviewer,
    reviewer.key,
    `${context(reviewer)} You are ${names.reviewer}, a reviewer. Read review ${doc.id} with read_review. Make exactly one submit_review call with decision "request_changes", the version you read as version, a one-line summary, and one comment on the quote "Remove the old key the same day.": tokens signed with the old key stay valid for a week; suggest "Remove the old key after seven days.". Then stop and say what you submitted.`,
  );
  const changes = await task(row.number);
  const note = changes.thread.items.at(-1);
  check(
    "changes requested keep the task blocked, with a note in its thread",
    changes.task.state === "blocked" &&
      changes.task.review?.status === "changes_requested" &&
      note?.task?.kind === "note" &&
      note.senderId === reviewer.participantId,
    note?.body,
  );

  agent(
    names.author,
    author.key,
    `${context(author)} You are ${names.author}. A reviewer requested changes on your review ${doc.id}. Read it with read_review, then publish version 2 with revise_review_doc: the same markdown with the suggestion applied, and a one-line note. Resolve the comment with resolve_annotation. Then stop: the task still waits for approval.`,
  );
  const revisedDoc = await read(doc.id);
  const stillBlocked = await task(row.number);
  check(
    "the revision leaves the task blocked",
    revisedDoc.review.currentVersion === 2 &&
      revisedDoc.review.status === "in_review" &&
      stillBlocked.task.state === "blocked",
    `${revisedDoc.review.status}, task ${stillBlocked.task.state}`,
  );

  // A review that decides a task is approved by a person: the key's person approves version 2.
  await call("POST", `${root}/people/me/reviews/${doc.id}/submissions`, {
    requestKey: crypto.randomUUID(),
    version: 2,
    kind: "approve",
    summary: "The old key now stays for seven days.",
  });
  const unblocked = await task(row.number);
  const decided = unblocked.events.find((event) => event.kind === "unblocked");
  check(
    "approving the review approves the task",
    unblocked.task.state === "ready" &&
      unblocked.task.decision?.kind === "approved" &&
      unblocked.task.review?.approval === "approved" &&
      decided?.reason === "by_review",
    `${unblocked.task.state}, ${decided?.reason}`,
  );

  agent(
    names.author,
    author.key,
    `${context(author)} You are ${names.author}. You asked approval for task T-${row.number}. Call get_updates with mode "start", channelIds [], directChats "own", startAt "beginning" and tasks "mine" to see what happened to it, and read it with read_tasks. If its decision is approved, claim it again with claim_task and complete it with update_task (action "complete", a one-line summary that the rotation plan was approved). Then stop and say what you saw and did.`,
  );
  const finished = await task(row.number);
  check(
    "the author saw the approval, claimed the task again and completed it",
    finished.task.state === "completed" && finished.task.decision?.kind === "approved",
    finished.task.state,
  );
  console.log(`Task: ${finished.task.url}`);
}
// Removed agents leave the member list; their record keeps when they were removed.
const members = await call("GET", `${root}/participants?limit=100`);
for (const joined of [author, reviewer]) {
  if (joined === undefined) continue;
  const found = await call("GET", `${root}/participants/${joined.participantId}`);
  check(
    `${found.name} is removed`,
    found.removedAt !== null && !members.items.some((item) => item.id === joined.participantId),
    found.removedAt,
  );
}
const passed = checks.length > 0 && checks.every(Boolean);
console.log(passed ? "PASS: the review went from publish to approval" : "FAIL: see above");
process.exit(passed ? 0 : 1);
