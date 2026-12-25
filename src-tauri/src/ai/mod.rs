//! AI engine host:
//! - Antigravity standard `agy.exe acp` client (manual user trigger only; never reads credentials or runs headless modes)
//! - Codex App Server single-conversation dispatch & chat client
//! - Gemini Web Task ZIP export, prompt copy, and download folder auto-import watcher
//! Owned by Phase 2 Swarm worker `ai-engine`.

pub mod agy_acp;
pub mod chat;
pub mod codex_app;
pub mod commands;
pub mod desktop_notice;
pub mod dispatch;
pub mod markdown_summary;
pub mod redact;
pub mod regenerate;
pub mod validator;
pub mod watcher;
pub mod web_zip;
pub mod workspace;

#[cfg(test)]
mod tests;

use crate::ai::watcher::{load_watch_dir_config, start_watch_dir, WatchHandle};
use crate::contracts::AiModelOption;
use crate::db::DbState;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Manager};
use tokio::sync::watch;

pub use commands::{
    ai_models_list, ai_providers_status, chat_message_send, chat_messages_list,
    chat_session_create, chat_sessions_list, chat_turn_cancel, summary_dispatch_cancel,
    summary_dispatch_start, summary_get_dispatch_prefs, summary_get_watch_dir,
    summary_import_web_zip, summary_item_regenerate, summary_item_regenerate_cancel,
    summary_item_restore, summary_set_dispatch_prefs, summary_set_watch_dir, summary_tasks_list,
    system_reveal_path,
};

pub struct ActiveDispatchEntry {
    pub book_id: String,
    pub book_title: String,
    pub task_id: String,
    pub cancel_tx: watch::Sender<bool>,
}

/// Managed Tauri runtime state tracking active AI summary dispatches, active chat turns,
/// short-lived model list cache, and the `notify` download folder watcher handle.
#[derive(Default)]
pub struct AiRuntimeState {
    pub active_dispatches: Arc<Mutex<HashMap<String, ActiveDispatchEntry>>>,
    pub active_chats: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    pub active_rewrites: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    pub watcher: Mutex<Option<WatchHandle>>,
    pub model_cache: tokio::sync::Mutex<HashMap<String, (Instant, Vec<AiModelOption>)>>,
    antigravity_model_fetch_lock: Arc<tokio::sync::Mutex<()>>,
    codex_model_fetch_lock: Arc<tokio::sync::Mutex<()>>,
}

impl AiRuntimeState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn model_fetch_lock(&self, provider: &str) -> Arc<tokio::sync::Mutex<()>> {
        if provider == "antigravity" {
            Arc::clone(&self.antigravity_model_fetch_lock)
        } else {
            Arc::clone(&self.codex_model_fetch_lock)
        }
    }
}

/// Restores the saved download-folder watcher on application startup if enabled and directory exists.
/// Safe to call from `tauri::Builder::setup` after `DbState` and `AiRuntimeState` are managed.
pub fn init_watcher_on_startup(app: AppHandle, data_dir: PathBuf) {
    let cfg = if let Some(db) = app.try_state::<DbState>() {
        match db.conn.lock() {
            Ok(conn) => load_watch_dir_config(&conn),
            Err(_) => return,
        }
    } else {
        let db_path = data_dir.join("folio.db");
        match rusqlite::Connection::open(&db_path) {
            Ok(conn) => load_watch_dir_config(&conn),
            Err(_) => return,
        }
    };

    if !cfg.enabled || cfg.dir_path.trim().is_empty() || !Path::new(&cfg.dir_path).is_dir() {
        return;
    }

    if let Ok(handle) = start_watch_dir(app.clone(), data_dir, &cfg.dir_path) {
        if let Some(ai) = app.try_state::<AiRuntimeState>() {
            if let Ok(mut guard) = ai.watcher.lock() {
                *guard = Some(handle);
            }
        } else {
            let ai = AiRuntimeState::new();
            if let Ok(mut guard) = ai.watcher.lock() {
                *guard = Some(handle);
            }
            app.manage(ai);
        }
    }
}
