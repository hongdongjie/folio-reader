pub mod ai;
pub mod cli;
pub mod contracts;
pub mod db;
pub mod epub;
pub mod markdown;
pub mod migration;
pub mod sync;
pub mod tray;

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Listener, Manager, WindowEvent};

use ai::AiRuntimeState;
use db::DbState;
use sync::SyncBridgeState;
use tray::TrayRuntimeState;

pub struct PendingExternalFiles {
    paths: Mutex<Vec<String>>,
}

impl PendingExternalFiles {
    pub fn new(initial: Vec<String>) -> Self {
        Self {
            paths: Mutex::new(initial),
        }
    }

    pub fn push_all(&self, incoming: Vec<String>) {
        if incoming.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.paths.lock() {
            for p in incoming {
                if !guard.contains(&p) {
                    guard.push(p);
                }
            }
        }
    }

    pub fn take_all(&self) -> Vec<String> {
        self.paths
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default()
    }
}

pub fn normalize_epub_arg(raw: &str, base_dir: Option<&Path>) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return None;
    }

    let candidate: PathBuf = if trimmed.starts_with("file://") {
        url::Url::parse(trimmed)
            .ok()
            .and_then(|u| u.to_file_path().ok())?
    } else {
        let p = PathBuf::from(trimmed);
        if p.is_absolute() {
            p
        } else if let Some(cwd) = base_dir {
            cwd.join(p)
        } else {
            p
        }
    };

    let is_supported = candidate
        .extension()
        .and_then(OsStr::to_str)
        .map(|ext| {
            ext.eq_ignore_ascii_case("epub")
                || ext.eq_ignore_ascii_case("md")
                || ext.eq_ignore_ascii_case("markdown")
        })
        .unwrap_or(false);

    if is_supported && candidate.is_file() {
        let resolved = std::fs::canonicalize(&candidate).unwrap_or(candidate);
        let text = resolved.to_string_lossy().to_string();
        // Strip Windows verbatim prefix `\\?\` when present so paths stay clean in UI/SQLite.
        let clean = text
            .strip_prefix(r"\\?\")
            .unwrap_or(&text)
            .to_string();
        Some(clean)
    } else {
        None
    }
}

pub fn collect_epub_args<I, S>(args: I, base_dir: Option<&Path>) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut found = Vec::new();
    for arg in args {
        if let Some(p) = normalize_epub_arg(arg.as_ref(), base_dir) {
            if !found.contains(&p) {
                found.push(p);
            }
        }
    }
    found
}

pub struct PendingExternalBookOpens {
    book_ids: Mutex<Vec<String>>,
}

impl PendingExternalBookOpens {
    pub fn new(initial: Vec<String>) -> Self {
        Self {
            book_ids: Mutex::new(initial),
        }
    }

    pub fn push_all(&self, incoming: Vec<String>) {
        if incoming.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.book_ids.lock() {
            for id in incoming {
                if !guard.contains(&id) {
                    guard.push(id);
                }
            }
        }
    }

    pub fn take_all(&self) -> Vec<String> {
        self.book_ids
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalLaunchAction {
    SilentLibraryRefresh { book_id: Option<String> },
    OpenBookIds { book_ids: Vec<String> },
    OpenFiles { paths: Vec<String> },
    FocusOnly,
}

pub fn classify_external_launch_args<I, S>(args: I, base_dir: Option<&Path>) -> ExternalLaunchAction
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let items: Vec<String> = args
        .into_iter()
        .map(|s| s.as_ref().trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let mut is_silent_refresh = false;
    let mut refresh_book_id: Option<String> = None;
    let mut open_book_ids: Vec<String> = Vec::new();

    let mut i = 0;
    while i < items.len() {
        let arg = items[i].as_str();
        if arg == cli::FLAG_NOTIFY_LIBRARY_CHANGED {
            is_silent_refresh = true;
        } else if arg == cli::FLAG_BOOK_ID {
            if let Some(next) = items.get(i + 1) {
                let id = next.trim();
                if !id.is_empty() && !id.starts_with('-') {
                    refresh_book_id = Some(id.to_string());
                    i += 1;
                }
            }
        } else if arg == cli::FLAG_OPEN_BOOK_ID {
            if let Some(next) = items.get(i + 1) {
                let id = next.trim();
                if !id.is_empty() && !id.starts_with('-') {
                    if !open_book_ids.iter().any(|existing| existing == id) {
                        open_book_ids.push(id.to_string());
                    }
                    i += 1;
                }
            }
        }
        i += 1;
    }

    if is_silent_refresh {
        return ExternalLaunchAction::SilentLibraryRefresh {
            book_id: refresh_book_id,
        };
    }

    if !open_book_ids.is_empty() {
        return ExternalLaunchAction::OpenBookIds {
            book_ids: open_book_ids,
        };
    }

    let paths = collect_epub_args(items.iter().map(String::as_str), base_dir);
    if !paths.is_empty() {
        return ExternalLaunchAction::OpenFiles { paths };
    }

    ExternalLaunchAction::FocusOnly
}

#[tauri::command]
fn app_take_pending_epub_files(state: tauri::State<'_, PendingExternalFiles>) -> Vec<String> {
    state.take_all()
}

#[tauri::command]
fn app_take_pending_open_books(state: tauri::State<'_, PendingExternalBookOpens>) -> Vec<String> {
    state.take_all()
}

fn classify_mobile_sync_command(cmd: &str) -> Option<bool> {
    match cmd {
        // Immediate sync after manual Web ZIP summary import
        "summary_import_web_zip" => Some(true),
        // 15s debounced sync after reading progress, summary anchor, note rewrite, highlight, or shelf meta mutation
        "books_import_epub"
        | "books_import_file"
        | "books_update_meta"
        | "books_delete"
        | "highlights_create"
        | "highlights_delete"
        | "summary_item_regenerate"
        | "summary_item_restore"
        | "summary_item_update_body" => Some(false),
        _ => None,
    }
}

fn wrap_invoke_handler<R, F>(
    handler: F,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
where
    R: tauri::Runtime,
    F: Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        let trigger_kind = classify_mobile_sync_command(invoke.message.command());
        let app_handle = trigger_kind.map(|_| invoke.message.webview().app_handle().clone());
        let handled = handler(invoke);
        if handled {
            if let (Some(immediate), Some(app)) = (trigger_kind, app_handle) {
                if let Some(sync_state) = app.try_state::<SyncBridgeState>() {
                    if immediate {
                        sync_state.notify_summary_completed();
                    } else {
                        sync_state.notify_local_change();
                    }
                }
            }
        }
        handled
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_action = classify_external_launch_args(
        std::env::args().skip(1),
        std::env::current_dir().ok().as_deref(),
    );
    let is_silent_notify = matches!(
        initial_action,
        ExternalLaunchAction::SilentLibraryRefresh { .. }
    );
    let (initial_epubs, initial_book_ids) = match initial_action {
        ExternalLaunchAction::OpenFiles { paths } => (paths, Vec::new()),
        ExternalLaunchAction::OpenBookIds { book_ids } => (Vec::new(), book_ids),
        ExternalLaunchAction::SilentLibraryRefresh { .. } | ExternalLaunchAction::FocusOnly => {
            (Vec::new(), Vec::new())
        }
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let base = if cwd.is_empty() {
                None
            } else {
                Some(Path::new(&cwd))
            };
            match classify_external_launch_args(argv.iter().skip(1), base) {
                ExternalLaunchAction::SilentLibraryRefresh { book_id } => {
                    if let Some(sync_state) = app.try_state::<SyncBridgeState>() {
                        sync_state.notify_local_change();
                    }
                    let _ = app.emit(
                        "folio://library-changed",
                        serde_json::json!({ "bookId": book_id, "source": "cli" }),
                    );
                }
                ExternalLaunchAction::OpenBookIds { book_ids } => {
                    tray::restore_main_window(app);
                    if let Some(sync_state) = app.try_state::<SyncBridgeState>() {
                        sync_state.notify_local_change();
                    }
                    let _ = app.emit(
                        "folio://library-changed",
                        serde_json::json!({ "bookId": book_ids.first(), "source": "cli" }),
                    );
                    if let Some(pending) = app.try_state::<PendingExternalBookOpens>() {
                        pending.push_all(book_ids.clone());
                    }
                    let _ = app.emit(
                        "folio://open-external-book",
                        serde_json::json!({ "bookIds": book_ids }),
                    );
                }
                ExternalLaunchAction::OpenFiles { paths } => {
                    tray::restore_main_window(app);
                    if let Some(pending) = app.try_state::<PendingExternalFiles>() {
                        pending.push_all(paths.clone());
                    }
                    let _ = app.emit(
                        "folio://open-external-epub",
                        serde_json::json!({ "paths": paths }),
                    );
                }
                ExternalLaunchAction::FocusOnly => {
                    tray::restore_main_window(app);
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if !tray::is_force_quit_requested(app) && tray::hide_main_window_to_tray(app) {
                    api.prevent_close();
                }
            }
            if let WindowEvent::Focused(true) = event {
                if let Some(sync_state) = window.app_handle().try_state::<SyncBridgeState>() {
                    sync_state.notify_window_focused();
                }
            }
        })
        .setup(move |app| {
            if is_silent_notify {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
                app.handle().exit(0);
                return Ok(());
            }

            let data_dir = match std::env::var_os("FOLIO_DATA_DIR") {
                Some(raw) if !raw.is_empty() => PathBuf::from(raw),
                _ => app
                    .path()
                    .app_data_dir()
                    .map_err(|e| format!("无法获取应用数据目录: {e}"))?,
            };
            let db_state = DbState::open(&data_dir.join("folio.db"))?;
            if let Some(gui_guard) = cli::acquire_gui_instance_guard(&data_dir) {
                app.manage(gui_guard);
            }
            if let Ok(mut conn) = db_state.conn.lock() {
                let _ = ai::workspace::reconcile_interrupted_tasks_with_recovery(
                    &mut conn,
                    &db_state.data_dir,
                );
            }
            app.manage(db_state);
            app.manage(AiRuntimeState::new());
            app.manage(SyncBridgeState::new());
            app.manage(TrayRuntimeState::new());
            app.manage(PendingExternalFiles::new(initial_epubs));
            app.manage(PendingExternalBookOpens::new(initial_book_ids));
            ai::init_watcher_on_startup(app.handle().clone(), data_dir);

            let app_for_dispatch = app.handle().clone();
            app.listen("folio://dispatch-progress", move |event| {
                if let Ok(payload) =
                    serde_json::from_str::<contracts::DispatchProgressEvent>(event.payload())
                {
                    if payload.phase == "completed"
                        || (payload.phase == "partial" && !payload.imported_batch_ids.is_empty())
                    {
                        if let Some(sync_state) = app_for_dispatch.try_state::<SyncBridgeState>() {
                            sync_state.notify_summary_completed();
                        }
                    }
                }
            });

            let app_for_zip = app.handle().clone();
            app.listen("folio://web-zip-auto-imported", move |event| {
                if let Ok(payload) =
                    serde_json::from_str::<contracts::WebZipAutoImportedEvent>(event.payload())
                {
                    if !payload.imported_batch_ids.is_empty() {
                        if let Some(sync_state) = app_for_zip.try_state::<SyncBridgeState>() {
                            sync_state.notify_summary_completed();
                        }
                    }
                }
            });

            let app_for_chat = app.handle().clone();
            app.listen("folio://chat-delta", move |event| {
                if let Ok(payload) =
                    serde_json::from_str::<contracts::ChatDeltaEvent>(event.payload())
                {
                    if payload.done {
                        if let Some(sync_state) = app_for_chat.try_state::<SyncBridgeState>() {
                            sync_state.notify_local_change();
                        }
                    }
                }
            });

            sync::start_auto_sync_scheduler(app.handle().clone());
            Ok(())
        })
        .invoke_handler(wrap_invoke_handler(tauri::generate_handler![
            // App Lifecycle & External EPUB Launch
            app_take_pending_epub_files,
            app_take_pending_open_books,
            // Library & Documents (EPUB / Markdown)
            db::books::books_list,
            db::books::books_get,
            db::books::books_import_epub,
            db::books::books_import_file,
            db::books::books_update_meta,
            db::books::books_delete,
            db::books::books_read_epub_bytes,
            db::books::books_read_cover_data_url,
            db::books::books_read_epub_image_data_url,
            // Chapters & Unified SourceBlock Index
            db::index_search::book_chapters_list,
            db::index_search::book_ensure_index,
            db::index_search::book_figures_list,
            db::index_search::book_source_order,
            db::index_search::book_peek_citation,
            db::index_search::book_search,
            // Summaries & 3-Channel Dispatch
            db::index_search::summary_items_list,
            ai::commands::summary_tasks_list,
            ai::commands::summary_dispatch_start,
            ai::commands::summary_dispatch_cancel,
            ai::commands::summary_import_web_zip,
            ai::commands::summary_get_watch_dir,
            ai::commands::summary_set_watch_dir,
            ai::commands::summary_get_dispatch_prefs,
            ai::commands::summary_set_dispatch_prefs,
            ai::commands::summary_get_rewrite_prefs,
            ai::commands::summary_set_rewrite_prefs,
            ai::commands::summary_item_regenerate,
            ai::commands::summary_item_regenerate_cancel,
            ai::commands::summary_item_restore,
            ai::commands::summary_item_update_body,
            ai::commands::system_reveal_path,
            // Unified AI Chat
            ai::commands::ai_providers_status,
            ai::commands::ai_models_list,
            ai::commands::chat_sessions_list,
            ai::commands::chat_session_create,
            ai::commands::chat_messages_list,
            ai::commands::chat_message_send,
            ai::commands::chat_turn_cancel,
            ai::commands::chat_read_attachment_data_url,
            // Lightweight EPUB Highlights
            db::highlights::highlights_list,
            db::highlights::highlights_create,
            db::highlights::highlights_delete,
            // Settings, SiYuan, Mobile Sync & Koodo Read-Only Migration
            db::settings::db_settings_get_typography,
            db::settings::settings_set_typography,
            sync::siyuan_status,
            sync::siyuan_configure,
            sync::siyuan_send_card,
            sync::siyuan_prepare_card_markdown,
            sync::siyuan_notify_card_copied,
            sync::siyuan_open_block,
            sync::mobile_sync_status,
            sync::mobile_sync_get_config,
            sync::mobile_sync_configure,
            sync::mobile_sync_trigger,
            migration::migration_koodo_preview,
            migration::migration_koodo_run,
        ]))
        .run(tauri::generate_context!())
        .expect("启动 Folio 失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_epub_args_filters_flags_and_non_epub_files() {
        let dir = std::env::temp_dir().join(format!("folio_arg_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let epub = dir.join("sample.EPUB");
        let md = dir.join("paper.md");
        let markdown = dir.join("notes.MARKDOWN");
        let txt = dir.join("note.txt");
        std::fs::write(&epub, b"dummy").unwrap();
        std::fs::write(&md, b"# title").unwrap();
        std::fs::write(&markdown, b"# title").unwrap();
        std::fs::write(&txt, b"dummy").unwrap();

        let args = vec![
            "--flag".to_string(),
            txt.to_string_lossy().to_string(),
            epub.to_string_lossy().to_string(),
            epub.to_string_lossy().to_string(),
            md.to_string_lossy().to_string(),
            markdown.to_string_lossy().to_string(),
            dir.join("missing.epub").to_string_lossy().to_string(),
        ];

        let collected = collect_epub_args(args, Some(&dir));
        assert_eq!(collected.len(), 3);
        assert!(collected[0].to_ascii_lowercase().ends_with("sample.epub"));
        assert!(collected[1].to_ascii_lowercase().ends_with("paper.md"));
        assert!(collected[2].to_ascii_lowercase().ends_with("notes.markdown"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn classify_external_launch_args_handles_silent_refresh_and_open_book_id() {
        let silent = classify_external_launch_args(
            ["--notify-library-changed", "--book-id", "book_123"],
            None,
        );
        assert_eq!(
            silent,
            ExternalLaunchAction::SilentLibraryRefresh {
                book_id: Some("book_123".to_string()),
            }
        );

        let open = classify_external_launch_args(["--open-book-id", "book_456"], None);
        assert_eq!(
            open,
            ExternalLaunchAction::OpenBookIds {
                book_ids: vec!["book_456".to_string()],
            }
        );

        let focus = classify_external_launch_args(Vec::<String>::new(), None);
        assert_eq!(focus, ExternalLaunchAction::FocusOnly);
    }
}
