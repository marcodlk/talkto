import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as M from "@talkto/api/models";
import type * as RV from "@talkto/api/reviews";
import { ThemeProvider } from "@plannotator/ui/components/ThemeProvider";
import { ApiError } from "../api.js";
import { reviewApi, type Detail } from "./api.js";
import { startOf } from "./quote.js";
import { Divider, usePaneWidth } from "./pane.js";
import { isPage } from "./links.js";
import {
  countOf,
  fileCounts,
  foldersOf,
  nameOf,
  stepFrom,
  stepIndex,
  stepTargets,
} from "./files.js";
import { Steps, TopBar, statusLabel, type Mode, type Preset } from "./bar.js";
import { Counts, FileTree } from "./tree.js";
import {
  DraftBody,
  DraftCard,
  Rail,
  Thread,
  ThreadBody,
  plural,
  when,
  type Mark,
} from "./comments.js";
import { Popover, spotOf, useSurfaces, type Spot } from "./surface.js";
import { commentOf, headingOf, isPicture, regionOf, type Pending } from "./targets.js";
import { MarkdownDocument } from "./markdown.js";
import { Lightbox } from "./region.js";
import type { Picked } from "./site.js";

const MarkdownDiff = lazy(() =>
  import("@plannotator/ui/components/MarkdownDiff").then((module) => ({
    default: module.MarkdownDiff,
  })),
);
// The HTML viewer and its bridge load only for an HTML review.
const SiteDocument = lazy(() =>
  import("./site.js").then((module) => ({ default: module.SiteDocument })),
);

/*
  One review, full screen: the slim bar on top, the file tree on the left for a review of many
  files, the page in the middle at a width that never changes when comments open, and the
  numbered rail on the right, whose pane of comments slides over the page or docks beside it once
  pinned. Submit review opens the summary, the decision and the drafts it publishes.
*/

/** How often an open review checks for new comments, versions and submissions. */
const pollMs = 5000;
const tabs = [
  ["open", "Open"],
  ["resolved", "Resolved"],
  ["outdated", "Outdated"],
] as const;
/** A failed read or write as the page shows it. */
const problem = (cause: unknown) =>
  cause instanceof ApiError ? cause.message : "TalkTo did not answer. Try again in a moment.";
const final = (status: string) => status === "approved" || status === "withdrawn";
const phone = () => matchMedia("(max-width: 700px)").matches;
const mod = (event: KeyboardEvent) => event.metaKey || event.ctrlKey;
const inField = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.closest("input, textarea, select") !== null || target.isContentEditable);

type Filter = "open" | "resolved" | "outdated";

/** Browser storage for the reader's layout: the tree open, the pane pinned. */
const stored = {
  get(key: string) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // A browser without storage keeps the layout for this visit only.
    }
  },
};
const treeKey = "talkto-review-files";
const pinKey = "talkto-review-pane-pinned";

/**
 * Whether a thread belongs on version `n`: every version it was carried through and, once
 * outdated, every later one too, so a reader of a newer version sees what no longer applies.
 */
const onVersion = (thread: RV.Annotation, n: number) =>
  thread.state === "outdated"
    ? thread.createdVersion <= n
    : thread.createdVersion <= n && n <= thread.version;

/** What the one open surface shows. */
type View =
  | {
      readonly kind: "composer";
      readonly at: Spot;
      readonly pending: Pending;
      readonly cancel: (() => void) | null;
    }
  | { readonly kind: "thread"; readonly at: Spot; readonly id: string }
  | { readonly kind: "submit"; readonly at: Spot }
  | { readonly kind: "files" };

/** The picture a region lightbox shows. */
type Picture = Extract<Pending, { kind: "element" }>;

export function ReviewFrame({
  serverId,
  reviewId,
  backHref,
}: {
  readonly serverId: M.ServerId;
  readonly reviewId: M.ReviewId;
  readonly backHref: string | null;
}) {
  const api = useMemo(() => reviewApi(serverId, reviewId), [serverId, reviewId]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("open");
  const [everyFile, setEveryFile] = useState(false);
  const [changes, setChanges] = useState(false);
  const [page, setPage] = useState<string | null>(null);
  const [fragment, setFragment] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<Mode>("annotate");
  const [preset, setPreset] = useState<Preset>("fit");
  const [paneOpen, setPaneOpen] = useState(false);
  const [pinned, setPinned] = useState(() => stored.get(pinKey) === "yes");
  const [treeOpen, setTreeOpen] = useState(() => stored.get(treeKey) !== "closed" && !phone());
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [toast, setToast] = useState<{ text: string; discard?: () => void } | null>(null);
  const [lightbox, setLightbox] = useState<Picture | null>(null);
  const pane = usePaneWidth();
  const surfaces = useSurfaces();
  const [view, setView] = useState<View | null>(null);
  // What is typed in the open surface: a comment, a reply or the summary.
  const [text, setText] = useState("");
  const typed = useRef("");
  typed.current = text;
  const [summary, setSummary] = useState("");
  const [decision, setDecision] = useState<RV.SubmissionKind>("comment");
  const filterBox = useRef<HTMLInputElement>(null);

  const load = useCallback(
    async (n: number | null) => {
      try {
        const next = await api.read(n);
        setDetail(next);
        setError(null);
        return next;
      } catch (cause) {
        setError(problem(cause));
        return null;
      }
    },
    [api],
  );
  useEffect(() => {
    void load(version);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !busy) void load(version);
    }, pollMs);
    return () => clearInterval(timer);
  }, [load, version, busy]);
  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  /** Run a write, then reload; a refusal shows its message. Its result, or null. */
  const act = async <A,>(work: () => Promise<A>): Promise<A | null> => {
    setBusy(true);
    try {
      const result = await work();
      setError(null);
      return result;
    } catch (cause) {
      setError(problem(cause));
      return null;
    } finally {
      await load(version);
      setBusy(false);
    }
  };

  const data = detail?.data;
  const review = data?.review;
  const shown = data?.version.number ?? 0;
  const site = data?.version.site;
  const pages = useMemo(
    () =>
      site === undefined
        ? []
        : site.files.filter((file) => isPage(file.path)).map((file): string => file.path),
    [site],
  );
  const folders = useMemo(() => foldersOf(pages), [pages]);
  const order = useMemo(() => folders.flatMap((folder) => folder.files), [folders]);
  const shownPage =
    site === undefined ? null : page !== null && pages.includes(page) ? page : site.entry;
  const here = useMemo(
    () => (data === undefined ? [] : data.annotations.filter((thread) => onVersion(thread, shown))),
    [data, shown],
  );
  const drafts = useMemo(() => data?.drafts ?? [], [data]);
  const counts = useMemo(() => fileCounts(here, drafts), [here, drafts]);
  const targets = useMemo(() => stepTargets(folders, counts), [folders, counts]);
  const many = pages.length > 1;

  const openPage = useCallback((path: string, hash?: string) => {
    setPage(path);
    setFragment(hash);
    setNote(null);
    setSelected(null);
  }, []);
  const step = useCallback(
    (direction: 1 | -1) => {
      if (shownPage === null) return;
      const next = stepFrom(order, targets, shownPage, direction);
      if (next !== null && next !== shownPage) openPage(next);
    },
    [order, targets, shownPage, openPage],
  );
  const toggleTree = () => {
    if (phone()) {
      if (surfaces.justClosed("files")) return;
      if (surfaces.show({ kind: "files", key: "files", onClosed: () => setView(null) }))
        setView({ kind: "files" });
      return;
    }
    setTreeOpen((open) => {
      stored.set(treeKey, open ? "closed" : "open");
      return !open;
    });
  };
  const changeMode = useCallback((next: Mode | "toggle") => {
    setMode((was) => (next === "toggle" ? (was === "annotate" ? "interact" : "annotate") : next));
  }, []);

  // A page frame that goes (another file) can take the focus out of the review to the dashboard
  // around it, where no key reaches the review: the review takes it back.
  useEffect(() => {
    const regain = () =>
      setTimeout(() => {
        try {
          const around = parent.document;
          if (!document.hasFocus() && around.hasFocus() && around.activeElement === around.body)
            window.focus();
        } catch {
          // Embedded elsewhere: the page around is not TalkTo's.
        }
      }, 0);
    window.addEventListener("blur", regain);
    return () => window.removeEventListener("blur", regain);
  }, []);

  // Keys: Mod+Shift+A switches the mode, Mod+P filters the files, [ and ] step through the files
  // with comments, \ opens the comments, Escape closes the picture or returns to Interact.
  const keys = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keys.current = (event) => {
    if (mod(event) && event.shiftKey && event.key.toLowerCase() === "a" && site !== undefined) {
      event.preventDefault();
      changeMode("toggle");
      return;
    }
    if (mod(event) && !event.shiftKey && event.key.toLowerCase() === "p" && many) {
      event.preventDefault();
      if (phone() ? view?.kind !== "files" : !treeOpen) toggleTree();
      requestAnimationFrame(() => {
        filterBox.current?.focus();
        filterBox.current?.select();
      });
      return;
    }
    if (event.key === "Escape" && !event.defaultPrevented) {
      if (lightbox !== null) setLightbox(null);
      else if (site !== undefined) setMode("interact");
      return;
    }
    if (inField(event.target) || mod(event) || event.altKey) return;
    if ((event.key === "[" || event.key === "]") && many) step(event.key === "]" ? 1 : -1);
    else if (event.key === "\\") setPaneOpen((open) => !open);
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  if (detail === null || data === undefined || review === undefined)
    return (
      <main className="rv rv-loading">
        <p className="rf-status" role="status">
          {error ?? "Loading review…"}
        </p>
      </main>
    );

  const names = new Map<string, string>(
    detail.included.participants.map((item) => [item.id, item.name]),
  );
  const me = data.viewer?.participantId;
  const name = (id: string | undefined) =>
    id === undefined ? "Someone" : id === me ? "You" : (names.get(id) ?? id);
  const current = shown === review.currentVersion;
  const writable = current && !final(review.status);
  const commentDrafts = drafts.filter((item) => item.kind === "comment");
  // A page's threads; a thread without a page belongs to a Markdown version.
  const onFile = (item: { readonly page?: string }) =>
    shownPage === null || item.page === shownPage;
  const listedOn = (item: { readonly page?: string }) => everyFile || onFile(item);
  const tabCounts = {
    open: here.filter((t) => t.state === "open" && listedOn(t)).length,
    resolved: here.filter((t) => t.state === "resolved" && listedOn(t)).length,
    outdated: here.filter((t) => t.state === "outdated" && listedOn(t)).length,
  };
  // The threads drawn on the page: open ones, resolved ones while that tab is open, and outdated
  // ones only on the version that still has them. Drafts written on the version shown.
  const drawn = here.filter(
    (t) =>
      onFile(t) &&
      (t.state === "open"
        ? true
        : t.state === "resolved"
          ? filter === "resolved"
          : t.version === shown),
  );
  const drawnDrafts = commentDrafts.filter((item) => item.version === shown && onFile(item));
  // The page numbers its comments in this order; the rail and the cards use the same numbers.
  const marks: ReadonlyArray<Mark> = [
    ...drawn.map((t) => ({ id: t.id, draft: false, title: `${name(t.authorId)}: ${t.body}` })),
    ...drawnDrafts.map((d) => ({ id: d.id, draft: true, title: `You (draft): ${d.body}` })),
  ].map((item, index) => ({ ...item, number: index + 1 }));
  const numberOf = new Map(marks.map((item) => [item.id, item.number]));
  const listed = here
    .filter((thread) => thread.state === filter && listedOn(thread))
    // A copy, sorted: Array.prototype.toSorted is newer than the browsers TalkTo supports.
    .slice()
    .sort(
      (a, b) => (a.page ?? "").localeCompare(b.page ?? "") || startOf(a.anchor) - startOf(b.anchor),
    );
  const listedDrafts = commentDrafts.filter(listedOn);
  const fileCount = shownPage === null ? null : countOf(counts, shownPage);

  const openSurface = (
    next: Exclude<View, { kind: "files" }>,
    spec: { dirty?: () => boolean; keep?: () => void; onClosed?: () => void } = {},
    initial = "",
  ) => {
    const opened = surfaces.show({
      kind: next.kind,
      key: next.kind === "thread" ? next.id : next.kind,
      ...spec,
      onClosed: () => {
        spec.onClosed?.();
        setView(null);
        setText("");
      },
    });
    if (!opened) return false;
    setView(next);
    setText(initial);
    return true;
  };
  const dirty = () => typed.current.trim() !== "";
  const saveComment = async (pending: Pending, body: string, kept: boolean) => {
    const result = await act(() =>
      api.comment({ version: shown, ...commentOf(pending, shownPage ?? undefined, body) }),
    );
    if (result === null) return;
    const id = result.data.draft.id;
    setSelected(id);
    if (kept)
      setToast({
        text: `Kept as a draft${shownPage === null ? "" : ` on ${nameOf(shownPage)}`}.`,
        discard: () => void act(() => api.remove(id)),
      });
  };
  const compose = (pending: Pending, at: Spot, cancel: (() => void) | null) => {
    const opened = openSurface(
      { kind: "composer", at, pending, cancel },
      {
        dirty,
        keep: () => void saveComment(pending, typed.current.trim(), true),
        onClosed: () => cancel?.(),
      },
    );
    if (!opened) cancel?.();
  };
  // A selection opens the composer straight away, as a pin does. A selection that goes away
  // leaves its composer alone: a click away closes it by the surface's own rules, and its text
  // box taking the focus must not.
  const picked = (next: Picked | null) => {
    if (next !== null) compose(next.pending, next.at, next.cancel);
  };
  const openThread = (id: string, at: Spot) => {
    setSelected(id);
    if (surfaces.justClosed("thread", id)) return;
    openSurface(
      { kind: "thread", at, id },
      {
        dirty,
        keep: () => {
          const body = typed.current.trim();
          const thread = data.annotations.find((item) => item.id === id);
          if (thread === undefined) return;
          void act(() => api.reply(thread.id, body)).then((result) => {
            if (result !== null)
              setToast({
                text: "Reply kept as a draft.",
                discard: () => void act(() => api.remove(result.data.draft.id)),
              });
          });
        },
      },
    );
  };
  const markSpot = (id: string): Spot => {
    const dot = document.querySelector(`[data-mark="${CSS.escape(id)}"]`);
    if (dot !== null) return spotOf(dot.getBoundingClientRect());
    return { left: innerWidth - 420, top: 80, right: innerWidth - 40, bottom: 80 };
  };
  const openSubmit = (at: Spot) => {
    if (surfaces.justClosed("submit")) return;
    openSurface(
      { kind: "submit", at },
      {
        dirty,
        keep: () => {
          setSummary(typed.current);
          setToast({ text: "Summary kept for when you submit." });
        },
      },
      summary,
    );
  };
  const choose = (id: string, itemPage: string | undefined) => {
    if (itemPage !== undefined && itemPage !== shownPage) openPage(itemPage);
    setSelected(id);
  };
  /** Opens the picture a comment on a picture or its region is on; undefined for any other. */
  const zoomOf = (
    anchor: RV.Anchor | undefined,
    htmlAnchor: string | undefined,
    itemPage: string | undefined,
  ) =>
    anchor !== undefined &&
    anchor.kind !== "text" &&
    isPicture(anchor.element) &&
    htmlAnchor !== undefined
      ? () => {
          if (itemPage !== undefined && itemPage !== shownPage) openPage(itemPage);
          setLightbox({
            kind: "element",
            label: anchor.exact,
            element: anchor.element,
            htmlAnchor,
          });
        }
      : undefined;

  const tree =
    site !== undefined && shownPage !== null && many ? (
      <FileTree
        folders={folders}
        counts={counts}
        current={shownPage}
        query={query}
        collapsed={collapsed}
        filterBox={filterBox}
        onQuery={setQuery}
        onFold={(folder) =>
          setCollapsed((was) => {
            const next = new Set(was);
            if (!next.delete(folder)) next.add(folder);
            return next;
          })
        }
        onOpen={(path) => {
          openPage(path);
          if (view?.kind === "files") surfaces.close();
        }}
        onClose={() => (view?.kind === "files" ? surfaces.close() : toggleTree())}
      />
    ) : null;

  const pictureSrc = lightbox?.element.src;
  const regionMarks =
    pictureSrc === undefined
      ? []
      : [
          ...drawn.map((t) => ({ id: t.id, anchor: t.anchor, draft: false })),
          ...drawnDrafts.flatMap((d) =>
            d.anchor === undefined ? [] : [{ id: d.id, anchor: d.anchor, draft: true }],
          ),
        ].flatMap((item) =>
          item.anchor.kind === "region" && item.anchor.element.src === pictureSrc
            ? [
                {
                  id: item.id,
                  box: item.anchor.box,
                  draft: item.draft,
                  number: numberOf.get(item.id) ?? 0,
                },
              ]
            : [],
        );
  const threadZoom = (id: string) => {
    const item = data.annotations.find((t) => t.id === id) ?? drafts.find((d) => d.id === id);
    const zoom = item === undefined ? undefined : zoomOf(item.anchor, item.htmlAnchor, item.page);
    return zoom === undefined
      ? undefined
      : () => {
          surfaces.close();
          zoom();
        };
  };

  return (
    <ThemeProvider defaultTheme="system" storageKey="talkto-theme">
      <main className={`rv${pinned ? " rv-pinned" : ""}`} style={pane.style}>
        <TopBar
          backHref={backHref}
          onBack={() => parent.postMessage({ type: "talkto.review.back" }, location.origin)}
          review={review}
          name={name}
          version={
            <div className="rv-version">
              <select
                aria-label="Version"
                value={shown}
                onChange={(event) => {
                  const n = Number(event.target.value);
                  setVersion(n === review.currentVersion ? null : n);
                  setChanges(false);
                  void load(n === review.currentVersion ? null : n);
                }}
              >
                {data.versions.map((item) => (
                  <option key={item.number} value={item.number}>
                    v{item.number}
                    {item.number === review.currentVersion ? " (current)" : ""}
                    {item.note === undefined ? "" : ` · ${item.note}`}
                  </option>
                ))}
              </select>
              {data.previous !== undefined && (
                <button
                  type="button"
                  className="rv-changes"
                  aria-pressed={changes}
                  title={`Changes from version ${data.previous.number}`}
                  onClick={() => setChanges((value) => !value)}
                >
                  Changes
                </button>
              )}
            </div>
          }
          files={
            many
              ? {
                  total: pages.length,
                  open: view?.kind === "files" || (treeOpen && !phone()),
                  onToggle: toggleTree,
                }
              : null
          }
          steps={
            many && shownPage !== null ? (
              <Steps index={stepIndex(targets, shownPage)} total={targets.length} onStep={step} />
            ) : null
          }
          path={many ? shownPage : null}
          counts={fileCount === null ? null : <Counts count={fileCount} />}
          preset={site === undefined ? null : preset}
          onPreset={setPreset}
          mode={site === undefined || !writable ? null : mode}
          onMode={setMode}
          drafts={drafts.length}
          submitOpen={view?.kind === "submit"}
          onSubmit={openSubmit}
        />
        {(!current || error !== null || note !== null) && (
          <div className="rv-notes">
            {!current && (
              <p className="rf-note">
                You are reading version {shown}. Comments and reviews apply to version{" "}
                {review.currentVersion}.{" "}
                <button
                  type="button"
                  className="rf-link"
                  onClick={() => {
                    setVersion(null);
                    void load(null);
                  }}
                >
                  Open the current version
                </button>
              </p>
            )}
            {error !== null && (
              <p className="rf-error" role="alert">
                {error}
              </p>
            )}
            {note !== null && (
              <p className="rf-note" role="status">
                {note}{" "}
                <button
                  type="button"
                  className="rv-x"
                  aria-label="Dismiss"
                  onClick={() => setNote(null)}
                >
                  ✕
                </button>
              </p>
            )}
          </div>
        )}
        <div className="rv-work">
          {treeOpen && !phone() && tree}
          <section
            className={site === undefined ? "rv-page rv-page-text" : "rv-page"}
            aria-label="Document"
          >
            {site !== undefined && shownPage !== null ? (
              <Suspense fallback={<p className="rf-status">Loading the page…</p>}>
                <SiteDocument
                  key={`${review.id}:${shown}:${shownPage}`}
                  filesUrl={site.filesUrl}
                  files={site.files.map((file) => file.path)}
                  page={shownPage}
                  fragment={fragment}
                  threads={drawn}
                  drafts={drawnDrafts}
                  name={name}
                  writable={writable}
                  selected={selected}
                  mode={mode}
                  preset={preset}
                  onSelect={(id) => {
                    if (id !== null) openThread(id, markSpot(id));
                  }}
                  onOpenPage={openPage}
                  onNote={setNote}
                  onMode={changeMode}
                  onStep={(direction) => {
                    if (many) step(direction);
                  }}
                  onPicked={picked}
                  guarded={surfaces.guarded}
                />
              </Suspense>
            ) : changes && data.previous !== undefined && data.version.markdown !== undefined ? (
              <Suspense fallback={<p className="rf-status">Loading changes…</p>}>
                <MarkdownDiff
                  originalMarkdown={data.previous.markdown}
                  modifiedMarkdown={data.version.markdown}
                  documentId={`${review.id}:${data.previous.number}:${shown}`}
                />
              </Suspense>
            ) : (
              <MarkdownDocument
                key={`${review.id}:${shown}`}
                markdown={data.version.markdown ?? ""}
                threads={drawn}
                drafts={drawnDrafts}
                name={name}
                writable={writable}
                selected={selected}
                onSelect={(id) => {
                  if (id !== null) openThread(id, markSpot(id));
                }}
                onPicked={picked}
                guarded={surfaces.guarded}
              />
            )}
          </section>
          {paneOpen && pinned && <Divider pane={pane} />}
          {paneOpen && (
            <aside className="rv-pane" aria-label="Comments">
              <header>
                <b>Comments</b>
                <span className="rv-grow" />
                <button
                  type="button"
                  className="rv-pin"
                  aria-pressed={pinned}
                  title={
                    pinned
                      ? "Let the comments slide over the page"
                      : "Dock the comments beside the page"
                  }
                  onClick={() =>
                    setPinned((was) => {
                      stored.set(pinKey, was ? "no" : "yes");
                      return !was;
                    })
                  }
                >
                  {pinned ? "Unpin" : "Pin"}
                </button>
                <button
                  type="button"
                  className="rv-x"
                  aria-label="Close comments"
                  title="Close comments (\)"
                  onClick={() => setPaneOpen(false)}
                >
                  ✕
                </button>
              </header>
              <div className="rv-pane-body">
                {site !== undefined && many && (
                  <div className="rv-seg" role="group" aria-label="Which files' comments">
                    <button
                      type="button"
                      aria-pressed={!everyFile}
                      onClick={() => setEveryFile(false)}
                    >
                      This file
                    </button>
                    <button
                      type="button"
                      aria-pressed={everyFile}
                      onClick={() => setEveryFile(true)}
                    >
                      All files
                    </button>
                  </div>
                )}
                <div className="rv-seg" role="group" aria-label="Comments by state">
                  {tabs.map(([tab, title]) => (
                    <button
                      key={tab}
                      type="button"
                      aria-pressed={filter === tab}
                      onClick={() => setFilter(tab)}
                    >
                      {title} <span className="rv-muted">{tabCounts[tab]}</span>
                    </button>
                  ))}
                </div>
                {listedDrafts.length > 0 && (
                  <section className="rf-drafts" aria-label="Your drafts">
                    <h2>
                      Your drafts <span>only you see them until you submit</span>
                    </h2>
                    <ol className="rf-list">
                      {listedDrafts.map((item) => (
                        <DraftCard
                          key={`${item.id}:${item.updatedAt}`}
                          draft={item}
                          number={numberOf.get(item.id)}
                          current={review.currentVersion}
                          showPage={everyFile && site !== undefined}
                          selected={selected === item.id}
                          busy={busy}
                          onSelect={() => choose(item.id, item.page)}
                          onZoom={zoomOf(item.anchor, item.htmlAnchor, item.page)}
                          onEdit={async (body) => {
                            await act(() => api.edit(item.id, body, item.suggestion));
                          }}
                          onDelete={async () => {
                            await act(() => api.remove(item.id));
                          }}
                        />
                      ))}
                    </ol>
                  </section>
                )}
                {listed.length === 0 ? (
                  <p className="rf-empty">
                    {filter === "open"
                      ? writable
                        ? site === undefined
                          ? "No open comments. Select text in the document to comment."
                          : "No open comments here. Select text, or click an element in Annotate mode."
                        : "No open comments."
                      : filter === "resolved"
                        ? "No resolved comments."
                        : "No outdated comments. A comment becomes outdated when a new version no longer has what it is on."}
                  </p>
                ) : (
                  <ol className="rf-list">
                    {listed.map((thread) => (
                      <Thread
                        key={thread.id}
                        thread={thread}
                        number={numberOf.get(thread.id)}
                        drafts={drafts.filter(
                          (item) => item.kind === "reply" && item.annotationId === thread.id,
                        )}
                        name={name}
                        showPage={everyFile && site !== undefined}
                        selected={selected === thread.id}
                        writable={writable}
                        busy={busy}
                        onSelect={() => choose(thread.id, thread.page)}
                        onZoom={zoomOf(thread.anchor, thread.htmlAnchor, thread.page)}
                        onReply={async (body) => {
                          await act(() => api.reply(thread.id, body));
                        }}
                        onEditDraft={async (id, body) => {
                          await act(() => api.edit(id, body, undefined));
                        }}
                        onDeleteDraft={async (id) => {
                          await act(() => api.remove(id));
                        }}
                        onState={async (state) => {
                          await act(() => api.setState(thread.id, state));
                        }}
                      />
                    ))}
                  </ol>
                )}
              </div>
            </aside>
          )}
          <Rail
            marks={marks}
            selected={selected}
            count={tabCounts.open + listedDrafts.length}
            paneOpen={paneOpen}
            onMark={openThread}
            onPane={() => setPaneOpen((open) => !open)}
          />
        </div>
        {lightbox !== null && site !== undefined && pictureSrc !== undefined && (
          <Lightbox
            src={
              new URL(pictureSrc.split("/").map(encodeURIComponent).join("/"), site.filesUrl).href
            }
            name={nameOf(pictureSrc)}
            regions={regionMarks}
            writable={writable}
            composing={view?.kind === "composer" && view.pending.kind === "region"}
            selected={selected}
            onDraw={(box, at) => compose(regionOf(lightbox, box), at, null)}
            onOpen={openThread}
            onClose={() => setLightbox(null)}
          />
        )}
        {view !== null && view.kind !== "files" && (
          <Popover
            surfaces={surfaces}
            kind={view.kind}
            at={view.at}
            title={
              view.kind === "composer"
                ? headingOf(view.pending)
                : view.kind === "thread"
                  ? `Comment ${numberOf.get(view.id) ?? ""}`.trim()
                  : "Finish your review"
            }
            closeLabel={
              view.kind === "composer"
                ? "Close comment"
                : view.kind === "thread"
                  ? "Close thread"
                  : "Close review"
            }
          >
            {view.kind === "composer" ? (
              <Composer
                text={text}
                onText={setText}
                busy={busy}
                picture={
                  view.pending.kind === "element" &&
                  isPicture(view.pending.element) &&
                  lightbox === null
                    ? view.pending
                    : null
                }
                onRegion={(picture) => {
                  surfaces.close();
                  setLightbox(picture);
                }}
                onSave={() => {
                  const body = text.trim();
                  if (body === "") return;
                  const pending = view.pending;
                  surfaces.close();
                  void saveComment(pending, body, false);
                }}
              />
            ) : view.kind === "thread" ? (
              <ThreadSurface
                id={view.id}
                data={data}
                name={name}
                number={numberOf.get(view.id)}
                writable={writable}
                busy={busy}
                text={text}
                onText={setText}
                onReply={(threadId) => {
                  const body = text.trim();
                  if (body === "") return;
                  setText("");
                  void act(() => api.reply(threadId, body));
                }}
                onState={(threadId, state) => void act(() => api.setState(threadId, state))}
                onEditDraft={async (id, body) => {
                  await act(() => api.edit(id, body, undefined));
                }}
                onDeleteDraft={async (id) => {
                  surfaces.close();
                  await act(() => api.remove(id));
                }}
                onZoom={threadZoom(view.id)}
              />
            ) : (
              <SubmitSurface
                data={data}
                name={name}
                busy={busy}
                text={text}
                onText={setText}
                decision={decision}
                onDecision={setDecision}
                onSubmit={() => {
                  const body = text.trim();
                  void act(() =>
                    api.submit(review.currentVersion, decision, body === "" ? undefined : body),
                  ).then((result) => {
                    if (result === null) return;
                    setSummary("");
                    setDecision("comment");
                    surfaces.close();
                  });
                }}
                onWithdraw={() => {
                  if (
                    !confirm("Withdraw this review? It becomes final: no new versions or comments.")
                  )
                    return;
                  const body = text.trim();
                  surfaces.close();
                  void act(() => api.withdraw(body === "" ? undefined : body));
                }}
              />
            )}
          </Popover>
        )}
        {view?.kind === "files" && (
          <div className="rv-drawer" ref={surfaces.element}>
            {tree}
          </div>
        )}
        {toast !== null && (
          <div className="rv-toast" role="status" data-keeps-surface>
            <span>{toast.text}</span>
            {toast.discard !== undefined && (
              <button
                type="button"
                onClick={() => {
                  toast.discard?.();
                  setToast(null);
                }}
              >
                Discard
              </button>
            )}
            <button
              type="button"
              className="rv-x"
              aria-label="Dismiss"
              onClick={() => setToast(null)}
            >
              ✕
            </button>
          </div>
        )}
      </main>
    </ThemeProvider>
  );
}

/** A new comment's text box: Comment saves it as a draft (Mod+Enter too). */
function Composer({
  text,
  onText,
  busy,
  picture,
  onRegion,
  onSave,
}: {
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly busy: boolean;
  /** A picture pinned: a box on part of it can be commented on instead. */
  readonly picture: Picture | null;
  readonly onRegion: (picture: Picture) => void;
  readonly onSave: () => void;
}) {
  // The text box takes the keyboard once the click that opened it is done: a click in the page
  // leaves the focus in the page's frame until then.
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const later = setTimeout(() => box.current?.focus({ preventScroll: true }), 60);
    return () => clearTimeout(later);
  }, []);
  return (
    <form
      className="rv-composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <textarea
        ref={box}
        aria-label="Comment"
        placeholder="Comment…"
        rows={3}
        autoFocus
        value={text}
        onChange={(event) => onText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            onSave();
          }
        }}
      />
      <div className="rv-foot">
        <span className="rv-muted">A draft until you submit · ⌘↵</span>
        {picture !== null && (
          <button type="button" className="rf-quiet" onClick={() => onRegion(picture)}>
            Region…
          </button>
        )}
        <button type="submit" className="rv-primary" disabled={busy || text.trim() === ""}>
          Comment
        </button>
      </div>
    </form>
  );
}

/** A thread opened from its mark: the comment, its replies, a reply box, Resolve or Reopen. */
function ThreadSurface({
  id,
  data,
  name,
  number,
  writable,
  busy,
  text,
  onText,
  onReply,
  onState,
  onEditDraft,
  onDeleteDraft,
  onZoom,
}: {
  readonly id: string;
  readonly data: RV.ReviewDetail;
  readonly name: (id: string | undefined) => string;
  readonly number: number | undefined;
  readonly writable: boolean;
  readonly busy: boolean;
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly onReply: (id: RV.AnnotationId) => void;
  readonly onState: (id: RV.AnnotationId, state: "resolved" | "open") => void;
  readonly onEditDraft: (id: RV.DraftId, body: string) => Promise<void>;
  readonly onDeleteDraft: (id: RV.DraftId) => Promise<void>;
  readonly onZoom: (() => void) | undefined;
}) {
  const thread = data.annotations.find((item) => item.id === id);
  const draft = data.drafts.find((item) => item.id === id);
  const zoom = onZoom !== undefined && (
    <button type="button" className="rf-quiet rv-zoom" onClick={onZoom}>
      Show on the picture
    </button>
  );
  if (draft !== undefined)
    return (
      <div className="rv-thread-pop">
        <p className="rf-draft-label">Your draft</p>
        {draft.anchor !== undefined && (
          <blockquote className="rf-quote rv-quote-draft">{draft.anchor.exact}</blockquote>
        )}
        <DraftBody
          draft={draft}
          busy={busy}
          onEdit={(body) => onEditDraft(draft.id, body)}
          onDelete={() => onDeleteDraft(draft.id)}
        />
        {zoom}
      </div>
    );
  if (thread === undefined) return <p className="rv-muted">This comment is gone.</p>;
  return (
    <div className="rv-thread-pop">
      <ThreadBody
        thread={thread}
        number={number}
        drafts={data.drafts.filter((item) => item.kind === "reply" && item.annotationId === id)}
        name={name}
        showPage={false}
        busy={busy}
        onEditDraft={onEditDraft}
        onDeleteDraft={onDeleteDraft}
      />
      {zoom}
      {writable && thread.state !== "outdated" && (
        <form
          className="rf-reply"
          onSubmit={(event) => {
            event.preventDefault();
            onReply(thread.id);
          }}
        >
          {thread.state === "open" && (
            <textarea
              aria-label="Reply"
              placeholder="Reply (a draft until you submit)"
              rows={2}
              value={text}
              onChange={(event) => onText(event.target.value)}
            />
          )}
          <div className="rf-actions">
            <button
              type="button"
              className="rf-quiet"
              disabled={busy}
              onClick={() => onState(thread.id, thread.state === "resolved" ? "open" : "resolved")}
            >
              {thread.state === "resolved" ? "Reopen" : "Resolve"}
            </button>
            {thread.state === "open" && (
              <button type="submit" className="rv-primary" disabled={busy || text.trim() === ""}>
                Reply
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}

// Submission kinds arrive as strings (a newer server may add one): unknown kinds read generically.
const verbs = new Map([
  ["comment", "Commented"],
  ["request_changes", "Requested changes"],
  ["approve", "Approved"],
]);
const chips = new Map([
  ["comment", "in_review"],
  ["request_changes", "changes_requested"],
  ["approve", "approved"],
]);
const decisions = [
  ["comment", "Comment", "Publish your drafts; the status stays."],
  ["request_changes", "Request changes", "The author revises before approval."],
  ["approve", "Approve", "Approve this version."],
] as const;

/**
 * The reader's review: an optional summary, Comment, Request changes or Approve, and the drafts it
 * publishes. Withdraw is for the person who registered the author. Earlier submissions follow.
 */
function SubmitSurface({
  data,
  name,
  busy,
  text,
  onText,
  decision,
  onDecision,
  onSubmit,
  onWithdraw,
}: {
  readonly data: RV.ReviewDetail;
  readonly name: (id: string | undefined) => string;
  readonly busy: boolean;
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly decision: RV.SubmissionKind;
  readonly onDecision: (kind: RV.SubmissionKind) => void;
  readonly onSubmit: () => void;
  readonly onWithdraw: () => void;
}) {
  const review = data.review;
  const open = !final(review.status);
  const drafts = data.drafts;
  const outdated = drafts.filter((item) => item.fit === "outdated").length;
  const quoteOf = (draft: RV.Draft) =>
    draft.anchor?.exact ??
    data.annotations.find((thread) => thread.id === draft.annotationId)?.anchor.exact ??
    "";
  const files = new Set(drafts.flatMap((item) => (item.page === undefined ? [] : [item.page])));
  return (
    <div className="rv-submit-pop">
      {open ? (
        <>
          <textarea
            aria-label="Review summary"
            placeholder={`Summary of your review of version ${review.currentVersion} (optional)`}
            rows={3}
            value={text}
            onChange={(event) => onText(event.target.value)}
          />
          <fieldset className="rv-decisions">
            <legend className="rv-visually-hidden">Decision</legend>
            {decisions.map(([kind, title, about]) => (
              <label key={kind} className={`rv-decision rv-decision-${kind}`}>
                <input
                  type="radio"
                  name="decision"
                  value={kind}
                  checked={decision === kind}
                  onChange={() => onDecision(kind)}
                />
                <span>
                  <b>{title}</b> <span className="rv-muted">{about}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="rv-going">
            <p>
              <strong>
                {drafts.length === 0 ? "No drafts" : plural(drafts.length, "draft", "drafts")}
              </strong>
              {drafts.length > 0
                ? ` ${files.size > 1 ? `across ${files.size} files ` : ""}go out with this review`
                : " to publish"}
              {outdated > 0
                ? `; ${plural(outdated, "is", "are")} no longer in version ${review.currentVersion} and go out as outdated`
                : ""}
              .
            </p>
            {drafts.length > 0 && (
              <ul>
                {drafts.map((item) => (
                  <li key={item.id}>
                    {item.page !== undefined && <span className="rv-path-small">{item.page}</span>}{" "}
                    {item.kind === "reply" ? "Reply on " : ""}
                    {quoteOf(item).slice(0, 60)}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="rv-foot">
            {data.viewer?.canWithdraw === true ? (
              <button
                type="button"
                className="rf-quiet rv-withdraw"
                disabled={busy}
                onClick={onWithdraw}
              >
                Withdraw review
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              className="rv-primary"
              disabled={busy || (decision === "comment" && drafts.length === 0)}
              title={
                decision === "comment" && drafts.length === 0
                  ? "Comment on the document first"
                  : undefined
              }
              onClick={onSubmit}
            >
              Submit review
            </button>
          </div>
        </>
      ) : (
        <p className="rf-final">
          This review is {statusLabel(review.status).toLowerCase()}. It is final.
        </p>
      )}
      {data.submissions.length > 0 && (
        <ol className="rf-history" aria-label="Earlier reviews">
          {data.submissions
            .slice()
            .reverse()
            .map((item) => (
              <li key={item.id}>
                <span className={`rf-chip rf-${chips.get(item.kind) ?? "in_review"}`}>
                  {verbs.get(item.kind) ?? "Reviewed"}
                </span>{" "}
                <strong>{name(item.reviewerId)}</strong> on version {item.version},{" "}
                <time dateTime={item.createdAt}>{when(item.createdAt)}</time>
                {item.comments + item.replies > 0
                  ? `, ${[
                      ...(item.comments > 0 ? [plural(item.comments, "comment", "comments")] : []),
                      ...(item.replies > 0 ? [plural(item.replies, "reply", "replies")] : []),
                    ].join(" and ")}`
                  : ""}
                {item.summary === undefined ? "" : `: ${item.summary}`}
              </li>
            ))}
        </ol>
      )}
    </div>
  );
}
