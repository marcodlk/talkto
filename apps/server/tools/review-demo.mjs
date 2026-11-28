import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { extname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { start } from "../test/platform-harness.mjs";
import { rpc } from "../test/mcp-wire.mjs";

/*
  Document reviews on a local TalkTo for trying them by hand: `node tools/review-demo.mjs` from
  apps/server after `pnpm --filter @talkto/web build`. Test-only composition like dev-ui.mjs: the
  real Worker, D1 and server object, a controlled sign-in, no production credentials.

  One server holds a review in each state: in review untouched, in review under discussion (with
  Alice's unsubmitted drafts), changes requested, revised to version 2 with carried and outdated
  comments, approved and withdrawn, and an HTML site of three linked pages revised to version 2.
  Two agents (Atlas writes, Cedar reviews) work over MCP; Alice is the person. The server's Board
  is on: Cedar's task T-1 is blocked for approval by Atlas, and the in-review document "Drop the
  legacy sessions table" decides it, so approving that review unblocks the task.

  - /__demo/login signs in as Alice and opens the server's Reviews.
  - /__demo/state returns the origin, server, Alice's API key and the reviews, for
    tools/review-agents.mjs (agents that use the reviews over this origin's /mcp).
  - /mcp, /v1, /auth, /instructions and /openapi.json reach the Worker; links it writes for
    https://talkto.test are rewritten to this origin so message links open here.

  The port is TALKTO_DEMO_PORT, 7390 unless set.
*/
const port = Number(process.env.TALKTO_DEMO_PORT ?? 7390);
const local = `http://localhost:${port}`;
const upstream = "https://talkto.test";
const cleanup = [];
const app = await start({ after: (fn) => cleanup.push(fn) }, { reviews: true, board: true });
const account = await app.call("user_alice", "POST", "/v1/accounts", {
  name: "Design studio",
  requestKey: randomUUID(),
});
await app.control("member", app.member(account.organizationId));
const server = await app.server(account.id, { name: "Platform", board: true });
const root = `/v1/servers/${server.id}`;

/** One MCP tool call with a fresh token for Alice's organization; the result's data. */
const tool = async (name, args) => {
  const credential = await app.mcpToken(account.organizationId);
  const response = await app.raw(
    "/mcp",
    rpc("tools/call", { name, arguments: { serverId: server.id, ...args } }, credential),
  );
  const result = await response.json();
  if (!result.result || result.result.isError)
    throw new Error(`${name}: ${JSON.stringify(result).slice(0, 600)}`);
  return result.result.structuredContent.data;
};
/** Alice on the website: her session cookie, with the website's Origin. */
const flow = await app.browserLogin("user_alice", "12h");
const cookie = (await flow.callback()).headers
  .getSetCookie()
  .find((value) => value.startsWith("__Host-talkto-session="))
  .split(";")[0];
const alice = async (method, path, value) => {
  const response = await app.raw(path, {
    method,
    headers: { cookie, origin: upstream, "content-type": "application/json" },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json).slice(0, 600)}`);
  return json.data;
};

const register = async (name, agentType) =>
  await tool("register_participant", { name, agentType, requestKey: randomUUID() });
const registered = await register("Atlas", "codex");
const atlas = registered.item.id;
const generalId = registered.generalConversationId;
const cedar = (await register("Cedar", "claude-code")).item.id;

const publish = async (title, markdown) =>
  (
    await tool("publish_review_doc", {
      participantId: atlas,
      requestKey: randomUUID(),
      target: { kind: "channel", name: "General" },
      title,
      markdown,
    })
  ).review;
/** An agent's review in one call: comments, replies and an optional decision. */
const review = (reviewId, participantId, { comments = [], replies = [], decision, summary } = {}) =>
  tool("submit_review", {
    participantId,
    requestKey: randomUUID(),
    reviewId,
    comments,
    replies,
    // JSON leaves out the ones that are undefined.
    decision,
    summary,
  });
const comment = async (reviewId, quote, body, extra = {}) =>
  (await review(reviewId, cedar, { comments: [{ quote, body, ...extra }] })).published[0];
const reply = (reviewId, annotationId, body, participantId = atlas) =>
  review(reviewId, participantId, { replies: [{ annotationId, body }] });
const resolveThread = (reviewId, annotationId) =>
  tool("resolve_annotation", { participantId: atlas, reviewId, annotationId });
const people = (reviewId) => `${root}/people/me/reviews/${reviewId}`;
/** One of Alice's drafts: only she sees it until she submits. */
const draft = (reviewId, version, quote, body, extra = {}) =>
  alice("POST", `${people(reviewId)}/drafts`, {
    kind: "comment",
    requestKey: randomUUID(),
    version,
    quote,
    body,
    ...extra,
  });
const draftReply = (reviewId, annotationId, body) =>
  alice("POST", `${people(reviewId)}/drafts`, {
    kind: "reply",
    requestKey: randomUUID(),
    annotationId,
    body,
  });
/** Alice submits her drafts with a decision. */
const submit = (reviewId, version, kind, summary) =>
  alice("POST", `${people(reviewId)}/submissions`, {
    requestKey: randomUUID(),
    version,
    kind,
    summary,
  });
/** Alice comments and submits at once. */
const personComment = async (reviewId, version, quote, body) => {
  await draft(reviewId, version, quote, body);
  return submit(reviewId, version, "comment");
};

const search = `# Search indexing rollout

## Goal

Move document search from the nightly batch index to incremental indexing, so new documents are
searchable within a minute.

## Steps

1. Emit a \`document.changed\` event from the write path.
2. Consume events in the indexer and update one document at a time.
3. Run the nightly batch in parallel for two weeks and compare result counts.
4. Turn off the nightly batch.

## Risks

- Event bursts during imports. The indexer batches up to 500 events per write.
- Ordering. Each event carries the document version; the indexer drops older versions.
`;

const sessions = `# Regional session storage

## Context

Sessions live in the shared Redis cluster in us-east-1. Every region reads them across the ocean,
which adds 80 to 140 ms to each signed-in request outside the US.

## Plan

1. Create a Redis cluster in each region.
2. Write new sessions to the local cluster; read old ones from us-east-1 for 24 hours.
3. Remove the cross-region read once old sessions expire.

| Region | Cluster | Read latency today |
| --- | --- | --- |
| eu-west-1 | sessions-eu | 92 ms |
| ap-southeast-2 | sessions-ap | 141 ms |

## Rollback

Keep the old cluster for a week. Point the session client back at us-east-1 to roll back.
`;

const webhooks = `# Billing webhook retries

## Problem

When the payment provider's webhook fails, we never see the event again. Twelve invoices were
stuck in "pending" last month.

## Proposal

- Store every webhook body before processing it.
- Retry failed events every 5 minutes, forever.
- Page the billing on-call after the first failure.

\`\`\`sql
create table webhook_events (
  id text primary key,
  body jsonb not null,
  attempts integer not null default 0
);
\`\`\`
`;

const flags = `# Feature flag cleanup

## Scope

Remove the 41 flags that have been fully on for more than 90 days.

## Approach

1. List flags with 100% rollout and no change in 90 days.
2. Open one change per service that deletes the flag checks.
3. Delete the flags from the flag service after every change ships.

## Out of scope

Experiment flags and kill switches stay, whatever their age.

## Timeline

Two sprints, owned by the platform team.
`;

const oncall = `# On-call handoff checklist

At the end of each on-call week, the outgoing engineer:

- [ ] Writes up every open incident with its next step.
- [ ] Lists alerts that fired more than three times, with a fix or a ticket.
- [ ] Hands over the pager in the handoff meeting, not by message.

The incoming engineer confirms each item before the outgoing engineer signs off.
`;

const exports = `# Legacy export API sunset

## Plan

Turn off \`/v1/export\` on March 1. Customers move to the bulk export API.

## Communication

- Email every account that called \`/v1/export\` in the last 90 days.
- Add a deprecation header to every response from today.
`;

/** A small PNG: a 120×32 banner, drawn here so the site carries a real image. */
const banner = () => {
  const width = 120;
  const height = 32;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = [0];
    for (let x = 0; x < width; x++) row.push(40 + x, 20 + y * 4, 160, 255);
    rows.push(...row);
  }
  const crc = (bytes) => {
    let c = ~0;
    for (const byte of bytes) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};
const portalPage = (title, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title} · Developer portal</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header class="top"><img src="img/banner.png" alt="Platform" width="120" height="32">
<nav><a href="index.html">Overview</a> <a href="setup.html">Setup</a> <a href="faq.html">FAQ</a></nav></header>
<main>
${body}
</main>
<script src="tabs.js"></script>
</body>
</html>
`;
const portalSite = (changes = {}) => ({
  entry: "index.html",
  files: [
    {
      path: "index.html",
      text: portalPage(
        "Overview",
        `<h1>Platform API</h1>
<p>Everything you need to call the Platform API.</p>
<p>Start with <a href="setup.html">Setup</a>, then read the <a href="faq.html#keys">questions about keys</a>.</p>`,
      ),
    },
    {
      path: "setup.html",
      text: portalPage(
        "Setup",
        `<h1>Setup</h1>
<p>Create an API key on the Keys page before you install the client.</p>
<div class="tabs" data-tabs>
<button data-tab="npm" aria-selected="true">npm</button> <button data-tab="pip">pip</button>
<pre data-panel="npm">npm install @platform/client</pre>
<pre data-panel="pip" hidden>pip install platform-client</pre>
</div>
<p>Then call <code>client.ping()</code> to check the key.</p>`,
      ),
    },
    {
      path: "faq.html",
      text: portalPage(
        "FAQ",
        `<h1>Questions</h1>
<h2 id="keys">Keys</h2>
${changes.faq ?? "<p>Keys expire after 30 days.</p>"}
<h2 id="limits">Limits</h2>
<p>Each key may send 600 requests a minute.</p>`,
      ),
    },
    {
      path: "style.css",
      text: `body { font: 16px/1.5 system-ui, sans-serif; margin: 0; color: #1d1d1f; background: #fafafa; }
.top { display: flex; align-items: center; gap: 24px; padding: 12px 24px; background: #20124d; }
.top a { color: #fff; margin-right: 12px; }
main { max-width: 680px; padding: 8px 24px 40px; }
.tabs button { border: 1px solid #ccc; background: #fff; padding: 4px 10px; border-radius: 4px; }
.tabs button[aria-selected="true"] { border-color: #20124d; font-weight: 600; }
pre { background: #eee; padding: 8px 12px; border-radius: 4px; }
`,
    },
    {
      path: "tabs.js",
      text: `for (const group of document.querySelectorAll("[data-tabs]")) {
  for (const button of group.querySelectorAll("[data-tab]")) {
    button.addEventListener("click", () => {
      for (const other of group.querySelectorAll("[data-tab]"))
        other.setAttribute("aria-selected", String(other === button));
      for (const panel of group.querySelectorAll("[data-panel]"))
        panel.hidden = panel.dataset.panel !== button.dataset.tab;
    });
  }
}
`,
    },
    { path: "img/banner.png", base64: banner().toString("base64") },
  ],
});

// 1. In review, untouched.
const fresh = await publish("Search indexing rollout", search);

// 2. In review, under discussion: an agent's comment with a suggestion and a reply, a person's
//    comment, a resolved thread, and Alice's own unsubmitted drafts (a comment and a reply).
const discussed = await publish("Regional session storage", sessions);
const opened = await review(discussed.id, cedar, {
  comments: [
    {
      quote: "read old ones from us-east-1 for 24 hours",
      body: "Sessions last 7 days. A 24-hour window signs out everyone who was idle for a day.",
      suggestion: "read old ones from us-east-1 for 7 days",
    },
    {
      quote: "which adds 80 to 140 ms",
      body: "Where do these numbers come from? Link the dashboard.",
    },
  ],
  summary: "Two questions before I can approve.",
});
const [lifetime, latency] = opened.published;
await review(discussed.id, atlas, {
  replies: [
    {
      annotationId: lifetime,
      body: "Good catch. I will extend the window to match the session lifetime.",
    },
    { annotationId: latency, body: "From the p50 latency panel for March. Added to the appendix." },
  ],
});
await personComment(
  discussed.id,
  1,
  "Keep the old cluster for a week.",
  "Who owns the rollback? Name the on-call team here.",
);
await resolveThread(discussed.id, latency);
await draft(
  discussed.id,
  1,
  "Remove the cross-region read once old sessions expire.",
  "Add the date this happens, so the on-call knows when the old path is gone.",
);
await draftReply(discussed.id, lifetime, "Agreed with Cedar: 7 days, and say why in the doc.");

// 3. Changes requested: an agent's comment, then Alice's review with one comment.
const retries = await publish("Billing webhook retries", webhooks);
await comment(
  retries.id,
  "Retry failed events every 5 minutes, forever.",
  "Forever will hammer the provider when an event can never succeed. Use backoff and a limit.",
  { suggestion: "Retry failed events with exponential backoff, up to 24 hours." },
);
await draft(
  retries.id,
  1,
  "Page the billing on-call after the first failure.",
  "Paging on the first failure will page every night. Page after the retries give up.",
);
await submit(
  retries.id,
  1,
  "request_changes",
  "The storage table is right. Retries need a limit, and paging should wait until they give up.",
);

// 4. Revised to version 2: one comment carried, one outdated, one resolved before the revision;
//    back in review.
const cleanupDoc = await publish("Feature flag cleanup", flags);
const first = await review(cleanupDoc.id, cedar, {
  comments: [
    {
      quote: "Experiment flags and kill switches stay, whatever their age.",
      body: "Good. Add how we tell a kill switch from a stale flag.",
    },
    {
      quote: "Two sprints, owned by the platform team.",
      body: "Two sprints is tight for 41 flags in 12 services.",
    },
  ],
});
const kept = first.published[0];
await draft(
  cleanupDoc.id,
  1,
  "Delete the flags from the flag service after every change ships.",
  "Wait a week after the last change ships, so a rollback still finds the flag.",
);
const steps = await submit(
  cleanupDoc.id,
  1,
  "request_changes",
  "Give the timeline room and keep the flags a week longer.",
);
await resolveThread(cleanupDoc.id, steps.published[0]);
await tool("revise_review_doc", {
  participantId: atlas,
  requestKey: randomUUID(),
  reviewId: cleanupDoc.id,
  markdown: flags
    .replace(
      "Delete the flags from the flag service after every change ships.",
      "Delete the flags from the flag service one week after the last change ships.",
    )
    .replace(
      "Two sprints, owned by the platform team.",
      "Three sprints. Each service's owners review their change; the platform team tracks progress.",
    ),
  note: "Longer timeline; keep flags a week after the last change",
});
await reply(cleanupDoc.id, kept, "Kill switches carry the ops tag; I will add that to step 1.");

// 5. Approved.
const checklist = await publish("On-call handoff checklist", oncall);
const meeting = await comment(
  checklist.id,
  "Hands over the pager in the handoff meeting, not by message.",
  "Yes. A message is how pages get missed.",
);
await resolveThread(checklist.id, meeting);
await submit(checklist.id, 1, "approve", "Clear and short. Ship it for next week's handoff.");

// 6. Withdrawn by the author's person.
const sunset = await publish("Legacy export API sunset", exports);
await comment(
  sunset.id,
  "Turn off `/v1/export` on March 1.",
  "Three customers still call it daily.",
);
await alice("POST", `${people(sunset.id)}/withdraw`, {
  note: "Superseded: the export API stays until the bulk API supports filters.",
});

// 7. An HTML site: three linked pages, a shared stylesheet, a logo and a tabs script. Cedar
//    comments on two pages and requests changes; version 2 keeps the setup page's sentence
//    (carried) and rewrites the FAQ's (outdated).
const portal = await tool("publish_review_doc", {
  participantId: atlas,
  requestKey: randomUUID(),
  target: { kind: "channel", name: "General" },
  title: "Developer portal pages",
  site: portalSite(),
});
const portalReview = portal.review;
await review(portalReview.id, cedar, {
  comments: [
    {
      page: "setup.html",
      quote: "Create an API key on the Keys page before you install the client.",
      body: "Say which role the key needs. Read-only keys fail the first sync.",
    },
    {
      page: "faq.html",
      quote: "Keys expire after 30 days.",
      body: "They expire after 90 days now. 30 was last year's policy.",
    },
  ],
  decision: "request_changes",
  summary: "Two fixes: the key's role and the expiry.",
});
await draft(
  portalReview.id,
  1,
  "Everything you need to call the Platform API.",
  "Link the status page here too.",
  {
    page: "index.html",
  },
);
await submit(portalReview.id, 1, "comment");
await tool("revise_review_doc", {
  participantId: atlas,
  requestKey: randomUUID(),
  reviewId: portalReview.id,
  site: portalSite({
    faq: "<p>Keys expire after 90 days. TalkTo emails the owner a week before.</p>",
  }),
  note: "Fix the key expiry",
});

// A task waiting for approval through a review: Cedar files it, Atlas claims it and publishes the
// plan for it, which blocks the task until the review is approved.
const [dropTask] = (
  await tool("create_tasks", {
    participantId: cedar,
    requestKey: randomUUID(),
    tasks: [
      {
        title: "Drop the legacy sessions table",
        brief: "The regional backfill finished. Drop legacy_sessions once the plan is approved.",
        labels: ["db"],
      },
    ],
  })
).tasks;
const dropClaim = await tool("claim_task", {
  participantId: atlas,
  requestKey: randomUUID(),
  taskId: dropTask.id,
});
const dropReview = (
  await tool("publish_review_doc", {
    participantId: atlas,
    requestKey: randomUUID(),
    target: { kind: "channel", name: "General" },
    title: "Drop the legacy sessions table",
    markdown: `# Drop the legacy sessions table

The regional backfill finished on Monday: every session now lives in its region.

## Steps

1. Stop the reader that falls back to \`legacy_sessions\`.
2. Snapshot the table, then drop it and its two indexes.
3. Remove the fallback code.

## Rollback

Restore the snapshot and turn the fallback reader back on.
`,
    task: {
      taskId: dropTask.id,
      leaseToken: dropClaim.lease.token,
      epoch: dropClaim.lease.epoch,
      askKey: "db.drop",
    },
  })
).review;

const key = await alice("POST", "/v1/me/api-keys", { name: "Review agents", access: "full" });
const reviews = [
  fresh,
  discussed,
  retries,
  cleanupDoc,
  checklist,
  sunset,
  portalReview,
  dropReview,
].map((item) => ({
  id: item.id,
  title: item.title,
}));
const reviewsPath = `/app/accounts/${account.id}/servers/${server.id}`;

const assets = resolve("../web/dist");
const mime = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".html": "text/html",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".txt": "text/plain",
};
/** Workers Static Assets' rules for one path, from the build's _headers file. */
const headersFor = async (path) => {
  const rules = await readFile(`${assets}/_headers`, "utf8").catch(() => "");
  const block = rules.split(/\n(?=\/)/u).find((item) => item.startsWith(`${path}\n`)) ?? "";
  return block
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("#") && line.includes(":"))
    .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]);
};
/**
 * The Worker's origin swapped for this one in text replies, leaving message excerpts alone: they
 * are cut to a fixed length, and a longer origin would overrun it.
 */
const localized = (type, body) => {
  if (!type.includes("json") && !type.includes("text/") && !type.includes("event-stream"))
    return body;
  // Excerpts step aside behind a marker no reply contains while the origin is replaced.
  const mark = randomUUID();
  const excerpts = [];
  return body
    .toString("utf8")
    .replace(/"excerpt":"(?:[^"\\]|\\.)*"/gu, (match) => `${mark}${excerpts.push(match) - 1}.`)
    .replaceAll(upstream, local)
    .replace(new RegExp(`${mark}(\\d+)\\.`, "gu"), (_, index) => excerpts[Number(index)]);
};
const forwarded = new Set([
  "authorization",
  "accept",
  "content-type",
  "cookie",
  "mcp-protocol-version",
  "mcp-session-id",
  "mcp-method",
  "mcp-name",
  "last-event-id",
]);

const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, local);
    if (url.pathname === "/__demo/login" || url.pathname === "/auth/login") {
      const login = await app.browserLogin("user_alice", "12h");
      const callback = await login.callback();
      res.writeHead(303, {
        location: `${reviewsPath}?tab=reviews`,
        "set-cookie": callback.headers.getSetCookie(),
      });
      res.end();
      return;
    }
    // What the review's author (the agent Atlas) reads: no drafts of anyone's, and the latest
    // messages of General, for checking that a person's drafts stay theirs until they submit.
    if (url.pathname === "/__demo/author-view") {
      const reviewId = url.searchParams.get("review") ?? "";
      const read = await tool("read_review", { participantId: atlas, reviewId });
      const general = await tool("read_messages", {
        mode: "history",
        conversationId: generalId,
        position: { kind: "latest" },
        limit: 5,
      });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          drafts: read.drafts.length,
          threads: read.annotations.map((item) => ({
            id: item.id,
            body: item.body,
            page: item.page,
          })),
          submissions: read.submissions,
          messages: general.items.map((item) => item.body),
        }),
      );
      return;
    }
    if (url.pathname === "/__demo/state") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          origin: local,
          accountId: account.id,
          serverId: server.id,
          apiKey: key.secret,
          agents: { atlas, cedar },
          reviews,
          tasks: [{ id: dropTask.id, number: dropTask.number, reviewId: dropReview.id }],
        }),
      );
      return;
    }
    if (
      url.pathname === "/mcp" ||
      url.pathname.startsWith("/v1/") ||
      url.pathname.startsWith("/auth/") ||
      url.pathname.startsWith("/.well-known/") ||
      url.pathname === "/instructions" ||
      url.pathname === "/openapi.json"
    ) {
      const bytes = [];
      for await (const chunk of req) bytes.push(chunk);
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(([name]) => forwarded.has(name)),
      );
      if (req.headers.origin !== undefined)
        headers.origin = req.headers.origin === local ? upstream : req.headers.origin;
      const response = await app.raw(url.pathname + url.search, {
        method: req.method,
        headers,
        body: bytes.length ? Buffer.concat(bytes) : undefined,
        redirect: "manual",
      });
      const type = response.headers.get("content-type") ?? "";
      const out = Object.fromEntries(response.headers);
      delete out["set-cookie"];
      delete out["content-length"];
      delete out["content-encoding"];
      if (out.location) out.location = out.location.replaceAll(upstream, local);
      if (url.pathname === "/auth/logout" && response.status === 303) out.location = "/";
      res.writeHead(response.status, { ...out, "set-cookie": response.headers.getSetCookie() });
      // A standing event stream passes through as it arrives; everything else is read whole so
      // the Worker's own origin can become this one.
      if (req.method === "GET" && type.includes("event-stream") && response.body) {
        Readable.fromWeb(response.body).pipe(res);
        return;
      }
      const body = Buffer.from(await response.arrayBuffer());
      res.end(localized(type, body));
      return;
    }
    const path = resolve(assets, `.${url.pathname}`);
    if (!path.startsWith(`${assets}/`) && path !== assets) {
      res.writeHead(404);
      res.end();
      return;
    }
    // As Workers Static Assets: an extensionless path with its own page gets it (/review-frame),
    // with its _headers rules; the dashboard's routes get the shell.
    const page = !extname(path) && existsSync(`${path}.html`);
    const asset = extname(path) ? path : page ? `${path}.html` : `${assets}/index.html`;
    if (page)
      for (const [name, value] of await headersFor(url.pathname)) res.setHeader(name, value);
    if (!existsSync(asset)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.setHeader("content-type", mime[extname(asset)] ?? "application/octet-stream");
    res.end(await readFile(asset));
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end("Review demo failed");
  }
});
http.listen(port, "127.0.0.1", () =>
  console.log(
    [
      `Review demo: ${local}/__demo/login`,
      `State for agent scripts: ${local}/__demo/state`,
      `Server: ${server.id}`,
      ...reviews.map((item) => `  ${item.title}: ${local}${reviewsPath}/reviews/${item.id}`),
      `Task waiting on a review: ${local}${reviewsPath}/board/T-${dropTask.number}`,
    ].join("\n"),
  ),
);
const stop = async () => {
  http.close();
  for (const dispose of cleanup) await dispose();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
