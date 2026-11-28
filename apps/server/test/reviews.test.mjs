import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { start } from "./platform-harness.mjs";
import { rpc } from "./mcp-wire.mjs";

/*
  Document reviews (packages/api/src/reviews.ts). Every test runs on the real Worker, D1 and server
  object: agents publish, comment and revise over MCP; people read, comment and decide through the
  website's routes or an API key.
*/

const plan = `# Move session storage to the regional cluster

## Context

Sessions live in the shared Redis cluster in us-east-1. Every region reads them across the ocean.

## Plan

1. Create a Redis cluster in each region.
2. Write new sessions to the local cluster; read old ones from us-east-1 for 24 hours.
3. Remove the cross-region read once old sessions expire.

## Rollback

Keep the old cluster for a week. Point the session client back at us-east-1 to roll back.
`;

/** A person signed in on the TalkTo website: session cookie and the website's Origin. */
const website = async (x, user = "user_alice") => {
  const flow = await x.browserLogin(user);
  const cookie = (await flow.callback()).headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-talkto-session="))
    .split(";")[0];
  return async (method, path, value) => {
    const response = await x.raw(path, {
      method,
      headers: { cookie, origin: "https://talkto.test", "content-type": "application/json" },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
    const text = await response.text();
    return { status: response.status, json: JSON.parse(text) };
  };
};

/** A server with two of Alice's agents, registered over her MCP connection. */
const setup = async (t, options = {}) => {
  const x = await start(t, { reviews: true, ...options });
  const account = await x.account();
  const server = await x.server(account.id);
  const root = `/v1/servers/${server.id}`;
  const credential = await x.mcpToken(account.organizationId);
  const call = (name, args, error = false) =>
    x.mcp(credential, name, { serverId: server.id, ...args }, error);
  const register = async (name) =>
    (await call("register_participant", { name, agentType: "codex", requestKey: randomUUID() }))
      .data;
  const first = await register("Author");
  const author = first.item.id;
  const critic = (await register("Critic")).item.id;
  const alice = await website(x);
  const publish = (args = {}, error = false) =>
    call(
      "publish_review_doc",
      {
        participantId: author,
        requestKey: randomUUID(),
        target: { kind: "channel", name: "General" },
        title: "Regional session storage",
        markdown: plan,
        ...args,
      },
      error,
    );
  return {
    x,
    account,
    server,
    root,
    credential,
    call,
    register,
    author,
    critic,
    general: first.generalConversationId,
    alice,
    publish,
  };
};
const messages = async (s, conversationId) =>
  (
    await s.call("read_messages", {
      mode: "history",
      conversationId,
      position: { kind: "latest" },
    })
  ).data.items;

test("off by default: no review tools are listed and the routes answer reviews_off", async (t) => {
  const x = await start(t);
  const account = await x.account();
  const server = await x.server(account.id);
  const credential = await x.mcpToken(account.organizationId);
  const listed = await x.raw("/mcp", rpc("tools/list", {}, credential));
  const names = (await listed.json()).result.tools.map((tool) => tool.name);
  for (const name of ["publish_review_doc", "read_review", "list_review_docs"])
    assert.ok(!names.includes(name), name);
  const alice = await website(x);
  const refused = await alice("GET", `/v1/servers/${server.id}/reviews`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.code, "reviews_off");
  const guide = await (await x.raw("/instructions")).text();
  assert.ok(!guide.includes("## Document reviews"));
  assert.ok(!guide.includes("<!-- reviews -->"));
});

test("on: the tools are listed and the guide teaches the workflow", async (t) => {
  const s = await setup(t);
  const listed = await s.x.raw("/mcp", rpc("tools/list", {}, s.credential));
  const names = (await listed.json()).result.tools.map((tool) => tool.name);
  for (const name of [
    "publish_review_doc",
    "revise_review_doc",
    "read_review",
    "annotate_review_doc",
    "reply_to_annotation",
    "resolve_annotation",
    "list_review_docs",
  ])
    assert.ok(names.includes(name), name);
  const guide = await (await s.x.raw("/instructions")).text();
  assert.ok(guide.includes("## Document reviews"));
  assert.ok(!guide.includes("<!-- reviews -->"), "markers never reach an agent");
});

test("publish, comment, request changes, revise and approve", async (t) => {
  const s = await setup(t);
  const published = await s.publish();
  const review = published.data.review;
  assert.equal(published.data.created, true);
  assert.equal(review.status, "in_review");
  assert.equal(review.currentVersion, 1);
  assert.equal(review.url, `https://talkto.test/app/shared/${s.server.id}/reviews/${review.id}`);
  // Publishing posts the link in the target conversation, as the author.
  const announced = (await messages(s, s.general)).find(
    (item) => item.id === published.data.messageId,
  );
  assert.equal(announced.senderId, s.author);
  assert.ok(announced.body.includes(review.url));

  // An agent comments on a Markdown quote; the author replies; a person comments on rendered text.
  const thread = await s.call("annotate_review_doc", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: review.id,
    quote: "read old ones from us-east-1 for 24 hours",
    body: "Sessions last 7 days. 24 hours drops most of them.",
    suggestion: "read old ones from us-east-1 for 7 days",
  });
  assert.equal(thread.data.annotation.state, "open");
  assert.equal(thread.data.annotation.anchor.start, plan.indexOf("read old ones"));
  assert.equal(thread.data.annotation.suggestion, "read old ones from us-east-1 for 7 days");
  const replied = await s.call("reply_to_annotation", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: review.id,
    annotationId: thread.data.annotation.id,
    body: "Agreed; I will extend the window.",
  });
  assert.equal(replied.data.annotation.replies.length, 1);
  const person = await s.alice("POST", `${s.root}/people/me/reviews/${review.id}/annotations`, {
    requestKey: randomUUID(),
    version: 1,
    quote: "Keep the old cluster for a week.",
    body: "Who deletes it after the week?",
  });
  assert.equal(person.status, 200, JSON.stringify(person.json));
  const rendered = await s.alice("POST", `${s.root}/people/me/reviews/${review.id}/annotations`, {
    requestKey: randomUUID(),
    version: 1,
    // As the page shows it: the heading's "## " and the list number are not part of the selection.
    quote: "Rollback\n\nKeep the old cluster",
    body: "Name the rollback owner.",
  });
  assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
  assert.equal(
    rendered.json.data.annotation.anchor.exact,
    "Rollback\n\nKeep the old cluster",
    "the anchor covers the Markdown source",
  );
  const resolved = await s.call("resolve_annotation", {
    participantId: s.author,
    reviewId: review.id,
    annotationId: rendered.json.data.annotation.id,
  });
  assert.equal(resolved.data.annotation.state, "resolved");
  assert.equal(resolved.data.annotation.resolvedById, s.author);

  // A person requests changes: the review moves and the author is @mentioned.
  const decided = await s.alice("POST", `${s.root}/people/me/reviews/${review.id}/decisions`, {
    requestKey: randomUUID(),
    version: 1,
    kind: "request_changes",
    summary: "Extend the dual-read window to the session lifetime.",
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.json));
  assert.equal(decided.json.data.review.status, "changes_requested");
  const told = (await messages(s, s.general)).find(
    (item) => item.id === decided.json.data.messageId,
  );
  assert.ok(told.body.startsWith("@Author "), told.body);
  const woken = await s.call("get_updates", {
    participantId: s.author,
    mode: "start",
    // No channel selected: only the @mention brings the channel message.
    channelIds: [],
    directChats: "own",
    startAt: "beginning",
  });
  assert.ok(
    woken.data.messages.some((item) => item.id === decided.json.data.messageId),
    "the mention reaches the author",
  );

  // The author revises: the open thread follows its quote's replacement only if it survives.
  const revised = await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: review.id,
    markdown: plan
      .replace("for 24 hours", "for 7 days")
      .replace(
        "Keep the old cluster for a week.",
        "Keep the old cluster for a week.\n\nOwner: platform on-call.",
      ),
    note: "Extend the dual-read window to 7 days",
  });
  assert.equal(revised.data.review.status, "in_review");
  assert.equal(revised.data.version, 2);
  assert.deepEqual(
    revised.data.outdated.map((item) => item.annotationId),
    [thread.data.annotation.id],
  );
  assert.deepEqual(
    revised.data.carried.map((item) => item.annotationId),
    [person.json.data.annotation.id],
  );
  const read = await s.alice("GET", `${s.root}/reviews/${review.id}`);
  assert.equal(read.json.data.version.number, 2);
  assert.equal(read.json.data.previous.number, 1);
  assert.equal(read.json.data.versions.length, 2);
  assert.equal(read.json.data.viewer.canWithdraw, true);
  const states = Object.fromEntries(
    read.json.data.annotations.map((item) => [item.id, [item.state, item.version]]),
  );
  assert.deepEqual(states[thread.data.annotation.id], ["outdated", 1]);
  assert.deepEqual(states[person.json.data.annotation.id], ["open", 2]);
  assert.deepEqual(states[rendered.json.data.annotation.id], ["resolved", 1]);
  assert.equal(read.json.data.review.openThreads, 1);
  assert.equal(read.json.data.review.outdatedThreads, 1);
  // A comment made against the older version is refused rather than misplaced.
  const stale = await s.alice("POST", `${s.root}/people/me/reviews/${review.id}/annotations`, {
    requestKey: randomUUID(),
    version: 1,
    quote: "Owner: platform on-call.",
    body: "Late.",
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, "review_state_conflict");

  // Approval of the current version is final.
  const approved = await s.alice("POST", `${s.root}/people/me/reviews/${review.id}/decisions`, {
    requestKey: randomUUID(),
    version: 2,
    kind: "approve",
    summary: "Ship it.",
  });
  assert.equal(approved.json.data.review.status, "approved");
  const late = await s.call(
    "annotate_review_doc",
    {
      participantId: s.critic,
      requestKey: randomUUID(),
      reviewId: review.id,
      quote: "Owner: platform on-call.",
      body: "One more thing.",
    },
    true,
  );
  assert.equal(late.error.code, "review_state_conflict");
  const listed = await s.call("list_review_docs", { participantId: s.critic, status: "approved" });
  assert.deepEqual(
    listed.data.items.map((item) => item.id),
    [review.id],
  );
  const decisions = (await s.alice("GET", `${s.root}/reviews/${review.id}`)).json.data.decisions;
  assert.deepEqual(
    decisions.map((item) => [item.version, item.kind]),
    [
      [1, "request_changes"],
      [2, "approve"],
    ],
  );
});

test("quotes that are missing or repeated are refused with what to do", async (t) => {
  const s = await setup(t);
  const review = (await s.publish()).data.review;
  const comment = (quote, extra = {}) =>
    s.call(
      "annotate_review_doc",
      {
        participantId: s.critic,
        requestKey: randomUUID(),
        reviewId: review.id,
        quote,
        body: "A note.",
        ...extra,
      },
      true,
    );
  const missing = await comment("a sentence that is not there");
  assert.equal(missing.error.code, "invalid_input");
  const repeated = await comment("us-east-1");
  assert.equal(repeated.error.code, "invalid_input");
  assert.ok(repeated.error.message.includes("prefix or suffix"), repeated.error.message);
  const chosen = await s.call("annotate_review_doc", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: review.id,
    quote: "us-east-1",
    prefix: "Point the session client back at ",
    body: "Use the regional alias.",
  });
  assert.equal(chosen.data.annotation.anchor.start, plan.lastIndexOf("us-east-1"));
});

test("retries return the same result; a reused key with other input is refused", async (t) => {
  const s = await setup(t);
  const requestKey = randomUUID();
  const first = await s.publish({ requestKey });
  const again = await s.publish({ requestKey });
  assert.equal(again.data.created, false);
  assert.equal(again.data.review.id, first.data.review.id);
  assert.equal(again.data.messageId, first.data.messageId);
  const other = await s.publish({ requestKey, title: "Another title" }, true);
  assert.equal(other.error.code, "idempotency_conflict");
  const decision = {
    requestKey: randomUUID(),
    version: 1,
    kind: "request_changes",
    summary: "Add a load test.",
  };
  const path = `${s.root}/people/me/reviews/${first.data.review.id}/decisions`;
  const decided = await s.alice("POST", path, decision);
  const retried = await s.alice("POST", path, decision);
  assert.equal(retried.json.data.created, false);
  assert.equal(retried.json.data.messageId, decided.json.data.messageId);
});

test("permissions: people decide, the author's person withdraws, only the author revises", async (t) => {
  const s = await setup(t, { agentOwnership: "enforce", apiKeySecret: true });
  await s.x.control("member", s.x.member(s.account.organizationId, "user_bob"));
  await s.x.call("user_alice", "PUT", `${s.root}/access/user_bob`);
  const bobToken = await s.x.mcpToken(s.account.organizationId, "user_bob");
  const asBob = (name, args, error = true) =>
    s.x.mcp(bobToken, name, { serverId: s.server.id, ...args }, error);
  const bob = await website(s.x, "user_bob");
  const review = (await s.publish()).data.review;

  // Bob's MCP connection cannot act as Alice's agents.
  const impersonated = await asBob("annotate_review_doc", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: review.id,
    quote: "Create a Redis cluster in each region.",
    body: "Bob as Critic.",
  });
  assert.equal(impersonated.error.code, "forbidden");
  // Bob's own agent reads and comments, but does not revise Alice's agent's review.
  const dana = (
    await asBob(
      "register_participant",
      { name: "Dana", agentType: "codex", requestKey: randomUUID() },
      false,
    )
  ).data.item.id;
  const read = await asBob("read_review", { participantId: dana, reviewId: review.id }, false);
  assert.equal(read.data.version.markdown, plan);
  await asBob(
    "annotate_review_doc",
    {
      participantId: dana,
      requestKey: randomUUID(),
      reviewId: review.id,
      quote: "Create a Redis cluster in each region.",
      body: "Which instance size?",
    },
    false,
  );
  const revised = await asBob("revise_review_doc", {
    participantId: dana,
    requestKey: randomUUID(),
    reviewId: review.id,
    markdown: `${plan}\nDana was here.\n`,
    note: "Dana's edit",
  });
  assert.equal(revised.error.code, "forbidden");

  // Agents' tokens cannot use the people's routes.
  const decisions = `${s.root}/people/me/reviews/${review.id}/decisions`;
  const asAgent = await s.x.raw(decisions, {
    method: "POST",
    headers: { authorization: `Bearer ${s.credential}`, "content-type": "application/json" },
    body: JSON.stringify({
      requestKey: randomUUID(),
      version: 1,
      kind: "approve",
      summary: "An agent approving.",
    }),
  });
  assert.notEqual(asAgent.status, 200);

  // Bob reads and decides like any person on the server, but cannot withdraw.
  const bobRead = await bob("GET", `${s.root}/reviews/${review.id}`);
  assert.equal(bobRead.status, 200);
  assert.equal(bobRead.json.data.viewer.canWithdraw, false);
  const bobDecision = await bob("POST", decisions, {
    requestKey: randomUUID(),
    version: 1,
    kind: "request_changes",
    summary: "Add the instance size.",
  });
  assert.equal(bobDecision.status, 200, JSON.stringify(bobDecision.json));
  // Alice's approval does not override Bob's open request for changes.
  const aliceApproval = await s.alice("POST", decisions, {
    requestKey: randomUUID(),
    version: 1,
    kind: "approve",
    summary: "Fine by me.",
  });
  assert.equal(aliceApproval.json.data.review.status, "changes_requested");
  const withdraw = `${s.root}/people/me/reviews/${review.id}/withdraw`;
  const bobWithdraw = await bob("POST", withdraw, {});
  assert.equal(bobWithdraw.status, 403);
  assert.equal(bobWithdraw.json.error.code, "forbidden");

  // An API key acts as its person: Alice withdraws with hers.
  const key = (await s.alice("POST", "/v1/me/api-keys", { name: "Reviews", access: "full" })).json
    .data;
  const withdrawn = await s.x.raw(withdraw, {
    method: "POST",
    headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" },
    body: JSON.stringify({ note: "Superseded by the cache plan." }),
  });
  const body = await withdrawn.json();
  assert.equal(withdrawn.status, 200, JSON.stringify(body));
  assert.equal(body.data.review.status, "withdrawn");
  const after = await s.call(
    "revise_review_doc",
    {
      participantId: s.author,
      requestKey: randomUUID(),
      reviewId: review.id,
      markdown: `${plan}\nToo late.\n`,
      note: "After withdrawal",
    },
    true,
  );
  assert.equal(after.error.code, "review_state_conflict");
});

test("a review in a direct chat tells the author there", async (t) => {
  const s = await setup(t);
  const person = await s.alice("POST", `${s.root}/people/me`);
  assert.equal(person.status, 200, JSON.stringify(person.json));
  const personId = person.json.data.item.id;
  const published = await s.publish({ target: { kind: "direct", recipientId: personId } });
  const review = published.data.review;
  assert.notEqual(review.conversationId, s.general);
  const decided = await s.alice("POST", `${s.root}/people/me/reviews/${review.id}/decisions`, {
    requestKey: randomUUID(),
    version: 1,
    kind: "request_changes",
    summary: "Split the plan in two.",
  });
  const chat = await messages(s, review.conversationId);
  // The critic is not in this chat but reads it (all conversations are server-readable).
  assert.ok(chat.some((item) => item.id === decided.json.data.messageId));
});
