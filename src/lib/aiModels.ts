import type {
  AiModelOption,
  AiProvider,
  ProviderModelPref,
  SummaryChannel,
  SummaryDispatchPrefs,
  SummaryRewritePrefs,
} from "@/contracts/domain";
import { PREVIEW_MODELS } from "@/components/previewData";

export const AI_MODELS_STORAGE_KEY = "folio.aiModels.v1";
export const SUMMARY_DISPATCH_PREFS_STORAGE_KEY = "folio.summaryDispatchPrefs.v1";
export const SUMMARY_REWRITE_PREFS_STORAGE_KEY = "folio.summaryRewritePrefs.v1";
export const AI_MODELS_REFRESH_TTL_MS = 15 * 60 * 1000;

export const DEFAULT_SUMMARY_DISPATCH_PREFS: SummaryDispatchPrefs = {
  channel: "antigravity",
  antigravity: { modelId: "", reasoningEffort: "" },
  codex: { modelId: "", reasoningEffort: "" },
};

export const DEFAULT_SUMMARY_REWRITE_PREFS: SummaryRewritePrefs = {
  provider: "antigravity",
  antigravity: { modelId: "", reasoningEffort: "" },
  codex: { modelId: "", reasoningEffort: "" },
};

export interface SummaryDispatchPrefsPatch {
  channel?: SummaryChannel;
  provider?: AiProvider;
  modelId?: string;
  reasoningEffort?: string;
}

export interface SummaryRewritePrefsPatch {
  provider?: AiProvider;
  modelId?: string;
  reasoningEffort?: string;
}

function sanitizeAiProvider(raw: unknown): AiProvider {
  return raw === "codex" ? "codex" : "antigravity";
}

export function formatReasoningEffortLabel(effort: string): string {
  switch (effort.trim().toLowerCase()) {
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    case "xhigh":
      return "极高";
    default:
      return effort.trim() || "默认";
  }
}

function sanitizeChannel(raw: unknown): SummaryChannel {
  if (raw === "codex" || raw === "gemini_web_zip" || raw === "antigravity") {
    return raw;
  }
  return "antigravity";
}

function sanitizeProviderPref(raw: unknown): ProviderModelPref {
  if (!raw || typeof raw !== "object") {
    return { modelId: "", reasoningEffort: "" };
  }
  const obj = raw as Record<string, unknown>;
  return {
    modelId: typeof obj.modelId === "string" ? obj.modelId.trim() : "",
    reasoningEffort: typeof obj.reasoningEffort === "string" ? obj.reasoningEffort.trim() : "",
  };
}

export function sanitizeSummaryDispatchPrefs(raw: unknown): SummaryDispatchPrefs {
  if (!raw || typeof raw !== "object") {
    return {
      channel: DEFAULT_SUMMARY_DISPATCH_PREFS.channel,
      antigravity: { ...DEFAULT_SUMMARY_DISPATCH_PREFS.antigravity },
      codex: { ...DEFAULT_SUMMARY_DISPATCH_PREFS.codex },
    };
  }
  const obj = raw as Record<string, unknown>;
  return {
    channel: sanitizeChannel(obj.channel),
    antigravity: sanitizeProviderPref(obj.antigravity),
    codex: sanitizeProviderPref(obj.codex),
  };
}

export function mergeSummaryDispatchPrefs(
  base: SummaryDispatchPrefs,
  patch: SummaryDispatchPrefsPatch,
): SummaryDispatchPrefs {
  const next = sanitizeSummaryDispatchPrefs(base);
  if (patch.channel) {
    next.channel = sanitizeChannel(patch.channel);
  }
  if (patch.provider === "antigravity" || patch.provider === "codex") {
    const target = next[patch.provider];
    const cleanModel = typeof patch.modelId === "string" ? patch.modelId.trim() : "";
    const hasModel = cleanModel.length > 0;
    if (hasModel) {
      target.modelId = cleanModel;
    }
    if (typeof patch.reasoningEffort === "string") {
      const cleanEffort = patch.reasoningEffort.trim();
      if (cleanEffort.length > 0 || hasModel) {
        target.reasoningEffort = cleanEffort;
      }
    }
  }
  return next;
}

export function readPersistedDispatchPrefs(): SummaryDispatchPrefs {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return sanitizeSummaryDispatchPrefs(null);
    }
    const raw = window.localStorage.getItem(SUMMARY_DISPATCH_PREFS_STORAGE_KEY);
    if (!raw) return sanitizeSummaryDispatchPrefs(null);
    return sanitizeSummaryDispatchPrefs(JSON.parse(raw));
  } catch {
    return sanitizeSummaryDispatchPrefs(null);
  }
}

export function writePersistedDispatchPrefs(prefs: SummaryDispatchPrefs): void {
  const clean = sanitizeSummaryDispatchPrefs(prefs);
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(SUMMARY_DISPATCH_PREFS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // ignore storage errors
  }
}

export function sanitizeSummaryRewritePrefs(raw: unknown): SummaryRewritePrefs {
  if (!raw || typeof raw !== "object") {
    return {
      provider: DEFAULT_SUMMARY_REWRITE_PREFS.provider,
      antigravity: { ...DEFAULT_SUMMARY_REWRITE_PREFS.antigravity },
      codex: { ...DEFAULT_SUMMARY_REWRITE_PREFS.codex },
    };
  }
  const obj = raw as Record<string, unknown>;
  return {
    provider: sanitizeAiProvider(obj.provider),
    antigravity: sanitizeProviderPref(obj.antigravity),
    codex: sanitizeProviderPref(obj.codex),
  };
}

export function mergeSummaryRewritePrefs(
  base: SummaryRewritePrefs,
  patch: SummaryRewritePrefsPatch,
): SummaryRewritePrefs {
  const next = sanitizeSummaryRewritePrefs(base);
  const targetProvider = patch.provider ? sanitizeAiProvider(patch.provider) : next.provider;
  if (patch.provider) {
    next.provider = targetProvider;
  }
  if (patch.modelId !== undefined || patch.reasoningEffort !== undefined) {
    const target = next[targetProvider];
    const cleanModel = typeof patch.modelId === "string" ? patch.modelId.trim() : "";
    const hasModel = cleanModel.length > 0;
    if (hasModel) {
      target.modelId = cleanModel;
    }
    if (typeof patch.reasoningEffort === "string") {
      const cleanEffort = patch.reasoningEffort.trim();
      if (cleanEffort.length > 0 || hasModel) {
        target.reasoningEffort = cleanEffort;
      }
    }
  }
  return next;
}

export function readPersistedRewritePrefs(): SummaryRewritePrefs {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return sanitizeSummaryRewritePrefs(null);
    }
    const raw = window.localStorage.getItem(SUMMARY_REWRITE_PREFS_STORAGE_KEY);
    if (!raw) return sanitizeSummaryRewritePrefs(null);
    return sanitizeSummaryRewritePrefs(JSON.parse(raw));
  } catch {
    return sanitizeSummaryRewritePrefs(null);
  }
}

export function writePersistedRewritePrefs(prefs: SummaryRewritePrefs): void {
  const clean = sanitizeSummaryRewritePrefs(prefs);
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(SUMMARY_REWRITE_PREFS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // ignore storage errors
  }
}

interface StoredAiModelsMap {
  antigravity?: unknown;
  codex?: unknown;
  codexFetchedAt?: number;
}

export function sanitizeAiModelOptions(raw: unknown): AiModelOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AiModelOption[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const displayName = typeof obj.displayName === "string" ? obj.displayName.trim() : "";
    if (!id || !displayName || seen.has(id)) continue;
    seen.add(id);

    const rawEfforts = Array.isArray(obj.supportedEfforts) ? obj.supportedEfforts : [];
    const supportedEfforts: string[] = [];
    for (const eff of rawEfforts) {
      if (typeof eff !== "string") continue;
      const trimmed = eff.trim();
      if (trimmed && !supportedEfforts.includes(trimmed)) {
        supportedEfforts.push(trimmed);
      }
    }

    const rawDefault = typeof obj.defaultEffort === "string" ? obj.defaultEffort.trim() : "";
    const defaultEffort =
      rawDefault && (supportedEfforts.length === 0 || supportedEfforts.includes(rawDefault))
        ? rawDefault
        : supportedEfforts[0] ?? "";

    out.push({
      id,
      displayName,
      defaultEffort,
      supportedEfforts,
      isDefault: Boolean(obj.isDefault),
    });
  }

  if (out.length > 0 && !out.some((m) => m.isDefault)) {
    out[0] = { ...out[0], isDefault: true };
  }
  return out;
}

export function readPersistedAiModels(
  provider: AiProvider,
  { allowStale = false }: { allowStale?: boolean } = {},
): AiModelOption[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(AI_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as StoredAiModelsMap;
    // Older versions saved fallback results without recording a successful query.
    if (provider === "codex" && !allowStale) {
      const fetchedAt = parsed?.codexFetchedAt;
      if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return [];
      const age = Date.now() - fetchedAt;
      if (age < 0 || age >= AI_MODELS_REFRESH_TTL_MS) return [];
    }
    return sanitizeAiModelOptions(parsed?.[provider]);
  } catch {
    return [];
  }
}

export function writePersistedAiModels(provider: AiProvider, models: AiModelOption[]): void {
  const clean = sanitizeAiModelOptions(models);
  if (clean.length === 0) return;
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    let current: StoredAiModelsMap = {};
    const existingRaw = window.localStorage.getItem(AI_MODELS_STORAGE_KEY);
    if (existingRaw) {
      try {
        const parsed = JSON.parse(existingRaw) as StoredAiModelsMap;
        if (parsed && typeof parsed === "object") {
          current = parsed;
        }
      } catch {
        current = {};
      }
    }
    current[provider] = clean;
    if (provider === "codex") current.codexFetchedAt = Date.now();
    window.localStorage.setItem(AI_MODELS_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // ignore storage errors
  }
}

export function getInitialModelsForProvider(
  provider: AiProvider,
  tauriRuntime: boolean,
  inMemoryModels: AiModelOption[],
): AiModelOption[] {
  if (!tauriRuntime) {
    return PREVIEW_MODELS[provider];
  }
  if (inMemoryModels.length > 0) {
    return inMemoryModels;
  }
  return readPersistedAiModels(provider);
}

export function reconcileModelSelection(
  models: AiModelOption[],
  preferredModelId: string,
  preferredEffort: string,
): { modelId: string; effort: string } {
  if (models.length === 0) {
    return { modelId: "", effort: "" };
  }
  const selected =
    models.find((m) => m.id === preferredModelId) ??
    models.find((m) => m.isDefault) ??
    models[0];
  const effort =
    preferredEffort && selected.supportedEfforts.includes(preferredEffort)
      ? preferredEffort
      : selected.defaultEffort || selected.supportedEfforts[0] || "";
  return { modelId: selected.id, effort };
}
