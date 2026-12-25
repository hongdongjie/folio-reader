import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  ListTree,
  MessageSquare,
  Quote,
  RefreshCw,
  Search,
  Send,
  Type,
  X,
} from "lucide-react";
import type {
  MobileAiSession,
  MobileBookDetail,
  MobileReaderSettings,
  MobileSearchHit,
  MobileSiYuanCandidate,
  MobileSnapshotSource,
} from "@shared/contracts";
import { AiChatSheet, type AiLaunchContext } from "../components/AiChatSheet";
import { BACK_PRIORITY, useBackHandler } from "../components/backStack";
import { BottomSheet } from "../components/BottomSheet";
import {
  buildMobileCardDeck,
  findAdjacentChapterCardIndex,
  findFirstMobileCardIndexForChapter,
  findMobileCardIndexByItemId,
  formatMobileChapterBreadcrumb,
  resolveInitialMobileCardIndex,
} from "../components/cardDeck";
import { CitationBottomSheet } from "../components/CitationBottomSheet";
import { buildMobileSourceOrderMap } from "../components/citationPeek";
import { InBookSearchSheet } from "../components/InBookSearchSheet";
import {
  MarkdownWithCitations,
  type MobileCardImageClickInfo,
} from "../components/MarkdownCitations";
import { stripFolioEpubImagesForPlainCopy } from "../core/epubMeta";
import { useMobileService } from "../components/serviceContext";
import { SiYuanCandidateModal } from "../components/SiYuanCandidateModal";
import { clearToasts, showToast } from "../components/toast";
import { TypographySheet } from "../components/TypographySheet";

export interface SummaryJumpTarget {
  chapterId?: string;
  itemId?: string;
}

const TAP_ZONE_LEFT_MAX = 0.28;
const TAP_ZONE_RIGHT_MIN = 0.72;
const TAP_SUPPRESS_MS = 380;
const TAP_MOVE_THRESHOLD_PX = 10;
const INTERACTIVE_SELECTOR =
  "a, button, input, select, textarea, summary, [role='button'], .m-cite-btn, .m-card-parent-btn, img, .m-summary-hud-top, .m-summary-hud-bottom, .m-siyuan-recovery";

function shouldIgnoreTapTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  return Boolean(el.closest(INTERACTIVE_SELECTOR));
}

export interface SummaryCardScreenProps {
  bookHash: string;
  settings: MobileReaderSettings;
  jumpTarget?: SummaryJumpTarget | null;
  onConsumeJumpTarget?: () => void;
  onPatchSettings: (patch: Partial<MobileReaderSettings>) => void;
  onBack: () => void;
  onSwitchToEpub: (source?: MobileSnapshotSource) => void;
  onOpenAiSettings: () => void;
}

export function SummaryCardScreen({
  bookHash,
  settings,
  jumpTarget,
  onConsumeJumpTarget,
  onPatchSettings,
  onBack,
  onSwitchToEpub,
  onOpenAiSettings,
}: SummaryCardScreenProps) {
  const service = useMobileService();

  const [detail, setDetail] = useState<MobileBookDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [cardIndex, setCardIndex] = useState(0);
  const [flashedCardKey, setFlashedCardKey] = useState<string | null>(null);
  const [sessions, setSessions] = useState<MobileAiSession[]>([]);
  const [hudVisible, setHudVisible] = useState(false);
  const [flipDir, setFlipDir] = useState<"next" | "prev" | null>(null);
  const [edgeBounce, setEdgeBounce] = useState<"start" | "end" | null>(null);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  // Overlays
  const [tocOpen, setTocOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [typoOpen, setTypoOpen] = useState(false);
  const [peekTarget, setPeekTarget] = useState<{
    sourceId: string;
    sourceIds?: string[];
  } | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiLaunch, setAiLaunch] = useState<AiLaunchContext | null>(null);
  const [lightboxImage, setLightboxImage] = useState<MobileCardImageClickInfo | null>(null);

  // SiYuan send state
  const [siyuanBusy, setSiyuanBusy] = useState(false);
  const [siyuanUnreachable, setSiyuanUnreachable] = useState(false);
  const [siyuanAmbiguous, setSiyuanAmbiguous] = useState<{
    topic: string;
    candidates: MobileSiYuanCandidate[];
  } | null>(null);

  // Horizontal swipe state (strictly disambiguated from vertical scroll)
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [isDraggingX, setIsDraggingX] = useState(false);
  const touchRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    axis: "none" | "x" | "y";
  } | null>(null);
  const suppressNextClickUntilRef = useRef(0);

  const cardScrollRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const edgeBounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useBackHandler(
    BACK_PRIORITY.MODAL,
    () => {
      setLightboxImage(null);
      return true;
    },
    Boolean(lightboxImage),
  );

  useBackHandler(
    BACK_PRIORITY.SCREEN,
    () => {
      onBack();
      return true;
    },
    true,
  );

  // Load book detail & chat sessions
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setSiyuanUnreachable(false);
    setSiyuanAmbiguous(null);

    Promise.all([
      service.getBookDetail(bookHash),
      service.listChatSessions(bookHash),
    ])
      .then(([d, chatList]) => {
        if (cancelled) return;
        setDetail(d);
        setSessions(chatList);
        if (d?.snapshot) {
          const builtDeck = buildMobileCardDeck(d.snapshot);
          const initIdx = resolveInitialMobileCardIndex(builtDeck, d.cardProgress);
          setCardIndex(initIdx);
        }
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });

    void service.markBookOpened(bookHash, "summary").catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [bookHash, service]);

  const deck = useMemo(() => buildMobileCardDeck(detail?.snapshot ?? null), [detail?.snapshot]);
  const sourceOrder = useMemo(
    () => buildMobileSourceOrderMap(detail?.snapshot?.sources),
    [detail?.snapshot?.sources],
  );
  const safeIndex = deck.length > 0 ? Math.max(0, Math.min(deck.length - 1, cardIndex)) : 0;
  const currentEntry = deck[safeIndex] ?? null;

  // Hide HUD automatically whenever the reader switches to another card.
  useEffect(() => {
    if (currentEntry) {
      setHudVisible(false);
    }
    setScrubIndex(null);
  }, [currentEntry?.cardKey]);

  useEffect(() => {
    return () => {
      if (edgeBounceTimerRef.current) clearTimeout(edgeBounceTimerRef.current);
    };
  }, []);

  // Handle external jump targets
  useEffect(() => {
    if (!jumpTarget || deck.length === 0) return;
    let targetIdx = -1;
    if (jumpTarget.itemId) {
      targetIdx = findMobileCardIndexByItemId(deck, jumpTarget.itemId, jumpTarget.chapterId);
    } else if (jumpTarget.chapterId) {
      targetIdx = findFirstMobileCardIndexForChapter(deck, jumpTarget.chapterId);
    }
    if (targetIdx >= 0) {
      setCardIndex(targetIdx);
      const targetKey = deck[targetIdx].cardKey;
      setFlashedCardKey(targetKey);
      setTimeout(() => {
        setFlashedCardKey((curr) => (curr === targetKey ? null : curr));
      }, 1600);
    }
    onConsumeJumpTarget?.();
  }, [jumpTarget, deck, onConsumeJumpTarget]);

  // Reset card scroll top & clear transient SiYuan warning on card change
  useEffect(() => {
    if (cardScrollRef.current) {
      cardScrollRef.current.scrollTop = 0;
    }
    setSiyuanUnreachable(false);
  }, [currentEntry?.cardKey]);

  // Debounced persist of card reading progress
  useEffect(() => {
    if (!currentEntry || deck.length === 0) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    const offset =
      deck.length <= 1 ? 1 : Number((currentEntry.globalIndex / (deck.length - 1)).toFixed(4));
    saveTimerRef.current = setTimeout(() => {
      void service
        .saveCardProgress(bookHash, {
          chapterId: currentEntry.chapterId,
          anchor: currentEntry.item.id,
          offset,
        })
        .catch(() => {});
    }, 500);
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [bookHash, currentEntry, deck.length, service]);

  const triggerEdgeBounce = useCallback((edge: "start" | "end") => {
    if (edgeBounceTimerRef.current) clearTimeout(edgeBounceTimerRef.current);
    setEdgeBounce(edge);
    showToast(edge === "start" ? "已是第一张卡片" : "已是最后一张卡片", { durationMs: 1400 });
    edgeBounceTimerRef.current = setTimeout(() => {
      setEdgeBounce(null);
      edgeBounceTimerRef.current = null;
    }, 220);
  }, []);

  const goPrev = useCallback(
    (notifyEdge = false) => {
      if (safeIndex <= 0) {
        if (notifyEdge) triggerEdgeBounce("start");
        return;
      }
      setFlipDir("prev");
      setCardIndex((prev) => Math.max(0, prev - 1));
    },
    [safeIndex, triggerEdgeBounce],
  );

  const goNext = useCallback(
    (notifyEdge = false) => {
      if (safeIndex >= deck.length - 1) {
        if (notifyEdge) triggerEdgeBounce("end");
        return;
      }
      setFlipDir("next");
      setCardIndex((prev) => Math.min(Math.max(0, deck.length - 1), prev + 1));
    },
    [safeIndex, deck.length, triggerEdgeBounce],
  );

  // Desktop preview keyboard support
  useEffect(() => {
    if (lightboxImage) {
      const onEsc = (e: KeyboardEvent) => {
        if (e.key === "Escape") setLightboxImage(null);
      };
      window.addEventListener("keydown", onEsc);
      return () => window.removeEventListener("keydown", onEsc);
    }
    const anyOverlay =
      tocOpen || searchOpen || typoOpen || Boolean(peekTarget) || aiOpen || Boolean(siyuanAmbiguous);
    if (anyOverlay) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") goPrev();
      if (e.key === "ArrowRight") goNext();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxImage, tocOpen, searchOpen, typoOpen, peekTarget, aiOpen, siyuanAmbiguous, goPrev, goNext]);

  // Touch swipe handlers (vertical scroll vs horizontal card flip disambiguation)
  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    touchRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      startTime: Date.now(),
      axis: "none",
    };
    setIsDraggingX(false);
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const state = touchRef.current;
    if (!state || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - state.startX;
    const dy = t.clientY - state.startY;

    if (state.axis === "none") {
      if (Math.hypot(dx, dy) < TAP_MOVE_THRESHOLD_PX) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.25) {
        state.axis = "x";
        setIsDraggingX(true);
      } else {
        state.axis = "y";
        suppressNextClickUntilRef.current = Date.now() + TAP_SUPPRESS_MS;
        return;
      }
      suppressNextClickUntilRef.current = Date.now() + TAP_SUPPRESS_MS;
    }

    if (state.axis === "x") {
      const atEdge = (dx > 0 && safeIndex === 0) || (dx < 0 && safeIndex >= deck.length - 1);
      const damped = atEdge ? dx * 0.25 : Math.max(-130, Math.min(130, dx * 0.72));
      setDragOffsetX(damped);
    }
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    const state = touchRef.current;
    touchRef.current = null;
    if (!state) {
      setIsDraggingX(false);
      setDragOffsetX(0);
      return;
    }

    const dt = Date.now() - state.startTime;
    if (state.axis !== "x") {
      setIsDraggingX(false);
      setDragOffsetX(0);
      if (state.axis !== "none" || dt >= 350) {
        suppressNextClickUntilRef.current = Date.now() + TAP_SUPPRESS_MS;
      }
      return;
    }

    const t = e.changedTouches[0];
    const dx = t ? t.clientX - state.startX : dragOffsetX;
    const fastSwipe = dt < 240 && Math.abs(dx) > 28;
    const committed = Math.abs(dx) > 56 || fastSwipe;

    setIsDraggingX(false);
    setDragOffsetX(0);
    suppressNextClickUntilRef.current = Date.now() + TAP_SUPPRESS_MS;

    if (committed) {
      if (dx < 0) {
        goNext(true);
      } else if (dx > 0) {
        goPrev(true);
      }
    }
  };

  const handleStageClick = (e: React.MouseEvent<HTMLElement>) => {
    if (!currentEntry) return;
    if (Date.now() < suppressNextClickUntilRef.current) return;
    if (shouldIgnoreTapTarget(e.target)) return;
    const selection = window.getSelection()?.toString().trim();
    if (selection) return;

    const rect = stageRef.current?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : window.innerWidth || 390;
    const left = rect ? rect.left : 0;
    const ratio = (e.clientX - left) / width;

    if (ratio < TAP_ZONE_LEFT_MAX) {
      goPrev(true);
      if (hudVisible) setHudVisible(false);
      return;
    }
    if (ratio > TAP_ZONE_RIGHT_MIN) {
      goNext(true);
      if (hudVisible) setHudVisible(false);
      return;
    }
    setHudVisible((v) => !v);
  };

  const handleCopyCard = async () => {
    if (!currentEntry) return;
    const cleanBody = stripFolioEpubImagesForPlainCopy(currentEntry.item.body);
    const prefix = currentEntry.item.level === 6 ? "######" : "#####";
    const md = cleanBody
      ? `${prefix} ${currentEntry.item.title}\n\n${cleanBody}`
      : `${prefix} ${currentEntry.item.title}`;
    try {
      await service.copyText(md);
      showToast("已复制卡片 Markdown");
    } catch {
      showToast("复制失败");
    }
  };

  const executeSendSiYuan = async (opts?: { targetDocId?: string; forceCreateNew?: boolean }) => {
    if (!currentEntry || !detail) return;
    setSiyuanBusy(true);
    setSiyuanUnreachable(false);
    try {
      const res = await service.sendCardToSiYuan({
        bookHash,
        bookTitle: detail.book.title,
        title: currentEntry.item.title,
        body: currentEntry.item.body,
        topicLabel: currentEntry.item.topicLabel,
        level: currentEntry.item.level,
        targetDocId: opts?.targetDocId,
        forceCreateNew: opts?.forceCreateNew,
      });

      if (res.status === "ambiguous" && res.candidates && res.candidates.length > 0) {
        setSiyuanAmbiguous({
          topic: res.topic || currentEntry.item.topicLabel || detail.book.title,
          candidates: res.candidates,
        });
        return;
      }

      setSiyuanAmbiguous(null);

      if (res.status === "unreachable" || res.unreachable) {
        clearToasts();
        setSiyuanUnreachable(true);
        setHudVisible(true);
        return;
      }

      if (res.status === "created" || res.status === "appended") {
        const verb = res.status === "created" ? "已新建并写入思源" : "已追加至思源";
        const label = res.docTitle || res.topic;
        showToast(
          `${verb}「${label}」${res.databaseLinked ? " · 已关联数据库" : ""}`,
          res.blockId
            ? {
                action: {
                  label: "跳转思源",
                  onClick: async () => {
                    const ok = await service.openSiYuanBlock(res.blockId!);
                    if (!ok) showToast("未能唤起思源笔记跳转");
                  },
                },
              }
            : undefined,
        );
        return;
      }

      if (res.status === "duplicate") {
        showToast(`思源文档「${res.docTitle || res.topic}」中已存在同名卡片`);
        return;
      }

      showToast(`发送思源失败：${res.error || "未知错误"}`);
    } catch (err) {
      showToast(`发送思源失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSiyuanBusy(false);
    }
  };

  const handleOpenCardAi = () => {
    if (!currentEntry) return;
    setAiLaunch({
      scope: "card",
      title: currentEntry.item.title,
      chapterId: currentEntry.chapterId,
      cardItemId: currentEntry.item.id,
    });
    setAiOpen(true);
  };

  const handleSearchHit = (hit: MobileSearchHit) => {
    if (hit.kind === "summary" && hit.itemId) {
      const idx = findMobileCardIndexByItemId(deck, hit.itemId, hit.chapterId);
      if (idx >= 0) {
        setCardIndex(idx);
        const key = deck[idx].cardKey;
        setFlashedCardKey(key);
        setTimeout(() => {
          setFlashedCardKey((curr) => (curr === key ? null : curr));
        }, 1600);
      }
      return;
    }
    if (hit.kind === "source" && hit.sourceId) {
      setPeekTarget({ sourceId: hit.sourceId });
    }
  };

  const currentCardChatCount = useMemo(() => {
    if (!currentEntry) return 0;
    return sessions.filter((s) => s.cardItemId === currentEntry.item.id).length;
  }, [sessions, currentEntry]);

  const availableCardContext = useMemo(
    () =>
      currentEntry
        ? {
            cardItemId: currentEntry.item.id,
            chapterId: currentEntry.chapterId,
            title: currentEntry.item.title,
          }
        : null,
    [currentEntry?.item.id, currentEntry?.chapterId, currentEntry?.item.title],
  );

  const availableChapterContext = useMemo(
    () =>
      currentEntry
        ? {
            chapterId: currentEntry.chapterId,
            title: currentEntry.chapterTitle,
          }
        : null,
    [currentEntry?.chapterId, currentEntry?.chapterTitle],
  );

  const readerVars = useMemo(
    () =>
      ({
        "--reader-font-size": `${settings.fontSize}px`,
        "--citation-font-size": `${settings.citationFontSize}px`,
        "--reader-line-height": String(settings.lineHeight),
        "--reader-font-family":
          settings.fontFamily === "sans"
            ? "var(--folio-font-sans)"
            : "var(--folio-font-serif)",
      }) as React.CSSProperties,
    [settings.fontSize, settings.citationFontSize, settings.lineHeight, settings.fontFamily],
  );

  const prevChapterIdx = useMemo(
    () => findAdjacentChapterCardIndex(deck, safeIndex, -1),
    [deck, safeIndex],
  );
  const nextChapterIdx = useMemo(
    () => findAdjacentChapterCardIndex(deck, safeIndex, 1),
    [deck, safeIndex],
  );
  const activeScrubEntry =
    scrubIndex !== null ? deck[Math.max(0, Math.min(deck.length - 1, scrubIndex))] ?? null : null;
  const displayedEntry = activeScrubEntry ?? currentEntry;

  const progressPct =
    displayedEntry && deck.length > 0
      ? ((displayedEntry.globalIndex + 1) / deck.length) * 100
      : 0;

  const handleScrubCommit = (val: number) => {
    setScrubIndex(null);
    if (deck.length === 0) return;
    const target = Math.max(0, Math.min(deck.length - 1, val));
    if (target !== safeIndex) {
      setFlipDir(target > safeIndex ? "next" : "prev");
      setCardIndex(target);
    }
  };

  const topHudVisible = !currentEntry || hudVisible;
  const currentBreadcrumb = currentEntry
    ? formatMobileChapterBreadcrumb(currentEntry.chapterIndex, currentEntry.chapterTitle)
    : "";

  return (
    <div
      className="m-screen"
      data-screen="summary-card"
      data-hud-open={currentEntry && hudVisible ? "true" : undefined}
      style={readerVars}
    >
      {/* Floating Top HUD — clean back + full chapter title + switch to EPUB */}
      <header
        className={`m-summary-hud-top ${topHudVisible ? "" : "hidden-hud"}`}
        aria-hidden={!topHudVisible}
      >
        <div className="m-topbar-row">
          <div className="m-topbar-left">
            <button
              type="button"
              className="m-icon-btn"
              aria-label="返回书架"
              onClick={onBack}
            >
              <ArrowLeft size={20} strokeWidth={2} />
            </button>

            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                className="m-topbar-title folio-truncate"
                style={{ fontSize: 14.5 }}
                title={currentEntry?.chapterTitle || detail?.book.title}
              >
                {currentEntry?.chapterTitle || detail?.book.title || "总结卡片"}
              </div>
              {currentEntry && detail?.book.title && (
                <div
                  className="folio-truncate"
                  style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 1 }}
                >
                  {detail.book.title}
                </div>
              )}
            </div>
          </div>

          <div className="m-topbar-right">
            <button
              type="button"
              className="m-chip-btn"
              style={{ padding: "0 4px" }}
              aria-label="切换到 EPUB 原文"
              onClick={() => onSwitchToEpub()}
            >
              <span className="m-chip-inner">
                <BookOpen size={13} strokeWidth={2} />
                <span>原文</span>
              </span>
            </button>
          </div>
        </div>
      </header>

      {/* Full-bleed immersive reading stage (ONLY mode, title fixed ABOVE content) */}
      <main ref={stageRef} className="m-card-stage" onClick={handleStageClick}>
        {loading ? (
          <div className="m-empty-state" style={{ flex: 1 }}>
            <div className="m-hint">正在加载总结卡片…</div>
          </div>
        ) : !currentEntry ? (
          <div className="m-empty-state" style={{ flex: 1 }}>
            <div style={{ fontSize: 15.5, fontWeight: 650, color: "var(--savor-ink)" }}>
              本书暂无总结卡片
            </div>
            <div className="m-hint" style={{ maxWidth: 280 }}>
              在桌面端 Folio 生成章节总结并同步后，此处将以单卡专注模式呈现。
            </div>
            <button
              type="button"
              className="m-btn-filled"
              onClick={() => onSwitchToEpub()}
            >
              <BookOpen size={16} />
              <span>阅读 EPUB 原文</span>
            </button>
          </div>
        ) : (
          <div
            className="m-card-viewport"
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            onTouchEnd={onTouchEnd}
            onTouchCancel={onTouchEnd}
          >
            <article
              key={currentEntry.cardKey}
              data-card-id={currentEntry.item.id}
              data-chapter-id={currentEntry.chapterId}
              data-level={currentEntry.item.level}
              className={[
                "m-card-surface",
                currentEntry.item.level === 6 ? "level-6" : "",
                flashedCardKey === currentEntry.cardKey ? "find-flash" : "",
                flipDir === "next" ? "flip-next" : flipDir === "prev" ? "flip-prev" : "",
                edgeBounce === "start"
                  ? "edge-bounce-start"
                  : edgeBounce === "end"
                    ? "edge-bounce-end"
                    : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={{
                transform: dragOffsetX !== 0 ? `translateX(${dragOffsetX}px)` : undefined,
                transition: isDraggingX ? "none" : "transform 200ms var(--folio-ease-out-strong)",
              }}
            >
              {/* Card Header: Deduplicated chapter breadcrumb + Level-6 parent jump / badge */}
              <header className="m-card-header">
                <div className="m-card-crumb">
                  <span className="folio-truncate folio-tabular">{currentBreadcrumb}</span>

                  {currentEntry.item.level === 6 &&
                    (settings.showSummaryTitle && currentEntry.parentItem ? (
                      <>
                        <span style={{ opacity: 0.4 }} aria-hidden="true">
                          /
                        </span>
                        <button
                          type="button"
                          className="m-card-parent-btn folio-truncate"
                          title={`跳回母卡：${currentEntry.parentItem.title}`}
                          onClick={() => {
                            const parentIdx = findMobileCardIndexByItemId(
                              deck,
                              currentEntry.parentItem!.id,
                              currentEntry.chapterId,
                            );
                            if (parentIdx >= 0) {
                              setFlipDir("prev");
                              setCardIndex(parentIdx);
                            }
                          }}
                        >
                          {currentEntry.parentItem.title}
                        </button>
                      </>
                    ) : (
                      <span className="m-level-pill">子要点</span>
                    ))}
                </div>
              </header>

              {/* Internally Scrollable Card Body — Title FIXED ABOVE body */}
              <div ref={cardScrollRef} className="m-card-content">
                {(settings.showSummaryTitle ||
                  (settings.showTopicLabel && Boolean(currentEntry.item.topicLabel))) && (
                  <div className="m-card-meta-above">
                    {settings.showTopicLabel && currentEntry.item.topicLabel && (
                      <span className="m-topic-chip">{currentEntry.item.topicLabel}</span>
                    )}
                    {settings.showSummaryTitle && (
                      <h2 className="m-card-title folio-heading">{currentEntry.item.title}</h2>
                    )}
                  </div>
                )}

                <div className="m-note-body folio-prose">
                  <MarkdownWithCitations
                    body={currentEntry.item.body}
                    citations={currentEntry.item.citations}
                    sourceOrder={sourceOrder}
                    showCitations={settings.showCitations}
                    bookHash={bookHash}
                    onImageClick={(info) => setLightboxImage(info)}
                    onCiteClick={(sourceId, sourceIds) => setPeekTarget({ sourceId, sourceIds })}
                  />
                </div>
              </div>
            </article>
          </div>
        )}
      </main>

      {/* Floating Bottom HUD — one-hand thumb zone: scrubbable progress + card actions + reading tools */}
      {currentEntry && displayedEntry && (
        <footer
          className={`m-summary-hud-bottom ${hudVisible ? "" : "hidden-hud"}`}
          aria-hidden={!hudVisible}
        >
          {activeScrubEntry && (
            <div className="m-summary-scrub-preview" aria-live="polite">
              <div className="m-summary-scrub-title folio-truncate">
                {activeScrubEntry.item.title}
              </div>
              <div className="m-summary-scrub-sub folio-truncate folio-tabular">
                {formatMobileChapterBreadcrumb(
                  activeScrubEntry.chapterIndex,
                  activeScrubEntry.chapterTitle,
                )}{" "}
                · 第 {activeScrubEntry.globalIndex + 1} / {deck.length} 张
              </div>
            </div>
          )}

          <div className="m-summary-hud-progress">
            <span className="folio-tabular">
              本章 {displayedEntry.chapterItemIndex + 1} / {displayedEntry.chapterItemTotal}
            </span>
            <span className="folio-tabular">
              全书 {displayedEntry.globalIndex + 1} / {deck.length}
            </span>
            <span className="folio-tabular">{Math.round(progressPct)}%</span>
          </div>

          <div className="m-summary-slider-row">
            <button
              type="button"
              className="m-summary-chapter-step"
              aria-label="上一章"
              disabled={prevChapterIdx < 0}
              onClick={() => {
                if (prevChapterIdx >= 0) {
                  setFlipDir("prev");
                  setCardIndex(prevChapterIdx);
                }
              }}
            >
              <ChevronLeft size={16} strokeWidth={2} />
            </button>

            <input
              type="range"
              min={0}
              max={Math.max(0, deck.length - 1)}
              step={1}
              value={scrubIndex ?? safeIndex}
              disabled={deck.length <= 1}
              aria-label="全书单卡进度滑块"
              onChange={(e) => setScrubIndex(Number(e.target.value))}
              onMouseUp={(e) => handleScrubCommit(Number((e.target as HTMLInputElement).value))}
              onTouchEnd={(e) => handleScrubCommit(Number((e.target as HTMLInputElement).value))}
              onKeyUp={(e) => handleScrubCommit(Number((e.target as HTMLInputElement).value))}
            />

            <button
              type="button"
              className="m-summary-chapter-step"
              aria-label="下一章"
              disabled={nextChapterIdx < 0}
              onClick={() => {
                if (nextChapterIdx >= 0) {
                  setFlipDir("next");
                  setCardIndex(nextChapterIdx);
                }
              }}
            >
              <ChevronRight size={16} strokeWidth={2} />
            </button>
          </div>

          {/* Row 1: High-frequency card actions */}
          <div className="m-card-action-bar" role="toolbar" aria-label="单卡操作">
            <button
              type="button"
              className="m-card-action-btn"
              onClick={() => void handleCopyCard()}
            >
              <Copy size={15} strokeWidth={1.9} />
              <span>复制</span>
            </button>

            <button
              type="button"
              className="m-card-action-btn"
              disabled={siyuanBusy}
              onClick={() => void executeSendSiYuan()}
            >
              <Send size={15} strokeWidth={1.9} />
              <span>{siyuanBusy ? "发送中…" : "发思源"}</span>
            </button>

            <button
              type="button"
              className="m-card-action-btn"
              aria-label={
                currentCardChatCount > 0
                  ? `单卡问 AI，已有 ${currentCardChatCount} 条会话`
                  : "单卡问 AI"
              }
              onClick={() => {
                setHudVisible(false);
                handleOpenCardAi();
              }}
            >
              <MessageSquare size={15} strokeWidth={1.9} />
              <span>问 AI</span>
              {currentCardChatCount > 0 && (
                <span className="m-card-action-badge folio-tabular">
                  {currentCardChatCount}
                </span>
              )}
            </button>
          </div>

          {/* Row 2: One-hand reading tools (matches EPUB reader bottom toolbar) */}
          <nav className="m-summary-tool-bar" aria-label="总结阅读工具栏">
            <button
              type="button"
              className={`m-epub-tool-btn ${tocOpen ? "active" : ""}`}
              aria-label="章节目录"
              onClick={() => {
                setHudVisible(false);
                setTocOpen(true);
              }}
            >
              <ListTree size={18} strokeWidth={1.9} />
              <span>目录</span>
            </button>

            <button
              type="button"
              className="m-epub-tool-btn"
              aria-label="书内检索"
              onClick={() => {
                setHudVisible(false);
                setSearchOpen(true);
              }}
            >
              <Search size={18} strokeWidth={1.9} />
              <span>检索</span>
            </button>

            <button
              type="button"
              className={`m-epub-tool-btn ${settings.showCitations ? "active" : ""}`}
              aria-label={settings.showCitations ? "隐藏原文引用角标" : "显示原文引用角标"}
              aria-pressed={settings.showCitations}
              onClick={() => onPatchSettings({ showCitations: !settings.showCitations })}
            >
              <Quote size={17} strokeWidth={1.9} />
              <span>{settings.showCitations ? "引用开" : "引用关"}</span>
            </button>

            <button
              type="button"
              className="m-epub-tool-btn"
              aria-label="排版设置"
              onClick={() => {
                setHudVisible(false);
                setTypoOpen(true);
              }}
            >
              <Type size={18} strokeWidth={1.9} />
              <span>排版</span>
            </button>
          </nav>
        </footer>
      )}

      {/* SiYuan Local Unreachable Recovery Bar (floating above the bottom area) */}
      {siyuanUnreachable && (
        <div
          className={`m-siyuan-recovery ${hudVisible ? "with-hud" : ""}`}
          role="alert"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="m-siyuan-recovery-text">
            未能连接手机思源笔记，请先唤醒思源后再试
          </div>
          <div className="m-siyuan-recovery-actions">
            <button
              type="button"
              className="m-btn-filled"
              style={{ minHeight: 38, padding: "0 13px", fontSize: 13 }}
              onClick={() => {
                void service.openSiYuanApp().then((ok) => {
                  if (!ok) showToast("未检测到手机思源笔记 App");
                });
              }}
            >
              <ExternalLink size={14} />
              <span>唤起思源</span>
            </button>
            <button
              type="button"
              className="m-btn-tonal"
              style={{ minHeight: 38, padding: "0 13px", fontSize: 13 }}
              disabled={siyuanBusy}
              onClick={() => void executeSendSiYuan()}
            >
              <RefreshCw size={14} />
              <span>重试发送</span>
            </button>
          </div>
        </div>
      )}

      {/* Minimal always-on reading footer: chapter position + 2px whole-book progress line */}
      {currentEntry && (
        <div className="m-card-minimal-footer">
          <span className="m-card-minimal-meta folio-tabular">
            本章 {currentEntry.chapterItemIndex + 1} / {currentEntry.chapterItemTotal}
          </span>
          <div
            className="m-card-minimal-progress"
            role="progressbar"
            aria-label="全书单卡阅读进度"
            aria-valuenow={currentEntry.globalIndex + 1}
            aria-valuemin={1}
            aria-valuemax={deck.length}
          >
            <div className="m-prog-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      )}

      {/* Chapter TOC Bottom Sheet */}
      <BottomSheet
        open={tocOpen}
        title="章节目录"
        height="72dvh"
        maxHeight="72dvh"
        onClose={() => setTocOpen(false)}
      >
        <div className="m-action-list">
          {(detail?.snapshot?.chapters ?? []).map((ch, idx) => {
            const isCurrent = ch.id === currentEntry?.chapterId;
            return (
              <button
                key={ch.id}
                type="button"
                className="m-action-row"
                style={
                  isCurrent
                    ? {
                        borderColor: "var(--savor-primary)",
                        background: "var(--savor-accent-soft)",
                        color: "var(--savor-accent-ink)",
                      }
                    : undefined
                }
                onClick={() => {
                  const target = findFirstMobileCardIndexForChapter(deck, ch.id);
                  if (target >= 0) setCardIndex(target);
                  setTocOpen(false);
                }}
              >
                <span className="folio-truncate" style={{ fontSize: 14 }}>
                  {idx + 1}. {ch.title}
                </span>
                <span className="m-hint folio-tabular" style={{ flexShrink: 0 }}>
                  {ch.items.length} 卡
                </span>
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* In-Book Search Sheet */}
      <InBookSearchSheet
        open={searchOpen}
        bookHash={bookHash}
        onSelectHit={handleSearchHit}
        onClose={() => setSearchOpen(false)}
      />

      {/* Typography Settings Sheet */}
      <TypographySheet
        open={typoOpen}
        settings={settings}
        onPatch={onPatchSettings}
        onClose={() => setTypoOpen(false)}
      />

      {/* AI Chat Sheet (85% height) */}
      <AiChatSheet
        open={aiOpen}
        bookHash={bookHash}
        bookTitle={detail?.book.title || ""}
        launchContext={aiLaunch}
        availableCardContext={availableCardContext}
        availableChapterContext={availableChapterContext}
        onCiteClick={(sourceId, sourceIds) => setPeekTarget({ sourceId, sourceIds })}
        onOpenAiSettings={onOpenAiSettings}
        onSessionsChanged={setSessions}
        onClose={() => setAiOpen(false)}
      />

      {/* Centered Original Citation Modal (layers cleanly above card & AI chat) */}
      <CitationBottomSheet
        open={Boolean(peekTarget)}
        bookHash={bookHash}
        sourceId={peekTarget?.sourceId ?? null}
        sourceIds={peekTarget?.sourceIds}
        citationFontSize={settings.citationFontSize}
        onChangeCitationFontSize={(size) => onPatchSettings({ citationFontSize: size })}
        zIndex={74}
        backPriority={BACK_PRIORITY.NESTED_SHEET}
        onClose={() => setPeekTarget(null)}
        onOpenInEpub={(source) => {
          setPeekTarget(null);
          setAiOpen(false);
          onSwitchToEpub(source);
        }}
      />

      {/* SiYuan Ambiguous Candidate Modal */}
      <SiYuanCandidateModal
        open={Boolean(siyuanAmbiguous)}
        topic={siyuanAmbiguous?.topic || ""}
        candidates={siyuanAmbiguous?.candidates || []}
        busy={siyuanBusy}
        onSelectDoc={(docId) => void executeSendSiYuan({ targetDocId: docId })}
        onForceCreateNew={() => void executeSendSiYuan({ forceCreateNew: true })}
        onClose={() => setSiyuanAmbiguous(null)}
      />

      {/* Fullscreen Figure Lightbox */}
      {lightboxImage && (
        <div
          className="m-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="原书插图预览"
          onClick={() => setLightboxImage(null)}
        >
          <button
            type="button"
            className="m-lightbox-close"
            aria-label="关闭预览"
            onClick={(e) => {
              e.stopPropagation();
              setLightboxImage(null);
            }}
          >
            <X size={20} strokeWidth={2.2} />
          </button>
          <div className="m-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <img
              src={lightboxImage.src}
              alt={lightboxImage.alt || "原书插图"}
              className="m-lightbox-img"
            />
            {lightboxImage.alt && (
              <div className="m-lightbox-caption">{lightboxImage.alt}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
