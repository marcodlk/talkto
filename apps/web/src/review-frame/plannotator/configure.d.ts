declare const payload: unique symbol;
/**
 * Something the viewer builds or expects from a backend: a request body, a draft, an event. The
 * review frame answers every such seam without reading or producing one (configure.ts).
 */
export interface ViewerPayload {
  readonly [payload]: true;
}

/** The seams the review frame sets (configurePlannotatorUI); the package has more. */
export interface PlannotatorUIConfig {
  storageBackend?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  identityProvider?: {
    getIdentity(): string;
    isCurrentUser(author: string | undefined): boolean;
    isEditable?(): boolean;
  };
  imageSrcResolver?: (path: string, base?: string) => string;
  uploadTransport?: { upload(file: File): Promise<ViewerPayload> };
  docPreviewFetcher?: (path: string, base?: string) => Promise<null>;
  draftTransport?: {
    load(): Promise<{ data: ViewerPayload | null; generation: number | null }>;
    save(body: ViewerPayload, opts: { keepalive: boolean }): Promise<void>;
    remove(generation: number, opts: { keepalive: boolean }): Promise<void>;
  };
  skillCatalogTransport?: () => Promise<ViewerPayload[]>;
  skillContentTransport?: (name: string) => Promise<ViewerPayload | null>;
  skillReferenceExport?: boolean;
  aiTransport?: {
    session(body: ViewerPayload, signal: AbortSignal): Promise<Response>;
    query(body: ViewerPayload, signal: AbortSignal): Promise<Response>;
    abort(body: ViewerPayload): Promise<ViewerPayload>;
    permission(body: ViewerPayload): void;
  };
  fileTreeBackend?: {
    loadTree(dirPath: string): Promise<Response>;
    loadVaultTree(vaultPath: string): Promise<Response>;
    watchTrees(paths: string[], onChange: (path: string) => void): (() => void) | undefined;
  };
  serverSync?: (settings: ViewerPayload) => void;
  externalAnnotationTransport?: {
    subscribe(onEvent: (event: ViewerPayload) => void, onError: () => void): () => void;
    getSnapshot(since: number): Promise<{ annotations: ViewerPayload[]; version: number } | null>;
    add(items: ViewerPayload[]): Promise<void>;
    remove(id: string): Promise<void>;
    update(id: string, fields: ViewerPayload): Promise<void>;
    clear(source?: string): Promise<void>;
  };
  refCardTransport?: undefined;
  webmcp?: { enabled?: boolean; namePrefix?: string };
  mathRendererLoader?: () => Promise<{ renderToString(tex: string): string }>;
  diagramRemoteLoads?: boolean;
  richCopy?: boolean;
  commentCard?: boolean;
  clickAWord?: boolean;
}
export declare function configurePlannotatorUI(config: PlannotatorUIConfig): void;
