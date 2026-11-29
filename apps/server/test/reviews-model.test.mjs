import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./sources.mjs";

/*
  The review status table and comment anchoring (src/reviews/status.ts, src/reviews/anchors.ts),
  as pure functions. The server's use of them is tested in reviews.test.mjs.
*/

const Status = await load("../src/reviews/status.ts");
const Anchors = await load("../src/reviews/anchors.ts");
const Site = await load("../src/reviews/site.ts");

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

test("a quote copied from the page matches across links, headings, lists and tags", () => {
  const body = `# Rollout

1. Read the [runbook](https://wiki.example/runbook) before you start.
2. Run \`deploy --canary\`, then <kbd>Enter</kbd>.

- Watch the error rate.
`;
  const across = Anchors.locate(body, { quote: "Rollout Read the runbook before" });
  assert.equal(across.kind, "found");
  assert.equal(
    across.anchor.exact,
    "Rollout\n\n1. Read the [runbook](https://wiki.example/runbook) before",
  );
  const tagged = Anchors.locate(body, { quote: "then Enter." });
  assert.equal(tagged.anchor.exact, "then <kbd>Enter</kbd>.");
  const listed = Anchors.locate(body, { quote: "then Enter. Watch the error" });
  assert.equal(listed.anchor.exact, "then <kbd>Enter</kbd>.\n\n- Watch the error");
  assert.deepEqual(Anchors.locate(body, { quote: "Read the runbook after" }), { kind: "missing" });
});

test("matching a quote takes time in proportion to the text, whatever the text holds", () => {
  const limit = 200;
  for (const [label, body, quote] of [
    ["a long run of spaces", `a${" ".repeat(250_000)}b`, "a c"],
    ["block markers and spaces", `a${" - 1.".repeat(40_000)}b`, "a c"],
    ["unclosed tags", `${"<".repeat(250_000)}x`, "x y"],
    ["unclosed link targets", `${"](".repeat(120_000)}x`, "x y"],
    ["syntax between letters", `${"a*".repeat(120_000)}`, "a a b"],
  ]) {
    const started = performance.now();
    const located = Anchors.locate(body, { quote });
    const took = performance.now() - started;
    assert.equal(located.kind, "missing", label);
    assert.ok(took < limit, `${label}: ${Math.round(took)} ms`);
  }
  // A page's text, which page quotes are matched in, is read the same way.
  for (const [label, html] of [
    ["unclosed tags", "<".repeat(500_000)],
    ["unclosed comments", "<!--".repeat(200_000)],
    ["unclosed scripts", "<script>".repeat(100_000)],
    ["unclosed end tags", `<style>${"</style ".repeat(100_000)}`],
  ]) {
    const started = performance.now();
    Site.pageText(html);
    const took = performance.now() - started;
    assert.ok(took < limit, `${label}: ${Math.round(took)} ms`);
  }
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

const Dom = await load("../src/reviews/dom.ts");

test("an element carries where its selector still picks it, showing its text or its picture", () => {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const facts = (html, files = [], unchanged = false) => ({
    path: "docs/index.html",
    page:
      html === undefined ? undefined : { text: Site.pageText(html), dom: () => Dom.parse(html) },
    files: new Map(files),
    unchanged,
  });
  const kind = (anchor, page) => Anchors.reanchorElement(anchor, page).kind;
  const node = {
    kind: "element",
    exact: "Node",
    element: { selector: "#db", tag: "g", text: "Primary DB" },
    sha256: a,
  };
  assert.equal(
    kind(node, facts('<svg><g id="db"><text>The Primary  DB</text></g></svg>')),
    "carried",
  );
  // The text elsewhere on the page is not the element.
  assert.equal(kind(node, facts('<p>Primary DB</p><svg><g id="db">Replica</g></svg>')), "outdated");
  assert.equal(kind(node, facts("<p>Primary DB</p>")), "outdated", "no such element");
  assert.equal(kind(node, facts(undefined)), "outdated", "page gone");
  assert.equal(kind(node, facts("<p>Replica</p>", [], true)), "carried", "page bytes unchanged");
  const item = {
    kind: "element",
    exact: "Item",
    element: { selector: "ul > li:nth-of-type(2)", tag: "li", text: "Second step" },
    sha256: a,
  };
  assert.equal(kind(item, facts("<ul><li>First<li>Second step<li>Third</ul>")), "carried");
  assert.equal(kind(item, facts("<ul><li>Zero<li>First<li>Second step</ul>")), "outdated", "moved");
  const picture = {
    kind: "element",
    exact: "Map",
    element: { selector: "img.map", tag: "img", src: "docs/img/map.png" },
    sha256: a,
  };
  const page = '<p>x</p><img class="map" src="img/map.png?v=2">';
  assert.equal(kind(picture, facts(page, [["docs/img/map.png", a]])), "carried");
  assert.equal(kind(picture, facts(page, [["docs/img/map.png", b]])), "outdated", "new bytes");
  assert.equal(
    kind(picture, facts('<img class="map" src="img/other.png">', [["docs/img/map.png", a]])),
    "outdated",
    "another picture there",
  );
  const region = {
    ...picture,
    kind: "region",
    box: { x: 0, y: 0, w: 1, h: 1, naturalWidth: 2, naturalHeight: 2 },
  };
  assert.deepEqual(Anchors.reanchorElement(region, facts(page, [["docs/img/map.png", a]])), {
    kind: "carried",
    anchor: region,
  });
  assert.equal(kind(region, facts("<p>no picture</p>", [["docs/img/map.png", a]])), "outdated");
  // The page's bytes are the same, the picture it shows was redrawn.
  assert.equal(kind(region, facts(page, [["docs/img/map.png", b]], true)), "outdated", "redrawn");
  assert.equal(kind(picture, facts(page, [["docs/img/map.png", a]], true)), "carried");
  const rule = {
    kind: "element",
    exact: "Rule",
    element: { selector: "hr", tag: "hr" },
    sha256: a,
  };
  assert.equal(kind(rule, facts("<hr>", [], true)), "carried");
  assert.equal(kind(rule, facts("<hr>", [])), "outdated", "nothing to tell it is the same");
});

test("the page reader picks elements by the selectors the viewer writes, in linear time", () => {
  const root = Dom.parse(
    '<!doctype html><main><section class="card main"><h2 data-testid="t">A &amp; B</h2>' +
      '<p>one<p>two<script>if (a < b) "<p>"</script></section><a href="/x" aria-label="Go">go</a></main>',
  );
  const texts = (selector) => Dom.select(root, selector).map((element) => Dom.textOf(element));
  assert.deepEqual(texts('h2[data-testid="t"]'), ["A & B"]);
  // As the viewer reads an element's text (textContent): a script's text is in it.
  assert.deepEqual(texts("section.card > p:nth-of-type(2)"), ['twoif (a < b) "<p>"']);
  assert.deepEqual(texts('a[aria-label="Go"]'), ["go"]);
  assert.deepEqual(texts("main > section.main"), ['A & Bonetwoif (a < b) "<p>"']);
  assert.deepEqual(texts("#nothing"), []);
  assert.deepEqual(texts("main p"), [], "a descendant combinator is not read");
  assert.deepEqual(texts("p:hover"), [], "nor a pseudo-class");
  for (const html of ["<div>".repeat(100_000), "<p a='".repeat(100_000), "<li>".repeat(100_000)]) {
    const started = performance.now();
    Dom.select(Dom.parse(html), "div > div:nth-of-type(1)");
    assert.ok(performance.now() - started < 1000, `${html.slice(0, 6)}… took too long`);
  }
});

test("a comment-only submission keeps the status it found and is no request for changes", () => {
  assert.equal(Status.next("in_review", { kind: "comment" }), "in_review");
  assert.equal(Status.next("changes_requested", { kind: "comment" }), "changes_requested");
  assert.equal(Status.next("approved", { kind: "comment" }), null);
  assert.equal(Status.next("withdrawn", { kind: "comment" }), null);
  const submissions = [
    { reviewerId: "ana", kind: "request_changes" },
    { reviewerId: "ana", kind: "comment" },
  ];
  assert.equal(Status.openRequests(submissions, "cy"), 1, "a later comment withdraws nothing");
});

const RV = await import("@talkto/api/reviews");
const { Schema } = await import("effect");
const Files = await load("../src/reviews/files.ts");
const decodeSite = (value) => Schema.decodeUnknownExit(RV.Site)(value);
const refused = (value) => {
  const exit = decodeSite(value);
  assert.equal(exit._tag, "Failure", JSON.stringify(value).slice(0, 120));
  return String(exit.cause);
};

test("a file set needs an HTML entry it holds, distinct relative paths and allowed types", () => {
  const page = { path: "index.html", text: "<h1>Hi</h1>" };
  assert.equal(decodeSite({ entry: "index.html", files: [page] })._tag, "Success");
  refused({ entry: "style.css", files: [page, { path: "style.css", text: "" }] });
  refused({ entry: "about.html", files: [page] });
  refused({ entry: "index.html", files: [page, page] });
  for (const path of ["../secret.html", "/abs.html", "a//b.html", ".hidden/x.html", "x.exe", "x"])
    refused({ entry: "index.html", files: [page, { path, text: "x" }] });
  // Binary types only as base64; text either way, but exactly one of them.
  refused({ entry: "index.html", files: [page, { path: "logo.png", text: "PNG" }] });
  refused({ entry: "index.html", files: [page, { path: "a.css", text: "", base64: "" }] });
  refused({ entry: "index.html", files: [page, { path: "logo.png", base64: "not base64!" }] });
  const png = { path: "img/logo.png", base64: Buffer.from([137, 80, 78, 71]).toString("base64") };
  assert.equal(decodeSite({ entry: "index.html", files: [page, png] })._tag, "Success");
});

test("a file set is capped per file, in count and in total", () => {
  const page = { path: "index.html", text: "<p>x</p>" };
  const big = (path, bytes) => ({ path, text: "a".repeat(bytes) });
  refused({ entry: "index.html", files: [page, big("big.txt", RV.maxSiteFileBytes + 1)] });
  assert.equal(
    decodeSite({ entry: "index.html", files: [page, big("ok.txt", RV.maxSiteFileBytes)] })._tag,
    "Success",
  );
  const total = [page, ...[0, 1, 2].map((n) => big(`part${n}.txt`, RV.maxSiteFileBytes - 10))];
  refused({ entry: "index.html", files: total });
  const many = Array.from({ length: RV.maxSiteFiles }, (_, n) => ({ path: `f${n}.txt`, text: "" }));
  refused({ entry: "index.html", files: [page, ...many] });
});

test("a page's text is what a reader sees before scripts run", () => {
  const html = `<!doctype html><html><head><title>Setup</title><style>h1{color:red}</style></head>
  <body><nav><a href="index.html">Home</a> <a href="setup.html">Setup</a></nav>
  <h1>Install &amp; configure</h1><p>Run <code>pnpm&nbsp;install</code>, then <b>start</b> it.</p>
  <!-- a note --><script>document.body.append("Written by a script")</script>
  <ul><li>One</li><li>Two</li></ul></body></html>`;
  assert.equal(
    Site.pageText(html),
    "Home Setup Install & configure Run pnpm install, then start it. One Two",
  );
  assert.equal(Site.normalizeQuote("  Run pnpm\n install,  "), "Run pnpm install,");
});

test("a files address opens one version until it expires, and a forged one opens nothing", async () => {
  const secret = Files.newKey();
  const now = Date.UTC(2026, 10, 28, 12, 5, 0);
  const expires = Files.expiryFor(now);
  assert.ok(expires * 1000 >= now + Files.addressSeconds * 1000);
  assert.equal(Files.expiryFor(now + 60_000), expires, "one address per window");
  const value = await Files.token(secret, "review-1", 2, expires);
  assert.equal(await Files.verify(secret, "review-1", value, now), 2);
  assert.equal(await Files.verify(secret, "review-1", value, expires * 1000), null, "expired");
  assert.equal(await Files.verify(secret, "review-2", value, now), null, "another review");
  assert.equal(await Files.verify(Files.newKey(), "review-1", value, now), null, "another key");
  const [, , mac] = value.split(".");
  assert.equal(await Files.verify(secret, "review-1", `3.${expires}.${mac}`, now), null);
  assert.equal(await Files.verify(secret, "review-1", `2.${expires + 1800}.${mac}`, now), null);
  assert.equal(await Files.verify(secret, "review-1", "garbage", now), null);
  assert.ok(Files.contentSecurityPolicy.includes("connect-src 'none'"));
  assert.ok(Files.contentSecurityPolicy.includes("default-src 'none'"));
});

test("a files key that does not decode makes and opens no address", async () => {
  const reviewId = "5b0f1c1e-7a52-4c3e-9a6f-2f4f3b1d9c10";
  const expires = Math.floor(Date.now() / 1000) + 3600;
  for (const broken of ["not base64url!", "", "c2hvcnQ"]) {
    await assert.rejects(Files.token(broken, reviewId, 1, expires), broken);
    // Signed with an all-zero key, which a broken key once fell back to.
    const zero = await Files.token("A".repeat(43), reviewId, 1, expires);
    await assert.rejects(Files.verify(broken, reviewId, zero, Date.now()), broken);
  }
});

test("a server's memory holds entries up to a byte budget, dropping the least recently used", async () => {
  const Cache = await load("../src/reviews/cache.ts");
  const cache = Cache.bounded(10, (value) => value.length);
  cache.set("a", "aaaa");
  cache.set("b", "bbbb");
  assert.equal(cache.get("a"), "aaaa", "a is now the most recent");
  cache.set("c", "cccc");
  assert.equal(cache.get("b"), undefined, "b, the least recent, made room");
  assert.deepEqual(
    [...cache.entries()].map(([key]) => key),
    ["a", "c"],
  );
  assert.equal(cache.bytes(), 8);
  cache.set("big", "x".repeat(11));
  assert.equal(cache.get("big"), undefined, "larger than the budget: not kept");
  assert.equal(cache.bytes(), 8, "and nothing dropped for it");
  cache.set("a", "aaaaaaaaaa");
  assert.deepEqual(
    [...cache.entries()].map(([key]) => key),
    ["a"],
  );
  assert.equal(cache.bytes(), 10);
});

test("a files token names a version of at most as many digits as the largest version", async () => {
  const reviewId = "5b0f1c1e-7a52-4c3e-9a6f-2f4f3b1d9c10";
  const key = "A".repeat(43);
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const last = await Files.token(key, reviewId, RV.maxVersions, expires);
  assert.equal(await Files.verify(key, reviewId, last, Date.now()), RV.maxVersions);
  const longer = await Files.token(key, reviewId, 10 ** Files.versionDigits, expires);
  assert.equal(await Files.verify(key, reviewId, longer, Date.now()), null);
});
