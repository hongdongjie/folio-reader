import React, { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Copy, Highlighter, Lightbulb, Quote, Sparkles } from "lucide-react";
import type { ChatAttachmentKind, ChatAttachmentOrigin } from "@/contracts/domain";
import {
  notifyToast,
  useFolioBus,
  type QuickAskRequest,
  type QuickAskTargetMode,
} from "@/components/folioUiBus";
import { useAppStore } from "@/stores/appStore";
import { renderKatexHtml } from "@/lib/mathRender";
import {
  copyTextToClipboard,
  DEFAULT_QUICK_ASK_PROMPTS,
  payloadToAttachments,
  type SelectionPayload,
} from "@/lib/selectionExtract";

// ---------------------------------------------------------------------------
// Pure helpers (unit tested without a DOM)
// ---------------------------------------------------------------------------

export interface QuickAskAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type QuickAskMode = "pill" | "expanded";

export interface QuickAskTargetLabels {
  append: string;
  new: string;
  appendTitle: string;
  newTitle: string;
}

export const QUICK_ASK_HIGHLIGHT_NAME = "folio-quick-ask-anchor";
export const QUICK_ASK_IGNORE_ATTR = "data-quick-ask-ignore";

export const QUICK_PROMPT_CHIPS: Record<ChatAttachmentKind, string[]> = {
  text: ["举个例子"],
  formula: ["拆解并推导此公式", "解释各符号含义"],
  image: ["解读这张图", "说明图中关键结论"],
  mixed: ["结合图文解释"],
};

const PILL_SIZE_ESTIMATE = { width: 236, height: 32 };
const BOX_SIZE_ESTIMATE = { width: 380, height: 118 };
const VIEWPORT_MARGIN = 8;

export function isSummaryOrigin(origin: ChatAttachmentOrigin): boolean {
  return origin === "summary_card" || origin === "summary_flow";
}

export function resolveQuickAskTargetLabels(
  origin: ChatAttachmentOrigin,
  opts: { aiPanelOpen: boolean; hasCard?: boolean },
): QuickAskTargetLabels {
  if (isSummaryOrigin(origin) || opts.hasCard) {
    return {
      append: "追加本卡对话",
      new: "新开对话",
      appendTitle: "点击切换为新开独立对话",
      newTitle: "点击切换为追加本卡对话",
    };
  }
  const append = opts.aiPanelOpen ? "追加当前对话" : "章节对话";
  return {
    append,
    new: "新开对话",
    appendTitle: "点击切换为新开独立对话",
    newTitle: `点击切换为${append}`,
  };
}

export interface QuickAskState {
  mode: QuickAskMode;
  targetMode: QuickAskTargetMode;
  question: string;
}

export type QuickAskAction =
  | { type: "expand" }
  | { type: "toggleTarget" }
  | { type: "setQuestion"; value: string };

export function createQuickAskState(
  mode: QuickAskMode = "pill",
  targetMode: QuickAskTargetMode = "append",
): QuickAskState {
  return { mode, targetMode, question: "" };
}

export function quickAskReducer(state: QuickAskState, action: QuickAskAction): QuickAskState {
  switch (action.type) {
    case "expand":
      return state.mode === "expanded" ? state : { ...state, mode: "expanded" };
    case "toggleTarget":
      return { ...state, targetMode: state.targetMode === "append" ? "new" : "append" };
    case "setQuestion":
      return { ...state, question: action.value };
    default:
      return state;
  }
}

export type QuickAskKeyAction = "submit" | "newline" | "dismiss" | null;

export function resolveQuickAskKeyAction(event: {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): QuickAskKeyAction {
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.key === "Escape") return "dismiss";
  if (event.key === "Enter") return event.shiftKey ? "newline" : "submit";
  return null;
}

export function resolveQuickAskQuestion(kind: ChatAttachmentKind, question: string): string {
  return question.trim() || DEFAULT_QUICK_ASK_PROMPTS[kind];
}

export function computeQuickAskPosition(
  anchor: QuickAskAnchorRect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 8,
): { left: number; top: number; placement: "above" | "below" } {
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - size.width - VIEWPORT_MARGIN);
  const centerX = (anchor.left + anchor.right) / 2;
  const left = Math.round(Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, centerX - size.width / 2)));

  const aboveTop = anchor.top - gap - size.height;
  if (aboveTop >= VIEWPORT_MARGIN) {
    return { left, top: Math.round(aboveTop), placement: "above" };
  }
  const maxTop = Math.max(VIEWPORT_MARGIN, viewport.height - size.height - VIEWPORT_MARGIN);
  const belowTop = Math.min(maxTop, anchor.bottom + gap);
  return { left, top: Math.round(Math.max(VIEWPORT_MARGIN, belowTop)), placement: "below" };
}

export interface QuickAskSubmitContext {
  bookId: string;
  origin: ChatAttachmentOrigin;
  chapterId?: string;
  cardItemId?: string;
  cardTitle?: string;
}

export async function buildQuickAskRequest(
  payload: SelectionPayload,
  input: { question: string; targetMode: QuickAskTargetMode },
  autoSend: boolean,
  ctx: QuickAskSubmitContext,
): Promise<Omit<QuickAskRequest, "nonce"> | null> {
  const attachments = await payloadToAttachments(payload, {
    origin: ctx.origin,
    chapterId: ctx.chapterId,
    cardItemId: ctx.cardItemId,
  });
  if (attachments.length === 0) return null;
  return {
    bookId: ctx.bookId,
    question: autoSend ? resolveQuickAskQuestion(payload.kind, input.question) : input.question.trim(),
    attachments,
    autoSend,
    targetMode: input.targetMode,
    chapterId: ctx.chapterId || undefined,
    cardItemId: ctx.cardItemId || undefined,
    cardTitle: ctx.cardTitle || undefined,
  };
}

export function dispatchQuickAskRequest(req: Omit<QuickAskRequest, "nonce">): void {
  const app = useAppStore.getState();
  const preferActiveSession =
    req.preferActiveSession !== undefined ? req.preferActiveSession : app.aiPanelOpen;
  useFolioBus.getState().requestQuickAsk({ ...req, preferActiveSession });
  app.setAiPanelOpen(true);
}

export function shortenPreview(text: string, max = 28): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// ---------------------------------------------------------------------------
// DOM helpers shared by the 5 reading surfaces
// ---------------------------------------------------------------------------

const INTERACTIVE_SELECTOR =
  "button, a, input, textarea, select, label, [contenteditable='true'], .cite-btn, [data-quick-ask-ignore]";

export function isQuickAskInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as Element | null;
  if (!el || typeof (el as Element).closest !== "function") return false;
  return Boolean(el.closest(INTERACTIVE_SELECTOR));
}

export function toAnchorRect(rect: { left: number; top: number; right: number; bottom: number }): QuickAskAnchorRect {
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

export function pointAnchorRect(x: number, y: number): QuickAskAnchorRect {
  return { left: x, top: y, right: x, bottom: y };
}

/** Offsets a rect measured inside an iframe document into main viewport coordinates. */
export function offsetAnchorRect(
  rect: QuickAskAnchorRect,
  frameRect: { left: number; top: number } | null | undefined,
): QuickAskAnchorRect {
  if (!frameRect) return rect;
  return {
    left: rect.left + frameRect.left,
    right: rect.right + frameRect.left,
    top: rect.top + frameRect.top,
    bottom: rect.bottom + frameRect.top,
  };
}

export function getRangeAnchorRect(range: Range | null | undefined): QuickAskAnchorRect | null {
  if (!range) return null;
  try {
    const rect = range.getBoundingClientRect();
    if (rect && (rect.width > 0 || rect.height > 0)) return toAnchorRect(rect);
    const rects = range.getClientRects();
    const last = rects.length > 0 ? rects[rects.length - 1] : null;
    return last ? toAnchorRect(last) : null;
  } catch {
    return null;
  }
}

export function viewportCenterAnchor(): QuickAskAnchorRect {
  const w = typeof window !== "undefined" ? window.innerWidth : 1024;
  const h = typeof window !== "undefined" ? window.innerHeight : 768;
  return pointAnchorRect(w / 2, h * 0.42);
}

type HighlightRegistry = { set: (n: string, v: unknown) => void; get: (n: string) => unknown; delete: (n: string) => void };
type HighlightWindow = {
  CSS?: { highlights?: HighlightRegistry };
  Highlight?: new (...ranges: Range[]) => unknown;
};

function ensureIframeHighlightStyle(doc: Document): void {
  const id = "folio-quick-ask-highlight-style";
  if (doc.getElementById(id)) return;
  const style = doc.createElement("style");
  style.id = id;
  style.textContent = `::highlight(${QUICK_ASK_HIGHLIGHT_NAME}) { background-color: rgba(94, 130, 83, 0.22); }`;
  (doc.head ?? doc.documentElement).appendChild(style);
}

/**
 * Keeps a soft sage tint on the saved selection range while the quick-ask input owns focus
 * (native selection painting disappears). Safe no-op on JSDOM / browsers without CSS highlights.
 */
export function applyQuickAskAnchorHighlight(range: Range | null | undefined): () => void {
  if (!range) return () => {};
  try {
    const doc = range.startContainer?.ownerDocument ?? null;
    const win = (doc?.defaultView ?? null) as unknown as HighlightWindow | null;
    const registry = win?.CSS?.highlights;
    const HighlightCtor = win?.Highlight;
    if (!doc || !registry || typeof HighlightCtor !== "function") return () => {};
    if (typeof document !== "undefined" && doc !== document) ensureIframeHighlightStyle(doc);
    const hl = new HighlightCtor(range.cloneRange());
    registry.set(QUICK_ASK_HIGHLIGHT_NAME, hl);
    return () => {
      try {
        if (registry.get(QUICK_ASK_HIGHLIGHT_NAME) === hl) registry.delete(QUICK_ASK_HIGHLIGHT_NAME);
      } catch {
        // ignore
      }
    };
  } catch {
    return () => {};
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export interface QuickAskOpenState {
  key: number;
  payload: SelectionPayload;
  anchorRect: QuickAskAnchorRect;
  initialMode: QuickAskMode;
  context: QuickAskSubmitContext;
  anchorRange?: Range | null;
}

export interface QuickAskOverlayProps {
  payload: SelectionPayload;
  anchorRect: QuickAskAnchorRect;
  context: QuickAskSubmitContext;
  initialMode?: QuickAskMode;
  defaultTargetMode?: QuickAskTargetMode;
  targetLabels: QuickAskTargetLabels;
  anchorRange?: Range | null;
  onHighlight?: () => void;
  onClose: () => void;
  onModeChange?: (mode: QuickAskMode) => void;
}

function PreviewBlock({ payload }: { payload: SelectionPayload }) {
  if (payload.kind === "formula") {
    const html = payload.latex ? renderKatexHtml(payload.latex, false) : "";
    return (
      <span className="quick-ask-preview formula" title={payload.latex}>
        {html ? (
          <span className="quick-ask-formula-mini" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code className="folio-math-fallback">{`$${shortenPreview(payload.latex ?? "", 36)}$`}</code>
        )}
      </span>
    );
  }
  if (payload.kind === "image") {
    const extra = payload.images.length - 1;
    return (
      <span className="quick-ask-preview image" title={payload.imageCaption || "原书插图"}>
        {payload.previewSrc ? (
          <img className="quick-ask-thumb" src={payload.previewSrc} alt="" />
        ) : (
          <span className="quick-ask-thumb placeholder" aria-hidden="true" />
        )}
        <span className="folio-truncate">{payload.imageCaption || "原书插图"}</span>
        {extra > 0 && <span className="quick-ask-badge">+ {extra} 张图</span>}
      </span>
    );
  }
  return (
    <span className="quick-ask-preview text" title={payload.text}>
      <span className="folio-truncate">「{shortenPreview(payload.text, 28)}」</span>
      {payload.kind === "mixed" && payload.images.length > 0 && (
        <span className="quick-ask-badge">+ {payload.images.length} 张图</span>
      )}
    </span>
  );
}

function portalize(node: React.ReactElement): React.ReactElement {
  if (typeof document === "undefined" || !document.body) return node;
  return createPortal(node, document.body) as unknown as React.ReactElement;
}

export function QuickAskOverlay({
  payload,
  anchorRect,
  context,
  initialMode = "pill",
  defaultTargetMode = "append",
  targetLabels,
  anchorRange = null,
  onHighlight,
  onClose,
  onModeChange,
}: QuickAskOverlayProps) {
  const [state, dispatch] = useReducer(
    quickAskReducer,
    undefined,
    () => createQuickAskState(initialMode, defaultTargetMode),
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const modeRef = useRef(state.mode);
  modeRef.current = state.mode;

  const [pos, setPos] = useState(() =>
    computeQuickAskPosition(
      anchorRect,
      initialMode === "pill" ? PILL_SIZE_ESTIMATE : BOX_SIZE_ESTIMATE,
      {
        width: typeof window !== "undefined" ? window.innerWidth : 1280,
        height: typeof window !== "undefined" ? window.innerHeight : 800,
      },
    ),
  );

  const close = useCallback(() => {
    onCloseRef.current();
  }, []);

  // Measure real size and keep the overlay clamped inside the viewport
  const reposition = useCallback(() => {
    const el = rootRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const size =
      rect.width > 0 && rect.height > 0
        ? { width: rect.width, height: rect.height }
        : modeRef.current === "pill"
          ? PILL_SIZE_ESTIMATE
          : BOX_SIZE_ESTIMATE;
    const next = computeQuickAskPosition(anchorRect, size, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    setPos((prev) =>
      prev.left === next.left && prev.top === next.top && prev.placement === next.placement ? prev : next,
    );
  }, [anchorRect]);

  const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
  useIsoLayoutEffect(() => {
    reposition();
  }, [reposition, state.mode, state.question]);

  useEffect(() => {
    onModeChange?.(state.mode);
  }, [state.mode, onModeChange]);

  // Register as the top-most Escape layer and block summary single-key shortcuts
  useEffect(() => {
    const dismiss = () => onCloseRef.current();
    useAppStore.getState().setQuickAskDismiss(dismiss);
    return () => {
      if (useAppStore.getState().quickAskDismiss === dismiss) {
        useAppStore.getState().setQuickAskDismiss(null);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    };
    const onPointerDown = (e: MouseEvent) => {
      const root = rootRef.current;
      if (root && e.target instanceof Node && root.contains(e.target)) return;
      close();
    };
    const onScroll = (e: Event) => {
      const root = rootRef.current;
      if (root && e.target instanceof Node && root.contains(e.target)) return;
      if (modeRef.current === "pill") close();
      else reposition();
    };
    const onResize = () => reposition();
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [close, reposition]);

  // Focus input & paint the soft selection tint while the expanded box owns focus
  useEffect(() => {
    if (state.mode !== "expanded") return;
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
        : null;
    const cleanupHighlight = applyQuickAskAnchorHighlight(anchorRange);
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      cleanupHighlight();
    };
  }, [state.mode, anchorRange]);

  const submit = useCallback(
    (autoSend: boolean, questionOverride?: string) => {
      const question = questionOverride ?? state.question;
      const targetMode = state.targetMode;
      close();
      void buildQuickAskRequest(payload, { question, targetMode }, autoSend, context)
        .then((req) => {
          if (!req) {
            notifyToast("无法读取所选内容，请重新选择后再试");
            return;
          }
          dispatchQuickAskRequest(req);
          if (!autoSend) notifyToast("已引用到右侧输入框");
        })
        .catch((err) => notifyToast(`准备提问内容失败：${String(err)}`));
    },
    [close, context, payload, state.question, state.targetMode],
  );

  const handleCopy = async () => {
    const text = payload.copyText || payload.text;
    const ok = await copyTextToClipboard(text);
    notifyToast(
      ok
        ? payload.kind === "formula"
          ? "已复制 LaTeX 公式"
          : "已复制选中内容"
        : "复制失败，请重试",
    );
    close();
  };

  const autoGrow = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 66)}px`;
  };

  const style: React.CSSProperties = { left: pos.left, top: pos.top };
  const chips = QUICK_PROMPT_CHIPS[payload.kind] ?? QUICK_PROMPT_CHIPS.text;
  const canCopy = payload.kind !== "image" || Boolean(payload.copyText || payload.text);
  const canHighlight = Boolean(onHighlight) && (payload.kind === "text" || payload.kind === "mixed");

  if (state.mode === "pill") {
    return portalize(
      <div
        ref={rootRef}
        className={`quick-ask-overlay quick-ask-pill placement-${pos.placement}`}
        style={style}
        role="toolbar"
        aria-label="划词快捷操作"
        data-quick-ask-ignore="true"
        onMouseDown={(e) => e.preventDefault()}
        onMouseUp={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <button
          type="button"
          className="quick-ask-pill-btn primary"
          title="就所选内容快速提问"
          onClick={() => dispatch({ type: "expand" })}
        >
          <Sparkles size={13} strokeWidth={1.9} />
          <span>问 AI</span>
        </button>
        <span className="quick-ask-pill-sep" aria-hidden="true" />
        <button
          type="button"
          className="quick-ask-pill-btn"
          title="直接让 AI 解释所选内容"
          onClick={() => submit(true, DEFAULT_QUICK_ASK_PROMPTS[payload.kind])}
        >
          <Lightbulb size={13} strokeWidth={1.9} />
          <span>解释</span>
        </button>
        {canCopy && (
          <>
            <span className="quick-ask-pill-sep" aria-hidden="true" />
            <button
              type="button"
              className="quick-ask-pill-btn"
              title={payload.kind === "formula" ? "复制 LaTeX 源码" : "复制选中内容（公式保留 LaTeX）"}
              onClick={() => void handleCopy()}
            >
              <Copy size={13} strokeWidth={1.9} />
              <span>{payload.kind === "formula" ? "复制 LaTeX" : "复制"}</span>
            </button>
          </>
        )}
        {canHighlight && (
          <>
            <span className="quick-ask-pill-sep" aria-hidden="true" />
            <button
              type="button"
              className="quick-ask-pill-btn"
              title="添加轻量高亮"
              onClick={() => {
                onHighlight?.();
              }}
            >
              <Highlighter size={13} strokeWidth={1.9} />
              <span>高亮</span>
            </button>
          </>
        )}
      </div>
    );
  }

  const targetLabel = state.targetMode === "append" ? targetLabels.append : targetLabels.new;
  const targetTitle = state.targetMode === "append" ? targetLabels.appendTitle : targetLabels.newTitle;

  return portalize(
    <div
      ref={rootRef}
      className={`quick-ask-overlay quick-ask-box placement-${pos.placement}`}
      style={style}
      role="dialog"
      aria-label="快速提问"
      data-quick-ask-ignore="true"
      onMouseUp={(e) => e.stopPropagation()}
    >
      <div className="quick-ask-head">
        <PreviewBlock payload={payload} />
        <button
          type="button"
          className={`quick-ask-target ${state.targetMode}`}
          title={targetTitle}
          aria-label={`提问目标：${targetLabel}（${targetTitle}）`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => dispatch({ type: "toggleTarget" })}
        >
          {targetLabel}
        </button>
      </div>

      <div className="quick-ask-input-row">
        <textarea
          ref={inputRef}
          className="quick-ask-input"
          rows={1}
          value={state.question}
          placeholder="输入问题，Enter 直接提问…"
          aria-label="快速提问输入框"
          onChange={(e) => {
            dispatch({ type: "setQuestion", value: e.target.value });
            autoGrow(e.target);
          }}
          onKeyDown={(e) => {
            const action = resolveQuickAskKeyAction({
              key: e.key,
              shiftKey: e.shiftKey,
              isComposing: e.nativeEvent.isComposing,
              keyCode: e.keyCode,
            });
            if (action === "submit") {
              e.preventDefault();
              submit(true);
            } else if (action === "dismiss") {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
            // Never let Tab / A / D / arrows reach summary shortcuts while typing
            e.stopPropagation();
          }}
        />
        <button
          type="button"
          className="quick-ask-icon-btn"
          title="仅引用到右侧输入框，不立即发送"
          aria-label="引用到右侧"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => submit(false)}
        >
          <Quote size={14} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          className="quick-ask-send"
          title="发送提问 (Enter)"
          aria-label="发送提问"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => submit(true)}
        >
          <ArrowUp size={14} strokeWidth={2.2} />
        </button>
      </div>

      {!state.question.trim() && chips.length > 0 && (
        <div className="quick-ask-chips" role="group" aria-label="快捷提问">
          {chips.map((chip) => (
            <button
              key={chip}
              type="button"
              className="quick-ask-chip"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => submit(true, chip)}
            >
              {chip}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
