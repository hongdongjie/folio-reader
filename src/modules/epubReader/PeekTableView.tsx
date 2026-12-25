import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BookOpen, LayoutList, Maximize2, Table2, X } from "lucide-react";
import {
  normalizeTargetBlockIds,
  splitHighlightRuns,
  type PeekTableCell,
  type PeekTableRow,
  type PeekTableSegment,
  type PeekTableViewMode,
} from "./peekTable";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function centerElementHorizontallyInScrollContainer(
  container: HTMLElement | null,
  target: HTMLElement | null,
): void {
  if (!container || !target) return;
  if (container.scrollWidth <= container.clientWidth) return;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const targetOffsetLeft = targetRect.left - containerRect.left + container.scrollLeft;
  const centeredScrollLeft = targetOffsetLeft - (container.clientWidth - targetRect.width) / 2;
  const maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth);
  container.scrollLeft = Math.max(0, Math.min(maxScrollLeft, centeredScrollLeft));
}

function centerElementBothAxes(container: HTMLElement | null, target: HTMLElement | null): void {
  if (!container || !target) return;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();

  if (container.scrollHeight > container.clientHeight) {
    const targetOffsetTop = targetRect.top - containerRect.top + container.scrollTop;
    const centeredTop = targetOffsetTop - (container.clientHeight - targetRect.height) / 2;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollTop = Math.max(0, Math.min(maxTop, centeredTop));
  }

  centerElementHorizontallyInScrollContainer(container, target);
}

function renderCellContent(
  cell: PeekTableCell | null,
  targetBlockIds: ReadonlySet<string>,
  highlightRef: React.MutableRefObject<HTMLElement | null> | null,
  renderQuote: (quote: string, keyPrefix: string) => React.ReactNode,
  keyPrefix: string,
): React.ReactNode {
  if (!cell) {
    return <span className="peek-cell-empty">—</span>;
  }

  return cell.paragraphs.map((para, pIdx) => {
    const runs = splitHighlightRuns(para, targetBlockIds);
    const inner = runs.map((run, rIdx) => {
      if (run.highlighted) {
        return (
          <mark
            key={`${run.blocks[0].id}-hl-${rIdx}`}
            ref={
              highlightRef
                ? (el) => {
                    if (el && !highlightRef.current) highlightRef.current = el;
                  }
                : undefined
            }
            className="cite-highlight"
          >
            {run.blocks.map((blk) => (
              <React.Fragment key={blk.id}>
                {renderQuote(blk.textQuote, `${keyPrefix}-${blk.id}`)}
              </React.Fragment>
            ))}
          </mark>
        );
      }
      return (
        <React.Fragment key={`${run.blocks[0].id}-plain-${rIdx}`}>
          {run.blocks.map((blk) => (
            <span key={blk.id}>{renderQuote(blk.textQuote, `${keyPrefix}-${blk.id}`)}</span>
          ))}
        </React.Fragment>
      );
    });

    if (cell.paragraphs.length === 1) {
      return <React.Fragment key={`${cell.cellXPath}-p${pIdx}`}>{inner}</React.Fragment>;
    }
    return (
      <div key={`${cell.cellXPath}-p${pIdx}`} className="peek-cell-para">
        {inner}
      </div>
    );
  });
}

function renderDataTableGrid({
  table,
  targetBlockIds,
  highlightRef,
  renderQuote,
  keyPrefix,
  wideLayout,
}: {
  table: PeekTableSegment;
  targetBlockIds: ReadonlySet<string>;
  highlightRef: React.MutableRefObject<HTMLElement | null> | null;
  renderQuote: (quote: string, keyPrefix: string) => React.ReactNode;
  keyPrefix: string;
  wideLayout: boolean;
}) {
  const isWide = wideLayout || table.columnCount >= 5;

  const renderCells = (row: PeekTableRow, forceTh: boolean) =>
    Array.from({ length: table.columnCount }, (_, colIdx) => {
      const cell = row.cells[colIdx] ?? null;
      const tier = table.columnWidthTiers[colIdx] ?? "medium";
      const useTh = forceTh || cell?.cellTag === "th";
      const cls = `peek-col-${tier}${cell?.containsTarget ? " is-hit-cell" : ""}`;
      const content = renderCellContent(
        cell,
        targetBlockIds,
        highlightRef,
        renderQuote,
        `${keyPrefix}-r${row.rowIndex}-c${colIdx}`,
      );
      if (useTh) {
        return (
          <th key={colIdx} scope={forceTh ? "col" : "row"} className={cls}>
            {content}
          </th>
        );
      }
      return (
        <td key={colIdx} className={cls}>
          {content}
        </td>
      );
    });

  return (
    <table className={`peek-table ${isWide ? "is-wide" : "is-compact"}`}>
      {table.headerRows.length > 0 && (
        <thead>
          {table.headerRows.map((hRow) => (
            <tr key={hRow.key} className={hRow.containsTarget ? "is-hit-row" : undefined}>
              {renderCells(hRow, true)}
            </tr>
          ))}
        </thead>
      )}
      <tbody>
        {table.bodyRows.map((bRow) => (
          <React.Fragment key={bRow.key}>
            {bRow.omittedRowsBefore > 0 && (
              <tr className="peek-table-omitted-row">
                <td colSpan={table.columnCount}>
                  已省略前 {bRow.omittedRowsBefore} 行
                </td>
              </tr>
            )}
            <tr className={bRow.containsTarget ? "is-hit-row" : undefined}>
              {renderCells(bRow, false)}
            </tr>
          </React.Fragment>
        ))}
      </tbody>
    </table>
  );
}

export interface PeekTableBlockProps {
  table: PeekTableSegment;
  targetBlockId?: string | null;
  targetBlockIds?: ReadonlySet<string>;
  highlightRef: React.MutableRefObject<HTMLElement | null>;
  viewMode: PeekTableViewMode;
  onChangeViewMode: (mode: PeekTableViewMode) => void;
  onExpand: () => void;
  renderQuote: (quote: string, keyPrefix: string) => React.ReactNode;
}

export function PeekTableBlock({
  table,
  targetBlockId = null,
  targetBlockIds,
  highlightRef,
  viewMode,
  onChangeViewMode,
  onExpand,
  renderQuote,
}: PeekTableBlockProps) {
  const resolvedTargetIds = targetBlockIds ?? normalizeTargetBlockIds(targetBlockId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollEdge, setScrollEdge] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });

  const canSwitchToCards = table.hasRealHeaders && table.bodyRows.length > 0;
  const effectiveMode: PeekTableViewMode = canSwitchToCards ? viewMode : "table";

  const updateScrollEdges = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollEdge((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (effectiveMode !== "table") return;
    const scroller = scrollRef.current;
    if (!scroller) return;

    const syncHorizontal = () => {
      if (table.containsTarget) {
        const mark = scroller.querySelector<HTMLElement>("mark.cite-highlight");
        if (mark) {
          centerElementHorizontallyInScrollContainer(scroller, mark);
        }
      }
      updateScrollEdges();
    };

    syncHorizontal();
    const raf = requestAnimationFrame(syncHorizontal);
    return () => cancelAnimationFrame(raf);
  }, [effectiveMode, table, targetBlockId, targetBlockIds, updateScrollEdges]);

  useEffect(() => {
    if (effectiveMode !== "table") return;
    const scroller = scrollRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => updateScrollEdges());
    ro.observe(scroller);
    return () => ro.disconnect();
  }, [effectiveMode, updateScrollEdges]);

  return (
    <section
      className={`peek-table-block ${table.containsTarget ? "has-hit" : ""}`}
      aria-label={`原文表格（${table.columnCount} 列）`}
    >
      <div className="peek-table-bar">
        <div className="peek-table-meta folio-tabular">
          <Table2 size={12.5} strokeWidth={1.9} />
          <span>表格 · {table.columnCount} 列</span>
        </div>

        <div className="peek-table-actions">
          {canSwitchToCards && (
            <div
              className="peek-table-mode-toggle"
              role="radiogroup"
              aria-label="表格展示模式"
            >
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === "cards"}
                className={effectiveMode === "cards" ? "active" : ""}
                title="按行键值卡片查看（适合多列宽表）"
                onClick={() => onChangeViewMode("cards")}
              >
                <LayoutList size={11} strokeWidth={2} />
                <span>卡片</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === "table"}
                className={effectiveMode === "table" ? "active" : ""}
                title="按二维表格查看（支持横向滚动）"
                onClick={() => onChangeViewMode("table")}
              >
                <Table2 size={11} strokeWidth={2} />
                <span>表格</span>
              </button>
            </div>
          )}

          <button
            type="button"
            className="peek-table-expand-btn"
            title="放大查看完整二维表格"
            aria-label="放大查看表格"
            onClick={onExpand}
          >
            <Maximize2 size={11.5} strokeWidth={2} />
            <span>放大</span>
          </button>
        </div>
      </div>

      {effectiveMode === "cards" ? (
        <div className="peek-table-cards">
          {table.bodyRows.map((row, rIdx) => {
            const rowNum = row.displayRowNumber ?? rIdx + 1;
            return (
              <React.Fragment key={row.key}>
                {row.omittedRowsBefore > 0 && (
                  <div className="peek-table-omitted" role="note">
                    <span>已省略前 {row.omittedRowsBefore} 行</span>
                  </div>
                )}
                <article
                  className={`peek-record-card ${row.containsTarget ? "is-hit-card" : ""}`}
                >
                  <div className="peek-record-head">
                    <span className="peek-record-index folio-tabular">第 {rowNum} 行</span>
                    {row.containsTarget && (
                      <span className="peek-record-hit-pill">命中引用</span>
                    )}
                  </div>
                  <dl className="peek-record-fields">
                    {Array.from({ length: table.columnCount }, (_, colIdx) => {
                      const cell = row.cells[colIdx] ?? null;
                      const headerText = table.headers[colIdx] ?? `列 ${colIdx + 1}`;
                      const headerCellHasTarget =
                        rIdx === 0 &&
                        table.headerRows.some(
                          (hRow) => hRow.cells[colIdx]?.containsTarget === true,
                        );
                      const isHitField = Boolean(cell?.containsTarget || headerCellHasTarget);
                      return (
                        <div
                          key={colIdx}
                          className={`peek-record-row ${isHitField ? "is-hit-field" : ""}`}
                        >
                          <dt className="peek-record-key">
                            {headerCellHasTarget ? (
                              <mark
                                ref={(el) => {
                                  if (el && !highlightRef.current) highlightRef.current = el;
                                }}
                                className="cite-highlight"
                              >
                                {renderQuote(headerText, `${row.key}-hk${colIdx}`)}
                              </mark>
                            ) : (
                              renderQuote(headerText, `${row.key}-k${colIdx}`)
                            )}
                          </dt>
                          <dd className="peek-record-val">
                            {renderCellContent(
                              cell,
                              resolvedTargetIds,
                              highlightRef,
                              renderQuote,
                              `${row.key}-v${colIdx}`,
                            )}
                          </dd>
                        </div>
                      );
                    })}
                  </dl>
                </article>
              </React.Fragment>
            );
          })}
        </div>
      ) : (
        <div
          className={`peek-table-scroll-frame${scrollEdge.left ? " can-scroll-left" : ""}${
            scrollEdge.right ? " can-scroll-right" : ""
          }`}
        >
          <div
            ref={scrollRef}
            className="peek-table-scroll"
            onScroll={updateScrollEdges}
          >
            {renderDataTableGrid({
              table,
              targetBlockIds: resolvedTargetIds,
              highlightRef,
              renderQuote,
              keyPrefix: table.key,
              wideLayout: false,
            })}
          </div>
        </div>
      )}
    </section>
  );
}

export interface PeekTableLightboxProps {
  table: PeekTableSegment;
  chapterTitle: string;
  targetBlockId?: string | null;
  targetBlockIds?: ReadonlySet<string>;
  fontSize: number;
  fontFamily: string;
  renderQuote: (quote: string, keyPrefix: string) => React.ReactNode;
  onOpenFullEpub?: () => void;
  onClose: () => void;
}

export function PeekTableLightbox({
  table,
  chapterTitle,
  targetBlockId = null,
  targetBlockIds,
  fontSize,
  fontFamily,
  renderQuote,
  onOpenFullEpub,
  onClose,
}: PeekTableLightboxProps) {
  const resolvedTargetIds = targetBlockIds ?? normalizeTargetBlockIds(targetBlockId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lightboxHighlightRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (
        (e.key === "Tab" || (e.key === "Process" && e.code === "Tab")) &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  useIsomorphicLayoutEffect(() => {
    const scroller = scrollRef.current;
    const mark =
      lightboxHighlightRef.current ??
      scroller?.querySelector<HTMLElement>("mark.cite-highlight") ??
      null;
    if (!scroller || !mark) return;
    centerElementBothAxes(scroller, mark);
    const raf = requestAnimationFrame(() => centerElementBothAxes(scroller, mark));
    return () => cancelAnimationFrame(raf);
  }, [table, targetBlockId, targetBlockIds]);

  const hasOmittedRows = table.bodyRows.some((r) => r.omittedRowsBefore > 0);
  const titleText = chapterTitle ? `原文表格 · ${chapterTitle}` : "原文表格";

  lightboxHighlightRef.current = null;

  const dialogNode = (
    <div
      className="peek-table-lightbox-mask"
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      onClick={onClose}
    >
      <div
        className="peek-table-lightbox-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="peek-table-lightbox-head">
          <div className="peek-table-lightbox-title-wrap">
            <Table2 size={14.5} strokeWidth={1.9} style={{ flexShrink: 0, color: "var(--savor-ink-2)" }} />
            <span className="folio-truncate peek-table-lightbox-title" title={titleText}>
              {titleText}
            </span>
            <span className="progress-pill folio-tabular">
              {table.columnCount} 列 · {table.bodyRows.length} 行
            </span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭表格放大视图"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <div
          ref={scrollRef}
          className="peek-table-lightbox-scroll folio-prose"
          style={{
            fontSize: `${Math.max(13, Math.min(18, fontSize - 1))}px`,
            fontFamily,
          }}
        >
          {renderDataTableGrid({
            table,
            targetBlockIds: resolvedTargetIds,
            highlightRef: lightboxHighlightRef,
            renderQuote,
            keyPrefix: `lb-${table.key}`,
            wideLayout: true,
          })}
        </div>

        <div className="peek-table-lightbox-foot">
          <span className="peek-table-lightbox-hint">
            {hasOmittedRows
              ? "当前展示引用附近的表格上下文 · 按 Esc 关闭"
              : "按 Esc 关闭"}
          </span>
          {onOpenFullEpub && (
            <button
              type="button"
              className="btn-tonal surface"
              onClick={() => {
                onClose();
                onOpenFullEpub();
              }}
            >
              <BookOpen size={12.5} />
              <span>展开完整原文</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    const portalTarget = document.querySelector(".folio-shell") ?? document.body;
    return createPortal(dialogNode, portalTarget);
  }
  return dialogNode;
}
