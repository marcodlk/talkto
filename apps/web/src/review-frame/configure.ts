import { configurePlannotatorUI } from "@plannotator/ui/configure";

/*
  The document viewer's backend seams (@plannotator/ui `configurePlannotatorUI`). Every seam that
  would load something from a server is replaced with one that loads nothing, or reads TalkTo's
  own page: the review frame talks only to its own origin, and its Content-Security-Policy
  (review-frame.html) refuses every other host as a backstop.
*/

/** A 1×1 transparent picture: what a Markdown image from anywhere but this page shows instead. */
const blank = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const unavailable = () => Promise.reject(new Error("Not available in TalkTo reviews."));

/** Browser storage for the viewer's settings, shared with the dashboard's theme preference. */
const storage = {
  getItem(key: string) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* Browser storage can be unavailable; the setting lasts for this page. */
    }
  },
  removeItem(key: string) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* As above. */
    }
  },
};

/** Text-only math: TeX shows as written, so no math engine loads. */
const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Run once before the viewer renders, with the signed-in reader's name. */
export function configureViewer(name: string) {
  configurePlannotatorUI({
    storageBackend: storage,
    identityProvider: {
      getIdentity: () => name,
      isCurrentUser: (author) => author === name,
      isEditable: () => false,
    },
    // Pictures: only those the document embeds as data: URLs; nothing is fetched from a path.
    imageSrcResolver: (path) => (path.startsWith("data:") ? path : blank),
    uploadTransport: { upload: unavailable },
    docPreviewFetcher: () => Promise.resolve(null),
    draftTransport: {
      load: () => Promise.resolve({ data: null, generation: null }),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
    skillCatalogTransport: () => Promise.resolve([]),
    skillContentTransport: () => Promise.resolve(null),
    skillReferenceExport: false,
    aiTransport: {
      session: unavailable,
      query: unavailable,
      abort: unavailable,
      permission: () => undefined,
    },
    fileTreeBackend: {
      loadTree: unavailable,
      loadVaultTree: unavailable,
      watchTrees: () => undefined,
    },
    // Settings stay in this browser; nothing is posted to a settings route.
    serverSync: () => undefined,
    externalAnnotationTransport: {
      subscribe: () => () => undefined,
      getSnapshot: () => Promise.resolve(null),
      add: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      update: () => Promise.resolve(),
      clear: () => Promise.resolve(),
    },
    // Issue and pull request references stay plain links: no hover card is fetched.
    refCardTransport: undefined,
    webmcp: { enabled: false },
    mathRendererLoader: () =>
      Promise.resolve({ renderToString: (tex: string) => `<code>${escape(tex)}</code>` }),
    diagramRemoteLoads: false,
    richCopy: false,
    commentCard: true,
    clickAWord: false,
  });
}
