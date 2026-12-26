import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiModelOption } from "@/contracts/domain";
import { PREVIEW_MODELS } from "@/components/previewData";
import {
  AI_MODELS_REFRESH_TTL_MS,
  AI_MODELS_STORAGE_KEY,
  DEFAULT_SUMMARY_DISPATCH_PREFS,
  DEFAULT_SUMMARY_REWRITE_PREFS,
  SUMMARY_DISPATCH_PREFS_STORAGE_KEY,
  SUMMARY_REWRITE_PREFS_STORAGE_KEY,
  formatReasoningEffortLabel,
  getInitialModelsForProvider,
  mergeSummaryDispatchPrefs,
  mergeSummaryRewritePrefs,
  readPersistedAiModels,
  readPersistedDispatchPrefs,
  readPersistedRewritePrefs,
  reconcileModelSelection,
  sanitizeAiModelOptions,
  writePersistedAiModels,
  writePersistedDispatchPrefs,
  writePersistedRewritePrefs,
} from "./aiModels";
import {
  regenerateSummaryItemGlobal,
  resetAiModelCacheForTest,
  useFolioBus,
} from "@/components/folioUiBus";
import { AiChatPanel } from "@/modules/aiChat";
import { DispatchModule } from "@/modules/dispatch";
import {
  NoteRegeneratePopover,
  computeRegeneratePopoverPosition,
  formatActiveRewriteTargetLabel,
} from "@/modules/summary/NoteRegeneratePopover";

const mockInvoke = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

function installMockWindow(tauriRuntime: boolean): Map<string, string> {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, val: string) => {
      store.set(key, String(val));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
  };
  const win: Record<string, unknown> = { localStorage };
  if (tauriRuntime) {
    win.__TAURI_INTERNALS__ = {};
  }
  vi.stubGlobal("window", win);
  return store;
}

const LIVE_AGY_MODELS: AiModelOption[] = [
  {
    id: "gemini-4-neon",
    displayName: "Gemini 4 Neon",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high", "xhigh"],
    isDefault: true,
  },
  {
    id: "gemini-4-carbon",
    displayName: "Gemini 4 Carbon",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high"],
    isDefault: false,
  },
];

const OLD_CODEX_MODELS = ["GPT-6-Luna", "GPT-5.6-Terra", "GPT-5.6-Luna"].map(
  (displayName, i) => ({
    id: displayName.toLowerCase(),
    displayName,
    defaultEffort: "medium",
    supportedEfforts: ["low", "medium", "high"],
    isDefault: i === 0,
  }),
);
const CURRENT_CODEX_MODELS = [
  { ...OLD_CODEX_MODELS[0], isDefault: false },
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    supportedEfforts: ["high", "max", "ultra", "persistent"],
    defaultEffort: "high",
    isDefault: true,
  },
];

describe("AI model cache, sanitization, and selection reconciliation", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    resetAiModelCacheForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetAiModelCacheForTest();
  });

  it("does not expose the old three-model Codex list while the first live query is pending", async () => {
    const storage = installMockWindow(true);
    storage.set(AI_MODELS_STORAGE_KEY, JSON.stringify({ codex: OLD_CODEX_MODELS }));
    writePersistedDispatchPrefs({ ...DEFAULT_SUMMARY_DISPATCH_PREFS, channel: "codex" });
    let finish!: (models: AiModelOption[]) => void;
    mockInvoke.mockReturnValueOnce(
      new Promise<AiModelOption[]>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = useFolioBus.getState().loadAiModels("codex");
    const during = renderToStaticMarkup(<DispatchModule bookId="book_1" />);
    const initial = useFolioBus.getState().aiModelsByProvider.codex;
    finish(CURRENT_CODEX_MODELS);
    await pending;
    expect(during).toContain("加载模型中…");
    expect(during).not.toContain("GPT-6-Luna");
    expect(initial).toEqual([]);
    const after = renderToStaticMarkup(<DispatchModule bookId="book_1" />);
    expect(after).toContain('<option value="gpt-6.3-astra" selected="">GPT-6.3-Astra</option>');
    expect(after).toContain('<option value="persistent">persistent</option>');
    expect(after).not.toContain("GPT-5.6-Terra");
  });

  it("hides expired Codex results on re-entry and shares a pending refresh", async () => {
    installMockWindow(true);
    vi.useFakeTimers();
    mockInvoke.mockResolvedValueOnce(OLD_CODEX_MODELS).mockResolvedValueOnce(CURRENT_CODEX_MODELS);
    const load = useFolioBus.getState().loadAiModels;
    await load("codex");
    vi.advanceTimersByTime(AI_MODELS_REFRESH_TTL_MS);
    const pending = load("codex");
    const manual = load("codex", { forceRefresh: true });
    const during = useFolioBus.getState().aiModelsByProvider.codex;
    expect(await pending).toEqual(CURRENT_CODEX_MODELS);
    expect(await manual).toEqual(CURRENT_CODEX_MODELS);
    expect(during).toEqual([]);
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it("shows expired Codex data only on failure, then retries without renewing its age", async () => {
    installMockWindow(true);
    vi.useFakeTimers();
    writePersistedAiModels("codex", OLD_CODEX_MODELS);
    vi.advanceTimersByTime(AI_MODELS_REFRESH_TTL_MS + 1);
    expect(getInitialModelsForProvider("codex", true, [])).toEqual([]);
    const load = useFolioBus.getState().loadAiModels;
    mockInvoke.mockRejectedValueOnce("Codex 请求超时").mockResolvedValueOnce(CURRENT_CODEX_MODELS);
    expect(await load("codex")).toEqual(OLD_CODEX_MODELS);
    expect(useFolioBus.getState().aiModelsError.codex).toContain("超时");
    expect(useFolioBus.getState().aiModelsFetchedAt.codex).toBe(0);
    expect(getInitialModelsForProvider("codex", true, [])).toEqual([]);
    expect(await load("codex")).toEqual(CURRENT_CODEX_MODELS);
    expect(useFolioBus.getState().aiModelsError.codex).toBeNull();
    expect(readPersistedAiModels("codex")).toEqual(CURRENT_CODEX_MODELS);
  });

  it("does not mask a failed manual refresh behind the last successful Codex query", async () => {
    installMockWindow(true);
    mockInvoke
      .mockResolvedValueOnce(OLD_CODEX_MODELS)
      .mockRejectedValueOnce("Codex 请求超时")
      .mockResolvedValueOnce(CURRENT_CODEX_MODELS);
    const load = useFolioBus.getState().loadAiModels;
    await load("codex");
    await load("codex", { forceRefresh: true });
    expect(useFolioBus.getState().aiModelsError.codex).toContain("超时");
    expect(await load("codex")).toEqual(CURRENT_CODEX_MODELS);
    expect(mockInvoke).toHaveBeenLastCalledWith("ai_models_list", {
      provider: "codex",
      forceRefresh: true,
    });
  });

  it("never falls back to PREVIEW_MODELS in desktop runtime when cache is empty", () => {
    installMockWindow(true);
    expect(getInitialModelsForProvider("antigravity", true, [])).toEqual([]);
    expect(getInitialModelsForProvider("codex", true, [])).toEqual([]);

    // Preview mode still returns PREVIEW_MODELS
    expect(getInitialModelsForProvider("antigravity", false, [])).toEqual(
      PREVIEW_MODELS.antigravity,
    );
  });

  it("reconciles stale models to default and validates effort against selected model", () => {
    expect(reconcileModelSelection([], "gemini-3-pro", "high")).toEqual({
      modelId: "",
      effort: "",
    });

    // Stale gemini-3-pro falls back to default gemini-4-neon
    expect(reconcileModelSelection(LIVE_AGY_MODELS, "gemini-3-pro", "high")).toEqual({
      modelId: "gemini-4-neon",
      effort: "high",
    });

    // Switching from xhigh (neon) to carbon falls back to carbon's defaultEffort ("high")
    expect(reconcileModelSelection(LIVE_AGY_MODELS, "gemini-4-carbon", "xhigh")).toEqual({
      modelId: "gemini-4-carbon",
      effort: "high",
    });

    // Supported effort is preserved
    expect(reconcileModelSelection(LIVE_AGY_MODELS, "gemini-4-neon", "xhigh")).toEqual({
      modelId: "gemini-4-neon",
      effort: "xhigh",
    });
  });

  it("sanitizes persisted models and deduplicates ids", () => {
    const clean = sanitizeAiModelOptions([
      { id: "", displayName: "Invalid" },
      {
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        defaultEffort: "xhigh",
        supportedEfforts: ["low", "high"],
        isDefault: false,
      },
      {
        id: "gemini-4-neon",
        displayName: "Duplicate",
        defaultEffort: "low",
        supportedEfforts: ["low"],
        isDefault: true,
      },
    ]);
    expect(clean).toEqual([
      {
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        defaultEffort: "low",
        supportedEfforts: ["low", "high"],
        isDefault: true,
      },
    ]);
  });

  it("deduplicates concurrent desktop fetches, caches within TTL, and preserves persisted models on error", async () => {
    const storage = installMockWindow(true);
    let resolveInvoke!: (models: AiModelOption[]) => void;
    mockInvoke.mockImplementationOnce(
      () =>
        new Promise<AiModelOption[]>((resolve) => {
          resolveInvoke = resolve;
        }),
    );

    const loadAiModels = useFolioBus.getState().loadAiModels;
    const p1 = loadAiModels("antigravity");
    const p2 = loadAiModels("antigravity");
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(useFolioBus.getState().aiModelsLoading.antigravity).toBe(true);

    resolveInvoke(LIVE_AGY_MODELS);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(LIVE_AGY_MODELS);
    expect(r2).toEqual(LIVE_AGY_MODELS);
    expect(useFolioBus.getState().aiModelsLoading.antigravity).toBe(false);
    expect(storage.has(AI_MODELS_STORAGE_KEY)).toBe(true);
    expect(readPersistedAiModels("antigravity")).toEqual(LIVE_AGY_MODELS);

    // Subsequent non-forced call within TTL serves cache without invoking IPC again
    const r3 = await useFolioBus.getState().loadAiModels("antigravity");
    expect(r3).toEqual(LIVE_AGY_MODELS);
    expect(mockInvoke).toHaveBeenCalledTimes(1);

    // Forced refresh passes forceRefresh=true and preserves persisted cache if IPC fails
    mockInvoke.mockRejectedValueOnce(new Error("acp timeout"));
    const r4 = await useFolioBus.getState().loadAiModels("antigravity", { forceRefresh: true });
    expect(mockInvoke).toHaveBeenCalledTimes(2);
    expect(mockInvoke).toHaveBeenLastCalledWith("ai_models_list", {
      provider: "antigravity",
      forceRefresh: true,
    });
    expect(r4).toEqual(LIVE_AGY_MODELS);
    expect(useFolioBus.getState().aiModelsError.antigravity).toContain("acp timeout");
  });

  it("renders loading placeholder on cold desktop AiChatPanel instead of fake Gemini 3 Pro, and hydrates persisted models immediately", () => {
    installMockWindow(true);
    useFolioBus.setState({
      aiModelsLoading: { antigravity: true, codex: false },
    });

    const coldHtml = renderToStaticMarkup(<AiChatPanel bookId="book_1" />);
    expect(coldHtml).toContain("加载模型中…");
    expect(coldHtml).not.toContain("Gemini 3 Pro");

    // Once real models were persisted, re-mounting renders them immediately without placeholder flash
    writePersistedAiModels("antigravity", LIVE_AGY_MODELS);
    useFolioBus.setState({
      aiModelsLoading: { antigravity: false, codex: false },
    });
    const hydratedHtml = renderToStaticMarkup(<AiChatPanel bookId="book_1" />);
    expect(hydratedHtml).toContain("Gemini 4 Neon");
    expect(hydratedHtml).not.toContain("Gemini 3 Pro");
  });

  it("remembers summary dispatch channel and per-provider model selections across mounts without clobbering on empty values", async () => {
    const storage = installMockWindow(true);
    const LIVE_CODEX_MODELS: AiModelOption[] = [
      {
        id: "gpt-6-luna",
        displayName: "GPT-6-Luna",
        defaultEffort: "medium",
        supportedEfforts: ["low", "medium", "high"],
        isDefault: true,
      },
      {
        id: "gpt-5.6-terra",
        displayName: "GPT-5.6-Terra",
        defaultEffort: "high",
        supportedEfforts: ["medium", "high", "xhigh"],
        isDefault: false,
      },
    ];

    // Merging per-provider prefs keeps both providers independently and ignores empty modelId overwrites
    const p1 = mergeSummaryDispatchPrefs(DEFAULT_SUMMARY_DISPATCH_PREFS, {
      channel: "antigravity",
      provider: "antigravity",
      modelId: "gemini-4-carbon",
      reasoningEffort: "medium",
    });
    const p2 = mergeSummaryDispatchPrefs(p1, {
      channel: "codex",
      provider: "codex",
      modelId: "gpt-5.6-terra",
      reasoningEffort: "xhigh",
    });
    const p3 = mergeSummaryDispatchPrefs(p2, {
      channel: "codex",
      provider: "codex",
      modelId: "",
      reasoningEffort: "",
    });
    expect(p3).toEqual({
      channel: "codex",
      antigravity: { modelId: "gemini-4-carbon", reasoningEffort: "medium" },
      codex: { modelId: "gpt-5.6-terra", reasoningEffort: "xhigh" },
    });

    // Persisting via folioUiBus syncs localStorage and calls summary_set_dispatch_prefs IPC
    mockInvoke.mockResolvedValueOnce(p3);
    const saved = await useFolioBus.getState().saveDispatchPrefs({
      channel: "codex",
      provider: "codex",
      modelId: "gpt-5.6-terra",
      reasoningEffort: "xhigh",
    });
    expect(saved.channel).toBe("codex");
    expect(saved.codex.modelId).toBe("gpt-5.6-terra");
    expect(storage.has(SUMMARY_DISPATCH_PREFS_STORAGE_KEY)).toBe(true);
    expect(readPersistedDispatchPrefs().codex.modelId).toBe("gpt-5.6-terra");
    expect(mockInvoke).toHaveBeenCalledWith("summary_set_dispatch_prefs", {
      channel: "codex",
      provider: "codex",
      modelId: "gpt-5.6-terra",
      reasoningEffort: "xhigh",
    });

    // Simulate cold app restart (in-memory store reset, localStorage retains prefs & models)
    resetAiModelCacheForTest();
    writePersistedAiModels("codex", LIVE_CODEX_MODELS);
    writePersistedDispatchPrefs(p3);

    const dispatchHtml = renderToStaticMarkup(<DispatchModule bookId="book_1" />);
    expect(dispatchHtml).toContain("发送到 Codex 单次对话");
    expect(dispatchHtml).toContain('<option value="gpt-5.6-terra" selected="">GPT-5.6-Terra</option>');
    expect(dispatchHtml).toContain('<option value="xhigh" selected="">xhigh</option>');
  });

  it("persists independent note rewrite prefs, positions right-click popover safely, and passes explicit overrides", async () => {
    const storage = installMockWindow(true);

    expect(formatReasoningEffortLabel("low")).toBe("低");
    expect(formatReasoningEffortLabel("medium")).toBe("中");
    expect(formatReasoningEffortLabel("high")).toBe("高");
    expect(formatReasoningEffortLabel("xhigh")).toBe("极高");

    const r1 = mergeSummaryRewritePrefs(DEFAULT_SUMMARY_REWRITE_PREFS, {
      provider: "antigravity",
      modelId: "gemini-4-neon",
      reasoningEffort: "medium",
    });
    const r2 = mergeSummaryRewritePrefs(r1, {
      provider: "codex",
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
    });
    const r3 = mergeSummaryRewritePrefs(r2, {
      provider: "codex",
      modelId: "",
      reasoningEffort: "",
    });
    expect(r3).toEqual({
      provider: "codex",
      antigravity: { modelId: "gemini-4-neon", reasoningEffort: "medium" },
      codex: { modelId: "gpt-6-luna", reasoningEffort: "low" },
    });

    mockInvoke.mockResolvedValueOnce(r3);
    const saved = await useFolioBus.getState().saveRewritePrefs({
      provider: "codex",
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
    });
    expect(saved.provider).toBe("codex");
    expect(storage.has(SUMMARY_REWRITE_PREFS_STORAGE_KEY)).toBe(true);
    expect(readPersistedRewritePrefs().codex.reasoningEffort).toBe("low");
    expect(mockInvoke).toHaveBeenCalledWith("summary_set_rewrite_prefs", {
      provider: "codex",
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
    });

    // Popover positioning: normal below-right alignment and flip above near bottom edge
    const belowPos = computeRegeneratePopoverPosition({
      anchorRect: { top: 100, right: 600, bottom: 126, left: 574 },
      popoverWidth: 280,
      popoverHeight: 240,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(belowPos).toEqual({ top: 132, left: 320, placement: "below" });

    const flippedPos = computeRegeneratePopoverPosition({
      anchorRect: { top: 720, right: 120, bottom: 746, left: 94 },
      popoverWidth: 280,
      popoverHeight: 240,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(flippedPos.placement).toBe("above");
    expect(flippedPos.top).toBe(474);
    expect(flippedPos.left).toBe(12); // clamped within viewport margin

    // Active rewrite label formatting
    expect(
      formatActiveRewriteTargetLabel("antigravity", LIVE_AGY_MODELS, "gemini-4-neon", "medium"),
    ).toBe("Gemini 4 Neon · 中");

    // Static render of NoteRegeneratePopover displays provider, model select, and effort segments
    resetAiModelCacheForTest();
    writePersistedAiModels("antigravity", LIVE_AGY_MODELS);
    writePersistedRewritePrefs({
      provider: "antigravity",
      antigravity: { modelId: "gemini-4-neon", reasoningEffort: "medium" },
      codex: { modelId: "", reasoningEffort: "" },
    });
    const sampleItem = {
      id: "ch_0:b0:item_1",
      bookId: "book_1",
      chapterId: "ch_0",
      taskId: "t1",
      sortOrder: 0,
      level: 5 as const,
      topicLabel: "主题",
      title: "测试笔记",
      body: "正文。",
      parentItemId: null,
      sourceIds: ["s1"],
      relatedItemIds: [],
      citations: [],
    };
    const popHtml = renderToStaticMarkup(
      <NoteRegeneratePopover
        item={sampleItem}
        anchorRect={{ top: 100, right: 500, bottom: 126, left: 474 }}
        isRegenerating={false}
        onTriggerRegenerate={() => {}}
        onClose={() => {}}
      />,
    );
    expect(popHtml).toContain("重写模型与思考强度");
    expect(popHtml).toContain("Gemini 4 Neon");
    expect(popHtml).toContain("低");
    expect(popHtml).toContain("中");
    expect(popHtml).toContain("高");
    expect(popHtml).toContain("极高");
    expect(popHtml).toContain("重新生成");

    // Explicit override passes provider/modelId/reasoningEffort to summary_item_regenerate IPC
    mockInvoke.mockResolvedValueOnce({
      item: sampleItem,
      previousItem: sampleItem,
      provider: "antigravity",
      modelId: "gemini-4-neon",
      reasoningEffort: "low",
    });
    await regenerateSummaryItemGlobal("book_1", sampleItem, {
      provider: "antigravity",
      modelId: "gemini-4-neon",
      reasoningEffort: "low",
    });
    expect(mockInvoke).toHaveBeenLastCalledWith("summary_item_regenerate", {
      bookId: "book_1",
      chapterId: "ch_0",
      itemId: "ch_0:b0:item_1",
      provider: "antigravity",
      modelId: "gemini-4-neon",
      reasoningEffort: "low",
    });
  });
});
