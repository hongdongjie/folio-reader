import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Minus, Plus, X } from "lucide-react";
import type { MobileCitationPeek, MobileSnapshotSource } from "@shared/contracts";
import { BACK_PRIORITY, useBackHandler } from "./backStack";
import {
  DEFAULT_MOBILE_CITATION_PEEK_RADIUS,
  centerElementInMobileScrollContainer,
  centerHighlightedSpanInMobileScrollContainer,
  groupMobileBlocksByParagraph,
  splitMobileHighlightRuns,
} from "./citationPeek";
import { useMobileService } from "./serviceContext";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export { DEFAULT_MOBILE_CITATION_PEEK_RADIUS, centerElementInMobileScrollContainer };

const MIN_MOBILE_CITATION_FONT_SIZE = 13;
const MAX_MOBILE_CITATION_FONT_SIZE = 24;

export interface CitationBottomSheetProps {
  open: boolean;
  bookHash: string;
  sourceId: string | null;
  sourceIds?: string[];
  citationFontSize?: number;
  onChangeCitationFontSize?: (size: number) => void;
  zIndex?: number;
  backPriority?: number;
  onClose: () => void;
  onOpenInEpub: (source: MobileSnapshotSource) => void;
}

export function CitationBottomSheet({
  open,
  bookHash,
  sourceId,
  sourceIds,
  citationFontSize = 16,
  onChangeCitationFontSize,
  zIndex = 70,
  backPriority = BACK_PRIORITY.NESTED_SHEET,
  onClose,
  onOpenInEpub,
}: CitationBottomSheetProps) {
  const service = useMobileService();
  const [peek, setPeek] = useState<MobileCitationPeek | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const highlightRef = useRef<HTMLElement | null>(null);

  const safeCitationFontSize = Math.max(
    MIN_MOBILE_CITATION_FONT_SIZE,
    Math.min(MAX_MOBILE_CITATION_FONT_SIZE, Math.round(citationFontSize || 16)),
  );

  useBackHandler(
    backPriority,
    () => {
      onClose();
      return true;
    },
    open,
  );

  const requestedSourceIds = useMemo(() => {
    const raw = sourceIds && sourceIds.length > 0 ? sourceIds : sourceId ? [sourceId] : [];
    const out: string[] = [];
    for (const id of raw) {
      const trimmed = id.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
    return out;
  }, [sourceId, sourceIds]);
  const requestedKey = requestedSourceIds.join("\u001f");

  useEffect(() => {
    if (!open || !sourceId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPeek(null);

    service
      .peekCitation(
        bookHash,
        sourceId,
        DEFAULT_MOBILE_CITATION_PEEK_RADIUS,
        requestedSourceIds.length > 1 ? requestedSourceIds : undefined,
      )
      .then((res) => {
        if (cancelled) return;
        if (!res) {
          setError("未能定位该原文片段");
        } else {
          setPeek(res);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, bookHash, sourceId, requestedKey, service]);

  const targetBlockIds = useMemo(() => {
    const set = new Set<string>(requestedSourceIds);
    if (peek?.source.id) set.add(peek.source.id);
    return set;
  }, [requestedSourceIds, peek?.source.id]);

  useIsomorphicLayoutEffect(() => {
    if (!open || !peek) return;
    const scrollToHighlights = () => {
      const container = bodyRef.current;
      if (!container) return;
      const marks = Array.from(container.querySelectorAll<HTMLElement>("mark.m-cite-highlight"));
      if (marks.length > 0) {
        centerHighlightedSpanInMobileScrollContainer(container, marks);
      } else {
        centerElementInMobileScrollContainer(container, highlightRef.current);
      }
    };
    scrollToHighlights();
    const raf = requestAnimationFrame(scrollToHighlights);
    return () => cancelAnimationFrame(raf);
  }, [open, peek, requestedKey, safeCitationFontSize]);

  const paragraphs = useMemo(() => {
    if (!peek) return [];
    const list = peek.surrounding.length > 0 ? peek.surrounding : [peek.source];
    return groupMobileBlocksByParagraph(list);
  }, [peek]);

  if (!open) return null;

  const headerTitle = (() => {
    if (!peek) return "原文引用定位";
    const chapter = peek.chapterTitle || peek.source.chapterTitle;
    const list = peek.surrounding.length > 0 ? peek.surrounding : [peek.source];
    const hits = list.filter((b) => targetBlockIds.has(b.id));
    if (hits.length <= 1) {
      return `${chapter} · 句 #${peek.source.sentenceIndex + 1}`;
    }
    const paraKeys = new Set(hits.map((b) => `${b.chapterIndex}:${b.blockIndex}`));
    if (paraKeys.size <= 1) {
      return `${chapter} · 句 #${hits[0].sentenceIndex + 1}–#${hits[hits.length - 1].sentenceIndex + 1}`;
    }
    return `${chapter} · 连续 ${paraKeys.size} 段（${hits.length} 句）`;
  })();

  highlightRef.current = null;

  const stepCitationFont = (delta: number) => {
    if (!onChangeCitationFontSize) return;
    const next = Math.max(
      MIN_MOBILE_CITATION_FONT_SIZE,
      Math.min(MAX_MOBILE_CITATION_FONT_SIZE, safeCitationFontSize + delta),
    );
    if (next !== safeCitationFontSize) {
      onChangeCitationFontSize(next);
    }
  };

  return (
    <div
      className="m-cite-modal-backdrop"
      style={{ zIndex }}
      onClick={onClose}
      role="presentation"
    >
      <section
        className="m-cite-modal"
        role="dialog"
        aria-modal="true"
        aria-label="原文引用抽屉"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="m-cite-modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
            <div className="m-sheet-title folio-truncate" title={headerTitle}>
              {headerTitle}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
            {peek ? (
              <button
                type="button"
                className="m-chip-btn"
                onClick={() => onOpenInEpub(peek.source)}
              >
                <span className="m-chip-inner">
                  <BookOpen size={13} strokeWidth={2} />
                  <span>在原书中打开</span>
                </span>
              </button>
            ) : null}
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

        <div ref={bodyRef} className="m-cite-modal-body">
          {loading ? (
            <div style={{ padding: "24px 0", color: "var(--savor-ink-3)", fontSize: 15 }}>
              正在定位原句与上下文…
            </div>
          ) : error ? (
            <div style={{ padding: "24px 0", color: "var(--folio-danger)", fontSize: 15 }}>
              {error}
            </div>
          ) : (
            <div className="folio-prose">
              {paragraphs.map((para) => (
                <p key={para.key} className="m-cite-peek-para">
                  {splitMobileHighlightRuns(para.blocks, targetBlockIds).map((run, rIdx) =>
                    run.highlighted ? (
                      <mark
                        key={`${run.blocks[0].id}-hl-${rIdx}`}
                        ref={(el) => {
                          if (el && !highlightRef.current) highlightRef.current = el;
                        }}
                        className="m-cite-highlight"
                      >
                        {run.blocks.map((blk) => (
                          <React.Fragment key={blk.id}>{blk.textQuote}</React.Fragment>
                        ))}
                      </mark>
                    ) : (
                      <React.Fragment key={`${run.blocks[0].id}-plain-${rIdx}`}>
                        {run.blocks.map((blk) => (
                          <span key={blk.id}>{blk.textQuote}</span>
                        ))}
                      </React.Fragment>
                    ),
                  )}
                </p>
              ))}
            </div>
          )}
        </div>

        {onChangeCitationFontSize && (
          <footer className="m-cite-modal-footer">
            <span className="m-cite-footer-label">原文定位字号</span>
            <div className="m-cite-font-stepper" role="group" aria-label="原文定位字号">
              <button
                type="button"
                className="m-cite-font-btn"
                aria-label="减小原文定位字号"
                disabled={safeCitationFontSize <= MIN_MOBILE_CITATION_FONT_SIZE}
                onClick={() => stepCitationFont(-1)}
              >
                <Minus size={15} />
              </button>
              <span className="m-cite-font-val folio-tabular">{safeCitationFontSize} px</span>
              <button
                type="button"
                className="m-cite-font-btn"
                aria-label="增大原文定位字号"
                disabled={safeCitationFontSize >= MAX_MOBILE_CITATION_FONT_SIZE}
                onClick={() => stepCitationFont(1)}
              >
                <Plus size={15} />
              </button>
            </div>
          </footer>
        )}
      </section>
    </div>
  );
}
