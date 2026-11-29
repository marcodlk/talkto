import { Context, Effect, Encoding, Schema } from "effect";
import type * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";

/*
  HTML versions' files. Their bytes live in the deployment's transfer bucket (the `TRANSFERS`
  binding, as the history archive uses it), one object per distinct file under
  `reviews/<serverId>/<sha256>`, so a version that repeats a file stores nothing new and a retried
  publication rewrites the same objects. The server's SQLite keeps only each version's manifest.

  A browser loads a version's files from an address that needs no sign-in, because the page frame
  is sandboxed without allow-same-origin and sends no cookies:
  `/v1/review-files/<serverId>/<reviewId>/<token>/<path>`. The token names the version and when the
  address expires, signed with a key the server keeps (review_keys), so nothing is stored per
  address and a forged or expired one is refused.
*/

/** The prefix of one server's review files in the bucket. */
export const serverPrefix = (serverId: M.ServerId) => `reviews/${serverId}/`;
/** The object holding a file with this SHA-256. */
export const objectKey = (serverId: M.ServerId, sha256: string) =>
  `${serverPrefix(serverId)}${sha256}`;
/** Where the files of a server's reviews are served. */
export const routePrefix = "/v1/review-files/";

/** The bucket could not store or read a file; nothing was published. */
export class FilesUnavailable extends Schema.TaggedError<FilesUnavailable>()("FilesUnavailable", {
  operation: Schema.String,
}) {}
/** Application-owned port for the review files of one deployment's bucket. */
export class ReviewFiles extends Context.Service<
  ReviewFiles,
  {
    /** Whether the deployment has a bucket: without one, HTML versions are refused. */
    readonly available: boolean;
    /** Write one file; writing the same key again stores the same bytes. */
    readonly put: (
      key: string,
      bytes: Uint8Array,
      contentType: string,
    ) => Effect.Effect<void, FilesUnavailable>;
    /** One file's bytes, or null when it is gone. */
    readonly get: (key: string) => Effect.Effect<Uint8Array | null, FilesUnavailable>;
    /** Remove files no version holds; removing a missing one does nothing. */
    readonly remove: (keys: ReadonlyArray<string>) => Effect.Effect<void, FilesUnavailable>;
  }
>()("@talkto/reviews/ReviewFiles") {}
const fail = (operation: string) => () => new FilesUnavailable({ operation });
/** The files on the transfer bucket's Worker binding. */
export const fromBucket = (bucket: R2Bucket) =>
  ReviewFiles.of({
    available: true,
    put: (key, bytes, contentType) =>
      Effect.tryPromise({
        try: () => bucket.put(key, bytes, { httpMetadata: { contentType } }),
        catch: fail("put"),
      }).pipe(Effect.asVoid),
    get: (key) =>
      Effect.tryPromise({
        try: () =>
          bucket
            .get(key)
            .then((object) =>
              object === null ? null : object.arrayBuffer().then((data) => new Uint8Array(data)),
            ),
        catch: fail("get"),
      }),
    remove: (keys) =>
      Effect.tryPromise({
        try: () => bucket.delete([...keys]),
        catch: fail("remove"),
      }),
  });
/** A deployment without a bucket: Markdown reviews only. */
export const unavailable = ReviewFiles.of({
  available: false,
  put: () => Effect.fail(new FilesUnavailable({ operation: "absent" })),
  get: () => Effect.fail(new FilesUnavailable({ operation: "absent" })),
  remove: () => Effect.void,
});

/** How long a files address works: at least an hour after it was handed out. */
export const addressSeconds = 3_600;
/**
 * Addresses expire on these boundaries, so every read within one window hands out the same
 * address and an open page's frame keeps its address between polls.
 */
const windowSeconds = 1_800;
/** When an address handed out at `nowMs` expires, in Unix seconds. */
export const expiryFor = (nowMs: number) =>
  Math.ceil((nowMs / 1000 + addressSeconds) / windowSeconds) * windowSeconds;

const mac = async (secret: string, reviewId: M.ReviewId, version: number, expires: number) => {
  const raw = Encoding.decodeBase64Url(secret);
  // A key that does not decode signs nothing: no address is made or accepted with a stand-in.
  if (raw._tag === "Failure" || raw.success.length < 32)
    throw new Error("The review files key is not a 32-byte base64url key.");
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(raw.success),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`talkto.review-files.v1:${reviewId}:${version}:${expires}`),
  );
  return Encoding.encodeBase64Url(new Uint8Array(signed).slice(0, 16));
};
/** A new server key: 32 random bytes, base64url. */
export const newKey = () => Encoding.encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
/** The token of one version's files address: `<version>.<expires>.<signature>`. */
export const token = async (
  secret: string,
  reviewId: M.ReviewId,
  version: number,
  expires: number,
) => `${version}.${expires}.${await mac(secret, reviewId, version, expires)}`;
/** A token's version digits: as many as the largest version (`RV.maxVersions`) has. */
export const versionDigits = String(RV.maxVersions).length;
const tokenPattern = new RegExp(
  `^(\\d{1,${versionDigits}})\\.(\\d{1,12})\\.([A-Za-z0-9_-]{22})$`,
  "u",
);
/** The version a token opens, or null when it is malformed, forged or expired. */
export const verify = async (
  secret: string,
  reviewId: M.ReviewId,
  value: string,
  nowMs: number,
): Promise<number | null> => {
  const match = tokenPattern.exec(value);
  if (match === null) return null;
  const version = Number(match[1]);
  const expires = Number(match[2]);
  if (version < 1 || expires * 1000 <= nowMs) return null;
  const expected = await mac(secret, reviewId, version, expires);
  // Equal length by construction; compare every character so the time says nothing.
  let difference = 0;
  for (let i = 0; i < expected.length; i++)
    difference |= expected.charCodeAt(i) ^ (match[3] ?? "").charCodeAt(i);
  return difference === 0 ? version : null;
};
/** The address a version's files are served below, ending in `/`. */
export const filesUrl = (
  origin: string,
  serverId: M.ServerId,
  reviewId: M.ReviewId,
  value: string,
) => `${origin}${routePrefix}${serverId}/${reviewId}/${value}/`;

/**
 * Every served file's policy: nothing loaded from another origin, no fetch, XHR, WebSocket or
 * EventSource (`connect-src 'none'`), no forms, no frames, and a sandbox like the viewer's frame
 * (scripts and dialogs, an opaque origin), so even a page opened on its own cannot act as TalkTo's
 * origin. Inline scripts and styles run: the pages are the author's.
 *
 * This is not a seal. CSP does not govern WebRTC, and browsers do not reliably apply it to DNS
 * prefetch or preconnect hints, so a hostile page's scripts can still send data from the reader's
 * browser to another host (QA.md, known limits). `x-dns-prefetch-control: off` turns off the
 * prefetching that browsers honor it for.
 */
export const contentSecurityPolicy = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "media-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-scripts allow-modals",
].join("; ");
/** Headers on every files response, the refusals included. */
export const baseHeaders = () => ({
  "content-security-policy": contentSecurityPolicy,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-dns-prefetch-control": "off",
  // The frame is an opaque origin: its module scripts and fonts are cross-origin requests.
  "access-control-allow-origin": "*",
  "cross-origin-resource-policy": "cross-origin",
});
/** A served page asks the viewer for a new address when the document it held is gone. */
export const frameGoneScript = `parent.postMessage({ type: "plannotator-frame-gone" }, "*");\n`;
/** The page served in place of a frame document this server no longer holds. */
export const frameGonePage = `<!doctype html><meta charset="utf-8"><script src="${routePrefix}frame-gone.js"></script>`;
/** The page documents a server object keeps, at most, in bytes of memory (service.ts `Memory`). */
export const maxFrameCacheBytes = 32 * 1_048_576;
/** The page texts and HTML a server object keeps, at most, in bytes of memory. */
export const maxTextCacheBytes = 32 * 1_048_576;
/** How long a server holds a frame document. */
export const frameMillis = 3_600_000;
/** Largest frame document: the largest page and the viewer's additions to it. */
export const maxFrameBytes = 2_097_152 + 262_144;
