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
  comments, approved and withdrawn, an HTML site of three linked pages revised to version 2, a docs
  site of 30 pages in folders with pictures and comments on elements and picture regions (revised to
  version 2, Alice's drafts on it), and one HTML page on its own.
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
const review = (
  reviewId,
  participantId,
  { comments = [], replies = [], decision, version, summary } = {},
) =>
  tool("submit_review", {
    participantId,
    requestKey: randomUUID(),
    reviewId,
    comments,
    replies,
    // JSON leaves out the ones that are undefined.
    decision,
    version,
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
The [flag policy](https://example.com/flag-policy) says what counts as a kill switch.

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

/** A PNG of `width` × `height` whose pixel at (x, y) is `paint(x, y)`, as [r, g, b]. */
const png = (width, height, paint) => {
  const rows = [];
  for (let y = 0; y < height; y++) {
    rows.push(0);
    for (let x = 0; x < width; x++) rows.push(...paint(x, y), 255);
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
/** A small PNG: a 120×32 banner, so the site carries a real image. */
const banner = () => png(120, 32, (x, y) => [40 + x, 20 + y * 4, 160]);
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
  version: 1,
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

// 8. A docs site of 30 pages in folders, with a raster chart, an inline SVG diagram and an SVG
//    picture. Cedar comments on text across files; Alice comments on elements and on regions of
//    the pictures and submits; version 2 redraws the chart, so its region comment is outdated
//    while the diagram's element comment is carried. Alice then leaves drafts on version 2.
/** A bar chart: requests a second for each of eight regions, on a white ground with grid lines. */
const chart = (heights) =>
  png(640, 320, (x, y) => {
    const bar = Math.floor((x - 40) / 72);
    const inBar = x >= 40 && bar < heights.length && (x - 40) % 72 < 52;
    if (inBar && y >= 300 - heights[bar] && y < 300)
      return bar === 5 ? [220, 80, 60] : [70, 90, 200];
    if (y === 300 || (y % 60 === 0 && x >= 40)) return [210, 210, 214];
    return [255, 255, 255];
  });
const flowSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="560" height="200" viewBox="0 0 560 200">
<rect width="560" height="200" fill="#f6f6fb"/>
<g font-family="system-ui, sans-serif" font-size="15" text-anchor="middle">
<rect x="20" y="70" width="140" height="60" rx="8" fill="#e3e7ff" stroke="#4b5bd6"/><text x="90" y="105">Request</text>
<rect x="210" y="70" width="140" height="60" rx="8" fill="#fff3d6" stroke="#c98a00"/><text x="280" y="105">Rate limit</text>
<rect x="400" y="70" width="140" height="60" rx="8" fill="#dff5e3" stroke="#2f8a43"/><text x="470" y="105">Handler</text>
<path d="M160 100h46M350 100h46" stroke="#555" stroke-width="2" marker-end="url(#a)"/>
</g>
<defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0l10 5-10 5z" fill="#555"/></marker></defs>
</svg>
`;
const architecture = `<svg id="architecture" viewBox="0 0 640 260" width="640" height="260" role="img" aria-label="How a request reaches a region">
<rect width="640" height="260" fill="#fbfbfd" stroke="#ddd"/>
<g id="arch-edge" class="node"><rect x="20" y="100" width="130" height="56" rx="8" fill="#e3e7ff" stroke="#4b5bd6"/><text x="85" y="133" text-anchor="middle">Edge</text></g>
<g id="arch-gateway" class="node"><rect x="200" y="100" width="130" height="56" rx="8" fill="#fff3d6" stroke="#c98a00"/><text x="265" y="133" text-anchor="middle">Gateway</text></g>
<g id="arch-us" class="node"><rect x="400" y="30" width="200" height="56" rx="8" fill="#dff5e3" stroke="#2f8a43"/><text x="500" y="63" text-anchor="middle">Region us-east-1</text></g>
<g id="arch-eu" class="node"><rect x="400" y="170" width="200" height="56" rx="8" fill="#dff5e3" stroke="#2f8a43"/><text x="500" y="203" text-anchor="middle">Region eu-west-1</text></g>
<path d="M150 128h46M330 120l66-44M330 136l66 52" stroke="#666" stroke-width="2" fill="none"/>
</svg>`;
const docsPages = [
  [
    "index.html",
    "Platform docs",
    "Start here: the guides, the API reference, the runbooks and the design notes.",
  ],
  [
    "changelog.html",
    "Changelog",
    "Version 4.2 adds regional sessions. Version 4.1 retired the export API.",
  ],
  [
    "guide/overview.html",
    "Overview",
    "Every request passes the rate limiter before a handler sees it.",
  ],
  [
    "guide/install.html",
    "Install",
    "Install the client with your package manager, then set PLATFORM_KEY.",
  ],
  [
    "guide/auth.html",
    "Authentication",
    "Send the key in the Authorization header. Keys are scoped to one server.",
  ],
  ["guide/quickstart.html", "Quickstart", "Create a key, call ping, then list your projects."],
  [
    "guide/errors.html",
    "Errors",
    "Every error has a code, a message and a request ID to quote to support.",
  ],
  [
    "guide/pagination.html",
    "Pagination",
    "Lists return a cursor. Pass it back to read the next page.",
  ],
  ["guide/webhooks.html", "Webhooks", "Webhooks retry with backoff for 24 hours, then stop."],
  ["guide/limits.html", "Limits", "Each key may send 600 requests a minute and 20 at once."],
  ["api/projects.html", "Projects", "GET /v1/projects lists the projects the key can read."],
  ["api/members.html", "Members", "POST /v1/members invites a person by email."],
  ["api/keys.html", "Keys", "Keys expire after 90 days. Rotate them with POST /v1/keys/rotate."],
  ["api/events.html", "Events", "GET /v1/events streams events as they happen."],
  ["api/exports.html", "Exports", "Bulk exports replace the retired export API."],
  ["api/billing.html", "Billing", "Invoices are issued on the first of the month."],
  ["api/search.html", "Search", "Search indexes refresh within a minute of a change."],
  ["api/audit.html", "Audit log", "The audit log keeps every change for 400 days."],
  ["api/v1/legacy.html", "Legacy v1", "Version 1 endpoints answer until June, then return 410."],
  ["api/v1/migration.html", "Migrating from v1", "Replace /v1/export with the bulk export API."],
  ["ops/runbooks/oncall.html", "On-call", "The on-call acknowledges a page within 5 minutes."],
  [
    "ops/runbooks/rollback.html",
    "Rollback",
    "Roll back by redeploying the previous build from the release page.",
  ],
  [
    "ops/runbooks/failover.html",
    "Region failover",
    "Fail over by draining the region at the gateway.",
  ],
  [
    "ops/runbooks/incidents.html",
    "Incidents",
    "Open an incident channel for any outage longer than 10 minutes.",
  ],
  ["ops/dashboards.html", "Dashboards", "Throughput by region, a minute at a time."],
  ["ops/alerts.html", "Alerts", "Alerts page the on-call only when a person must act."],
  [
    "design/architecture.html",
    "Architecture",
    "A request reaches a region through the edge and the gateway.",
  ],
  ["design/sessions.html", "Sessions", "Sessions live in the region that created them."],
  ["design/storage.html", "Storage", "Each region keeps its own copy of the project tables."],
  [
    "design/decisions.html",
    "Decisions",
    "We chose regional sessions over a global store for latency.",
  ],
];
const docsNav = [
  ["index.html", "Home"],
  ["guide/overview.html", "Guide"],
  ["api/projects.html", "API"],
  ["ops/dashboards.html", "Operations"],
  ["design/architecture.html", "Design"],
];
const docsExtra = {
  "guide/overview.html": `<figure><img id="flow" src="../assets/img/flow.svg" alt="Request flow" width="560" height="200"><figcaption>Request, rate limit, handler.</figcaption></figure>`,
  "ops/dashboards.html": `<figure><img id="throughput" src="../assets/img/throughput.png" alt="Throughput by region" width="640" height="320"><figcaption>Requests a second by region. eu-west-1 is the red bar.</figcaption></figure>
<p>The red bar is above its limit at peak.</p>`,
  "design/architecture.html": `${architecture}<p>The gateway picks the region from the session.</p>`,
  "guide/limits.html": `<table><tr><th>Plan</th><th>Requests a minute</th></tr><tr><td>Free</td><td>600</td></tr><tr><td>Team</td><td>6000</td></tr></table>`,
};
const docsPage = (path, title, lead) => {
  const up = "../".repeat(path.split("/").length - 1);
  const nav = docsNav.map(([href, name]) => `<a href="${up}${href}">${name}</a>`).join(" ");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title} · Platform docs</title>
<link rel="stylesheet" href="${up}assets/style.css"></head>
<body>
<header class="top"><b>Platform docs</b><nav>${nav}</nav></header>
<main>
<h1>${title}</h1>
<p>${lead}</p>
${docsExtra[path] ?? ""}
<button type="button" class="copy" onclick="this.textContent='Copied'">Copy link</button>
</main>
</body>
</html>
`;
};
const docsSite = (heights) => ({
  entry: "index.html",
  files: [
    ...docsPages.map(([path, title, lead]) => ({ path, text: docsPage(path, title, lead) })),
    {
      path: "assets/style.css",
      text: `body { font: 16px/1.55 system-ui, sans-serif; margin: 0; color: #1d1d1f; background: #fff; }
.top { display: flex; gap: 24px; align-items: center; padding: 12px 24px; background: #12324d; color: #fff; }
.top a { color: #cfe3ff; margin-right: 14px; }
main { max-width: 760px; padding: 12px 24px 48px; }
figure { margin: 20px 0; } img, svg { max-width: 100%; height: auto; }
table { border-collapse: collapse; } td, th { border: 1px solid #ddd; padding: 4px 10px; }
.copy { margin-top: 16px; padding: 4px 12px; }
`,
    },
    { path: "assets/img/throughput.png", base64: chart(heights).toString("base64") },
    { path: "assets/img/flow.svg", text: flowSvg },
  ],
});
/** The viewer's record of an element, as the review frame writes it for a pinned element. */
const pinned = (label, selector, tagName, context = {}) =>
  JSON.stringify({
    originalText: label,
    htmlAnchor: { selector, tagName },
    elementContext: { tag: tagName, ...context },
  });
const docs = (
  await tool("publish_review_doc", {
    participantId: atlas,
    requestKey: randomUUID(),
    target: { kind: "channel", name: "General" },
    title: "Platform docs site",
    site: docsSite([120, 160, 140, 200, 90, 260, 150, 110]),
  })
).review;
await review(docs.id, cedar, {
  comments: [
    {
      page: "guide/webhooks.html",
      quote: "Webhooks retry with backoff for 24 hours, then stop.",
      body: "Say what happens to the event after that: is it kept anywhere?",
    },
    {
      page: "api/keys.html",
      quote: "Keys expire after 90 days.",
      body: "Link the rotation guide from here.",
    },
    {
      page: "ops/runbooks/oncall.html",
      quote: "The on-call acknowledges a page within 5 minutes.",
      body: "Five minutes at night is optimistic. Say 15 off hours.",
    },
    {
      page: "design/decisions.html",
      quote: "We chose regional sessions over a global store for latency.",
      body: "Add the numbers behind this.",
    },
  ],
  decision: "request_changes",
  version: 1,
  summary: "Mostly right; four places need a line more.",
});
const regionLabel = (box, name) => `Region ${box.w} × ${box.h} px at ${box.x}, ${box.y} of ${name}`;
const peak = { x: 400, y: 30, w: 80, h: 280, naturalWidth: 640, naturalHeight: 320 };
const throughputImg = {
  selector: "#throughput",
  tag: "img",
  src: "assets/img/throughput.png",
};
await draft(docs.id, 1, "Box · “Gateway”", "Does the gateway keep any state? Say it does not.", {
  page: "design/architecture.html",
  htmlAnchor: pinned("Box · “Gateway”", "#arch-gateway", "g", { name: "Gateway" }),
  target: { kind: "element", element: { selector: "#arch-gateway", tag: "g", text: "Gateway" } },
});
await draft(
  docs.id,
  1,
  regionLabel(peak, "throughput.png"),
  "This bar is over the limit: mark the limit line on the chart.",
  {
    page: "ops/dashboards.html",
    htmlAnchor: pinned("Image · throughput.png", "#throughput", "img", {
      name: "Throughput by region",
      attrs: [["src", "../assets/img/throughput.png"]],
    }),
    target: { kind: "region", element: throughputImg, box: peak },
  },
);
await draft(docs.id, 1, "Image · throughput.png", "Label the axes.", {
  page: "ops/dashboards.html",
  htmlAnchor: pinned("Image · throughput.png", "#throughput", "img", {
    name: "Throughput by region",
    attrs: [["src", "../assets/img/throughput.png"]],
  }),
  target: { kind: "element", element: throughputImg },
});
await submit(docs.id, 1, "comment", "Notes on the diagram and the chart.");
await tool("revise_review_doc", {
  participantId: atlas,
  requestKey: randomUUID(),
  reviewId: docs.id,
  site: docsSite([120, 160, 140, 200, 90, 180, 150, 110]),
  note: "Redraw the throughput chart with the new peak",
});
// Alice's drafts on version 2: an element of the SVG picture, a region of it, and words.
const flowImg = { selector: "#flow", tag: "img", src: "assets/img/flow.svg" };
const flowAnchor = pinned("Image · flow.svg", "#flow", "img", {
  name: "Request flow",
  attrs: [["src", "../assets/img/flow.svg"]],
});
const limiter = { x: 210, y: 70, w: 140, h: 60, naturalWidth: 560, naturalHeight: 200 };
await draft(docs.id, 2, regionLabel(limiter, "flow.svg"), "Name the limiter: is it per key?", {
  page: "guide/overview.html",
  htmlAnchor: flowAnchor,
  target: { kind: "region", element: flowImg, box: limiter },
});
await draft(docs.id, 2, "Button · “Copy link”", "This button does nothing in the docs build.", {
  page: "guide/install.html",
  htmlAnchor: pinned("Button · “Copy link”", "button.copy", "button", { name: "Copy link" }),
  target: {
    kind: "element",
    element: { selector: "button.copy", tag: "button", text: "Copy link" },
  },
});
await draft(
  docs.id,
  2,
  "Each key may send 600 requests a minute and 20 at once.",
  "Is 20 at once per key or per server?",
  { page: "guide/limits.html" },
);

// 9. One HTML page on its own: no file tree, no steps.
const statusPage = (
  await tool("publish_review_doc", {
    participantId: atlas,
    requestKey: randomUUID(),
    target: { kind: "channel", name: "General" },
    title: "Status page banner",
    site: {
      entry: "index.html",
      files: [
        {
          path: "index.html",
          text: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Status</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0}.banner{background:#fff3d6;padding:16px 24px;border-bottom:1px solid #e0c070}main{padding:24px}</style></head>
<body><div class="banner" id="banner"><b>Degraded:</b> eu-west-1 answers slowly. We are on it.</div>
<main><h1>Platform status</h1><p>All other regions are working normally.</p><button type="button">Subscribe to updates</button></main></body></html>
`,
        },
      ],
    },
  })
).review;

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
  docs,
  statusPage,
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
