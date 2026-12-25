import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { BACK_PRIORITY, useBackHandler } from "./backStack";

const SHEET_DISMISS_DISTANCE_PX = 84;
const SHEET_FAST_FLICK_MS = 240;
const SHEET_FAST_FLICK_DISTANCE_PX = 44;

export interface BottomSheetProps {
  open: boolean;
  title?: string;
  headerLeft?: ReactNode;
  headerRight?: ReactNode;
  height?: string;
  maxHeight?: string;
  zIndex?: number;
  backPriority?: number;
  ariaLabel?: string;
  bodyClassName?: string;
  rawBody?: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function BottomSheet({
  open,
  title,
  headerLeft,
  headerRight,
  height,
  maxHeight = "85dvh",
  zIndex = 60,
  backPriority = BACK_PRIORITY.SHEET,
  ariaLabel,
  bodyClassName = "",
  rawBody = false,
  onClose,
  children,
}: BottomSheetProps) {
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ startY: number; startTime: number } | null>(null);

  useEffect(() => {
    if (!open) {
      setDragY(0);
      setDragging(false);
      dragRef.current = null;
    }
  }, [open]);

  useBackHandler(backPriority, () => {
    onClose();
    return true;
  }, open);

  if (!open) return null;

  const handleDragStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const target = e.target as Element | null;
    if (target?.closest("button, input, select, textarea, a")) return;
    dragRef.current = {
      startY: e.touches[0].clientY,
      startTime: Date.now(),
    };
    setDragging(true);
  };

  const handleDragMove = (e: React.TouchEvent) => {
    const st = dragRef.current;
    if (!st || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - st.startY;
    setDragY(dy > 0 ? dy : 0);
  };

  const handleDragEnd = (e: React.TouchEvent) => {
    const st = dragRef.current;
    dragRef.current = null;
    setDragging(false);
    if (!st) {
      setDragY(0);
      return;
    }
    const endY = e.changedTouches[0]?.clientY ?? st.startY + dragY;
    const dy = Math.max(0, endY - st.startY);
    const dt = Date.now() - st.startTime;
    const shouldClose =
      dy >= SHEET_DISMISS_DISTANCE_PX ||
      (dt < SHEET_FAST_FLICK_MS && dy >= SHEET_FAST_FLICK_DISTANCE_PX);
    setDragY(0);
    if (shouldClose) {
      onClose();
    }
  };

  return (
    <div
      className="m-sheet-backdrop"
      style={{ zIndex }}
      onClick={onClose}
      role="presentation"
    >
      <section
        className="m-sheet"
        style={{
          height,
          maxHeight,
          transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
          transition: dragging ? "none" : "transform 200ms var(--folio-ease-out-strong)",
        }}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel || title || "底部抽屉"}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="m-sheet-drag-zone"
          onTouchStart={handleDragStart}
          onTouchMove={handleDragMove}
          onTouchEnd={handleDragEnd}
          onTouchCancel={handleDragEnd}
        >
          <div className="m-sheet-handle-row" aria-hidden="true">
            <div className="m-sheet-handle" />
          </div>

          {(title || headerLeft || headerRight) && (
            <header className="m-sheet-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                {headerLeft}
                {title && <div className="m-sheet-title folio-truncate">{title}</div>}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                {headerRight}
                <button
                  type="button"
                  className="m-icon-btn"
                  aria-label="关闭"
                  onClick={onClose}
                >
                  <X size={20} strokeWidth={1.9} />
                </button>
              </div>
            </header>
          )}
        </div>

        {rawBody ? (
          children
        ) : (
          <div className={`m-sheet-body ${bodyClassName}`}>{children}</div>
        )}
      </section>
    </div>
  );
}
