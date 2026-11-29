import { Schema } from "effect";
import * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";
import * as Files from "./files.js";
import type { FileRequest, Served } from "./service.js";
import * as ReviewSettings from "./settings.js";

/*
  The files route of HTML reviews (files.ts): `/v1/review-files/<serverId>/<reviewId>/<token>/<path>`.
  It needs no sign-in; the server object checks the token and names the stored object, and this
  Worker streams it from the bucket. Every answer, refusals included, carries the files policy.

  - GET a file: its bytes, or 403 for a forged or expired token, 404 for a path the version lacks.
  - POST to a page: keep the document the viewer built for it and answer `{ url }`, the address
    that serves it: the same path with the document's ID beside the token (`<token>~<id>`), so its
    relative files resolve beside it and the page's own query, which a reload replaces, keeps it.
  - GET a page below `<token>~<id>`: that document, whatever the query, or a page asking the
    viewer for a new one. Any other file below it is the version's file.
*/

/** The server object's side of the route. */
export interface Holder {
  readonly reviewFile: (request: FileRequest) => Promise<Served>;
  readonly keepReviewFrame: (request: FileRequest, document: string) => Promise<string | null>;
  readonly reviewFrame: (request: FileRequest, id: string) => Promise<string | null>;
}

export const matches = (pathname: string) => pathname.startsWith(Files.routePrefix);

const decodeReview = Schema.decodeUnknownOption(M.ReviewId);
const decodeServer = Schema.decodeUnknownOption(M.ServerId);
const decodePath = Schema.decodeUnknownOption(RV.FilePath);

const respond = (
  status: number,
  body: BodyInit | null,
  headers: Record<string, string>,
  head: boolean,
) =>
  new Response(head ? null : body, {
    status,
    headers: { ...Files.baseHeaders(), ...headers },
  });
const refusal = (status: number, text: string, head: boolean) =>
  respond(
    status,
    `${text}\n`,
    { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    head,
  );

/** Read a frame document, at most `Files.maxFrameBytes`; null when larger or unreadable. */
const readDocument = async (request: Request) => {
  const stream = request.body;
  if (stream === null) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > Files.maxFrameBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(next.value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
};

/** Answer one request below the files route. */
export const serve = async (
  request: Request,
  env: Env,
  /** The server object, or null for a server this deployment does not have: nothing is woken. */
  holder: (serverId: M.ServerId) => Holder | null | Promise<Holder | null>,
): Promise<Response> => {
  const url = new URL(request.url);
  const head = request.method === "HEAD";
  const get = request.method === "GET" || head;
  if (!ReviewSettings.fromEnv(env)) return refusal(404, "Not found.", head);
  const rest = url.pathname.slice(Files.routePrefix.length);
  if (rest === "frame-gone.js")
    return get
      ? respond(
          200,
          Files.frameGoneScript,
          {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "public, max-age=3600",
          },
          head,
        )
      : refusal(405, "Method not allowed.", head);
  const [serverPart, reviewPart, tokenPart, ...segments] = rest.split("/");
  // `<token>~<frame id>`: the address of a document the viewer built (`keepReviewFrame`).
  const [token, frame, ...extra] = (tokenPart ?? "").split("~");
  let path: string;
  try {
    path = segments.map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    return refusal(404, "Not found.", head);
  }
  const serverId = decodeServer(serverPart);
  const reviewId = decodeReview(reviewPart);
  const filePath = decodePath(path);
  if (
    serverId._tag === "None" ||
    reviewId._tag === "None" ||
    filePath._tag === "None" ||
    token === undefined ||
    extra.length > 0 ||
    (frame !== undefined && !/^[A-Za-z0-9_-]{24}$/u.test(frame))
  )
    return refusal(404, "Not found.", head);
  const target: FileRequest = { reviewId: reviewId.value, token, path: filePath.value };
  const server = await holder(serverId.value);
  if (server === null) return refusal(404, "Not found.", head);
  if (request.method === "POST") {
    if (frame !== undefined) return refusal(405, "Method not allowed.", false);
    // The address is checked before the body is read: a forged one costs no upload.
    const page = await server.reviewFile(target);
    if (page.kind !== "file" || !RV.isPage(filePath.value))
      return refusal(403, "This address is not valid.", false);
    const document = await readDocument(request);
    if (document === null) return refusal(413, "The page is too large to show.", false);
    const id = await server.keepReviewFrame(target, document);
    if (id === null) return refusal(403, "This address is not valid.", false);
    return respond(
      200,
      JSON.stringify({
        url: `${url.origin}${Files.routePrefix}${serverPart}/${reviewPart}/${token}~${id}/${segments.join("/")}`,
      }),
      { "content-type": "application/json", "cache-control": "no-store" },
      false,
    );
  }
  if (!get) return refusal(405, "Method not allowed.", head);
  if (frame !== undefined && RV.isPage(filePath.value)) {
    const html = await server.reviewFrame(target, frame);
    return respond(
      200,
      html ?? Files.frameGonePage,
      { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      head,
    );
  }
  const served = await server.reviewFile(target);
  if (served.kind === "refused")
    return refusal(403, "This address has expired or is not valid. Reload the review.", head);
  if (served.kind === "missing") return refusal(404, "This version has no such file.", head);
  // HEAD reads the object's metadata only: no body is fetched to be thrown away.
  const bucket = env.TRANSFERS;
  const object = bucket === undefined ? null : head ? await bucket.head(served.key) : null;
  const body = bucket === undefined || head ? null : await bucket.get(served.key);
  const found = object ?? body;
  if (found === null) return refusal(404, "This file is gone.", head);
  return respond(
    200,
    body?.body ?? null,
    {
      "content-type": served.contentType,
      "cache-control": "private, max-age=300",
      etag: `"${found.etag}"`,
    },
    head,
  );
};
