import { useEffect, useRef, type RefObject } from "react";
import { countOf, filtered, folderCount, nameOf, type FileCount, type Folder } from "./files.js";

/*
  The files of an HTML version as a tree beside the page: folders that fold, a filter box (Cmd or
  Ctrl+P focuses it), each file's open comments and drafts, the current file marked. On a phone it
  is a drawer over the page.
*/

export function Counts({ count, label }: { readonly count: FileCount; readonly label?: string }) {
  if (count.open + count.drafts === 0) return null;
  return (
    <span
      className="rv-counts"
      aria-label={`${label ?? ""}${count.open} open, ${count.drafts} ${count.drafts === 1 ? "draft" : "drafts"}`}
    >
      {count.open > 0 && <span className="rv-cnt">{count.open}</span>}
      {count.drafts > 0 && <span className="rv-cnt rv-cnt-draft">{count.drafts}</span>}
    </span>
  );
}

export function FileTree({
  folders,
  counts,
  current,
  query,
  collapsed,
  filterBox,
  onQuery,
  onFold,
  onOpen,
  onClose,
}: {
  readonly folders: ReadonlyArray<Folder>;
  readonly counts: ReadonlyMap<string, FileCount>;
  readonly current: string;
  readonly query: string;
  readonly collapsed: ReadonlySet<string>;
  readonly filterBox: RefObject<HTMLInputElement | null>;
  readonly onQuery: (query: string) => void;
  readonly onFold: (folder: string) => void;
  readonly onOpen: (path: string) => void;
  readonly onClose: () => void;
}) {
  const shown = filtered(folders, query);
  const total = folders.reduce((sum, folder) => sum + folder.files.length, 0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [current]);
  return (
    <aside className="rv-tree" aria-label="Files">
      <header>
        <b>
          Files <span className="rv-muted">{total}</span>
        </b>
        <button
          type="button"
          className="rv-x"
          aria-label="Close files"
          title="Close files"
          onClick={onClose}
        >
          ✕
        </button>
      </header>
      <div className="rv-tree-tools">
        <input
          ref={filterBox}
          type="search"
          aria-label="Filter files"
          placeholder="Filter files (⌘P)"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              const first = shown[0]?.files[0];
              if (first !== undefined) onOpen(first);
            }
            if (event.key === "Escape" && query !== "") {
              event.stopPropagation();
              onQuery("");
            }
          }}
        />
      </div>
      <div className="rv-tree-list" ref={list}>
        {shown.length === 0 && <p className="rv-empty">No files match.</p>}
        {shown.map((folder) => {
          const folded = query === "" && collapsed.has(folder.path);
          return (
            <div key={folder.path} role="group" aria-label={`${folder.path || "top level"}/`}>
              <button
                type="button"
                className="rv-fold"
                aria-expanded={!folded}
                onClick={() => onFold(folder.path)}
              >
                <span className="rv-twisty" aria-hidden>
                  {folded ? "▸" : "▾"}
                </span>
                <span className="rv-grow">
                  {folder.path || "top level"}/{" "}
                  <span className="rv-muted">{folder.files.length}</span>
                </span>
                <Counts count={folderCount(counts, folder)} label="In this folder: " />
              </button>
              {!folded &&
                folder.files.map((path) => (
                  <button
                    key={path}
                    type="button"
                    className="rv-file"
                    aria-current={path === current ? "page" : undefined}
                    title={path}
                    onClick={() => onOpen(path)}
                  >
                    <span className="rv-file-name">{nameOf(path)}</span>
                    <Counts count={countOf(counts, path)} />
                  </button>
                ))}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
