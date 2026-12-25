import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, ImagePlus, MessageSquare, RotateCw, Send, X } from "lucide-react";
import type { SummaryItem } from "@/contracts/domain";
import { MarkdownWithCitations, type CitationClickHandler, type SourceOrderMap } from "./citations";
import { makeCardDomId, type SummaryCardEntry } from "./cardDeck";
import type { LightboxImageInfo } from "./CardFigureTools";

export const DEFAULT_SUMMARY_PAGE_WIDTH = 610;
export const SUMMARY_CARD_WIDTH_BONUS = 320;
export const MIN_SUMMARY_CARD_WIDTH = 800;
export const MAX_SUMMARY_CARD_WIDTH = 1160;

/**
 * Single-card reading frame sits inside a spacious bordered card with SiYuan-flashcard-style
 * horizontal breathing room (~13-15% per side on wide viewports), while tracking the user's
 * typography pageWidth setting for the centered inner text column.
 */
export function resolveSummaryCardWidth(pageWidth?: number | null): number {
  const base =
    typeof pageWidth === "number" && Number.isFinite(pageWidth) && pageWidth > 0
      ? pageWidth
      : DEFAULT_SUMMARY_PAGE_WIDTH;
  return Math.min(
    MAX_SUMMARY_CARD_WIDTH,
    Math.max(MIN_SUMMARY_CARD_WIDTH, Math.round(base + SUMMARY_CARD_WIDTH_BONUS)),
  );
}

export type CardTransitionDirection = "next" | "prev" | "jump";

export interface SingleCardViewProps {
  bookId?: string;
  entry: SummaryCardEntry;
  showSummaryTitle: boolean;
  showTopicLabel: boolean;
  isChatActive: boolean;
  isFindFlashed: boolean;
  isRegenerating?: boolean;
  regenerateStartedAt?: number | null;
  regenerateError?: string | null;
  regenerateModelLabel?: string;
  transitionDirection?: CardTransitionDirection;
  chapterChanged?: boolean;
  onPrev: () => void;
  onNext: () => void;
  onJumpToItem: (itemId: string, chapterId: string) => void;
  onCopy: (item: SummaryItem) => void;
  onSendSiYuan: (item: SummaryItem) => void;
  onOpenFigurePicker?: (item: SummaryItem) => void;
  onRemoveFigure?: (item: SummaryItem, zipPath: string) => void;
  onImageClick?: (info: LightboxImageInfo) => void;
  onRegenerate?: (item: SummaryItem) => void;
  onRegenerateContextMenu?: (
    item: SummaryItem,
    event: React.MouseEvent<HTMLButtonElement>,
  ) => void;
  onDismissRegenerateError?: (item: SummaryItem) => void;
  onAskAi: (item: SummaryItem) => void;
  /** Hover `问 AI` on an EPUB figure inside this note */
  onAskImage?: (item: SummaryItem, figureEl: HTMLElement) => void;
  /** Hover `问 AI` on a display formula inside this note */
  onAskFormula?: (item: SummaryItem, formulaEl: HTMLElement) => void;
  sourceOrder?: SourceOrderMap;
  onCiteClick: CitationClickHandler;
}

function formatWaitDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

export function SingleCardView({
  bookId,
  entry,
  showSummaryTitle,
  showTopicLabel,
  isChatActive,
  isFindFlashed,
  isRegenerating = false,
  regenerateStartedAt = null,
  regenerateError = null,
  regenerateModelLabel,
  transitionDirection = "jump",
  chapterChanged = false,
  onPrev,
  onNext,
  onJumpToItem,
  onCopy,
  onSendSiYuan,
  onOpenFigurePicker,
  onRemoveFigure,
  onImageClick,
  onRegenerate,
  onRegenerateContextMenu,
  onDismissRegenerateError,
  onAskAi,
  onAskImage,
  onAskFormula,
  sourceOrder,
  onCiteClick,
}: SingleCardViewProps) {
  const { item, chapterIndex, chapterTitle, globalIndex, globalTotal, chapterItemIndex, chapterItemTotal, parentItem } =
    entry;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const bodyWrapRef = useRef<HTMLDivElement | null>(null);
  const [canScrollDown, setCanScrollDown] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!isRegenerating) {
      setElapsedSec(0);
      return;
    }
    const base = regenerateStartedAt ?? Date.now();
    const update = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isRegenerating, regenerateStartedAt]);

  const syncScrollFade = useCallback(() => {
    const el = contentRef.current;
    if (!el) return;
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
    const next = remaining > 4;
    setCanScrollDown((prev) => (prev === next ? prev : next));
  }, []);

  // Reset card scroll position when switching cards and re-check bottom overflow cue
  useEffect(() => {
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
    syncScrollFade();
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(syncScrollFade)
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [entry.cardKey, entry.item.body, showSummaryTitle, showTopicLabel, syncScrollFade]);

  useEffect(() => {
    const contentEl = contentRef.current;
    const bodyEl = bodyWrapRef.current;
    if (!contentEl) return;
    syncScrollFade();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(syncScrollFade);
      observer.observe(contentEl);
      if (bodyEl) observer.observe(bodyEl);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", syncScrollFade);
    return () => window.removeEventListener("resize", syncScrollFade);
  }, [entry.cardKey, syncScrollFade]);

  const isFirst = globalIndex <= 0;
  const isLast = globalIndex >= globalTotal - 1;
  const isLevel6 = item.level === 6;
  const HeadingTag = isLevel6 ? "h3" : "h2";
  const chatCount = item.chatCount ?? 0;
  const progressWidth = globalTotal > 0 ? ((globalIndex + 1) / globalTotal) * 100 : 0;

  const hasVisibleTopic = showTopicLabel && Boolean(item.topicLabel);
  const showMetaSection = showSummaryTitle || hasVisibleTopic;

  const surfaceClasses = [
    "summary-card-surface",
    isLevel6 ? "level-6" : "",
    isChatActive ? "chat-active" : "",
    isFindFlashed ? "find-flash" : "",
    isRegenerating ? "regenerating" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="summary-card-stage" data-summary-mode="card">
      <div className="summary-card-center">
        <article
          id={makeCardDomId(entry.chapterId, item.id)}
          data-chapter-id={entry.chapterId}
          data-card-id={item.id}
          data-level={item.level}
          className={surfaceClasses}
        >
          {/* Fixed Card Header: Chapter + Optional Level-6 Context + Always-Visible Subtle Actions */}
          <header className="summary-card-header">
            <div className="summary-card-crumb">
              <span
                key={`${entry.chapterId}-${chapterIndex}`}
                className={`summary-card-chapter folio-truncate ${chapterChanged ? "chapter-shifted" : ""}`}
                title={chapterTitle}
              >
                第 {chapterIndex} 章 · {chapterTitle}
              </span>

              {isLevel6 &&
                (showSummaryTitle && parentItem ? (
                  <>
                    <span className="summary-card-crumb-sep" aria-hidden="true">
                      /
                    </span>
                    <button
                      type="button"
                      className="summary-card-parent-btn folio-truncate"
                      title={`跳回所属母卡：${parentItem.title}`}
                      onClick={() => onJumpToItem(parentItem.id, parentItem.chapterId)}
                    >
                      {parentItem.title}
                    </button>
                  </>
                ) : (
                  <span className="summary-card-level-pill">子要点</span>
                ))}
            </div>

            <div className="summary-card-actions">
              <button
                type="button"
                className="icon-btn"
                title="复制笔记（自动回填思源）"
                aria-label="复制笔记"
                onClick={() => onCopy(item)}
              >
                <Copy size={14} strokeWidth={1.8} />
              </button>

              <button
                type="button"
                className="icon-btn"
                title="发送到思源笔记"
                aria-label="发送到思源笔记"
                onClick={() => onSendSiYuan(item)}
              >
                <Send size={14} strokeWidth={1.8} />
              </button>

              {onOpenFigurePicker && (
                <button
                  type="button"
                  className="icon-btn"
                  title="附上原书插图"
                  aria-label="附上原书插图"
                  onClick={() => onOpenFigurePicker(item)}
                >
                  <ImagePlus size={14} strokeWidth={1.8} />
                </button>
              )}

              {onRegenerate && (
                <button
                  type="button"
                  className={`icon-btn ${isRegenerating ? "active" : ""}`}
                  title={
                    isRegenerating
                      ? "正在重新生成此笔记（点击取消 · 右键切换模型与思考强度）"
                      : `一键重新生成此笔记（${regenerateModelLabel ? `${regenerateModelLabel} · ` : ""}右键选择模型与思考强度）`
                  }
                  aria-label={isRegenerating ? "取消重新生成笔记" : "一键重新生成笔记"}
                  aria-busy={isRegenerating || undefined}
                  aria-haspopup={onRegenerateContextMenu ? "dialog" : undefined}
                  onClick={() => onRegenerate(item)}
                  onContextMenu={(e) => {
                    if (!onRegenerateContextMenu) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onRegenerateContextMenu(item, e);
                  }}
                >
                  <RotateCw
                    size={14}
                    strokeWidth={1.8}
                    className={isRegenerating ? "folio-spin" : undefined}
                  />
                </button>
              )}

              <button
                type="button"
                className={`icon-btn ${isChatActive ? "active" : ""}`}
                title={chatCount > 0 ? `针对此笔记问 AI（${chatCount} 条对话）` : "针对此笔记问 AI"}
                aria-label="针对此笔记问 AI"
                onClick={() => onAskAi(item)}
              >
                <MessageSquare size={14} strokeWidth={1.8} />
              </button>
            </div>
          </header>

          {/* Internally Scrollable Card Content */}
          <div ref={contentRef} className="summary-card-content" onScroll={syncScrollFade}>
            <div
              ref={bodyWrapRef}
              key={entry.cardKey}
              data-transition-dir={transitionDirection}
              className="summary-card-body-wrap"
            >
              {isRegenerating && (
                <div className="note-regen-banner" role="status">
                  <span>
                    正在结合原文重新生成本条笔记…
                    {elapsedSec >= 5 ? `（已等待 ${formatWaitDuration(elapsedSec)}）` : ""}
                  </span>
                  {onRegenerate && (
                    <button
                      type="button"
                      className="note-regen-cancel-btn"
                      onClick={() => onRegenerate(item)}
                    >
                      取消
                    </button>
                  )}
                </div>
              )}
              {!isRegenerating && regenerateError && (
                <div className="note-regen-error" role="alert">
                  <span className="note-regen-error-text">重新生成失败：{regenerateError}</span>
                  <div className="note-regen-error-actions">
                    {onRegenerate && (
                      <button
                        type="button"
                        className="note-regen-retry-btn"
                        onClick={() => onRegenerate(item)}
                      >
                        重试
                      </button>
                    )}
                    {onDismissRegenerateError && (
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 20, height: 20 }}
                        aria-label="关闭错误提示"
                        title="关闭错误提示"
                        onClick={() => onDismissRegenerateError(item)}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>
              )}
              {showMetaSection && (
                <div className="summary-card-meta">
                  {hasVisibleTopic && <span className="topic-chip">{item.topicLabel}</span>}
                  {showSummaryTitle && (
                    <HeadingTag className="summary-card-title folio-heading">{item.title}</HeadingTag>
                  )}
                </div>
              )}

              <div className="note-body folio-prose">
                <MarkdownWithCitations
                  bookId={bookId ?? item.bookId}
                  body={item.body}
                  citations={item.citations}
                  sourceOrder={sourceOrder}
                  onCiteClick={onCiteClick}
                  onImageClick={onImageClick}
                  onAskImage={onAskImage ? (el) => onAskImage(item, el) : undefined}
                  onAskFormula={onAskFormula ? (el) => onAskFormula(item, el) : undefined}
                  onRemoveImage={
                    onRemoveFigure ? (zipPath) => onRemoveFigure(item, zipPath) : undefined
                  }
                />
              </div>
            </div>
          </div>

          <div
            className={`summary-card-scroll-fade ${canScrollDown ? "visible" : ""}`}
            aria-hidden="true"
          />
        </article>
      </div>

      {/* Fixed Bottom Navigation Footer */}
      <footer className="summary-card-footer" aria-label="单卡翻页控制">
        <div
          className="summary-card-progress-track"
          role="progressbar"
          aria-valuenow={globalIndex + 1}
          aria-valuemin={1}
          aria-valuemax={globalTotal}
          aria-label="全书单卡阅读进度"
        >
          <div className="summary-card-progress-fill" style={{ width: `${progressWidth}%` }} />
        </div>

        <div className="summary-card-nav-row">
          <button
            type="button"
            className="summary-card-nav-btn"
            disabled={isFirst}
            title="上一张 (A / ← / PageUp)"
            aria-label="上一张卡片"
            onClick={onPrev}
          >
            <ChevronLeft size={15} strokeWidth={1.9} />
            <span>上一张</span>
            <kbd className="summary-kbd" aria-hidden="true">
              A / ←
            </kbd>
          </button>

          <div className="summary-card-nav-meta folio-tabular">
            本章第 {chapterItemIndex + 1} / {chapterItemTotal} 张
          </div>

          <button
            type="button"
            className="summary-card-nav-btn"
            disabled={isLast}
            title="下一张 (D / → / PageDown)"
            aria-label="下一张卡片"
            onClick={onNext}
          >
            <span>下一张</span>
            <kbd className="summary-kbd" aria-hidden="true">
              D / →
            </kbd>
            <ChevronRight size={15} strokeWidth={1.9} />
          </button>
        </div>
      </footer>
    </div>
  );
}
