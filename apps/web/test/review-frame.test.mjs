import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer as createVite } from "vite";

/*
  The review frame's pure rules: where a link in an HTML version's page leads, and the comment
  pane's width limits and keyboard steps. The frame itself is walked in a browser (QA.md).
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

test("the header names the task a review approves, links to it and says where its approval stands", async (t) => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { TaskLine } = await load(t, "/src/review-frame/task-line.tsx");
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
      createElement(TaskLine, { task: value, name: (id) => names[id] ?? "Someone" }),
    ).replaceAll("<!-- -->", "");
  const waiting = html(task);
  assert.ok(waiting.includes('href="https://talkto.test/app/shared/s/board/T-7" target="_top"'));
  assert.ok(waiting.includes(">T-7 Drop the legacy table</a>"));
  assert.ok(waiting.includes("<span>Needs you</span>"), "the state as the Board names it");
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
