import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer as createVite } from "vite";

/*
  The review frame's pure rules: where a link in an HTML version's page leads. The frame itself
  is walked in a browser (QA.md).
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
