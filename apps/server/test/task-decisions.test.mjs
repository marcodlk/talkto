import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { start } from "./platform-harness.mjs";

/*
  Asking a person (packages/api/src/tasks.ts, update_task action=block) and their decision on the
  Board (POST …/people/me/tasks/:taskId/decision). Every test runs on the real Worker, D1 and
  server object: agents block over MCP, the person decides through the website's route.
*/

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

/** A swarm server with a lead and one worker, and Alice on the website. */
const setup = async (t) => {
  const x = await start(t, { board: true, manualAlarms: true });
  const account = await x.account();
  const server = await x.server(account.id, { board: true });
  const root = `/v1/servers/${server.id}`;
  const credential = await x.mcpToken(account.organizationId);
  const call = (name, args, error = false) =>
    x.mcp(credential, name, { serverId: server.id, ...args }, error);
  const register = async (name) =>
    (await call("register_participant", { name, agentType: "codex", requestKey: randomUUID() }))
      .data;
  const first = await register("Lead");
  const lead = first.item.id;
  const wes = (await register("Wes")).item.id;
  const alice = await website(x);
  const create = async (tasks) =>
    (await call("create_tasks", { participantId: lead, requestKey: randomUUID(), tasks })).data
      .tasks;
  const claim = async (participantId, taskId) =>
    (await call("claim_task", { participantId, requestKey: randomUUID(), taskId })).data;
  const block = (claimed, extra = {}, error = false) =>
    call(
      "update_task",
      {
        participantId: wes,
        requestKey: randomUUID(),
        taskId: claimed.task.id,
        leaseToken: claimed.lease.token,
        epoch: claimed.lease.epoch,
        action: "block",
        kind: "needs_approval",
        question: "May I drop the legacy table now? The backfill finished.",
        ...extra,
      },
      error,
    );
  const read = async (number) =>
    (await call("read_tasks", { participantId: lead, mode: "task", task: { number } })).data;
  const decide = (task, body) =>
    alice("POST", `${root}/people/me/tasks/${task.id}/decision`, {
      expectedRevision: task.revision,
      requestKey: randomUUID(),
      ...body,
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
  return { x, root, call, lead, wes, alice, create, claim, block, read, decide, follow, poll };
};

test("a holder blocks for approval: its claim ends, the Board asks the person, nobody claims it", async (t) => {
  const s = await setup(t);
  const [task] = await s.create([{ title: "Drop the legacy table", brief: "Drop it." }]);
  const claimed = await s.claim(s.wes, task.id);
  const owner = await s.follow(s.lead);
  const blocked = (await s.block(claimed, { askKey: "schema.drop" })).data;
  assert.equal(blocked.task.state, "blocked");
  assert.equal(blocked.lease, undefined);
  assert.equal(blocked.task.claim, undefined);
  assert.deepEqual(
    [blocked.task.block.kind, blocked.task.block.askedBy, blocked.task.block.askKey],
    ["needs_approval", s.wes, "schema.drop"],
  );
  assert.equal(blocked.message.id, blocked.task.block.questionMessageId);
  const detail = await s.read(task.number);
  assert.equal(detail.thread.items.at(-1).task.kind, "question");
  assert.deepEqual(
    detail.events.map((event) => event.kind),
    ["created", "ready", "claimed", "blocked"],
  );
  // The owner hears of it.
  const told = await s.poll(s.lead, owner);
  assert.deepEqual(
    told.tasks.map((event) => event.kind),
    ["blocked"],
  );
  // A blocked task waits for the person: no agent claims it, not even the asker.
  const refused = await s.call(
    "claim_task",
    { participantId: s.wes, requestKey: randomUUID(), taskId: task.id },
    true,
  );
  assert.deepEqual([refused.error.code, refused.error.reason], ["task_not_claimable", "blocked"]);
  // The old lease no longer writes.
  const late = await s.call(
    "update_task",
    {
      participantId: s.wes,
      requestKey: randomUUID(),
      taskId: task.id,
      leaseToken: claimed.lease.token,
      epoch: claimed.lease.epoch,
      action: "progress",
    },
    true,
  );
  assert.equal(late.error.code, "claim_lost");
  const top = (await s.alice("GET", `${s.root}/board`)).json.data;
  assert.deepEqual(
    [top.needsTotal, top.needsRows, top.needs[0].first.number, top.needs[0].askKey],
    [1, 1, task.number, "schema.drop"],
  );
  assert.deepEqual(top.needs[0].askers, [s.wes]);
  const listed = (await s.alice("GET", `${s.root}/board/tasks?view=needs`)).json.data;
  assert.deepEqual(
    listed.items.map((row) => row.number),
    [task.number],
  );
});

test("a person approves: the task is ready with the decision kept, and the asker is told", async (t) => {
  const s = await setup(t);
  const [task] = await s.create([{ title: "Deploy", brief: "Deploy it." }]);
  const claimed = await s.claim(s.wes, task.id);
  const asked = (await s.block(claimed)).data.task;
  const asker = await s.follow(s.wes);
  const approved = await s.decide(asked, { decision: "approve", note: "Go ahead." });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const after = approved.json.data.task;
  assert.equal(after.state, "ready");
  assert.equal(after.block, undefined);
  assert.equal(after.decision.kind, "approved");
  const events = (await s.poll(s.wes, asker)).tasks;
  assert.deepEqual(
    events.map((event) => [event.kind, event.reason, event.actor.kind]),
    [["unblocked", "by_person", "person"]],
  );
  const detail = await s.read(task.number);
  const note = detail.thread.items.at(-1);
  assert.deepEqual([note.task.kind, note.body], ["decision", "Go ahead."]);
  // The asker claims it again and finishes; the decision stays as the proof.
  const again = await s.claim(s.wes, task.id);
  assert.equal(again.task.decision.kind, "approved");
  // A replay of the decision changes nothing; deciding a task that asks nothing is refused.
  const replay = await s.alice("POST", `${s.root}/people/me/tasks/${task.id}/decision`, {
    expectedRevision: after.revision,
    requestKey: randomUUID(),
    decision: "approve",
  });
  assert.deepEqual([replay.status, replay.json.error.code], [409, "task_state_conflict"]);
});

test("decline, answers, wrong decisions, stale revisions and replays", async (t) => {
  const s = await setup(t);
  const [first, second] = await s.create([
    { title: "Rename the bucket", brief: "Rename it." },
    { title: "Pick a region", brief: "Pick one." },
  ]);
  const one = (await s.block(await s.claim(s.wes, first.id))).data.task;
  const two = (
    await s.block(await s.claim(s.wes, second.id), {
      kind: "needs_input",
      question: "Which region: eu-west-1 or eu-central-1?",
    })
  ).data.task;
  // A decision must fit the ask.
  const wrong = await s.decide(one, { decision: "answer", note: "eu-west-1" });
  assert.deepEqual([wrong.status, wrong.json.error.code], [400, "invalid_input"]);
  const wrongToo = await s.decide(two, { decision: "approve" });
  assert.deepEqual([wrongToo.status, wrongToo.json.error.code], [400, "invalid_input"]);
  const bare = await s.decide(two, { decision: "answer" });
  assert.deepEqual([bare.status, bare.json.error.code], [400, "invalid_input"]);
  const stale = await s.decide({ ...one, revision: one.revision - 1 }, { decision: "decline" });
  assert.deepEqual([stale.status, stale.json.error.code], [409, "revision_conflict"]);
  // The same request key repeats the decision without deciding again.
  const requestKey = randomUUID();
  const body = { expectedRevision: one.revision, requestKey, decision: "decline" };
  const declined = await s.alice("POST", `${s.root}/people/me/tasks/${one.id}/decision`, body);
  assert.deepEqual([declined.status, declined.json.data.changed], [200, true]);
  assert.equal(declined.json.data.task.decision.kind, "declined");
  const again = await s.alice("POST", `${s.root}/people/me/tasks/${one.id}/decision`, body);
  assert.deepEqual([again.status, again.json.data.changed], [200, false]);
  assert.equal((await s.read(first.number)).events.filter((e) => e.kind === "unblocked").length, 1);
  const answered = await s.decide(two, { decision: "answer", note: "eu-central-1" });
  assert.equal(answered.json.data.task.decision.kind, "answered");
  const thread = (await s.read(second.number)).thread.items;
  assert.deepEqual([thread.at(-1).task.kind, thread.at(-1).body], ["answer", "eu-central-1"]);
});

test("a person cancels a blocked task: the block clears and the asker is told", async (t) => {
  const s = await setup(t);
  const [task] = await s.create([{ title: "Migrate", brief: "Migrate it." }]);
  const asked = (await s.block(await s.claim(s.wes, task.id))).data.task;
  const asker = await s.follow(s.wes);
  const canceled = await s.alice("POST", `${s.root}/people/me/tasks/${task.id}/cancel`, {
    expectedRevision: asked.revision,
    requestKey: randomUUID(),
  });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.json));
  assert.equal(canceled.json.data.task.state, "canceled");
  assert.equal(canceled.json.data.task.block, undefined);
  assert.deepEqual(
    (await s.poll(s.wes, asker)).tasks.map((event) => event.kind),
    ["canceled"],
  );
});

test("Needs you groups asks that share a key, oldest first", async (t) => {
  const s = await setup(t);
  const tasks = await s.create([
    { title: "One", brief: "One." },
    { title: "Two", brief: "Two." },
    { title: "Three", brief: "Three." },
  ]);
  await s.block(await s.claim(s.wes, tasks[0].id), { askKey: "deploy.prod" });
  await s.block(await s.claim(s.wes, tasks[1].id));
  await s.block(await s.claim(s.wes, tasks[2].id), { askKey: "deploy.prod" });
  const top = (await s.alice("GET", `${s.root}/board`)).json.data;
  assert.deepEqual([top.needsTotal, top.needsRows], [3, 2]);
  assert.deepEqual(
    top.needs.map((row) => [row.first.number, row.count, row.askKey ?? null]),
    [
      [tasks[0].number, 2, "deploy.prod"],
      [tasks[1].number, 1, null],
    ],
  );
});
