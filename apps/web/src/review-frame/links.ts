/*
  Where a link clicked in an HTML version's page leads. Pages link to each other by relative paths;
  the review opens such a page itself, and follows nothing outside the version.
*/

/** The base addresses resolve against: links are judged as paths of the version. */
const local = "https://pages.invalid/";

export type LinkTarget =
  /** Another page of the version, with the fragment to scroll to. */
  | { readonly kind: "page"; readonly path: string; readonly hash: string | undefined }
  /** The same page with another query or fragment: the frame loads it again in place. */
  | { readonly kind: "same"; readonly search: string; readonly hash: string }
  /** A file of the version that is not a page (an image, a stylesheet). */
  | { readonly kind: "file"; readonly path: string }
  /** A path the version does not hold. */
  | { readonly kind: "missing"; readonly path: string }
  /** Another site, or no address at all. */
  | { readonly kind: "elsewhere" };

export const isPage = (path: string) => /\.html?$/iu.test(path);

/** Where `href`, clicked on `page`, leads among the version's `files`. */
export const linkTarget = (
  href: string,
  page: string,
  files: ReadonlyArray<string>,
): LinkTarget => {
  let target: URL;
  let path: string;
  try {
    target = new URL(href, `${local}${page}`);
    path = decodeURIComponent(target.pathname.slice(1));
  } catch {
    return { kind: "elsewhere" };
  }
  if (target.origin !== new URL(local).origin) return { kind: "elsewhere" };
  if (path === page) return { kind: "same", search: target.search, hash: target.hash };
  if (!files.includes(path)) return { kind: "missing", path };
  if (!isPage(path)) return { kind: "file", path };
  return { kind: "page", path, hash: target.hash === "" ? undefined : target.hash.slice(1) };
};

/**
 * Where the review's back arrow may go: a page of TalkTo itself, as its path, query and fragment,
 * or null. Judged as a browser reads the address, so `/\evil.example` (read as `//evil.example`)
 * and other schemes are refused.
 */
export const backPath = (value: string | null, origin: string): string | null => {
  if (value === null || !value.startsWith("/")) return null;
  let target: URL;
  try {
    target = new URL(value, origin);
  } catch {
    return null;
  }
  return target.origin === origin ? `${target.pathname}${target.search}${target.hash}` : null;
};

/**
 * What a click on a link in a Markdown version does: a fragment scrolls the document, anything
 * else stays put and the review shows where it led, as a page's link to another site does.
 */
export const markdownLink = (
  href: string,
): { readonly kind: "fragment" } | { readonly kind: "held"; readonly note: string } =>
  href.startsWith("#")
    ? { kind: "fragment" }
    : { kind: "held", note: `Links to other sites do not open in a review: ${href}` };
