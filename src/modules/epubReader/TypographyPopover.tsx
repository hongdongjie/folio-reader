import { useAppStore } from "@/stores/appStore";
import { useFolioBus } from "@/components/folioUiBus";

/**
 * Exact 5-item Typography Popover for EPUB Reader:
 * 1. 主题（糖 / 浅白 — ZERO dark mode）
 * 2. 字号
 * 3. 行高
 * 4. 页宽
 * 5. 中英文字体（思源宋体 / 无衬线）
 */
export function TypographyPopover() {
  const theme = useAppStore((s) => s.theme);
  const typography = useFolioBus((s) => s.typography);
  const patchTypography = useFolioBus((s) => s.patchTypography);

  return (
    <div
      className="typo-popover"
      role="dialog"
      aria-label="排版设置"
      onClick={(e) => e.stopPropagation()}
    >
      {/* 1. Theme (Sugar / Light only) */}
      <div className="typo-row">
        <span>主题</span>
        <div className="seg-pill" role="radiogroup" aria-label="写味主题">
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
      </div>

      {/* 2. Font Size */}
      <div className="typo-row">
        <span>字号</span>
        <div className="typo-slider-wrap">
          <input
            type="range"
            min={13}
            max={22}
            step={1}
            value={typography.fontSize}
            aria-label="字号"
            onChange={(e) => void patchTypography({ fontSize: Number(e.target.value) })}
            style={{ width: 112, accentColor: "var(--savor-primary)" }}
          />
          <span className="typo-val folio-tabular">{typography.fontSize}px</span>
        </div>
      </div>

      {/* 3. Line Height */}
      <div className="typo-row">
        <span>行高</span>
        <div className="typo-slider-wrap">
          <input
            type="range"
            min={1.5}
            max={2.3}
            step={0.05}
            value={typography.lineHeight}
            aria-label="行高"
            onChange={(e) => void patchTypography({ lineHeight: Number(e.target.value) })}
            style={{ width: 112, accentColor: "var(--savor-primary)" }}
          />
          <span className="typo-val folio-tabular">{typography.lineHeight.toFixed(2)}</span>
        </div>
      </div>

      {/* 4. Page Width */}
      <div className="typo-row">
        <span>页宽</span>
        <div className="typo-slider-wrap">
          <input
            type="range"
            min={480}
            max={840}
            step={10}
            value={typography.pageWidth}
            aria-label="页宽"
            onChange={(e) => void patchTypography({ pageWidth: Number(e.target.value) })}
            style={{ width: 112, accentColor: "var(--savor-primary)" }}
          />
          <span className="typo-val folio-tabular">{typography.pageWidth}</span>
        </div>
      </div>

      {/* 5. CJK/English Font Family */}
      <div className="typo-row">
        <span>字体</span>
        <select
          className="mini-select"
          aria-label="中英文字体"
          value={typography.fontFamily}
          onChange={(e) =>
            void patchTypography({
              fontFamily: e.target.value === "sans" ? "sans" : "serif",
            })
          }
        >
          <option value="serif">思源宋体 / Serif</option>
          <option value="sans">无衬线 / Sans</option>
        </select>
      </div>
    </div>
  );
}
