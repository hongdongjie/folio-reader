import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, RotateCw, Square, X } from "lucide-react";
import type { AiModelOption, AiProvider, SummaryItem } from "@/contracts/domain";
import {
  formatReasoningEffortLabel,
  getInitialModelsForProvider,
  readPersistedRewritePrefs,
  reconcileModelSelection,
} from "@/lib/aiModels";
import { isTauriRuntime } from "@/lib/tauriClient";
import { useFolioBus, type RegenerateSummaryItemOverride } from "@/components/folioUiBus";

export interface PopoverAnchorRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface NoteRegeneratePopoverProps {
  item: SummaryItem;
  anchorRect: PopoverAnchorRect;
  triggerEl?: HTMLElement | null;
  isRegenerating: boolean;
  onTriggerRegenerate: (item: SummaryItem, override?: RegenerateSummaryItemOverride) => void;
  onClose: () => void;
}

export const REGEN_POPOVER_WIDTH = 280;
const DEFAULT_ESTIMATED_HEIGHT = 248;
const VIEWPORT_MARGIN = 12;

export function computeRegeneratePopoverPosition(params: {
  anchorRect: PopoverAnchorRect;
  popoverWidth: number;
  popoverHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}): { top: number; left: number; placement: "below" | "above" } {
  const {
    anchorRect,
    popoverWidth,
    popoverHeight,
    viewportWidth,
    viewportHeight,
    margin = VIEWPORT_MARGIN,
  } = params;

  const safeViewportW =
    Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
  const safeViewportH =
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;

  const rawLeft = anchorRect.right - popoverWidth;
  const maxLeft = Math.max(margin, safeViewportW - popoverWidth - margin);
  const left = Math.round(Math.max(margin, Math.min(maxLeft, rawLeft)));

  const belowTop = anchorRect.bottom + 6;
  const fitsBelow = belowTop + popoverHeight <= safeViewportH - margin;
  const aboveTop = anchorRect.top - 6 - popoverHeight;
  const fitsAbove = aboveTop >= margin;

  if (fitsBelow) {
    return { top: Math.round(belowTop), left, placement: "below" };
  }
  if (fitsAbove) {
    return { top: Math.round(aboveTop), left, placement: "above" };
  }
  const maxTop = Math.max(margin, safeViewportH - popoverHeight - margin);
  return {
    top: Math.round(Math.max(margin, Math.min(maxTop, belowTop))),
    left,
    placement: "below",
  };
}

export function formatActiveRewriteTargetLabel(
  provider: AiProvider,
  models: AiModelOption[],
  preferredModelId: string,
  preferredEffort: string,
): string {
  const providerName = provider === "codex" ? "Codex" : "Antigravity";
  const reconciled = reconcileModelSelection(models, preferredModelId, preferredEffort);
  const chosenId = reconciled.modelId || preferredModelId;
  const chosenEffort = reconciled.effort || preferredEffort;
  const modelObj = models.find((m) => m.id === chosenId) ?? null;
  const modelDisplay = modelObj?.displayName || chosenId;
  const effortDisplay = chosenEffort ? formatReasoningEffortLabel(chosenEffort) : "";

  if (!modelDisplay) {
    return `${providerName} 默认`;
  }
  return effortDisplay ? `${modelDisplay} · ${effortDisplay}` : modelDisplay;
}

export function NoteRegeneratePopover({
  item,
  anchorRect,
  triggerEl = null,
  isRegenerating,
  onTriggerRegenerate,
  onClose,
}: NoteRegeneratePopoverProps) {
  const tauriRuntime = isTauriRuntime();
  const aiModelsByProvider = useFolioBus((s) => s.aiModelsByProvider);
  const aiModelsFetchedAt = useFolioBus((s) => s.aiModelsFetchedAt);
  const aiModelsLoading = useFolioBus((s) => s.aiModelsLoading);
  const aiModelsError = useFolioBus((s) => s.aiModelsError);
  const loadAiModels = useFolioBus((s) => s.loadAiModels);
  const rewritePrefs = useFolioBus((s) => s.rewritePrefs);
  const rewritePrefsLoaded = useFolioBus((s) => s.rewritePrefsLoaded);
  const loadRewritePrefs = useFolioBus((s) => s.loadRewritePrefs);
  const saveRewritePrefs = useFolioBus((s) => s.saveRewritePrefs);

  const initialPrefs = useMemo(
    () => (rewritePrefsLoaded ? rewritePrefs : readPersistedRewritePrefs()),
    // Initial snapshot on open; synced reactively when loadRewritePrefs finishes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [provider, setProvider] = useState<AiProvider>(initialPrefs.provider);
  const [modelId, setModelId] = useState<string>(initialPrefs[initialPrefs.provider].modelId);
  const [effort, setEffort] = useState<string>(
    initialPrefs[initialPrefs.provider].reasoningEffort,
  );
  const userEditedRef = useRef(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const [pos, setPos] = useState(() =>
    computeRegeneratePopoverPosition({
      anchorRect,
      popoverWidth: REGEN_POPOVER_WIDTH,
      popoverHeight: DEFAULT_ESTIMATED_HEIGHT,
      viewportWidth: typeof window !== "undefined" ? window.innerWidth : 1280,
      viewportHeight: typeof window !== "undefined" ? window.innerHeight : 800,
    }),
  );

  const closeAndRestoreFocus = useCallback(
    (restoreFocus: boolean) => {
      onClose();
      if (restoreFocus && triggerEl && triggerEl.isConnected) {
        requestAnimationFrame(() => triggerEl.focus());
      }
    },
    [onClose, triggerEl],
  );

  // Re-clamp position once actual DOM height is known
  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const next = computeRegeneratePopoverPosition({
      anchorRect,
      popoverWidth: rect.width || REGEN_POPOVER_WIDTH,
      popoverHeight: rect.height || DEFAULT_ESTIMATED_HEIGHT,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setPos((prev) =>
      prev.top === next.top && prev.left === next.left && prev.placement === next.placement
        ? prev
        : next,
    );
  }, [anchorRect, provider, modelId, effort]);

  // Hydrate persisted rewrite prefs if not loaded yet
  useEffect(() => {
    if (rewritePrefsLoaded) return;
    let active = true;
    void loadRewritePrefs().then((loaded) => {
      if (!active || userEditedRef.current) return;
      const nextProv = loaded.provider;
      const pref = loaded[nextProv];
      setProvider(nextProv);
      const bus = useFolioBus.getState();
      const models = getInitialModelsForProvider(
        nextProv,
        isTauriRuntime(),
        bus.aiModelsByProvider[nextProv],
      );
      if (models.length === 0) {
        setModelId(pref.modelId);
        setEffort(pref.reasoningEffort);
      } else {
        const reconciled = reconcileModelSelection(models, pref.modelId, pref.reasoningEffort);
        setModelId(reconciled.modelId);
        setEffort(reconciled.effort);
      }
    });
    return () => {
      active = false;
    };
  }, [rewritePrefsLoaded, loadRewritePrefs]);

  // Load models for active provider
  useEffect(() => {
    void loadAiModels(provider);
  }, [provider, loadAiModels]);

  const activeModels = useMemo(
    () => getInitialModelsForProvider(provider, tauriRuntime, aiModelsByProvider[provider]),
    [provider, tauriRuntime, aiModelsByProvider],
  );

  const loadingModels =
    tauriRuntime &&
    (aiModelsLoading[provider] ||
      (activeModels.length === 0 && aiModelsFetchedAt[provider] === 0 && !aiModelsError[provider]));

  // Reconcile selection once models load without wiping remembered values while empty
  useEffect(() => {
    if (activeModels.length === 0) return;
    const reconciled = reconcileModelSelection(activeModels, modelId, effort);
    if (reconciled.modelId !== modelId) setModelId(reconciled.modelId);
    if (reconciled.effort !== effort) setEffort(reconciled.effort);
  }, [activeModels, modelId, effort]);

  const activeModelObj = useMemo(
    () => activeModels.find((m) => m.id === modelId) ?? activeModels[0] ?? null,
    [activeModels, modelId],
  );

  // Dismiss on Escape, outside pointer click, or window resize
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeAndRestoreFocus(true);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (popoverRef.current && target && popoverRef.current.contains(target)) {
        return;
      }
      if (triggerEl && target && triggerEl.contains(target)) {
        return;
      }
      closeAndRestoreFocus(false);
    };
    const onResize = () => closeAndRestoreFocus(false);

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [closeAndRestoreFocus, triggerEl]);

  const handleSelectProvider = (nextProvider: AiProvider) => {
    if (nextProvider === provider) return;
    userEditedRef.current = true;
    setProvider(nextProvider);

    const bus = useFolioBus.getState();
    const latestPrefs = bus.rewritePrefsLoaded ? bus.rewritePrefs : readPersistedRewritePrefs();
    const pref = latestPrefs[nextProvider];
    const models = getInitialModelsForProvider(
      nextProvider,
      isTauriRuntime(),
      bus.aiModelsByProvider[nextProvider],
    );

    if (models.length === 0) {
      setModelId(pref.modelId);
      setEffort(pref.reasoningEffort);
      void saveRewritePrefs({ provider: nextProvider });
    } else {
      const reconciled = reconcileModelSelection(models, pref.modelId, pref.reasoningEffort);
      setModelId(reconciled.modelId);
      setEffort(reconciled.effort);
      void saveRewritePrefs({
        provider: nextProvider,
        modelId: reconciled.modelId,
        reasoningEffort: reconciled.effort,
      });
    }
  };

  const handleSelectModel = (nextModelId: string) => {
    userEditedRef.current = true;
    const reconciled = reconcileModelSelection(activeModels, nextModelId, effort);
    setModelId(reconciled.modelId);
    setEffort(reconciled.effort);
    void saveRewritePrefs({
      provider,
      modelId: reconciled.modelId,
      reasoningEffort: reconciled.effort,
    });
  };

  const handleSelectEffort = (nextEffort: string) => {
    userEditedRef.current = true;
    const effectiveModelId = activeModelObj?.id ?? modelId;
    setEffort(nextEffort);
    void saveRewritePrefs({
      provider,
      modelId: effectiveModelId,
      reasoningEffort: nextEffort,
    });
  };

  const handleActionClick = () => {
    if (isRegenerating) {
      onClose();
      onTriggerRegenerate(item);
      return;
    }
    const effectiveModelId = activeModelObj?.id ?? modelId;
    const reconciled =
      activeModels.length > 0
        ? reconcileModelSelection(activeModels, effectiveModelId, effort)
        : { modelId: effectiveModelId, effort };
    void saveRewritePrefs({
      provider,
      modelId: reconciled.modelId || undefined,
      reasoningEffort: reconciled.effort || undefined,
    });
    onClose();
    onTriggerRegenerate(item, {
      provider,
      modelId: reconciled.modelId || undefined,
      reasoningEffort: reconciled.effort || undefined,
    });
  };

  const supportedEfforts = activeModelObj?.supportedEfforts ?? [];

  return (
    <div
      ref={popoverRef}
      className="regen-popover"
      data-placement={pos.placement}
      role="dialog"
      aria-label="单条重新生成模型与思考强度设置"
      style={{ top: pos.top, left: pos.left, width: REGEN_POPOVER_WIDTH }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="regen-popover-head">
        <span className="regen-popover-title">重写模型与思考强度</span>
        <div className="regen-popover-head-actions">
          {tauriRuntime && (
            <button
              type="button"
              className="icon-btn"
              style={{ width: 22, height: 22 }}
              disabled={loadingModels}
              title={loadingModels ? "正在刷新模型列表…" : "刷新模型列表"}
              aria-label="刷新模型列表"
              onClick={() => void loadAiModels(provider, { forceRefresh: true })}
            >
              <RefreshCw size={12} className={loadingModels ? "folio-spin" : undefined} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title="关闭"
            aria-label="关闭模型选择菜单"
            onClick={() => closeAndRestoreFocus(true)}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {/* 1. Provider Segmented Control */}
      <div className="regen-popover-field">
        <span className="regen-popover-label">引擎</span>
        <div className="seg-pill regen-popover-seg" role="radiogroup" aria-label="重写 AI 引擎">
          <button
            type="button"
            role="radio"
            aria-checked={provider === "antigravity"}
            className={provider === "antigravity" ? "active" : ""}
            onClick={() => handleSelectProvider("antigravity")}
          >
            Antigravity
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={provider === "codex"}
            className={provider === "codex" ? "active" : ""}
            onClick={() => handleSelectProvider("codex")}
          >
            Codex
          </button>
        </div>
      </div>

      {/* 2. Model Select */}
      <div className="regen-popover-field">
        <label className="regen-popover-label" htmlFor="folio-regen-model-select">
          模型
        </label>
        <select
          id="folio-regen-model-select"
          className="regen-popover-select"
          aria-label="选择重写模型"
          disabled={loadingModels && activeModels.length === 0}
          value={activeModelObj?.id ?? ""}
          onChange={(e) => handleSelectModel(e.target.value)}
        >
          {activeModels.length === 0 ? (
            <option value="">{loadingModels ? "加载模型中…" : "暂无可用模型"}</option>
          ) : (
            activeModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
              </option>
            ))
          )}
        </select>
      </div>

      {/* 3. Reasoning Effort Segmented Control */}
      <div className="regen-popover-field">
        <span className="regen-popover-label">思考强度</span>
        {supportedEfforts.length > 0 ? (
          <div className="seg-pill regen-popover-seg" role="radiogroup" aria-label="选择思考强度">
            {supportedEfforts.map((eff) => {
              const selected = (effort || activeModelObj?.defaultEffort) === eff;
              return (
                <button
                  key={eff}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  title={eff}
                  className={selected ? "active" : ""}
                  onClick={() => handleSelectEffort(eff)}
                >
                  {formatReasoningEffortLabel(eff)}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="regen-popover-empty-hint">
            {loadingModels ? "加载思考强度选项中…" : "当前模型使用默认强度"}
          </div>
        )}
      </div>

      {/* Footer Hint + Immediate Regenerate Action */}
      <div className="regen-popover-foot">
        <span className="regen-popover-hint">独立记忆，不再跟随整章总结配置</span>
        {isRegenerating ? (
          <button
            type="button"
            className="btn-tonal surface regen-popover-action danger"
            onClick={handleActionClick}
          >
            <Square size={11} fill="currentColor" />
            <span>停止</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn-filled regen-popover-action"
            disabled={loadingModels && activeModels.length === 0}
            onClick={handleActionClick}
          >
            <RotateCw size={11} strokeWidth={2} />
            <span>重新生成</span>
          </button>
        )}
      </div>
    </div>
  );
}
