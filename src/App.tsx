import { useCallback, useEffect, type CSSProperties } from "react";
import { ArrowUpRight, Layers, Settings, Smartphone, X } from "lucide-react";
import "@/components/savor.css";
import type { MobileSyncStatus, SummaryTitleColor } from "@/contracts/domain";
import { resolveSummaryTitleColorCss } from "@/lib/summaryTitleColor";
import { callIpc, isTauriRuntime, subscribeEvent } from "@/lib/tauriClient";
import { useAppStore, type ActiveBookScreen, type ToastAction } from "@/stores/appStore";
import {
  dismissSummaryNotice,
  dismissSummaryNoticesForBook,
  dismissToast,
  notifyToast,
  openSiYuanNote,
  pauseSummaryNotice,
  pauseToastDismiss,
  pushSummaryNotice,
  readPersistedShowCitations,
  resumeSummaryNotice,
  resumeToastDismiss,
  useFolioBus,
  type SummaryNoticeItem,
} from "@/components/folioUiBus";
import {
  handleGlobalKeyDown,
  resolveCitationPeekCloseShortcut,
} from "@/components/shortcuts";
import { FindBar } from "@/components/FindBar";
import { SummaryNoticeStack } from "@/components/SummaryNoticeStack";
import { BookshelfModule } from "@/modules/bookshelf";
import { SummaryModule } from "@/modules/summary";
import { DispatchModule } from "@/modules/dispatch";
import { EpubReaderModule } from "@/modules/epubReader";
import { SettingsModal } from "@/modules/settings";

function formatDispatchChannelLabel(channel?: string): string {
  if (channel === "antigravity") return "Antigravity";
  if (channel === "codex") return "Codex";
  if (channel === "gemini_web_zip") return "网页 ZIP";
  return "章节总结";
}

export function shouldRefreshLibraryOnMobileSync(
  prev: MobileSyncStatus | null,
  next: MobileSyncStatus,
): boolean {
  const finished = !next.busy && (next.phase === "synced" || next.phase === "warning");
  if (!finished) return false;
  if (prev?.busy) return true;
  return Boolean(next.lastSync && next.lastSync !== prev?.lastSync);
}

export interface MobileSyncHeaderMeta {
  dotClass: "" | "warn" | "error" | "off";
  title: string;
}

export function getMobileSyncHeaderMeta(
  status: MobileSyncStatus | null,
): MobileSyncHeaderMeta {
  if (!status) {
    return {
      dotClass: "off",
      title: "手机同步：点击配置坚果云",
    };
  }

  const syncing = status.busy || status.phase === "starting" || status.phase === "syncing";
  if (syncing) {
    return {
      dotClass: "warn",
      title: "手机同步中…",
    };
  }

  if (status.error || status.phase === "error") {
    return {
      dotClass: "error",
      title: `手机同步异常：${status.error || "请检查坚果云配置"}`,
    };
  }

  const lastSyncSuffix = status.lastSync
    ? ` · 最近同步 ${new Date(status.lastSync).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`
    : "";

  if (status.phase === "warning") {
    const warnLabel =
      status.warnings.length > 0
        ? `手机同步完成（${status.warnings.length} 条提示）`
        : "手机同步有提示";
    return {
      dotClass: "warn",
      title: `${warnLabel} · 已同步 ${status.books} 本书${lastSyncSuffix}`,
    };
  }

  if (status.connected || status.phase === "synced") {
    return {
      dotClass: "",
      title: `手机同步正常 · 已同步 ${status.books} 本书${lastSyncSuffix}`,
    };
  }

  return {
    dotClass: "off",
    title: "手机同步：未连接（点击配置）",
  };
}

export interface BookTabItemProps {
  bookId: string;
  title: string;
  screen: ActiveBookScreen;
  isActive: boolean;
  statusDot?: "running" | "failed" | "partial" | null;
  onSelect: () => void;
  onClose: () => void;
}

export function BookTabItem({
  title,
  screen,
  isActive,
  statusDot = null,
  onSelect,
  onClose,
}: BookTabItemProps) {
  const badge = screen === "summary" ? "总结" : screen === "dispatch" ? "生成" : "原文";
  const statusTitle =
    statusDot === "running"
      ? "正在生成章节总结"
      : statusDot === "failed"
        ? "总结任务失败，点击查看原因"
        : statusDot === "partial"
          ? "部分批次未完成，点击查看详情"
          : undefined;
  return (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={isActive}
      className={`tab ${isActive ? "active" : ""}`}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      {statusDot && (
        <span
          className={`tab-status-dot ${statusDot}`}
          title={statusTitle}
          aria-label={statusTitle}
        />
      )}
      <span className="folio-truncate">{title}</span>
      <span className="tab-tag">{badge}</span>
      <button
        type="button"
        className="tab-close"
        aria-label={`关闭 ${title}`}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X size={11} />
      </button>
    </div>
  );
}

export interface FolioToastProps {
  message: string | null;
  action: ToastAction | null;
  onPause?: () => void;
  onResume?: () => void;
  onAction?: (action: ToastAction) => void;
}

export function FolioToast({
  message,
  action,
  onPause,
  onResume,
  onAction,
}: FolioToastProps) {
  if (!message) return null;
  return (
    <div
      className={action ? "folio-toast has-action" : "folio-toast"}
      role="status"
      aria-live="polite"
      onMouseEnter={action ? onPause : undefined}
      onMouseLeave={action ? onResume : undefined}
      onFocus={action ? onPause : undefined}
      onBlur={action ? onResume : undefined}
    >
      <span className="folio-toast-text">{message}</span>
      {action && (
        <button
          type="button"
          className="folio-toast-action"
          onClick={() => onAction?.(action)}
        >
          <span>{action.label}</span>
          <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function resolveSummaryTitleShellProps(summaryTitleColor: SummaryTitleColor): {
  dataTitleColor: "default" | "custom";
  style?: CSSProperties;
} {
  const resolved = resolveSummaryTitleColorCss(summaryTitleColor);
  if (!resolved) {
    return { dataTitleColor: "default" };
  }
  return {
    dataTitleColor: "custom",
    style: {
      "--summary-title-color": resolved.primary,
      "--summary-title-color-l6": resolved.level6,
    } as CSSProperties,
  };
}

export default function App() {
  const {
    theme,
    showSummaryTitle,
    summaryTitlePosition,
    summaryTitleColor,
    showTopicLabel,
    showCitations,
    tabs,
    activeTab,
    findBarOpen,
    settingsOpen,
    toastMessage,
    toastAction,
    setActiveTab,
    closeBookTab,
    setFindBarOpen,
    openSettings,
    dismissTopOverlay,
  } = useAppStore();

  const loadTypography = useFolioBus((s) => s.loadTypography);
  const loadDispatchPrefs = useFolioBus((s) => s.loadDispatchPrefs);
  const loadRewritePrefs = useFolioBus((s) => s.loadRewritePrefs);
  const patchTypography = useFolioBus((s) => s.patchTypography);
  const siyuanStatus = useFolioBus((s) => s.siyuanStatus);
  const mobileSyncStatus = useFolioBus((s) => s.mobileSyncStatus);
  const setSiyuanStatus = useFolioBus((s) => s.setSiyuanStatus);
  const setMobileSyncStatus = useFolioBus((s) => s.setMobileSyncStatus);
  const bumpLibraryVersion = useFolioBus((s) => s.bumpLibraryVersion);
  const bumpSummaryVersion = useFolioBus((s) => s.bumpSummaryVersion);
  const bumpFindFocusNonce = useFolioBus((s) => s.bumpFindFocusNonce);
  const summaryNotices = useFolioBus((s) => s.summaryNotices);
  const dispatchStateByBook = useFolioBus((s) => s.dispatchStateByBook);
  const setBookDispatchState = useFolioBus((s) => s.setBookDispatchState);
  const clearBookDispatchAlert = useFolioBus((s) => s.clearBookDispatchAlert);
  const clearTaskAlertDismissed = useFolioBus((s) => s.clearTaskAlertDismissed);

  const openBookScreenFromNotice = useCallback(
    async (bookId: string, fallbackTitle: string | undefined, screen: ActiveBookScreen) => {
      dismissSummaryNoticesForBook(bookId);
      if (screen === "dispatch") {
        clearBookDispatchAlert(bookId);
      }

      const store = useAppStore.getState();
      const existing = store.tabs.find((t) => t.bookId === bookId);
      if (existing) {
        store.setActiveTab(bookId);
        store.setBookScreen(bookId, screen);
        return;
      }

      let resolvedTitle = (fallbackTitle ?? "").trim() || "未命名书籍";
      let hasSummary = screen === "summary";
      if (isTauriRuntime()) {
        try {
          const book = await callIpc("books_get", { bookId });
          if (book) {
            resolvedTitle = book.title || resolvedTitle;
            hasSummary = book.summarizedChapters > 0;
          }
        } catch {
          // fallback to event title
        }
      }
      store.openBookTab(bookId, resolvedTitle, screen === "epub" ? "epub" : "auto", hasSummary);
      store.setBookScreen(bookId, screen);
    },
    [clearBookDispatchAlert],
  );

  const handleOpenSummaryNotice = useCallback(
    (notice: SummaryNoticeItem) => {
      dismissSummaryNotice(notice.id);
      void openBookScreenFromNotice(notice.bookId, notice.bookTitle, notice.targetScreen);
    },
    [openBookScreenFromNotice],
  );

  // Bootstrap persisted typography, dispatch/rewrite prefs, showCitations, and status indicators on mount
  useEffect(() => {
    void loadTypography();
    void loadDispatchPrefs();
    void loadRewritePrefs();

    const savedShowCitations = readPersistedShowCitations();
    if (useAppStore.getState().showCitations !== savedShowCitations) {
      useAppStore.getState().toggleCitations();
    }

    if (!isTauriRuntime()) return;

    void callIpc("siyuan_status", {})
      .then((status) => setSiyuanStatus(status))
      .catch(() => {});

    void callIpc("mobile_sync_status", {})
      .then((status) => setMobileSyncStatus(status))
      .catch(() => {});

    const importAndOpenFiles = async (paths: string[]) => {
      if (!paths.length) return;
      for (const filePath of paths) {
        try {
          const book = await callIpc("books_import_file", { filePath });
          bumpLibraryVersion();
          useAppStore
            .getState()
            .openBookTab(book.id, book.title, book.lastView, book.summarizedChapters > 0);
          notifyToast(`已打开《${book.title}》`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          notifyToast(`打开文档失败：${msg}`);
        }
      }
    };

    const openExternalBookIds = async (bookIds: string[]) => {
      if (!bookIds.length) return;
      for (const bookId of bookIds) {
        try {
          const book = await callIpc("books_get", { bookId });
          if (!book) continue;
          bumpLibraryVersion();
          useAppStore
            .getState()
            .openBookTab(book.id, book.title, book.lastView, book.summarizedChapters > 0);
          notifyToast(`已打开《${book.title}》`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          notifyToast(`打开书籍失败：${msg}`);
        }
      }
    };

    void callIpc("app_take_pending_epub_files", {})
      .then((paths) => importAndOpenFiles(paths))
      .catch(() => {});

    void callIpc("app_take_pending_open_books", {})
      .then((bookIds) => openExternalBookIds(bookIds))
      .catch(() => {});
  }, [loadTypography, loadDispatchPrefs, loadRewritePrefs, setSiyuanStatus, setMobileSyncStatus, bumpLibraryVersion]);

  // Global backend event subscriptions
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let mounted = true;
    const unlisteners: Array<() => void> = [];

    const register = async () => {
      const fns = await Promise.all([
        subscribeEvent("folio://open-external-epub", async () => {
          if (!mounted) return;
          try {
            const paths = await callIpc("app_take_pending_epub_files", {});
            for (const filePath of paths) {
              try {
                const book = await callIpc("books_import_file", { filePath });
                if (!mounted) return;
                bumpLibraryVersion();
                useAppStore
                  .getState()
                  .openBookTab(book.id, book.title, book.lastView, book.summarizedChapters > 0);
                notifyToast(`已打开《${book.title}》`);
              } catch (err) {
                if (!mounted) return;
                const msg = err instanceof Error ? err.message : String(err);
                notifyToast(`打开文档失败：${msg}`);
              }
            }
          } catch {}
        }),
        subscribeEvent("folio://open-external-book", async () => {
          if (!mounted) return;
          try {
            const bookIds = await callIpc("app_take_pending_open_books", {});
            for (const bookId of bookIds) {
              try {
                const book = await callIpc("books_get", { bookId });
                if (!mounted || !book) continue;
                bumpLibraryVersion();
                useAppStore
                  .getState()
                  .openBookTab(book.id, book.title, book.lastView, book.summarizedChapters > 0);
                notifyToast(`已打开《${book.title}》`);
              } catch (err) {
                if (!mounted) return;
                const msg = err instanceof Error ? err.message : String(err);
                notifyToast(`打开书籍失败：${msg}`);
              }
            }
          } catch {}
        }),
        subscribeEvent("folio://library-changed", () => {
          if (!mounted) return;
          bumpLibraryVersion();
        }),
        subscribeEvent("folio://mobile-sync-status", (status) => {
          if (!mounted) return;
          const prev = useFolioBus.getState().mobileSyncStatus;
          setMobileSyncStatus(status);
          if (shouldRefreshLibraryOnMobileSync(prev, status)) {
            bumpLibraryVersion();
          }
        }),
        subscribeEvent("folio://siyuan-backfill", (payload) => {
          if (mounted && payload.message) {
            const targetId = payload.status === "matched" ? payload.blockId : undefined;
            notifyToast(
              payload.message,
              targetId
                ? {
                    action: {
                      label: "跳转思源",
                      onClick: () => void openSiYuanNote(targetId),
                    },
                  }
                : undefined,
            );
          }
        }),
        subscribeEvent("folio://web-zip-auto-imported", (payload) => {
          if (!mounted) return;
          bumpSummaryVersion(payload.bookId);
          bumpLibraryVersion();

          const uiState = useAppStore.getState();
          const currentTab = uiState.tabs.find((t) => t.bookId === uiState.activeTab);
          const isViewingBookDispatch =
            uiState.activeTab === payload.bookId && currentTab?.screen === "dispatch";
          const isViewingBookSummary =
            uiState.activeTab === payload.bookId && currentTab?.screen === "summary";
          const tabTitle =
            payload.bookTitle ||
            uiState.tabs.find((t) => t.bookId === payload.bookId)?.title ||
            "未命名书籍";

          const hasPartial = Boolean(payload.error) || payload.remaining > 0;
          const importedCount = payload.importedBatchIds.length;
          const progressText = hasPartial
            ? payload.error
              ? `已自动导入 ${payload.fileName}（成功 ${importedCount} 批，剩余 ${payload.remaining} 批，存在校验未通过批次）`
              : `已自动导入 ${payload.fileName}（成功 ${importedCount} 批，尚余 ${payload.remaining} 批）`
            : `已自动导入 ${payload.fileName}（全部 ${importedCount} 批完成）`;

          clearTaskAlertDismissed(payload.taskId);
          setBookDispatchState(payload.bookId, {
            taskId: payload.taskId,
            channel: "gemini_web_zip",
            phase: hasPartial ? "partial" : "completed",
            progressText,
            importedCount,
            remaining: payload.remaining,
            error: payload.error,
            updatedAt: Date.now(),
            unreadAlert: hasPartial && !isViewingBookDispatch,
          });

          if (hasPartial) {
            if (!isViewingBookDispatch) {
              pushSummaryNotice({
                bookId: payload.bookId,
                bookTitle: tabTitle,
                taskId: payload.taskId,
                tone: "partial",
                title: "部分批次完成",
                detail: payload.error
                  ? `${payload.fileName} 导入 ${importedCount} 批，剩余 ${payload.remaining} 批：${payload.error}`
                  : `${payload.fileName} 已导入 ${importedCount} 批，尚余 ${payload.remaining} 批未完成。`,
                scopeLabel: "网页 ZIP",
                actionLabel: "查看详情",
                targetScreen: "dispatch",
                persistent: true,
              });
            }
          } else if (!isViewingBookDispatch && !isViewingBookSummary) {
            pushSummaryNotice({
              bookId: payload.bookId,
              bookTitle: tabTitle,
              taskId: payload.taskId,
              tone: "completed",
              title: "总结已完成",
              detail: `已自动导入 ${payload.fileName}（共 ${importedCount} 批），可立即阅读总结。`,
              scopeLabel: "网页 ZIP",
              actionLabel: "查看总结",
              targetScreen: "summary",
              persistent: false,
            });
          } else {
            notifyToast(
              `已自动导入结果 ZIP：${payload.fileName}（${importedCount} 批）`,
            );
          }
        }),
        subscribeEvent("folio://web-zip-auto-import-failed", (payload) => {
          if (!mounted) return;
          const uiState = useAppStore.getState();
          const currentTab = uiState.tabs.find((t) => t.bookId === uiState.activeTab);
          const isViewingBookDispatch =
            uiState.activeTab === payload.bookId && currentTab?.screen === "dispatch";
          const tabTitle =
            payload.bookTitle ||
            uiState.tabs.find((t) => t.bookId === payload.bookId)?.title ||
            "未命名书籍";

          clearTaskAlertDismissed(payload.taskId);
          setBookDispatchState(payload.bookId, {
            taskId: payload.taskId,
            channel: "gemini_web_zip",
            phase: "failed",
            progressText: `自动导入 ${payload.fileName} 失败`,
            importedCount: 0,
            remaining: 1,
            error: payload.error,
            updatedAt: Date.now(),
            unreadAlert: !isViewingBookDispatch,
          });

          if (!isViewingBookDispatch) {
            pushSummaryNotice({
              bookId: payload.bookId,
              bookTitle: tabTitle,
              taskId: payload.taskId,
              tone: "failed",
              title: "结果 ZIP 导入失败",
              detail: `${payload.fileName}：${payload.error}`,
              scopeLabel: "网页 ZIP",
              actionLabel: "查看原因",
              targetScreen: "dispatch",
              persistent: true,
            });
          }
        }),
        subscribeEvent("folio://dispatch-progress", (payload) => {
          if (!mounted) return;
          const uiState = useAppStore.getState();
          const currentTab = uiState.tabs.find((t) => t.bookId === uiState.activeTab);
          const isViewingBookDispatch =
            uiState.activeTab === payload.bookId && currentTab?.screen === "dispatch";
          const isViewingBookSummary =
            uiState.activeTab === payload.bookId && currentTab?.screen === "summary";
          const tabTitle =
            payload.bookTitle ||
            uiState.tabs.find((t) => t.bookId === payload.bookId)?.title ||
            "未命名书籍";
          const scopeLabel = formatDispatchChannelLabel(payload.channel);

          const isAlertPhase = payload.phase === "failed" || payload.phase === "partial";
          if (isAlertPhase) {
            clearTaskAlertDismissed(payload.taskId);
          }

          const cumulativeImported =
            typeof payload.totalBatches === "number"
              ? Math.max(payload.importedBatchIds.length, payload.totalBatches - payload.remaining)
              : payload.importedBatchIds.length;

          setBookDispatchState(payload.bookId, {
            taskId: payload.taskId,
            channel: payload.channel,
            phase: payload.phase,
            progressText: payload.progressText,
            importedCount: cumulativeImported,
            remaining: payload.remaining,
            totalBatches: payload.totalBatches,
            error: payload.error,
            updatedAt: Date.now(),
            unreadAlert: isAlertPhase && !isViewingBookDispatch,
          });

          if (
            payload.phase === "completed" ||
            payload.phase === "partial" ||
            payload.importedBatchIds.length > 0
          ) {
            bumpSummaryVersion(payload.bookId);
            bumpLibraryVersion();
          }

          if (payload.phase === "failed") {
            if (!isViewingBookDispatch) {
              pushSummaryNotice({
                bookId: payload.bookId,
                bookTitle: tabTitle,
                taskId: payload.taskId,
                tone: "failed",
                title: "总结任务失败",
                detail: payload.error || payload.progressText || "请返回生成页查看原因并重试。",
                scopeLabel,
                actionLabel: "查看原因",
                targetScreen: "dispatch",
                persistent: true,
              });
            }
          } else if (payload.phase === "partial") {
            if (!isViewingBookDispatch) {
              pushSummaryNotice({
                bookId: payload.bookId,
                bookTitle: tabTitle,
                taskId: payload.taskId,
                tone: "partial",
                title: "部分批次完成",
                detail: payload.error
                  ? `${payload.progressText}：${payload.error}`
                  : payload.progressText,
                scopeLabel,
                actionLabel: "查看详情",
                targetScreen: "dispatch",
                persistent: true,
              });
            }
          } else if (payload.phase === "completed") {
            if (!isViewingBookDispatch && !isViewingBookSummary) {
              pushSummaryNotice({
                bookId: payload.bookId,
                bookTitle: tabTitle,
                taskId: payload.taskId,
                tone: "completed",
                title: "总结已完成",
                detail: payload.progressText || "章节总结已校验入库，可以返回阅读。",
                scopeLabel,
                actionLabel: "查看总结",
                targetScreen: "summary",
                persistent: false,
              });
            }
          }
        }),
        subscribeEvent("folio://focus-book-screen", (payload) => {
          if (!mounted) return;
          void openBookScreenFromNotice(payload.bookId, payload.bookTitle, payload.screen);
        }),
      ]);
      if (mounted) {
        unlisteners.push(...fns);
      } else {
        for (const fn of fns) fn();
      }
    };

    void register();

    return () => {
      mounted = false;
      for (const fn of unlisteners) fn();
    };
  }, [
    setMobileSyncStatus,
    bumpLibraryVersion,
    bumpSummaryVersion,
    setBookDispatchState,
    clearTaskAlertDismissed,
    openBookScreenFromNotice,
  ]);

  // Strict 2-shortcut contract: Ctrl+F (yields in form inputs) + layered Esc,
  // plus scoped Tab to close Citation Peek when the right-side original text pane is open.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const uiState = useAppStore.getState();
      const closePeekAction = resolveCitationPeekCloseShortcut(event, {
        peekOpen: Boolean(uiState.peekCitation),
        blockedByHigherOverlay: uiState.findBarOpen || uiState.settingsOpen,
      });
      if (closePeekAction) {
        event.preventDefault();
        if (closePeekAction === "close") {
          uiState.closeCitationPeek();
        }
        return;
      }

      handleGlobalKeyDown(event, {
        openFindBar: () => {
          setFindBarOpen(true);
          bumpFindFocusNonce();
        },
        dismissTopOverlay,
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dismissTopOverlay, setFindBarOpen, bumpFindFocusNonce]);

  const currentBookTab = tabs.find((t) => t.bookId === activeTab) ?? null;

  const { dotClass: mobileDotClass, title: mobileTitle } =
    getMobileSyncHeaderMeta(mobileSyncStatus);

  const siyuanDotClass = siyuanStatus?.connected ? "" : "off";
  const siyuanTitle = siyuanStatus?.connected
    ? `思源笔记：已连接（${siyuanStatus.serverUrl}）`
    : "思源笔记：未连接（点击配置）";

  const { dataTitleColor, style: shellStyle } = resolveSummaryTitleShellProps(summaryTitleColor);

  return (
    <div
      className={`folio-shell ${showCitations ? "" : "hide-citations"}`}
      data-theme={theme}
      data-show-title={String(showSummaryTitle)}
      data-title-pos={summaryTitlePosition}
      data-title-color={dataTitleColor}
      data-show-topic={String(showTopicLabel)}
      style={shellStyle}
    >
      {/* Top Single-Window Multi-Tab Bar (Savor Warm Beige Chrome) */}
      <header className="tabbar">
        <span className="brand-pill">Folio</span>

        <nav className="tab-list" role="tablist" aria-label="打开的书签页">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "shelf"}
            className={`tab ${activeTab === "shelf" ? "active" : ""}`}
            onClick={() => setActiveTab("shelf")}
          >
            <span>书架</span>
          </button>

          {tabs.map((tab) => {
            const isActive = activeTab === tab.bookId;
            const dispatchLive = dispatchStateByBook[tab.bookId];
            const isTabRunning =
              dispatchLive &&
              (dispatchLive.phase === "connecting" ||
                dispatchLive.phase === "running" ||
                dispatchLive.phase === "importing");
            const tabDotKind = isTabRunning
              ? "running"
              : dispatchLive?.unreadAlert && dispatchLive.phase === "failed"
                ? "failed"
                : dispatchLive?.unreadAlert && dispatchLive.phase === "partial"
                  ? "partial"
                  : null;
            return (
              <BookTabItem
                key={tab.bookId}
                bookId={tab.bookId}
                title={tab.title}
                screen={tab.screen}
                isActive={isActive}
                statusDot={tabDotKind}
                onSelect={() => setActiveTab(tab.bookId)}
                onClose={() => closeBookTab(tab.bookId)}
              />
            );
          })}
        </nav>

        <div className="tab-right">
          {/* Savor Sugar / Light only — ZERO dark mode */}
          <div className="seg-pill" role="radiogroup" aria-label="写味主题配色">
            <button
              type="button"
              className={theme === "sugar" ? "active" : ""}
              onClick={() => void patchTypography({ theme: "sugar" })}
            >
              糖
            </button>
            <button
              type="button"
              className={theme === "light" ? "active" : ""}
              onClick={() => void patchTypography({ theme: "light" })}
            >
              浅白
            </button>
          </div>

          <button
            type="button"
            className="icon-btn"
            title={mobileTitle}
            aria-label="手机同步"
            onClick={() => openSettings("mobile")}
          >
            <Smartphone size={14.5} strokeWidth={1.8} />
            <span className={`status-dot ${mobileDotClass}`} />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={siyuanTitle}
            aria-label="思源笔记"
            onClick={() => openSettings("siyuan")}
          >
            <Layers size={14.5} strokeWidth={1.8} />
            <span className={`status-dot ${siyuanDotClass}`} />
          </button>

          <button
            type="button"
            className="icon-btn"
            title="设置"
            aria-label="设置"
            onClick={() => openSettings("general")}
          >
            <Settings size={14.5} strokeWidth={1.8} />
          </button>
        </div>
      </header>

      {/* Inset Savor Document Viewport */}
      <div className="viewport">
        {activeTab === "shelf" || !currentBookTab ? (
          <BookshelfModule />
        ) : currentBookTab.screen === "summary" ? (
          <SummaryModule bookId={currentBookTab.bookId} />
        ) : currentBookTab.screen === "dispatch" ? (
          <DispatchModule bookId={currentBookTab.bookId} />
        ) : (
          <EpubReaderModule bookId={currentBookTab.bookId} />
        )}

        {findBarOpen && <FindBar />}
        {settingsOpen && <SettingsModal />}

        <SummaryNoticeStack
          notices={summaryNotices}
          onOpen={handleOpenSummaryNotice}
          onDismiss={dismissSummaryNotice}
          onPause={pauseSummaryNotice}
          onResume={resumeSummaryNotice}
        />

        <FolioToast
          message={toastMessage}
          action={toastAction}
          onPause={pauseToastDismiss}
          onResume={resumeToastDismiss}
          onAction={(action) => {
            const run = action.onClick;
            dismissToast();
            void run();
          }}
        />
      </div>
    </div>
  );
}
