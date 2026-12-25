import { Minus, Plus } from "lucide-react";
import type { MobileReaderSettings, MobileThemePreference } from "@shared/contracts";
import { BottomSheet } from "./BottomSheet";

const THEME_OPTIONS: ReadonlyArray<{
  value: MobileThemePreference;
  label: string;
  swatch: string;
}> = [
  {
    value: "system",
    label: "跟随系统",
    swatch: "linear-gradient(135deg, #F9F8F5 50%, #1C1B19 50%)",
  },
  { value: "sugar", label: "写味·糖", swatch: "#F9F8F5" },
  { value: "light", label: "写味·浅白", swatch: "#FFFFFF" },
  { value: "dark", label: "写味·墨", swatch: "#1C1B19" },
];

export interface TypographySheetProps {
  open: boolean;
  settings: MobileReaderSettings;
  onPatch: (patch: Partial<MobileReaderSettings>) => void;
  onClose: () => void;
}

export function TypographySheet({
  open,
  settings,
  onPatch,
  onClose,
}: TypographySheetProps) {
  const stepFontSize = (delta: number) => {
    const next = Math.max(14, Math.min(26, settings.fontSize + delta));
    onPatch({ fontSize: next });
  };

  const stepCitationFontSize = (delta: number) => {
    const next = Math.max(13, Math.min(24, settings.citationFontSize + delta));
    onPatch({ citationFontSize: next });
  };

  const stepLineHeight = (delta: number) => {
    const next = Math.max(1.4, Math.min(2.3, Number((settings.lineHeight + delta).toFixed(2))));
    onPatch({ lineHeight: next });
  };

  return (
    <BottomSheet
      open={open}
      title="排版与阅读设置"
      maxHeight="82dvh"
      onClose={onClose}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {/* Theme 4 choices */}
        <div className="m-field">
          <div className="m-field-label">主题外观</div>
          <div className="m-theme-grid" role="radiogroup" aria-label="主题外观">
            {THEME_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={settings.theme === opt.value}
                className={`m-theme-opt ${settings.theme === opt.value ? "active" : ""}`}
                onClick={() => onPatch({ theme: opt.value })}
              >
                <span className="m-theme-swatch" style={{ background: opt.swatch }} />
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Font Size 14..26 */}
        <div className="m-field">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span className="m-field-label">正文字号</span>
            <span className="folio-tabular" style={{ fontSize: 13, color: "var(--savor-ink-2)" }}>
              {settings.fontSize} px
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="m-btn-tonal"
              aria-label="减小字号"
              disabled={settings.fontSize <= 14}
              onClick={() => stepFontSize(-1)}
            >
              <Minus size={16} />
            </button>
            <input
              type="range"
              min={14}
              max={26}
              step={1}
              value={settings.fontSize}
              aria-label="正文字号滑块"
              style={{ flex: 1, accentColor: "var(--savor-primary)" }}
              onChange={(e) => onPatch({ fontSize: Number(e.target.value) })}
            />
            <button
              type="button"
              className="m-btn-tonal"
              aria-label="增大字号"
              disabled={settings.fontSize >= 26}
              onClick={() => stepFontSize(1)}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>

        {/* Citation Peek Font Size 13..24 */}
        <div className="m-field">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span className="m-field-label">原文定位字号</span>
            <span className="folio-tabular" style={{ fontSize: 13, color: "var(--savor-ink-2)" }}>
              {settings.citationFontSize} px
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="m-btn-tonal"
              aria-label="减小原文定位字号"
              disabled={settings.citationFontSize <= 13}
              onClick={() => stepCitationFontSize(-1)}
            >
              <Minus size={16} />
            </button>
            <input
              type="range"
              min={13}
              max={24}
              step={1}
              value={settings.citationFontSize}
              aria-label="原文定位字号滑块"
              style={{ flex: 1, accentColor: "var(--savor-primary)" }}
              onChange={(e) => onPatch({ citationFontSize: Number(e.target.value) })}
            />
            <button
              type="button"
              className="m-btn-tonal"
              aria-label="增大原文定位字号"
              disabled={settings.citationFontSize >= 24}
              onClick={() => stepCitationFontSize(1)}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>

        {/* Line Height 1.4..2.3 */}
        <div className="m-field">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span className="m-field-label">行高</span>
            <span className="folio-tabular" style={{ fontSize: 13, color: "var(--savor-ink-2)" }}>
              {settings.lineHeight.toFixed(2)}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="m-btn-tonal"
              aria-label="减小行高"
              disabled={settings.lineHeight <= 1.4}
              onClick={() => stepLineHeight(-0.1)}
            >
              <Minus size={16} />
            </button>
            <input
              type="range"
              min={1.4}
              max={2.3}
              step={0.05}
              value={settings.lineHeight}
              aria-label="行高滑块"
              style={{ flex: 1, accentColor: "var(--savor-primary)" }}
              onChange={(e) => onPatch({ lineHeight: Number(e.target.value) })}
            />
            <button
              type="button"
              className="m-btn-tonal"
              aria-label="增大行高"
              disabled={settings.lineHeight >= 2.3}
              onClick={() => stepLineHeight(0.1)}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>

        {/* Font Family */}
        <div className="m-field">
          <div className="m-field-label">阅读字体</div>
          <div className="m-seg" role="radiogroup" aria-label="阅读字体">
            <button
              type="button"
              role="radio"
              aria-checked={settings.fontFamily === "serif"}
              className={settings.fontFamily === "serif" ? "active" : ""}
              onClick={() => onPatch({ fontFamily: "serif" })}
            >
              宋体
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={settings.fontFamily === "sans"}
              className={settings.fontFamily === "sans" ? "active" : ""}
              onClick={() => onPatch({ fontFamily: "sans" })}
            >
              无衬线
            </button>
          </div>
        </div>

        {/* EPUB Layout */}
        <div className="m-field">
          <div className="m-field-label">原文翻页方式</div>
          <div className="m-seg" role="radiogroup" aria-label="原文翻页方式">
            <button
              type="button"
              role="radio"
              aria-checked={settings.epubLayout === "scroll"}
              className={settings.epubLayout === "scroll" ? "active" : ""}
              onClick={() => onPatch({ epubLayout: "scroll" })}
            >
              上下滚动
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={settings.epubLayout === "paginated"}
              className={settings.epubLayout === "paginated" ? "active" : ""}
              onClick={() => onPatch({ epubLayout: "paginated" })}
            >
              左右翻页
            </button>
          </div>
        </div>

        {/* Summary Card Toggles (title fixed above; no flow/card switch) */}
        <div
          style={{
            borderTop: "1px solid var(--savor-divider)",
            paddingTop: 10,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          <div className="m-switch-row">
            <div>
              <div style={{ fontSize: 14, fontWeight: 550 }}>显示原子笔记标题</div>
              <div className="m-hint">单卡顶部固定显示卡片标题</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showSummaryTitle}
              aria-label="显示原子笔记标题"
              className="m-switch"
              onClick={() => onPatch({ showSummaryTitle: !settings.showSummaryTitle })}
            />
          </div>

          <div className="m-switch-row">
            <div>
              <div style={{ fontSize: 14, fontWeight: 550 }}>显示【所属笔记】标签</div>
              <div className="m-hint">默认隐藏，开启后展示主题归属胶囊</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showTopicLabel}
              aria-label="显示所属笔记标签"
              className="m-switch"
              onClick={() => onPatch({ showTopicLabel: !settings.showTopicLabel })}
            />
          </div>
        </div>
      </div>
    </BottomSheet>
  );
}
