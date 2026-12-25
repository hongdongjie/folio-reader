use crate::contracts::{TypographySettings, TypographySettingsPatch};
use crate::db::{now_iso, DbState};
use rusqlite::{params, OptionalExtension};
use tauri::State;

const TYPOGRAPHY_SETTINGS_KEY: &str = "typography";

fn normalize_summary_title_color(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if matches!(
        trimmed.as_str(),
        "default" | "seagreen" | "olive" | "siyuan" | "sage" | "jade" | "pine"
    ) {
        return Some(trimmed);
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit()) {
        return Some(trimmed);
    }
    None
}

pub fn settings_get_typography_impl(state: &DbState) -> Result<TypographySettings, String> {
    let conn = state.lock_conn()?;
    let existing: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![TYPOGRAPHY_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取排版设置失败: {e}"))?;

    match existing {
        Some(json) => {
            let parsed: TypographySettings =
                serde_json::from_str(&json).map_err(|e| format!("解析排版设置失败: {e}"))?;
            Ok(sanitize_typography(parsed))
        }
        None => Ok(TypographySettings::default()),
    }
}

pub fn settings_set_typography_impl(
    state: &DbState,
    patch: TypographySettingsPatch,
) -> Result<TypographySettings, String> {
    let mut current = settings_get_typography_impl(state)?;

    if let Some(theme) = patch.theme {
        if !matches!(theme.as_str(), "sugar" | "light") {
            return Err(format!("不支持的主题（仅支持 sugar / light）: {theme}"));
        }
        current.theme = theme;
    }
    if let Some(view_mode) = patch.summary_view_mode {
        if !matches!(view_mode.as_str(), "flow" | "card") {
            return Err(format!(
                "不支持的总结阅读模式（仅支持 flow / card）: {view_mode}"
            ));
        }
        current.summary_view_mode = view_mode;
    }
    if let Some(show_title) = patch.show_summary_title {
        current.show_summary_title = show_title;
    }
    if let Some(pos) = patch.summary_title_position {
        if !matches!(pos.as_str(), "below" | "above") {
            return Err(format!(
                "不支持的标题位置（仅支持 below / above）: {pos}"
            ));
        }
        current.summary_title_position = pos;
    }
    if let Some(color) = patch.summary_title_color {
        let Some(normalized) = normalize_summary_title_color(&color) else {
            return Err(format!(
                "不支持的标题颜色（需为预设色值或 #RRGGBB）: {color}"
            ));
        };
        current.summary_title_color = normalized;
    }
    if let Some(show) = patch.show_topic_label {
        current.show_topic_label = show;
    }
    if let Some(fs) = patch.font_size {
        current.font_size = fs.clamp(12, 28);
    }
    if let Some(cfs) = patch.citation_font_size {
        current.citation_font_size = cfs.clamp(12, 24);
    }
    if let Some(lh) = patch.line_height {
        if !lh.is_finite() {
            return Err("行高数值无效".into());
        }
        current.line_height = lh.clamp(1.2, 2.6);
    }
    if let Some(pw) = patch.page_width {
        current.page_width = pw.clamp(480, 1200);
    }
    if let Some(ff) = patch.font_family {
        if !matches!(ff.as_str(), "serif" | "sans") {
            return Err(format!("不支持的字体族（仅支持 serif / sans）: {ff}"));
        }
        current.font_family = ff;
    }
    if let Some(layout) = patch.epub_layout {
        if !matches!(
            layout.as_str(),
            "scroll" | "paginated-single" | "paginated-double"
        ) {
            return Err(format!("不支持的 EPUB 布局模式: {layout}"));
        }
        current.epub_layout = layout;
    }

    let json = serde_json::to_string(&current).map_err(|e| format!("序列化排版设置失败: {e}"))?;
    let now = now_iso();

    let conn = state.lock_conn()?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![TYPOGRAPHY_SETTINGS_KEY, json, now],
    )
    .map_err(|e| format!("保存排版设置失败: {e}"))?;

    Ok(current)
}

fn sanitize_typography(mut s: TypographySettings) -> TypographySettings {
    if !matches!(s.theme.as_str(), "sugar" | "light") {
        s.theme = "sugar".into();
    }
    if !matches!(s.summary_view_mode.as_str(), "flow" | "card") {
        s.summary_view_mode = "flow".into();
    }
    if !matches!(s.summary_title_position.as_str(), "below" | "above") {
        s.summary_title_position = "below".into();
    }
    s.summary_title_color =
        normalize_summary_title_color(&s.summary_title_color).unwrap_or_else(|| "default".into());
    s.font_size = s.font_size.clamp(12, 28);
    s.citation_font_size = s.citation_font_size.clamp(12, 24);
    if !s.line_height.is_finite() {
        s.line_height = 1.85;
    } else {
        s.line_height = s.line_height.clamp(1.2, 2.6);
    }
    s.page_width = s.page_width.clamp(480, 1200);
    if !matches!(s.font_family.as_str(), "serif" | "sans") {
        s.font_family = "serif".into();
    }
    if !matches!(
        s.epub_layout.as_str(),
        "scroll" | "paginated-single" | "paginated-double"
    ) {
        s.epub_layout = "scroll".into();
    }
    s
}

/// Exported under `rename = "settings_get_typography"` so it registers the exact IPC command
/// `"settings_get_typography"` while avoiding a macro collision with the pre-merge stub in `src/lib.rs`.
#[tauri::command(rename = "settings_get_typography")]
pub fn db_settings_get_typography(state: State<'_, DbState>) -> Result<TypographySettings, String> {
    settings_get_typography_impl(&state)
}

#[tauri::command]
pub fn settings_set_typography(
    state: State<'_, DbState>,
    patch: TypographySettingsPatch,
) -> Result<TypographySettings, String> {
    settings_set_typography_impl(&state, patch)
}
