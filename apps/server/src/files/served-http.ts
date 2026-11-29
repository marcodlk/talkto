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
/** Whether a server ID names a live server, answered without waking any server object. */
export type Known = (serverId: M.ServerId) => Promise<boolean>;

const notFound = (meta: Envelope.Meta) =>
  Responses.failure(404, "not_found", "No such transfer object.", meta);
const invalid = (status: number, message: string, meta: Envelope.Meta) =>
  Responses.failure(status, "invalid_input", message, meta);

/** The server object's side of one upload: its lease on the object (server-object.ts). */
export interface Leases {
  readonly begin: () => Promise<Served.Admission>;
  readonly renew: (attempt: string) => Promise<Served.Claim>;
  readonly end: (attempt: string) => Promise<Served.Claim>;
}
const leases = (env: Env, object: Transfers.TransferObject): Leases => {
  const server = env.SERVERS.getByName(object.serverId);
  return {
    begin: () => server.beginUpload(object.transferId, object.part),
    renew: (attempt) => server.renewUpload(object.transferId, object.part, attempt),
    end: (attempt) => server.endUpload(object.transferId, object.part, attempt),
  };
};
/** A renewal that takes longer than this counts as lost, so the write stops inside its lease. */
const renewTimeoutMillis = 20_000;
const pause = (millis: number) => new Promise((resolve) => setTimeout(resolve, millis));
const within = <A>(work: Promise<A>, millis: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The server object did not answer.")), millis);
    }),
  ]).finally(() => clearTimeout(timer));
};
/** Release the lease, trying a little harder than once: an unreleased one blocks retries. */
const release = async (lease: Leases, attempt: string): Promise<Served.Claim> => {
  for (let tries = 1; ; tries++)
    try {
      return await lease.end(attempt);
    } catch {
      if (tries === 3) return "lost";
      await pause(200);
    }
};
/** No byte moving in either direction for this long ends an upload, so a stuck store cannot hold it. */
export const idleMillis = 60_000;
/** After an upload stops, how long its bucket write may take to give up before its key is deleted. */
const settleMillis = 5_000;
/** Why an upload stopped before its object was stored: the side that gave out first. */
type Stop =
  | { readonly by: "client"; readonly cause?: unknown }
  | { readonly by: "store"; readonly cause: unknown }
  | { readonly by: "stalled" }
  | { readonly by: "lease"; readonly claim: Exclude<Served.Claim, "held"> };
/** One upload's progress: the bytes that arrived, whether the body ended, and why it stopped. */
interface Progress {
  received: number;
  ended: boolean;
  stop: Stop | null;
}
/**
 * Stream `body` into the bucket under `key`, renewing the lease as it goes. Each failure is
 * pinned on its side as it happens: a body that breaks off, ends short or runs long is the
 * client's; a rejected or refused bucket write is the store's. No progress for `idle` stops the
 * upload as stalled, and a renewal that is refused or unanswered stops it inside its lease.
 */
const write = async (
  body: ReadableStream<Uint8Array>,
  bucket: R2Bucket,
  key: string,
  bytes: number,
  renew: () => Promise<Served.Claim>,
  idle: number,
): Promise<Progress> => {
  const progress: Progress = { received: 0, ended: false, stop: null };
  const exact = new FixedLengthStream(bytes);
  const writer = exact.writable.getWriter();
  const reader = body.getReader();
  const { promise: halted, resolve: halt } = Promise.withResolvers<void>();
  const stop = (why: Stop) => {
    if (progress.stop !== null) return;
    progress.stop = why;
    halt();
    reader.cancel().catch(() => undefined);
    writer.abort(new Error(`The upload stopped: ${why.by}.`)).catch(() => undefined);
  };
  let quiet = setTimeout(() => stop({ by: "stalled" }), idle);
  const moved = () => {
    clearTimeout(quiet);
    quiet = setTimeout(() => stop({ by: "stalled" }), idle);
  };
  const renewals = setInterval(() => {
    within(renew(), renewTimeoutMillis).then(
      (claim) => claim === "held" || stop({ by: "lease", claim }),
      () => stop({ by: "lease", claim: "lost" }),
    );
  }, Served.renewMillis);
  const pump = async () => {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (cause) {
        return stop({ by: "client", cause });
      }
      if (progress.stop !== null) return;
      if (next.done) {
        progress.ended = true;
        if (progress.received !== bytes) return stop({ by: "client" });
        try {
          await writer.close();
        } catch (cause) {
          stop({ by: "store", cause });
        }
        return;
      }
      progress.received += next.value.byteLength;
      if (progress.received > bytes) return stop({ by: "client" });
      moved();
      try {
        await writer.write(next.value);
      } catch (cause) {
        return stop({ by: "store", cause });
      }
      moved();
    }
  };
  const stored = bucket
    .put(key, exact.readable, { httpMetadata: { contentType: "application/octet-stream" } })
    .then(
      () => undefined,
      (cause: unknown) => stop({ by: "store", cause }),
    );
  await Promise.race([Promise.all([pump(), stored]), halted]);
  clearTimeout(quiet);
  clearInterval(renewals);
  // A write that was told to stop usually gives up at once; a stuck one is not waited for long.
  if (progress.stop !== null) await within(stored, settleMillis).catch(() => undefined);
  return progress;
};
const unavailable = (meta: Envelope.Meta, cause?: unknown) =>
  Responses.failure(
    503,
    "storage_unavailable",
    "Transfers are unavailable for a moment. Try again.",
    meta,
    cause,
  );

/**
 * Write exactly the signed size, once. Content-Length is checked before the body is read. The
 * upload then takes the object's lease from the server object, so no other request writes it
 * meanwhile, and renews it while the body streams into the bucket through a `FixedLengthStream`,
 * which fails on one byte more or fewer. A failed write deletes what it wrote before it lets go
 * of the lease, so the sender can run the same link again; a write whose lease was lost or
 * closed by the server's deletion deletes its object even when it arrived whole. Only a body the
 * client cut short or overran answers 400; a store that failed answers 503, which curl retries.
 */
export const upload = async (
  request: Request,
  bucket: R2Bucket,
  key: string,
  bytes: number,
  lease: Leases,
  meta: Envelope.Meta,
  idle = idleMillis,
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
  let admission: Served.Admission;
  try {
    admission = await lease.begin();
  } catch (cause) {
    return unavailable(meta, cause);
  }
  if (admission.kind === "closed") return notFound(meta);
  if (admission.kind === "busy")
    return Responses.failure(
      409,
      "idempotency_conflict",
      "Another upload of this object is still running. Wait for it; if it failed, run this upload again in two minutes.",
      meta,
    );
  const { attempt } = admission;
  let present: boolean;
  try {
    present = (await bucket.head(key)) !== null;
  } catch (cause) {
    await release(lease, attempt);
    return unavailable(meta, cause);
  }
  if (present) {
    await release(lease, attempt);
    return Responses.failure(
      412,
      "idempotency_conflict",
      "This object already arrived. Each link writes its object only once.",
      meta,
    );
  }
  const progress = await write(
    request.body ?? new Blob([]).stream(),
    bucket,
    key,
    bytes,
    () => lease.renew(attempt),
    idle,
  );
  let { stop } = progress;
  if (stop === null) {
    const kept = await release(lease, attempt);
    if (kept === "held") return new Response(null, { status: 200 });
    stop = { by: "lease", claim: kept };
  }
  await bucket.delete(key).catch(() => undefined);
  await release(lease, attempt);
  if (stop.by === "lease" && stop.claim === "closed") return notFound(meta);
  if (stop.by === "client")
    return invalid(
      400,
      `The upload was ${progress.ended ? "" : "cut off at "}${progress.received} bytes, not the ${bytes} this link takes, and nothing was kept. Run the upload again.`,
      meta,
    );
  return Responses.failure(
    503,
    "storage_unavailable",
    "The upload could not be stored. Run the same upload again.",
    meta,
    stop.by === "store" ? stop.cause : undefined,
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

/** How many times one chunk is read before the download gives up, and the pause between. */
const chunkTries = 3;
const chunkRetryMillis = 250;
/**
 * One ranged chunk, read again after a short pause when the store fails: one slow S3 request
 * should not end a long download. A missing object is not retried.
 */
const readChunk = async (bucket: R2Bucket, key: string, offset: number, length: number) => {
  for (let tries = 1; ; tries++) {
    let part: R2ObjectBody | null;
    try {
      part = await bucket.get(key, { range: { offset, length } });
      if (part !== null) return new Uint8Array(await part.arrayBuffer());
    } catch (cause) {
      if (tries === chunkTries) throw cause;
      await pause(chunkRetryMillis);
      continue;
    }
    throw new Error("The transfer object is gone.");
  }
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
          buffer = await readChunk(bucket, key, offset, length);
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
export const download = async (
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
    // The bytes come from this deployment's own origin: a browser that renders them anyway runs
    // nothing, and no other site may embed them.
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "same-origin",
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
  // The fixed length makes the body fail rather than end early if a chunk cannot be read. On
  // Cloudflare it also lets the runtime send Content-Length; celld drops Content-Length from
  // every Worker response but HEAD, so there the body is chunked and curl resumes with -C -.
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
 * the whole authority. Its shape and MAC are checked first, against a key derived in this Worker,
 * so a guessed or tampered link costs no lookup at all. `known` then answers 404 for a server
 * this deployment no longer has, before any server object wakes. An unavailable directory
 * answers 503, which the agents' curl retries.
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
  const checked = await Served.check(
    await mode.keys(link.object.serverId),
    link.object,
    link.token,
    Math.floor(Date.now() / 1000),
  );
  if (checked.kind === "invalid")
    return Responses.failure(403, "forbidden", "This transfer link is not valid.", meta);
  if (checked.kind === "expired")
    return Responses.failure(
      403,
      "transfer_expired",
      "This transfer link has expired. Ask TalkTo for a new one.",
      meta,
    );
  let live: boolean;
  try {
    live = await known(link.object.serverId);
  } catch (cause) {
    return unavailable(meta, cause);
  }
  if (!live) return notFound(meta);
  const { grant } = checked;
  const objectKey = Transfers.objectKey(link.object);
  if (grant.operation === "upload")
    return method === "PUT"
      ? upload(request, mode.bucket, objectKey, grant.bytes, leases(env, link.object), meta)
      : Responses.failure(403, "forbidden", "This link only uploads.", meta);
  return method === "PUT"
    ? Responses.failure(403, "forbidden", "This link only downloads.", meta)
    : download(request, mode.bucket, objectKey, grant.fileName, meta);
};
