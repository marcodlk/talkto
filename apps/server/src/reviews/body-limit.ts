import { Schema } from "effect";
import * as RV from "@talkto/api/reviews";

/*
  How large an MCP request may be. Only the two calls that carry a review's files may use the
  review limit (`RV.maxRequestBytes`); every other call, and every call when reviews are off, keeps
  the limit of any other request. Both front doors use it (hosted.ts, ingress.ts): the body is read
  up to the larger limit, then a large one is kept only when it is one of those calls.
*/

const FilesCall = Schema.Struct({
  method: Schema.Literal("tools/call"),
  params: Schema.Struct({ name: Schema.Literals([RV.publishToolName, RV.reviseToolName]) }),
});
const decodeFilesCall = Schema.decodeUnknownOption(Schema.fromJsonString(FilesCall));

/** The most an MCP request body is read to. */
export const readLimit = (reviews: boolean, otherwise: number) =>
  reviews ? Math.max(RV.maxRequestBytes, otherwise) : otherwise;

/** Whether an MCP request body that was read may be handled, or is too large for what it is. */
export const fits = (body: Uint8Array | null, otherwise: number) =>
  body === null ||
  body.byteLength <= otherwise ||
  decodeFilesCall(new TextDecoder().decode(body))._tag === "Some";
