import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderPlus,
  Layers,
  LayoutGrid,
  List,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  X,
} from "lucide-react";
import type {
  MobileBookRecord,
  MobileBookView,
  MobileReaderSettings,
  MobileShelfSortMode,
  MobileSyncStatusState,
} from "@shared/contracts";
import { BACK_PRIORITY, useBackHandler } from "../components/backStack";
import { BookCover, BookRowSwatch } from "../components/BookCover";
import { BottomSheet } from "../components/BottomSheet";
import { buildMobileCardDeck, resolveInitialMobileCardIndex } from "../components/cardDeck";
import { useMobileService } from "../components/serviceContext";
import {
  MOBILE_DEFAULT_GROUP_ID,
  MOBILE_DEFAULT_GROUP_LABEL,
  MOBILE_DONE_GROUP_ID,
  collectMobileActiveGroups,
  collectMobileAllCustomGroups,
  countMobileDefaultBooks,
  filterMobileShelfBooks,
  getMobileDisplayGroupName,
  isMobileBookDone,
  isMobileDefaultGroupName,
  isMobileDoneGroupName,
} from "../components/shelfFilters";
import { showToast } from "../components/toast";

const DEFAULT_GROUP_ID = MOBILE_DEFAULT_GROUP_ID;
const DEFAULT_GROUP_LABEL = MOBILE_DEFAULT_GROUP_LABEL;
const DONE_GROUP_ID = MOBILE_DONE_GROUP_ID;
const isDoneGroupName = isMobileDoneGroupName;
const isDefaultGroupName = isMobileDefaultGroupName;
const isBookDone = isMobileBookDone;
const getDisplayGroupName = getMobileDisplayGroupName;

function getProgressPercent(book: MobileBookRecord): number {
  const raw = book.readingProgress <= 1 ? book.readingProgress * 100 : book.readingProgress;
  return Math.max(0, Math.min(100, Math.round(raw || 0)));
}

function getBookSubLabel(book: MobileBookRecord): string {
  if (book.cardsCount > 0) return `${book.cardsCount} 卡`;
  if (book.hasEpub) return "EPUB";
  return "待同步";
}

function formatSyncShortTime(ts: number | null): string {
  if (!ts) return "尚未同步";
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 1) return "刚刚同步";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function shouldRenderSyncStatusDot(phase: MobileSyncStatusState["phase"]): boolean {
  return phase === "error" || phase === "warning";
}

const SORT_OPTIONS: ReadonlyArray<{ value: MobileShelfSortMode; label: string; desc: string }> = [
  { value: "recent", label: "最近阅读", desc: "按最近打开或阅读进度更新时间排序" },
  { value: "title", label: "按书名", desc: "按书名拼音字母顺序排列" },
  { value: "author", label: "按作者", desc: "按作者姓名顺序排列" },
  { value: "added", label: "最近加入", desc: "按同步入库时间从新到旧排序" },
];

const PULL_REFRESH_THRESHOLD_PX = 56;
const PULL_REFRESH_MAX_PX = 84;

export interface BookshelfScreenProps {
  books: MobileBookRecord[];
  loading: boolean;
  settings: MobileReaderSettings;
  syncStatus: MobileSyncStatusState;
  onRefreshBooks: () => Promise<void>;
  onUpdateBooksLocal: (updater: (prev: MobileBookRecord[]) => MobileBookRecord[]) => void;
  onPatchSettings: (patch: Partial<MobileReaderSettings>) => void;
  onOpenBook: (bookHash: string, view: MobileBookView) => void;
  onOpenSettings: (section?: "webdav" | "siyuan" | "ai") => void;
}

export function BookshelfScreen({
  books,
  loading,
  settings,
  syncStatus,
  onRefreshBooks,
  onUpdateBooksLocal,
  onPatchSettings,
  onOpenBook,
  onOpenSettings,
}: BookshelfScreenProps) {
  const service = useMobileService();

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<string>(DEFAULT_GROUP_ID);
  const [actionBook, setActionBook] = useState<MobileBookRecord | null>(null);
  const [groupEditBook, setGroupEditBook] = useState<MobileBookRecord | null>(null);
  const [groupDraft, setGroupDraft] = useState("");
  const [sortSheetOpen, setSortSheetOpen] = useState(false);
  const [continueHint, setContinueHint] = useState<string>("");
  const [pullDistance, setPullDistance] = useState(0);
  const [, setRelativeTick] = useState(0);

  const hydratedRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const shelfScrollRef = useRef<HTMLElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Lightweight 60s tick keeps the relative "刚刚同步 / X 分钟前" label fresh
  // without re-fetching anything. Only runs once a sync has actually happened.
  useEffect(() => {
    if (!syncStatus.lastSyncAt) return;
    const timer = setInterval(() => {
      setRelativeTick((tick) => tick + 1);
    }, 60_000);
    return () => clearInterval(timer);
  }, [syncStatus.lastSyncAt]);

  useBackHandler(
    BACK_PRIORITY.INLINE_SEARCH,
    () => {
      setSearchOpen(false);
      setQuery("");
      return true;
    },
    searchOpen,
  );

  // Lazy cover & author extraction for books missing metadata (unmount-scoped guard avoids dropping results on concurrent setBooks)
  useEffect(() => {
    const candidates = books
      .filter((b) => b.hasEpub && (!b.coverDataUrl || !b.author) && !hydratedRef.current.has(b.id))
      .slice(0, 8);
    if (candidates.length === 0) return;

    for (const book of candidates) {
      hydratedRef.current.add(book.id);
      void service
        .ensureBookCoverAndAuthor(book.id)
        .then((meta) => {
          if (!mountedRef.current) return;
          if (!meta.coverDataUrl && !meta.author) return;
          onUpdateBooksLocal((prev) =>
            prev.map((item) =>
              item.id === book.id
                ? {
                    ...item,
                    coverDataUrl: meta.coverDataUrl ?? item.coverDataUrl,
                    author: meta.author || item.author,
                  }
                : item,
            ),
          );
        })
        .catch(() => {
          hydratedRef.current.delete(book.id);
        });
    }
  }, [books, service, onUpdateBooksLocal]);

  const activeGroups = useMemo(() => collectMobileActiveGroups(books), [books]);
  const allCustomGroups = useMemo(() => collectMobileAllCustomGroups(books), [books]);
  const doneCount = useMemo(() => books.filter((b) => isBookDone(b)).length, [books]);
  const defaultBookCount = useMemo(() => countMobileDefaultBooks(books), [books]);

  useEffect(() => {
    if (
      activeGroup !== DEFAULT_GROUP_ID &&
      activeGroup !== DONE_GROUP_ID &&
      !activeGroups.includes(activeGroup)
    ) {
      setActiveGroup(DEFAULT_GROUP_ID);
    }
  }, [activeGroup, activeGroups]);

  const continueBook = useMemo(() => {
    const opened = books.filter((b) => b.lastOpenedAt !== null);
    if (opened.length === 0) return null;
    const activeOpened = opened.filter((b) => !isBookDone(b));
    const pool = activeOpened.length > 0 ? activeOpened : opened;
    return [...pool].sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))[0] ?? null;
  }, [books]);

  // Enrich the compact "Continue Reading" card with the exact last-read card or chapter title from local storage
  useEffect(() => {
    if (!continueBook) {
      setContinueHint("");
      return;
    }
    let cancelled = false;
    const preferred =
      continueBook.lastView === "summary" && continueBook.hasSnapshot
        ? "summary"
        : continueBook.lastView === "epub" && continueBook.hasEpub
          ? "epub"
          : continueBook.hasSnapshot
            ? "summary"
            : "epub";

    void service
      .getBookDetail(continueBook.id)
      .then((detail) => {
        if (cancelled || !detail) return;
        if (preferred === "summary" && detail.snapshot) {
          const deck = buildMobileCardDeck(detail.snapshot);
          if (deck.length > 0) {
            const idx = resolveInitialMobileCardIndex(deck, detail.cardProgress);
            const entry = deck[idx];
            if (entry) {
              setContinueHint(entry.item.title || entry.chapterTitle);
              return;
            }
          }
        }
        if (detail.epubProgress && detail.snapshot?.directory?.length) {
          const chIdx = detail.epubProgress.chapterIndex ?? 0;
          const dir =
            detail.snapshot.directory.find((d) => d.chapterIndex === chIdx) ??
            detail.snapshot.directory[chIdx];
          if (dir?.title) {
            setContinueHint(dir.title);
            return;
          }
        }
        setContinueHint("");
      })
      .catch(() => {
        if (!cancelled) setContinueHint("");
      });

    return () => {
      cancelled = true;
    };
  }, [
    continueBook?.id,
    continueBook?.lastView,
    continueBook?.lastOpenedAt,
    continueBook?.readingProgress,
    service,
  ]);

  const filteredAndSortedBooks = useMemo(() => {
    const list = filterMobileShelfBooks(books, { activeGroup, query });

    const sortMode = settings.shelfSortMode;
    return [...list].sort((a, b) => {
      if (sortMode === "title") {
        return a.title.localeCompare(b.title, "zh-Hans-CN");
      }
      if (sortMode === "author") {
        return (a.author || "zzz").localeCompare(b.author || "zzz", "zh-Hans-CN");
      }
      if (sortMode === "added") {
        return (b.addedAt || 0) - (a.addedAt || 0);
      }
      // default: recent
      const timeA = a.lastOpenedAt ?? a.addedAt ?? 0;
      const timeB = b.lastOpenedAt ?? b.addedAt ?? 0;
      return timeB - timeA;
    });
  }, [books, activeGroup, query, settings.shelfSortMode]);

  const resolvePreferredView = (book: MobileBookRecord): MobileBookView => {
    if (book.lastView === "summary" && book.hasSnapshot) return "summary";
    if (book.lastView === "epub" && book.hasEpub) return "epub";
    if (book.hasSnapshot) return "summary";
    return "epub";
  };

  const handleTriggerSync = async () => {
    if (!syncStatus.connected) {
      onOpenSettings("webdav");
      return;
    }
    if (syncStatus.busy) return;
    try {
      const res = await service.triggerSync("manual");
      await onRefreshBooks();
      if (res.error) {
        showToast(`同步失败：${res.error}`);
      } else {
        showToast("书架同步完成");
      }
    } catch (err) {
      showToast(`同步失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const startLongPress = (book: MobileBookRecord, x: number, y: number) => {
    longPressTriggeredRef.current = false;
    longPressOriginRef.current = { x, y };
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      longPressTriggeredRef.current = true;
      setActionBook(book);
    }, 480);
  };

  const moveLongPress = (x: number, y: number) => {
    if (!longPressOriginRef.current || !longPressTimerRef.current) return;
    const dx = Math.abs(x - longPressOriginRef.current.x);
    const dy = Math.abs(y - longPressOriginRef.current.y);
    if (dx > 10 || dy > 10) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const endLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  };

  const handleCardClick = (book: MobileBookRecord) => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
    onOpenBook(book.id, resolvePreferredView(book));
  };

  const applyMetaUpdate = useCallback(
    async (bookHash: string, patch: { groupName?: string; completed?: boolean }) => {
      const updated = await service.updateBookMeta(bookHash, patch);
      onUpdateBooksLocal((prev) => prev.map((b) => (b.id === bookHash ? updated : b)));
      return updated;
    },
    [service, onUpdateBooksLocal],
  );

  const handleToggleCompleted = async (book: MobileBookRecord) => {
    const wasDone = isBookDone(book);
    const nextCompleted = !wasDone;
    const prevCompleted = book.completed;
    const prevGroup = book.groupName;
    const nextGroup = !nextCompleted && isDoneGroupName(book.groupName) ? "" : undefined;
    setActionBook(null);

    try {
      await applyMetaUpdate(book.id, {
        completed: nextCompleted,
        ...(nextGroup !== undefined ? { groupName: nextGroup } : {}),
      });
      showToast(
        nextCompleted ? `已将《${book.title}》标记为已完结` : `已取消《${book.title}》的完结标记`,
        {
          action: {
            label: "撤销",
            onClick: async () => {
              await applyMetaUpdate(book.id, {
                completed: prevCompleted,
                groupName: prevGroup,
              });
              showToast("已撤销状态更改");
            },
          },
        },
      );
    } catch (err) {
      showToast(`更新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveGroup = async (targetGroup: string) => {
    if (!groupEditBook) return;
    const target = groupEditBook;
    const trimmed = targetGroup.trim();
    const wasDone = isBookDone(target);
    try {
      if (isDoneGroupName(trimmed)) {
        await applyMetaUpdate(target.id, { completed: true });
        showToast(`已将《${target.title}》移入「已完结」`);
      } else {
        const normalized = isDefaultGroupName(trimmed) ? "" : trimmed;
        await applyMetaUpdate(target.id, {
          groupName: normalized,
          ...(wasDone ? { completed: false } : {}),
        });
        showToast(
          normalized ? `已分组至「${normalized}」` : `已移回「${DEFAULT_GROUP_LABEL}」分组`,
        );
      }
      setGroupEditBook(null);
      setGroupDraft("");
    } catch (err) {
      showToast(`分组保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleShelfTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1 || syncStatus.busy) return;
    const scroller = shelfScrollRef.current;
    if (!scroller || scroller.scrollTop > 0) return;
    pullStartYRef.current = e.touches[0].clientY;
  };

  const handleShelfTouchMove = (e: React.TouchEvent) => {
    const startY = pullStartYRef.current;
    if (startY === null || e.touches.length !== 1) return;
    const scroller = shelfScrollRef.current;
    if (!scroller || scroller.scrollTop > 0) {
      pullStartYRef.current = null;
      setPullDistance(0);
      return;
    }
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0) {
      setPullDistance(0);
      return;
    }
    const damped = Math.min(PULL_REFRESH_MAX_PX, Math.round(dy * 0.45));
    setPullDistance(damped);
  };

  const handleShelfTouchEnd = () => {
    const reached = pullDistance >= PULL_REFRESH_THRESHOLD_PX;
    pullStartYRef.current = null;
    setPullDistance(0);
    if (reached && !syncStatus.busy) {
      void handleTriggerSync();
    }
  };

  const isListView = settings.shelfViewMode === "list";
  const activeSortLabel =
    SORT_OPTIONS.find((opt) => opt.value === settings.shelfSortMode)?.label ?? "最近阅读";

  return (
    <div className="m-screen" data-screen="bookshelf">
      {/* Top Bar */}
      <header className="m-topbar">
        <div className="m-topbar-row">
          <div className="m-topbar-left">
            <div className="m-brand-wrap">
              <span className="m-brand-pill">写味</span>
              <span className="m-topbar-title m-brand-wordmark">Folio</span>
            </div>
          </div>

          <div className="m-topbar-right">
            <button
              type="button"
              className={`m-icon-btn ${searchOpen ? "active" : ""}`}
              aria-label="搜索书架"
              onClick={() => {
                setSearchOpen((prev) => {
                  if (prev) setQuery("");
                  return !prev;
                });
              }}
            >
              <Search size={19} strokeWidth={1.9} />
            </button>

            <button
              type="button"
              className="m-icon-btn"
              aria-label={syncStatus.connected ? "立即同步书架" : "配置云端同步"}
              title={
                syncStatus.connected
                  ? `${syncStatus.progressText || formatSyncShortTime(syncStatus.lastSyncAt)}`
                  : "未连接云端同步"
              }
              onClick={() => void handleTriggerSync()}
            >
              <RefreshCw
                size={19}
                strokeWidth={1.9}
                className={syncStatus.busy ? "m-spin" : ""}
              />
              {shouldRenderSyncStatusDot(syncStatus.phase) && (
                <span className={`m-status-dot ${syncStatus.phase}`} aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              className="m-icon-btn"
              aria-label="打开设置"
              onClick={() => onOpenSettings()}
            >
              <Settings size={19} strokeWidth={1.9} />
            </button>
          </div>
        </div>

        {/* Expandable Real-Time Search Bar */}
        {searchOpen && (
          <div className="m-search-strip">
            <div className="m-search-input-wrap">
              <Search size={15} strokeWidth={2} />
              <input
                type="search"
                autoFocus
                value={query}
                placeholder="搜索书名或作者…"
                aria-label="搜索书名或作者"
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="m-icon-btn"
                  style={{ width: 32, height: 32, minWidth: 32, minHeight: 32 }}
                  aria-label="清空输入"
                  onClick={() => setQuery("")}
                >
                  <X size={15} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="m-btn-tonal"
              style={{ minHeight: 40, padding: "0 12px" }}
              onClick={() => {
                setSearchOpen(false);
                setQuery("");
              }}
            >
              取消
            </button>
          </div>
        )}
      </header>

      {/* Horizontal Scrollable Savor Group Pills */}
      {books.length > 0 && (
        <nav className="m-group-bar" role="tablist" aria-label="书籍分组">
          <button
            type="button"
            role="tab"
            aria-selected={activeGroup === DEFAULT_GROUP_ID}
            className={`m-group-pill ${activeGroup === DEFAULT_GROUP_ID ? "active" : ""}`}
            onClick={() => setActiveGroup(DEFAULT_GROUP_ID)}
          >
            {DEFAULT_GROUP_LABEL}
          </button>

          {activeGroups.map((group) => (
            <button
              key={group}
              type="button"
              role="tab"
              aria-selected={activeGroup === group}
              className={`m-group-pill ${activeGroup === group ? "active" : ""}`}
              onClick={() => setActiveGroup(group)}
            >
              {group}
            </button>
          ))}

          <span className="m-group-divider" aria-hidden="true" />

          <button
            type="button"
            role="tab"
            aria-selected={activeGroup === DONE_GROUP_ID}
            className={`m-group-pill done ${activeGroup === DONE_GROUP_ID ? "active" : ""}`}
            onClick={() => setActiveGroup(DONE_GROUP_ID)}
          >
            <CheckCircle2 size={14} strokeWidth={2} />
            <span>已完结</span>
            <span className="m-group-count folio-tabular">{doneCount}</span>
          </button>
        </nav>
      )}

      {/* Main Bookshelf Scroll Container with Pull-to-Refresh */}
      <main
        ref={shelfScrollRef}
        className="m-shelf-scroll"
        onTouchStart={handleShelfTouchStart}
        onTouchMove={handleShelfTouchMove}
        onTouchEnd={handleShelfTouchEnd}
        onTouchCancel={handleShelfTouchEnd}
      >
        {pullDistance > 6 && (
          <div
            className="m-pull-indicator"
            style={{ height: pullDistance, opacity: Math.min(1, pullDistance / 36) }}
            aria-live="polite"
          >
            <RefreshCw
              size={15}
              strokeWidth={2}
              style={{
                transform: `rotate(${Math.min(180, Math.round((pullDistance / PULL_REFRESH_THRESHOLD_PX) * 180))}deg)`,
                transition: "transform 80ms linear",
              }}
            />
            <span>
              {pullDistance >= PULL_REFRESH_THRESHOLD_PX
                ? syncStatus.connected
                  ? "松手立即同步书架"
                  : "松手配置云端同步"
                : "下拉同步书架"}
            </span>
          </div>
        )}
        {syncStatus.error && (
          <div className="m-sync-banner error" role="alert">
            <span className="folio-truncate">同步异常：{syncStatus.error}</span>
            <button
              type="button"
              className="m-chip-inner"
              onClick={() => onOpenSettings("webdav")}
            >
              检查配置
            </button>
          </div>
        )}

        {syncStatus.busy && (
          <div className="m-sync-banner">
            <span>{syncStatus.progressText || "正在同步云端书库…"}</span>
            <RefreshCw size={14} className="m-spin" />
          </div>
        )}

        {loading ? (
          <div className="m-empty-state">
            <div style={{ fontSize: 14, color: "var(--savor-ink-3)" }}>正在加载离线书架…</div>
          </div>
        ) : books.length === 0 ? (
          <div className="m-empty-state">
            <div className="m-empty-icon">
              <Cloud size={28} strokeWidth={1.8} />
            </div>
            <div className="folio-heading" style={{ fontSize: 17, fontWeight: 700, color: "var(--savor-ink)" }}>
              {syncStatus.connected ? "书架还是空的" : "连接云端存储同步你的 Folio 书库"}
            </div>
            <div style={{ fontSize: 13.5, color: "var(--savor-ink-2)", lineHeight: 1.6, maxWidth: 300 }}>
              {syncStatus.connected
                ? "在电脑端 Folio 开启同步后，点击下方按钮即可拉取 EPUB 原文、单卡总结与阅读进度。"
                : "手机版书籍统一由桌面端 Folio 通过七牛云 / S3 或坚果云同步下发，支持离线单卡精读、EPUB 原文高亮与思源笔记直连。"}
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 6 }}>
              {syncStatus.connected ? (
                <button
                  type="button"
                  className="m-btn-filled"
                  onClick={() => void handleTriggerSync()}
                >
                  <RefreshCw size={16} />
                  <span>立即同步书库</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="m-btn-filled"
                  onClick={() => onOpenSettings("webdav")}
                >
                  <Cloud size={16} />
                  <span>配置云端同步</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Compact Continue Reading Card with last-read card/chapter context */}
            {continueBook && !query.trim() && activeGroup === DEFAULT_GROUP_ID && (
              <button
                type="button"
                className="m-continue-card"
                aria-label={`继续阅读 ${continueBook.title}`}
                onClick={() => onOpenBook(continueBook.id, resolvePreferredView(continueBook))}
              >
                <div className="m-continue-cover">
                  <BookCover book={continueBook} compact />
                </div>
                <div className="m-continue-body">
                  <div className="m-continue-kicker">
                    <span>继续阅读</span>
                    <span className="m-view-badge">
                      {resolvePreferredView(continueBook) === "summary" ? "总结" : "原文"}
                    </span>
                    <span className="folio-tabular" style={{ marginLeft: "auto", fontWeight: 600 }}>
                      {getProgressPercent(continueBook)}%
                    </span>
                  </div>
                  <div
                    className="folio-truncate"
                    style={{ fontSize: 14.5, fontWeight: 700, color: "var(--savor-ink)" }}
                  >
                    {continueBook.title}
                  </div>
                  <div
                    className="folio-truncate"
                    style={{ fontSize: 12, color: "var(--savor-ink-3)" }}
                  >
                    {continueHint
                      ? `上次读至 · ${continueHint}`
                      : continueBook.author || "未知作者"}
                  </div>
                  <div className="m-prog-track" style={{ marginTop: 2 }}>
                    <div
                      className="m-prog-fill"
                      style={{ width: `${getProgressPercent(continueBook)}%` }}
                    />
                  </div>
                </div>
                <ChevronRight
                  size={16}
                  strokeWidth={1.9}
                  style={{ color: "var(--savor-ink-3)", flexShrink: 0 }}
                  aria-hidden="true"
                />
              </button>
            )}

            {/* Controls Row: Count + Custom Savor Sort Trigger + View Mode Toggle */}
            <div className="m-shelf-controls">
              <span className="m-shelf-count folio-tabular">
                共 {filteredAndSortedBooks.length} 本 · {formatSyncShortTime(syncStatus.lastSyncAt)}
              </span>

              <div className="m-shelf-controls-right">
                <button
                  type="button"
                  className="m-sort-trigger"
                  aria-label="书籍排序方式"
                  aria-haspopup="dialog"
                  aria-expanded={sortSheetOpen}
                  onClick={() => setSortSheetOpen(true)}
                >
                  <span>{activeSortLabel}</span>
                  <ChevronDown size={14} strokeWidth={2} />
                </button>

                <button
                  type="button"
                  className="m-icon-btn"
                  aria-label={isListView ? "切换为三列书封网格" : "切换为紧凑列表"}
                  onClick={() =>
                    onPatchSettings({
                      shelfViewMode: isListView ? "grid" : "list",
                    })
                  }
                >
                  {isListView ? (
                    <LayoutGrid size={18} strokeWidth={1.9} />
                  ) : (
                    <List size={18} strokeWidth={1.9} />
                  )}
                </button>
              </div>
            </div>

            {filteredAndSortedBooks.length === 0 ? (
              <div className="m-empty-state" style={{ padding: "40px 16px" }}>
                {activeGroup === DONE_GROUP_ID ? (
                  <div style={{ fontSize: 13.5, color: "var(--savor-ink-3)" }}>
                    暂无已完结书籍，长按图书卡片可标记为完结
                  </div>
                ) : activeGroup === DEFAULT_GROUP_ID &&
                  defaultBookCount === 0 &&
                  activeGroups.length > 0 &&
                  !query.trim() ? (
                  <>
                    <div style={{ fontSize: 13.5, color: "var(--savor-ink-3)" }}>
                      「{DEFAULT_GROUP_LABEL}」分组暂无书籍，其余书籍已归入其他分组
                    </div>
                    <div className="m-preset-chips" style={{ justifyContent: "center" }}>
                      {activeGroups.map((g) => (
                        <button
                          key={g}
                          type="button"
                          className="m-preset-chip"
                          onClick={() => setActiveGroup(g)}
                        >
                          查看「{g}」
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: 13.5, color: "var(--savor-ink-3)" }}>
                    没有符合当前筛选条件的书籍
                  </div>
                )}
              </div>
            ) : !isListView ? (
              /* Default 3-Column Compact Cover Grid */
              <div className="m-book-grid">
                {filteredAndSortedBooks.map((book) => {
                  const prog = getProgressPercent(book);
                  const done = isBookDone(book);
                  return (
                    <div
                      key={book.id}
                      className="m-book-card"
                      onTouchStart={(e) => {
                        const t = e.touches[0];
                        if (t) startLongPress(book, t.clientX, t.clientY);
                      }}
                      onTouchMove={(e) => {
                        const t = e.touches[0];
                        if (t) moveLongPress(t.clientX, t.clientY);
                      }}
                      onTouchEnd={endLongPress}
                      onTouchCancel={endLongPress}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setActionBook(book);
                      }}
                    >
                      <button
                        type="button"
                        className="m-book-cover-tap"
                        onClick={() => handleCardClick(book)}
                      >
                        <BookCover book={book} />
                        <div className="m-book-title">{book.title}</div>
                        <div className="m-prog-track">
                          <div className="m-prog-fill" style={{ width: `${prog}%` }} />
                        </div>
                      </button>

                      <div className="m-book-sub">
                        <span className="folio-truncate">
                          {getBookSubLabel(book)}
                          {done ? "" : ` · ${prog}%`}
                        </span>
                        {done && <span className="m-done-tag">已完结</span>}
                        <button
                          type="button"
                          className="m-book-sub-more"
                          aria-label={`${book.title} 更多操作`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setActionBook(book);
                          }}
                        >
                          <MoreHorizontal size={14} strokeWidth={2} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              /* Compact List View */
              <div className="m-book-list">
                {filteredAndSortedBooks.map((book) => {
                  const prog = getProgressPercent(book);
                  const done = isBookDone(book);
                  const groupLabel = getDisplayGroupName(book);
                  return (
                    <div
                      key={book.id}
                      className="m-book-row"
                      onTouchStart={(e) => {
                        const t = e.touches[0];
                        if (t) startLongPress(book, t.clientX, t.clientY);
                      }}
                      onTouchMove={(e) => {
                        const t = e.touches[0];
                        if (t) moveLongPress(t.clientX, t.clientY);
                      }}
                      onTouchEnd={endLongPress}
                      onTouchCancel={endLongPress}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setActionBook(book);
                      }}
                    >
                      <button
                        type="button"
                        className="m-book-row-main"
                        onClick={() => handleCardClick(book)}
                      >
                        <BookRowSwatch book={book} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            className="folio-truncate"
                            style={{ fontSize: 14, fontWeight: 600, color: "var(--savor-ink)" }}
                          >
                            {book.title}
                          </div>
                          <div
                            className="folio-truncate"
                            style={{ fontSize: 12, color: "var(--savor-ink-3)", marginTop: 2 }}
                          >
                            {book.author || "未知作者"}
                            {groupLabel ? ` · ${groupLabel}` : ""}
                            {` · ${getBookSubLabel(book)}`}
                          </div>
                        </div>
                        {done ? (
                          <span className="m-done-tag">已完结</span>
                        ) : (
                          <span
                            className="folio-tabular"
                            style={{ fontSize: 12.5, fontWeight: 600, color: "var(--savor-ink-2)" }}
                          >
                            {prog}%
                          </span>
                        )}
                      </button>

                      <button
                        type="button"
                        className="m-icon-btn"
                        aria-label={`${book.title} 更多操作`}
                        onClick={() => setActionBook(book)}
                      >
                        <MoreHorizontal size={18} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </main>

      {/* Savor Sort Picker Bottom Sheet (replaces native select popup) */}
      <BottomSheet
        open={sortSheetOpen}
        title="书籍排序方式"
        onClose={() => setSortSheetOpen(false)}
      >
        <div className="m-action-list" role="radiogroup" aria-label="选择书籍排序方式">
          {SORT_OPTIONS.map((opt) => {
            const selected = settings.shelfSortMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`m-action-row ${selected ? "selected" : ""}`}
                onClick={() => {
                  onPatchSettings({ shelfSortMode: opt.value });
                  setSortSheetOpen(false);
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  <span style={{ fontSize: 14, fontWeight: selected ? 650 : 550 }}>
                    {opt.label}
                  </span>
                  <span className="m-hint">{opt.desc}</span>
                </div>
                {selected && (
                  <Check size={17} strokeWidth={2.2} style={{ color: "var(--savor-primary)", flexShrink: 0 }} />
                )}
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* Book Long-Press / More Action Bottom Sheet */}
      <BottomSheet
        open={Boolean(actionBook)}
        title={actionBook?.title}
        onClose={() => setActionBook(null)}
      >
        {actionBook && (
          <div className="m-action-list">
            <button
              type="button"
              className="m-action-row"
              disabled={!actionBook.hasSnapshot}
              onClick={() => {
                const target = actionBook;
                setActionBook(null);
                onOpenBook(target.id, "summary");
              }}
            >
              <span className="m-action-row-left">
                <Layers size={18} />
                <span>阅读总结卡片</span>
              </span>
              <span className="m-hint">
                {actionBook.hasSnapshot ? `${actionBook.cardsCount} 张` : "暂无总结"}
              </span>
            </button>

            <button
              type="button"
              className="m-action-row"
              disabled={!actionBook.hasEpub}
              onClick={() => {
                const target = actionBook;
                setActionBook(null);
                onOpenBook(target.id, "epub");
              }}
            >
              <span className="m-action-row-left">
                <BookOpen size={18} />
                <span>阅读 EPUB 原文</span>
              </span>
              <span className="m-hint">{actionBook.hasEpub ? "已缓存" : "未下载"}</span>
            </button>

            <button
              type="button"
              className="m-action-row"
              onClick={() => {
                const target = actionBook;
                setActionBook(null);
                setGroupDraft(getDisplayGroupName(target));
                setGroupEditBook(target);
              }}
            >
              <span className="m-action-row-left">
                <FolderPlus size={18} />
                <span>设置分组</span>
              </span>
              <span className="m-hint">{getDisplayGroupName(actionBook) || DEFAULT_GROUP_LABEL}</span>
            </button>

            <button
              type="button"
              className="m-action-row"
              onClick={() => void handleToggleCompleted(actionBook)}
            >
              <span className="m-action-row-left">
                {isBookDone(actionBook) ? <RotateCcw size={18} /> : <CheckCircle2 size={18} />}
                <span>{isBookDone(actionBook) ? "取消完结" : "标记为完结"}</span>
              </span>
            </button>
          </div>
        )}
      </BottomSheet>

      {/* Group Editor Bottom Sheet */}
      <BottomSheet
        open={Boolean(groupEditBook)}
        title={groupEditBook ? `设置分组 · ${groupEditBook.title}` : "设置分组"}
        onClose={() => {
          setGroupEditBook(null);
          setGroupDraft("");
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {allCustomGroups.length > 0 && (
            <div className="m-field">
              <div className="m-field-label">选择已有分组</div>
              <div className="m-preset-chips">
                {allCustomGroups.map((g) => (
                  <button
                    key={g}
                    type="button"
                    className={`m-preset-chip ${groupDraft.trim() === g ? "active" : ""}`}
                    onClick={() => setGroupDraft(g)}
                  >
                    {g}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="m-field">
            <label className="m-field-label" htmlFor="mobile-group-input">
              或输入新分组名称
            </label>
            <input
              id="mobile-group-input"
              className="m-input"
              value={groupDraft}
              placeholder="如：精读、科幻、经济学（留空则归入默认）"
              onChange={(e) => setGroupDraft(e.target.value)}
            />
          </div>

          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button
              type="button"
              className="m-btn-tonal"
              onClick={() => void handleSaveGroup("")}
            >
              移回默认
            </button>
            <button
              type="button"
              className="m-btn-filled"
              onClick={() => void handleSaveGroup(groupDraft)}
            >
              保存分组
            </button>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
}
