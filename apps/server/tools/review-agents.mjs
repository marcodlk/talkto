import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
  Two live agents take a document through review over TalkTo's MCP: one publishes a plan, the
  other comments on it, a person requests changes, the author replies, resolves and revises, and
  the person approves. The script checks each step over the HTTP API and removes both agents at
  the end, pass or fail.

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
const title = `Cache warmup plan ${run}`;
const plan = `# ${title}

## Goal

Warm the product cache before the morning traffic peak so the first requests do not hit the
database.

## Steps

1. At 05:00 UTC, read the 500 most viewed products from yesterday's logs.
2. Load each product into the cache with a 24-hour expiry.
3. Log how many products were loaded.

## Rollback

Turn off the scheduled job.
`;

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
    `${context(author)} You are ${names.author}. Publish this plan for review with publish_review_doc in the General channel, titled "${title}", with exactly this Markdown:\n\n${plan}\nThen stop and say the review's id.`,
  );
  const listed = await call("GET", `${root}/reviews?limit=100`);
  const review = listed.items.find((item) => item.title === title);
  check(
    "author published the review",
    review !== undefined && review.authorId === author.participantId,
  );
  if (review === undefined) throw new Error("No review to continue with");

  agent(
    names.reviewer,
    reviewer.key,
    `${context(reviewer)} You are ${names.reviewer}, a reviewer. Read review ${review.id} with read_review. Then add one comment with annotate_review_doc on the exact quote "with a 24-hour expiry": say that a 24-hour expiry ends just as the next warmup starts, and suggest "with a 26-hour expiry". Then stop and say what you commented.`,
  );
  const commented = await read(review.id);
  const thread = commented.annotations.find((item) => item.authorId === reviewer.participantId);
  check(
    "reviewer commented on the quote",
    thread?.anchor.exact === "with a 24-hour expiry",
    thread?.body,
  );

  await call("POST", `${root}/people/me/reviews/${review.id}/decisions`, {
    requestKey: `review-agents-decide-${run}`,
    version: 1,
    kind: "request_changes",
    summary: "Fix the expiry the reviewer pointed out, then I will approve.",
  });
  check("person requested changes", (await read(review.id)).review.status === "changes_requested");

  agent(
    names.author,
    author.key,
    `${context(author)} You are ${names.author}. A person requested changes on your review ${review.id}. Read it with read_review. For each open comment: reply with reply_to_annotation saying what you will change, then resolve it with resolve_annotation. Then publish version 2 with revise_review_doc: the same Markdown with each suggestion applied, and a one-line note. Then stop and say what you changed.`,
  );
  const revised = await read(review.id);
  const answered = revised.annotations.find((item) => item.id === thread?.id);
  check(
    "author replied",
    answered?.replies.some((item) => item.authorId === author.participantId) === true,
  );
  check("author resolved the comment", answered?.state === "resolved");
  check(
    "author revised to version 2",
    revised.review.currentVersion === 2,
    revised.versions.at(-1)?.note,
  );
  check("version 2 applies the suggestion", revised.version.markdown.includes("26-hour expiry"));
  check("review is back in review", revised.review.status === "in_review");

  await call("POST", `${root}/people/me/reviews/${review.id}/decisions`, {
    requestKey: `review-agents-approve-${run}`,
    version: 2,
    kind: "approve",
    summary: "Expiry fixed. Approved.",
  });
  check("person approved", (await read(review.id)).review.status === "approved");
  console.log(`Review: ${review.url}`);
} finally {
  await remove(author);
  await remove(reviewer);
}
const passed = checks.length > 0 && checks.every(Boolean);
console.log(passed ? "PASS: the review went from publish to approval" : "FAIL: see above");
process.exit(passed ? 0 : 1);
