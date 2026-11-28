import { useEffect, useRef, useState } from "react";
import type * as RV from "@talkto/api/reviews";
import { spotOf, type Spot } from "./surface.js";

/*
  A picture of the page, large, for comments on parts of it: drag a box to comment on that region,
  zoom to draw finer boxes. The region comments already on the picture show as numbered boxes; a
  box opens its thread. Escape or the close button closes it (an open composer closes first).
*/

/** A region comment drawn on the picture. */
export interface Drawn {
  readonly id: string;
  readonly number: number;
  readonly box: RV.ImageBox;
  readonly draft: boolean;
}

/** The smallest box, in screen pixels, a drag must make to count. */
const minimumDrag = 6;

export function Lightbox({
  src,
  name,
  regions,
  writable,
  composing,
  selected,
  onDraw,
  onOpen,
  onClose,
}: {
  readonly src: string;
  readonly name: string;
  readonly regions: ReadonlyArray<Drawn>;
  readonly writable: boolean;
  /** A composer is open for the box just drawn: it stays drawn until then. */
  readonly composing: boolean;
  readonly selected: string | null;
  readonly onDraw: (box: RV.ImageBox, at: Spot) => void;
  readonly onOpen: (id: string, at: Spot) => void;
  readonly onClose: () => void;
}) {
  const [zoom, setZoom] = useState<"fit" | "2x">("fit");
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [drawing, setDrawing] = useState<{ x: number; y: number; w: number; h: number } | null>(
    null,
  );
  const wrap = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!composing && start.current === null) setDrawing(null);
  }, [composing]);
  const size =
    natural === null
      ? undefined
      : zoom === "2x"
        ? { width: natural.width * 2 }
        : {
            width: Math.min(
              innerWidth - 40,
              ((innerHeight - 130) * natural.width) / Math.max(1, natural.height),
              natural.width * 4,
            ),
          };
  const local = (event: { clientX: number; clientY: number }) => {
    const r = wrap.current?.getBoundingClientRect();
    if (r === undefined) return { x: 0, y: 0 };
    return {
      x: Math.min(Math.max(event.clientX - r.left, 0), r.width),
      y: Math.min(Math.max(event.clientY - r.top, 0), r.height),
    };
  };
  return (
    <div className="rv-lightbox" role="dialog" aria-label={`Picture ${name}`}>
      <header>
        <b>Picture · {name}</b>
        <div className="rv-seg" role="group" aria-label="Zoom">
          {(["fit", "2x"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={zoom === value}
              onClick={() => setZoom(value)}
            >
              {value === "fit" ? "Fit" : "200%"}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="rv-x"
          aria-label="Close picture"
          title="Close (Esc)"
          onClick={onClose}
        >
          ✕
        </button>
      </header>
      <div className="rv-lightbox-stage">
        <div
          ref={wrap}
          className={writable ? "rv-lightbox-wrap rv-drawable" : "rv-lightbox-wrap"}
          style={size}
          onPointerDown={(event) => {
            if (!writable || event.button !== 0 || natural === null) return;
            if (event.target instanceof Element && event.target.closest(".rv-box")) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            start.current = local(event);
            setDrawing({ ...start.current, w: 0, h: 0 });
          }}
          onPointerMove={(event) => {
            const from = start.current;
            if (from === null) return;
            const to = local(event);
            setDrawing({
              x: Math.min(from.x, to.x),
              y: Math.min(from.y, to.y),
              w: Math.abs(to.x - from.x),
              h: Math.abs(to.y - from.y),
            });
          }}
          onPointerUp={() => {
            const box = drawing;
            start.current = null;
            const r = wrap.current?.getBoundingClientRect();
            if (box === null || natural === null || r === undefined) return;
            if (box.w < minimumDrag || box.h < minimumDrag) {
              setDrawing(null);
              return;
            }
            const k = natural.width / r.width;
            const x = Math.min(natural.width - 1, Math.round(box.x * k));
            const y = Math.min(natural.height - 1, Math.round(box.y * k));
            onDraw(
              {
                x,
                y,
                w: Math.max(1, Math.min(natural.width - x, Math.round(box.w * k))),
                h: Math.max(1, Math.min(natural.height - y, Math.round(box.h * k))),
                naturalWidth: natural.width,
                naturalHeight: natural.height,
              },
              {
                left: r.left + box.x,
                top: r.top + box.y,
                right: r.left + box.x + box.w,
                bottom: r.top + box.y + box.h,
              },
            );
          }}
        >
          <img
            src={src}
            alt={name}
            draggable={false}
            onLoad={(event) =>
              setNatural({
                width: event.currentTarget.naturalWidth || 1000,
                height: event.currentTarget.naturalHeight || 600,
              })
            }
          />
          {natural !== null &&
            regions.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`rv-box${item.draft ? " rv-box-draft" : ""}${selected === item.id ? " rv-on" : ""}`}
                aria-label={`Region comment ${item.number}`}
                style={{
                  left: `${(item.box.x / natural.width) * 100}%`,
                  top: `${(item.box.y / natural.height) * 100}%`,
                  width: `${(item.box.w / natural.width) * 100}%`,
                  height: `${(item.box.h / natural.height) * 100}%`,
                }}
                onClick={(event) =>
                  onOpen(item.id, spotOf(event.currentTarget.getBoundingClientRect()))
                }
              >
                <span className={item.draft ? "rv-num rv-num-draft" : "rv-num"}>{item.number}</span>
              </button>
            ))}
          {drawing !== null && (
            <div
              className="rv-box rv-box-drawing"
              style={{ left: drawing.x, top: drawing.y, width: drawing.w, height: drawing.h }}
            />
          )}
        </div>
      </div>
      <footer>
        {writable
          ? "Drag a box to comment on that part of the picture. Escape or ✕ closes."
          : "Escape or ✕ closes."}
      </footer>
    </div>
  );
}
