import { create } from "zustand";
import type {
  BookViewMode,
  SummaryTitleColor,
  SummaryTitlePosition,
  SummaryViewMode,
  ThemeMode,
} from "@/contracts/domain";

export type TabKind = "shelf" | "book";
export type ActiveBookScreen = "summary" | "epub" | "dispatch";
export type SettingsTab = "general" | "ai" | "siyuan" | "mobile" | "migrate";

export interface OpenBookTab {
  bookId: string;
  title: string;
  screen: ActiveBookScreen;
}

export interface CitationPeekState {
  bookId: string;
  sourceId: string;
  /** Optional contiguous span of sourceIds to highlight together (defaults to [sourceId]). */
  sourceIds?: string[];
}

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

export interface FolioUiState {
  theme: ThemeMode;
  summaryViewMode: SummaryViewMode;
  showSummaryTitle: boolean;
  summaryTitlePosition: SummaryTitlePosition;
  summaryTitleColor: SummaryTitleColor;
  showTopicLabel: boolean;
  tabs: OpenBookTab[];
  activeTab: "shelf" | string; // 'shelf' or bookId
  showCitations: boolean;
  tocOpen: boolean;
  aiPanelOpen: boolean;
  activeChatSessionId: string | null;
  peekCitation: CitationPeekState | null;
  typoPopoverOpen: boolean;
  findBarOpen: boolean;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  toastMessage: string | null;
  toastAction: ToastAction | null;
  /**
   * Dismiss callback registered by the currently mounted selection quick-ask overlay
   * (`QuickAskOverlay`). Non-null means a quick-ask pill/box is open and owns the
   * top-most Escape layer plus blocks summary single-key shortcuts.
   */
  quickAskDismiss: (() => void) | null;

  setTheme: (theme: ThemeMode) => void;
  setSummaryViewMode: (mode: SummaryViewMode) => void;
  setShowSummaryTitle: (show: boolean) => void;
  setSummaryTitlePosition: (pos: SummaryTitlePosition) => void;
  setSummaryTitleColor: (color: SummaryTitleColor) => void;
  setShowTopicLabel: (show: boolean) => void;
  openBookTab: (bookId: string, title: string, lastView: BookViewMode, hasSummary: boolean) => void;
  closeBookTab: (bookId: string) => void;
  setActiveTab: (tabId: "shelf" | string) => void;
  setBookScreen: (bookId: string, screen: ActiveBookScreen) => void;
  toggleCitations: () => void;
  toggleToc: () => void;
  setAiPanelOpen: (open: boolean, sessionId?: string | null) => void;
  openCitationPeek: (bookId: string, sourceId: string, sourceIds?: string[]) => void;
  closeCitationPeek: () => void;
  setTypoPopoverOpen: (open: boolean) => void;
  toggleTypoPopover: () => void;
  setFindBarOpen: (open: boolean) => void;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  showToast: (message: string | null, action?: ToastAction | null) => void;
  setQuickAskDismiss: (dismiss: (() => void) | null) => void;
  /** Layered Escape handler: Quick-Ask -> Find -> Citation Peek -> Typo Popover -> Settings Modal -> AI Panel */
  dismissTopOverlay: () => boolean;
}

function resolveInitialScreen(lastView: BookViewMode, hasSummary: boolean): ActiveBookScreen {
  if (lastView === "epub") return "epub";
  if (lastView === "summary") return hasSummary ? "summary" : "dispatch";
  return hasSummary ? "summary" : "dispatch";
}

export const useAppStore = create<FolioUiState>((set, get) => ({
  theme: "sugar",
  summaryViewMode: "flow",
  showSummaryTitle: true,
  summaryTitlePosition: "below",
  summaryTitleColor: "default",
  showTopicLabel: false,
  tabs: [],
  activeTab: "shelf",
  showCitations: true,
  tocOpen: false,
  aiPanelOpen: false,
  activeChatSessionId: null,
  peekCitation: null,
  typoPopoverOpen: false,
  findBarOpen: false,
  settingsOpen: false,
  settingsTab: "general",
  toastMessage: null,
  toastAction: null,
  quickAskDismiss: null,

  setTheme: (theme) => {
    document.documentElement.dataset.theme = theme;
    set({ theme });
  },

  setSummaryViewMode: (summaryViewMode) => set({ summaryViewMode }),
  setShowSummaryTitle: (showSummaryTitle) => set({ showSummaryTitle }),
  setSummaryTitlePosition: (summaryTitlePosition) => set({ summaryTitlePosition }),
  setSummaryTitleColor: (summaryTitleColor) => set({ summaryTitleColor }),
  setShowTopicLabel: (showTopicLabel) => set({ showTopicLabel }),

  openBookTab: (bookId, title, lastView, hasSummary) =>
    set((state) => {
      const existing = state.tabs.find((t) => t.bookId === bookId);
      if (existing) {
        return { activeTab: bookId, peekCitation: null };
      }
      const next: OpenBookTab = {
        bookId,
        title,
        screen: resolveInitialScreen(lastView, hasSummary),
      };
      return {
        tabs: [...state.tabs, next],
        activeTab: bookId,
        peekCitation: null,
      };
    }),

  closeBookTab: (bookId) =>
    set((state) => {
      const nextTabs = state.tabs.filter((t) => t.bookId !== bookId);
      const nextActive =
        state.activeTab === bookId
          ? nextTabs[nextTabs.length - 1]?.bookId ?? "shelf"
          : state.activeTab;
      return { tabs: nextTabs, activeTab: nextActive, peekCitation: null };
    }),

  setActiveTab: (activeTab) => set({ activeTab, peekCitation: null, typoPopoverOpen: false }),

  setBookScreen: (bookId, screen) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.bookId === bookId ? { ...t, screen } : t)),
      peekCitation: null,
      typoPopoverOpen: false,
    })),

  toggleCitations: () => set((state) => ({ showCitations: !state.showCitations })),
  toggleToc: () => set((state) => ({ tocOpen: !state.tocOpen })),

  setAiPanelOpen: (open, sessionId) =>
    set((state) => ({
      aiPanelOpen: open,
      activeChatSessionId: sessionId !== undefined ? sessionId : state.activeChatSessionId,
    })),

  openCitationPeek: (bookId, sourceId, sourceIds) => {
    const raw = sourceIds && sourceIds.length > 0 ? sourceIds : [sourceId];
    const unique: string[] = [];
    for (const id of raw) {
      const trimmed = id.trim();
      if (trimmed && !unique.includes(trimmed)) unique.push(trimmed);
    }
    const primary = unique[0] ?? sourceId;
    set({
      peekCitation: {
        bookId,
        sourceId: primary,
        ...(unique.length > 1 ? { sourceIds: unique } : {}),
      },
    });
  },
  closeCitationPeek: () => set({ peekCitation: null }),
  setTypoPopoverOpen: (typoPopoverOpen) => set({ typoPopoverOpen }),
  toggleTypoPopover: () => set((state) => ({ typoPopoverOpen: !state.typoPopoverOpen })),
  setFindBarOpen: (findBarOpen) => set({ findBarOpen }),

  openSettings: (tab = "general") => set({ settingsOpen: true, settingsTab: tab }),
  closeSettings: () => set({ settingsOpen: false }),
  showToast: (toastMessage, toastAction = null) =>
    set({ toastMessage, toastAction: toastMessage ? toastAction : null }),
  setQuickAskDismiss: (quickAskDismiss) => set({ quickAskDismiss }),

  dismissTopOverlay: () => {
    const state = get();
    if (state.quickAskDismiss) {
      const dismiss = state.quickAskDismiss;
      set({ quickAskDismiss: null });
      dismiss();
      return true;
    }
    if (state.findBarOpen) {
      set({ findBarOpen: false });
      return true;
    }
    if (state.peekCitation) {
      set({ peekCitation: null });
      return true;
    }
    if (state.typoPopoverOpen) {
      set({ typoPopoverOpen: false });
      return true;
    }
    if (state.settingsOpen) {
      set({ settingsOpen: false });
      return true;
    }
    if (state.aiPanelOpen) {
      set({ aiPanelOpen: false });
      return true;
    }
    return false;
  },
}));
