import type * as Envelope from "@talkto/api/envelope";
import type * as M from "@talkto/api/models";
import * as Configuration from "../configuration.js";
import * as Responses from "../responses.js";
import * as Served from "./served.js";
import * as Transfers from "./transfers.js";

/**
 * Each read from the bucket is one ranged request of at most this many bytes, buffered whole, so
 * no single store request lasts as long as a slow download: celld bounds each to 15 seconds.
 */
export const chunkBytes = 8 * 2 ** 20;
/** The buffer is handed on in slices this size, so a slow client keeps the stream active. */
const sliceBytes = 256 * 2 ** 10;
/** Server keys each isolate keeps; the oldest leaves first. */
const remembered = 1000;
const keys = new Map<string, Promise<CryptoKey>>();

/** Whether a server ID names a live server, answered without waking any server object. */
export type Known = (serverId: M.ServerId) => Promise<boolean>;

const notFound = (meta: Envelope.Meta) =>
  Responses.failure(404, "not_found", "No such transfer object.", meta);
const invalid = (status: number, message: string, meta: Envelope.Meta) =>
  Responses.failure(status, "invalid_input", message, meta);

/** The server's link key, from its object the first time this isolate needs it. */
const serverKey = async (env: Env, serverId: M.ServerId): Promise<CryptoKey | null> => {
  const cached = keys.get(serverId);
  if (cached !== undefined) return cached;
  const raw = await env.SERVERS.getByName(serverId).transferKey();
  if (raw === null) return null;
  const key = Served.importKey(raw);
  keys.set(serverId, key);
  if (keys.size > remembered) {
    const oldest = keys.keys().next();
    if (oldest.done !== true) keys.delete(oldest.value);
  }
  return key;
};

/**
 * Write exactly the signed size, once. Content-Length is checked before the body is read, and
 * the body streams into the bucket through a `FixedLengthStream`, which fails on one byte more or
 * fewer; any failure deletes what was written, so the sender can run the same link again.
 */
const upload = async (
  request: Request,
  bucket: R2Bucket,
  key: string,
  bytes: number,
  meta: Envelope.Meta,
) => {
  const declared = request.headers.get("content-length");
  if (declared === null)
    return invalid(411, `Send exactly ${bytes} bytes with a Content-Length header.`, meta);
  if (declared !== String(bytes))
    return invalid(
      400,
      `This link uploads exactly ${bytes} bytes; the request declares ${declared}.`,
      meta,
    );
  if ((await bucket.head(key)) !== null)
    return Responses.failure(
      412,
      "idempotency_conflict",
      "This object already arrived. Each link writes its object only once.",
      meta,
    );
  let received = 0;
  let ended = false;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() {
      ended = true;
    },
  });
  const exact = new FixedLengthStream(bytes);
  const [sent, stored] = await Promise.allSettled([
    (request.body ?? new Blob([]).stream()).pipeThrough(counted).pipeTo(exact.writable),
    bucket.put(key, exact.readable, { httpMetadata: { contentType: "application/octet-stream" } }),
  ]);
  if (sent.status === "fulfilled" && stored.status === "fulfilled")
    return new Response(null, { status: 200 });
  await bucket.delete(key).catch(() => undefined);
  if (ended && received === bytes)
    return Responses.failure(
      503,
      "storage_unavailable",
      "The upload could not be stored. Run the same upload again.",
      meta,
      stored.status === "rejected" ? stored.reason : undefined,
    );
  return invalid(
    400,
    `The upload was ${ended ? "" : "cut off at "}${received} bytes, not the ${bytes} this link takes, and nothing was kept. Run the upload again.`,
    meta,
  );
};

/** One `bytes=` range of an object of `size` bytes, as inclusive offsets. */
type Range = { readonly start: number; readonly end: number } | "unsatisfiable" | null;
/**
 * A single range, `bytes=a-b`, `bytes=a-` or `bytes=-n`. Anything else, several ranges included,
 * is ignored and the whole object is sent, as RFC 9110 allows.
 */
export const range = (header: string | null, size: number): Range => {
  const parts = header === null ? null : /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header.trim());
  if (parts === null) return null;
  const [, first = "", last = ""] = parts;
  if (first === "" && last === "") return null;
  if (first === "") {
    const suffix = Number(last);
    return suffix === 0 || size === 0
      ? "unsatisfiable"
      : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: last === "" ? size - 1 : Math.min(Number(last), size - 1) };
};

/** Bytes `from` up to `to` of `key`, read from the bucket one buffered ranged chunk at a time. */
const chunked = (bucket: R2Bucket, key: string, from: number, to: number) => {
  let offset = from;
  let buffer = new Uint8Array(0);
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (at === buffer.byteLength) {
          if (offset === to) return controller.close();
          const length = Math.min(chunkBytes, to - offset);
          const part = await bucket.get(key, { range: { offset, length } });
          if (part === null) throw new Error("The transfer object is gone.");
          buffer = new Uint8Array(await part.arrayBuffer());
          if (buffer.byteLength !== length) throw new Error("The transfer object changed.");
          offset += length;
          at = 0;
        }
        const slice = buffer.subarray(at, at + sliceBytes);
        at += slice.byteLength;
        controller.enqueue(slice);
      },
    },
    { highWaterMark: 0 },
  );
};

/** Read the object as an attachment: the whole object, one range of it, or (HEAD) its size. */
const download = async (
  request: Request,
  bucket: R2Bucket,
  key: string,
  fileName: string | null,
  meta: Envelope.Meta,
) => {
  const object = await bucket.head(key);
  if (object === null) return notFound(meta);
  const { size } = object;
  const headers = new Headers({
    "content-type": "application/octet-stream",
    // `attachment` keeps a leaked link from ever rendering as a hosted page.
    "content-disposition": fileName === null ? "attachment" : Transfers.attachment(fileName),
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    etag: object.httpEtag,
  });
  const wanted = range(request.headers.get("range"), size);
  if (wanted === "unsatisfiable") {
    const refused = invalid(416, `The object has ${size} bytes.`, meta);
    refused.headers.set("content-range", `bytes */${size}`);
    return refused;
  }
  const start = wanted?.start ?? 0;
  const end = wanted?.end ?? size - 1;
  if (wanted !== null) headers.set("content-range", `bytes ${start}-${end}/${size}`);
  headers.set("content-length", String(end + 1 - start));
  const status = wanted === null ? 200 : 206;
  if (request.method === "HEAD") return new Response(null, { status, headers });
  // A fixed length lets the runtime send Content-Length, so a client can tell a cut-off body.
  const length = end + 1 - start;
  return new Response(
    chunked(bucket, key, start, end + 1).pipeThrough(new FixedLengthStream(length)),
    {
      status,
      headers,
    },
  );
};

/**
 * The public route for served transfer links, ahead of any sign-in: the token in the path is
 * the whole authority. `known` answers 404 for a server this deployment does not have before any
 * server object wakes; only a known server is asked for its key. An unavailable directory or
 * server answers 503, which the agents' curl retries.
 */
export const ingress = async (
  request: Request,
  env: Env,
  meta: Envelope.Meta,
  known: Known,
): Promise<Response> => {
  const mode = Configuration.transferMode(env);
  const link = Served.parsePath(new URL(request.url).pathname);
  if (mode?.kind !== "served" || link === null) return notFound(meta);
  const method = request.method;
  if (method !== "GET" && method !== "HEAD" && method !== "PUT") {
    const refused = invalid(405, "Transfer links answer GET, HEAD and PUT only.", meta);
    refused.headers.set("allow", "GET, HEAD, PUT");
    return refused;
  }
  let key: CryptoKey | null;
  try {
    key = (await known(link.object.serverId)) ? await serverKey(env, link.object.serverId) : null;
  } catch (cause) {
    return Responses.failure(
      503,
      "storage_unavailable",
      "Transfers are unavailable for a moment. Try again.",
      meta,
      cause,
    );
  }
  if (key === null) return notFound(meta);
  const checked = await Served.check(key, link.object, link.token, Math.floor(Date.now() / 1000));
  if (checked.kind === "invalid")
    return Responses.failure(403, "forbidden", "This transfer link is not valid.", meta);
  if (checked.kind === "expired")
    return Responses.failure(
      403,
      "transfer_expired",
      "This transfer link has expired. Ask TalkTo for a new one.",
      meta,
    );
  const { grant } = checked;
  const objectKey = Transfers.objectKey(link.object);
  if (grant.operation === "upload")
    return method === "PUT"
      ? upload(request, mode.bucket, objectKey, grant.bytes, meta)
      : Responses.failure(403, "forbidden", "This link only uploads.", meta);
  return method === "PUT"
    ? Responses.failure(403, "forbidden", "This link only downloads.", meta)
    : download(request, mode.bucket, objectKey, grant.fileName, meta);
};
