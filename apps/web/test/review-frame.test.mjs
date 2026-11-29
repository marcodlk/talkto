import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer as createVite } from "vite";

/*
  The review frame's pure rules: where a link in an HTML version's page leads, the comment pane's
  width limits and keyboard steps, the task chip, and the file tree, its counts and its steps. The frame itself is walked in a browser (QA.md).
*/

const load = async (t, path) => {
  const vite = await createVite({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  t.after(() => vite.close());
  return vite.ssrLoadModule(path);
};

const files = ["index.html", "guide/setup.html", "guide/faq.htm", "style.css", "img/map.png"];

test("a link in a page opens another page of the version, and nothing outside it", async (t) => {
  const { linkTarget } = await load(t, "/src/review-frame/links.ts");
  assert.deepEqual(linkTarget("guide/setup.html", "index.html", files), {
    kind: "page",
    path: "guide/setup.html",
    hash: undefined,
  });
  assert.deepEqual(linkTarget("faq.htm#billing", "guide/setup.html", files), {
    kind: "page",
    path: "guide/faq.htm",
    hash: "billing",
  });
  assert.deepEqual(linkTarget("../index.html", "guide/setup.html", files), {
    kind: "page",
    path: "index.html",
    hash: undefined,
  });
  assert.deepEqual(linkTarget("?tab=2#install", "guide/setup.html", files), {
    kind: "same",
    search: "?tab=2",
    hash: "#install",
  });
  assert.deepEqual(linkTarget("img/map.png", "index.html", files), {
    kind: "file",
    path: "img/map.png",
  });
  assert.deepEqual(linkTarget("pricing.html", "index.html", files), {
    kind: "missing",
    path: "pricing.html",
  });
  for (const href of [
    "https://example.com/",
    "//example.com/x.html",
    "mailto:a@b.c",
    "javascript:alert(1)",
  ])
    assert.deepEqual(linkTarget(href, "index.html", files), { kind: "elsewhere" }, href);
});

test("the comment pane stays within limits that follow the window", async (t) => {
  const pane = await load(t, "/src/review-frame/pane.tsx");
  assert.deepEqual(pane.paneLimits(1440), { min: 260, max: 760 });
  assert.deepEqual(pane.paneLimits(900), { min: 260, max: 540 });
  assert.deepEqual(pane.paneLimits(500), { min: 260, max: 260 });
  assert.equal(pane.defaultPane(1440), 432, "30% of a wide window");
  assert.equal(pane.defaultPane(800), 260, "never narrower than the minimum");
  assert.equal(pane.clampPane(9999, 1440), 760);
  assert.equal(pane.clampPane(10, 1440), 260);
});

test("the keyboard moves the boundary in steps, and Home and End go to the limits", async (t) => {
  const { keyedPane } = await load(t, "/src/review-frame/pane.tsx");
  assert.equal(keyedPane("ArrowLeft", false, 400, 1440), 416, "left widens the comments");
  assert.equal(keyedPane("ArrowRight", false, 400, 1440), 384);
  assert.equal(keyedPane("ArrowLeft", true, 400, 1440), 464);
  assert.equal(keyedPane("ArrowLeft", true, 750, 1440), 760, "never past the limit");
  assert.equal(keyedPane("Home", false, 400, 1440), 260);
  assert.equal(keyedPane("End", false, 400, 1440), 760);
  assert.equal(keyedPane("Enter", false, 400, 1440), null);
});

test("the bar's task chip names the task a review approves, links to it and says where its approval stands", async (t) => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { TaskChip } = await load(t, "/src/review-frame/bar.tsx");
  const task = {
    id: "8f4a3a51-1c39-4a3b-9b8e-1f0f8a3e2c11",
    number: 7,
    title: "Drop the legacy table",
    state: "blocked",
    approval: "waiting",
    url: "https://talkto.test/app/shared/s/board/T-7",
  };
  const names = { "b6a1c0de-0000-4000-8000-000000000001": "Alice" };
  const html = (value) =>
    renderToStaticMarkup(
      createElement(TaskChip, { task: value, name: (id) => names[id] ?? "Someone" }),
    ).replaceAll("<!-- -->", "");
  const waiting = html(task);
  assert.ok(waiting.includes('href="https://talkto.test/app/shared/s/board/T-7" target="_top"'));
  assert.ok(waiting.includes('title="T-7 Drop the legacy table. Needs you.'));
  assert.ok(waiting.includes(">T-7<span"));
  assert.ok(waiting.includes(">Needs you</span>"), "the state as the Board names it");
  assert.ok(waiting.includes("Approving this review approves the task"));
  assert.ok(
    html({ ...task, state: "ready", approval: "approved" }).includes(
      "This review approved the task.",
    ),
  );
  const elsewhere = html({
    ...task,
    state: "ready",
    approval: "decided_on_board",
    decision: {
      kind: "approved",
      byId: "b6a1c0de-0000-4000-8000-000000000001",
      at: "2026-11-28T10:00:00.000Z",
    },
  });
  assert.ok(
    elsewhere.includes("decided on the Board, not by this review. Alice approved it on the Board."),
  );
  assert.ok(
    html({ ...task, state: "canceled", approval: "ended" }).includes("ended before anyone decided"),
  );
});

const site = [
  "index.html",
  "guide/setup.html",
  "guide/faq.html",
  "api/v1/users.html",
  "api/v1/teams.html",
  "about.html",
];

test("the tree groups files by folder, top level first, and the filter keeps matching paths", async (t) => {
  const { foldersOf, filtered } = await load(t, "/src/review-frame/files.ts");
  const folders = foldersOf(site);
  assert.deepEqual(folders, [
    { path: "", files: ["index.html", "about.html"] },
    { path: "api/v1", files: ["api/v1/users.html", "api/v1/teams.html"] },
    { path: "guide", files: ["guide/setup.html", "guide/faq.html"] },
  ]);
  assert.deepEqual(filtered(folders, "V1 team"), [
    { path: "api/v1", files: ["api/v1/teams.html"] },
  ]);
  assert.deepEqual(filtered(folders, "  "), folders);
  assert.deepEqual(filtered(folders, "nothing"), []);
});

test("each file counts its open comments and comment drafts; folders sum their files", async (t) => {
  const { foldersOf, fileCounts, countOf, folderCount } = await load(
    t,
    "/src/review-frame/files.ts",
  );
  const counts = fileCounts(
    [
      { page: "guide/faq.html", state: "open" },
      { page: "guide/faq.html", state: "resolved" },
      { page: "guide/setup.html", state: "open" },
      { state: "open" },
    ],
    [
      { page: "guide/faq.html", kind: "comment" },
      { page: "about.html", kind: "comment" },
      { page: "about.html", kind: "reply" },
    ],
  );
  assert.deepEqual(countOf(counts, "guide/faq.html"), { open: 1, drafts: 1 });
  assert.deepEqual(countOf(counts, "about.html"), { open: 0, drafts: 1 });
  assert.deepEqual(countOf(counts, "index.html"), { open: 0, drafts: 0 });
  const guide = foldersOf(site).find((folder) => folder.path === "guide");
  assert.deepEqual(folderCount(counts, guide), { open: 2, drafts: 1 });
});

test("the steps go through files with comments or drafts in tree order and wrap around", async (t) => {
  const { foldersOf, fileCounts, stepTargets, stepFrom, stepIndex } = await load(
    t,
    "/src/review-frame/files.ts",
  );
  const folders = foldersOf(site);
  const order = folders.flatMap((folder) => folder.files);
  const counts = fileCounts(
    [
      { page: "guide/faq.html", state: "open" },
      { page: "about.html", state: "open" },
    ],
    [{ page: "api/v1/teams.html", kind: "comment" }],
  );
  const targets = stepTargets(folders, counts);
  assert.deepEqual(targets, ["about.html", "api/v1/teams.html", "guide/faq.html"]);
  assert.equal(stepFrom(order, targets, "about.html", 1), "api/v1/teams.html");
  assert.equal(stepFrom(order, targets, "guide/faq.html", 1), "about.html");
  assert.equal(stepFrom(order, targets, "about.html", -1), "guide/faq.html");
  // From a file without comments: the next target after it in the tree, or the one before it.
  assert.equal(stepFrom(order, targets, "api/v1/users.html", 1), "api/v1/teams.html");
  assert.equal(stepFrom(order, targets, "api/v1/users.html", -1), "about.html");
  assert.equal(stepFrom(order, targets, "guide/setup.html", 1), "guide/faq.html");
  assert.equal(stepFrom(order, [], "index.html", 1), null);
  assert.equal(stepIndex(targets, "api/v1/teams.html"), 2);
  assert.equal(stepIndex(targets, "index.html"), null);
});

test("a picture's src names a file of the version only when it resolves inside it", async (t) => {
  const { fileOfSrc } = await load(t, "/src/review-frame/files.ts");
  const files = ["guide/setup.html", "img/map.png", "guide/shot one.png"];
  assert.equal(fileOfSrc("../img/map.png", "guide/setup.html", files), "img/map.png");
  assert.equal(fileOfSrc("shot%20one.png", "guide/setup.html", files), "guide/shot one.png");
  assert.equal(fileOfSrc("https://example.com/img/map.png", "guide/setup.html", files), null);
  assert.equal(fileOfSrc("missing.png", "guide/setup.html", files), null);
});

test("a decision waits while an older version is shown, and says which version to open", async (t) => {
  const { decisionHold } = await load(t, "/src/review-frame/submit.tsx");
  assert.equal(decisionHold(2, 2), null);
  assert.equal(
    decisionHold(1, 2),
    "You are reading version 1. Open version 2 to approve it or request changes.",
  );
});

test("the back arrow goes only to a page of TalkTo itself", async (t) => {
  const { backPath } = await load(t, "/src/review-frame/links.ts");
  const origin = "https://talkto.test";
  assert.equal(
    backPath("/app/shared/s/reviews?status=open#top", origin),
    "/app/shared/s/reviews?status=open#top",
  );
  for (const value of [
    null,
    "",
    "//evil.example/x",
    "/\\evil.example",
    "/\\/evil.example",
    "https://evil.example/",
    "javascript:alert(1)",
    "app/reviews",
  ])
    assert.equal(backPath(value, origin), null, String(value));
});

test("a link in a Markdown version scrolls to its own heading, and opens nothing else", async (t) => {
  const { markdownLink } = await load(t, "/src/review-frame/links.ts");
  assert.deepEqual(markdownLink("#rollback"), { kind: "fragment" });
  for (const href of [
    "https://example.com/runbook",
    "http://example.com",
    "//example.com/x",
    "mailto:ops@example.com",
    "www.example.com",
    "other.md",
    "/app/servers",
  ])
    assert.deepEqual(
      markdownLink(href),
      { kind: "held", note: `Links to other sites do not open in a review: ${href}` },
      href,
    );
});

test("a thread is drawn only on the version its anchor was placed on", async (t) => {
  const { drawnOnVersion, listedOnVersion } = await load(t, "/src/review-frame/placement.ts");
  const carried = { state: "open", createdVersion: 1, version: 3 };
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => listedOnVersion(carried, n)),
    [true, true, true, false],
  );
  assert.deepEqual(
    [1, 2, 3].map((n) => drawnOnVersion(carried, n)),
    [false, false, true],
  );
  const outdated = { state: "outdated", createdVersion: 1, version: 2 };
  assert.deepEqual(
    [1, 2, 3].map((n) => listedOnVersion(outdated, n)),
    [true, true, true],
  );
  assert.deepEqual(
    [1, 2, 3].map((n) => drawnOnVersion(outdated, n)),
    [false, true, false],
  );
});
