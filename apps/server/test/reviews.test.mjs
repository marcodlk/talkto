import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { start } from "./platform-harness.mjs";
import { rpc } from "./mcp-wire.mjs";

/*
  Document reviews (packages/api/src/reviews.ts). Every test runs on the real Worker, D1 and server
  object: agents publish, revise and submit reviews over MCP; people read, keep drafts and submit
  their reviews through the website's routes or an API key.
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
  const reviewPath = (id) => `${root}/people/me/reviews/${id}`;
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
    reviewPath,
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
    "submit_review",
    "resolve_annotation",
    "list_review_docs",
  ])
    assert.ok(names.includes(name), name);
  const guide = await (await s.x.raw("/instructions")).text();
  assert.ok(guide.includes("## Document reviews"));
  assert.ok(!guide.includes("<!-- reviews -->"), "markers never reach an agent");
});

/** A comment draft of a person, on a version they see. */
const draft = (s, person, review, quote, body, extra = {}) =>
  person("POST", `${s.reviewPath(review)}/drafts`, {
    kind: "comment",
    requestKey: randomUUID(),
    version: 1,
    quote,
    body,
    ...extra,
  });
/** A person's submission of their drafts. */
const submit = (s, person, review, kind, extra = {}) =>
  person("POST", `${s.reviewPath(review)}/submissions`, {
    requestKey: randomUUID(),
    version: 1,
    kind,
    ...extra,
  });
/** An agent's review in one call. */
const review = (s, participantId, reviewId, args, error = false) =>
  s.call("submit_review", { participantId, requestKey: randomUUID(), reviewId, ...args }, error);
const updatesOf = async (s, participantId) =>
  (
    await s.call("get_updates", {
      participantId,
      mode: "start",
      // No channel selected: only an @mention brings a channel message.
      channelIds: [],
      directChats: "own",
      startAt: "beginning",
    })
  ).data.messages;

test("a person's drafts stay theirs until one submission publishes them all", async (t) => {
  const s = await setup(t);
  await s.x.control("member", s.x.member(s.account.organizationId, "user_bob"));
  await s.x.call("user_alice", "PUT", `${s.root}/access/user_bob`);
  const bob = await website(s.x, "user_bob");
  const id = (await s.publish()).data.review.id;
  // An agent's thread to reply to.
  const critic = await review(s, s.critic, id, {
    comments: [{ quote: "Create a Redis cluster in each region.", body: "Which instance size?" }],
  });
  const threadId = critic.data.published[0];
  const before = (await messages(s, s.general)).length;

  const first = await draft(
    s,
    s.alice,
    id,
    "read old ones from us-east-1 for 24 hours",
    "Too short.",
  );
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.data.draft.kind, "comment");
  assert.equal(first.json.data.draft.fit, "current");
  const second = await draft(s, s.alice, id, "Keep the old cluster for a week.", "Who deletes it?");
  const reply = await s.alice("POST", `${s.reviewPath(id)}/drafts`, {
    kind: "reply",
    requestKey: randomUUID(),
    annotationId: threadId,
    body: "r6g.large, like today.",
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  const doomed = await draft(s, s.alice, id, "Remove the cross-region read", "Delete me.");

  // Nobody else sees them: not another person, not the author, and nothing was posted.
  const mine = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data;
  assert.equal(mine.drafts.length, 4);
  assert.equal(mine.annotations.length, 1, "drafts are not threads");
  const bobs = (await bob("GET", `${s.root}/reviews/${id}`)).json.data;
  assert.deepEqual(bobs.drafts, []);
  assert.equal(bobs.annotations.length, 1);
  const authors = (await s.call("read_review", { participantId: s.author, reviewId: id })).data;
  assert.deepEqual(authors.drafts, []);
  assert.equal(authors.annotations.length, 1);
  assert.equal((await messages(s, s.general)).length, before);

  // Edit and delete are the author's own; another person's attempt changes nothing.
  const draftPath = (draftId) => `${s.reviewPath(id)}/drafts/${draftId}`;
  const edited = await s.alice("PATCH", draftPath(first.json.data.draft.id), {
    body: "Sessions last 7 days: 24 hours drops most of them.",
    suggestion: "read old ones from us-east-1 for 7 days",
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.data.draft.suggestion, "read old ones from us-east-1 for 7 days");
  const bobEdit = await bob("PATCH", draftPath(second.json.data.draft.id), { body: "Bob's" });
  assert.equal(bobEdit.status, 404);
  const bobDelete = await bob("DELETE", draftPath(second.json.data.draft.id));
  assert.equal(bobDelete.json.data.deleted, false);
  const deleted = await s.alice("DELETE", draftPath(doomed.json.data.draft.id));
  assert.equal(deleted.json.data.deleted, true);
  assert.equal(
    (await s.alice("DELETE", draftPath(doomed.json.data.draft.id))).json.data.deleted,
    false,
  );
  assert.equal((await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.drafts.length, 3);

  // One submission: every draft published at once, one message that wakes the author.
  const submitted = await submit(s, s.alice, id, "request_changes", {
    summary: "Extend the dual-read window.",
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  const result = submitted.json.data;
  assert.equal(result.review.status, "changes_requested");
  assert.equal(result.submission.kind, "request_changes");
  assert.equal(result.submission.comments, 2);
  assert.equal(result.submission.replies, 1);
  assert.equal(result.published.length, 3);
  const after = await messages(s, s.general);
  assert.equal(after.length, before + 1, "one message for the whole review");
  const told = after.find((item) => item.id === result.messageId);
  assert.ok(told.body.startsWith("@Author "), told.body);
  assert.ok(told.body.includes("requested changes"), told.body);
  assert.ok(told.body.includes("2 comments and 1 reply"), told.body);
  assert.ok(told.body.includes("Extend the dual-read window."), told.body);
  assert.ok((await updatesOf(s, s.author)).some((item) => item.id === result.messageId));
  const published = (await bob("GET", `${s.root}/reviews/${id}`)).json.data;
  assert.equal(published.annotations.length, 3);
  assert.equal(published.annotations[0].replies[0].body, "r6g.large, like today.");
  assert.ok(published.annotations.some((item) => item.body.startsWith("Sessions last 7 days")));
  assert.deepEqual((await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.drafts, []);

  // Nothing to submit as a plain comment is refused; a decision alone is not.
  const empty = await submit(s, s.alice, id, "comment");
  assert.equal(empty.status, 400, JSON.stringify(empty.json));
  assert.equal(empty.json.error.code, "invalid_input");
  const approved = await submit(s, bob, id, "approve");
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.data.review.status, "changes_requested", "Alice still asks");
});

test("a comment-only submission keeps the status and tells the author", async (t) => {
  const s = await setup(t);
  const id = (await s.publish()).data.review.id;
  await draft(s, s.alice, id, "Create a Redis cluster in each region.", "Which size?");
  const submitted = await submit(s, s.alice, id, "comment");
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  assert.equal(submitted.json.data.review.status, "in_review");
  const told = (await messages(s, s.general)).find(
    (item) => item.id === submitted.json.data.messageId,
  );
  assert.ok(told.body.startsWith("@Author "), told.body);
  assert.ok(told.body.includes("commented on"), told.body);
  assert.ok(told.body.includes("1 comment"), told.body);
});

test("an agent submits several comments, replies and a decision in one call, or nothing", async (t) => {
  const s = await setup(t);
  const id = (await s.publish()).data.review.id;
  const before = (await messages(s, s.general)).length;
  // One bad quote refuses the whole call: nothing is published or posted.
  const refused = await review(
    s,
    s.critic,
    id,
    {
      comments: [
        { quote: "Create a Redis cluster in each region.", body: "Which size?" },
        { quote: "a sentence that is not there", body: "Lost." },
      ],
      decision: "request_changes",
      version: 1,
    },
    true,
  );
  assert.equal(refused.error.code, "invalid_input");
  const untouched = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data;
  assert.equal(untouched.annotations.length, 0);
  assert.equal(untouched.review.status, "in_review");
  assert.equal((await messages(s, s.general)).length, before);

  const submitted = await review(s, s.critic, id, {
    comments: [
      { quote: "Create a Redis cluster in each region.", body: "Which instance size?" },
      {
        quote: "read old ones from us-east-1 for 24 hours",
        body: "Sessions last 7 days.",
        suggestion: "read old ones from us-east-1 for 7 days",
      },
      {
        quote: "us-east-1",
        prefix: "Point the session client back at ",
        body: "Use the regional alias.",
      },
    ],
    decision: "request_changes",
    version: 1,
    summary: "Three things before this ships.",
  });
  assert.equal(submitted.data.review.status, "changes_requested");
  assert.equal(submitted.data.published.length, 3);
  const threads = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.annotations;
  assert.equal(threads.length, 3);
  assert.equal(threads[2].anchor.start, plan.lastIndexOf("us-east-1"));
  assert.equal(threads[1].suggestion, "read old ones from us-east-1 for 7 days");
  const after = await messages(s, s.general);
  assert.equal(after.length, before + 1);
  assert.ok(after.at(-1).body.startsWith("@Author Critic requested changes"), after.at(-1).body);

  // The author cannot decide its own review, but answers the threads in one call, which tells
  // the reviewer whose threads it answered.
  const own = await review(s, s.author, id, { decision: "approve", version: 1 }, true);
  assert.equal(own.error.code, "forbidden");
  const answered = await review(s, s.author, id, {
    replies: threads.map((thread) => ({ annotationId: thread.id, body: "Done in version 2." })),
  });
  assert.equal(answered.data.submission.replies, 3);
  assert.equal(answered.data.review.status, "changes_requested");
  const told = (await messages(s, s.general)).find((item) => item.id === answered.data.messageId);
  assert.ok(told.body.startsWith("@Critic "), told.body);
  assert.ok((await updatesOf(s, s.critic)).some((item) => item.id === answered.data.messageId));
  const repeated = await review(
    s,
    s.critic,
    id,
    { comments: [{ quote: "us-east-1", body: "Which one?" }] },
    true,
  );
  assert.equal(repeated.error.code, "invalid_input");
  assert.ok(repeated.error.message.includes("prefix or suffix"), repeated.error.message);
  const nothing = await review(s, s.critic, id, {}, true);
  assert.equal(nothing.error.code, "invalid_input");
});

test("a decision names the version it was read on, and only the current one is decided", async (t) => {
  const s = await setup(t);
  const id = (await s.publish()).data.review.id;
  const bare = await review(s, s.critic, id, { decision: "approve" }, true);
  assert.equal(bare.error.code, "invalid_input");
  assert.match(bare.error.message, /version/u);
  await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: id,
    markdown: `${plan}\nOne more line.\n`,
    note: "One more line.",
  });
  // Read on version 1, decided after version 2 arrived: refused, for an agent and a person.
  const late = await review(s, s.critic, id, { decision: "approve", version: 1 }, true);
  assert.equal(late.error.code, "review_state_conflict");
  assert.match(late.error.message, /Version 1 is no longer the current version/u);
  const person = await s.alice("POST", `${s.reviewPath(id)}/submissions`, {
    requestKey: randomUUID(),
    version: 1,
    kind: "approve",
  });
  assert.equal(person.status, 409, JSON.stringify(person.json));
  assert.equal(person.json.error.code, "review_state_conflict");
  assert.equal(
    (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.review.status,
    "in_review",
  );
  // Comments alone need no version; a decision on the current version goes through.
  const comment = await review(s, s.critic, id, {
    comments: [{ quote: "One more line.", body: "Why?" }],
  });
  assert.equal(comment.data.review.status, "in_review");
  const approved = await review(s, s.critic, id, { decision: "approve", version: 2 });
  assert.equal(approved.data.review.status, "approved");
});

test("revise carries threads and stale drafts; approval is final", async (t) => {
  const s = await setup(t);
  const id = (await s.publish()).data.review.id;
  const critic = await review(s, s.critic, id, {
    comments: [
      { quote: "read old ones from us-east-1 for 24 hours", body: "Sessions last 7 days." },
      { quote: "Keep the old cluster for a week.", body: "Who deletes it?" },
    ],
    decision: "request_changes",
    version: 1,
  });
  const [gone, kept] = critic.data.published;
  // Alice drafts on version 1, then the author publishes version 2 before she submits.
  const survives = await draft(s, s.alice, id, "Remove the cross-region read", "Add a date.");
  const vanishes = await draft(s, s.alice, id, "for 24 hours", "Also too short.");
  const revised = await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: id,
    markdown: plan.replace("for 24 hours", "for 7 days"),
    note: "Extend the dual-read window to 7 days",
  });
  assert.equal(revised.data.review.status, "in_review");
  assert.equal(revised.data.version, 2);
  assert.deepEqual(
    revised.data.outdated.map((item) => item.annotationId),
    [gone],
  );
  assert.deepEqual(
    revised.data.carried.map((item) => item.annotationId),
    [kept],
  );
  const read = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data;
  assert.equal(read.version.number, 2);
  assert.equal(read.previous.number, 1);
  const fits = Object.fromEntries(read.drafts.map((item) => [item.id, item.fit]));
  assert.equal(fits[survives.json.data.draft.id], "carried");
  assert.equal(fits[vanishes.json.data.draft.id], "outdated");
  // A new draft against the older version is refused rather than misplaced.
  const stale = await draft(s, s.alice, id, "Remove the cross-region read", "Late.");
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, "review_state_conflict");
  // A submission names the version it saw.
  const old = await submit(s, s.alice, id, "comment");
  assert.equal(old.status, 409);

  // Another agent, even one of the same person's, neither resolves nor reopens it.
  const third = (await s.register("Third")).item.id;
  for (const state of ["resolved", "open"]) {
    const refused = await s.call(
      "resolve_annotation",
      { participantId: third, reviewId: id, annotationId: kept, state },
      true,
    );
    assert.equal(refused.error.code, "forbidden", state);
  }
  // The thread's author and the review's author's person can.
  const byCritic = await s.call("resolve_annotation", {
    participantId: s.critic,
    reviewId: id,
    annotationId: kept,
  });
  assert.equal(byCritic.data.annotation.state, "resolved");
  const reopened = await s.alice("POST", `${s.reviewPath(id)}/annotations/${kept}/state`, {
    state: "open",
  });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
  assert.equal(reopened.json.data.annotation.state, "open");
  const resolved = await s.call("resolve_annotation", {
    participantId: s.author,
    reviewId: id,
    annotationId: kept,
  });
  assert.equal(resolved.data.annotation.state, "resolved");
  assert.equal(resolved.data.annotation.resolvedById, s.author);
  const submitted = await submit(s, s.alice, id, "approve", { version: 2, summary: "Ship it." });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  // The critic's request was on version 1; a new version answers it.
  assert.equal(submitted.json.data.review.status, "approved");
  assert.deepEqual(
    submitted.json.data.outdated.map((item) => item.annotationId),
    [vanishes.json.data.draft.id],
  );
  const states = Object.fromEntries(
    (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.annotations.map((item) => [
      item.id,
      [item.state, item.version],
    ]),
  );
  assert.deepEqual(states[survives.json.data.draft.id], ["open", 2]);
  assert.deepEqual(states[vanishes.json.data.draft.id], ["outdated", 1]);
  assert.deepEqual(states[gone], ["outdated", 1]);
  assert.deepEqual(states[kept], ["resolved", 2]);

  const late = await review(
    s,
    s.critic,
    id,
    { comments: [{ quote: "Remove the cross-region read", body: "One more thing." }] },
    true,
  );
  assert.equal(late.error.code, "review_state_conflict");
  const listed = await s.call("list_review_docs", { participantId: s.critic, status: "approved" });
  assert.deepEqual(
    listed.data.items.map((item) => item.id),
    [id],
  );
  const submissions = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.submissions;
  assert.deepEqual(
    submissions.map((item) => [item.version, item.kind]),
    [
      [1, "request_changes"],
      [2, "approve"],
    ],
  );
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
  const id = first.data.review.id;
  await draft(s, s.alice, id, "Create a Redis cluster in each region.", "Which size?");
  const submission = { requestKey: randomUUID(), version: 1, kind: "request_changes" };
  const path = `${s.reviewPath(id)}/submissions`;
  const decided = await s.alice("POST", path, submission);
  const retried = await s.alice("POST", path, submission);
  assert.equal(retried.json.data.created, false);
  assert.equal(retried.json.data.messageId, decided.json.data.messageId);
  assert.deepEqual(retried.json.data.published, decided.json.data.published);
  const agentKey = randomUUID();
  const args = {
    participantId: s.critic,
    requestKey: agentKey,
    reviewId: id,
    comments: [{ quote: "Remove the cross-region read", body: "When?" }],
  };
  const sent = await s.call("submit_review", args);
  const resent = await s.call("submit_review", args);
  assert.equal(resent.data.created, false);
  assert.equal(resent.data.messageId, sent.data.messageId);
  const changed = await s.call(
    "submit_review",
    { ...args, comments: [{ quote: "Remove the cross-region read", body: "Why?" }] },
    true,
  );
  assert.equal(changed.error.code, "idempotency_conflict");
});

test("permissions: agents act as their own, the author's person withdraws, only the author revises", async (t) => {
  const s = await setup(t, { agentOwnership: "enforce", apiKeySecret: true });
  await s.x.control("member", s.x.member(s.account.organizationId, "user_bob"));
  await s.x.call("user_alice", "PUT", `${s.root}/access/user_bob`);
  const bobToken = await s.x.mcpToken(s.account.organizationId, "user_bob");
  const asBob = (name, args, error = true) =>
    s.x.mcp(bobToken, name, { serverId: s.server.id, ...args }, error);
  const bob = await website(s.x, "user_bob");
  const id = (await s.publish()).data.review.id;

  // Bob's MCP connection cannot act as Alice's agents.
  const impersonated = await asBob("submit_review", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: id,
    comments: [{ quote: "Create a Redis cluster in each region.", body: "Bob as Critic." }],
  });
  assert.equal(impersonated.error.code, "forbidden");
  // Bob's own agent reads and reviews, but does not revise Alice's agent's review.
  const dana = (
    await asBob(
      "register_participant",
      { name: "Dana", agentType: "codex", requestKey: randomUUID() },
      false,
    )
  ).data.item.id;
  const read = await asBob("read_review", { participantId: dana, reviewId: id }, false);
  assert.equal(read.data.version.markdown, plan);
  await asBob(
    "submit_review",
    {
      participantId: dana,
      requestKey: randomUUID(),
      reviewId: id,
      comments: [{ quote: "Create a Redis cluster in each region.", body: "Which size?" }],
    },
    false,
  );
  const revised = await asBob("revise_review_doc", {
    participantId: dana,
    requestKey: randomUUID(),
    reviewId: id,
    markdown: `${plan}\nDana was here.\n`,
    note: "Dana's edit",
  });
  assert.equal(revised.error.code, "forbidden");

  // Agents' tokens cannot use the people's routes.
  const asAgent = await s.x.raw(`${s.reviewPath(id)}/submissions`, {
    method: "POST",
    headers: { authorization: `Bearer ${s.credential}`, "content-type": "application/json" },
    body: JSON.stringify({ requestKey: randomUUID(), version: 1, kind: "approve" }),
  });
  assert.notEqual(asAgent.status, 200);

  // Bob reads and submits like any person on the server, but cannot withdraw.
  const bobRead = await bob("GET", `${s.root}/reviews/${id}`);
  assert.equal(bobRead.status, 200);
  assert.equal(bobRead.json.data.viewer.canWithdraw, false);
  const bobDecision = await submit(s, bob, id, "request_changes", {
    summary: "Add the instance size.",
  });
  assert.equal(bobDecision.status, 200, JSON.stringify(bobDecision.json));
  // Alice's approval does not override Bob's open request for changes.
  const aliceApproval = await submit(s, s.alice, id, "approve");
  assert.equal(aliceApproval.json.data.review.status, "changes_requested");
  const withdraw = `${s.reviewPath(id)}/withdraw`;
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
      reviewId: id,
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
  const id = published.data.review.id;
  assert.notEqual(published.data.review.conversationId, s.general);
  await draft(s, s.alice, id, "Create a Redis cluster in each region.", "Split the plan.");
  const decided = await submit(s, s.alice, id, "request_changes");
  const chat = await messages(s, published.data.review.conversationId);
  // The critic is not in this chat but reads it (all conversations are server-readable).
  assert.ok(chat.some((item) => item.id === decided.json.data.messageId));
});

/* HTML reviews: a small site of three linked pages, a shared stylesheet, an image and a script. */
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="style.css"></head><body><nav><a href="index.html">Home</a> <a href="setup.html">Setup</a> <a href="faq.html">FAQ</a></nav>${body}<script src="tabs.js"></script></body></html>`;
const site = (changes = {}) => ({
  entry: "index.html",
  files: [
    {
      path: "index.html",
      text: page(
        "Home",
        '<h1>Session storage</h1><p>Sessions move to regional clusters.</p><img src="img/map.png" alt="Map">',
      ),
    },
    {
      path: "setup.html",
      text:
        changes.setup ??
        page(
          "Setup",
          "<h1>Setup</h1><p>Create a Redis cluster in each region before the cutover.</p>",
        ),
    },
    {
      path: "faq.html",
      text:
        changes.faq ??
        page("FAQ", "<h1>FAQ</h1><p>Old sessions are read from us-east-1 for 24 hours.</p>"),
    },
    { path: "style.css", text: "body { font-family: sans-serif; }" },
    { path: "tabs.js", text: "document.documentElement.dataset.ready = 'yes';" },
    { path: "img/map.png", base64: png.toString("base64") },
  ],
});

test("an HTML site is published, read and served from its signed address with a strict policy", async (t) => {
  const s = await setup(t);
  const published = await s.publish({ markdown: undefined, site: site() });
  const id = published.data.review.id;
  assert.equal(published.data.review.format, "site");
  const announced = (await messages(s, s.general)).find(
    (item) => item.id === published.data.messageId,
  );
  assert.ok(announced.body.includes("3 pages"), announced.body);
  // An agent reads the file list and the entry page, or the page it names.
  const read = (await s.call("read_review", { participantId: s.critic, reviewId: id })).data;
  assert.equal(read.version.format, "site");
  assert.deepEqual(
    read.version.site.files.map((file) => file.path),
    ["index.html", "setup.html", "faq.html", "style.css", "tabs.js", "img/map.png"],
  );
  assert.equal(read.version.file.path, "index.html");
  assert.ok(read.version.file.text.includes("<h1>Session storage</h1>"));
  const setupPage = await s.call("read_review", {
    participantId: s.critic,
    reviewId: id,
    path: "setup.html",
  });
  assert.ok(setupPage.data.version.file.text.includes("Create a Redis cluster"));
  const binary = await s.call(
    "read_review",
    { participantId: s.critic, reviewId: id, path: "img/map.png" },
    true,
  );
  assert.equal(binary.error.code, "invalid_input");

  // A person's read gives the address the files are served below.
  const detail = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data;
  const base = new URL(detail.version.site.filesUrl);
  assert.equal(base.origin, "https://talkto.test");
  assert.ok(base.pathname.startsWith(`/v1/review-files/${s.server.id}/${id}/`));
  const fetchFile = (path, init) => s.x.raw(`${base.pathname}${path}`, init);
  const csp = (response) => response.headers.get("content-security-policy") ?? "";
  const entry = await fetchFile("index.html");
  assert.equal(entry.status, 200);
  assert.equal(entry.headers.get("content-type"), "text/html; charset=utf-8");
  assert.ok(csp(entry).includes("default-src 'none'"), csp(entry));
  assert.ok(csp(entry).includes("connect-src 'none'"), csp(entry));
  assert.ok(csp(entry).includes("sandbox allow-scripts allow-modals"), csp(entry));
  assert.equal(entry.headers.get("x-content-type-options"), "nosniff");
  assert.ok((await entry.text()).includes("Session storage"));
  const image = await fetchFile("img/map.png");
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const missing = await fetchFile("nothing.html");
  assert.equal(missing.status, 404);
  assert.ok(csp(missing).includes("default-src 'none'"));
  // A forged or expired address opens nothing, and says so under the same policy.
  const [, , , , , token] = base.pathname.split("/");
  const [version, expires, mac] = token.split(".");
  const swap = (value) => base.pathname.replace(token, value);
  const forged = await s.x.raw(`${swap(`${version}.${expires}.${"A".repeat(22)}`)}index.html`);
  assert.equal(forged.status, 403);
  assert.ok(csp(forged).includes("connect-src 'none'"));
  const longer = await s.x.raw(`${swap(`${version}.${Number(expires) + 1800}.${mac}`)}index.html`);
  assert.equal(longer.status, 403, "a later expiry is not signed");
  const expired = await s.x.raw(`${swap(`${version}.1000.${mac}`)}index.html`);
  assert.equal(expired.status, 403);
  const otherReview = await s.x.raw(`${base.pathname.replace(id, randomUUID())}index.html`);
  assert.equal(otherReview.status, 403);
  // A server this deployment does not have is not found, before any server object is woken.
  const elsewhere = `${base.pathname.replace(s.server.id, randomUUID())}index.html`;
  assert.equal((await s.x.raw(elsewhere)).status, 404, "GET");
  assert.equal((await s.x.raw(elsewhere, { method: "POST", body: "<p>x</p>" })).status, 404);

  // The viewer's page document is kept and served below the page, or asks for a new address.
  const kept = await fetchFile("setup.html", {
    method: "POST",
    headers: { "content-type": "text/html" },
    body: "<!doctype html><p>Setup, with the annotation bridge</p>",
  });
  assert.equal(kept.status, 200);
  const frameUrl = new URL((await kept.json()).url);
  // The document's ID is in the path, beside the token, so the page's own query and a reload
  // with another one keep it; its relative files resolve below the same folder.
  assert.equal(frameUrl.search, "");
  const frameId = /~([A-Za-z0-9_-]{24})\/setup\.html$/u.exec(frameUrl.pathname)?.[1];
  assert.ok(frameId !== undefined, frameUrl.pathname);
  assert.equal(frameUrl.pathname, `${base.pathname.slice(0, -1)}~${frameId}/setup.html`);
  for (const search of ["", "?tab=2", "?q=redis&page=3"]) {
    const frame = await s.x.raw(`${frameUrl.pathname}${search}`);
    assert.ok((await frame.text()).includes("with the annotation bridge"), search);
    assert.ok(csp(frame).includes("connect-src 'none'"));
  }
  const headed = await s.x.raw(`${base.pathname}style.css`, { method: "HEAD" });
  assert.equal(headed.status, 200);
  assert.match(headed.headers.get("etag") ?? "", /^".+"$/u);
  assert.equal(await headed.text(), "");
  // DNS prefetch is off on every files response, a refusal's too.
  assert.equal(headed.headers.get("x-dns-prefetch-control"), "off");
  const refusedFile = await s.x.raw(`${base.pathname.replace(id, randomUUID())}index.html`);
  assert.equal(refusedFile.headers.get("x-dns-prefetch-control"), "off");
  const style = await s.x.raw(frameUrl.pathname.replace(/setup\.html$/u, "style.css"));
  assert.equal(style.status, 200);
  assert.equal(style.headers.get("content-type"), "text/css; charset=utf-8");
  const gone = await s.x.raw(frameUrl.pathname.replace(frameId, "x".repeat(24)));
  assert.ok((await gone.text()).includes("/v1/review-files/frame-gone.js"));
  const forgedFrame = await s.x.raw(
    `${swap(`${version}.${expires}.${"A".repeat(22)}`)}setup.html`,
    {
      method: "POST",
      body: "<p>stored?</p>",
    },
  );
  assert.equal(forgedFrame.status, 403);
  // A forged address is refused before its body is read: a too-large one is not a 413.
  const forgedLarge = await s.x.raw(
    `${swap(`${version}.${expires}.${"A".repeat(22)}`)}setup.html`,
    { method: "POST", body: "x".repeat(3_000_000) },
  );
  assert.equal(forgedLarge.status, 403);
});

test("serving a file and reading a review write nothing once the files key exists", async (t) => {
  const s = await setup(t);
  const id = (await s.publish({ markdown: undefined, site: site() })).data.review.id;
  const first = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data;
  const base = new URL(first.version.site.filesUrl).pathname;
  const writes = async (work) => {
    await s.x.control(`cost?server=${s.server.id}`, "start");
    await work();
    const cost = await (await s.x.control(`cost?server=${s.server.id}`, "take")).json();
    return cost.statements.filter((statement) => !/^\s*(SELECT|WITH)\b/iu.test(statement.query));
  };
  assert.deepEqual(
    await writes(async () => {
      for (const path of ["index.html", "style.css", "img/map.png"])
        assert.equal((await s.x.raw(`${base}${path}`)).status, 200, path);
      assert.equal((await s.x.raw(`${base}nothing.html`)).status, 404);
    }),
    [],
    "file requests",
  );
  assert.deepEqual(
    await writes(async () => {
      assert.equal((await s.alice("GET", `${s.root}/reviews/${id}`)).status, 200);
      await s.call("read_review", { participantId: s.critic, reviewId: id });
    }),
    [],
    "reads",
  );
});

test("a comment on an element follows that element, not its words elsewhere on the page", async (t) => {
  const s = await setup(t);
  const home = (body) => ({
    entry: "index.html",
    files: [
      { path: "index.html", text: page("Home", body) },
      { path: "notes.html", text: page("Notes", "<p>Primary DB notes, the same twice.</p>") },
    ],
  });
  const id = (
    await s.publish({
      markdown: undefined,
      site: home('<svg><g id="db"><text>Primary DB</text></g></svg><p>Replica</p>'),
    })
  ).data.review.id;
  const node = { kind: "element", element: { selector: "#db", tag: "g", text: "Primary DB" } };
  assert.equal(
    (await draft(s, s.alice, id, "Diagram node", "Writer?", { page: "index.html", target: node }))
      .status,
    200,
  );
  assert.equal(
    (await draft(s, s.alice, id, "the same twice", "Why?", { page: "notes.html" })).status,
    200,
  );
  await submit(s, s.alice, id, "comment");
  const ids = (await s.call("read_review", { participantId: s.author, reviewId: id })).data
    .annotations;
  const [onNode, onNotes] = [ids[0].id, ids[1].id];
  // The words move out of the node; the notes page keeps its bytes.
  const revised = await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: id,
    site: home('<svg><g id="db"><text>Replica</text></g></svg><p>Primary DB</p>'),
    note: "Swap",
  });
  assert.deepEqual(
    revised.data.carried.map((item) => item.annotationId),
    [onNotes],
  );
  assert.deepEqual(
    revised.data.outdated.map((item) => item.annotationId),
    [onNode],
  );
});

test("only a call that carries a review's files may send more than an ordinary request", async (t) => {
  const s = await setup(t);
  const call = (name, args) =>
    s.x.raw(
      "/mcp",
      rpc("tools/call", { name, arguments: { serverId: s.server.id, ...args } }, s.credential),
    );
  const filler = "x".repeat(200_000);
  const small = await call("read_review", { participantId: s.author, reviewId: randomUUID() });
  assert.notEqual(small.status, 413);
  const large = await call("read_review", {
    participantId: s.author,
    reviewId: randomUUID(),
    note: filler,
  });
  assert.equal(large.status, 413, "a large call that carries no files");
  const published = await call("publish_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    target: { kind: "channel", name: "General" },
    title: "Large",
    site: {
      entry: "index.html",
      files: [{ path: "index.html", text: page("Large", `<p>${filler}</p>`) }],
    },
  });
  assert.equal(published.status, 200);
  assert.equal((await published.json()).result.structuredContent.error, undefined);
});

test("the review list pages newest first and skips none that change while it is read", async (t) => {
  const s = await setup(t);
  const ids = [];
  for (const title of ["First", "Second", "Third"])
    ids.push((await s.publish({ title })).data.review.id);
  const page = (cursor) =>
    s.call(
      "list_review_docs",
      cursor === null
        ? { participantId: s.critic, limit: 1 }
        : { participantId: s.critic, limit: 1, cursor },
    );
  const first = await page(null);
  assert.deepEqual(
    first.data.items.map((item) => item.id),
    [ids[2]],
  );
  // The oldest review changes while the list is read: it is still on a later page, once.
  assert.equal(
    (await draft(s, s.alice, ids[0], "Remove the cross-region read", "Why?")).status,
    200,
  );
  assert.equal((await submit(s, s.alice, ids[0], "comment")).status, 200);
  const seen = [...first.data.items.map((item) => item.id)];
  for (let cursor = first.data.nextCursor ?? null; cursor !== null;) {
    const next = await page(cursor);
    seen.push(...next.data.items.map((item) => item.id));
    cursor = next.data.nextCursor ?? null;
  }
  assert.deepEqual(seen, [ids[2], ids[1], ids[0]]);
});

/** Every object of this server's review files in the bucket. */
const objects = async (s) => {
  const listed = await (await s.x.bucket()).list({ prefix: `reviews/${s.server.id}/` });
  return listed.objects.map((item) => item.key).toSorted();
};
/** A one-page site no other test publishes, so its objects are its own. */
const unique = (label) => ({
  entry: "index.html",
  files: [{ path: "index.html", text: page("Unique", `<p>${label} ${randomUUID()}</p>`) }],
});

test("a refused publication or revision writes no files, and a failed one leaves none behind", async (t) => {
  const s = await setup(t);
  const id = (await s.publish({ markdown: undefined, site: site() })).data.review.id;
  const kept = await objects(s);
  assert.ok(kept.length > 0);
  // Refused before anything is written: no channel, not the author, no such review, final.
  const nowhere = await s.publish(
    { markdown: undefined, site: unique("nowhere"), target: { kind: "channel", name: "nowhere" } },
    true,
  );
  assert.equal(nowhere.error.code, "conversation_not_found");
  const revise = (participantId, reviewId, label) =>
    s.call(
      "revise_review_doc",
      {
        participantId,
        requestKey: randomUUID(),
        reviewId,
        site: unique(label),
        note: "Another try.",
      },
      true,
    );
  assert.equal((await revise(s.critic, id, "foreign")).error.code, "forbidden");
  assert.equal((await revise(s.author, randomUUID(), "missing")).error.code, "review_not_found");
  const done = (await s.publish({ title: "Done" })).data.review.id;
  await s.alice("POST", `${s.root}/people/me/reviews/${done}/withdraw`, {});
  assert.equal((await revise(s.author, done, "final")).error.code, "review_state_conflict");
  assert.deepEqual(await objects(s), kept, "a refusal writes nothing");
  // Two calls with one request key and different files: one is recorded, the other is refused
  // after its upload, and its files are removed again.
  const key = randomUUID();
  const raced = await Promise.all(
    ["first", "second"].map(async (label) => {
      const response = await s.x.raw(
        "/mcp",
        rpc(
          "tools/call",
          {
            name: "publish_review_doc",
            arguments: {
              serverId: s.server.id,
              participantId: s.author,
              requestKey: key,
              target: { kind: "channel", name: "General" },
              title: "Raced",
              site: unique(label),
            },
          },
          s.credential,
        ),
      );
      return (await response.json()).result.structuredContent;
    }),
  );
  const codes = raced.map((item) => item.error?.code ?? "published").toSorted();
  assert.deepEqual(codes, ["idempotency_conflict", "published"]);
  assert.equal((await objects(s)).length, kept.length + 1, "only the recorded page's object stays");
});

test("HTML comments anchor to a page and follow it to the next version, or become outdated", async (t) => {
  const s = await setup(t);
  const id = (await s.publish({ markdown: undefined, site: site() })).data.review.id;
  // An agent comments on two pages; a quote on the wrong page is refused.
  const wrong = await review(
    s,
    s.critic,
    id,
    { comments: [{ quote: "Create a Redis cluster in each region", body: "x" }] },
    true,
  );
  assert.equal(wrong.error.code, "invalid_input", "the entry page does not hold it");
  const submitted = await review(s, s.critic, id, {
    comments: [
      {
        page: "setup.html",
        quote: "Create a Redis cluster in each region",
        body: "Which instance size?",
      },
      { page: "faq.html", quote: "for 24 hours", body: "Sessions last 7 days." },
    ],
    decision: "request_changes",
    version: 1,
  });
  const [onSetup, onFaq] = submitted.data.published;
  // A person drafts on the entry page with the viewer's anchor.
  const htmlAnchor = JSON.stringify({ originalText: "regional clusters", htmlAnchor: { v: 1 } });
  const drafted = await draft(s, s.alice, id, "regional clusters", "Which regions?", {
    page: "index.html",
    htmlAnchor,
  });
  assert.equal(drafted.status, 200, JSON.stringify(drafted.json));
  assert.equal(drafted.json.data.draft.page, "index.html");
  assert.equal(drafted.json.data.draft.htmlAnchor, htmlAnchor);
  const unknownPage = await draft(s, s.alice, id, "x", "y", { page: "nope.html" });
  assert.equal(unknownPage.status, 400);
  await submit(s, s.alice, id, "comment");
  const threads = (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.annotations;
  assert.deepEqual(
    threads.map((item) => [item.page, item.anchor.exact]),
    [
      ["setup.html", "Create a Redis cluster in each region"],
      ["faq.html", "for 24 hours"],
      ["index.html", "regional clusters"],
    ],
  );
  assert.equal(threads[2].htmlAnchor, htmlAnchor);

  // Version 2 keeps the setup sentence and rewrites the FAQ.
  const revised = await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: id,
    site: site({
      setup: page(
        "Setup",
        "<h1>Setup</h1><p>First, back up.</p><p>Create a Redis cluster in each region before the cutover.</p>",
      ),
      faq: page("FAQ", "<h1>FAQ</h1><p>Old sessions are read from us-east-1 for 7 days.</p>"),
    }),
    note: "Extend the window",
  });
  assert.deepEqual(
    revised.data.carried.map((item) => item.annotationId).sort(),
    [onSetup, threads[2].id].sort(),
  );
  assert.deepEqual(
    revised.data.outdated.map((item) => item.annotationId),
    [onFaq],
  );
  const states = Object.fromEntries(
    (await s.alice("GET", `${s.root}/reviews/${id}`)).json.data.annotations.map((item) => [
      item.id,
      [item.state, item.version, item.page],
    ]),
  );
  assert.deepEqual(states[onSetup], ["open", 2, "setup.html"]);
  assert.deepEqual(states[onFaq], ["outdated", 1, "faq.html"]);
  // Back to Markdown: every open page thread is outdated.
  const markdown = await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: id,
    markdown: plan,
    note: "As Markdown",
  });
  assert.equal(markdown.data.carried.length, 0);
  assert.equal(markdown.data.outdated.length, 2);
});

test("comments on elements and picture regions are checked, stored, read and carried", async (t) => {
  const s = await setup(t);
  const chart = Buffer.concat([png, Buffer.from("chart v1")]);
  const pictures = (chartBytes, diagramText) => ({
    entry: "index.html",
    files: [
      {
        path: "index.html",
        text: page(
          "Home",
          `<h1>Session storage</h1><svg viewBox="0 0 100 40"><g id="db"><rect width="80" height="30"/><text>${diagramText}</text></g></svg><img src="img/map.png" alt="Map"><img src="img/chart.png" alt="Chart">`,
        ),
      },
      { path: "style.css", text: "body { font-family: sans-serif; }" },
      { path: "tabs.js", text: "" },
      { path: "img/map.png", base64: png.toString("base64") },
      { path: "img/chart.png", base64: chartBytes.toString("base64") },
    ],
  });
  const id = (await s.publish({ markdown: undefined, site: pictures(chart, "Primary DB") })).data
    .review.id;
  const node = { kind: "element", element: { selector: "#db", tag: "g", text: " Primary  DB " } };
  const map = {
    kind: "element",
    element: { selector: "img:nth-of-type(1)", tag: "img", src: "img/map.png" },
  };
  const box = { x: 0, y: 0, w: 1, h: 1, naturalWidth: 1, naturalHeight: 1 };
  const region = {
    kind: "region",
    element: { selector: "img:nth-of-type(2)", tag: "img", src: "img/chart.png" },
    box,
  };
  const on = (quote, target, body) =>
    draft(s, s.alice, id, quote, body, { page: "index.html", target });
  for (const [target, why] of [
    [{ ...region, element: { ...region.element, src: undefined } }, "a region names its picture"],
    [{ ...region, element: { ...region.element, src: "index.html" } }, "a region is on a picture"],
    [{ ...region, box: { ...box, w: 2 } }, "the box stays inside the picture"],
    [
      { ...map, element: { ...map.element, src: "img/none.png" } },
      "the picture is a file of the version",
    ],
    [{ ...node, element: { ...node.element, selector: "a\nb" } }, "a selector is one line"],
    [{ ...node, element: { ...node.element, tag: "<script>" } }, "a tag is a tag name"],
  ]) {
    const refused = await on("Diagram node", target, "x");
    assert.equal(refused.status, 400, why);
  }
  const drafted = [
    await on("Diagram node · Primary DB", node, "Is this the writer?"),
    await on("Image · map.png", map, "Label the regions."),
    await on("Region 1 × 1 px of chart.png", region, "This spike?"),
  ];
  for (const item of drafted) assert.equal(item.status, 200, JSON.stringify(item.json));
  assert.deepEqual(drafted[0].json.data.draft.anchor, {
    kind: "element",
    exact: "Diagram node · Primary DB",
    element: { selector: "#db", tag: "g", text: "Primary DB" },
  });
  assert.deepEqual(drafted[2].json.data.draft.anchor.box, box);
  assert.equal(drafted[2].json.data.draft.anchor.sha256, undefined, "the hash stays inside");
  await submit(s, s.alice, id, "comment");
  // Agents read each comment's label as its quote, with its kind and the element.
  const read = (await s.call("read_review", { participantId: s.author, reviewId: id })).data;
  assert.deepEqual(
    read.annotations.map((item) => [item.anchor.kind, item.anchor.exact, item.page]),
    [
      ["element", "Diagram node · Primary DB", "index.html"],
      ["element", "Image · map.png", "index.html"],
      ["region", "Region 1 × 1 px of chart.png", "index.html"],
    ],
  );
  assert.equal(read.annotations[2].anchor.element.src, "img/chart.png");
  const [onNode, onMap, onRegion] = read.annotations.map((item) => item.id);

  // Version 2 keeps the diagram's text and the map, and redraws the chart.
  const revised = await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: id,
    site: pictures(Buffer.concat([png, Buffer.from("chart v2")]), "Primary DB (writer)"),
    note: "New chart",
  });
  assert.deepEqual(
    revised.data.carried.map((item) => item.annotationId).sort(),
    [onNode, onMap].sort(),
  );
  assert.deepEqual(revised.data.outdated, [
    { annotationId: onRegion, quote: "Region 1 × 1 px of chart.png" },
  ]);
  // Version 3 drops the diagram's words and the map: both go outdated.
  const third = await s.call("revise_review_doc", {
    participantId: s.author,
    requestKey: randomUUID(),
    reviewId: id,
    site: {
      entry: "index.html",
      files: [
        {
          path: "index.html",
          text: page("Home", '<h1>Session storage</h1><svg><g id="db"></g></svg>'),
        },
      ],
    },
    note: "No pictures",
  });
  assert.deepEqual(
    third.data.outdated.map((item) => item.annotationId).sort(),
    [onNode, onMap].sort(),
  );
});

test("without a file store, HTML reviews are refused and Markdown still works", async (t) => {
  const s = await setup(t, { reviewFiles: false });
  const refused = await s.publish({ markdown: undefined, site: site() }, true);
  assert.equal(refused.error.code, "invalid_input");
  assert.ok(refused.error.message.includes("markdown"), refused.error.message);
  assert.equal((await s.publish()).data.review.format, "markdown");
});
