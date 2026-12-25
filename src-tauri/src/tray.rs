use crate::ai::desktop_notice::{
    show_summary_desktop_notice_if_background, SummaryDesktopNoticeRequest, SummaryNoticeOutcome,
};
use crate::ai::web_zip::recover_workspace_results_for_task;
use crate::ai::workspace::{load_summary_task, upsert_summary_task};
use crate::ai::AiRuntimeState;
use crate::db::DbState;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub const TRAY_ID: &str = "folio-background-tray";
const MENU_SHOW_ID: &str = "tray_show_main";
const MENU_STATUS_ID: &str = "tray_task_status";
const MENU_FORCE_QUIT_ID: &str = "tray_force_quit";

#[derive(Default)]
pub struct TrayRuntimeState {
    pub hidden_to_tray: AtomicBool,
    pub force_quit_requested: AtomicBool,
}

impl TrayRuntimeState {
    pub fn new() -> Self {
        Self::default()
    }
}

pub fn is_force_quit_requested(app: &AppHandle) -> bool {
    app.try_state::<TrayRuntimeState>()
        .map(|s| s.force_quit_requested.load(Ordering::SeqCst))
        .unwrap_or(false)
}

pub fn active_dispatch_entries(app: &AppHandle) -> Vec<(String, String)> {
    let Some(ai) = app.try_state::<AiRuntimeState>() else {
        return Vec::new();
    };
    let Ok(guard) = ai.active_dispatches.lock() else {
        return Vec::new();
    };
    let mut entries: Vec<(String, String)> = guard
        .values()
        .map(|e| (e.book_id.clone(), e.book_title.clone()))
        .collect();
    entries.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    entries
}

pub fn format_tray_tooltip(active_titles: &[String]) -> String {
    match active_titles.len() {
        0 => "Folio · 后台总结已完成（点击恢复窗口）".to_string(),
        1 => {
            let title = active_titles[0].trim();
            if title.is_empty() {
                "Folio · 后台正在总结（点击恢复窗口）".to_string()
            } else {
                format!("Folio · 后台正在总结《{title}》（点击恢复窗口）")
            }
        }
        n => format!("Folio · 后台正在总结 {n} 本书（点击恢复窗口）"),
    }
}

pub fn format_tray_status_label(active_count: usize) -> String {
    if active_count == 0 {
        "后台任务：已全部完成".to_string()
    } else {
        format!("后台总结进行中（{active_count} 个任务）")
    }
}

pub fn format_background_notice_book_label(active_titles: &[String]) -> String {
    match active_titles.len() {
        0 => "后台总结任务".to_string(),
        1 => {
            let title = active_titles[0].trim();
            if title.is_empty() {
                "当前书籍".to_string()
            } else {
                title.to_string()
            }
        }
        n => {
            let first = active_titles[0].trim();
            if first.is_empty() {
                format!("共 {n} 本书正在后台总结")
            } else {
                format!("《{first}》等 {n} 本书")
            }
        }
    }
}

fn build_tray_menu(app: &AppHandle, active_count: usize) -> tauri::Result<Menu<tauri::Wry>> {
    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, "打开 Folio 主窗口", true, None::<&str>)?;
    let status_item = MenuItem::with_id(
        app,
        MENU_STATUS_ID,
        format_tray_status_label(active_count),
        false,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_label = if active_count > 0 {
        "强制退出（中断后台总结）"
    } else {
        "退出 Folio"
    };
    let quit_item = MenuItem::with_id(app, MENU_FORCE_QUIT_ID, quit_label, true, None::<&str>)?;
    Menu::with_items(app, &[&show_item, &status_item, &sep, &quit_item])
}

pub fn ensure_tray_icon(app: &AppHandle, active_titles: &[String]) {
    let tooltip = format_tray_tooltip(active_titles);
    if let Some(existing) = app.tray_by_id(TRAY_ID) {
        let _ = existing.set_tooltip(Some(&tooltip));
        if let Ok(menu) = build_tray_menu(app, active_titles.len()) {
            let _ = existing.set_menu(Some(menu));
        }
        return;
    }

    let Ok(menu) = build_tray_menu(app, active_titles.len()) else {
        return;
    };

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(&tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW_ID => restore_main_window(app),
            MENU_FORCE_QUIT_ID => force_quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                restore_main_window(tray.app_handle());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _ = builder.build(app);
}

/// Refreshes tray tooltip & menu when a background summary task starts, progresses, or completes.
pub fn refresh_tray_status(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let entries = active_dispatch_entries(app);
    let titles: Vec<String> = entries.into_iter().map(|(_, t)| t).collect();
    let tooltip = format_tray_tooltip(&titles);
    let _ = tray.set_tooltip(Some(&tooltip));
    if let Ok(menu) = build_tray_menu(app, titles.len()) {
        let _ = tray.set_menu(Some(menu));
    }
}

/// If any AI summary task is currently running, hides the main window into the system tray
/// instead of terminating the app, and shows a brief Savor background notice.
/// Returns `true` if close was intercepted and deferred to tray.
pub fn hide_main_window_to_tray(app: &AppHandle) -> bool {
    let entries = active_dispatch_entries(app);
    if entries.is_empty() {
        return false;
    }

    let titles: Vec<String> = entries.iter().map(|(_, t)| t.clone()).collect();
    ensure_tray_icon(app, &titles);

    if let Some(state) = app.try_state::<TrayRuntimeState>() {
        state.hidden_to_tray.store(true, Ordering::SeqCst);
    }

    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }

    let first_book_id = if entries.len() == 1 {
        entries[0].0.clone()
    } else {
        String::new()
    };
    let book_label = format_background_notice_book_label(&titles);
    let active_count = entries.len();
    show_summary_desktop_notice_if_background(
        app,
        SummaryDesktopNoticeRequest {
            book_id: first_book_id,
            book_title: book_label,
            scope_label: format!("后台托盘运行中（{active_count} 个任务）"),
            detail: "总结任务将继续在后台执行并逐批实时入库，完成后提醒你；点击托盘图标可随时恢复窗口。".into(),
            outcome: SummaryNoticeOutcome::Background,
        },
    );

    true
}

/// Restores and focuses the main window, and removes the temporary background tray icon.
pub fn restore_main_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<TrayRuntimeState>() {
        state.hidden_to_tray.store(false, Ordering::SeqCst);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let _ = app.remove_tray_by_id(TRAY_ID);
}

/// Forcefully quits Folio from the tray menu, cancelling active tasks and salvaging any
/// completed batch files already written on disk before exiting.
pub fn force_quit_app(app: &AppHandle) {
    if let Some(state) = app.try_state::<TrayRuntimeState>() {
        state.force_quit_requested.store(true, Ordering::SeqCst);
        state.hidden_to_tray.store(false, Ordering::SeqCst);
    }

    let drained_task_ids: Vec<String> = if let Some(ai) = app.try_state::<AiRuntimeState>() {
        if let Ok(mut active) = ai.active_dispatches.lock() {
            active
                .drain()
                .map(|(task_id, entry)| {
                    let _ = entry.cancel_tx.send(true);
                    task_id
                })
                .collect()
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    if !drained_task_ids.is_empty() {
        if let Some(db) = app.try_state::<DbState>() {
            if let Ok(mut conn) = db.conn.lock() {
                for task_id in drained_task_ids {
                    if let Ok(Some(existing)) = load_summary_task(&conn, &task_id) {
                        let _ = recover_workspace_results_for_task(&mut conn, &db.data_dir, &existing);
                        if let Ok(Some(mut fresh)) = load_summary_task(&conn, &task_id) {
                            let total = fresh.batches.len();
                            let ready = fresh.batches.iter().filter(|b| b.status == "ready").count();
                            let remaining = total.saturating_sub(ready);
                            if remaining == 0 {
                                fresh.status = "ready".into();
                                fresh.error = None;
                            } else {
                                fresh.status = "interrupted".into();
                                fresh.error = Some(if ready > 0 {
                                    format!(
                                        "上次总结任务因手动强制退出而中断，已保留入库 {ready}/{total} 批，剩余 {remaining} 批可继续生成"
                                    )
                                } else {
                                    "上次总结任务因手动强制退出而中断，请重新发起生成".into()
                                });
                            }
                            fresh.updated_at = chrono::Utc::now().to_rfc3339();
                            let _ = upsert_summary_task(&conn, &fresh);
                        }
                    }
                }
            }
        }
    }

    let _ = app.remove_tray_by_id(TRAY_ID);
    app.exit(0);
}
