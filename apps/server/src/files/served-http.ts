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
/** What a running upload learned about its lease: null while it still holds it. */
interface Hold {
  lost: Exclude<Served.Claim, "held"> | null;
}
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
 * closed by the server's deletion deletes its object even when it arrived whole.
 */
const upload = async (
  request: Request,
  bucket: R2Bucket,
  key: string,
  bytes: number,
  lease: Leases,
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
  const halt = new AbortController();
  const claim: Hold = { lost: null };
  const lose = (why: Exclude<Served.Claim, "held">) => {
    claim.lost ??= why;
    halt.abort();
  };
  const renewals = setInterval(() => {
    within(lease.renew(attempt), renewTimeoutMillis).then(
      (answer) => answer === "held" || lose(answer),
      () => lose("lost"),
    );
  }, Served.renewMillis);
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
    (request.body ?? new Blob([]).stream())
      .pipeThrough(counted)
      .pipeTo(exact.writable, { signal: halt.signal }),
    bucket.put(key, exact.readable, { httpMetadata: { contentType: "application/octet-stream" } }),
  ]);
  clearInterval(renewals);
  if (sent.status === "fulfilled" && stored.status === "fulfilled" && claim.lost === null) {
    const kept = await release(lease, attempt);
    if (kept === "held") return new Response(null, { status: 200 });
    claim.lost = kept;
  }
  await bucket.delete(key).catch(() => undefined);
  await release(lease, attempt);
  if (claim.lost === "closed") return notFound(meta);
  if (claim.lost === "lost" || (ended && received === bytes))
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
