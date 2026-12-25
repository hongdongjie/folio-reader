import { useEffect, useRef } from "react";

/**
 * Android back button priority stack:
 * Modal (300) > Popover/Overlay (250) > Bottom Sheet (200) > Inline Search (150) > Sub-Screen (100)
 * Bookshelf leaves stack empty so `window.__folioHandleBack()` returns `false`.
 */
export const BACK_PRIORITY = {
  SCREEN: 100,
  INLINE_SEARCH: 150,
  SHEET: 200,
  NESTED_SHEET: 240,
  POPOVER: 260,
  MODAL: 300,
} as const;

interface BackStackEntry {
  id: number;
  priority: number;
  handler: () => boolean | void;
}

let nextEntryId = 1;
const stack: BackStackEntry[] = [];

export function registerBackHandler(
  priority: number,
  handler: () => boolean | void,
): () => void {
  const id = nextEntryId++;
  stack.push({ id, priority, handler });
  return () => {
    const idx = stack.findIndex((entry) => entry.id === id);
    if (idx >= 0) {
      stack.splice(idx, 1);
    }
  };
}

export function dispatchBackAction(): boolean {
  if (stack.length === 0) return false;
  const ordered = [...stack].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.id - a.id;
  });

  for (const entry of ordered) {
    const handled = entry.handler();
    if (handled !== false) {
      return true;
    }
  }
  return false;
}

export function installGlobalBackHandler(): () => void {
  const fn = () => dispatchBackAction();
  window.__folioHandleBack = fn;
  return () => {
    if (window.__folioHandleBack === fn) {
      delete window.__folioHandleBack;
    }
  };
}

export function useBackHandler(
  priority: number,
  handler: () => boolean | void,
  active = true,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!active) return;
    return registerBackHandler(priority, () => handlerRef.current());
  }, [priority, active]);
}
