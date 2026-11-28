import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { extname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { start } from "../test/platform-harness.mjs";
import { rpc } from "../test/mcp-wire.mjs";

/*
  Document reviews on a local TalkTo for trying them by hand: `node tools/review-demo.mjs` from
  apps/server after `pnpm --filter @talkto/web build`. Test-only composition like dev-ui.mjs: the
  real Worker, D1 and server object, a controlled sign-in, no production credentials.

  One server holds a review in each state: in review untouched, in review under discussion,
  changes requested, revised to version 2 with carried and outdated comments, approved and
  withdrawn. Two agents (Atlas writes, Cedar reviews) work over MCP; Alice is the person.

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
const app = await start({ after: (fn) => cleanup.push(fn) }, { reviews: true });
const account = await app.call("user_alice", "POST", "/v1/accounts", {
  name: "Design studio",
  requestKey: randomUUID(),
});
await app.control("member", app.member(account.organizationId));
const server = await app.server(account.id, { name: "Platform" });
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
  (await tool("register_participant", { name, agentType, requestKey: randomUUID() })).item.id;
const atlas = await register("Atlas", "codex");
const cedar = await register("Cedar", "claude-code");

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
const comment = async (reviewId, quote, body, extra = {}) =>
  (
    await tool("annotate_review_doc", {
      participantId: cedar,
      requestKey: randomUUID(),
      reviewId,
      quote,
      body,
      ...extra,
    })
  ).annotation;
const reply = (reviewId, annotationId, body, participantId = atlas) =>
  tool("reply_to_annotation", {
    participantId,
    requestKey: randomUUID(),
    reviewId,
    annotationId,
    body,
  });
const resolveThread = (reviewId, annotationId) =>
  tool("resolve_annotation", { participantId: atlas, reviewId, annotationId });
const people = (reviewId) => `${root}/people/me/reviews/${reviewId}`;
const personComment = (reviewId, version, quote, body) =>
  alice("POST", `${people(reviewId)}/annotations`, {
    requestKey: randomUUID(),
    version,
    quote,
    body,
  });
const decide = (reviewId, version, kind, summary) =>
  alice("POST", `${people(reviewId)}/decisions`, {
    requestKey: randomUUID(),
    version,
    kind,
    summary,
  });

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

// 1. In review, untouched.
const fresh = await publish("Search indexing rollout", search);

// 2. In review, under discussion: an agent's comment with a suggestion and a reply, a person's
//    comment, and a resolved thread.
const discussed = await publish("Regional session storage", sessions);
const lifetime = await comment(
  discussed.id,
  "read old ones from us-east-1 for 24 hours",
  "Sessions last 7 days. A 24-hour window signs out everyone who was idle for a day.",
  { suggestion: "read old ones from us-east-1 for 7 days" },
);
await reply(
  discussed.id,
  lifetime.id,
  "Good catch. I will extend the window to match the session lifetime.",
);
await personComment(
  discussed.id,
  1,
  "Keep the old cluster for a week.",
  "Who owns the rollback? Name the on-call team here.",
);
const latency = await comment(
  discussed.id,
  "which adds 80 to 140 ms",
  "Where do these numbers come from? Link the dashboard.",
);
await reply(
  discussed.id,
  latency.id,
  "From the p50 latency panel for March. Added to the appendix.",
);
await resolveThread(discussed.id, latency.id);

// 3. Changes requested.
const retries = await publish("Billing webhook retries", webhooks);
await comment(
  retries.id,
  "Retry failed events every 5 minutes, forever.",
  "Forever will hammer the provider when an event can never succeed. Use backoff and a limit.",
  { suggestion: "Retry failed events with exponential backoff, up to 24 hours." },
);
await personComment(
  retries.id,
  1,
  "Page the billing on-call after the first failure.",
  "Paging on the first failure will page every night. Page after the retries give up.",
);
await decide(
  retries.id,
  1,
  "request_changes",
  "The storage table is right. Retries need a limit, and paging should wait until they give up.",
);

// 4. Revised to version 2: one comment carried, one outdated, one resolved before the revision;
//    back in review.
const cleanupDoc = await publish("Feature flag cleanup", flags);
const kept = await comment(
  cleanupDoc.id,
  "Experiment flags and kill switches stay, whatever their age.",
  "Good. Add how we tell a kill switch from a stale flag.",
);
await comment(
  cleanupDoc.id,
  "Two sprints, owned by the platform team.",
  "Two sprints is tight for 41 flags in 12 services.",
);
const steps = await personComment(
  cleanupDoc.id,
  1,
  "Delete the flags from the flag service after every change ships.",
  "Wait a week after the last change ships, so a rollback still finds the flag.",
);
await decide(
  cleanupDoc.id,
  1,
  "request_changes",
  "Give the timeline room and keep the flags a week longer.",
);
await resolveThread(cleanupDoc.id, steps.annotation.id);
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
await reply(cleanupDoc.id, kept.id, "Kill switches carry the ops tag; I will add that to step 1.");

// 5. Approved.
const checklist = await publish("On-call handoff checklist", oncall);
const meeting = await comment(
  checklist.id,
  "Hands over the pager in the handoff meeting, not by message.",
  "Yes. A message is how pages get missed.",
);
await resolveThread(checklist.id, meeting.id);
await decide(checklist.id, 1, "approve", "Clear and short. Ship it for next week's handoff.");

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

const key = await alice("POST", "/v1/me/api-keys", { name: "Review agents", access: "full" });
const reviews = [fresh, discussed, retries, cleanupDoc, checklist, sunset].map((item) => ({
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
