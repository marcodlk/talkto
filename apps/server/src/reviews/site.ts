import { Encoding } from "effect";
import * as RV from "@talkto/api/reviews";
import type * as Model from "./model.js";

/*
  HTML versions' files, without storage: decoding what an author sent, the manifest a version
  keeps, and the text a page shows, which comments anchor to. Pure, so the rules are tested without
  a server (test/reviews-model.test.mjs).
*/

/** A file's bytes: text as UTF-8, or base64 decoded (the schema checked the alphabet). */
export const bytesOf = (file: RV.SiteFile): Uint8Array => {
  if (file.text !== undefined) return new TextEncoder().encode(file.text);
  const decoded = Encoding.decodeBase64(file.base64 ?? "");
  return decoded._tag === "Success" ? decoded.success : new Uint8Array();
};

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
/** A file's SHA-256, lowercase hex: the name of its object in the bucket. */
export const sha256 = async (bytes: Uint8Array) =>
  hex(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));

/** One decoded file of a set, ready to store. */
export interface Prepared {
  readonly file: Model.ManifestFile;
  readonly bytes: Uint8Array;
}
/** Decode and hash every file of a set; the manifest lists them in the order they were sent. */
export const prepare = async (site: RV.Site) => {
  const files: Array<Prepared> = [];
  for (const file of site.files) {
    const bytes = bytesOf(file);
    files.push({
      bytes,
      file: {
        path: file.path,
        type: RV.contentTypeOf(file.path) ?? "application/octet-stream",
        bytes: bytes.length,
        sha256: await sha256(bytes),
      },
    });
  }
  const manifest: Model.Manifest = { entry: site.entry, files: files.map((item) => item.file) };
  return {
    files,
    manifest,
    bytes: files.reduce((total, item) => total + item.bytes.length, 0),
  };
};

/** A manifest's entry for one path, or null. */
export const fileAt = (manifest: Model.Manifest, path: string) =>
  manifest.files.find((file) => file.path === path) ?? null;

const entities = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["ndash", "–"],
  ["mdash", "—"],
  ["hellip", "…"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["copy", "©"],
  ["middot", "·"],
  ["times", "×"],
  ["rarr", "→"],
  ["larr", "←"],
]);
export const decodeEntities = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return entities.get(name.toLowerCase()) ?? whole;
  });
/** Elements whose content a reader never sees as text. */
const hidden = new Set(["script", "style", "template", "noscript", "head", "object", "iframe"]);
/** Elements that start a new line or cell: their tags read as a space. */
const blocks = new Set([
  ..."address article aside blockquote br dd details div dl dt figcaption figure footer form".split(
    " ",
  ),
  ..."h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody td tfoot th".split(
    " ",
  ),
  ..."thead tr ul button label option".split(" "),
]);
const isNameChar = (char: string | undefined) => char !== undefined && /[A-Za-z0-9]/u.test(char);
/** The tag name starting at `at` (after `<` and any `/`), lowercase. */
const nameAt = (lower: string, at: number) => {
  let end = at;
  while (isNameChar(lower[end])) end += 1;
  return lower.slice(at, end);
};
/** Where the end tag `</name …>` of a hidden element closes, from `from`, or -1. */
const closingOf = (lower: string, name: string, from: number) => {
  for (
    let at = lower.indexOf(`</${name}`, from);
    at !== -1;
    at = lower.indexOf(`</${name}`, at + 1)
  ) {
    let next = at + 2 + name.length;
    if (isNameChar(lower[next])) continue;
    while (/\s/u.test(lower[next] ?? "")) next += 1;
    if (lower[next] === ">") return next + 1;
  }
  return -1;
};

/**
 * The text a page shows before its scripts run: no head, scripts, styles or comments; block
 * elements separate words, inline ones do not; entities decoded and whitespace runs as one space.
 * Comments on a page anchor to this text, so a quote a script wrote is not found in it. One pass
 * over the HTML: an unclosed comment or hidden element hides the rest of the page, as a browser
 * reads it, and the time taken is proportional to the page whatever it holds.
 */
export const pageText = (html: string) => {
  const lower = html.toLowerCase();
  const parts: Array<string> = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) {
      parts.push(html.slice(at));
      break;
    }
    parts.push(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close === -1) break;
      parts.push(" ");
      at = close + 3;
      continue;
    }
    const close = html.indexOf(">", open + 1);
    // No `>` from here on: what is left is text.
    if (close === -1) {
      parts.push(html.slice(open));
      break;
    }
    const slash = html[open + 1] === "/";
    const name = nameAt(lower, open + (slash ? 2 : 1));
    if (!slash && hidden.has(name)) {
      const end = closingOf(lower, name, close + 1);
      if (end === -1) break;
      parts.push(" ");
      at = end;
      continue;
    }
    if (blocks.has(name)) parts.push(" ");
    at = close + 1;
  }
  return decodeEntities(parts.join("")).replace(/\s+/gu, " ").trim();
};

/** A quote as page text holds it: whitespace runs as one space, trimmed. */
export const normalizeQuote = (quote: string) => quote.replace(/\s+/gu, " ").trim();
