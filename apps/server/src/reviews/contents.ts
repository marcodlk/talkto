import { Effect } from "effect";
import type * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";
import * as E from "@talkto/api/errors";
import * as Dom from "./dom.js";
import * as Files from "./files.js";
import type * as Model from "./model.js";
import * as Site from "./site.js";

/*
  A version's content and the bucket objects behind it (files.ts): storing an author's files,
  reading them back, and the page texts comments anchor to. The server's SQLite transactions are
  synchronous, so a version's files are written before the transaction that records it, after
  every refusal that transaction makes has been checked once without writing anything.

  An upload whose transaction then fails leaves objects no version names. They are removed at once,
  unless another request is uploading the same object (content addressed: the same bytes) or a
  version already holds it.
*/

/** A page of a version as comments anchor to it: its text, and its elements, read when asked. */
export interface Page {
  readonly text: string;
  readonly dom: () => Dom.Element;
}
/** Some pages of a version, by path. */
export type Texts = ReadonlyMap<string, Page>;
/** A page as the server object remembers it, by object key: an object never changes. */
export interface Source {
  readonly text: string;
  readonly html: string;
}
const pageOf = (source: Source): Page => {
  let dom: Dom.Element | undefined;
  return { text: source.text, dom: () => (dom ??= Dom.parse(source.html)) };
};
const sourceOf = (bytes: Uint8Array): Source => {
  const html = new TextDecoder().decode(bytes);
  return { text: Site.pageText(html), html };
};
/** A version's content, its files stored: what the transaction that records it needs. */
export interface Stored {
  readonly content: Model.Content;
  readonly bytes: number;
  readonly texts: Texts;
  /** The objects this request wrote. */
  readonly keys: ReadonlyArray<string>;
}

export const filesFailed = (operation: string) =>
  new E.StorageUnavailable({
    message: "The review's files could not be stored or read. Try again in a moment.",
    operation: `reviews.files.${operation}`,
  });
const noFiles = () =>
  new E.InvalidInput({
    message:
      "This TalkTo has no file store, so it cannot hold HTML reviews. Publish the document as markdown instead.",
  });

export interface Deps {
  readonly files: Files.ReviewFiles["Service"];
  /** Pages already read, by object key. */
  readonly texts: Map<string, Source>;
  /** Objects being uploaded by requests still running, with how many. */
  readonly staged: Map<string, number>;
  /** The SHA-256 of every file a stored version holds. */
  readonly referenced: Effect.Effect<ReadonlySet<string>, E.StorageUnavailable>;
}

export const make = ({ files, texts: textCache, staged, referenced }: Deps) => {
  /** Objects being removed; an upload of the same bytes waits for that first. */
  const removing = new Map<string, Promise<void>>();

  const readObject = Effect.fn("Reviews.readObject")(function* (key: string) {
    const bytes = yield* files.get(key).pipe(Effect.mapError(() => filesFailed("get")));
    if (bytes === null) return yield* filesFailed("missing");
    return bytes;
  });

  /** The text of some pages of a version, by path, from the cache or the bucket. */
  const loadTexts = Effect.fn("Reviews.loadTexts")(function* (
    serverId: M.ServerId,
    content: Model.Content,
    pages: Iterable<string>,
  ) {
    const texts = new Map<string, Page>();
    if (content.kind !== "site") return texts;
    for (const path of new Set(pages)) {
      const file = Site.fileAt(content.manifest, path);
      if (file === null || !RV.isPage(path)) continue;
      const key = Files.objectKey(serverId, file.sha256);
      let source = textCache.get(key);
      if (source === undefined) {
        source = sourceOf(yield* readObject(key));
        if (textCache.size > 256) textCache.clear();
        textCache.set(key, source);
      }
      texts.set(path, pageOf(source));
    }
    return texts;
  });

  /** Remove the objects a failed request wrote that nothing else uploads or holds. */
  const collect = Effect.fn("Reviews.collectFiles")(function* (
    serverId: M.ServerId,
    keys: ReadonlyArray<string>,
  ) {
    const held = yield* referenced;
    const gone = keys.filter(
      (key) =>
        (staged.get(key) ?? 0) === 0 &&
        !removing.has(key) &&
        !held.has(key.slice(Files.serverPrefix(serverId).length)),
    );
    if (gone.length === 0) return;
    const { promise: finished, resolve: done } = Promise.withResolvers<void>();
    for (const key of gone) removing.set(key, finished);
    yield* files.remove(gone).pipe(
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          for (const key of gone) removing.delete(key);
          done();
        }),
      ),
    );
  });

  /** This request no longer uploads `keys`; when it failed, remove what it left behind. */
  const release = (serverId: M.ServerId, keys: ReadonlyArray<string>, failed: boolean) =>
    Effect.gen(function* () {
      for (const key of keys) {
        const left = (staged.get(key) ?? 1) - 1;
        if (left > 0) staged.set(key, left);
        else staged.delete(key);
      }
      if (failed) yield* collect(serverId, keys).pipe(Effect.ignore);
    });

  /**
   * A version's content from an author's input, its files written to the bucket. Writing fails
   * as a whole: what was written is removed again.
   */
  const store = Effect.fn("Reviews.storeContent")(function* (
    serverId: M.ServerId,
    input: { readonly markdown?: RV.Markdown; readonly site?: RV.Site },
  ) {
    if (input.markdown !== undefined)
      return {
        content: { kind: "markdown", markdown: input.markdown },
        bytes: new TextEncoder().encode(input.markdown).length,
        texts: new Map<string, Page>(),
        keys: [],
      } satisfies Stored;
    const site = input.site;
    if (site === undefined)
      return yield* new E.InvalidInput({ message: "Give the document as markdown or site." });
    if (!files.available) return yield* noFiles();
    const prepared = yield* Effect.promise(() => Site.prepare(site));
    const keys = [
      ...new Set(prepared.files.map((item) => Files.objectKey(serverId, item.file.sha256))),
    ];
    for (const key of keys) staged.set(key, (staged.get(key) ?? 0) + 1);
    yield* Effect.forEach(
      prepared.files,
      (item) => {
        const key = Files.objectKey(serverId, item.file.sha256);
        return Effect.promise(() => removing.get(key) ?? Promise.resolve()).pipe(
          Effect.andThen(files.put(key, item.bytes, item.file.type)),
          Effect.mapError(() => filesFailed("put")),
        );
      },
      { concurrency: 4, discard: true },
    ).pipe(Effect.onError(() => release(serverId, keys, true)));
    const texts = new Map<string, Page>();
    for (const item of prepared.files)
      if (RV.isPage(item.file.path)) {
        const source = sourceOf(item.bytes);
        texts.set(item.file.path, pageOf(source));
        textCache.set(Files.objectKey(serverId, item.file.sha256), source);
      }
    return {
      content: { kind: "site", manifest: prepared.manifest },
      bytes: Math.max(1, prepared.bytes),
      texts,
      keys,
    } satisfies Stored;
  });

  /**
   * Run the transaction that records `stored` (null for a retried request, which stores nothing),
   * then let its uploads go: kept when it commits, removed when it fails.
   */
  const recording = <A, F, R>(
    serverId: M.ServerId,
    stored: Stored | null,
    work: Effect.Effect<A, F, R>,
  ): Effect.Effect<A, F, R> =>
    stored === null || stored.keys.length === 0
      ? work
      : work.pipe(Effect.onExit((exit) => release(serverId, stored.keys, exit._tag === "Failure")));

  return { readObject, loadTexts, store, recording };
};
