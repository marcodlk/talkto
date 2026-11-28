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
