export interface KeyTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  repeat?: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target: KeyTargetLike | EventTarget | null;
  preventDefault: () => void;
}

export interface GlobalShortcutActions {
  openFindBar: () => void;
  dismissTopOverlay: () => boolean;
}

export const FIND_INPUT_DATA_ATTR = "data-folio-find-input";

export function isFindInputTarget(target: KeyTargetLike | EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as KeyTargetLike;
  return typeof el.getAttribute === "function" && el.getAttribute(FIND_INPUT_DATA_ATTR) === "true";
}

export function isEditableTarget(target: KeyTargetLike | EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as KeyTargetLike;
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === "function" && el.getAttribute("role") === "textbox") {
    return true;
  }
  if (typeof el.closest === "function" && Boolean(el.closest('[role="textbox"]'))) {
    return true;
  }
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export type CitationToggleShortcutAction = "toggle" | "suppress" | null;
export type CitationPeekCloseShortcutAction = "close" | "suppress" | null;

/**
 * Plain Tab shortcut to close the right-side Citation Peek panel when it is open:
 * - Active whenever Citation Peek is open and no higher-priority overlay (FindBar / Settings) blocks it.
 * - Yields to modifiers, IME composition, editable fields, or already-handled events.
 * - Suppresses auto-repeat so holding Tab closes the peek once without leaking to focus navigation
 *   or summary citation toggling.
 */
export function resolveCitationPeekCloseShortcut(
  event: KeyboardEventLike,
  ctx: { peekOpen: boolean; blockedByHigherOverlay: boolean },
): CitationPeekCloseShortcutAction {
  if (!ctx.peekOpen || ctx.blockedByHigherOverlay) return null;
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (isEditableTarget(event.target)) return null;

  const isTab = event.key === "Tab" || (event.key === "Process" && event.code === "Tab");
  if (!isTab) return null;

  return event.repeat ? "suppress" : "close";
}

/**
 * Scoped Tab shortcut for toggling inline citation badges on the summary screen
 * (works in both flow and single-card reading modes):
 * - Plain Tab (without Ctrl/Meta/Alt/Shift) toggles citations once per key press.
 * - Auto-repeat Tab events return "suppress" so callers still preventDefault()
 *   without flickering the switch or letting browser focus jump away.
 * - Yields when disabled, when a blocking overlay is open, during IME composition,
 *   or when focus is inside an editable control.
 */
export function resolveCitationToggleShortcut(
  event: KeyboardEventLike,
  ctx: { enabled: boolean; blockedByOverlay: boolean },
): CitationToggleShortcutAction {
  if (!ctx.enabled || ctx.blockedByOverlay) return null;
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (isEditableTarget(event.target)) return null;

  const isTab = event.key === "Tab" || (event.key === "Process" && event.code === "Tab");
  if (!isTab) return null;

  return event.repeat ? "suppress" : "toggle";
}

/**
 * Strictly enforces Folio's 2-shortcut contract:
 * 1. Ctrl/Cmd+F: opens or re-focuses the in-view Find Bar; yields when focus is inside
 *    another editable form field (<input>, <textarea>, <select>, contentEditable).
 * 2. Esc: dismisses the top-most overlay via layered order
 *    (Find -> Citation Peek -> Typo Popover -> Settings Modal -> AI Panel).
 * All other key combinations are ignored.
 */
export function handleGlobalKeyDown(
  event: KeyboardEventLike,
  actions: GlobalShortcutActions,
): boolean {
  const key = event.key;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === "f") {
    if (isEditableTarget(event.target) && !isFindInputTarget(event.target)) {
      return false;
    }
    event.preventDefault();
    actions.openFindBar();
    return true;
  }

  if (key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (actions.dismissTopOverlay()) {
      event.preventDefault();
      return true;
    }
    return false;
  }

  return false;
}
