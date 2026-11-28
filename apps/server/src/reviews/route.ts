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
    that serves it (`?frame=<id>` below the page, so its relative files resolve).
  - GET a page with `?frame=<id>`: that document, or a page asking the viewer for a new one.
*/

/** The server object's side of the route. */
export interface Holder {
  readonly reviewFile: (request: FileRequest) => Promise<Served>;
  readonly keepReviewFrame: (request: FileRequest, document: string) => Promise<string | null>;
  readonly reviewFrame: (request: FileRequest, id: string) => Promise<string | null>;
}

export const matches = (pathname: string) => pathname.startsWith(Files.routePrefix);

const decodeReview = Schema.decodeUnknownOption(RV.ReviewId);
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
  holder: (serverId: M.ServerId) => Holder,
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
  const [serverPart, reviewPart, token, ...segments] = rest.split("/");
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
    token === undefined
  )
    return refusal(404, "Not found.", head);
  const target: FileRequest = { reviewId: reviewId.value, token, path: filePath.value };
  const server = holder(serverId.value);
  if (request.method === "POST") {
    const document = await readDocument(request);
    if (document === null) return refusal(413, "The page is too large to show.", false);
    const id = await server.keepReviewFrame(target, document);
    if (id === null) return refusal(403, "This address is not valid.", false);
    return respond(
      200,
      JSON.stringify({ url: `${url.origin}${url.pathname}?frame=${id}` }),
      { "content-type": "application/json", "cache-control": "no-store" },
      false,
    );
  }
  if (!get) return refusal(405, "Method not allowed.", head);
  const frame = url.searchParams.get("frame");
  if (frame !== null) {
    const html = /^[A-Za-z0-9_-]{24}$/u.test(frame)
      ? await server.reviewFrame(target, frame)
      : null;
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
  const object = env.TRANSFERS === undefined ? null : await env.TRANSFERS.get(served.key);
  if (object === null) return refusal(404, "This file is gone.", head);
  return respond(
    200,
    object.body,
    {
      "content-type": served.contentType,
      "cache-control": "private, max-age=300",
      etag: `"${object.etag}"`,
    },
    head,
  );
};
