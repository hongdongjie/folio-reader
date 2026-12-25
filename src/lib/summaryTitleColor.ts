import type { SummaryTitleColor, SummaryTitleColorPreset } from "@/contracts/domain";

export interface SummaryTitleColorOption {
  id: SummaryTitleColorPreset;
  label: string;
  description: string;
  color: string;
  /** Distinct color for level-6 subordinate titles (used by SiYuan H5/H6 hierarchy preset). */
  level6Color?: string;
}

export const SUMMARY_TITLE_COLOR_PRESETS: readonly SummaryTitleColorOption[] = [
  {
    id: "default",
    label: "默认炭墨",
    description: "跟随当前写味主题默认标题色",
    color: "#37352f",
  },
  {
    id: "seagreen",
    label: "思源森绿",
    description: "思源 H5 翠绿色 (#2e8b57)",
    color: "#2e8b57",
  },
  {
    id: "olive",
    label: "思源橄榄绿",
    description: "思源 H6 橄榄绿色 (#6b8e23)",
    color: "#6b8e23",
  },
  {
    id: "siyuan",
    label: "思源分级绿",
    description: "H5 森绿 (#2e8b57) · H6 橄榄绿 (#6b8e23)",
    color: "#2e8b57",
    level6Color: "#6b8e23",
  },
  {
    id: "sage",
    label: "鼠尾草绿",
    description: "写味主题鼠尾草绿 (#5e8253)",
    color: "#5e8253",
  },
  {
    id: "jade",
    label: "青竹绿",
    description: "柔和低饱和青竹绿 (#448361)",
    color: "#448361",
  },
  {
    id: "pine",
    label: "深松绿",
    description: "高对比沉稳深松绿 (#2d6a4f)",
    color: "#2d6a4f",
  },
];

const PRESET_BY_ID = new Map<string, SummaryTitleColorOption>(
  SUMMARY_TITLE_COLOR_PRESETS.map((opt) => [opt.id, opt]),
);

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/;

export function isValidSummaryTitleColor(raw: unknown): raw is SummaryTitleColor {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim().toLowerCase();
  return PRESET_BY_ID.has(trimmed) || HEX_COLOR_RE.test(trimmed);
}

export function normalizeSummaryTitleColor(raw: unknown): SummaryTitleColor {
  if (typeof raw !== "string") return "default";
  const trimmed = raw.trim().toLowerCase();
  if (PRESET_BY_ID.has(trimmed)) {
    return trimmed as SummaryTitleColorPreset;
  }
  if (HEX_COLOR_RE.test(trimmed)) {
    return trimmed as `#${string}`;
  }
  return "default";
}

export function isCustomHexTitleColor(color: SummaryTitleColor): color is `#${string}` {
  return HEX_COLOR_RE.test(color);
}

export function getSummaryTitleColorPreset(
  color: SummaryTitleColor,
): SummaryTitleColorOption | null {
  return PRESET_BY_ID.get(color) ?? null;
}

export interface ResolvedSummaryTitleColorCss {
  primary: string;
  level6: string;
}

/**
 * Returns explicit CSS color values for non-default title color choices,
 * or `null` when using the default theme ink (so light/sugar defaults stay untouched).
 */
export function resolveSummaryTitleColorCss(
  color: SummaryTitleColor,
): ResolvedSummaryTitleColorCss | null {
  const normalized = normalizeSummaryTitleColor(color);
  if (normalized === "default") return null;

  const preset = PRESET_BY_ID.get(normalized);
  if (preset) {
    return {
      primary: preset.color,
      level6: preset.level6Color ?? preset.color,
    };
  }

  return {
    primary: normalized,
    level6: normalized,
  };
}

export function formatSummaryTitleColorLabel(color: SummaryTitleColor): string {
  const normalized = normalizeSummaryTitleColor(color);
  const preset = PRESET_BY_ID.get(normalized);
  if (preset) return preset.label;
  return `自定义 (${normalized.toUpperCase()})`;
}
