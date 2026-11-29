import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

/*
  The review's one transient surface at a time: a composer on a selection or a pin, a
  thread, the submit popover, the file drawer on a phone. Every surface has a close button. A
  click elsewhere, or Escape, closes it while nothing is typed in it; with text typed it stays open
  and nudges (a short shake and an accent flash, the flash alone under reduced motion), the click
  does nothing else, and the text box takes the focus back. The close button with text typed keeps
  the text (the surface's `keep`: a draft, or the summary) and closes once it is kept; when it
  cannot be kept the surface stays open with the text, so nothing typed is lost.

  A click in the page frame never reaches this document: the frame taking the focus stands for it
  (`blur`), and the page's own reports (a pin, a link) are held back for a moment (`guarded`), so a
  click that closes a popover or nudges a composer does not also open a composer.
*/

/** A rectangle in this window's pixels that a surface opens beside. */
export interface Spot {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}
export const spotOf = (rect: DOMRect | Spot): Spot => ({
  left: rect.left,
  top: rect.top,
  right: rect.right,
  bottom: rect.bottom,
});

/** Kinds whose closing by a click must not let that click do anything else on the page. */
const popovers = new Set(["thread", "submit", "files"]);
/** How long the page's reports after a click-away are held back. */
const guardMs = 600;

export interface SurfaceSpec {
  readonly kind: "composer" | "thread" | "submit" | "files";
  /** Distinguishes two surfaces of one kind (a thread's ID). */
  readonly key: string;
  /** Whether text is typed in it. */
  readonly dirty?: () => boolean;
  /**
   * Keep what is typed, for the close button: whether it was kept. The surface closes once it is;
   * one that could not be kept stays open with its text.
   */
  readonly keep?: () => Promise<boolean> | boolean;
  /** Runs once it closes, however it closes. */
  readonly onClosed?: () => void;
}

export interface Surfaces {
  readonly open: SurfaceSpec | null;
  /** Bumps on every nudge, so the open surface replays its animation. */
  readonly nudges: number;
  readonly element: RefObject<HTMLDivElement | null>;
  /** Open a surface, unless the open one has text typed (then it nudges); false when refused. */
  readonly show: (spec: SurfaceSpec) => boolean;
  /** Close it as if clicked away from: refused (a nudge) while text is typed. */
  readonly dismiss: () => boolean;
  /** Close it from its close button: text typed is kept first, or the surface stays open. */
  readonly closeButton: () => void;
  /** Close it now, with no checks (after its work is saved). */
  readonly close: () => void;
  /** Whether a click-away just closed or nudged a surface: the page's reports are held back. */
  readonly guarded: () => boolean;
  /** Whether a click away closed this surface a moment ago: the button that opens it toggles it. */
  readonly justClosed: (kind: SurfaceSpec["kind"], key?: string) => boolean;
}

const typedIn = (spec: SurfaceSpec | null) => spec?.dirty?.() === true;

export function useSurfaces(): Surfaces {
  const [open, setOpen] = useState<SurfaceSpec | null>(null);
  const [nudges, setNudges] = useState(0);
  const element = useRef<HTMLDivElement | null>(null);
  const current = useRef<SurfaceSpec | null>(null);
  const guardUntil = useRef(0);
  const closed = useRef<{ kind: SurfaceSpec["kind"]; key: string; at: number } | null>(null);

  const close = useCallback(() => {
    const spec = current.current;
    if (spec === null) return;
    current.current = null;
    setOpen(null);
    spec.onClosed?.();
  }, []);
  const nudge = useCallback(() => {
    setNudges((n) => n + 1);
    element.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
  }, []);
  const show = useCallback(
    (spec: SurfaceSpec) => {
      if (typedIn(current.current)) {
        nudge();
        return false;
      }
      close();
      current.current = spec;
      setOpen(spec);
      return true;
    },
    [close, nudge],
  );
  const dismiss = useCallback(() => {
    if (current.current === null) return false;
    if (typedIn(current.current)) nudge();
    else close();
    return true;
  }, [close, nudge]);
  const closeButton = useCallback(() => {
    const spec = current.current;
    if (spec?.keep === undefined || !typedIn(spec)) {
      close();
      return;
    }
    void Promise.resolve(spec.keep()).then((kept) => {
      if (kept && current.current === spec) close();
    });
  }, [close]);

  useEffect(() => {
    let swallow = false;
    const pointerDown = (event: PointerEvent) => {
      const spec = current.current;
      if (spec === null) return;
      const target = event.target instanceof Element ? event.target : null;
      if (
        target !== null &&
        (element.current?.contains(target) || target.closest("[data-keeps-surface]"))
      )
        return;
      if (typedIn(current.current)) {
        nudge();
        swallow = true;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (popovers.has(spec.kind)) guardUntil.current = performance.now() + guardMs;
      // The click goes on to whatever it landed on: on the button that opened this surface, it
      // must not open it again.
      closed.current = { kind: spec.kind, key: spec.key, at: performance.now() };
      close();
    };
    const click = (event: MouseEvent) => {
      if (!swallow) return;
      swallow = false;
      event.preventDefault();
      event.stopPropagation();
    };
    // A click in the page frame: the frame takes the focus from this document.
    const blur = () =>
      setTimeout(() => {
        const spec = current.current;
        if (spec === null || document.activeElement?.tagName !== "IFRAME") return;
        if (typedIn(current.current)) {
          guardUntil.current = performance.now() + guardMs;
          nudge();
          return;
        }
        if (popovers.has(spec.kind)) guardUntil.current = performance.now() + guardMs;
        close();
      }, 0);
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || current.current === null || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("click", click, true);
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("click", click, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("keydown", key, true);
    };
  }, [close, dismiss, nudge]);

  return {
    open,
    nudges,
    element,
    show,
    dismiss,
    closeButton,
    close,
    guarded: () => performance.now() < guardUntil.current,
    justClosed: (kind, key) =>
      closed.current !== null &&
      closed.current.kind === kind &&
      (key === undefined || closed.current.key === key) &&
      performance.now() - closed.current.at < 400,
  };
}

/**
 * The open surface's box: placed beside its spot (below it, or above when there is no room), its
 * title and close button on top. A phone shows composers and threads as a sheet at the bottom.
 */
export function Popover({
  surfaces,
  kind,
  at,
  title,
  closeLabel,
  children,
}: {
  readonly surfaces: Surfaces;
  readonly kind: SurfaceSpec["kind"];
  readonly at: Spot;
  readonly title: string;
  readonly closeLabel: string;
  readonly children: ReactNode;
}) {
  const box = surfaces.element;
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return;
    const gap = 8;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    const below = at.bottom + gap + height <= innerHeight - gap || at.top - gap - height < gap;
    setPlace({
      left: Math.max(gap, Math.min(at.left, innerWidth - width - gap)),
      top: Math.max(gap, below ? at.bottom + gap : at.top - gap - height),
    });
  }, [at, box]);
  const [shaking, setShaking] = useState(false);
  const seen = useRef(surfaces.nudges);
  useEffect(() => {
    if (surfaces.nudges === seen.current) return;
    seen.current = surfaces.nudges;
    setShaking(false);
    const frame = requestAnimationFrame(() => setShaking(true));
    return () => cancelAnimationFrame(frame);
  }, [surfaces.nudges]);
  return (
    <div
      ref={box}
      role="dialog"
      aria-label={title}
      className={`rv-pop rv-pop-${kind}${shaking ? " rv-nudge" : ""}`}
      style={place === null ? { visibility: "hidden", left: 0, top: 0 } : place}
      onAnimationEnd={(event) => {
        if (event.animationName === "rv-flash") setShaking(false);
      }}
    >
      <div className="rv-pop-head">
        <span className="rv-pop-title">{title}</span>
        <button
          type="button"
          className="rv-x"
          aria-label={closeLabel}
          title={closeLabel}
          onClick={surfaces.closeButton}
        >
          ✕
        </button>
      </div>
      <div className="rv-pop-body">{children}</div>
    </div>
  );
}
