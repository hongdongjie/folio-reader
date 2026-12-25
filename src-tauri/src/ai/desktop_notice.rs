use crate::ai::redact::redact_secrets;
use crate::contracts::FocusBookScreenEvent;
use crate::db::settings::settings_get_typography_impl;
use crate::db::DbState;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::window::Color;
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const NOTICE_WIDTH_LOGICAL: f64 = 356.0;
const NOTICE_HEIGHT_LOGICAL: f64 = 138.0;
const NOTICE_MARGIN_LOGICAL: f64 = 14.0;
const NOTICE_GAP_LOGICAL: f64 = 10.0;
const MAX_VISIBLE_NOTICES: usize = 3;
const HARD_TTL_SECS: u64 = 120;

static NOTICE_SEQ: AtomicU64 = AtomicU64::new(1);
static ACTIVE_NOTICES: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

fn active_notices() -> &'static Mutex<Vec<String>> {
    ACTIVE_NOTICES.get_or_init(|| Mutex::new(Vec::new()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SummaryNoticeOutcome {
    Completed,
    Partial,
    Failed,
    Background,
}

impl SummaryNoticeOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Partial => "partial",
            Self::Failed => "failed",
            Self::Background => "background",
        }
    }

    pub fn default_title(self) -> &'static str {
        match self {
            Self::Completed => "总结已完成",
            Self::Partial => "部分批次完成",
            Self::Failed => "总结失败",
            Self::Background => "Folio 已转入后台继续总结",
        }
    }

    pub fn default_action_label(self) -> &'static str {
        match self {
            Self::Completed => "查看总结",
            Self::Partial => "查看详情",
            Self::Failed => "查看原因",
            Self::Background => "恢复窗口",
        }
    }

    pub fn target_screen(self) -> &'static str {
        match self {
            Self::Completed => "summary",
            Self::Partial | Self::Failed | Self::Background => "dispatch",
        }
    }

    pub fn auto_close_ms(self) -> u64 {
        match self {
            Self::Completed => 10_000,
            Self::Partial | Self::Failed => 16_000,
            Self::Background => 6_500,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SummaryDesktopNoticeRequest {
    pub book_id: String,
    pub book_title: String,
    pub scope_label: String,
    pub detail: String,
    pub outcome: SummaryNoticeOutcome,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NoticeRenderPayload {
    theme: String,
    outcome: String,
    title: String,
    book_title: String,
    detail: String,
    scope_label: String,
    action_label: String,
    auto_close_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LogicalWorkArea {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub fn compute_notice_slot(area: LogicalWorkArea, stack_index: usize) -> (f64, f64, f64, f64) {
    let width = NOTICE_WIDTH_LOGICAL.min((area.width - NOTICE_MARGIN_LOGICAL * 2.0).max(240.0));
    let height = NOTICE_HEIGHT_LOGICAL.min((area.height - NOTICE_MARGIN_LOGICAL * 2.0).max(112.0));
    let x = (area.x + area.width - width - NOTICE_MARGIN_LOGICAL).max(area.x);
    let y = area.y + area.height
        - NOTICE_MARGIN_LOGICAL
        - height
        - (height + NOTICE_GAP_LOGICAL) * (stack_index as f64);
    (x, y.max(area.y + NOTICE_MARGIN_LOGICAL), width, height)
}

pub fn compute_notice_capacity(area: LogicalWorkArea) -> usize {
    let usable_h = (area.height - NOTICE_MARGIN_LOGICAL * 2.0).max(NOTICE_HEIGHT_LOGICAL);
    let fit = (usable_h / (NOTICE_HEIGHT_LOGICAL + NOTICE_GAP_LOGICAL)).floor() as usize;
    fit.clamp(1, MAX_VISIBLE_NOTICES)
}

pub fn escape_json_for_inline_script(json: &str) -> String {
    json.replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

pub fn sanitize_notice_text(raw: &str, max_chars: usize) -> String {
    let clean = redact_secrets(raw);
    let collapsed = clean
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" · ");
    let mut out = String::new();
    for (idx, ch) in collapsed.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

pub fn parse_notice_nav_action(url: &tauri::Url) -> Option<&'static str> {
    if url.host_str() != Some("folio-notice.local") {
        return None;
    }
    match url.path() {
        "/open" => Some("open"),
        "/dismiss" => Some("dismiss"),
        _ => None,
    }
}

fn read_current_theme(app: &AppHandle) -> String {
    if let Some(db) = app.try_state::<DbState>() {
        if let Ok(settings) = settings_get_typography_impl(&db) {
            if settings.theme == "light" {
                return "light".into();
            }
        }
    }
    "sugar".into()
}

fn theme_background_color(theme: &str) -> Color {
    if theme == "light" {
        Color(0xff, 0xff, 0xff, 0xff)
    } else {
        Color(0xf9, 0xf8, 0xf5, 0xff)
    }
}

fn main_window_is_foreground(app: &AppHandle) -> bool {
    let Some(main_win) = app.get_webview_window("main") else {
        return false;
    };
    let visible = main_win.is_visible().unwrap_or(false);
    let minimized = main_win.is_minimized().unwrap_or(true);
    let focused = main_win.is_focused().unwrap_or(false);
    visible && !minimized && focused
}

fn primary_logical_work_area(app: &AppHandle) -> Option<LogicalWorkArea> {
    let monitor = app
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| {
            app.get_webview_window("main")
                .and_then(|w| w.current_monitor().ok().flatten())
        })?;
    let scale = monitor.scale_factor().max(1.0);
    let rect = monitor.work_area();
    Some(LogicalWorkArea {
        x: (rect.position.x as f64) / scale,
        y: (rect.position.y as f64) / scale,
        width: (rect.size.width as f64) / scale,
        height: (rect.size.height as f64) / scale,
    })
}

fn rearrange_active_notices(app: &AppHandle) {
    let Some(area) = primary_logical_work_area(app) else {
        return;
    };
    let labels = {
        let Ok(mut guard) = active_notices().lock() else {
            return;
        };
        guard.retain(|label| app.get_webview_window(label).is_some());
        guard.clone()
    };
    for (idx, label) in labels.iter().enumerate() {
        if let Some(win) = app.get_webview_window(label) {
            let (x, y, _, _) = compute_notice_slot(area, idx);
            let _ = win.set_position(LogicalPosition::new(x, y));
        }
    }
}

fn close_notice_window(app: &AppHandle, label: &str) {
    if let Ok(mut guard) = active_notices().lock() {
        guard.retain(|l| l != label);
    }
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.close();
    }
    rearrange_active_notices(app);
}

fn bring_main_window_and_focus_book(
    app: &AppHandle,
    book_id: &str,
    book_title: &str,
    screen: &str,
) {
    crate::tray::restore_main_window(app);
    if !book_id.trim().is_empty() {
        let _ = app.emit(
            "folio://focus-book-screen",
            FocusBookScreenEvent {
                book_id: book_id.to_string(),
                book_title: if book_title.trim().is_empty() {
                    None
                } else {
                    Some(book_title.to_string())
                },
                screen: screen.to_string(),
            },
        );
    }
}

/// Shows a portable, Savor-themed desktop corner notification window when the main Folio window
/// is in the background or minimized (mirroring Koodo's portable notice window without requiring
/// Windows Toast AUMID registration). Failures here never disrupt summary persistence.
pub fn show_summary_desktop_notice_if_background(
    app: &AppHandle,
    req: SummaryDesktopNoticeRequest,
) {
    if main_window_is_foreground(app) {
        return;
    }

    let Some(area) = primary_logical_work_area(app) else {
        return;
    };

    let capacity = compute_notice_capacity(area);
    let evicted: Vec<String> = {
        let Ok(mut guard) = active_notices().lock() else {
            return;
        };
        guard.retain(|label| app.get_webview_window(label).is_some());
        let mut to_close = Vec::new();
        while guard.len() >= capacity {
            to_close.push(guard.remove(0));
        }
        to_close
    };
    for old_label in evicted {
        if let Some(win) = app.get_webview_window(&old_label) {
            let _ = win.close();
        }
    }

    let seq = NOTICE_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("summary-notice-{seq}");
    let theme = read_current_theme(app);
    let bg = theme_background_color(&theme);

    let safe_book_title = sanitize_notice_text(&req.book_title, 120);
    let safe_detail = sanitize_notice_text(&req.detail, 220);
    let safe_scope = sanitize_notice_text(&req.scope_label, 60);

    let render_payload = NoticeRenderPayload {
        theme,
        outcome: req.outcome.as_str().into(),
        title: req.outcome.default_title().into(),
        book_title: if safe_book_title.is_empty() {
            "未命名书籍".into()
        } else {
            safe_book_title.clone()
        },
        detail: safe_detail,
        scope_label: if safe_scope.is_empty() {
            "章节总结".into()
        } else {
            safe_scope
        },
        action_label: req.outcome.default_action_label().into(),
        auto_close_ms: req.outcome.auto_close_ms(),
    };

    let Ok(payload_json) = serde_json::to_string(&render_payload) else {
        return;
    };
    let init_script = format!(
        "window.__FOLIO_NOTICE__ = {};",
        escape_json_for_inline_script(&payload_json)
    );

    let stack_index = active_notices()
        .lock()
        .map(|g| g.len())
        .unwrap_or(0);
    let (x, y, width, height) = compute_notice_slot(area, stack_index);

    let app_nav = app.clone();
    let label_nav = label.clone();
    let book_id_nav = req.book_id.clone();
    let book_title_nav = safe_book_title;
    let target_screen = req.outcome.target_screen().to_string();

    let builder = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::App(PathBuf::from("desktop-notice.html")),
    )
    .title("Folio 总结提醒")
    .inner_size(width, height)
    .position(x, y)
    .decorations(false)
    .resizable(false)
    .minimizable(false)
    .maximizable(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .focused(false)
    .visible(true)
    .background_color(bg)
    .initialization_script(&init_script)
    .on_navigation(move |url| {
        if let Some(action) = parse_notice_nav_action(url) {
            let app_c = app_nav.clone();
            let lbl = label_nav.clone();
            let bid = book_id_nav.clone();
            let btitle = book_title_nav.clone();
            let screen = target_screen.clone();
            tauri::async_runtime::spawn(async move {
                if action == "open" {
                    bring_main_window_and_focus_book(&app_c, &bid, &btitle, &screen);
                }
                close_notice_window(&app_c, &lbl);
            });
            return false;
        }
        url.path().ends_with("/desktop-notice.html") || url.path() == "/desktop-notice.html"
    });

    if let Ok(window) = builder.build() {
        if let Ok(mut guard) = active_notices().lock() {
            guard.push(label.clone());
        }
        rearrange_active_notices(app);

        let app_close = app.clone();
        let label_close = label.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                if let Ok(mut guard) = active_notices().lock() {
                    guard.retain(|l| l != &label_close);
                }
                rearrange_active_notices(&app_close);
            }
        });

        let app_ttl = app.clone();
        let label_ttl = label;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(HARD_TTL_SECS)).await;
            close_notice_window(&app_ttl, &label_ttl);
        });
    }
}
