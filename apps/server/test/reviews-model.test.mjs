import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./sources.mjs";

/*
  The review status table and comment anchoring (src/reviews/status.ts, src/reviews/anchors.ts),
  as pure functions. The server's use of them is tested in reviews.test.mjs.
*/

const Status = await load("../src/reviews/status.ts");
const Anchors = await load("../src/reviews/anchors.ts");

test("a request for changes on the current version moves a review to changes_requested", () => {
  assert.equal(Status.next("in_review", { kind: "request_changes" }), "changes_requested");
  assert.equal(Status.next("changes_requested", { kind: "request_changes" }), "changes_requested");
});

test("an approval approves only when no other reviewer still asks for changes", () => {
  assert.equal(Status.next("in_review", { kind: "approve", openRequests: 0 }), "approved");
  assert.equal(
    Status.next("changes_requested", { kind: "approve", openRequests: 1 }),
    "changes_requested",
  );
  assert.equal(Status.next("changes_requested", { kind: "approve", openRequests: 0 }), "approved");
});

test("a new version returns the review to in_review, and withdrawing ends it", () => {
  assert.equal(Status.next("changes_requested", { kind: "revise" }), "in_review");
  assert.equal(Status.next("in_review", { kind: "revise" }), "in_review");
  assert.equal(Status.next("in_review", { kind: "withdraw" }), "withdrawn");
  assert.equal(Status.next("changes_requested", { kind: "withdraw" }), "withdrawn");
});

test("approved and withdrawn are final: every event is refused", () => {
  const events = [
    { kind: "request_changes" },
    { kind: "approve", openRequests: 0 },
    { kind: "revise" },
    { kind: "withdraw" },
  ];
  for (const status of ["approved", "withdrawn"]) {
    assert.ok(Status.isFinal(status));
    for (const event of events)
      assert.equal(Status.next(status, event), null, `${status} ${event.kind}`);
  }
  assert.ok(!Status.isFinal("in_review"));
  assert.ok(!Status.isFinal("changes_requested"));
});

test("open requests count each other reviewer's latest decision", () => {
  const decisions = [
    { reviewerId: "ana", kind: "request_changes" },
    { reviewerId: "ben", kind: "request_changes" },
    { reviewerId: "ben", kind: "approve" },
    { reviewerId: "cy", kind: "approve" },
  ];
  assert.equal(Status.openRequests(decisions, "cy"), 1, "ana still asks; ben approved since");
  assert.equal(
    Status.openRequests(decisions, "ana"),
    0,
    "ana's own request is replaced by her decision",
  );
});

const plan = `# Migration plan

## Phase 1

Copy the \`orders\` table into the new cluster with **logical replication**.

## Phase 2

Switch reads to the new cluster. Keep the old cluster as a fallback for 7 days.

## Phase 3

Switch writes to the new cluster. Keep the old cluster as a fallback for 7 days.
`;

test("a new comment's quote is placed exactly, or across Markdown syntax from the rendered page", () => {
  const exact = Anchors.locate(plan, { quote: "Switch reads to the new cluster." });
  assert.equal(exact.kind, "found");
  assert.equal(exact.anchor.exact, "Switch reads to the new cluster.");
  assert.equal(plan.slice(exact.anchor.start, exact.anchor.end), exact.anchor.exact);
  assert.equal(exact.anchor.prefix.length, 32);
  assert.ok(plan.slice(0, exact.anchor.start).endsWith(exact.anchor.prefix));
  assert.ok(plan.slice(exact.anchor.end).startsWith(exact.anchor.suffix));

  const rendered = Anchors.locate(plan, {
    quote: "Copy the orders table into the new cluster with logical replication.",
  });
  assert.equal(rendered.kind, "found");
  assert.equal(
    rendered.anchor.exact,
    "Copy the `orders` table into the new cluster with **logical replication**.",
  );
  assert.deepEqual(Anchors.locate(plan, { quote: "Drop the old cluster." }), { kind: "missing" });
});

test("a repeated quote needs its context to say which place it is", () => {
  const quote = "Keep the old cluster as a fallback for 7 days.";
  assert.deepEqual(Anchors.locate(plan, { quote }), { kind: "ambiguous", count: 2 });
  const second = Anchors.locate(plan, { quote, prefix: "Switch writes to the new cluster. " });
  assert.equal(second.kind, "found");
  assert.ok(second.anchor.start > plan.indexOf("Phase 3"));
});

test("a new version carries a thread whose quote appears once, wherever it moved", () => {
  const anchor = Anchors.locate(plan, { quote: "logical replication" }).anchor;
  const revised = `# Migration plan\n\nA new introduction pushes everything down.\n\n${plan.slice(17)}`;
  const moved = Anchors.reanchor(anchor, revised);
  assert.equal(moved.kind, "carried");
  assert.equal(revised.slice(moved.anchor.start, moved.anchor.end), "logical replication");
  assert.ok(moved.anchor.start > anchor.start);
});

test("a new version marks a thread outdated when its quote is gone", () => {
  const anchor = Anchors.locate(plan, { quote: "logical replication" }).anchor;
  const revised = plan.replace("**logical replication**", "a dump and restore");
  assert.deepEqual(Anchors.reanchor(anchor, revised), { kind: "outdated" });
});

test("a repeated quote is carried only where its context clearly agrees", () => {
  const quote = "Keep the old cluster as a fallback for 7 days.";
  const third = Anchors.locate(plan, {
    quote,
    prefix: "Switch writes to the new cluster. ",
  }).anchor;
  // Both places stay; the text around the Phase 3 one still matches its stored context.
  const kept = Anchors.reanchor(third, plan.replace("## Phase 1", "## Phase 1 (one week)"));
  assert.equal(kept.kind, "carried");
  assert.ok(kept.anchor.start > plan.indexOf("Phase 3"));
  // A new version repeats the quote with the same text around both places: the context cannot
  // choose, so the thread is outdated.
  const filler = "The rollback runbook is linked from the incident channel topic. ".repeat(2);
  const once = `${filler}${quote}${filler}`;
  const anchor = Anchors.locate(once, { quote }).anchor;
  assert.deepEqual(Anchors.reanchor(anchor, `${once}${quote}${filler}`), { kind: "outdated" });
});
