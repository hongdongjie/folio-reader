import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ListTree, RotateCw, Sparkles, BookOpen } from "lucide-react";
import type {
  AiProvider,
  Book,
  Chapter,
  SummaryItem,
  SummaryTitlePosition,
  SummaryViewMode,
} from "@/contracts/domain";
import type { SendSiYuanCardResult } from "@/contracts/ipc";
import {
  getInitialModelsForProvider,
  readPersistedDispatchPrefs,
  readPersistedRewritePrefs,
  reconcileModelSelection,
} from "@/lib/aiModels";
import {
  hasFolioEpubImages,
  removeFigureFromBody,
  stripFolioEpubImagesForPlainCopy,
} from "@/lib/epubFigures";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";
import { useAppStore } from "@/stores/appStore";
import {
  makeNoteRewriteKey,
  notifyToast,
  openSiYuanNote,
  persistShowCitations,
  regenerateSummaryItemGlobal,
  useFolioBus,
  type RegenerateSummaryItemOverride,
} from "@/components/folioUiBus";
import { resolveCitationToggleShortcut } from "@/components/shortcuts";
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
import {
  buildImagePayload,
  extractSelectionPayload,
  extractTargetPayload,
  type SelectionPayload,
} from "@/lib/selectionExtract";
import {
  PREVIEW_BOOKS,
  PREVIEW_CHAPTERS,
  PREVIEW_SOURCE_ORDER,
  PREVIEW_SUMMARY_ITEMS,
} from "@/components/previewData";
import { AiChatPanel } from "@/modules/aiChat";
import { CitationPeekDrawer } from "@/modules/epubReader";
import type { SourceOrderMap } from "./citations";
import { NoteFlowItem } from "./NoteFlowItem";
import {
  NoteRegeneratePopover,
  formatActiveRewriteTargetLabel,
  type PopoverAnchorRect,
} from "./NoteRegeneratePopover";
import {
  DEFAULT_SUMMARY_PAGE_WIDTH,
  SingleCardView,
  resolveSummaryCardWidth,
  type CardTransitionDirection,
} from "./SingleCardView";
import { SiYuanCandidateModal } from "./SiYuanCandidateModal";
import {
  CardFigureLightbox,
  CardFigurePickerModal,
  type LightboxImageInfo,
} from "./CardFigureTools";
import {
  buildCardDeck,
  findCardIndexByItemId,
  findFirstCardForChapterOrDescendant,
  findFirstCardIndexForChapter,
  makeNoteDomId,
  makeSummaryCardKey,
  resolveCardNavigationDelta,
  resolveInitialCardIndex,
  type SummaryCardEntry,
  type SummaryChapterGroup,
} from "./cardDeck";

interface SummaryCardRef {
  chapterId: string;
  itemId: string;
}

function formatNoteAsMarkdown(item: SummaryItem): string {
  const prefix = item.level === 6 ? "######" : "#####";
  return `${prefix} ${item.title}\n\n${item.body}`;
}

function findTopVisibleEntry(
  container: HTMLElement,
  deck: SummaryCardEntry[],
): SummaryCardEntry | null {
  if (deck.length === 0) return null;
  const containerTop = container.getBoundingClientRect().top;
  const threshold = containerTop + 40;

  for (const entry of deck) {
    const el = document.getElementById(makeNoteDomId(entry.chapterId, entry.item.id));
    if (!el) continue;
    if (el.getBoundingClientRect().bottom > threshold) {
      return entry;
    }
  }
  return deck[deck.length - 1] ?? null;
}

export interface SummarySubbarProps {
  tocOpen: boolean;
  chapterTitle: string;
  progressText: string;
  progressTitle: string;
  summaryViewMode: SummaryViewMode;
  showSummaryTitle: boolean;
  summaryTitlePosition: SummaryTitlePosition;
  showCitations: boolean;
  aiPanelOpen: boolean;
  dispatchStatus?: "running" | "failed" | "partial" | null;
  onToggleToc: () => void;
  onViewModeChange: (mode: SummaryViewMode) => void;
  onTitlePosChange: (pos: SummaryTitlePosition) => void;
  onToggleCitations: () => void;
  onOpenDispatch: () => void;
  onOpenEpub: () => void;
  onToggleAiPanel: () => void;
}

export function SummarySubbar({
  tocOpen,
  chapterTitle,
  progressText,
  progressTitle,
  summaryViewMode,
  showSummaryTitle,
  summaryTitlePosition,
  showCitations,
  aiPanelOpen,
  dispatchStatus = null,
  onToggleToc,
  onViewModeChange,
  onTitlePosChange,
  onToggleCitations,
  onOpenDispatch,
  onOpenEpub,
  onToggleAiPanel,
}: SummarySubbarProps) {
  return (
    <div className="subbar">
      <div className="subbar-left">
        <button
          type="button"
          className={`icon-btn ${tocOpen ? "active" : ""}`}
          title="章节目录"
          aria-label="章节目录"
          onClick={onToggleToc}
        >
          <ListTree size={15} strokeWidth={1.8} />
        </button>
        <span className="folio-truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>
          {chapterTitle}
        </span>
        <span className="progress-pill folio-tabular" title={progressTitle}>
          {progressText}
        </span>
      </div>

      <div className="subbar-right">
        <div
          className="seg-pill"
          title="总结阅读模式（文档流 / 单卡）"
          role="radiogroup"
          aria-label="总结阅读模式"
        >
          <button
            type="button"
            className={summaryViewMode === "flow" ? "active" : ""}
            onClick={() => onViewModeChange("flow")}
          >
            文档流
          </button>
          <button
            type="button"
            className={summaryViewMode === "card" ? "active" : ""}
            onClick={() => onViewModeChange("card")}
          >
            单卡
          </button>
        </div>

        {showSummaryTitle && (
          <div
            className="seg-pill"
            title="标题位置（仅内容下方 / 上方）"
            role="radiogroup"
            aria-label="标题位置"
          >
            <button
              type="button"
              className={summaryTitlePosition === "below" ? "active" : ""}
              onClick={() => onTitlePosChange("below")}
            >
              标题在下
            </button>
            <button
              type="button"
              className={summaryTitlePosition === "above" ? "active" : ""}
              onClick={() => onTitlePosChange("above")}
            >
              在上
            </button>
          </div>
        )}

        <label className="switch-wrap" title="切换显示行内引用角标 (Tab)">
          <span>引用</span>
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={showCitations}
            aria-label="显示行内引用角标"
            aria-keyshortcuts="Tab"
            onClick={onToggleCitations}
          />
        </label>

        <button
          type="button"
          className="btn-tonal"
          onClick={onOpenDispatch}
          title={
            dispatchStatus === "running"
              ? "正在生成章节总结，点击查看进度"
              : dispatchStatus === "failed"
                ? "最近一次总结任务失败，点击查看原因"
                : dispatchStatus === "partial"
                  ? "部分批次未完成，点击查看详情"
                  : undefined
          }
        >
          {dispatchStatus && (
            <span className={`inline-status-dot ${dispatchStatus}`} aria-hidden="true" />
          )}
          <span>生成</span>
        </button>
        <button type="button" className="btn-tonal" onClick={onOpenEpub}>
          原文
        </button>
        <button
          type="button"
          className={`btn-tonal ${aiPanelOpen ? "active" : ""}`}
          onClick={onToggleAiPanel}
        >
          AI 对话
        </button>
      </div>
    </div>
  );
}

export function SummaryModule({ bookId }: { bookId: string }) {
  const {
    summaryViewMode,
    showSummaryTitle,
    summaryTitlePosition,
    showTopicLabel,
    showCitations,
    tocOpen,
    aiPanelOpen,
    peekCitation,
    findBarOpen,
    settingsOpen,
    toggleCitations,
    toggleToc,
    setBookScreen,
    setAiPanelOpen,
    openCitationPeek,
  } = useAppStore();

  const typography = useFolioBus((s) => s.typography);
  const patchTypography = useFolioBus((s) => s.patchTypography);
  const summaryVersion = useFolioBus((s) => s.summaryVersionByBook[bookId] ?? 0);
  const summaryJumpTarget = useFolioBus((s) => s.summaryJumpTarget);
  const clearSummaryJump = useFolioBus((s) => s.clearSummaryJump);
  const requestChatLaunch = useFolioBus((s) => s.requestChatLaunch);
  const activeCard = useFolioBus((s) => s.activeCardByBook[bookId] ?? null);
  const setActiveCard = useFolioBus((s) => s.setActiveCard);
  const bookDispatchState = useFolioBus((s) => s.dispatchStateByBook[bookId] ?? null);
  const setBookDispatchState = useFolioBus((s) => s.setBookDispatchState);
  const loadAiModels = useFolioBus((s) => s.loadAiModels);
  const loadDispatchPrefs = useFolioBus((s) => s.loadDispatchPrefs);
  const aiModelsByProvider = useFolioBus((s) => s.aiModelsByProvider);
  const rewritePrefs = useFolioBus((s) => s.rewritePrefs);
  const rewritePrefsLoaded = useFolioBus((s) => s.rewritePrefsLoaded);
  const loadRewritePrefs = useFolioBus((s) => s.loadRewritePrefs);
  const noteRewriteByKey = useFolioBus((s) => s.noteRewriteByKey);
  const setNoteRewriteState = useFolioBus((s) => s.setNoteRewriteState);
  const latestRewrittenItem = useFolioBus((s) => s.latestRewrittenItemByBook[bookId] ?? null);
  const subbarDispatchStatus: "running" | "failed" | "partial" | null = !bookDispatchState
    ? null
    : bookDispatchState.phase === "connecting" ||
        bookDispatchState.phase === "running" ||
        bookDispatchState.phase === "importing"
      ? "running"
      : bookDispatchState.phase === "failed" && bookDispatchState.unreadAlert
        ? "failed"
        : bookDispatchState.phase === "partial" && bookDispatchState.unreadAlert
          ? "partial"
          : null;

  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [items, setItems] = useState<SummaryItem[]>([]);
  const [sourceOrder, setSourceOrder] = useState<SourceOrderMap>({});
  const [loading, setLoading] = useState(true);
  const [activeChapterId, setActiveChapterId] = useState<string | null>(null);
  const [currentCardIndex, setCurrentCardIndex] = useState(0);
  const [cardTransition, setCardTransition] = useState<{
    direction: CardTransitionDirection;
    chapterChanged: boolean;
  }>({ direction: "jump", chapterChanged: false });
  const [scrollPercent, setScrollPercent] = useState(0);
  const [flashedCardKey, setFlashedCardKey] = useState<string | null>(null);

  const [ambiguousState, setAmbiguousState] = useState<{
    item: SummaryItem;
    topic: string;
    candidates: NonNullable<SendSiYuanCardResult["candidates"]>;
  } | null>(null);
  const [sendingSiYuan, setSendingSiYuan] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageInfo | null>(null);
  const [figurePickerItem, setFigurePickerItem] = useState<SummaryItem | null>(null);
  const [savingFigureBody, setSavingFigureBody] = useState(false);
  const [regenMenuState, setRegenMenuState] = useState<{
    item: SummaryItem;
    anchorRect: PopoverAnchorRect;
    triggerEl: HTMLButtonElement;
  } | null>(null);
  const [regeneratingChapterId, setRegeneratingChapterId] = useState<string | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const [quickAsk, setQuickAsk] = useState<QuickAskOpenState | null>(null);
  const lastAppliedRewriteNonceRef = useRef<number>(0);
  const requestedSourceOrderIdsRef = useRef<Set<string>>(new Set());

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const docPaneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLElement | null>(null);
  const anchorRestoredRef = useRef<string | null>(null);
  const activeCardRef = useRef<SummaryCardRef | null>(null);
  const pendingFlowScrollCardRef = useRef<SummaryCardRef | null>(null);
  const prevViewModeRef = useRef<SummaryViewMode>(summaryViewMode);
  const saveAnchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerItemFlash = useCallback((chapterId: string, itemId: string) => {
    const key = makeSummaryCardKey(chapterId, itemId);
    setFlashedCardKey(key);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => {
      setFlashedCardKey((cur) => (cur === key ? null : cur));
    }, 1800);
  }, []);

  // Reset per-book local state whenever switching between book tabs
  useEffect(() => {
    if (saveAnchorTimerRef.current) {
      clearTimeout(saveAnchorTimerRef.current);
      saveAnchorTimerRef.current = null;
    }
    anchorRestoredRef.current = null;
    activeCardRef.current = null;
    pendingFlowScrollCardRef.current = null;
    setCurrentCardIndex(0);
    setCardTransition({ direction: "jump", chapterChanged: false });
    setFlashedCardKey(null);
    setAmbiguousState(null);
    setLightboxImage(null);
    setFigurePickerItem(null);
    setRegenMenuState(null);
    setRegeneratingChapterId(null);
    setQuickAsk(null);
    setSourceOrder({});
    requestedSourceOrderIdsRef.current.clear();
    lastAppliedRewriteNonceRef.current = 0;
  }, [bookId]);

  useEffect(() => {
    if (!rewritePrefsLoaded) {
      void loadRewritePrefs();
    }
  }, [rewritePrefsLoaded, loadRewritePrefs]);

  const activeRewriteModelLabel = useMemo(() => {
    const prefs = rewritePrefsLoaded ? rewritePrefs : readPersistedRewritePrefs();
    const prov = prefs.provider;
    const models = getInitialModelsForProvider(
      prov,
      isTauriRuntime(),
      aiModelsByProvider[prov],
    );
    return formatActiveRewriteTargetLabel(
      prov,
      models,
      prefs[prov].modelId,
      prefs[prov].reasoningEffort,
    );
  }, [rewritePrefs, rewritePrefsLoaded, aiModelsByProvider]);

  const loadData = useCallback(async () => {
    setLoading(true);
    if (!isTauriRuntime()) {
      const b = PREVIEW_BOOKS.find((x) => x.id === bookId) ?? PREVIEW_BOOKS[0];
      const chs = PREVIEW_CHAPTERS[bookId] ?? [];
      const its = PREVIEW_SUMMARY_ITEMS[bookId] ?? [];
      setBook(b);
      setChapters(chs);
      setItems(its);
      setSourceOrder(PREVIEW_SOURCE_ORDER[bookId] ?? {});
      setActiveChapterId((prev) => {
        if (prev && chs.some((c) => c.id === prev)) return prev;
        return its[0]?.chapterId ?? chs[0]?.id ?? null;
      });
      setScrollPercent(Math.round((b.readingProgress <= 1 ? b.readingProgress * 100 : b.readingProgress) || 0));
      setLoading(false);
      return;
    }

    try {
      const [bookRes, chaptersRes, itemsRes, sourceOrderRes] = await Promise.all([
        callIpc("books_get", { bookId }),
        callIpc("book_chapters_list", { bookId }),
        callIpc("summary_items_list", { bookId }),
        callIpc("book_source_order", { bookId }).catch(() => ({})),
      ]);
      requestedSourceOrderIdsRef.current.clear();
      for (const it of itemsRes) {
        for (const sid of it.sourceIds) {
          if (sid.trim()) requestedSourceOrderIdsRef.current.add(sid.trim());
        }
        for (const cit of it.citations) {
          for (const sid of cit.sourceIds) {
            if (sid.trim()) requestedSourceOrderIdsRef.current.add(sid.trim());
          }
        }
      }
      setBook(bookRes);
      setChapters(chaptersRes);
      setItems(itemsRes);
      setSourceOrder(sourceOrderRes);
      setActiveChapterId((prev) => {
        if (prev && chaptersRes.some((c) => c.id === prev)) return prev;
        return bookRes?.summaryAnchor?.chapterId ?? itemsRes[0]?.chapterId ?? chaptersRes[0]?.id ?? null;
      });
      if (bookRes) {
        setScrollPercent(
          Math.round((bookRes.readingProgress <= 1 ? bookRes.readingProgress * 100 : bookRes.readingProgress) || 0),
        );
      }
    } catch (err) {
      notifyToast(`加载总结失败：${String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [bookId]);

  useEffect(() => {
    void loadData();
  }, [loadData, summaryVersion]);

  // Backfill source reading-order positions whenever in-place rewrites/restores introduce new sourceIds
  useEffect(() => {
    if (!isTauriRuntime() || loading || items.length === 0) return;
    const missing: string[] = [];
    for (const it of items) {
      for (const sid of it.sourceIds) {
        const trimmed = sid.trim();
        if (trimmed && !sourceOrder[trimmed] && !requestedSourceOrderIdsRef.current.has(trimmed)) {
          requestedSourceOrderIdsRef.current.add(trimmed);
          missing.push(trimmed);
        }
      }
      for (const cit of it.citations) {
        for (const sid of cit.sourceIds) {
          const trimmed = sid.trim();
          if (trimmed && !sourceOrder[trimmed] && !requestedSourceOrderIdsRef.current.has(trimmed)) {
            requestedSourceOrderIdsRef.current.add(trimmed);
            missing.push(trimmed);
          }
        }
      }
    }
    if (missing.length === 0) return;
    let cancelled = false;
    void callIpc("book_source_order", { bookId, sourceIds: missing })
      .then((extra) => {
        if (cancelled || Object.keys(extra).length === 0) return;
        setSourceOrder((prev) => ({ ...prev, ...extra }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [bookId, items, loading, sourceOrder]);

  // Apply globally completed single-note rewrites/restores in place without flashing or losing scroll position
  useEffect(() => {
    if (!latestRewrittenItem) return;
    if (latestRewrittenItem.nonce === lastAppliedRewriteNonceRef.current) return;
    lastAppliedRewriteNonceRef.current = latestRewrittenItem.nonce;
    const updated = latestRewrittenItem.item;
    setItems((prev) =>
      prev.map((it) =>
        it.chapterId === updated.chapterId && it.id === updated.id ? updated : it,
      ),
    );
    triggerItemFlash(updated.chapterId, updated.id);
  }, [latestRewrittenItem, triggerItemFlash]);

  // Persist lastView='summary' when actively reading summary
  useEffect(() => {
    if (!isTauriRuntime() || !book || items.length === 0) return;
    if (book.lastView !== "summary") {
      void callIpc("books_update_meta", { bookId, lastView: "summary" }).catch(() => {});
    }
  }, [bookId, book, items.length]);

  const chapterGroups = useMemo<SummaryChapterGroup[]>(() => {
    if (items.length === 0) return [];
    const byChapter = new Map<string, SummaryItem[]>();
    for (const it of items) {
      const arr = byChapter.get(it.chapterId);
      if (arr) arr.push(it);
      else byChapter.set(it.chapterId, [it]);
    }
    for (const arr of byChapter.values()) {
      arr.sort((a, b) => a.sortOrder - b.sortOrder);
    }

    const groups: SummaryChapterGroup[] = [];
    const seen = new Set<string>();
    chapters.forEach((ch, idx) => {
      const chItems = byChapter.get(ch.id);
      if (chItems && chItems.length > 0) {
        groups.push({
          chapterId: ch.id,
          chapterTitle: ch.title,
          chapterIndex: idx + 1,
          items: chItems,
        });
        seen.add(ch.id);
      }
    });

    for (const [chId, chItems] of byChapter.entries()) {
      if (!seen.has(chId)) {
        groups.push({
          chapterId: chId,
          chapterTitle: chId,
          chapterIndex: groups.length + 1,
          items: chItems,
        });
      }
    }
    return groups;
  }, [chapters, items]);

  const cardDeck = useMemo(() => buildCardDeck(chapterGroups), [chapterGroups]);
  const safeCardIndex = cardDeck.length > 0 ? Math.min(currentCardIndex, cardDeck.length - 1) : 0;
  const currentCard = cardDeck[safeCardIndex] ?? null;

  const persistSummaryAnchor = useCallback(
    (chapterId: string, anchorId: string, progressRatio: number) => {
      if (!isTauriRuntime() || !book) return;
      if (saveAnchorTimerRef.current) clearTimeout(saveAnchorTimerRef.current);
      const clamped = Math.max(0, Math.min(1, progressRatio));
      saveAnchorTimerRef.current = setTimeout(() => {
        void callIpc("books_update_meta", {
          bookId,
          lastView: "summary",
          readingProgress: Number(clamped.toFixed(4)),
          summaryAnchor: {
            bookHash: book.fileHash,
            chapterId,
            anchorId,
            offsetRatio: Number(clamped.toFixed(4)),
          },
        }).catch(() => {});
      }, 600);
    },
    [book, bookId],
  );

  const goToCardIndex = useCallback(
    (nextIndex: number, explicitDir?: CardTransitionDirection) => {
      if (cardDeck.length === 0) return;
      const clampedIdx = Math.max(0, Math.min(cardDeck.length - 1, nextIndex));
      const entry = cardDeck[clampedIdx];
      if (!entry) return;

      const prevEntry = cardDeck[safeCardIndex] ?? null;
      const direction: CardTransitionDirection =
        explicitDir ??
        (clampedIdx === safeCardIndex + 1
          ? "next"
          : clampedIdx === safeCardIndex - 1
            ? "prev"
            : "jump");
      const chapterChanged = Boolean(prevEntry && prevEntry.chapterId !== entry.chapterId);

      setCardTransition({ direction, chapterChanged });
      setCurrentCardIndex(clampedIdx);
      setActiveChapterId(entry.chapterId);
      activeCardRef.current = { chapterId: entry.chapterId, itemId: entry.item.id };
      const ratio = (clampedIdx + 1) / cardDeck.length;
      setScrollPercent(Math.round(ratio * 100));
      persistSummaryAnchor(entry.chapterId, entry.item.id, ratio);
    },
    [cardDeck, safeCardIndex, persistSummaryAnchor],
  );

  // Restore saved summaryAnchor once per book load
  useEffect(() => {
    if (loading || cardDeck.length === 0) return;
    if (anchorRestoredRef.current === bookId) return;
    anchorRestoredRef.current = bookId;

    const initialIdx = resolveInitialCardIndex(cardDeck, book?.summaryAnchor);
    const entry = cardDeck[initialIdx];
    if (!entry) return;

    setCurrentCardIndex(initialIdx);
    setActiveChapterId(entry.chapterId);
    activeCardRef.current = { chapterId: entry.chapterId, itemId: entry.item.id };
    if (summaryViewMode === "card") {
      setScrollPercent(Math.round(((initialIdx + 1) / cardDeck.length) * 100));
    }

    const anchor = book?.summaryAnchor;
    if (summaryViewMode === "flow" && anchor) {
      requestAnimationFrame(() => {
        const noteEl =
          anchor.anchorId && anchor.chapterId
            ? document.getElementById(makeNoteDomId(anchor.chapterId, anchor.anchorId))
            : null;
        const chapEl = document.getElementById(`chapter-${anchor.chapterId}`);
        (noteEl ?? chapEl)?.scrollIntoView({ behavior: "auto", block: "start" });
      });
    }
  }, [loading, cardDeck, book, bookId, summaryViewMode]);

  // Keep currentCardIndex pinned to activeCard when deck refreshes (e.g. chatCount or new chapters)
  useEffect(() => {
    if (loading || cardDeck.length === 0) return;
    if (anchorRestoredRef.current !== bookId) return;
    const pinned = activeCardRef.current;
    if (!pinned) return;

    const matchedIdx = findCardIndexByItemId(cardDeck, pinned.itemId, pinned.chapterId);
    if (matchedIdx >= 0) {
      setCurrentCardIndex((prev) => (prev === matchedIdx ? prev : matchedIdx));
      setActiveChapterId(cardDeck[matchedIdx].chapterId);
      return;
    }

    const chapterIdx = findFirstCardIndexForChapter(cardDeck, pinned.chapterId);
    if (chapterIdx >= 0) {
      const fallbackEntry = cardDeck[chapterIdx];
      activeCardRef.current = {
        chapterId: fallbackEntry.chapterId,
        itemId: fallbackEntry.item.id,
      };
      setCurrentCardIndex((prev) => (prev === chapterIdx ? prev : chapterIdx));
      setActiveChapterId(fallbackEntry.chapterId);
    }
  }, [loading, cardDeck, bookId]);

  // Synchronize reading position whenever summaryViewMode changes (via subbar OR SettingsModal)
  useEffect(() => {
    const prevMode = prevViewModeRef.current;
    prevViewModeRef.current = summaryViewMode;
    if (prevMode === summaryViewMode || cardDeck.length === 0) return;

    if (summaryViewMode === "card") {
      const pinned = activeCardRef.current;
      let idx = -1;
      if (pinned) {
        idx = findCardIndexByItemId(cardDeck, pinned.itemId, pinned.chapterId);
        if (idx < 0) {
          idx = findFirstCardIndexForChapter(cardDeck, pinned.chapterId);
        }
      } else {
        idx = resolveInitialCardIndex(cardDeck, book?.summaryAnchor);
      }
      const nextIdx = idx >= 0 ? idx : 0;
      const entry = cardDeck[nextIdx];
      if (entry) {
        setCurrentCardIndex(nextIdx);
        setActiveChapterId(entry.chapterId);
        activeCardRef.current = { chapterId: entry.chapterId, itemId: entry.item.id };
        setScrollPercent(Math.round(((nextIdx + 1) / cardDeck.length) * 100));
      }
    } else {
      const currentEntry = cardDeck[safeCardIndex] ?? null;
      const target =
        pendingFlowScrollCardRef.current ??
        activeCardRef.current ??
        (currentEntry ? { chapterId: currentEntry.chapterId, itemId: currentEntry.item.id } : null);
      pendingFlowScrollCardRef.current = null;
      if (target) {
        requestAnimationFrame(() => {
          const noteEl = document.getElementById(makeNoteDomId(target.chapterId, target.itemId));
          const chapEl = document.getElementById(`chapter-${target.chapterId}`);
          (noteEl ?? chapEl)?.scrollIntoView({ behavior: "auto", block: "start" });
        });
      }
    }
  }, [summaryViewMode, cardDeck, book, safeCardIndex]);

  // Handle jump from Ctrl+F FindBar
  useEffect(() => {
    if (!summaryJumpTarget || summaryJumpTarget.bookId !== bookId) return;
    const targetId = summaryJumpTarget.itemId;
    const chapterId = summaryJumpTarget.chapterId;

    if (summaryViewMode === "card") {
      let idx = targetId
        ? findCardIndexByItemId(cardDeck, targetId, chapterId)
        : findFirstCardIndexForChapter(cardDeck, chapterId);
      if (idx < 0 && chapterId) {
        idx = findFirstCardIndexForChapter(cardDeck, chapterId);
      }
      if (idx >= 0) {
        goToCardIndex(idx);
        const matched = cardDeck[idx];
        if (matched) {
          triggerItemFlash(matched.chapterId, matched.item.id);
        }
      }
      clearSummaryJump();
      return;
    }

    requestAnimationFrame(() => {
      const el =
        targetId && chapterId
          ? document.getElementById(makeNoteDomId(chapterId, targetId))
          : chapterId
            ? document.getElementById(`chapter-${chapterId}`)
            : null;
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        if (targetId && chapterId) {
          activeCardRef.current = { chapterId, itemId: targetId };
          setActiveChapterId(chapterId);
          triggerItemFlash(chapterId, targetId);
        }
      }
    });
    clearSummaryJump();
  }, [summaryJumpTarget, bookId, summaryViewMode, cardDeck, goToCardIndex, triggerItemFlash, clearSummaryJump]);

  const handleToggleCitations = useCallback(() => {
    const next = !useAppStore.getState().showCitations;
    toggleCitations();
    persistShowCitations(next);
  }, [toggleCitations]);

  // Scoped Tab shortcut to toggle inline citations on the summary screen (flow & card modes)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const blockedByOverlay =
        settingsOpen ||
        findBarOpen ||
        Boolean(peekCitation) ||
        Boolean(ambiguousState) ||
        Boolean(lightboxImage) ||
        Boolean(figurePickerItem) ||
        Boolean(regenMenuState) ||
        Boolean(useAppStore.getState().quickAskDismiss);
      const action = resolveCitationToggleShortcut(event, {
        enabled: true,
        blockedByOverlay,
      });
      if (!action) return;

      event.preventDefault();
      if (action === "toggle") {
        handleToggleCitations();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    settingsOpen,
    findBarOpen,
    peekCitation,
    ambiguousState,
    lightboxImage,
    figurePickerItem,
    regenMenuState,
    handleToggleCitations,
  ]);

  // Scoped keyboard navigation in single-card mode only
  useEffect(() => {
    if (summaryViewMode !== "card" || cardDeck.length === 0) return;

    const onKeyDown = (event: KeyboardEvent) => {
      const blockedByOverlay =
        settingsOpen ||
        findBarOpen ||
        Boolean(peekCitation) ||
        Boolean(ambiguousState) ||
        Boolean(lightboxImage) ||
        Boolean(figurePickerItem) ||
        Boolean(regenMenuState) ||
        Boolean(useAppStore.getState().quickAskDismiss);
      const delta = resolveCardNavigationDelta(event, {
        enabled: true,
        blockedByOverlay,
      });
      if (delta === 0) return;

      event.preventDefault();
      const targetIdx = safeCardIndex + delta;
      if (targetIdx >= 0 && targetIdx < cardDeck.length) {
        goToCardIndex(targetIdx);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    summaryViewMode,
    cardDeck.length,
    settingsOpen,
    findBarOpen,
    peekCitation,
    ambiguousState,
    lightboxImage,
    figurePickerItem,
    regenMenuState,
    safeCardIndex,
    goToCardIndex,
  ]);

  const handleScroll = useCallback(() => {
    const container = scrollRef.current;
    if (!container) return;
    const maxScroll = Math.max(1, container.scrollHeight - container.clientHeight);
    const ratio = Math.max(0, Math.min(1, container.scrollTop / maxScroll));
    setScrollPercent(Math.round(ratio * 100));

    const visibleEntry = findTopVisibleEntry(container, cardDeck);
    if (!visibleEntry) return;

    activeCardRef.current = { chapterId: visibleEntry.chapterId, itemId: visibleEntry.item.id };
    if (visibleEntry.chapterId !== activeChapterId) {
      setActiveChapterId(visibleEntry.chapterId);
    }

    persistSummaryAnchor(visibleEntry.chapterId, visibleEntry.item.id, ratio);
  }, [activeChapterId, cardDeck, persistSummaryAnchor]);

  useEffect(() => {
    return () => {
      if (saveAnchorTimerRef.current) clearTimeout(saveAnchorTimerRef.current);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const handleViewModeChange = (mode: SummaryViewMode) => {
    if (mode === summaryViewMode) return;
    setRegenMenuState(null);
    if (mode === "card") {
      if (scrollRef.current && cardDeck.length > 0) {
        const visibleEntry = findTopVisibleEntry(scrollRef.current, cardDeck);
        if (visibleEntry) {
          activeCardRef.current = { chapterId: visibleEntry.chapterId, itemId: visibleEntry.item.id };
          setCurrentCardIndex(visibleEntry.globalIndex);
          setActiveChapterId(visibleEntry.chapterId);
          persistSummaryAnchor(
            visibleEntry.chapterId,
            visibleEntry.item.id,
            (visibleEntry.globalIndex + 1) / cardDeck.length,
          );
        }
      }
    } else if (currentCard) {
      const ref = { chapterId: currentCard.chapterId, itemId: currentCard.item.id };
      activeCardRef.current = ref;
      pendingFlowScrollCardRef.current = ref;
    }

    void patchTypography({ summaryViewMode: mode });
  };

  const handleTitlePosChange = (pos: SummaryTitlePosition) => {
    void patchTypography({ summaryTitlePosition: pos });
    notifyToast(
      pos === "below"
        ? "标题在内容下方（顺读无干扰，文末作归纳锚点）"
        : "标题在内容上方（适合扫读复习）",
    );
  };

  const handleCopyCard = async (item: SummaryItem) => {
    let markdown = formatNoteAsMarkdown(item);
    let uploadedAssets = 0;

    if (hasFolioEpubImages(item.body)) {
      if (isTauriRuntime()) {
        try {
          const prepared = await callIpc("siyuan_prepare_card_markdown", {
            bookId,
            title: item.title,
            body: item.body,
            level: item.level,
          });
          markdown = prepared.markdown;
          uploadedAssets = prepared.uploadedAssets;
        } catch {
          const cleanBody = stripFolioEpubImagesForPlainCopy(item.body);
          markdown = formatNoteAsMarkdown({ ...item, body: cleanBody });
        }
      } else {
        const cleanBody = stripFolioEpubImagesForPlainCopy(item.body);
        markdown = formatNoteAsMarkdown({ ...item, body: cleanBody });
      }
    }

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(markdown);
      }
    } catch {
      // ignore clipboard permissions error in headless env
    }

    if (isTauriRuntime()) {
      void callIpc("siyuan_notify_card_copied", {
        bookId,
        title: item.title,
        body: item.body,
        topicLabel: item.topicLabel,
      }).catch(() => {});
    }

    const shortTitle = item.title.length > 14 ? `${item.title.slice(0, 14)}…` : item.title;
    const assetHint = uploadedAssets > 0 ? `（含 ${uploadedAssets} 张已上传思源图片）` : "";
    notifyToast(`已复制「${shortTitle}」${assetHint}· 已通知思源自动回填`);
  };

  const applyItemBodyUpdate = useCallback(
    async (item: SummaryItem, nextBody: string, successMessage: string) => {
      const previous = item;
      if (!isTauriRuntime()) {
        setItems((prev) =>
          prev.map((it) =>
            it.chapterId === item.chapterId && it.id === item.id ? { ...it, body: nextBody } : it,
          ),
        );
        triggerItemFlash(item.chapterId, item.id);
        notifyToast(successMessage);
        return true;
      }

      setSavingFigureBody(true);
      try {
        const updated = await callIpc("summary_item_update_body", {
          bookId,
          chapterId: item.chapterId,
          itemId: item.id,
          body: nextBody,
        });
        setItems((prev) =>
          prev.map((it) =>
            it.chapterId === updated.chapterId && it.id === updated.id ? updated : it,
          ),
        );
        triggerItemFlash(updated.chapterId, updated.id);
        notifyToast(successMessage, {
          durationMs: 5500,
          action: {
            label: "撤销",
            onClick: () => {
              void callIpc("summary_item_restore", {
                bookId,
                chapterId: previous.chapterId,
                itemId: previous.id,
                title: previous.title,
                topicLabel: previous.topicLabel,
                body: previous.body,
                sourceIds: previous.sourceIds,
                relatedItemIds: previous.relatedItemIds,
                citations: previous.citations,
              })
                .then((restored) => {
                  setItems((prev) =>
                    prev.map((it) =>
                      it.chapterId === restored.chapterId && it.id === restored.id ? restored : it,
                    ),
                  );
                  triggerItemFlash(restored.chapterId, restored.id);
                  notifyToast("已撤销插图更改");
                })
                .catch((err) => notifyToast(`撤销失败：${String(err)}`));
            },
          },
        });
        return true;
      } catch (err) {
        notifyToast(`保存插图失败：${String(err)}`);
        return false;
      } finally {
        setSavingFigureBody(false);
      }
    },
    [bookId, triggerItemFlash],
  );

  const handleConfirmFigureInsert = useCallback(
    async (nextBody: string, proseSlotIndex: number) => {
      if (!figurePickerItem) return;
      const ok = await applyItemBodyUpdate(
        figurePickerItem,
        nextBody,
        `已附上原书插图（第 ${proseSlotIndex + 1} 段下方）`,
      );
      if (ok) {
        setFigurePickerItem(null);
      }
    },
    [figurePickerItem, applyItemBodyUpdate],
  );

  const handleRemoveFigureFromItem = useCallback(
    (item: SummaryItem, zipPath: string) => {
      const nextBody = removeFigureFromBody(item.body, zipPath);
      if (!nextBody || nextBody === item.body) return;
      void applyItemBodyUpdate(item, nextBody, "已移除卡片插图");
    },
    [applyItemBodyUpdate],
  );

  const executeSiYuanSend = async (
    item: SummaryItem,
    opts?: { targetDocId?: string; forceCreateNew?: boolean },
  ) => {
    if (!isTauriRuntime()) {
      const previewTarget = item.id || "preview-block";
      notifyToast(`已模拟写入思源笔记《${item.topicLabel || item.title}》`, {
        action: {
          label: "跳转思源",
          onClick: () => void openSiYuanNote(previewTarget),
        },
      });
      setAmbiguousState(null);
      return;
    }
    setSendingSiYuan(true);
    try {
      const res = await callIpc("siyuan_send_card", {
        bookId,
        title: item.title,
        body: item.body,
        topicLabel: item.topicLabel,
        level: item.level,
        targetDocId: opts?.targetDocId,
        forceCreateNew: opts?.forceCreateNew,
      });

      if (res.status === "ambiguous" && res.candidates && res.candidates.length > 0) {
        setAmbiguousState({ item, topic: res.topic, candidates: res.candidates });
        return;
      }

      setAmbiguousState(null);
      const docName = res.docTitle || res.topic || item.topicLabel || "思源文档";
      const dbSuffix = res.databaseLinked ? "并关联书籍数据库" : "";
      const jumpTargetId = res.blockId || res.docId;
      const toastOptions = jumpTargetId
        ? {
            action: {
              label: "跳转思源",
              onClick: () => void openSiYuanNote(jumpTargetId),
            },
          }
        : undefined;
      if (res.status === "created") {
        notifyToast(`已新建思源笔记《${docName}》${dbSuffix}`, toastOptions);
      } else if (res.status === "appended") {
        notifyToast(`已追加至思源笔记《${docName}》${dbSuffix}`, toastOptions);
      } else if (res.status === "duplicate") {
        notifyToast(
          res.databaseLinked
            ? `思源笔记《${docName}》中已存在相同条目，已关联书籍数据库`
            : `思源笔记《${docName}》中已存在相同条目`,
          toastOptions,
        );
      }
    } catch (err) {
      notifyToast(`发送思源失败：${String(err)}`);
    } finally {
      setSendingSiYuan(false);
    }
  };

  const handleAskAi = (item: SummaryItem) => {
    setActiveCard(bookId, { itemId: item.id, chapterId: item.chapterId });
    requestChatLaunch({
      bookId,
      scope: "card",
      title: item.title,
      chapterId: item.chapterId,
      cardItemId: item.id,
    });
    setAiPanelOpen(true);
  };

  // ---- Selection / formula / image quick-ask (floating pill + in-place box) ----
  const closeQuickAsk = useCallback(() => setQuickAsk(null), []);

  const resolveItemFromNode = useCallback(
    (node: Node | null): SummaryItem | null => {
      const el = (node && node.nodeType === 1 ? node : node?.parentNode) as Element | null;
      const host = el?.closest?.("[data-note-id], [data-card-id]") ?? null;
      if (!host) return null;
      const itemId = host.getAttribute("data-note-id") ?? host.getAttribute("data-card-id");
      const chapterId = host.getAttribute("data-chapter-id");
      return (
        items.find((it) => it.id === itemId && (!chapterId || it.chapterId === chapterId)) ?? null
      );
    },
    [items],
  );

  const openSummaryQuickAsk = useCallback(
    (
      payload: SelectionPayload,
      anchorRect: QuickAskAnchorRect,
      initialMode: QuickAskMode,
      item: SummaryItem | null,
      anchorRange: Range | null = null,
      originOverride?: "lightbox",
    ) => {
      const origin =
        originOverride ?? (summaryViewMode === "card" ? "summary_card" : "summary_flow");
      setQuickAsk({
        key: Date.now() + Math.random(),
        payload,
        anchorRect,
        initialMode,
        anchorRange,
        context: {
          bookId,
          origin,
          chapterId: item?.chapterId ?? activeChapterId ?? undefined,
          cardItemId: item?.id,
          cardTitle: item?.title,
        },
      });
    },
    [bookId, activeChapterId, summaryViewMode],
  );

  const handleAskElement = useCallback(
    (item: SummaryItem | null, el: HTMLElement) => {
      const payload = extractTargetPayload(el);
      if (!payload) return;
      openSummaryQuickAsk(payload, toAnchorRect(el.getBoundingClientRect()), "expanded", item);
    },
    [openSummaryQuickAsk],
  );

  const handleSummaryMouseUp = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      if (isQuickAskInteractiveTarget(event.target)) return;
      const root = docPaneRef.current;
      // Read after the browser finalizes click-to-collapse selection changes
      window.setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        const startEl = (
          range.startContainer.nodeType === 1
            ? range.startContainer
            : range.startContainer.parentNode
        ) as Element | null;
        if (!startEl?.closest?.(".note-body, .summary-card-title, .note-title")) return;
        const payload = extractSelectionPayload(sel, { root });
        const rect = getRangeAnchorRect(range);
        if (!payload || !rect) return;
        openSummaryQuickAsk(
          payload,
          rect,
          "pill",
          resolveItemFromNode(range.startContainer),
          range.cloneRange(),
        );
      }, 0);
    },
    [openSummaryQuickAsk, resolveItemFromNode],
  );

  const handleSummaryContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as Element | null;
      if (!target?.closest?.(".note-body")) return;
      if (target.closest("button")) return;
      const host =
        target.closest<HTMLElement>("[data-latex]") ??
        target.closest<HTMLElement>("figure.card-figure");
      if (!host) return;
      const payload = extractTargetPayload(host);
      if (!payload) return;
      event.preventDefault();
      openSummaryQuickAsk(
        payload,
        toAnchorRect(host.getBoundingClientRect()),
        "expanded",
        resolveItemFromNode(host),
      );
    },
    [openSummaryQuickAsk, resolveItemFromNode],
  );

  const handleLightboxAskAi = useCallback(
    (info: LightboxImageInfo) => {
      setLightboxImage(null);
      const owner =
        (currentCard && currentCard.item.body.includes(info.zipPath) ? currentCard.item : null) ??
        items.find((it) => it.body.includes(info.zipPath)) ??
        null;
      const payload = buildImagePayload([
        { imageZipPath: info.zipPath, caption: info.alt || undefined, previewSrc: info.src },
      ]);
      if (!payload) return;
      openSummaryQuickAsk(payload, viewportCenterAnchor(), "expanded", owner, null, "lightbox");
    },
    [currentCard, items, openSummaryQuickAsk],
  );

  const handleRegenerateItem = useCallback(
    (item: SummaryItem, override?: RegenerateSummaryItemOverride) => {
      setRegenMenuState(null);
      void regenerateSummaryItemGlobal(bookId, item, override);
    },
    [bookId],
  );

  const handleOpenRegenerateMenu = useCallback(
    (item: SummaryItem, event: React.MouseEvent<HTMLButtonElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      setRegenMenuState((prev) =>
        prev && prev.item.id === item.id && prev.item.chapterId === item.chapterId
          ? null
          : {
              item,
              anchorRect: {
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                left: rect.left,
              },
              triggerEl: event.currentTarget,
            },
      );
    },
    [],
  );

  const handleDismissRegenerateError = useCallback(
    (item: SummaryItem) => {
      setNoteRewriteState(makeNoteRewriteKey(bookId, item.chapterId, item.id), null);
    },
    [bookId, setNoteRewriteState],
  );

  const handleRegenerateChapter = useCallback(
    async (chapterId: string, chapterTitle: string) => {
      if (subbarDispatchStatus === "running" || regeneratingChapterId) {
        notifyToast("当前书籍已有正在运行的总结任务，请先等待完成或停止");
        return;
      }
      if (!isTauriRuntime()) {
        notifyToast(`预览模式：已模拟重生成本章「${chapterTitle}」`);
        return;
      }

      setRegeneratingChapterId(chapterId);
      try {
        const [taskList, prefs] = await Promise.all([
          callIpc("summary_tasks_list", { bookId }),
          useFolioBus.getState().dispatchPrefsLoaded
            ? Promise.resolve(useFolioBus.getState().dispatchPrefs)
            : loadDispatchPrefs().catch(() => readPersistedDispatchPrefs()),
        ]);

        const latestInteractiveTask = taskList.find(
          (t) => t.channel === "antigravity" || t.channel === "codex",
        );

        let targetProvider: AiProvider | null = null;
        let preferredModel = "";
        let preferredEffort = "";

        if (latestInteractiveTask) {
          targetProvider = latestInteractiveTask.channel === "codex" ? "codex" : "antigravity";
          preferredModel = latestInteractiveTask.modelId;
          preferredEffort = latestInteractiveTask.reasoningEffort;
        } else if (prefs.channel === "antigravity" || prefs.channel === "codex") {
          targetProvider = prefs.channel;
          preferredModel = prefs[prefs.channel].modelId;
          preferredEffort = prefs[prefs.channel].reasoningEffort;
        }

        if (!targetProvider) {
          notifyToast("本书最近使用网页 ZIP 生成，已打开生成面板以便重新导出本章");
          setBookScreen(bookId, "dispatch");
          return;
        }

        if (!preferredModel) {
          preferredModel = prefs[targetProvider].modelId;
          preferredEffort = preferredEffort || prefs[targetProvider].reasoningEffort;
        }

        let models = getInitialModelsForProvider(
          targetProvider,
          true,
          useFolioBus.getState().aiModelsByProvider[targetProvider],
        );
        if (models.length === 0) {
          models = await loadAiModels(targetProvider);
        }
        const reconciled = reconcileModelSelection(models, preferredModel, preferredEffort);

        const res = await callIpc("summary_dispatch_start", {
          bookId,
          chapterIds: [chapterId],
          channel: targetProvider,
          modelId: reconciled.modelId || undefined,
          reasoningEffort: reconciled.effort || undefined,
          regenerate: true,
        });

        const totalBatches = Math.max(1, res.task.batches.length);
        const providerName = targetProvider === "codex" ? "Codex" : "Antigravity";
        const progressText = `正在使用 ${providerName} 重新生成「${chapterTitle}」…`;
        setBookDispatchState(bookId, {
          taskId: res.task.id,
          channel: targetProvider,
          phase: "connecting",
          progressText,
          importedCount: 0,
          remaining: totalBatches,
          totalBatches,
          updatedAt: Date.now(),
          unreadAlert: false,
        });
        notifyToast(`已开始重生成本章「${chapterTitle}」（${providerName}）`, 4200);
      } catch (err) {
        notifyToast(`重生成本章失败：${err instanceof Error ? err.message : String(err)}`, 5200);
      } finally {
        setRegeneratingChapterId(null);
      }
    },
    [
      bookId,
      subbarDispatchStatus,
      regeneratingChapterId,
      loadDispatchPrefs,
      loadAiModels,
      setBookScreen,
      setBookDispatchState,
    ],
  );

  const handleSelectTocChapter = (chapter: Chapter) => {
    if (!chapter.summarized) {
      notifyToast(`「${chapter.title}」尚未总结，可点击右上角「生成」`);
      return;
    }
    const target = findFirstCardForChapterOrDescendant(cardDeck, chapters, chapter.id);
    if (!target) {
      notifyToast(`「${chapter.title}」已完成总结，本节无独立知识卡片`);
      return;
    }
    setActiveChapterId(target.chapterId);
    if (summaryViewMode === "card") {
      goToCardIndex(target.cardIndex);
      return;
    }
    const entry = cardDeck[target.cardIndex];
    activeCardRef.current = { chapterId: entry.chapterId, itemId: entry.item.id };
    const el = document.getElementById(`chapter-${target.chapterId}`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleJumpToCardItem = useCallback(
    (itemId: string, chapterId?: string) => {
      const idx = findCardIndexByItemId(cardDeck, itemId, chapterId);
      if (idx >= 0) {
        goToCardIndex(idx);
      }
    },
    [cardDeck, goToCardIndex],
  );

  const isCardChatActive = useCallback(
    (chapterId: string, itemId: string) =>
      aiPanelOpen &&
      activeCard !== null &&
      activeCard.itemId === itemId &&
      (!activeCard.chapterId || activeCard.chapterId === chapterId),
    [aiPanelOpen, activeCard],
  );

  const activeChapter = useMemo(
    () => chapters.find((c) => c.id === activeChapterId) ?? chapters[0] ?? null,
    [chapters, activeChapterId],
  );

  const summaryPageWidth = typography.pageWidth || DEFAULT_SUMMARY_PAGE_WIDTH;
  const summaryCardWidth = resolveSummaryCardWidth(summaryPageWidth);

  const summaryStyleVars = useMemo(
    () =>
      ({
        "--summary-page-width": `${summaryPageWidth}px`,
        "--summary-card-width": `${summaryCardWidth}px`,
        "--summary-font-size": `${Math.max(13, Math.min(22, typography.fontSize || 15))}px`,
        "--summary-line-height": String(typography.lineHeight || 1.85),
      }) as React.CSSProperties,
    [summaryPageWidth, summaryCardWidth, typography.fontSize, typography.lineHeight],
  );

  const isCardMode = summaryViewMode === "card";
  const progressBadgeText =
    isCardMode && cardDeck.length > 0 ? `${safeCardIndex + 1} / ${cardDeck.length}` : `${scrollPercent}%`;
  const progressBadgeTitle =
    isCardMode && cardDeck.length > 0
      ? `第 ${safeCardIndex + 1} 张 / 共 ${cardDeck.length} 张（${Math.round(((safeCardIndex + 1) / cardDeck.length) * 100)}%）`
      : `阅读进度 ${scrollPercent}%`;

  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  // Track workspace width continuously so Citation Peek opens directly in floating-right mode
  // on wide screens without shifting the centered summary card.
  useIsomorphicLayoutEffect(() => {
    const el = workspaceRef.current;
    if (!el) return;
    const updateWidth = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      setWorkspaceWidth((prev) => (prev === next ? prev : next));
    };
    updateWidth();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateWidth);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", updateWidth);
    return () => window.removeEventListener("resize", updateWidth);
  }, []);

  return (
    <div ref={workspaceRef} className="workspace" style={summaryStyleVars}>
      {/* Collapsible Left Chapter TOC Rail */}
      <aside className={`toc-rail ${tocOpen ? "open" : ""}`} aria-label="章节目录">
        <div className="toc-inner">
          <div className="toc-head">章节目录</div>
          {chapters.map((chapter) => {
            const isActive = activeChapterId === chapter.id;
            return (
              <button
                key={chapter.id}
                type="button"
                className={`toc-item ${isActive ? "active" : ""}`}
                onClick={() => handleSelectTocChapter(chapter)}
                title={chapter.title}
              >
                <span className="folio-truncate">{chapter.title}</span>
                <span
                  className={`toc-dot ${chapter.summarized ? "" : "pending"}`}
                  title={chapter.summarized ? "已总结" : "未总结"}
                />
              </button>
            );
          })}
        </div>
      </aside>

      {/* Single Clean Inset Document Sheet */}
      <div
        ref={docPaneRef}
        className="doc-pane"
        onMouseUp={handleSummaryMouseUp}
        onContextMenu={handleSummaryContextMenu}
      >
        <SummarySubbar
          tocOpen={tocOpen}
          chapterTitle={activeChapter?.title || book?.title || "总结阅读"}
          progressText={progressBadgeText}
          progressTitle={progressBadgeTitle}
          summaryViewMode={summaryViewMode}
          showSummaryTitle={showSummaryTitle}
          summaryTitlePosition={summaryTitlePosition}
          showCitations={showCitations}
          aiPanelOpen={aiPanelOpen}
          dispatchStatus={subbarDispatchStatus}
          onToggleToc={toggleToc}
          onViewModeChange={handleViewModeChange}
          onTitlePosChange={handleTitlePosChange}
          onToggleCitations={handleToggleCitations}
          onOpenDispatch={() => setBookScreen(bookId, "dispatch")}
          onOpenEpub={() => {
            if (isTauriRuntime()) {
              void callIpc("books_update_meta", { bookId, lastView: "epub" }).catch(() => {});
            }
            setBookScreen(bookId, "epub");
          }}
          onToggleAiPanel={() => {
            if (aiPanelOpen) {
              setAiPanelOpen(false);
              setActiveCard(bookId, null);
            } else {
              setAiPanelOpen(true);
            }
          }}
        />

        {loading ? (
          <main className="summary-scroll">
            <div
              style={{
                padding: "48px 0",
                textAlign: "center",
                fontSize: 12.5,
                color: "var(--savor-ink-3)",
              }}
            >
              正在加载原子笔记…
            </div>
          </main>
        ) : chapterGroups.length === 0 ? (
          <main className="summary-scroll">
            <div
              style={{
                maxWidth: 420,
                margin: "64px auto",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
              }}
            >
              <Sparkles size={24} strokeWidth={1.6} style={{ color: "var(--savor-ink-3)" }} />
              <div className="folio-heading" style={{ fontSize: 15, fontWeight: 650 }}>
                本书尚无总结笔记
              </div>
              <div style={{ fontSize: 12.5, color: "var(--savor-ink-3)", lineHeight: 1.6 }}>
                可勾选章节通过 Antigravity、Codex 或 Gemini 网页 Task ZIP 生成带精确引用的原子笔记。
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <button
                  type="button"
                  className="btn-filled"
                  onClick={() => setBookScreen(bookId, "dispatch")}
                >
                  去生成总结
                </button>
                <button
                  type="button"
                  className="btn-tonal surface"
                  onClick={() => setBookScreen(bookId, "epub")}
                >
                  <BookOpen size={13} /> 阅读 EPUB 原文
                </button>
              </div>
            </div>
          </main>
        ) : isCardMode && currentCard ? (
          (() => {
            const rwState =
              noteRewriteByKey[
                makeNoteRewriteKey(bookId, currentCard.chapterId, currentCard.item.id)
              ];
            return (
              <SingleCardView
                bookId={bookId}
                entry={currentCard}
                showSummaryTitle={showSummaryTitle}
                showTopicLabel={showTopicLabel}
                isChatActive={isCardChatActive(currentCard.chapterId, currentCard.item.id)}
                isFindFlashed={flashedCardKey === currentCard.cardKey}
                isRegenerating={rwState?.status === "running"}
                regenerateStartedAt={rwState?.status === "running" ? rwState.updatedAt : null}
                regenerateError={rwState?.status === "error" ? (rwState.error ?? "请重试") : null}
                regenerateModelLabel={activeRewriteModelLabel}
                transitionDirection={cardTransition.direction}
                chapterChanged={cardTransition.chapterChanged}
                onPrev={() => goToCardIndex(safeCardIndex - 1, "prev")}
                onNext={() => goToCardIndex(safeCardIndex + 1, "next")}
                onJumpToItem={handleJumpToCardItem}
                onCopy={handleCopyCard}
                onSendSiYuan={(it) => void executeSiYuanSend(it)}
                onOpenFigurePicker={(it) => setFigurePickerItem(it)}
                onRemoveFigure={handleRemoveFigureFromItem}
                onImageClick={(info) => setLightboxImage(info)}
                onRegenerate={handleRegenerateItem}
                onRegenerateContextMenu={handleOpenRegenerateMenu}
                onDismissRegenerateError={handleDismissRegenerateError}
                onAskAi={handleAskAi}
                onAskImage={handleAskElement}
                onAskFormula={handleAskElement}
                sourceOrder={sourceOrder}
                onCiteClick={(sourceId, sourceIds) => openCitationPeek(bookId, sourceId, sourceIds)}
              />
            );
          })()
        ) : (
          <main
            ref={scrollRef}
            className="summary-scroll"
            onScroll={handleScroll}
          >
            <article className="summary-article">
              {chapterGroups.map((group) => (
                <div
                  key={group.chapterId}
                  id={`chapter-${group.chapterId}`}
                  className="chapter-section"
                >
                  <div className="chapter-banner">
                    <div className="chapter-banner-main">
                      <div className="chapter-kicker folio-tabular">
                        {book?.title ? `${book.title} · ` : ""}第 {group.chapterIndex} 章 · {group.items.length} 条原子笔记
                      </div>
                      <h1 className="chapter-title folio-heading">{group.chapterTitle}</h1>
                    </div>
                    <button
                      type="button"
                      className="btn-tonal chapter-regen-btn"
                      disabled={
                        subbarDispatchStatus === "running" ||
                        regeneratingChapterId === group.chapterId
                      }
                      title="使用本书最近一次总结的通道与模型重新生成本章全部原子笔记"
                      onClick={() =>
                        void handleRegenerateChapter(group.chapterId, group.chapterTitle)
                      }
                    >
                      <RotateCw
                        size={12}
                        strokeWidth={1.9}
                        className={
                          regeneratingChapterId === group.chapterId ? "folio-spin" : undefined
                        }
                      />
                      <span>
                        {regeneratingChapterId === group.chapterId ? "正在启动…" : "重生成本章"}
                      </span>
                    </button>
                  </div>

                  {group.items.map((item, idx) => {
                    const nextItem = group.items[idx + 1];
                    const hasSubordinate = item.level === 5 && nextItem?.level === 6;
                    const needsGroupSep = item.level === 6 && nextItem?.level === 5;
                    const cardKey = makeSummaryCardKey(group.chapterId, item.id);
                    const rwState =
                      noteRewriteByKey[makeNoteRewriteKey(bookId, group.chapterId, item.id)];
                    return (
                      <React.Fragment key={cardKey}>
                        <NoteFlowItem
                          bookId={bookId}
                          item={item}
                          hasSubordinate={hasSubordinate}
                          isChatActive={isCardChatActive(group.chapterId, item.id)}
                          isFindFlashed={flashedCardKey === cardKey}
                          isRegenerating={rwState?.status === "running"}
                          regenerateStartedAt={
                            rwState?.status === "running" ? rwState.updatedAt : null
                          }
                          regenerateError={
                            rwState?.status === "error" ? (rwState.error ?? "请重试") : null
                          }
                          regenerateModelLabel={activeRewriteModelLabel}
                          onCopy={handleCopyCard}
                          onSendSiYuan={(it) => void executeSiYuanSend(it)}
                          onOpenFigurePicker={(it) => setFigurePickerItem(it)}
                          onRemoveFigure={handleRemoveFigureFromItem}
                          onImageClick={(info) => setLightboxImage(info)}
                          onRegenerate={handleRegenerateItem}
                          onRegenerateContextMenu={handleOpenRegenerateMenu}
                          onDismissRegenerateError={handleDismissRegenerateError}
                          onAskAi={handleAskAi}
                          onAskImage={handleAskElement}
                          onAskFormula={handleAskElement}
                          sourceOrder={sourceOrder}
                          onCiteClick={(sourceId, sourceIds) => openCitationPeek(bookId, sourceId, sourceIds)}
                        />
                        {needsGroupSep && <div className="group-sep" />}
                      </React.Fragment>
                    );
                  })}
                </div>
              ))}
            </article>
          </main>
        )}
      </div>

      {/* Unified Right AI Chat Panel */}
      {aiPanelOpen && (
        <AiChatPanel
          bookId={bookId}
          currentChapterId={activeChapterId}
          currentChapterTitle={activeChapter?.title ?? null}
        />
      )}

      {/* Non-obscuring Right-side Citation Peek Pane (floats in right margin on wide screens) */}
      {peekCitation && (
        <CitationPeekDrawer
          bookId={peekCitation.bookId}
          sourceId={peekCitation.sourceId}
          sourceIds={peekCitation.sourceIds}
          overlayRight={aiPanelOpen}
          workspaceWidth={workspaceWidth}
          tocOpen={tocOpen}
          cardMaxWidth={isCardMode ? summaryCardWidth : summaryPageWidth}
          allowFloating
        />
      )}

      {/* SiYuan Ambiguous Candidate Picker */}
      {ambiguousState && (
        <SiYuanCandidateModal
          item={ambiguousState.item}
          topic={ambiguousState.topic}
          candidates={ambiguousState.candidates}
          busy={sendingSiYuan}
          onSelectDoc={(docId) => void executeSiYuanSend(ambiguousState.item, { targetDocId: docId })}
          onForceCreateNew={() =>
            void executeSiYuanSend(ambiguousState.item, { forceCreateNew: true })
          }
          onClose={() => setAmbiguousState(null)}
        />
      )}

      {/* Manual EPUB Figure Picker Modal */}
      {figurePickerItem && (
        <CardFigurePickerModal
          bookId={bookId}
          item={figurePickerItem}
          busy={savingFigureBody}
          onConfirm={(nextBody, slotIdx) => void handleConfirmFigureInsert(nextBody, slotIdx)}
          onClose={() => setFigurePickerItem(null)}
        />
      )}

      {/* Full-size EPUB Figure Lightbox */}
      {lightboxImage && (
        <CardFigureLightbox
          image={lightboxImage}
          onClose={() => setLightboxImage(null)}
          onAskAi={handleLightboxAskAi}
        />
      )}

      {/* Selection / Formula / Figure Quick-Ask (floating pill + in-place single-line box) */}
      {quickAsk && (
        <QuickAskOverlay
          key={quickAsk.key}
          payload={quickAsk.payload}
          anchorRect={quickAsk.anchorRect}
          anchorRange={quickAsk.anchorRange}
          initialMode={quickAsk.initialMode}
          context={quickAsk.context}
          targetLabels={resolveQuickAskTargetLabels(quickAsk.context.origin, {
            aiPanelOpen,
            hasCard: Boolean(quickAsk.context.cardItemId),
          })}
          onClose={closeQuickAsk}
        />
      )}

      {/* Right-click Model & Reasoning Effort Selector for Single-Note Regenerate */}
      {regenMenuState && (
        <NoteRegeneratePopover
          item={regenMenuState.item}
          anchorRect={regenMenuState.anchorRect}
          triggerEl={regenMenuState.triggerEl}
          isRegenerating={
            noteRewriteByKey[
              makeNoteRewriteKey(bookId, regenMenuState.item.chapterId, regenMenuState.item.id)
            ]?.status === "running"
          }
          onTriggerRegenerate={handleRegenerateItem}
          onClose={() => setRegenMenuState(null)}
        />
      )}
    </div>
  );
}
