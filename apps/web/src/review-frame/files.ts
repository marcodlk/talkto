/*
  The files of an HTML version as the review shows them: grouped by folder for the tree, with each
  file's open comments and the reader's drafts, and the steps through the files that have either.
  Pure, so the rules are tested without a browser (test/review-frame.test.mjs).
*/

/** Open comments and the reader's drafts on one file. */
export interface FileCount {
  readonly open: number;
  readonly drafts: number;
}
const none: FileCount = { open: 0, drafts: 0 };

/** One folder of the tree and its files, in the order the version lists them. */
export interface Folder {
  /** The folder's path with no trailing slash; "" for the top level. */
  readonly path: string;
  readonly files: ReadonlyArray<string>;
}

export const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The folders of some files: the top level first, then the others by path. */
export const foldersOf = (paths: ReadonlyArray<string>): ReadonlyArray<Folder> => {
  const byFolder = new Map<string, Array<string>>();
  for (const path of paths) {
    const folder = folderOf(path);
    const files = byFolder.get(folder) ?? [];
    files.push(path);
    byFolder.set(folder, files);
  }
  return [...byFolder]
    .map(([path, files]) => ({ path, files }))
    .sort((a, b) => (a.path === "" ? -1 : b.path === "" ? 1 : a.path.localeCompare(b.path)));
};

/** The files a filter keeps: those whose path holds its words, any case. */
export const filtered = (folders: ReadonlyArray<Folder>, query: string): ReadonlyArray<Folder> => {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return folders;
  return folders
    .map((folder) => ({
      path: folder.path,
      files: folder.files.filter((path) =>
        words.every((word) => path.toLowerCase().includes(word)),
      ),
    }))
    .filter((folder) => folder.files.length > 0);
};

/** What one comment or draft needs for counting: its page and, for a thread, its state. */
interface Counted {
  readonly page?: string;
}
/** Each page's open threads and the reader's comment drafts. */
export const fileCounts = (
  threads: ReadonlyArray<Counted & { readonly state: string }>,
  drafts: ReadonlyArray<Counted & { readonly kind: string }>,
): ReadonlyMap<string, FileCount> => {
  const counts = new Map<string, FileCount>();
  const add = (page: string | undefined, key: keyof FileCount) => {
    if (page === undefined) return;
    const count = counts.get(page) ?? none;
    counts.set(page, { ...count, [key]: count[key] + 1 });
  };
  for (const thread of threads) if (thread.state === "open") add(thread.page, "open");
  for (const draft of drafts) if (draft.kind === "comment") add(draft.page, "drafts");
  return counts;
};
export const countOf = (counts: ReadonlyMap<string, FileCount>, path: string) =>
  counts.get(path) ?? none;
/** A folder's counts: the sum of its files'. */
export const folderCount = (counts: ReadonlyMap<string, FileCount>, folder: Folder): FileCount =>
  folder.files.reduce(
    (sum, path) => {
      const count = countOf(counts, path);
      return { open: sum.open + count.open, drafts: sum.drafts + count.drafts };
    },
    { open: 0, drafts: 0 },
  );

/** The files with open comments or drafts, in the tree's order: what the steps go through. */
export const stepTargets = (
  folders: ReadonlyArray<Folder>,
  counts: ReadonlyMap<string, FileCount>,
): ReadonlyArray<string> =>
  folders.flatMap((folder) =>
    folder.files.filter((path) => {
      const count = countOf(counts, path);
      return count.open + count.drafts > 0;
    }),
  );

/**
 * The file a step goes to from `current`: the next or previous target, wrapping around. From a
 * file that is not a target, the first target after it in the tree (or before it, going back).
 */
export const stepFrom = (
  order: ReadonlyArray<string>,
  targets: ReadonlyArray<string>,
  current: string,
  direction: 1 | -1,
): string | null => {
  if (targets.length === 0) return null;
  const at = targets.indexOf(current);
  if (at !== -1) return targets[(at + direction + targets.length) % targets.length] ?? null;
  const place = order.indexOf(current);
  const ahead = targets.filter((path) => order.indexOf(path) > place);
  const behind = targets.filter((path) => order.indexOf(path) < place);
  return direction === 1
    ? (ahead[0] ?? targets[0] ?? null)
    : (behind.at(-1) ?? targets.at(-1) ?? null);
};

/** Where `current` is among the targets, 1-based; null when it is not one of them. */
export const stepIndex = (targets: ReadonlyArray<string>, current: string) => {
  const at = targets.indexOf(current);
  return at === -1 ? null : at + 1;
};

/** A version file a picture's `src`, written on `page`, shows; null when it is not one. */
export const fileOfSrc = (src: string, page: string, files: ReadonlyArray<string>) => {
  try {
    const base = "https://pages.invalid/";
    const url = new URL(src, `${base}${page}`);
    if (url.origin !== new URL(base).origin) return null;
    const path = decodeURIComponent(url.pathname.slice(1));
    return files.includes(path) ? path : null;
  } catch {
    return null;
  }
};
