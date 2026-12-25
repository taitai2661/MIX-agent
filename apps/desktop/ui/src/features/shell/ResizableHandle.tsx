import { useRef, useState, type PointerEvent, type KeyboardEvent } from "react";
import { cn } from "@/lib/cn";

interface ResizableHandleProps {
  value: number;
  min: number;
  max: number;
  /** Positive when dragging right grows the pane; negative for right-side panes. */
  direction?: 1 | -1;
  label: string;
  onChange: (value: number) => void;
  onCommit: (value: number) => void;
  /** Double-click reset (e.g. back to a 50% split). */
  onReset?: () => void;
  /** Overlay the handle on a pane edge instead of reserving flex space. */
  edge?: "left" | "right";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function ResizableHandle({
  value,
  min,
  max,
  direction = 1,
  label,
  onChange,
  onCommit,
  onReset,
  edge,
}: ResizableHandleProps) {
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{
    x: number;
    width: number;
    currentWidth: number;
    pointerId: number;
  } | null>(null);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      x: event.clientX,
      width: value,
      currentWidth: value,
      pointerId: event.pointerId,
    };
    setDragging(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const next = clamp(
      start.width + (event.clientX - start.x) * direction,
      min,
      max,
    );
    start.currentWidth = next;
    onChange(next);
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    onCommit(start.currentWidth);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const handled =
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "Home" ||
      event.key === "End";
    if (!handled) return;
    event.preventDefault();
    if (event.key === "Home") {
      onChange(min);
      onCommit(min);
      return;
    }
    if (event.key === "End") {
      onChange(max);
      onCommit(max);
      return;
    }
    const step = event.shiftKey ? 32 : 12;
    const signed = event.key === "ArrowRight" ? step : -step;
    const next = clamp(value + signed * direction, min, max);
    onChange(next);
    onCommit(next);
  };

  return (
    // `separator` is the APG role for a splitter: focusable, arrow-driven,
    // pointer-draggable. jsx-a11y's interaction tables classify it as
    // non-interactive, hence the targeted disables over restructuring.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      aria-valuetext={`${Math.round(value)}px`}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      data-dragging={dragging}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      className={cn(
        "group z-10 w-2.5 cursor-col-resize touch-none outline-none",
        edge
          ? `absolute inset-y-0 ${edge === "right" ? "right-0" : "left-0"}`
          : "relative shrink-0 -mx-0.5",
        "after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2",
        "after:bg-transparent after:transition-colors hover:after:bg-brand/50",
        "focus-visible:after:bg-brand focus-visible:after:w-0.5 data-[dragging=true]:after:bg-brand data-[dragging=true]:after:w-0.5",
      )}
    >
      {dragging && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 rounded-md border border-line bg-surface px-2 py-1 text-xs tabular-nums shadow-sm"
        >
          {Math.round(value)}px
        </span>
      )}
    </div>
  );
}
