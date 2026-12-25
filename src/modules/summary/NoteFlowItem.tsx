import type React from "react";
import { useEffect, useState } from "react";
import { Copy, ImagePlus, MessageSquare, RotateCw, Send, X } from "lucide-react";
import type { SummaryItem } from "@/contracts/domain";
import { makeNoteDomId } from "./cardDeck";
import { MarkdownWithCitations, type CitationClickHandler, type SourceOrderMap } from "./citations";
import type { LightboxImageInfo } from "./CardFigureTools";

export interface NoteFlowItemProps {
  bookId?: string;
  item: SummaryItem;
  hasSubordinate: boolean;
  isChatActive: boolean;
  isFindFlashed: boolean;
  isRegenerating?: boolean;
  regenerateStartedAt?: number | null;
  regenerateError?: string | null;
  regenerateModelLabel?: string;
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

/**
 * Strictly frameless atomic note item in continuous reading flow:
 * - ZERO card boxes, ZERO outer card borders, ZERO tinted card backgrounds.
 * - Level 5 separated by vertical padding + subtle 1px horizontal divider.
 * - Level 6 subordinate notes indented 16px with subtle 2px left rule only.
 * - Title order (below vs above) and topicLabel visibility controlled via shell data-attrs.
 */
export function NoteFlowItem({
  bookId,
  item,
  hasSubordinate,
  isChatActive,
  isFindFlashed,
  isRegenerating = false,
  regenerateStartedAt = null,
  regenerateError = null,
  regenerateModelLabel,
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
}: NoteFlowItemProps) {
  const isLevel6 = item.level === 6;
  const HeadingTag = isLevel6 ? "h3" : "h2";
  const chatCount = item.chatCount ?? 0;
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

  const classes = [
    "note-flow-item",
    isLevel6 ? "level-6" : "",
    hasSubordinate ? "has-sub" : "",
    isChatActive ? "chat-active" : "",
    isFindFlashed ? "find-flash" : "",
    isRegenerating ? "regenerating" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <section
      id={makeNoteDomId(item.chapterId, item.id)}
      data-chapter-id={item.chapterId}
      data-note-id={item.id}
      data-level={item.level}
      data-has-topic={item.topicLabel ? "true" : "false"}
      aria-busy={isRegenerating || undefined}
      className={classes}
    >
      <div className="note-meta-bar">
        <div className="note-meta-left">
          {item.topicLabel && <span className="topic-chip">{item.topicLabel}</span>}
          <HeadingTag className="note-title folio-heading">{item.title}</HeadingTag>
          {isRegenerating && (
            <span className="note-regen-pill folio-tabular" role="status">
              {elapsedSec >= 5 ? `正在重新生成… ${elapsedSec}s` : "正在重新生成…"}
            </span>
          )}
        </div>

        <div className="note-actions">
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
      </div>

      <div className="note-body folio-prose">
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
        <MarkdownWithCitations
          bookId={bookId ?? item.bookId}
          body={item.body}
          citations={item.citations}
          sourceOrder={sourceOrder}
          onCiteClick={onCiteClick}
          onImageClick={onImageClick}
          onAskImage={onAskImage ? (el) => onAskImage(item, el) : undefined}
          onAskFormula={onAskFormula ? (el) => onAskFormula(item, el) : undefined}
          onRemoveImage={onRemoveFigure ? (zipPath) => onRemoveFigure(item, zipPath) : undefined}
        />
      </div>
    </section>
  );
}
