import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

/*
  The comment pane's width: the boundary between the document and the comments drags with a
  pointer and moves with the keyboard (a vertical separator: Left and Right arrows, Shift for
  bigger steps, Home and End for the narrowest and widest). The width stays within limits that
  follow the window and is remembered in this browser. Below the phone breakpoint the comments
  sit under the document and the boundary is hidden (frame.css).
*/

const storageKey = "talkto-review-pane-width";
const step = 16;
const bigStep = 64;
const minimum = 260;
/** The document keeps at least this much room. */
const documentRoom = 360;

/** The narrowest and widest the comments may be in a window this wide. */
export const paneLimits = (windowWidth: number) => ({
  min: minimum,
  max: Math.max(minimum, Math.min(760, windowWidth - documentRoom)),
});
/** A width within the limits, in whole pixels. */
export const clampPane = (value: number, windowWidth: number) => {
  const { min, max } = paneLimits(windowWidth);
  return Math.round(Math.min(max, Math.max(min, value)));
};
/** 30% of the window, within the limits: wide screens give comments more room. */
export const defaultPane = (windowWidth: number) => clampPane(windowWidth * 0.3, windowWidth);
/** The width a key asks for, or null for a key that does not move the boundary. */
export const keyedPane = (
  key: string,
  shift: boolean,
  width: number,
  windowWidth: number,
): number | null => {
  const by = shift ? bigStep : step;
  const { min, max } = paneLimits(windowWidth);
  // The comments are on the right: moving the boundary left widens them.
  const next =
    key === "ArrowLeft"
      ? width + by
      : key === "ArrowRight"
        ? width - by
        : key === "Home"
          ? min
          : key === "End"
            ? max
            : null;
  return next === null ? null : clampPane(next, windowWidth);
};
const clamp = (value: number) => clampPane(value, window.innerWidth);
const fallback = () => defaultPane(window.innerWidth);
const remembered = () => {
  try {
    const value = Number(localStorage.getItem(storageKey));
    return Number.isFinite(value) && value > 0 ? clamp(value) : null;
  } catch {
    return null;
  }
};
const remember = (value: number) => {
  try {
    localStorage.setItem(storageKey, String(value));
  } catch {
    // A browser without storage keeps the width for this page only.
  }
};

export interface Pane {
  readonly width: number;
  readonly min: number;
  readonly max: number;
  readonly style: CSSProperties;
  readonly set: (value: number, save?: boolean) => void;
}

export function usePaneWidth(): Pane {
  const [chosen, setChosen] = useState<number | null>(() => remembered());
  const [, setWindow] = useState(0);
  useEffect(() => {
    const resized = () => setWindow((n) => n + 1);
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, []);
  const width = chosen === null ? fallback() : clamp(chosen);
  const { min, max } = paneLimits(window.innerWidth);
  const set = useCallback((value: number, save = true) => {
    const next = clamp(value);
    setChosen(next);
    if (save) remember(next);
  }, []);
  // SAFETY: React sets custom properties from the style object as given; CSSProperties only
  // lacks a key for them.
  const style = { "--rf-pane": `${width}px` } as CSSProperties;
  return { width, min, max, set, style };
}

/** The draggable boundary before the comment pane. */
export function Divider({ pane }: { readonly pane: Pane }) {
  const start = useRef<{ readonly x: number; readonly width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    // The page frame would take the pointer while it passes over it.
    document.documentElement.classList.toggle("rf-resizing", dragging);
  }, [dragging]);
  return (
    <div
      className={dragging ? "rf-divider rf-on" : "rf-divider"}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the comments"
      aria-valuenow={pane.width}
      aria-valuemin={pane.min}
      aria-valuemax={pane.max}
      aria-valuetext={`Comments ${pane.width} pixels wide`}
      tabIndex={0}
      onKeyDown={(event) => {
        const next = keyedPane(event.key, event.shiftKey, pane.width, window.innerWidth);
        if (next === null) return;
        event.preventDefault();
        pane.set(next);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width: pane.width };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const from = start.current;
        if (from === null) return;
        pane.set(from.width + (from.x - event.clientX), false);
      }}
      onPointerUp={(event) => {
        const from = start.current;
        if (from === null) return;
        start.current = null;
        setDragging(false);
        pane.set(from.width + (from.x - event.clientX));
      }}
      onPointerCancel={() => {
        start.current = null;
        setDragging(false);
      }}
      onDoubleClick={() => pane.set(fallback())}
    />
  );
}
