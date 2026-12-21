import { useCallback, useEffect, useImperativeHandle, useRef } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode, Ref } from "react";
import { Maximize, Minus, Plus, Scan } from "lucide-react";
import { fitTransform, zoomAt } from "./stage-api.ts";
import type { CanvasItemBox, CanvasTransform } from "./stage-api.ts";
import type { StageLayoutMode } from "./stage-types.ts";

export interface CanvasViewportHandle {
  fitAll(animate?: boolean): void;
  resetZoom(): void;
}

export interface CanvasViewportProps {
  items: readonly CanvasItemBox[];
  layout: StageLayoutMode;
  renderItem: (id: string) => ReactNode;
  onMoveEnd: (id: string, x: number, y: number) => void;
  onDropFiles?: (files: File[]) => void;
  empty?: ReactNode;
  handleRef?: Ref<CanvasViewportHandle>;
}

type Gesture =
  | { kind: "pan"; pointerId: number; startX: number; startY: number; origin: CanvasTransform }
  | { kind: "drag"; pointerId: number; id: string; el: HTMLElement; startX: number; startY: number; itemX: number; itemY: number; x: number; y: number };

const GRID = 24;

function isEditable(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/**
 * Infinite canvas. Pan and zoom write the transform straight to the DOM so iframes never re-render while moving.
 * A transparent shield covers every iframe during gestures so pointer events are not swallowed.
 */
export function CanvasViewport({ items, layout, renderItem, onMoveEnd, onDropFiles, empty, handleRef }: CanvasViewportProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const shieldRef = useRef<HTMLDivElement>(null);
  const zoomLabelRef = useRef<HTMLSpanElement>(null);
  const transform = useRef<CanvasTransform>({ x: 48, y: 48, zoom: 1 });
  const gesture = useRef<Gesture | null>(null);
  const space = useRef(false);
  const zoomModifier = useRef(false);
  const fileDrag = useRef(false);
  const shieldTimer = useRef(0);
  const animationTimer = useRef(0);
  const frame = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const paint = useCallback(() => {
    frame.current = 0;
    const { x, y, zoom } = transform.current;
    const world = worldRef.current;
    const root = rootRef.current;
    if (world) world.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
    if (root) {
      let size = GRID * zoom;
      while (size < 12) size *= 4;
      root.style.backgroundSize = `${size}px ${size}px`;
      root.style.backgroundPosition = `${x}px ${y}px`;
    }
    if (zoomLabelRef.current) zoomLabelRef.current.textContent = Math.round(zoom * 100) + "%";
  }, []);

  const schedule = useCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(paint);
  }, [paint]);

  const refreshShield = useCallback(() => {
    const shield = shieldRef.current;
    if (!shield) return;
    shield.dataset.mode = gesture.current || shieldTimer.current ? "active" : space.current || zoomModifier.current || fileDrag.current ? "ready" : "";
  }, []);

  const coverMotion = useCallback((ms: number) => {
    window.clearTimeout(shieldTimer.current);
    shieldTimer.current = window.setTimeout(() => {
      shieldTimer.current = 0;
      refreshShield();
    }, ms);
    refreshShield();
  }, [refreshShield]);

  const animate = useCallback(() => {
    const world = worldRef.current;
    if (!world) return;
    world.dataset.animate = "1";
    window.clearTimeout(animationTimer.current);
    animationTimer.current = window.setTimeout(() => delete world.dataset.animate, 260);
    coverMotion(260);
  }, [coverMotion]);

  const fitAll = useCallback((withAnimation = true) => {
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    transform.current = fitTransform(itemsRef.current, rect.width, rect.height);
    if (withAnimation) animate();
    schedule();
  }, [animate, schedule]);

  const resetZoom = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    transform.current = zoomAt(transform.current, rect.width / 2, rect.height / 2, 1 / transform.current.zoom);
    animate();
    schedule();
  }, [animate, schedule]);

  const zoomBy = useCallback((factor: number) => {
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    transform.current = zoomAt(transform.current, rect.width / 2, rect.height / 2, factor);
    animate();
    schedule();
  }, [animate, schedule]);

  useImperativeHandle(handleRef, () => ({ fitAll, resetZoom }), [fitAll, resetZoom]);

  useEffect(() => {
    paint();
    return () => {
      cancelAnimationFrame(frame.current);
      window.clearTimeout(animationTimer.current);
      window.clearTimeout(shieldTimer.current);
    };
  }, [paint]);

  // Wheel: Ctrl/Cmd zooms around the cursor, plain wheel pans. Native listener so preventDefault works.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (event: WheelEvent) => {
      if (gesture.current) { event.preventDefault(); return; }
      event.preventDefault();
      if (worldRef.current) delete worldRef.current.dataset.animate;
      coverMotion(160);
      const rect = root.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
        transform.current = zoomAt(transform.current, event.clientX - rect.left, event.clientY - rect.top, Math.exp(-delta * 0.0018));
      } else {
        const t = transform.current;
        transform.current = { ...t, x: t.x - event.deltaX, y: t.y - event.deltaY };
      }
      schedule();
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [schedule, coverMotion]);

  // Space held turns the whole canvas into a pan surface, even above iframes.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code === "Space" && !event.repeat && !isEditable(event.target)) {
        event.preventDefault();
        space.current = true;
        refreshShield();
      } else if ((event.key === "Control" || event.key === "Meta") && !isEditable(event.target)) {
        zoomModifier.current = true;
        refreshShield();
      } else if (event.shiftKey && event.code === "Digit1" && !isEditable(event.target)) {
        fitAll();
      } else if (event.shiftKey && event.code === "Digit0" && !isEditable(event.target)) {
        resetZoom();
      }
    };
    const up = (event: KeyboardEvent) => {
      if (event.code === "Space") space.current = false;
      if (event.key === "Control" || event.key === "Meta") zoomModifier.current = event.ctrlKey || event.metaKey;
      refreshShield();
    };
    const blur = () => {
      space.current = false;
      zoomModifier.current = false;
      fileDrag.current = false;
      const g = gesture.current;
      if (g && rootRef.current?.hasPointerCapture(g.pointerId)) rootRef.current.releasePointerCapture(g.pointerId);
      refreshShield();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, [fitAll, resetZoom, refreshShield]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (gesture.current || !event.isPrimary) return;
    const target = event.target as HTMLElement;
    const pan = event.button === 1 || (event.button === 0 && (space.current || target === rootRef.current));
    if (pan) {
      event.preventDefault();
      gesture.current = { kind: "pan", pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: transform.current };
    } else if (event.button === 0 && layout === "canvas" && target.closest("[data-drag-handle]") && !target.closest("button, input, select, textarea, a, label")) {
      const el = target.closest<HTMLElement>("[data-canvas-item]");
      const item = el && itemsRef.current.find(entry => entry.id === el.dataset.canvasItem);
      if (!el || !item) return;
      event.preventDefault();
      gesture.current = {
        kind: "drag", pointerId: event.pointerId, id: item.id, el,
        startX: event.clientX, startY: event.clientY, itemX: item.x, itemY: item.y, x: item.x, y: item.y,
      };
      el.dataset.dragging = "1";
    } else {
      return;
    }
    if (worldRef.current) delete worldRef.current.dataset.animate;
    event.currentTarget.setPointerCapture(event.pointerId);
    refreshShield();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const dx = event.clientX - g.startX;
    const dy = event.clientY - g.startY;
    if (g.kind === "pan") {
      transform.current = { ...g.origin, x: g.origin.x + dx, y: g.origin.y + dy };
      schedule();
    } else {
      const zoom = transform.current.zoom;
      g.x = Math.round(g.itemX + dx / zoom);
      g.y = Math.round(g.itemY + dy / zoom);
      g.el.style.transform = `translate3d(${g.x}px, ${g.y}px, 0)`;
    }
  };

  const endGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    gesture.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    refreshShield();
    if (g.kind === "drag") {
      delete g.el.dataset.dragging;
      if (event.type !== "pointerup") g.el.style.transform = `translate3d(${g.itemX}px, ${g.itemY}px, 0)`;
      else if (g.x !== g.itemX || g.y !== g.itemY) onMoveEnd(g.id, g.x, g.y);
    }
  };

  return (
    <div
      ref={rootRef}
      className="stage-canvas"
      data-layout={layout}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endGesture}
      onPointerCancel={endGesture}
      onLostPointerCapture={endGesture}
      onAuxClick={event => event.button === 1 && event.preventDefault()}
      onDragOver={event => {
        if (onDropFiles && event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          fileDrag.current = true;
          refreshShield();
          event.currentTarget.dataset.dropping = "1";
        }
      }}
      onDragLeave={event => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        fileDrag.current = false;
        refreshShield();
        delete event.currentTarget.dataset.dropping;
      }}
      onDrop={event => {
        fileDrag.current = false;
        refreshShield();
        delete event.currentTarget.dataset.dropping;
        if (!onDropFiles || !event.dataTransfer.files.length) return;
        event.preventDefault();
        onDropFiles([...event.dataTransfer.files]);
      }}
    >
      <div ref={worldRef} className="stage-world">
        {items.map(item => (
          <div
            key={item.id}
            className="stage-item"
            data-canvas-item={item.id}
            style={{ transform: `translate3d(${item.x}px, ${item.y}px, 0)`, width: item.width }}
          >
            {renderItem(item.id)}
          </div>
        ))}
      </div>
      <div ref={shieldRef} className="stage-shield" data-mode="" aria-hidden="true" />
      {!items.length && empty && <div className="stage-canvas-empty">{empty}</div>}
      <div className="stage-hud" onPointerDown={event => event.stopPropagation()}>
        <button type="button" className="stage-icon-btn" onClick={() => zoomBy(1 / 1.25)} title="缩小" aria-label="缩小">
          <Minus size={14} />
        </button>
        <span ref={zoomLabelRef} className="stage-hud-zoom mono">100%</span>
        <button type="button" className="stage-icon-btn" onClick={() => zoomBy(1.25)} title="放大" aria-label="放大">
          <Plus size={14} />
        </button>
        <span className="stage-hud-sep" />
        <button type="button" className="stage-hud-btn" onClick={() => fitAll()} title="适配全部画板（Shift+1）">
          <Maximize size={13} />
          Fit All
        </button>
        <button type="button" className="stage-hud-btn" onClick={resetZoom} title="缩放重置为 100%（Shift+0）">
          <Scan size={13} />
          100%
        </button>
        <span className="stage-hud-hint">空格或中键拖拽平移，Ctrl+滚轮缩放</span>
      </div>
    </div>
  );
}
