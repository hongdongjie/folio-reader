import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Copy,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  Settings,
  Square,
  Upload,
  X,
} from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type {
  AiProvider,
  Book,
  Chapter,
  SummaryChannel,
  SummaryTask,
  WatchDirConfig,
} from "@/contracts/domain";
import {
  getInitialModelsForProvider,
  readPersistedDispatchPrefs,
  reconcileModelSelection,
} from "@/lib/aiModels";
import { callIpc, isTauriRuntime, subscribeEvent } from "@/lib/tauriClient";
import { useAppStore } from "@/stores/appStore";
import {
  dismissSummaryNoticesForBook,
  notifyToast,
  useFolioBus,
  type BookDispatchLiveState,
  type DispatchLivePhase,
} from "@/components/folioUiBus";
import {
  PREVIEW_BOOKS,
  PREVIEW_CHAPTERS,
  PREVIEW_WATCH_DIR,
} from "@/components/previewData";
import { ChapterSelector } from "./ChapterSelector";
import { getDefaultUnsummarizedChapterIds } from "./chapterSelection";

export interface LiveProgressState {
  taskId: string;
  channel?: SummaryChannel;
  phase: DispatchLivePhase;
  progressText: string;
  importedCount: number;
  remaining: number;
  totalBatches?: number;
  error?: string;
  updatedAt?: string;
  fromHistory?: boolean;
}

function formatChannelTag(channel?: SummaryChannel): string {
  if (channel === "antigravity") return "Antigravity";
  if (channel === "codex") return "Codex";
  if (channel === "gemini_web_zip") return "网页 ZIP";
  return "总结任务";
}

function formatShortTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function deriveInitialLiveProgress(
  tasks: SummaryTask[],
  globalLive: BookDispatchLiveState | null,
  dismissedTaskIds: Record<string, true>,
): LiveProgressState | null {
  const runningTask = tasks.find((t) => t.status === "running");
  if (runningTask) {
    const readyCount = runningTask.batches.filter((b) => b.status === "ready").length;
    const totalCount = Math.max(1, runningTask.batches.length);
    const liveMatches =
      globalLive &&
      globalLive.taskId === runningTask.id &&
      (globalLive.phase === "connecting" ||
        globalLive.phase === "running" ||
        globalLive.phase === "importing");
    return {
      taskId: runningTask.id,
      channel: runningTask.channel,
      phase: liveMatches ? globalLive.phase : "running",
      progressText: liveMatches
        ? globalLive.progressText
        : `正在执行任务（已完成 ${readyCount}/${totalCount} 批）…`,
      importedCount: readyCount,
      remaining: Math.max(0, totalCount - readyCount),
      totalBatches: totalCount,
      updatedAt: runningTask.updatedAt,
    };
  }

  if (globalLive && !dismissedTaskIds[globalLive.taskId]) {
    if (
      globalLive.phase === "failed" ||
      globalLive.phase === "partial" ||
      globalLive.phase === "interrupted" ||
      globalLive.phase === "waiting_zip" ||
      globalLive.phase === "completed"
    ) {
      return {
        taskId: globalLive.taskId,
        channel: globalLive.channel,
        phase: globalLive.phase,
        progressText: globalLive.progressText,
        importedCount: globalLive.importedCount,
        remaining: globalLive.remaining,
        totalBatches: globalLive.totalBatches,
        error: globalLive.error,
      };
    }
  }

  const latest = tasks[0];
  if (!latest || dismissedTaskIds[latest.id]) {
    return null;
  }

  const readyCount = latest.batches.filter((b) => b.status === "ready").length;
  const totalCount = Math.max(1, latest.batches.length);
  const remaining = Math.max(0, totalCount - readyCount);

  if (latest.status === "failed") {
    return {
      taskId: latest.id,
      channel: latest.channel,
      phase: "failed",
      progressText:
        readyCount > 0
          ? `上次总结任务失败（已入库 ${readyCount}/${totalCount} 批）`
          : "上次总结任务执行失败",
      importedCount: readyCount,
      remaining,
      totalBatches: totalCount,
      error: latest.error || "执行过程中发生异常，可点击重试或检查模型配置。",
      updatedAt: latest.updatedAt,
      fromHistory: true,
    };
  }

  if (
    latest.status === "pending" &&
    (latest.error || (readyCount > 0 && remaining > 0 && latest.channel !== "gemini_web_zip"))
  ) {
    return {
      taskId: latest.id,
      channel: latest.channel,
      phase: "partial",
      progressText: `上次总结部分完成（已入库 ${readyCount}/${totalCount} 批，尚余 ${remaining} 批）`,
      importedCount: readyCount,
      remaining,
      totalBatches: totalCount,
      error: latest.error || undefined,
      updatedAt: latest.updatedAt,
      fromHistory: true,
    };
  }

  if (latest.status === "interrupted" && (latest.error || (readyCount > 0 && remaining > 0))) {
    return {
      taskId: latest.id,
      channel: latest.channel,
      phase: "interrupted",
      progressText:
        readyCount > 0
          ? `上次总结任务已中断（已入库 ${readyCount}/${totalCount} 批，剩余 ${remaining} 批）`
          : "上次总结任务已中断",
      importedCount: readyCount,
      remaining,
      totalBatches: totalCount,
      error: latest.error || undefined,
      updatedAt: latest.updatedAt,
      fromHistory: true,
    };
  }

  return null;
}

export interface DispatchStatusBannerProps {
  progress: LiveProgressState;
  hasSummarizedChapters: boolean;
  retrying?: boolean;
  onStop: () => void;
  onRetry: () => void;
  onViewSummary: () => void;
  onCopyError: () => void;
  onDismiss: () => void;
}

export function DispatchStatusBanner({
  progress,
  hasSummarizedChapters,
  retrying = false,
  onStop,
  onRetry,
  onViewSummary,
  onCopyError,
  onDismiss,
}: DispatchStatusBannerProps) {
  const isError = progress.phase === "failed";
  const isPartial = progress.phase === "partial" || progress.phase === "interrupted";
  const isCompleted = progress.phase === "completed";
  const isRunning =
    progress.phase === "connecting" ||
    progress.phase === "running" ||
    progress.phase === "importing" ||
    progress.phase === "waiting_zip";

  const toneClass = isError ? "error" : isPartial ? "warn" : isCompleted ? "ok" : "";
  const timeTag = formatShortTime(progress.updatedAt);

  return (
    <div
      className={`live-progress ${toneClass}`}
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
    >
      <div className="live-progress-top">
        <div className="live-progress-head">
          {isError ? (
            <AlertCircle size={15} strokeWidth={2.1} className="live-progress-icon" aria-hidden="true" />
          ) : isPartial ? (
            <AlertTriangle size={15} strokeWidth={2.1} className="live-progress-icon" aria-hidden="true" />
          ) : isCompleted ? (
            <CheckCircle2 size={15} strokeWidth={2.1} className="live-progress-icon" aria-hidden="true" />
          ) : (
            <span className="live-progress-pulse" aria-hidden="true" />
          )}

          <div className="live-progress-title-group">
            <span className="live-progress-text">{progress.progressText}</span>
            <span className="live-progress-meta folio-tabular">
              {formatChannelTag(progress.channel)}
              {progress.totalBatches
                ? !isCompleted && progress.importedCount > 0
                  ? ` · 已入库 ${progress.importedCount}/${progress.totalBatches} 批`
                  : ` · 共 ${progress.totalBatches} 批`
                : ""}
              {timeTag ? ` · ${timeTag}` : ""}
            </span>
          </div>
        </div>

        <div className="live-progress-actions">
          {isRunning ? (
            <button
              type="button"
              className="btn-tonal live-progress-btn"
              onClick={onStop}
            >
              <Square size={11} fill="currentColor" />
              <span>停止</span>
            </button>
          ) : isCompleted ? (
            <button
              type="button"
              className="btn-filled"
              style={{ height: 26, fontSize: 11.5 }}
              onClick={onViewSummary}
            >
              查看总结
            </button>
          ) : (
            <>
              {(progress.phase === "partial" ||
                progress.phase === "failed" ||
                progress.phase === "interrupted") &&
                hasSummarizedChapters && (
                  <button
                    type="button"
                    className="btn-tonal live-progress-btn"
                    onClick={onViewSummary}
                  >
                    查看已入库总结
                  </button>
                )}
              {progress.error && (
                <button
                  type="button"
                  className="btn-tonal live-progress-btn"
                  title="复制完整报错信息"
                  onClick={onCopyError}
                >
                  <Copy size={11.5} />
                  <span>复制报错</span>
                </button>
              )}
              <button
                type="button"
                className="btn-filled"
                style={{ height: 26, fontSize: 11.5 }}
                disabled={retrying}
                onClick={onRetry}
              >
                <RotateCcw size={11.5} />
                <span>{retrying ? "正在重试…" : "重试未完成章节"}</span>
              </button>
              <button
                type="button"
                className="icon-btn live-progress-dismiss"
                aria-label="收起提示"
                title="收起提示"
                onClick={onDismiss}
              >
                <X size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {progress.error && (
        <pre className="live-progress-detail">{progress.error}</pre>
      )}
    </div>
  );
}

export function DispatchModule({ bookId }: { bookId: string }) {
  const setBookScreen = useAppStore((s) => s.setBookScreen);
  const openSettings = useAppStore((s) => s.openSettings);
  const bumpSummaryVersion = useFolioBus((s) => s.bumpSummaryVersion);
  const bumpLibraryVersion = useFolioBus((s) => s.bumpLibraryVersion);
  const setBookDispatchState = useFolioBus((s) => s.setBookDispatchState);
  const clearBookDispatchAlert = useFolioBus((s) => s.clearBookDispatchAlert);
  const markTaskAlertDismissed = useFolioBus((s) => s.markTaskAlertDismissed);
  const clearTaskAlertDismissed = useFolioBus((s) => s.clearTaskAlertDismissed);
  const aiModelsByProvider = useFolioBus((s) => s.aiModelsByProvider);
  const aiModelsFetchedAt = useFolioBus((s) => s.aiModelsFetchedAt);
  const aiModelsLoading = useFolioBus((s) => s.aiModelsLoading);
  const aiModelsError = useFolioBus((s) => s.aiModelsError);
  const loadAiModels = useFolioBus((s) => s.loadAiModels);
  const loadDispatchPrefs = useFolioBus((s) => s.loadDispatchPrefs);
  const saveDispatchPrefs = useFolioBus((s) => s.saveDispatchPrefs);

  const tauriRuntime = isTauriRuntime();
  const initialPrefs = useMemo(() => {
    const bus = useFolioBus.getState();
    return bus.dispatchPrefsLoaded ? bus.dispatchPrefs : readPersistedDispatchPrefs();
  }, []);
  const initialProvider: AiProvider =
    initialPrefs.channel === "codex" ? "codex" : "antigravity";

  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [tasks, setTasks] = useState<SummaryTask[]>([]);
  const [selectedChapterIds, setSelectedChapterIds] = useState<string[]>([]);
  const [channel, setChannel] = useState<SummaryChannel>(initialPrefs.channel);
  const [watchDir, setWatchDir] = useState<WatchDirConfig>(PREVIEW_WATCH_DIR);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [reindexing, setReindexing] = useState(false);

  const [modelId, setModelId] = useState<string>(() => {
    const pref = initialPrefs[initialProvider];
    const initial = getInitialModelsForProvider(
      initialProvider,
      isTauriRuntime(),
      useFolioBus.getState().aiModelsByProvider[initialProvider],
    );
    if (initial.length === 0) return pref.modelId;
    return reconcileModelSelection(initial, pref.modelId, pref.reasoningEffort).modelId;
  });
  const [effort, setEffort] = useState<string>(() => {
    const pref = initialPrefs[initialProvider];
    const initial = getInitialModelsForProvider(
      initialProvider,
      isTauriRuntime(),
      useFolioBus.getState().aiModelsByProvider[initialProvider],
    );
    if (initial.length === 0) return pref.reasoningEffort;
    return reconcileModelSelection(initial, pref.modelId, pref.reasoningEffort).effort;
  });

  const [liveProgress, setLiveProgress] = useState<LiveProgressState | null>(null);
  const statusBannerRef = useRef<HTMLDivElement | null>(null);
  const userEditedPrefsRef = useRef(false);

  // Hydrate persisted summary channel & model preferences from SQLite on mount
  useEffect(() => {
    let active = true;
    void loadDispatchPrefs().then((prefs) => {
      if (!active || userEditedPrefsRef.current) return;
      setChannel(prefs.channel);
      if (prefs.channel !== "gemini_web_zip") {
        const prov: AiProvider = prefs.channel;
        const pref = prefs[prov];
        const models = getInitialModelsForProvider(
          prov,
          isTauriRuntime(),
          useFolioBus.getState().aiModelsByProvider[prov],
        );
        if (models.length === 0) {
          setModelId(pref.modelId);
          setEffort(pref.reasoningEffort);
        } else {
          const reconciled = reconcileModelSelection(
            models,
            pref.modelId,
            pref.reasoningEffort,
          );
          setModelId(reconciled.modelId);
          setEffort(reconciled.effort);
        }
      }
    });
    return () => {
      active = false;
    };
  }, [loadDispatchPrefs]);

  // Opening the dispatch screen acknowledges unread notices/badges for this book.
  useEffect(() => {
    clearBookDispatchAlert(bookId);
    dismissSummaryNoticesForBook(bookId);
  }, [bookId, clearBookDispatchAlert]);

  const scrollStatusIntoView = useCallback(() => {
    requestAnimationFrame(() => {
      statusBannerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, []);

  const loadBookAndChapters = useCallback(
    async (preserveSelection = false) => {
      if (!isTauriRuntime()) {
        const b = PREVIEW_BOOKS.find((x) => x.id === bookId) ?? PREVIEW_BOOKS[1] ?? PREVIEW_BOOKS[0];
        const chs = PREVIEW_CHAPTERS[bookId] ?? PREVIEW_CHAPTERS["preview-chip"] ?? [];
        setBook(b);
        setChapters(chs);
        if (!preserveSelection) {
          setSelectedChapterIds(getDefaultUnsummarizedChapterIds(chs));
        }
        setLoading(false);
        return;
      }

      try {
        let [bookRes, chs, taskList, watchCfg] = await Promise.all([
          callIpc("books_get", { bookId }),
          callIpc("book_chapters_list", { bookId }),
          callIpc("summary_tasks_list", { bookId }),
          callIpc("summary_get_watch_dir", {}),
        ]);

        if (chs.length === 0) {
          await callIpc("book_ensure_index", { bookId });
          chs = await callIpc("book_chapters_list", { bookId });
        }

        setBook(bookRes);
        setChapters(chs);
        setTasks(taskList);
        setWatchDir(watchCfg);

        if (!preserveSelection) {
          setSelectedChapterIds(getDefaultUnsummarizedChapterIds(chs));
        }

        const busState = useFolioBus.getState();
        const recovered = deriveInitialLiveProgress(
          taskList,
          busState.dispatchStateByBook[bookId] ?? null,
          busState.dismissedTaskAlertIds,
        );
        if (recovered) {
          setLiveProgress(recovered);
        }
      } catch (err) {
        notifyToast(`加载章节信息失败：${String(err)}`);
      } finally {
        setLoading(false);
      }
    },
    [bookId],
  );

  useEffect(() => {
    setLiveProgress(null);
    void loadBookAndChapters(false);
  }, [loadBookAndChapters]);

  const activeProvider: AiProvider = channel === "codex" ? "codex" : "antigravity";
  const activeProviderModels = useMemo(
    () =>
      channel === "gemini_web_zip"
        ? []
        : getInitialModelsForProvider(
            activeProvider,
            tauriRuntime,
            aiModelsByProvider[activeProvider],
          ),
    [channel, activeProvider, tauriRuntime, aiModelsByProvider],
  );
  const loadingModels =
    tauriRuntime &&
    channel !== "gemini_web_zip" &&
    (aiModelsLoading[activeProvider] ||
      (activeProviderModels.length === 0 &&
        aiModelsFetchedAt[activeProvider] === 0 &&
        !aiModelsError[activeProvider]));

  // Fetch dynamic models via shared cache when switching between antigravity / codex
  useEffect(() => {
    if (channel === "gemini_web_zip") return;
    void loadAiModels(channel);
  }, [channel, loadAiModels]);

  // Reconcile selected model & reasoning effort once available models have loaded
  // (never clear remembered modelId/effort while the model list is still empty/loading)
  useEffect(() => {
    if (channel === "gemini_web_zip" || activeProviderModels.length === 0) return;
    const reconciled = reconcileModelSelection(activeProviderModels, modelId, effort);
    if (reconciled.modelId !== modelId) setModelId(reconciled.modelId);
    if (reconciled.effort !== effort) setEffort(reconciled.effort);
  }, [channel, activeProviderModels, modelId, effort]);

  const handleSelectChannel = useCallback(
    (nextChannel: SummaryChannel) => {
      userEditedPrefsRef.current = true;
      setChannel(nextChannel);
      if (nextChannel !== "gemini_web_zip") {
        const bus = useFolioBus.getState();
        const latestPrefs = bus.dispatchPrefsLoaded
          ? bus.dispatchPrefs
          : readPersistedDispatchPrefs();
        const pref = latestPrefs[nextChannel];
        const models = getInitialModelsForProvider(
          nextChannel,
          isTauriRuntime(),
          bus.aiModelsByProvider[nextChannel],
        );
        if (models.length === 0) {
          setModelId(pref.modelId);
          setEffort(pref.reasoningEffort);
        } else {
          const reconciled = reconcileModelSelection(
            models,
            pref.modelId,
            pref.reasoningEffort,
          );
          setModelId(reconciled.modelId);
          setEffort(reconciled.effort);
        }
      }
      void saveDispatchPrefs({ channel: nextChannel });
    },
    [saveDispatchPrefs],
  );

  // Listen to live dispatch progress & auto-imported / failed web ZIP events
  useEffect(() => {
    let mounted = true;
    const unlisteners: Array<() => void> = [];

    subscribeEvent("folio://dispatch-progress", (payload) => {
      if (!mounted || payload.bookId !== bookId) return;
      const cumulativeImported =
        typeof payload.totalBatches === "number"
          ? Math.max(payload.importedBatchIds.length, payload.totalBatches - payload.remaining)
          : payload.importedBatchIds.length;
      setLiveProgress({
        taskId: payload.taskId,
        channel: payload.channel,
        phase: payload.phase,
        progressText: payload.progressText,
        importedCount: cumulativeImported,
        remaining: payload.remaining,
        totalBatches: payload.totalBatches,
        error: payload.error,
        updatedAt: new Date().toISOString(),
      });

      if (payload.phase === "completed") {
        bumpSummaryVersion(bookId);
        bumpLibraryVersion();
        void loadBookAndChapters(true);
        notifyToast("章节总结已校验入库，正在切换到总结阅读视图");
        setTimeout(() => {
          if (mounted) setBookScreen(bookId, "summary");
        }, 550);
      } else if (payload.phase === "partial") {
        bumpSummaryVersion(bookId);
        bumpLibraryVersion();
        void loadBookAndChapters(true);
        scrollStatusIntoView();
      } else if (payload.phase === "running" && payload.importedBatchIds.length > 0) {
        bumpSummaryVersion(bookId);
        bumpLibraryVersion();
        void loadBookAndChapters(true);
      } else if (payload.phase === "failed") {
        if (payload.importedBatchIds.length > 0) {
          bumpSummaryVersion(bookId);
          bumpLibraryVersion();
        }
        void loadBookAndChapters(true);
        scrollStatusIntoView();
      } else if (payload.phase === "interrupted") {
        if (payload.importedBatchIds.length > 0) {
          bumpSummaryVersion(bookId);
          bumpLibraryVersion();
        }
        void loadBookAndChapters(true);
        notifyToast(
          cumulativeImported > 0
            ? `已停止任务，已保留入库 ${cumulativeImported} 批总结`
            : "已停止当前总结任务",
        );
      }
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    subscribeEvent("folio://web-zip-auto-imported", (payload) => {
      if (!mounted || payload.bookId !== bookId) return;
      bumpSummaryVersion(bookId);
      bumpLibraryVersion();
      void loadBookAndChapters(true);
      const hasPartial = Boolean(payload.error) || payload.remaining > 0;
      setLiveProgress({
        taskId: payload.taskId,
        channel: "gemini_web_zip",
        phase: hasPartial ? "partial" : "completed",
        progressText: hasPartial
          ? payload.error
            ? `已自动导入 ${payload.fileName}（成功 ${payload.importedBatchIds.length} 批，尚余 ${payload.remaining} 批，部分批次校验失败）`
            : `已自动导入 ${payload.fileName}（成功 ${payload.importedBatchIds.length} 批，尚余 ${payload.remaining} 批）`
          : `已自动导入 ${payload.fileName}（全部 ${payload.importedBatchIds.length} 批完成）`,
        importedCount: payload.importedBatchIds.length,
        remaining: payload.remaining,
        error: payload.error,
        updatedAt: new Date().toISOString(),
      });
      if (hasPartial) {
        scrollStatusIntoView();
      } else {
        setTimeout(() => {
          if (mounted) setBookScreen(bookId, "summary");
        }, 600);
      }
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    subscribeEvent("folio://web-zip-auto-import-failed", (payload) => {
      if (!mounted || payload.bookId !== bookId) return;
      void loadBookAndChapters(true);
      setLiveProgress({
        taskId: payload.taskId,
        channel: "gemini_web_zip",
        phase: "failed",
        progressText: `自动导入结果 ZIP 失败（${payload.fileName}）`,
        importedCount: 0,
        remaining: 1,
        error: payload.error,
        updatedAt: new Date().toISOString(),
      });
      scrollStatusIntoView();
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    return () => {
      mounted = false;
      for (const fn of unlisteners) fn();
    };
  }, [
    bookId,
    bumpSummaryVersion,
    bumpLibraryVersion,
    loadBookAndChapters,
    scrollStatusIntoView,
    setBookScreen,
  ]);

  const selectAllUnsummarized = useCallback(() => {
    const defaultUnsummarized = getDefaultUnsummarizedChapterIds(chapters);
    const totalUnsummarizedCount = chapters.filter((c) => !c.summarized).length;
    const skippedAuxiliaryCount = totalUnsummarizedCount - defaultUnsummarized.length;

    if (defaultUnsummarized.length === 0) {
      if (skippedAuxiliaryCount > 0) {
        notifyToast(
          `正文章节均已总结（已跳过 ${skippedAuxiliaryCount} 个非正文前后页，如需总结可手动勾选）`,
        );
      } else {
        notifyToast("所有章节均已总结，可手动勾选任意章节重新生成");
      }
      return;
    }

    setSelectedChapterIds(defaultUnsummarized);
    notifyToast(
      skippedAuxiliaryCount > 0
        ? `已全选 ${defaultUnsummarized.length} 个未总结正文章节（已跳过 ${skippedAuxiliaryCount} 个前后页）`
        : `已全选 ${defaultUnsummarized.length} 个未总结章节`,
    );
  }, [chapters]);

  const activeModelObj = useMemo(
    () => activeProviderModels.find((m) => m.id === modelId) ?? activeProviderModels[0] ?? null,
    [activeProviderModels, modelId],
  );

  const latestWebZipTask = useMemo(
    () =>
      tasks.find((t) => t.channel === "gemini_web_zip" && t.status !== "ready") ??
      tasks.find((t) => t.channel === "gemini_web_zip") ??
      tasks[0] ??
      null,
    [tasks],
  );

  const startDispatch = async (
    targetChapterIds: string[],
    targetChannel: SummaryChannel,
    opts?: { modelId?: string; reasoningEffort?: string; resumeTaskId?: string },
  ) => {
    if (targetChapterIds.length === 0 && !opts?.resumeTaskId) {
      notifyToast("请先至少勾选 1 个章节");
      return;
    }

    const selectedSet = new Set(targetChapterIds);
    const shouldRegenerate =
      !opts?.resumeTaskId && chapters.some((c) => c.summarized && selectedSet.has(c.id));

    if (!isTauriRuntime()) {
      if (targetChannel === "gemini_web_zip") {
        setLiveProgress({
          taskId: "preview-zip-task",
          channel: "gemini_web_zip",
          phase: "waiting_zip",
          progressText: `已导出任务 ZIP 并复制提示词 · 正在监听 ${watchDir.dirPath} 等待结果 ZIP…`,
          importedCount: 0,
          remaining: targetChapterIds.length,
          totalBatches: targetChapterIds.length,
        });
        notifyToast("预览模式：已模拟导出 ZIP、定位目录并复制一行提示词");
      } else {
        const name = targetChannel === "antigravity" ? "Antigravity" : "Codex";
        setLiveProgress({
          taskId: "preview-ai-task",
          channel: targetChannel,
          phase: "running",
          progressText: `已启动 ${name} 单次对话 · 正在处理 ${targetChapterIds.length} 个章节…`,
          importedCount: 0,
          remaining: targetChapterIds.length,
          totalBatches: targetChapterIds.length,
        });
        notifyToast(`预览模式：已启动 ${name} 单次对话`);
      }
      return;
    }

    setSubmitting(true);
    try {
      let effectiveModel = opts?.modelId ?? modelId;
      let effectiveEffort = opts?.reasoningEffort ?? effort;

      if (targetChannel !== "gemini_web_zip") {
        let modelsForChannel = getInitialModelsForProvider(
          targetChannel,
          true,
          useFolioBus.getState().aiModelsByProvider[targetChannel],
        );
        if (modelsForChannel.length === 0) {
          modelsForChannel = await loadAiModels(targetChannel);
        }
        const reconciled = reconcileModelSelection(
          modelsForChannel,
          effectiveModel,
          effectiveEffort,
        );
        if (!reconciled.modelId) {
          notifyToast("可用模型列表尚未加载完成，请稍后重试");
          return;
        }
        effectiveModel = reconciled.modelId;
        effectiveEffort = reconciled.effort;
        if (targetChannel === channel) {
          setModelId(reconciled.modelId);
          setEffort(reconciled.effort);
        }
      }

      if (targetChannel === "gemini_web_zip") {
        void saveDispatchPrefs({ channel: targetChannel });
      } else {
        void saveDispatchPrefs({
          channel: targetChannel,
          provider: targetChannel,
          modelId: effectiveModel,
          reasoningEffort: effectiveEffort,
        });
      }

      const res = await callIpc("summary_dispatch_start", {
        bookId,
        chapterIds: targetChapterIds,
        channel: targetChannel,
        modelId: targetChannel === "gemini_web_zip" ? undefined : effectiveModel,
        reasoningEffort: targetChannel === "gemini_web_zip" ? undefined : effectiveEffort,
        regenerate: shouldRegenerate,
        resumeTaskId: opts?.resumeTaskId,
      });

      clearTaskAlertDismissed(res.task.id);
      setTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)]);

      if (res.task.status === "ready") {
        const totalBatches = Math.max(1, res.task.batches.length);
        const progressText = `所有 ${totalBatches} 个批次已补录完成`;
        bumpSummaryVersion(bookId);
        bumpLibraryVersion();
        void loadBookAndChapters(true);
        setLiveProgress({
          taskId: res.task.id,
          channel: res.task.channel,
          phase: "completed",
          progressText,
          importedCount: totalBatches,
          remaining: 0,
          totalBatches,
          updatedAt: res.task.updatedAt,
        });
        setBookDispatchState(bookId, {
          taskId: res.task.id,
          channel: res.task.channel,
          phase: "completed",
          progressText,
          importedCount: totalBatches,
          remaining: 0,
          totalBatches,
          updatedAt: Date.now(),
          unreadAlert: false,
        });
        notifyToast("所有剩余批次已自动补录，正在切换到总结阅读视图");
        setTimeout(() => setBookScreen(bookId, "summary"), 550);
        return;
      }

      if (targetChannel === "gemini_web_zip" && res.webZip) {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(res.webZip.shortPrompt);
          }
        } catch {
          // ignore clipboard error
        }
        try {
          await callIpc("system_reveal_path", { path: res.webZip.zipPath });
        } catch {
          // ignore reveal error
        }
        const totalBatches = Math.max(res.webZip.batchCount, res.task.batches.length);
        const readyBatches = res.task.batches.filter((b) => b.status === "ready").length;
        const nextLive: LiveProgressState = {
          taskId: res.task.id,
          channel: "gemini_web_zip",
          phase: "waiting_zip",
          progressText: `已导出任务包（${res.webZip.batchCount} 批）并复制提示词 · 期待结果文件 ${res.webZip.expectedResultZipName}`,
          importedCount: readyBatches,
          remaining: res.webZip.batchCount,
          totalBatches,
          updatedAt: res.task.updatedAt,
        };
        setLiveProgress(nextLive);
        setBookDispatchState(bookId, {
          taskId: res.task.id,
          channel: "gemini_web_zip",
          phase: "waiting_zip",
          progressText: nextLive.progressText,
          importedCount: readyBatches,
          remaining: res.webZip.batchCount,
          totalBatches,
          updatedAt: Date.now(),
          unreadAlert: false,
        });
        notifyToast("已导出 Task ZIP、在资源管理器中定位并复制一行提示词");
      } else {
        const label = targetChannel === "antigravity" ? "Antigravity" : "Codex";
        const totalBatches = Math.max(1, res.task.batches.length);
        const readyBatches = res.task.batches.filter((b) => b.status === "ready").length;
        const remainingBatches = Math.max(1, totalBatches - readyBatches);
        const progressText =
          readyBatches > 0
            ? `已保留 ${readyBatches}/${totalBatches} 批 · 正在连接 ${label} 续跑剩余 ${remainingBatches} 批…`
            : `正在连接 ${label} 单次对话，准备处理 ${targetChapterIds.length} 个章节…`;
        setLiveProgress({
          taskId: res.task.id,
          channel: targetChannel,
          phase: "connecting",
          progressText,
          importedCount: readyBatches,
          remaining: remainingBatches,
          totalBatches,
          updatedAt: res.task.updatedAt,
        });
        setBookDispatchState(bookId, {
          taskId: res.task.id,
          channel: targetChannel,
          phase: "connecting",
          progressText,
          importedCount: readyBatches,
          remaining: remainingBatches,
          totalBatches,
          updatedAt: Date.now(),
          unreadAlert: false,
        });
      }
      scrollStatusIntoView();
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      setLiveProgress({
        taskId: `start-err-${Date.now()}`,
        channel: targetChannel,
        phase: "failed",
        progressText: "启动总结任务失败",
        importedCount: 0,
        remaining: targetChapterIds.length,
        error: errText,
        updatedAt: new Date().toISOString(),
      });
      scrollStatusIntoView();
    } finally {
      setSubmitting(false);
    }
  };

  const handleDispatchStart = async () => {
    await startDispatch(selectedChapterIds, channel);
  };

  const handleRetryFailedTask = async () => {
    const failedTask = liveProgress
      ? tasks.find((t) => t.id === liveProgress.taskId) ?? tasks[0] ?? null
      : tasks[0] ?? null;

    const summarizedSet = new Set(chapters.filter((c) => c.summarized).map((c) => c.id));
    const existingChapterSet = new Set(chapters.map((c) => c.id));

    let retryChapterIds: string[] = [];
    if (failedTask) {
      const validFromTask = failedTask.chapterIds.filter((id) => existingChapterSet.has(id));
      const pendingByBatch = new Set(
        failedTask.batches.filter((b) => b.status !== "ready").map((b) => b.chapterId),
      );
      const readyByBatch = new Set(
        failedTask.batches
          .filter((b) => b.status === "ready" && !pendingByBatch.has(b.chapterId))
          .map((b) => b.chapterId),
      );
      const unfinished = validFromTask.filter(
        (id) => pendingByBatch.has(id) || (!readyByBatch.has(id) && !summarizedSet.has(id)),
      );
      retryChapterIds = unfinished.length > 0 ? unfinished : validFromTask;
    }
    if (retryChapterIds.length === 0) {
      const defaultUnsummarized = getDefaultUnsummarizedChapterIds(chapters);
      const fallbackUnsummarized = chapters.filter((c) => !c.summarized).map((c) => c.id);
      retryChapterIds =
        selectedChapterIds.length > 0
          ? selectedChapterIds
          : defaultUnsummarized.length > 0
            ? defaultUnsummarized
            : fallbackUnsummarized.length > 0
              ? fallbackUnsummarized
              : chapters.slice(0, 1).map((c) => c.id);
    }

    const canResumeTask = Boolean(
      failedTask &&
        failedTask.status !== "outdated" &&
        failedTask.batches.some((b) => b.status !== "ready"),
    );

    const retryChannel: SummaryChannel =
      failedTask?.channel ?? liveProgress?.channel ?? channel;
    setSelectedChapterIds(retryChapterIds);
    if (retryChannel !== channel) {
      setChannel(retryChannel);
    }
    await startDispatch(retryChapterIds, retryChannel, {
      resumeTaskId: canResumeTask ? failedTask!.id : undefined,
      modelId:
        failedTask && failedTask.channel === retryChannel && failedTask.modelId
          ? failedTask.modelId
          : undefined,
      reasoningEffort:
        failedTask && failedTask.channel === retryChannel && failedTask.reasoningEffort
          ? failedTask.reasoningEffort
          : undefined,
    });
  };

  const handleManualImportZip = async () => {
    if (!isTauriRuntime()) {
      notifyToast("浏览器预览模式 · 在桌面端可手动选择结果 ZIP 校验导入");
      return;
    }
    const targetTaskId = liveProgress?.taskId || latestWebZipTask?.id;
    if (!targetTaskId) {
      notifyToast("请先导出一次 Gemini Task ZIP 以生成任务编号");
      return;
    }
    try {
      const selected = await openDialog({
        title: "选择 Gemini 结果 ZIP 文件",
        multiple: false,
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      });
      if (!selected || Array.isArray(selected)) return;

      const report = await callIpc("summary_import_web_zip", {
        bookId,
        taskId: targetTaskId,
        zipPath: selected,
      });

      const errSummary =
        report.errors.length > 0
          ? report.errors.map((e) => `${e.batchId}: ${e.error}`).join("\n")
          : undefined;
      const failedAll = report.errors.length > 0 && report.importedBatchIds.length === 0;
      const hasPartial = !failedAll && (report.errors.length > 0 || report.remainingBatches > 0);

      bumpSummaryVersion(bookId);
      bumpLibraryVersion();
      await loadBookAndChapters(true);

      const nextPhase: DispatchLivePhase = failedAll
        ? "failed"
        : hasPartial
          ? "partial"
          : "completed";
      const progressText = failedAll
        ? `结果 ZIP 校验未通过（${report.errors.length} 批失败）`
        : hasPartial
          ? report.errors.length > 0
            ? `已导入 ${report.importedBatchIds.length} 批，${report.errors.length} 批校验失败，尚余 ${report.remainingBatches} 批`
            : `已导入 ${report.importedBatchIds.length} 批，尚余 ${report.remainingBatches} 批`
          : `全部 ${report.importedBatchIds.length} 批已校验入库`;

      setLiveProgress({
        taskId: report.taskId,
        channel: "gemini_web_zip",
        phase: nextPhase,
        progressText,
        importedCount: report.importedBatchIds.length,
        remaining: report.remainingBatches,
        error: errSummary,
        updatedAt: new Date().toISOString(),
      });
      setBookDispatchState(bookId, {
        taskId: report.taskId,
        channel: "gemini_web_zip",
        phase: nextPhase,
        progressText,
        importedCount: report.importedBatchIds.length,
        remaining: report.remainingBatches,
        error: errSummary,
        updatedAt: Date.now(),
        unreadAlert: false,
      });

      if (nextPhase === "completed") {
        notifyToast(`已成功校验导入 ${report.importedBatchIds.length} 批总结`);
        setTimeout(() => setBookScreen(bookId, "summary"), 550);
      } else {
        scrollStatusIntoView();
      }
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      setLiveProgress({
        taskId: targetTaskId,
        channel: "gemini_web_zip",
        phase: "failed",
        progressText: "手动导入结果 ZIP 失败",
        importedCount: 0,
        remaining: 1,
        error: errText,
        updatedAt: new Date().toISOString(),
      });
      scrollStatusIntoView();
    }
  };

  const handleCancelDispatch = async () => {
    if (!liveProgress) return;
    if (isTauriRuntime() && liveProgress.phase !== "waiting_zip") {
      try {
        await callIpc("summary_dispatch_cancel", {
          bookId,
          taskId: liveProgress.taskId,
        });
      } catch {
        // ignore cancel error
      }
      setBookDispatchState(bookId, null);
      setLiveProgress(null);
      bumpSummaryVersion(bookId);
      bumpLibraryVersion();
      await loadBookAndChapters(true);
      notifyToast("已停止当前任务（已完成的批次已保留入库）");
      return;
    }
    setBookDispatchState(bookId, null);
    setLiveProgress(null);
    notifyToast("已停止当前任务");
  };

  const handleCopyError = async () => {
    if (!liveProgress?.error) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(liveProgress.error);
        notifyToast("已复制报错详情");
      }
    } catch {
      notifyToast("复制失败，请手动选中报错文本复制");
    }
  };

  const handleDismissProgress = () => {
    if (liveProgress?.taskId) {
      markTaskAlertDismissed(liveProgress.taskId);
    }
    clearBookDispatchAlert(bookId);
    setBookDispatchState(bookId, null);
    setLiveProgress(null);
  };

  const handleReindexChapters = async () => {
    if (reindexing) return;
    if (!isTauriRuntime()) {
      notifyToast("预览模式 · 在桌面端可重新解析 EPUB 目录索引");
      return;
    }
    const prevChapterCount = chapters.length;
    setReindexing(true);
    try {
      const res = await callIpc("book_ensure_index", { bookId, force: true });
      if (liveProgress && liveProgress.phase !== "running" && liveProgress.phase !== "connecting") {
        setBookDispatchState(bookId, null);
        setLiveProgress(null);
      }
      bumpSummaryVersion(bookId);
      bumpLibraryVersion();
      await loadBookAndChapters(false);
      const countText =
        res.chapterCount !== prevChapterCount
          ? `共 ${res.chapterCount} 章（原 ${prevChapterCount} 章）`
          : `共 ${res.chapterCount} 章`;
      notifyToast(`目录已重新解析：${countText}，${res.blockCount.toLocaleString("zh-CN")} 句`);
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      notifyToast(`重新解析目录失败：${errText}`);
    } finally {
      setReindexing(false);
    }
  };

  const summarizedCount = chapters.filter((c) => c.summarized).length;
  const hasReadableSummary = book ? book.cardCount > 0 : summarizedCount > 0;
  const isActiveRunning =
    liveProgress &&
    (liveProgress.phase === "connecting" ||
      liveProgress.phase === "running" ||
      liveProgress.phase === "importing");

  return (
    <section className="doc-pane" aria-label="总结生成面板">
      <div className="subbar">
        <div className="subbar-left">
          <span className="folio-truncate" style={{ fontSize: 13, fontWeight: 650 }}>
            {book?.title || "章节总结生成"}
          </span>
          <span className="progress-pill folio-tabular">
            {summarizedCount > 0
              ? `已总结 ${summarizedCount}/${chapters.length} 章`
              : `待生成总结 · 共 ${chapters.length} 章`}
          </span>
        </div>

        <div className="subbar-right">
          {hasReadableSummary && (
            <button
              type="button"
              className="btn-tonal"
              onClick={() => setBookScreen(bookId, "summary")}
            >
              查看已有总结
            </button>
          )}
          <button
            type="button"
            className="btn-tonal"
            onClick={() => {
              if (isTauriRuntime()) {
                void callIpc("books_update_meta", { bookId, lastView: "epub" }).catch(() => {});
              }
              setBookScreen(bookId, "epub");
            }}
          >
            <BookOpen size={13} />
            <span>切到 EPUB 原文</span>
          </button>
        </div>
      </div>

      <div className="dispatch-wrap">
        <div className="dispatch-inner">
          {/* Step 1: Select Chapters */}
          <ChapterSelector
            bookId={bookId}
            chapters={chapters}
            selectedChapterIds={selectedChapterIds}
            loading={loading}
            reindexing={reindexing}
            canReindex={!submitting && !isActiveRunning}
            onChangeSelection={setSelectedChapterIds}
            onSelectAllUnsummarized={selectAllUnsummarized}
            onReindexChapters={() => void handleReindexChapters()}
          />

          {/* Step 2: 3 Equal Channels */}
          <div className="step-section">
            <div className="step-head">
              <div className="step-title">
                <span className="step-num folio-tabular">2</span>
                <span>选择执行方式（三通道平权）</span>
              </div>
            </div>

            <div className="channel-grid" role="radiogroup" aria-label="总结执行通道">
              <button
                type="button"
                className={`channel-card ${channel === "antigravity" ? "selected" : ""}`}
                onClick={() => handleSelectChannel("antigravity")}
              >
                <span className="channel-name">Antigravity 对话</span>
                <span className="channel-desc">
                  阅读器内单次对话直连（标准 agy.exe acp），实时看进度并自动校验入库
                </span>
              </button>

              <button
                type="button"
                className={`channel-card ${channel === "codex" ? "selected" : ""}`}
                onClick={() => handleSelectChannel("codex")}
              >
                <span className="channel-name">Codex 对话</span>
                <span className="channel-desc">
                  通过 Codex 单次会话完成所选章节，实时展示批次进度并自动校验入库
                </span>
              </button>

              <button
                type="button"
                className={`channel-card ${channel === "gemini_web_zip" ? "selected" : ""}`}
                onClick={() => handleSelectChannel("gemini_web_zip")}
              >
                <span className="channel-name">Gemini 网页 Task ZIP</span>
                <span className="channel-desc">
                  一键导出任务 ZIP + 复制一行提示词，监听下载目录自动捕获结果导入
                </span>
              </button>
            </div>

            {/* Dynamic Footer */}
            <div className="dispatch-foot">
              {channel === "gemini_web_zip" ? (
                <>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 11.5,
                      color: "var(--savor-ink-2)",
                      minWidth: 0,
                    }}
                  >
                    <FolderOpen size={13} style={{ flexShrink: 0, color: "var(--savor-ink-3)" }} />
                    <span className="folio-truncate">
                      监听目录：
                      <code style={{ fontSize: 11, fontFamily: "var(--folio-font-mono)" }}>
                        {watchDir.dirPath || "未配置"}
                      </code>
                      {watchDir.enabled ? "（自动导入已开启）" : "（监听未开启）"}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      title="配置监听目录"
                      aria-label="配置监听目录"
                      onClick={() => openSettings("ai")}
                    >
                      <Settings size={13} />
                    </button>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="btn-tonal surface"
                      onClick={() => void handleManualImportZip()}
                    >
                      <Upload size={13} />
                      <span>手动导入 ZIP</span>
                    </button>
                    <button
                      type="button"
                      className="btn-filled"
                      disabled={submitting || selectedChapterIds.length === 0}
                      onClick={() => void handleDispatchStart()}
                    >
                      {submitting ? "打包中…" : "导出 ZIP 并复制提示词"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--savor-ink-2)" }}>
                    <span>模型</span>
                    <select
                      className="mini-select"
                      style={{ height: 26 }}
                      aria-label="选择总结模型"
                      disabled={loadingModels && activeProviderModels.length === 0}
                      value={activeModelObj?.id ?? ""}
                      onChange={(e) => {
                        userEditedPrefsRef.current = true;
                        const reconciled = reconcileModelSelection(
                          activeProviderModels,
                          e.target.value,
                          effort,
                        );
                        setModelId(reconciled.modelId);
                        setEffort(reconciled.effort);
                        void saveDispatchPrefs({
                          channel,
                          provider: activeProvider,
                          modelId: reconciled.modelId,
                          reasoningEffort: reconciled.effort,
                        });
                      }}
                    >
                      {activeProviderModels.length === 0 ? (
                        <option value="">
                          {loadingModels ? "加载模型中…" : "暂无可用模型"}
                        </option>
                      ) : (
                        activeProviderModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName}
                          </option>
                        ))
                      )}
                    </select>

                    {activeModelObj && activeModelObj.supportedEfforts.length > 0 && (
                      <>
                        <span>强度</span>
                        <select
                          className="mini-select"
                          style={{ height: 26, maxWidth: 86 }}
                          aria-label="选择推理强度"
                          value={effort}
                          onChange={(e) => {
                            userEditedPrefsRef.current = true;
                            const nextEffort = e.target.value;
                            setEffort(nextEffort);
                            void saveDispatchPrefs({
                              channel,
                              provider: activeProvider,
                              modelId: activeModelObj?.id ?? modelId,
                              reasoningEffort: nextEffort,
                            });
                          }}
                        >
                          {activeModelObj.supportedEfforts.map((eff) => (
                            <option key={eff} value={eff}>
                              {eff}
                            </option>
                          ))}
                        </select>
                      </>
                    )}

                    {tauriRuntime && (
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 24, height: 24 }}
                        disabled={loadingModels}
                        title={loadingModels ? "正在刷新模型列表…" : "刷新模型列表"}
                        aria-label="刷新模型列表"
                        onClick={() => void loadAiModels(activeProvider, { forceRefresh: true })}
                      >
                        <RefreshCw size={12} />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    className="btn-filled"
                    disabled={
                      submitting ||
                      Boolean(isActiveRunning) ||
                      selectedChapterIds.length === 0 ||
                      (loadingModels && activeProviderModels.length === 0)
                    }
                    onClick={() => void handleDispatchStart()}
                  >
                    {submitting
                      ? "正在启动…"
                      : `发送到 ${channel === "antigravity" ? "Antigravity" : "Codex"} 单次对话`}
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Live / Persistent Diagnostic Banner */}
          {liveProgress && (
            <div ref={statusBannerRef}>
              <DispatchStatusBanner
                progress={liveProgress}
                hasSummarizedChapters={summarizedCount > 0}
                retrying={submitting}
                onStop={() => void handleCancelDispatch()}
                onRetry={() => void handleRetryFailedTask()}
                onViewSummary={() => setBookScreen(bookId, "summary")}
                onCopyError={() => void handleCopyError()}
                onDismiss={handleDismissProgress}
              />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
