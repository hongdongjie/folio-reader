import { create } from "zustand";
import type {
  AiModelOption,
  AiProvider,
  ChatAttachmentInput,
  ChatScope,
  MobileSyncStatus,
  SiYuanStatus,
  SummaryChannel,
  SummaryDispatchPrefs,
  SummaryItem,
  SummaryRewritePrefs,
  TypographySettings,
} from "@/contracts/domain";
import { PREVIEW_MODELS } from "@/components/previewData";
import {
  AI_MODELS_REFRESH_TTL_MS,
  DEFAULT_SUMMARY_DISPATCH_PREFS,
  DEFAULT_SUMMARY_REWRITE_PREFS,
  formatReasoningEffortLabel,
  mergeSummaryDispatchPrefs,
  mergeSummaryRewritePrefs,
  readPersistedAiModels,
  readPersistedDispatchPrefs,
  readPersistedRewritePrefs,
  sanitizeAiModelOptions,
  sanitizeSummaryDispatchPrefs,
  sanitizeSummaryRewritePrefs,
  writePersistedAiModels,
  writePersistedDispatchPrefs,
  writePersistedRewritePrefs,
  type SummaryDispatchPrefsPatch,
  type SummaryRewritePrefsPatch,
} from "@/lib/aiModels";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";
import { normalizeSummaryTitleColor } from "@/lib/summaryTitleColor";
import { useAppStore, type ToastAction } from "@/stores/appStore";

export const DEFAULT_TYPOGRAPHY: TypographySettings = {
  theme: "sugar",
  summaryViewMode: "flow",
  showSummaryTitle: true,
  summaryTitlePosition: "below",
  summaryTitleColor: "default",
  showTopicLabel: false,
  fontSize: 15,
  citationFontSize: 16,
  lineHeight: 1.85,
  pageWidth: 610,
  fontFamily: "serif",
  epubLayout: "scroll",
};

const SHOW_CITATIONS_STORAGE_KEY = "folio.showCitations";
const TYPO_STORAGE_KEY = "folio.typography";

export function readPersistedShowCitations(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return true;
    const raw = window.localStorage.getItem(SHOW_CITATIONS_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== "false";
  } catch {
    return true;
  }
}

export function persistShowCitations(show: boolean): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(SHOW_CITATIONS_STORAGE_KEY, String(show));
    }
  } catch {
    // ignore storage errors
  }
}

function normalizeTypography(
  base: TypographySettings,
  patch: Partial<TypographySettings>,
): TypographySettings {
  const rawCitationSize = patch.citationFontSize ?? base.citationFontSize ?? 16;
  const safeCitationSize = Number.isFinite(rawCitationSize)
    ? Math.max(12, Math.min(24, Math.round(rawCitationSize)))
    : 16;
  return {
    ...base,
    ...patch,
    theme: (patch.theme ?? base.theme) === "light" ? "light" : "sugar",
    summaryViewMode: (patch.summaryViewMode ?? base.summaryViewMode) === "card" ? "card" : "flow",
    showSummaryTitle: (patch.showSummaryTitle ?? base.showSummaryTitle) !== false,
    summaryTitlePosition:
      (patch.summaryTitlePosition ?? base.summaryTitlePosition) === "above" ? "above" : "below",
    summaryTitleColor: normalizeSummaryTitleColor(
      patch.summaryTitleColor ?? base.summaryTitleColor,
    ),
    showTopicLabel: Boolean(patch.showTopicLabel ?? base.showTopicLabel),
    citationFontSize: safeCitationSize,
  };
}

function readLocalTypography(): TypographySettings {
  try {
    if (typeof window === "undefined" || !window.localStorage) return DEFAULT_TYPOGRAPHY;
    const raw = window.localStorage.getItem(TYPO_STORAGE_KEY);
    if (!raw) return DEFAULT_TYPOGRAPHY;
    const parsed = JSON.parse(raw) as Partial<TypographySettings>;
    return normalizeTypography(DEFAULT_TYPOGRAPHY, parsed);
  } catch {
    return DEFAULT_TYPOGRAPHY;
  }
}

function writeLocalTypography(settings: TypographySettings): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(TYPO_STORAGE_KEY, JSON.stringify(settings));
    }
  } catch {
    // ignore
  }
}

export interface EpubNavTarget {
  bookId: string;
  cfi?: string | null;
  spineHref?: string | null;
  textQuote?: string | null;
  nonce: number;
}

export interface SummaryJumpTarget {
  bookId: string;
  itemId?: string;
  chapterId?: string;
  nonce: number;
}

export interface ChatLaunchRequest {
  bookId: string;
  scope: ChatScope;
  title: string;
  chapterId?: string;
  cardItemId?: string;
  selectionQuote?: string;
  nonce: number;
}

export interface PendingChatAttachment extends ChatAttachmentInput {
  localId: string;
  /** Optional instant preview data URL for thumbnails before backend persistence */
  previewDataUrl?: string;
}

export type QuickAskTargetMode = "append" | "new";

export interface QuickAskRequest {
  bookId: string;
  question: string;
  attachments: PendingChatAttachment[];
  autoSend: boolean;
  targetMode: QuickAskTargetMode;
  /** Whether the AI panel was already open when dispatched (controls append-current vs chapter routing). */
  preferActiveSession?: boolean;
  chapterId?: string;
  cardItemId?: string;
  cardTitle?: string;
  nonce: number;
}

export type SummaryNoticeTone = "completed" | "partial" | "failed";

export interface SummaryNoticeItem {
  id: string;
  bookId: string;
  bookTitle: string;
  taskId: string;
  tone: SummaryNoticeTone;
  title: string;
  detail: string;
  scopeLabel: string;
  actionLabel: string;
  targetScreen: "summary" | "dispatch";
  createdAt: number;
  persistent: boolean;
}

export interface PushSummaryNoticeInput {
  bookId: string;
  bookTitle: string;
  taskId: string;
  tone: SummaryNoticeTone;
  title: string;
  detail: string;
  scopeLabel: string;
  actionLabel?: string;
  targetScreen?: "summary" | "dispatch";
  persistent?: boolean;
  durationMs?: number;
}

export type DispatchLivePhase =
  | "connecting"
  | "running"
  | "importing"
  | "completed"
  | "partial"
  | "failed"
  | "interrupted"
  | "waiting_zip";

export interface BookDispatchLiveState {
  taskId: string;
  channel?: SummaryChannel;
  phase: DispatchLivePhase;
  progressText: string;
  importedCount: number;
  remaining: number;
  totalBatches?: number;
  error?: string;
  updatedAt: number;
  unreadAlert: boolean;
}

export interface ActiveCardTarget {
  itemId: string;
  chapterId: string | null;
}

export interface NoteRewriteState {
  status: "running" | "error";
  error?: string;
  updatedAt: number;
}

export interface RewrittenSummaryItemEvent {
  item: SummaryItem;
  nonce: number;
}

export function makeNoteRewriteKey(bookId: string, chapterId: string, itemId: string): string {
  return `${bookId}\u001f${chapterId}\u001f${itemId}`;
}

interface FolioUiBusState {
  typography: TypographySettings;
  typographyLoaded: boolean;
  siyuanStatus: SiYuanStatus | null;
  mobileSyncStatus: MobileSyncStatus | null;
  libraryVersion: number;
  summaryVersionByBook: Record<string, number>;
  epubNavTarget: EpubNavTarget | null;
  summaryJumpTarget: SummaryJumpTarget | null;
  chatLaunchRequest: ChatLaunchRequest | null;
  quickAskRequest: QuickAskRequest | null;
  activeCardByBook: Record<string, ActiveCardTarget | null>;
  findFocusNonce: number;
  summaryNotices: SummaryNoticeItem[];
  dispatchStateByBook: Record<string, BookDispatchLiveState>;
  dismissedTaskAlertIds: Record<string, true>;
  aiModelsByProvider: Record<AiProvider, AiModelOption[]>;
  aiModelsFetchedAt: Record<AiProvider, number>;
  aiModelsLoading: Record<AiProvider, boolean>;
  aiModelsError: Record<AiProvider, string | null>;
  dispatchPrefs: SummaryDispatchPrefs;
  dispatchPrefsLoaded: boolean;
  rewritePrefs: SummaryRewritePrefs;
  rewritePrefsLoaded: boolean;
  noteRewriteByKey: Record<string, NoteRewriteState>;
  latestRewrittenItemByBook: Record<string, RewrittenSummaryItemEvent>;

  loadTypography: () => Promise<TypographySettings>;
  patchTypography: (patch: Partial<TypographySettings>) => Promise<TypographySettings>;
  loadAiModels: (
    provider: AiProvider,
    options?: { forceRefresh?: boolean },
  ) => Promise<AiModelOption[]>;
  loadDispatchPrefs: () => Promise<SummaryDispatchPrefs>;
  saveDispatchPrefs: (patch: SummaryDispatchPrefsPatch) => Promise<SummaryDispatchPrefs>;
  loadRewritePrefs: () => Promise<SummaryRewritePrefs>;
  saveRewritePrefs: (patch: SummaryRewritePrefsPatch) => Promise<SummaryRewritePrefs>;
  setNoteRewriteState: (key: string, state: NoteRewriteState | null) => void;
  publishRewrittenSummaryItem: (bookId: string, item: SummaryItem) => void;
  setSiyuanStatus: (status: SiYuanStatus | null) => void;
  setMobileSyncStatus: (status: MobileSyncStatus | null) => void;
  bumpLibraryVersion: () => void;
  bumpSummaryVersion: (bookId: string) => void;
  requestEpubNav: (target: Omit<EpubNavTarget, "nonce">) => void;
  clearEpubNav: () => void;
  requestSummaryJump: (target: Omit<SummaryJumpTarget, "nonce">) => void;
  clearSummaryJump: () => void;
  requestChatLaunch: (req: Omit<ChatLaunchRequest, "nonce">) => void;
  clearChatLaunch: () => void;
  requestQuickAsk: (req: Omit<QuickAskRequest, "nonce">) => void;
  clearQuickAsk: () => void;
  setActiveCard: (bookId: string, target: ActiveCardTarget | null) => void;
  bumpFindFocusNonce: () => void;
  setBookDispatchState: (bookId: string, state: BookDispatchLiveState | null) => void;
  clearBookDispatchAlert: (bookId: string) => void;
  markTaskAlertDismissed: (taskId: string) => void;
  clearTaskAlertDismissed: (taskId: string) => void;
}

function syncTypographyToAppStore(next: TypographySettings): void {
  const app = useAppStore.getState();
  const safeTheme = next.theme === "light" ? "light" : "sugar";
  const safeViewMode = next.summaryViewMode === "card" ? "card" : "flow";
  const safeShowTitle = next.showSummaryTitle !== false;
  const safePos = next.summaryTitlePosition === "above" ? "above" : "below";
  const safeTitleColor = normalizeSummaryTitleColor(next.summaryTitleColor);
  if (app.theme !== safeTheme) {
    if (typeof document !== "undefined") {
      app.setTheme(safeTheme);
    } else {
      useAppStore.setState({ theme: safeTheme });
    }
  } else if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = safeTheme;
  }
  if (app.summaryViewMode !== safeViewMode) {
    app.setSummaryViewMode(safeViewMode);
  }
  if (app.showSummaryTitle !== safeShowTitle) {
    app.setShowSummaryTitle(safeShowTitle);
  }
  if (app.summaryTitlePosition !== safePos) {
    app.setSummaryTitlePosition(safePos);
  }
  if (app.summaryTitleColor !== safeTitleColor) {
    app.setSummaryTitleColor(safeTitleColor);
  }
  if (app.showTopicLabel !== Boolean(next.showTopicLabel)) {
    app.setShowTopicLabel(Boolean(next.showTopicLabel));
  }
}

export interface NotifyToastOptions {
  durationMs?: number;
  action?: ToastAction;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastDeadline = 0;
let toastRemainingMs = 0;
let toastPaused = false;
let toastSeq = 0;

function clearToastTimer(): void {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
}

function scheduleToastDismiss(seq: number, delayMs: number): void {
  clearToastTimer();
  toastRemainingMs = Math.max(delayMs, 0);
  toastDeadline = Date.now() + toastRemainingMs;
  toastTimer = setTimeout(() => {
    if (toastSeq === seq) {
      toastTimer = null;
      toastRemainingMs = 0;
      toastPaused = false;
      useAppStore.getState().showToast(null);
    }
  }, toastRemainingMs);
}

export function dismissToast(): void {
  toastSeq += 1;
  toastPaused = false;
  toastRemainingMs = 0;
  clearToastTimer();
  useAppStore.getState().showToast(null);
}

export function pauseToastDismiss(): void {
  if (!toastTimer || toastPaused) return;
  toastPaused = true;
  toastRemainingMs = Math.max(toastDeadline - Date.now(), 0);
  clearToastTimer();
}

export function resumeToastDismiss(): void {
  if (!toastPaused) return;
  toastPaused = false;
  if (!useAppStore.getState().toastMessage) return;
  scheduleToastDismiss(toastSeq, Math.max(toastRemainingMs, 1200));
}

export function notifyToast(
  message: string,
  durationOrOptions?: number | NotifyToastOptions,
): void {
  const options: NotifyToastOptions =
    typeof durationOrOptions === "number"
      ? { durationMs: durationOrOptions }
      : (durationOrOptions ?? {});
  const action = options.action ?? null;
  const durationMs = options.durationMs ?? (action ? 5200 : 2800);
  toastSeq += 1;
  toastPaused = false;
  useAppStore.getState().showToast(message, action);
  scheduleToastDismiss(toastSeq, durationMs);
}

export async function openSiYuanNote(blockId: string): Promise<void> {
  const trimmed = blockId.trim();
  if (!trimmed) return;
  if (!isTauriRuntime()) {
    notifyToast(`预览模式：已模拟跳转思源笔记（${trimmed}）`);
    return;
  }
  try {
    await callIpc("siyuan_open_block", { blockId: trimmed });
  } catch (err) {
    notifyToast(`跳转思源失败：${String(err)}`);
  }
}

const MAX_SUMMARY_NOTICES = 3;
const DEFAULT_COMPLETED_NOTICE_MS = 8500;

interface NoticeTimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  deadline: number;
  remainingMs: number;
  paused: boolean;
}

const noticeTimers = new Map<string, NoticeTimerEntry>();

function clearNoticeTimer(id: string): void {
  const entry = noticeTimers.get(id);
  if (entry?.timer) {
    clearTimeout(entry.timer);
  }
  noticeTimers.delete(id);
}

function scheduleNoticeAutoDismiss(id: string, delayMs: number): void {
  clearNoticeTimer(id);
  const clamped = Math.max(delayMs, 0);
  const entry: NoticeTimerEntry = {
    timer: null,
    deadline: Date.now() + clamped,
    remainingMs: clamped,
    paused: false,
  };
  entry.timer = setTimeout(() => {
    noticeTimers.delete(id);
    useFolioBus.setState((s) => ({
      summaryNotices: s.summaryNotices.filter((n) => n.id !== id),
    }));
  }, clamped);
  noticeTimers.set(id, entry);
}

export function pushSummaryNotice(input: PushSummaryNoticeInput): string {
  const persistent = input.persistent ?? input.tone !== "completed";
  const targetScreen = input.targetScreen ?? (input.tone === "completed" ? "summary" : "dispatch");
  const actionLabel =
    input.actionLabel ??
    (input.tone === "completed" ? "查看总结" : input.tone === "partial" ? "查看详情" : "查看原因");
  const id = `${input.bookId}:${input.taskId || "task"}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;

  const item: SummaryNoticeItem = {
    id,
    bookId: input.bookId,
    bookTitle: input.bookTitle || "未命名书籍",
    taskId: input.taskId,
    tone: input.tone,
    title: input.title,
    detail: input.detail,
    scopeLabel: input.scopeLabel,
    actionLabel,
    targetScreen,
    createdAt: Date.now(),
    persistent,
  };

  useFolioBus.setState((s) => {
    const filtered = s.summaryNotices.filter((existing) => {
      const sameBookAndTask =
        existing.bookId === item.bookId &&
        (existing.taskId === item.taskId || (!existing.taskId && !item.taskId));
      if (sameBookAndTask) {
        clearNoticeTimer(existing.id);
        return false;
      }
      return true;
    });
    const combined = [item, ...filtered];
    const evicted = combined.slice(MAX_SUMMARY_NOTICES);
    for (const old of evicted) {
      clearNoticeTimer(old.id);
    }
    return {
      summaryNotices: combined.slice(0, MAX_SUMMARY_NOTICES),
    };
  });

  if (!persistent) {
    scheduleNoticeAutoDismiss(id, input.durationMs ?? DEFAULT_COMPLETED_NOTICE_MS);
  }
  return id;
}

export function dismissSummaryNotice(id: string): void {
  clearNoticeTimer(id);
  useFolioBus.setState((s) => ({
    summaryNotices: s.summaryNotices.filter((n) => n.id !== id),
  }));
}

export function dismissSummaryNoticesForBook(bookId: string): void {
  const current = useFolioBus.getState().summaryNotices;
  for (const item of current) {
    if (item.bookId === bookId) {
      clearNoticeTimer(item.id);
    }
  }
  useFolioBus.setState((s) => ({
    summaryNotices: s.summaryNotices.filter((n) => n.bookId !== bookId),
  }));
}

export function clearAllSummaryNotices(): void {
  for (const id of Array.from(noticeTimers.keys())) {
    clearNoticeTimer(id);
  }
  useFolioBus.setState({ summaryNotices: [] });
}

export function pauseSummaryNotice(id: string): void {
  const entry = noticeTimers.get(id);
  if (!entry || entry.paused || !entry.timer) return;
  clearTimeout(entry.timer);
  entry.timer = null;
  entry.paused = true;
  entry.remainingMs = Math.max(entry.deadline - Date.now(), 0);
}

export function resumeSummaryNotice(id: string): void {
  const entry = noticeTimers.get(id);
  if (!entry || !entry.paused) return;
  const exists = useFolioBus.getState().summaryNotices.some((n) => n.id === id);
  if (!exists) {
    noticeTimers.delete(id);
    return;
  }
  scheduleNoticeAutoDismiss(id, Math.max(entry.remainingMs, 1800));
}

let latestTypographyPatchSeq = 0;

const inflightModelRequests: Partial<Record<AiProvider, Promise<AiModelOption[]>>> = {};

let inflightRewritePrefsSave: Promise<SummaryRewritePrefs> | null = null;

export function resetAiModelCacheForTest(): void {
  delete inflightModelRequests.antigravity;
  delete inflightModelRequests.codex;
  inflightRewritePrefsSave = null;
  useFolioBus.setState({
    aiModelsByProvider: { antigravity: [], codex: [] },
    aiModelsFetchedAt: { antigravity: 0, codex: 0 },
    aiModelsLoading: { antigravity: false, codex: false },
    aiModelsError: { antigravity: null, codex: null },
    dispatchPrefs: sanitizeSummaryDispatchPrefs(DEFAULT_SUMMARY_DISPATCH_PREFS),
    dispatchPrefsLoaded: false,
    rewritePrefs: sanitizeSummaryRewritePrefs(DEFAULT_SUMMARY_REWRITE_PREFS),
    rewritePrefsLoaded: false,
    noteRewriteByKey: {},
    latestRewrittenItemByBook: {},
  });
}

export const useFolioBus = create<FolioUiBusState>((set, get) => ({
  typography: DEFAULT_TYPOGRAPHY,
  typographyLoaded: false,
  siyuanStatus: null,
  mobileSyncStatus: null,
  libraryVersion: 0,
  summaryVersionByBook: {},
  epubNavTarget: null,
  summaryJumpTarget: null,
  chatLaunchRequest: null,
  quickAskRequest: null,
  activeCardByBook: {},
  findFocusNonce: 0,
  summaryNotices: [],
  dispatchStateByBook: {},
  dismissedTaskAlertIds: {},
  aiModelsByProvider: { antigravity: [], codex: [] },
  aiModelsFetchedAt: { antigravity: 0, codex: 0 },
  aiModelsLoading: { antigravity: false, codex: false },
  aiModelsError: { antigravity: null, codex: null },
  dispatchPrefs: sanitizeSummaryDispatchPrefs(DEFAULT_SUMMARY_DISPATCH_PREFS),
  dispatchPrefsLoaded: false,
  rewritePrefs: sanitizeSummaryRewritePrefs(DEFAULT_SUMMARY_REWRITE_PREFS),
  rewritePrefsLoaded: false,
  noteRewriteByKey: {},
  latestRewrittenItemByBook: {},

  loadAiModels: async (provider, options) => {
    const forceRefresh = Boolean(options?.forceRefresh);

    if (!isTauriRuntime()) {
      const preview = PREVIEW_MODELS[provider];
      set((s) => ({
        aiModelsByProvider: { ...s.aiModelsByProvider, [provider]: preview },
        aiModelsFetchedAt: { ...s.aiModelsFetchedAt, [provider]: Date.now() },
        aiModelsLoading: { ...s.aiModelsLoading, [provider]: false },
        aiModelsError: { ...s.aiModelsError, [provider]: null },
      }));
      return preview;
    }

    const current = get();
    if (!forceRefresh) {
      if (current.aiModelsByProvider[provider].length === 0) {
        const persisted = readPersistedAiModels(provider);
        if (persisted.length > 0) {
          set((s) => ({
            aiModelsByProvider: { ...s.aiModelsByProvider, [provider]: persisted },
          }));
        }
      }
      const latest = get();
      const fetchedAt = latest.aiModelsFetchedAt[provider];
      const existingList = latest.aiModelsByProvider[provider];
      if (
        fetchedAt > 0 &&
        Date.now() - fetchedAt < AI_MODELS_REFRESH_TTL_MS &&
        existingList.length > 0
      ) {
        return existingList;
      }
      const inflight = inflightModelRequests[provider];
      if (inflight) {
        return inflight;
      }
    }

    set((s) => ({
      aiModelsLoading: { ...s.aiModelsLoading, [provider]: true },
      aiModelsError: { ...s.aiModelsError, [provider]: null },
    }));

    let req!: Promise<AiModelOption[]>;
    req = (async (): Promise<AiModelOption[]> => {
      try {
        const raw = await callIpc(
          "ai_models_list",
          forceRefresh ? { provider, forceRefresh: true } : { provider },
        );
        const clean = sanitizeAiModelOptions(raw);
        if (clean.length > 0) {
          writePersistedAiModels(provider, clean);
          set((s) => ({
            aiModelsByProvider: { ...s.aiModelsByProvider, [provider]: clean },
            aiModelsFetchedAt: { ...s.aiModelsFetchedAt, [provider]: Date.now() },
            aiModelsLoading: { ...s.aiModelsLoading, [provider]: false },
            aiModelsError: { ...s.aiModelsError, [provider]: null },
          }));
          return clean;
        }
        const existing = get().aiModelsByProvider[provider];
        const cached = existing.length > 0 ? existing : readPersistedAiModels(provider);
        set((s) => ({
          aiModelsByProvider:
            cached.length > 0
              ? { ...s.aiModelsByProvider, [provider]: cached }
              : s.aiModelsByProvider,
          aiModelsLoading: { ...s.aiModelsLoading, [provider]: false },
          aiModelsError: { ...s.aiModelsError, [provider]: "未返回可用模型列表" },
        }));
        return cached;
      } catch (err) {
        const existing = get().aiModelsByProvider[provider];
        const cached = existing.length > 0 ? existing : readPersistedAiModels(provider);
        set((s) => ({
          aiModelsByProvider:
            cached.length > 0
              ? { ...s.aiModelsByProvider, [provider]: cached }
              : s.aiModelsByProvider,
          aiModelsLoading: { ...s.aiModelsLoading, [provider]: false },
          aiModelsError: { ...s.aiModelsError, [provider]: String(err) },
        }));
        return cached;
      } finally {
        if (inflightModelRequests[provider] === req) {
          delete inflightModelRequests[provider];
        }
      }
    })();

    inflightModelRequests[provider] = req;
    return req;
  },

  loadDispatchPrefs: async () => {
    let loaded = readPersistedDispatchPrefs();
    if (isTauriRuntime()) {
      try {
        const remote = await callIpc("summary_get_dispatch_prefs", {});
        loaded = sanitizeSummaryDispatchPrefs(remote);
      } catch {
        // fallback to localStorage / defaults
      }
    }
    writePersistedDispatchPrefs(loaded);
    set({ dispatchPrefs: loaded, dispatchPrefsLoaded: true });
    return loaded;
  },

  saveDispatchPrefs: async (patch) => {
    const base = get().dispatchPrefsLoaded ? get().dispatchPrefs : readPersistedDispatchPrefs();
    const merged = mergeSummaryDispatchPrefs(base, patch);
    writePersistedDispatchPrefs(merged);
    set({ dispatchPrefs: merged, dispatchPrefsLoaded: true });
    if (isTauriRuntime()) {
      try {
        const persisted = await callIpc("summary_set_dispatch_prefs", {
          channel: patch.channel,
          provider: patch.provider,
          modelId: patch.modelId?.trim() || undefined,
          reasoningEffort:
            patch.reasoningEffort !== undefined ? patch.reasoningEffort.trim() : undefined,
        });
        const clean = sanitizeSummaryDispatchPrefs(persisted);
        writePersistedDispatchPrefs(clean);
        set({ dispatchPrefs: clean, dispatchPrefsLoaded: true });
        return clean;
      } catch {
        return merged;
      }
    }
    return merged;
  },

  loadRewritePrefs: async () => {
    let loaded = readPersistedRewritePrefs();
    if (isTauriRuntime()) {
      try {
        const remote = await callIpc("summary_get_rewrite_prefs", {});
        loaded = sanitizeSummaryRewritePrefs(remote);
      } catch {
        // fallback to localStorage / defaults
      }
    }
    writePersistedRewritePrefs(loaded);
    set({ rewritePrefs: loaded, rewritePrefsLoaded: true });
    return loaded;
  },

  saveRewritePrefs: async (patch) => {
    const base = get().rewritePrefsLoaded ? get().rewritePrefs : readPersistedRewritePrefs();
    const merged = mergeSummaryRewritePrefs(base, patch);
    writePersistedRewritePrefs(merged);
    set({ rewritePrefs: merged, rewritePrefsLoaded: true });
    if (isTauriRuntime()) {
      const req = (async () => {
        try {
          const persisted = await callIpc("summary_set_rewrite_prefs", {
            provider: patch.provider,
            modelId: patch.modelId?.trim() || undefined,
            reasoningEffort:
              patch.reasoningEffort !== undefined ? patch.reasoningEffort.trim() : undefined,
          });
          const clean = sanitizeSummaryRewritePrefs(persisted);
          writePersistedRewritePrefs(clean);
          set({ rewritePrefs: clean, rewritePrefsLoaded: true });
          return clean;
        } catch {
          return merged;
        }
      })();
      inflightRewritePrefsSave = req;
      try {
        return await req;
      } finally {
        if (inflightRewritePrefsSave === req) {
          inflightRewritePrefsSave = null;
        }
      }
    }
    return merged;
  },

  loadTypography: async () => {
    let loaded = readLocalTypography();
    if (isTauriRuntime()) {
      try {
        const remote = await callIpc("settings_get_typography", {});
        loaded = normalizeTypography(DEFAULT_TYPOGRAPHY, remote);
      } catch {
        // fallback to default/local
      }
    }
    writeLocalTypography(loaded);
    syncTypographyToAppStore(loaded);
    set({ typography: loaded, typographyLoaded: true });
    return loaded;
  },

  patchTypography: async (patch) => {
    const seq = ++latestTypographyPatchSeq;
    const normalizedPatch: Partial<TypographySettings> =
      patch.summaryTitleColor !== undefined
        ? { ...patch, summaryTitleColor: normalizeSummaryTitleColor(patch.summaryTitleColor) }
        : patch;
    const merged = normalizeTypography(get().typography, normalizedPatch);
    writeLocalTypography(merged);
    syncTypographyToAppStore(merged);
    set({ typography: merged });
    if (isTauriRuntime()) {
      try {
        const persisted = await callIpc("settings_set_typography", { patch: normalizedPatch });
        const normalized = normalizeTypography(merged, persisted);
        if (seq !== latestTypographyPatchSeq) {
          return get().typography;
        }
        writeLocalTypography(normalized);
        syncTypographyToAppStore(normalized);
        set({ typography: normalized });
        return normalized;
      } catch {
        return merged;
      }
    }
    return merged;
  },

  setSiyuanStatus: (siyuanStatus) => set({ siyuanStatus }),
  setMobileSyncStatus: (mobileSyncStatus) => set({ mobileSyncStatus }),

  bumpLibraryVersion: () => set((s) => ({ libraryVersion: s.libraryVersion + 1 })),
  bumpSummaryVersion: (bookId) =>
    set((s) => ({
      summaryVersionByBook: {
        ...s.summaryVersionByBook,
        [bookId]: (s.summaryVersionByBook[bookId] ?? 0) + 1,
      },
    })),

  requestEpubNav: (target) => set({ epubNavTarget: { ...target, nonce: Date.now() + Math.random() } }),
  clearEpubNav: () => set({ epubNavTarget: null }),

  requestSummaryJump: (target) =>
    set({ summaryJumpTarget: { ...target, nonce: Date.now() + Math.random() } }),
  clearSummaryJump: () => set({ summaryJumpTarget: null }),

  requestChatLaunch: (req) =>
    set({ chatLaunchRequest: { ...req, nonce: Date.now() + Math.random() } }),
  clearChatLaunch: () => set({ chatLaunchRequest: null }),
  requestQuickAsk: (req) =>
    set({ quickAskRequest: { ...req, nonce: Date.now() + Math.random() } }),
  clearQuickAsk: () => set({ quickAskRequest: null }),

  setActiveCard: (bookId, target) =>
    set((s) => ({
      activeCardByBook: {
        ...s.activeCardByBook,
        [bookId]: target,
      },
    })),

  bumpFindFocusNonce: () => set((s) => ({ findFocusNonce: s.findFocusNonce + 1 })),

  setBookDispatchState: (bookId, state) =>
    set((s) => {
      const next = { ...s.dispatchStateByBook };
      if (state) {
        next[bookId] = state;
      } else {
        delete next[bookId];
      }
      return { dispatchStateByBook: next };
    }),

  clearBookDispatchAlert: (bookId) =>
    set((s) => {
      const prev = s.dispatchStateByBook[bookId];
      if (!prev || !prev.unreadAlert) return s;
      return {
        dispatchStateByBook: {
          ...s.dispatchStateByBook,
          [bookId]: { ...prev, unreadAlert: false },
        },
      };
    }),

  markTaskAlertDismissed: (taskId) =>
    set((s) => ({
      dismissedTaskAlertIds: {
        ...s.dismissedTaskAlertIds,
        [taskId]: true,
      },
    })),

  clearTaskAlertDismissed: (taskId) =>
    set((s) => {
      if (!(taskId in s.dismissedTaskAlertIds)) return s;
      const next = { ...s.dismissedTaskAlertIds };
      delete next[taskId];
      return { dismissedTaskAlertIds: next };
    }),

  setNoteRewriteState: (key, state) =>
    set((s) => {
      const next = { ...s.noteRewriteByKey };
      if (state) {
        next[key] = state;
      } else {
        delete next[key];
      }
      return { noteRewriteByKey: next };
    }),

  publishRewrittenSummaryItem: (bookId, item) =>
    set((s) => ({
      latestRewrittenItemByBook: {
        ...s.latestRewrittenItemByBook,
        [bookId]: { item, nonce: Date.now() + Math.random() },
      },
    })),
}));

export async function restoreSummaryItemGlobal(
  bookId: string,
  previousItem: SummaryItem,
): Promise<void> {
  const shortTitle =
    previousItem.title.length > 14 ? `${previousItem.title.slice(0, 14)}…` : previousItem.title;
  const bus = useFolioBus.getState();

  if (!isTauriRuntime()) {
    bus.publishRewrittenSummaryItem(bookId, previousItem);
    notifyToast(`已恢复上一版「${shortTitle}」`);
    return;
  }

  try {
    const restored = await callIpc("summary_item_restore", {
      bookId,
      chapterId: previousItem.chapterId,
      itemId: previousItem.id,
      title: previousItem.title,
      topicLabel: previousItem.topicLabel,
      body: previousItem.body,
      sourceIds: previousItem.sourceIds,
      relatedItemIds: previousItem.relatedItemIds,
      citations: previousItem.citations,
    });
    useFolioBus.getState().publishRewrittenSummaryItem(bookId, restored);
    notifyToast(`已恢复上一版「${shortTitle}」`);
  } catch (err) {
    notifyToast(`恢复上一版失败：${err instanceof Error ? err.message : String(err)}`, 4500);
  }
}

export interface RegenerateSummaryItemOverride {
  provider?: AiProvider;
  modelId?: string;
  reasoningEffort?: string;
}

export async function regenerateSummaryItemGlobal(
  bookId: string,
  item: SummaryItem,
  override?: RegenerateSummaryItemOverride,
): Promise<void> {
  const key = makeNoteRewriteKey(bookId, item.chapterId, item.id);
  const current = useFolioBus.getState().noteRewriteByKey[key];
  if (current?.status === "running") {
    if (isTauriRuntime()) {
      void callIpc("summary_item_regenerate_cancel", {
        bookId,
        chapterId: item.chapterId,
        itemId: item.id,
      }).catch(() => {});
    }
    return;
  }

  useFolioBus.getState().setNoteRewriteState(key, {
    status: "running",
    updatedAt: Date.now(),
  });

  const shortTitle = item.title.length > 14 ? `${item.title.slice(0, 14)}…` : item.title;

  if (!isTauriRuntime()) {
    const previousSnapshot: SummaryItem = {
      ...item,
      sourceIds: [...item.sourceIds],
      relatedItemIds: [...item.relatedItemIds],
      citations: item.citations.map((c) => ({ ...c, sourceIds: [...c.sourceIds] })),
    };
    setTimeout(() => {
      const updated: SummaryItem = {
        ...item,
        body: `${item.body}\n\n（预览模式：已模拟按原文原地重新生成）`,
      };
      const bus = useFolioBus.getState();
      bus.setNoteRewriteState(key, null);
      bus.publishRewrittenSummaryItem(bookId, updated);
      const activeProv = override?.provider ?? bus.rewritePrefs.provider;
      const activePref = bus.rewritePrefs[activeProv];
      const previewModel = override?.modelId || activePref.modelId;
      const previewEffort = override?.reasoningEffort || activePref.reasoningEffort;
      const providerName = activeProv === "codex" ? "Codex" : "Antigravity";
      const labelParts = [
        providerName,
        previewModel || "",
        previewEffort ? formatReasoningEffortLabel(previewEffort) : "",
      ].filter(Boolean);
      notifyToast(`已重新生成「${shortTitle}」（${labelParts.join(" · ")}）`, {
        durationMs: 8500,
        action: {
          label: "撤销",
          onClick: () => void restoreSummaryItemGlobal(bookId, previousSnapshot),
        },
      });
    }, 420);
    return;
  }

  try {
    // Ensure any just-selected rewrite preference finished persisting to SQLite before invoking.
    if (inflightRewritePrefsSave) {
      await inflightRewritePrefsSave.catch(() => {});
    }
    const res = await callIpc("summary_item_regenerate", {
      bookId,
      chapterId: item.chapterId,
      itemId: item.id,
      provider: override?.provider,
      modelId: override?.modelId?.trim() || undefined,
      reasoningEffort: override?.reasoningEffort?.trim() || undefined,
    });
    const bus = useFolioBus.getState();
    bus.setNoteRewriteState(key, null);
    bus.publishRewrittenSummaryItem(bookId, res.item);

    const providerName = res.provider === "codex" ? "Codex" : "Antigravity";
    const effortLabel = res.reasoningEffort
      ? formatReasoningEffortLabel(res.reasoningEffort)
      : "";
    const modelLabel = [providerName, res.modelId, effortLabel].filter(Boolean).join(" · ");
    const newShort =
      res.item.title.length > 14 ? `${res.item.title.slice(0, 14)}…` : res.item.title;
    notifyToast(`已重新生成「${newShort}」（${modelLabel}）`, {
      durationMs: 8500,
      action: {
        label: "撤销",
        onClick: () => void restoreSummaryItemGlobal(bookId, res.previousItem),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("已取消")) {
      useFolioBus.getState().setNoteRewriteState(key, null);
      notifyToast(`已取消重新生成「${shortTitle}」`);
    } else {
      useFolioBus.getState().setNoteRewriteState(key, {
        status: "error",
        error: msg,
        updatedAt: Date.now(),
      });
      notifyToast(`重新生成失败：${msg}`, 6000);
    }
  }
}
