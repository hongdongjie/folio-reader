import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Minus, Plus, X } from "lucide-react";
import type { BookFigure, TypographySettings } from "@/contracts/domain";
import type { CitationPeekPayload } from "@/contracts/ipc";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";
import { useAppStore } from "@/stores/appStore";
import { useFolioBus } from "@/components/folioUiBus";
import { PREVIEW_PEEKS } from "@/components/previewData";
import { splitTextWithMath } from "@/lib/mathRender";
import {
  buildImagePayload,
  extractSelectionPayload,
  extractTargetPayload,
  type SelectionPayload,
} from "@/lib/selectionExtract";
import {
  QuickAskOverlay,
  getRangeAnchorRect,
  isQuickAskInteractiveTarget,
  resolveQuickAskTargetLabels,
  toAnchorRect,
  viewportCenterAnchor,
  type QuickAskAnchorRect,
  type QuickAskMode,
  type QuickAskOpenState,
} from "@/components/QuickAskOverlay";
import { EpubCardFigure, renderFormulaNode, type AskFormulaHandler } from "@/modules/summary/citations";
import { CardFigureLightbox, type LightboxImageInfo } from "@/modules/summary/CardFigureTools";
import {
  groupPeekSegments,
  splitHighlightRuns,
  type PeekTableSegment,
  type PeekTableViewMode,
} from "./peekTable";
import { PeekTableBlock, PeekTableLightbox } from "./PeekTableView";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export const DEFAULT_CITATION_PEEK_RADIUS = 25;
export const MIN_CITATION_FONT_SIZE = 12;
export const MAX_CITATION_FONT_SIZE = 24;
export const DEFAULT_CITATION_FONT_SIZE = 16;

export type CitationPeekLayoutMode = "floating-right" | "docked-right" | "overlay-right";

export interface CitationPeekLayoutResult {
  mode: CitationPeekLayoutMode;
  width?: number;
}

export const MIN_FLOATING_PEEK_WIDTH = 340;
export const MAX_AUTO_FLOATING_PEEK_WIDTH = 620;
export const FLOATING_PEEK_CARD_GAP = 16;
export const FLOATING_PEEK_RIGHT_INSET = 10;

/**
 * Decide whether the desktop right-side Citation Peek pane should float cleanly inside
 * the empty right margin (keeping the centered summary card completely stationary)
 * or fall back to docked side-by-side flex layout on smaller screens/windows so the
 * card is never obscured.
 */
export function resolveCitationPeekLayout(params: {
  workspaceWidth: number;
  tocOpen?: boolean;
  cardMaxWidth?: number;
  aiPanelOpen?: boolean;
  allowFloating?: boolean;
  customWidth?: number | null;
}): CitationPeekLayoutResult {
  const customWidth =
    typeof params.customWidth === "number" && Number.isFinite(params.customWidth)
      ? Math.round(params.customWidth)
      : null;

  if (params.aiPanelOpen) {
    return { mode: "overlay-right", width: customWidth ?? undefined };
  }

  if (!params.allowFloating) {
    return { mode: "docked-right", width: customWidth ?? undefined };
  }

  const workspaceWidth = Number.isFinite(params.workspaceWidth) ? params.workspaceWidth : 0;
  if (workspaceWidth <= 0) {
    return { mode: "docked-right", width: customWidth ?? undefined };
  }

  // .workspace always contains .toc-rail (0px closed / 214px open) + 8px flex gap
  const tocAllowance = params.tocOpen ? 222 : 8;
  const unsplitDocPaneWidth = Math.max(0, workspaceWidth - tocAllowance);
  const cardMaxWidth =
    typeof params.cardMaxWidth === "number" && Number.isFinite(params.cardMaxWidth)
      ? params.cardMaxWidth
      : 610;
  const renderedCardWidth = Math.min(cardMaxWidth, Math.max(0, unsplitDocPaneWidth - 48));
  const freeRightSpace = (unsplitDocPaneWidth - renderedCardWidth) / 2;
  const availableFloatingWidth = Math.floor(
    freeRightSpace - FLOATING_PEEK_CARD_GAP - FLOATING_PEEK_RIGHT_INSET,
  );

  if (availableFloatingWidth >= MIN_FLOATING_PEEK_WIDTH) {
    // If user manually drags wider than the empty right margin allows, promote to docked
    // side-by-side layout so dragging wider never overlaps the centered card.
    if (customWidth !== null && customWidth > availableFloatingWidth) {
      return { mode: "docked-right", width: customWidth };
    }
    const autoWidth = Math.min(MAX_AUTO_FLOATING_PEEK_WIDTH, availableFloatingWidth);
    const width =
      customWidth !== null
        ? Math.max(MIN_FLOATING_PEEK_WIDTH, Math.min(availableFloatingWidth, customWidth))
        : autoWidth;
    return { mode: "floating-right", width };
  }

  return { mode: "docked-right", width: customWidth ?? undefined };
}

export function resolveCitationPeekTypography(
  typography: Partial<
    Pick<TypographySettings, "citationFontSize" | "fontSize" | "lineHeight" | "fontFamily">
  >,
): {
  fontSize: number;
  lineHeight: number;
  fontFamily: string;
} {
  const rawCitationFont = typography.citationFontSize;
  const baseFont =
    typeof rawCitationFont === "number" && Number.isFinite(rawCitationFont)
      ? rawCitationFont
      : DEFAULT_CITATION_FONT_SIZE;
  const baseLineHeight =
    typeof typography.lineHeight === "number" && Number.isFinite(typography.lineHeight)
      ? typography.lineHeight
      : 1.85;
  return {
    fontSize: Math.max(
      MIN_CITATION_FONT_SIZE,
      Math.min(MAX_CITATION_FONT_SIZE, Math.round(baseFont)),
    ),
    lineHeight: Number(Math.max(1.82, Math.min(2.2, baseLineHeight)).toFixed(2)),
    fontFamily:
      typography.fontFamily === "sans" ? "var(--folio-font-sans)" : "var(--folio-font-serif)",
  };
}

export function centerElementInScrollContainer(
  container: HTMLElement | null,
  target: HTMLElement | null,
): void {
  if (!container || !target) return;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const targetOffsetTop = targetRect.top - containerRect.top + container.scrollTop;
  const centeredScrollTop = targetOffsetTop - (container.clientHeight - targetRect.height) / 2;
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTop = Math.max(0, Math.min(maxScrollTop, centeredScrollTop));
}

/**
 * Scrolls the peek body so a single or multi-paragraph highlighted citation span is framed
 * comfortably: centers the entire span when it fits inside the viewport, or aligns the top
 * of a long passage into the upper reading zone so the user begins reading from sentence 1.
 */
export function centerHighlightedSpanInScrollContainer(
  container: HTMLElement | null,
  targets: HTMLElement[],
): void {
  if (!container || targets.length === 0) return;
  if (targets.length === 1) {
    centerElementInScrollContainer(container, targets[0]);
    return;
  }
  const containerRect = container.getBoundingClientRect();
  let minTop = Infinity;
  let maxBottom = -Infinity;
  for (const el of targets) {
    const r = el.getBoundingClientRect();
    if (r.top < minTop) minTop = r.top;
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }
  if (!Number.isFinite(minTop) || !Number.isFinite(maxBottom)) return;
  const spanOffsetTop = minTop - containerRect.top + container.scrollTop;
  const spanHeight = Math.max(0, maxBottom - minTop);
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const desiredScrollTop =
    spanHeight <= container.clientHeight * 0.78
      ? spanOffsetTop - (container.clientHeight - spanHeight) / 2
      : spanOffsetTop - container.clientHeight * 0.18;
  container.scrollTop = Math.max(0, Math.min(maxScrollTop, desiredScrollTop));
}

export function renderQuoteWithMath(
  quote: string,
  keyPrefix: string,
  onAskFormula?: AskFormulaHandler,
): React.ReactNode {
  if (!quote.includes("$")) return quote;
  const segments = splitTextWithMath(quote);
  if (segments.length === 1 && segments[0].type === "text") {
    return quote;
  }
  return segments.map((seg, idx) => {
    const key = `${keyPrefix}-m${idx}`;
    if (seg.type === "text") {
      return <React.Fragment key={key}>{seg.text}</React.Fragment>;
    }
    // Shared renderer emits `data-latex` + `data-math-mode` so selection extraction restores
    // clean `$...$` / `$$...$$` instead of duplicated KaTeX HTML + MathML text.
    return renderFormulaNode(
      { latex: seg.latex, displayMode: seg.displayMode },
      key,
      false,
      onAskFormula,
    );
  });
}

export function CitationPeekDrawer({
  bookId,
  sourceId,
  sourceIds,
  overlayRight = false,
  workspaceWidth = 0,
  tocOpen = false,
  cardMaxWidth = 610,
  allowFloating = false,
}: {
  bookId: string;
  sourceId: string;
  sourceIds?: string[];
  overlayRight?: boolean;
  workspaceWidth?: number;
  tocOpen?: boolean;
  cardMaxWidth?: number;
  allowFloating?: boolean;
}) {
  const closeCitationPeek = useAppStore((s) => s.closeCitationPeek);
  const setBookScreen = useAppStore((s) => s.setBookScreen);
  const requestEpubNav = useFolioBus((s) => s.requestEpubNav);
  const typography = useFolioBus((s) => s.typography);
  const patchTypography = useFolioBus((s) => s.patchTypography);
  const aiPanelOpen = useAppStore((s) => s.aiPanelOpen);

  const [payload, setPayload] = useState<CitationPeekPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageInfo | null>(null);
  const [tableModeByKey, setTableModeByKey] = useState<Record<string, PeekTableViewMode>>({});
  const [expandedTableKey, setExpandedTableKey] = useState<string | null>(null);
  const [quickAsk, setQuickAsk] = useState<QuickAskOpenState | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const highlightRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setTableModeByKey({});
    setExpandedTableKey(null);
    setQuickAsk(null);
  }, [bookId]);

  const requestedSourceIds = useMemo(() => {
    const raw = sourceIds && sourceIds.length > 0 ? sourceIds : [sourceId];
    const out: string[] = [];
    for (const id of raw) {
      const trimmed = id.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
    if (out.length === 0 && sourceId.trim()) out.push(sourceId.trim());
    return out;
  }, [sourceId, sourceIds]);
  const requestedKey = requestedSourceIds.join("\u001f");

  useEffect(() => {
    setQuickAsk(null);
  }, [sourceId, requestedKey]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    if (!isTauriRuntime()) {
      const mock = PREVIEW_PEEKS[sourceId] ?? Object.values(PREVIEW_PEEKS)[0];
      setPayload(mock);
      setLoading(false);
      return;
    }

    callIpc("book_peek_citation", {
      bookId,
      sourceId,
      ...(requestedSourceIds.length > 1 ? { sourceIds: requestedSourceIds } : {}),
      radius: DEFAULT_CITATION_PEEK_RADIUS,
    })
      .then((res) => {
        if (!cancelled) {
          setPayload(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bookId, sourceId, requestedKey]);

  const peekTypo = useMemo(
    () => resolveCitationPeekTypography(typography),
    [typography.citationFontSize, typography.lineHeight, typography.fontFamily],
  );

  const layout = useMemo(
    () =>
      resolveCitationPeekLayout({
        workspaceWidth,
        tocOpen,
        cardMaxWidth,
        aiPanelOpen: overlayRight,
        allowFloating,
        customWidth,
      }),
    [workspaceWidth, tocOpen, cardMaxWidth, overlayRight, allowFloating, customWidth],
  );

  const targetBlockIds = useMemo(() => {
    const set = new Set<string>(requestedSourceIds);
    if (payload?.sourceBlock.id) set.add(payload.sourceBlock.id);
    return set;
  }, [requestedSourceIds, payload?.sourceBlock.id]);

  // Immediately center the highlighted sentence or contiguous span vertically in the right-side pane
  useIsomorphicLayoutEffect(() => {
    if (!payload) return;
    const scrollToHighlights = () => {
      const container = bodyRef.current;
      if (!container) return;
      const marks = Array.from(container.querySelectorAll<HTMLElement>("mark.cite-highlight"));
      if (marks.length > 0) {
        centerHighlightedSpanInScrollContainer(container, marks);
      } else {
        centerElementInScrollContainer(container, highlightRef.current);
      }
    };
    scrollToHighlights();
    const raf = requestAnimationFrame(scrollToHighlights);
    return () => cancelAnimationFrame(raf);
  }, [
    payload,
    requestedKey,
    peekTypo.fontSize,
    peekTypo.lineHeight,
    peekTypo.fontFamily,
    layout.mode,
    layout.width,
    tableModeByKey,
  ]);

  const segments = useMemo(() => {
    if (!payload) return [];
    const list =
      payload.surroundingBlocks && payload.surroundingBlocks.length > 0
        ? payload.surroundingBlocks
        : [payload.sourceBlock];
    return groupPeekSegments(list, targetBlockIds);
  }, [payload, targetBlockIds]);

  const expandedTable = useMemo<PeekTableSegment | null>(() => {
    if (!expandedTableKey) return null;
    const found = segments.find(
      (seg): seg is PeekTableSegment => seg.kind === "table" && seg.key === expandedTableKey,
    );
    return found ?? null;
  }, [segments, expandedTableKey]);

  const figuresByParaKey = useMemo(() => {
    const leading: BookFigure[] = [];
    const afterMap = new Map<string, BookFigure[]>();
    const figs = payload?.surroundingFigures ?? [];
    for (const fig of figs) {
      if (fig.afterBlockIndex < 0) {
        leading.push(fig);
      } else {
        const key = `${fig.spineIndex}:${fig.afterBlockIndex}`;
        const arr = afterMap.get(key);
        if (arr) arr.push(fig);
        else afterMap.set(key, [fig]);
      }
    }
    return { leading, afterMap };
  }, [payload]);

  const handleStepFontSize = (delta: number) => {
    const next = Math.max(
      MIN_CITATION_FONT_SIZE,
      Math.min(MAX_CITATION_FONT_SIZE, peekTypo.fontSize + delta),
    );
    if (next !== peekTypo.fontSize) {
      void patchTypography({ citationFontSize: next });
    }
  };

  const handleResizeStart = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panelRef.current?.getBoundingClientRect().width ?? 520;
    const onMove = (e: MouseEvent) => {
      const next = Math.max(340, Math.min(760, Math.round(startWidth + (startX - e.clientX))));
      setCustomWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleOpenFullEpub = () => {
    if (payload) {
      requestEpubNav({
        bookId,
        cfi: payload.sourceBlock.cfiStart ?? null,
        spineHref: payload.sourceBlock.spineHref,
        textQuote: payload.sourceBlock.textQuote,
      });
    }
    closeCitationPeek();
    if (isTauriRuntime()) {
      void callIpc("books_update_meta", { bookId, lastView: "epub" }).catch(() => {});
    }
    setBookScreen(bookId, "epub");
  };

  const titleText = useMemo(() => {
    if (!payload) return "原文引用定位";
    const chapter = payload.chapterTitle || payload.sourceBlock.chapterTitle;
    const list =
      payload.surroundingBlocks && payload.surroundingBlocks.length > 0
        ? payload.surroundingBlocks
        : [payload.sourceBlock];
    const hits = list.filter((b) => targetBlockIds.has(b.id));
    if (hits.length <= 1) {
      return `原文定位 · ${chapter} · 句 #${payload.sourceBlock.sentenceIndex + 1}`;
    }
    const paraKeys = new Set(hits.map((b) => `${b.chapterIndex}:${b.blockIndex}`));
    if (paraKeys.size <= 1) {
      const first = hits[0];
      const last = hits[hits.length - 1];
      return `原文定位 · ${chapter} · 句 #${first.sentenceIndex + 1}–#${last.sentenceIndex + 1}`;
    }
    return `原文定位 · ${chapter} · 连续 ${paraKeys.size} 段（${hits.length} 句）`;
  }, [payload, targetBlockIds]);

  // ---- Selection / formula / figure quick-ask inside the peek body ----
  const peekChapterId = payload?.sourceBlock.chapterId;
  const openPeekQuickAsk = useCallback(
    (
      next: SelectionPayload,
      anchorRect: QuickAskAnchorRect,
      initialMode: QuickAskMode,
      anchorRange: Range | null = null,
      origin: "citation_peek" | "lightbox" = "citation_peek",
    ) => {
      setQuickAsk({
        key: Date.now() + Math.random(),
        payload: next,
        anchorRect,
        initialMode,
        anchorRange,
        context: { bookId, origin, chapterId: peekChapterId || undefined },
      });
    },
    [bookId, peekChapterId],
  );

  const handleAskElement = useCallback(
    (el: HTMLElement) => {
      const next = extractTargetPayload(el);
      if (next) openPeekQuickAsk(next, toAnchorRect(el.getBoundingClientRect()), "expanded");
    },
    [openPeekQuickAsk],
  );

  const renderQuote = useCallback(
    (quote: string, keyPrefix: string) => renderQuoteWithMath(quote, keyPrefix, handleAskElement),
    [handleAskElement],
  );

  const handlePeekMouseUp = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || isQuickAskInteractiveTarget(event.target)) return;
    const root = bodyRef.current;
    window.setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      const next = extractSelectionPayload(sel, { root });
      const rect = getRangeAnchorRect(range);
      if (next && rect) openPeekQuickAsk(next, rect, "pill", range.cloneRange());
    }, 0);
  };

  const handlePeekContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element | null;
    if (!target || target.closest("button")) return;
    const host =
      target.closest<HTMLElement>("[data-latex]") ??
      target.closest<HTMLElement>("figure.card-figure");
    if (!host) return;
    const next = extractTargetPayload(host);
    if (!next) return;
    event.preventDefault();
    openPeekQuickAsk(next, toAnchorRect(host.getBoundingClientRect()), "expanded");
  };

  const handleLightboxAskAi = (info: LightboxImageInfo) => {
    setLightboxImage(null);
    const next = buildImagePayload([
      { imageZipPath: info.zipPath, caption: info.alt || undefined, previewSrc: info.src },
    ]);
    if (next) openPeekQuickAsk(next, viewportCenterAnchor(), "expanded", null, "lightbox");
  };

  highlightRef.current = null;

  return (
    <aside
      ref={panelRef}
      className={`peek-panel ${layout.mode}`}
      style={layout.width ? { width: layout.width } : undefined}
      role="dialog"
      aria-label="原文引用抽屉"
    >
      <div
        className="peek-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整原文栏宽度"
        onMouseDown={handleResizeStart}
      />

      <div className="peek-panel-inner">
        <div className="peek-head">
          <div
            className="folio-truncate folio-tabular"
            style={{ fontSize: 12.5, fontWeight: 650, color: "var(--savor-ink)" }}
            title={titleText}
          >
            {titleText}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <div className="peek-font-stepper" role="group" aria-label="原文定位字号">
              <button
                type="button"
                className="peek-font-btn"
                title="减小原文字号"
                aria-label="减小原文字号"
                disabled={peekTypo.fontSize <= MIN_CITATION_FONT_SIZE}
                onClick={() => handleStepFontSize(-1)}
              >
                <Minus size={11} />
              </button>
              <span className="peek-font-val folio-tabular">{peekTypo.fontSize}px</span>
              <button
                type="button"
                className="peek-font-btn"
                title="增大原文字号"
                aria-label="增大原文字号"
                disabled={peekTypo.fontSize >= MAX_CITATION_FONT_SIZE}
                onClick={() => handleStepFontSize(1)}
              >
                <Plus size={11} />
              </button>
            </div>

            <button
              type="button"
              className="btn-tonal surface"
              style={{ height: 26, fontSize: 11.5, padding: "0 9px" }}
              onClick={handleOpenFullEpub}
            >
              <BookOpen size={12.5} />
              <span>展开完整原文</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              title="关闭 (Esc / Tab)"
              aria-label="关闭原文引用抽屉"
              onClick={closeCitationPeek}
            >
              <X size={14.5} />
            </button>
          </div>
        </div>

        <div
          ref={bodyRef}
          className="peek-body folio-prose"
          onMouseUp={handlePeekMouseUp}
          onContextMenu={handlePeekContextMenu}
          style={{
            fontSize: `${peekTypo.fontSize}px`,
            lineHeight: peekTypo.lineHeight,
            fontFamily: peekTypo.fontFamily,
          }}
        >
          {loading ? (
            <div style={{ color: "var(--savor-ink-3)", fontSize: 13.5, textIndent: 0 }}>
              正在定位原句上下文…
            </div>
          ) : error ? (
            <div style={{ color: "var(--folio-danger)", fontSize: 13.5, textIndent: 0 }}>
              无法定位该引用：{error}
            </div>
          ) : (
            <>
              {figuresByParaKey.leading.map((fig) => (
                <EpubCardFigure
                  key={fig.id}
                  bookId={bookId}
                  zipPath={fig.zipPath}
                  alt={fig.caption || fig.alt}
                  compact
                  onZoom={(info) => setLightboxImage(info)}
                  onAsk={handleAskElement}
                />
              ))}
              {segments.map((seg) => {
                const afterFigs: BookFigure[] = [];
                const seenFigIds = new Set<string>();
                for (const figKey of seg.afterFigureKeys) {
                  const matched = figuresByParaKey.afterMap.get(figKey);
                  if (!matched) continue;
                  for (const fig of matched) {
                    if (!seenFigIds.has(fig.id)) {
                      seenFigIds.add(fig.id);
                      afterFigs.push(fig);
                    }
                  }
                }

                if (seg.kind === "table") {
                  const viewMode = tableModeByKey[seg.key] ?? seg.defaultMode;
                  return (
                    <React.Fragment key={seg.key}>
                      <PeekTableBlock
                        table={seg}
                        targetBlockId={payload?.sourceBlock.id ?? null}
                        targetBlockIds={targetBlockIds}
                        highlightRef={highlightRef}
                        viewMode={viewMode}
                        onChangeViewMode={(nextMode) =>
                          setTableModeByKey((prev) => ({ ...prev, [seg.key]: nextMode }))
                        }
                        onExpand={() => setExpandedTableKey(seg.key)}
                        renderQuote={renderQuote}
                      />
                      {afterFigs.map((fig) => (
                        <EpubCardFigure
                          key={fig.id}
                          bookId={bookId}
                          zipPath={fig.zipPath}
                          alt={fig.caption || fig.alt}
                          compact
                          onZoom={(info) => setLightboxImage(info)}
                          onAsk={handleAskElement}
                        />
                      ))}
                    </React.Fragment>
                  );
                }

                return (
                  <React.Fragment key={seg.key}>
                    {seg.isCode ? (
                      <pre className="peek-code-block">
                        <code>
                          {splitHighlightRuns(seg.blocks, targetBlockIds).map((run, rIdx) => {
                            const runPrefix = rIdx > 0 ? "\n" : "";
                            if (run.highlighted) {
                              return (
                                <React.Fragment key={`${run.blocks[0].id}-hl-${rIdx}`}>
                                  {runPrefix}
                                  <mark
                                    ref={(el) => {
                                      if (el && !highlightRef.current) highlightRef.current = el;
                                    }}
                                    className="cite-highlight"
                                  >
                                    {run.blocks.map((blk, bIdx) => (
                                      <React.Fragment key={blk.id}>
                                        {bIdx > 0 ? "\n" : ""}
                                        {blk.textQuote}
                                      </React.Fragment>
                                    ))}
                                  </mark>
                                </React.Fragment>
                              );
                            }
                            return (
                              <React.Fragment key={`${run.blocks[0].id}-plain-${rIdx}`}>
                                {runPrefix}
                                {run.blocks.map((blk, bIdx) => (
                                  <React.Fragment key={blk.id}>
                                    {bIdx > 0 ? "\n" : ""}
                                    <span>{blk.textQuote}</span>
                                  </React.Fragment>
                                ))}
                              </React.Fragment>
                            );
                          })}
                        </code>
                      </pre>
                    ) : (
                      <p>
                        {splitHighlightRuns(seg.blocks, targetBlockIds).map((run, rIdx) => {
                          if (run.highlighted) {
                            return (
                              <mark
                                key={`${run.blocks[0].id}-hl-${rIdx}`}
                                ref={(el) => {
                                  if (el && !highlightRef.current) highlightRef.current = el;
                                }}
                                className="cite-highlight"
                              >
                                {run.blocks.map((blk) => (
                                  <React.Fragment key={blk.id}>
                                    {renderQuote(blk.textQuote, blk.id)}
                                  </React.Fragment>
                                ))}
                              </mark>
                            );
                          }
                          return (
                            <React.Fragment key={`${run.blocks[0].id}-plain-${rIdx}`}>
                              {run.blocks.map((blk) => (
                                <span key={blk.id}>{renderQuote(blk.textQuote, blk.id)}</span>
                              ))}
                            </React.Fragment>
                          );
                        })}
                      </p>
                    )}
                    {afterFigs.map((fig) => (
                      <EpubCardFigure
                        key={fig.id}
                        bookId={bookId}
                        zipPath={fig.zipPath}
                        alt={fig.caption || fig.alt}
                        compact
                        onZoom={(info) => setLightboxImage(info)}
                        onAsk={handleAskElement}
                      />
                    ))}
                  </React.Fragment>
                );
              })}
            </>
          )}
        </div>
      </div>

      {lightboxImage && (
        <CardFigureLightbox
          image={lightboxImage}
          onClose={() => setLightboxImage(null)}
          onAskAi={handleLightboxAskAi}
        />
      )}

      {quickAsk && (
        <QuickAskOverlay
          key={quickAsk.key}
          payload={quickAsk.payload}
          anchorRect={quickAsk.anchorRect}
          anchorRange={quickAsk.anchorRange}
          initialMode={quickAsk.initialMode}
          context={quickAsk.context}
          targetLabels={resolveQuickAskTargetLabels(quickAsk.context.origin, { aiPanelOpen })}
          onClose={() => setQuickAsk(null)}
        />
      )}

      {expandedTable && (
        <PeekTableLightbox
          table={expandedTable}
          chapterTitle={payload?.chapterTitle || payload?.sourceBlock.chapterTitle || ""}
          targetBlockId={payload?.sourceBlock.id ?? null}
          targetBlockIds={targetBlockIds}
          fontSize={peekTypo.fontSize}
          fontFamily={peekTypo.fontFamily}
          renderQuote={renderQuoteWithMath}
          onOpenFullEpub={handleOpenFullEpub}
          onClose={() => setExpandedTableKey(null)}
        />
      )}
    </aside>
  );
}
