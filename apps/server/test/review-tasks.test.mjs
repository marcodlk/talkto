import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { start } from "./platform-harness.mjs";

/*
  A task's approval through a document review (apps/server/src/board/approvals.ts). The worker
  blocks its task for approval naming a review it published, or publishes the review for the task;
  the review's outcome decides the block. Every test runs on the real Worker, D1 and server object.
*/

const plan = `# Drop the legacy sessions table

The backfill finished on Monday. Drop the table and its two indexes, then remove the reader.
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
    return { status: response.status, json: JSON.parse(await response.text()) };
  };
};

/** A server with a board and reviews, a lead, a worker and a critic, and Alice on the website. */
const setup = async (t, options = {}) => {
  const x = await start(t, { board: true, reviews: true, manualAlarms: true, ...options });
  const account = await x.account();
  const server = await x.server(account.id, { board: options.board ?? true });
  const root = `/v1/servers/${server.id}`;
  const credential = await x.mcpToken(account.organizationId);
  const call = (name, args, error = false) =>
    x.mcp(credential, name, { serverId: server.id, ...args }, error);
  const register = async (name) =>
    (await call("register_participant", { name, agentType: "codex", requestKey: randomUUID() }))
      .data.item.id;
  const lead = await register("Lead");
  const wes = await register("Wes");
  const critic = await register("Critic");
  const alice = await website(x);
  const create = async (title = "Drop the legacy table") =>
    (
      await call("create_tasks", {
        participantId: lead,
        requestKey: randomUUID(),
        tasks: [{ title, brief: "Drop it once approved." }],
      })
    ).data.tasks[0];
  const claim = async (taskId) =>
    (await call("claim_task", { participantId: wes, requestKey: randomUUID(), taskId })).data;
  const lease = (claimed) => ({
    taskId: claimed.task.id,
    leaseToken: claimed.lease.token,
    epoch: claimed.lease.epoch,
  });
  const publish = (args = {}, error = false) =>
    call(
      "publish_review_doc",
      {
        participantId: wes,
        requestKey: randomUUID(),
        target: { kind: "channel", name: "General" },
        title: "Drop plan",
        markdown: plan,
        ...args,
      },
      error,
    );
  const block = (claimed, extra = {}, error = false) =>
    call(
      "update_task",
      {
        participantId: wes,
        requestKey: randomUUID(),
        ...lease(claimed),
        action: "block",
        kind: "needs_approval",
        question: "May I drop the legacy table? The plan is in the review.",
        ...extra,
      },
      error,
    );
  const read = async (number) =>
    (await call("read_tasks", { participantId: lead, mode: "task", task: { number } })).data;
  const review = async (id) => (await alice("GET", `${root}/reviews/${id}`)).json.data;
  const submit = (id, kind, version = 1, extra = {}) =>
    alice("POST", `${root}/people/me/reviews/${id}/submissions`, {
      requestKey: randomUUID(),
      version,
      kind,
      ...extra,
    });
  const follow = async (participantId) =>
    (
      await call("get_updates", {
        participantId,
        channelIds: [],
        directChats: "own",
        mode: "start",
        startAt: "now",
        tasks: "mine",
      })
    ).data.checkpoint;
  const poll = async (participantId, checkpoint) =>
    (await call("get_updates", { participantId, mode: "poll", checkpoint })).data;
  return {
    x,
    root,
    serverId: server.id,
    organizationId: account.organizationId,
    credential,
    call,
    lead,
    wes,
    critic,
    alice,
    create,
    claim,
    lease,
    publish,
    block,
    read,
    review,
    submit,
    follow,
    poll,
  };
};

test("publish for a task blocks it; approving the review approves the task and wakes the worker", async (t) => {
  const s = await setup(t);
  const task = await s.create();
  const claimed = await s.claim(task.id);
  const published = (await s.publish({ task: { ...s.lease(claimed), askKey: "schema.drop" } }))
    .data;
  const id = published.review.id;
  assert.deepEqual(
    [published.review.task.number, published.review.task.state, published.review.task.approval],
    [task.number, "blocked", "waiting"],
  );
  assert.match(published.review.task.url, new RegExp(`/board/T-${task.number}$`));
  // The task side: blocked for approval, asked by the worker, linked to the review.
  const blocked = await s.read(task.number);
  assert.equal(blocked.task.state, "blocked");
  assert.deepEqual(
    [blocked.task.block.kind, blocked.task.block.askedBy, blocked.task.block.askKey],
    ["needs_approval", s.wes, "schema.drop"],
  );
  assert.deepEqual(
    [blocked.task.review.id, blocked.task.review.status, blocked.task.review.approval],
    [id, "in_review", "waiting"],
  );
  const question = blocked.thread.items.at(-1);
  assert.equal(question.task.kind, "question");
  assert.ok(question.body.includes(published.review.url));
  // The Board's rows carry the link too.
  const listed = (await s.alice("GET", `${s.root}/board/tasks?view=needs`)).json.data.items;
  assert.deepEqual(
    listed.map((row) => [row.number, row.review?.id, row.review?.approval]),
    [[task.number, id, "waiting"]],
  );
  const worker = await s.follow(s.wes);
  const approved = await s.submit(id, "approve");
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.data.review.status, "approved");
  const after = await s.read(task.number);
  assert.equal(after.task.state, "ready");
  assert.equal(after.task.block, undefined);
  assert.equal(after.task.decision.kind, "approved");
  assert.equal(after.task.review.approval, "approved");
  const decided = after.events.at(-1);
  assert.deepEqual(
    [decided.kind, decided.reason, decided.actor.kind],
    ["unblocked", "by_review", "person"],
  );
  const note = after.thread.items.at(-1);
  assert.equal(note.task.kind, "decision");
  assert.ok(note.body.includes("approved the review"));
  // The worker is woken, claims the task again and sees the decision.
  const told = (await s.poll(s.wes, worker)).tasks;
  assert.deepEqual(
    told.map((event) => [event.kind, event.reason]),
    [["unblocked", "by_review"]],
  );
  const again = await s.claim(task.id);
  assert.equal(again.task.decision.kind, "approved");
  const shown = await s.review(id);
  assert.deepEqual(
    [shown.review.task.approval, shown.review.task.state, shown.review.task.decision.kind],
    ["approved", "claimed", "approved"],
  );
});

test("block with reviewId; changes requested keep it blocked with a note; a revision changes nothing", async (t) => {
  const s = await setup(t);
  const task = await s.create();
  const claimed = await s.claim(task.id);
  const id = (await s.publish()).data.review.id;
  assert.equal((await s.review(id)).review.task, undefined, "not linked yet");
  const blocked = (await s.block(claimed, { reviewId: id })).data.task;
  assert.deepEqual([blocked.state, blocked.review.id], ["blocked", id]);
  // A critic agent requests changes: the task stays blocked, and its thread says why.
  const asked = await s.call("submit_review", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: id,
    decision: "request_changes",
    version: 1,
    summary: "Say how to roll back.",
  });
  assert.equal(asked.data.review.status, "changes_requested");
  const waiting = await s.read(task.number);
  assert.equal(waiting.task.state, "blocked");
  assert.deepEqual(
    [waiting.task.review.status, waiting.task.review.approval],
    ["changes_requested", "waiting"],
  );
  const note = waiting.thread.items.at(-1);
  assert.equal(note.task.kind, "note");
  assert.equal(note.senderId, s.critic);
  assert.ok(note.body.includes("requested changes"));
  assert.ok(note.body.includes(`/reviews/${id}`));
  // A new version returns the review to in_review and leaves the task as it was.
  const revised = await s.call("revise_review_doc", {
    participantId: s.wes,
    requestKey: randomUUID(),
    reviewId: id,
    markdown: `${plan}\nRollback: restore the table from last night's snapshot.\n`,
    note: "Added the rollback.",
  });
  assert.equal(revised.data.review.status, "in_review");
  assert.equal(revised.data.review.task.approval, "waiting");
  const still = await s.read(task.number);
  assert.equal(still.task.state, "blocked");
  assert.equal(still.thread.items.length, waiting.thread.items.length);
  // Alice approves version 2: that approves the task, as a person.
  const approved = await s.submit(id, "approve", 2);
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.data.review.status, "approved");
  const done = await s.read(task.number);
  assert.deepEqual([done.task.state, done.task.decision.kind], ["ready", "approved"]);
  assert.deepEqual(
    [done.events.at(-1).reason, done.events.at(-1).actor.kind],
    ["by_review", "person"],
  );
});

test("only a person approves a review that decides a task; agents still comment and request changes", async (t) => {
  const s = await setup(t, { apiKeySecret: true });
  const task = await s.create();
  const id = (await s.publish({ task: s.lease(await s.claim(task.id)) })).data.review.id;
  // Bob, another person of the organization, with an agent of his own.
  await s.x.control("member", s.x.member(s.organizationId, "user_bob"));
  await s.x.call("user_alice", "PUT", `${s.root}/access/user_bob`);
  const bobKey = await s.x.mcpToken(s.organizationId, "user_bob");
  const bobAgent = (
    await s.x.mcp(bobKey, "register_participant", {
      serverId: s.serverId,
      name: "BobsAgent",
      agentType: "codex",
      requestKey: randomUUID(),
    })
  ).data.item.id;
  // An outside agent that joined by invite.
  await s.alice("PUT", `${s.root}/agent-invites/mode`, { mode: "open" });
  const invite = await s.alice("POST", `${s.root}/agent-invites`, { requestKey: randomUUID() });
  assert.equal(invite.status, 200, JSON.stringify(invite.json));
  const joined = await s.x.raw("/v1/agent-invites/redeem", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: invite.json.data.code, name: "outsider", agentType: "codex" }),
  });
  const outsider = (await joined.json()).data;
  assert.equal(outsider.status, "joined");
  const approveAs = (credential, participantId) =>
    s.x.mcp(
      credential,
      "submit_review",
      {
        serverId: s.serverId,
        participantId,
        requestKey: randomUUID(),
        reviewId: id,
        decision: "approve",
        version: 1,
      },
      true,
    );
  for (const [label, refused] of [
    ["a sibling agent of the same person", await approveAs(s.credential, s.critic)],
    ["another person's agent", await approveAs(bobKey, bobAgent)],
    ["an invited agent", await approveAs(outsider.key, outsider.participantId)],
  ]) {
    assert.equal(refused.error.code, "forbidden", `${label}: ${JSON.stringify(refused)}`);
    assert.match(refused.error.message, /only a person can approve/u, label);
  }
  const waiting = await s.read(task.number);
  assert.deepEqual([waiting.task.state, waiting.task.review.approval], ["blocked", "waiting"]);
  assert.equal((await s.review(id)).review.status, "in_review");
  // An agent still requests changes there; the task stays blocked.
  const asked = await s.call("submit_review", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: id,
    decision: "request_changes",
    version: 1,
    summary: "Say how to roll back.",
  });
  assert.equal(asked.data.review.status, "changes_requested");
  assert.equal((await s.read(task.number)).task.state, "blocked");
  await s.call("revise_review_doc", {
    participantId: s.wes,
    requestKey: randomUUID(),
    reviewId: id,
    markdown: `${plan}\nRollback: restore last night's snapshot.\n`,
    note: "Added the rollback.",
  });
  // A person's approval settles the task.
  const approved = await s.submit(id, "approve", 2);
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const done = await s.read(task.number);
  assert.deepEqual(
    [done.task.state, done.task.decision.kind, done.events.at(-1).actor.kind],
    ["ready", "approved", "person"],
  );
});

test("an agent still approves a review that decides no task", async (t) => {
  const s = await setup(t);
  const id = (await s.publish()).data.review.id;
  const approved = await s.call("submit_review", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: id,
    decision: "approve",
    version: 1,
  });
  assert.equal(approved.data.review.status, "approved");
});

test("an approval that leaves the review changes_requested does not approve the task", async (t) => {
  const s = await setup(t);
  const task = await s.create();
  const claimed = await s.claim(task.id);
  const id = (await s.publish({ task: s.lease(claimed) })).data.review.id;
  await s.call("submit_review", {
    participantId: s.critic,
    requestKey: randomUUID(),
    reviewId: id,
    decision: "request_changes",
    version: 1,
    summary: "Not yet.",
  });
  const approval = await s.submit(id, "approve");
  assert.equal(approval.json.data.review.status, "changes_requested");
  assert.equal((await s.read(task.number)).task.state, "blocked");
});

test("withdrawing the review declines the task", async (t) => {
  const s = await setup(t);
  const task = await s.create();
  const claimed = await s.claim(task.id);
  const id = (await s.publish({ task: s.lease(claimed) })).data.review.id;
  const worker = await s.follow(s.wes);
  const withdrawn = await s.alice("POST", `${s.root}/people/me/reviews/${id}/withdraw`, {});
  assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.json));
  assert.equal(withdrawn.json.data.review.status, "withdrawn");
  const after = await s.read(task.number);
  assert.deepEqual(
    [after.task.state, after.task.decision.kind, after.task.review.approval],
    ["ready", "declined", "declined"],
  );
  assert.equal(after.thread.items.at(-1).task.kind, "decision");
  assert.deepEqual(
    (await s.poll(s.wes, worker)).tasks.map((event) => [event.kind, event.reason]),
    [["unblocked", "by_review"]],
  );
});

test("a person approves on the Board first: the review keeps its status and shows it", async (t) => {
  const s = await setup(t);
  const task = await s.create();
  const claimed = await s.claim(task.id);
  const id = (await s.publish({ task: s.lease(claimed) })).data.review.id;
  const blocked = (await s.read(task.number)).task;
  const decided = await s.alice("POST", `${s.root}/people/me/tasks/${task.id}/decision`, {
    expectedRevision: blocked.revision,
    requestKey: randomUUID(),
    decision: "approve",
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.json));
  const shown = await s.review(id);
  assert.equal(shown.review.status, "in_review");
  assert.deepEqual(
    [shown.review.task.approval, shown.review.task.state, shown.review.task.decision.kind],
    ["decided_on_board", "ready", "approved"],
  );
  assert.ok(
    shown.review.task.decision.byId &&
      (await s.alice("GET", `${s.root}/reviews/${id}`)).json.included.participants.some(
        (item) => item.id === shown.review.task.decision.byId,
      ),
    "the decider is included",
  );
  const before = await s.read(task.number);
  // The review's later approval succeeds and changes nothing on the task.
  const approved = await s.submit(id, "approve");
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.data.review.status, "approved");
  const after = await s.read(task.number);
  assert.deepEqual([after.task.state, after.task.revision], ["ready", before.task.revision]);
  assert.equal(after.thread.items.length, before.thread.items.length);
  assert.equal(after.task.review.approval, "decided_on_board");
});

test("a canceled or finished task: the review's outcome succeeds and changes nothing", async (t) => {
  const s = await setup(t);
  // Canceled while waiting.
  const first = await s.create("Cancel me");
  const one = (await s.publish({ task: s.lease(await s.claim(first.id)) })).data.review.id;
  const blocked = (await s.read(first.number)).task;
  const canceled = await s.alice("POST", `${s.root}/people/me/tasks/${first.id}/cancel`, {
    expectedRevision: blocked.revision,
    requestKey: randomUUID(),
  });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.json));
  assert.equal((await s.review(one)).review.task.approval, "ended");
  const approved = await s.submit(one, "approve");
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal((await s.read(first.number)).task.state, "canceled");
  // Decided on the Board, then finished: withdrawing the review later is harmless.
  const second = await s.create("Finish me");
  const two = (await s.publish({ task: s.lease(await s.claim(second.id)) })).data.review.id;
  const asked = (await s.read(second.number)).task;
  await s.alice("POST", `${s.root}/people/me/tasks/${second.id}/decision`, {
    expectedRevision: asked.revision,
    requestKey: randomUUID(),
    decision: "approve",
  });
  const again = await s.claim(second.id);
  const finished = await s.call("update_task", {
    participantId: s.wes,
    requestKey: randomUUID(),
    ...s.lease(again),
    action: "complete",
    summary: "Dropped.",
  });
  assert.equal(finished.data.task.state, "completed", JSON.stringify(finished));
  const withdrawn = await s.alice("POST", `${s.root}/people/me/reviews/${two}/withdraw`, {});
  assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.json));
  const after = await s.read(second.number);
  assert.deepEqual([after.task.state, after.task.decision.kind], ["completed", "approved"]);
});

test("retries: a replayed approval and a replayed publish apply once", async (t) => {
  const s = await setup(t);
  const task = await s.create();
  const claimed = await s.claim(task.id);
  const requestKey = randomUUID();
  const args = { requestKey, task: s.lease(claimed) };
  const first = (await s.publish(args)).data;
  const replay = (await s.publish(args)).data;
  assert.deepEqual([first.created, replay.created], [true, false]);
  assert.equal(replay.review.id, first.review.id);
  const id = first.review.id;
  const questions = (await s.read(task.number)).thread.items.filter(
    (item) => item.task.kind === "question",
  );
  assert.equal(questions.length, 1);
  const body = { requestKey: randomUUID(), version: 1, kind: "approve" };
  const path = `${s.root}/people/me/reviews/${id}/submissions`;
  const once = await s.alice("POST", path, body);
  const twice = await s.alice("POST", path, body);
  assert.deepEqual([once.status, twice.status], [200, 200]);
  const after = await s.read(task.number);
  assert.equal(after.events.filter((event) => event.kind === "unblocked").length, 1);
  assert.equal(after.thread.items.filter((item) => item.task.kind === "decision").length, 1);
});

test("refusals: not the holder, not the author, a final review, one review per task, a question", async (t) => {
  const s = await setup(t);
  const [task, other] = [await s.create("One"), await s.create("Two")];
  const claimed = await s.claim(task.id);
  // A stale lease cannot publish for the task, and nothing is published.
  const stale = await s.publish(
    { task: { ...s.lease(claimed), leaseToken: "A".repeat(22) } },
    true,
  );
  assert.equal(stale.error.code, "claim_lost");
  assert.equal((await s.call("list_review_docs", { participantId: s.wes })).data.items.length, 0);
  // Another agent's review cannot decide Wes's task.
  const theirs = (
    await s.call("publish_review_doc", {
      participantId: s.critic,
      requestKey: randomUUID(),
      target: { kind: "channel", name: "General" },
      title: "Critic's plan",
      markdown: plan,
    })
  ).data.review.id;
  const notAuthor = await s.block(claimed, { reviewId: theirs }, true);
  assert.equal(notAuthor.error.code, "invalid_input");
  assert.equal((await s.read(task.number)).task.state, "claimed", "a refusal blocks nothing");
  // A question is answered, not approved by a review.
  const mine = (await s.publish()).data.review.id;
  const question = await s.block(
    claimed,
    { kind: "needs_input", question: "Which region?", reviewId: mine },
    true,
  );
  assert.equal(question.error.code, "invalid_input");
  // A review decides one task.
  await s.block(claimed, { reviewId: mine });
  const second = await s.claim(other.id);
  const taken = await s.block(second, { reviewId: mine }, true);
  assert.equal(taken.error.code, "invalid_input");
  assert.ok(taken.error.message.includes(`T-${task.number}`));
  // A final review decides nothing.
  const done = (await s.publish({ title: "Done plan" })).data.review.id;
  await s.alice("POST", `${s.root}/people/me/reviews/${done}/withdraw`, {});
  const final = await s.block(second, { reviewId: done }, true);
  assert.equal(final.error.code, "invalid_input");
});

test("board off: reviews work as before, show no task, and cannot be published for one", async (t) => {
  const s = await setup(t, { board: false });
  const id = (await s.publish()).data.review.id;
  const shown = await s.review(id);
  assert.equal(shown.review.task, undefined);
  const approved = await s.submit(id, "approve");
  assert.equal(approved.json.data.review.status, "approved");
  const refused = await s.publish(
    { task: { taskId: randomUUID(), leaseToken: "A".repeat(22), epoch: 1 } },
    true,
  );
  assert.equal(refused.error.code, "board_off");
  const guide = await (await s.x.raw("/instructions")).text();
  assert.ok(guide.includes("## Document reviews"));
  assert.ok(!guide.includes("Ask approval for a task through a review"));
});

test("reviews off: a block naming a review is refused; the guide says nothing of it", async (t) => {
  const s = await setup(t, { reviews: false });
  const task = await s.create();
  const claimed = await s.claim(task.id);
  const refused = await s.block(claimed, { reviewId: randomUUID() }, true);
  assert.equal(refused.error.code, "invalid_input");
  assert.equal((await s.read(task.number)).task.state, "claimed");
  const guide = await (await s.x.raw("/instructions")).text();
  assert.ok(!guide.includes("review-tasks"));
});

test("the guide describes reviews for tasks where both switches are on", async (t) => {
  const s = await setup(t);
  const guide = await (await s.x.raw("/instructions")).text();
  assert.ok(guide.includes("Ask approval for a task through a review"));
  assert.ok(!guide.includes("<!-- review-tasks -->"));
});
