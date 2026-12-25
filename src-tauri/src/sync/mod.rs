//! External sync bridges:
//! - SiYuan Notes HTTP integration + copy auto-backfill
//! - Nutstore WebDAV mobile card sync (Windows DPAPI credentials + Android MobileSnapshot v1/v2 compatibility)
//! Owned by Phase 2 Swarm worker `sync-bridge`.

pub mod dpapi;
pub mod mobile;
pub mod s3;
pub mod siyuan;
pub mod webdav;

#[cfg(test)]
mod tests;

use crate::contracts::{
    MobileSyncConfigView, MobileSyncStatus, PrepareSiYuanCardResult, SendSiYuanCardResult,
    SiYuanStatus,
};
use crate::db::DbState;
use siyuan::BackfillManager;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::sync::Mutex as AsyncMutex;

pub const EVENT_MOBILE_SYNC_STATUS: &str = "folio://mobile-sync-status";
pub const EVENT_SIYUAN_BACKFILL: &str = "folio://siyuan-backfill";

/// Managed Tauri state for external sync bridges:
/// - live `MobileSyncStatus` cache
/// - in-flight mobile sync guard (`sync_lock`)
/// - desktop auto-sync signal channel & 401/403 auth circuit breaker
/// - copy-triggered SiYuan auto-backfill task manager
pub struct SyncBridgeState {
    mobile_status: Mutex<MobileSyncStatus>,
    pub(crate) sync_lock: AsyncMutex<()>,
    pub(crate) backfill: Arc<BackfillManager>,
    auto_sync_tx: UnboundedSender<mobile::AutoSyncSignal>,
    auto_sync_rx: Mutex<Option<UnboundedReceiver<mobile::AutoSyncSignal>>>,
    auto_sync_auth_paused: Arc<AtomicBool>,
}

impl Default for SyncBridgeState {
    fn default() -> Self {
        Self::new()
    }
}

impl SyncBridgeState {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        Self {
            mobile_status: Mutex::new(MobileSyncStatus::default()),
            sync_lock: AsyncMutex::new(()),
            backfill: Arc::new(BackfillManager::new()),
            auto_sync_tx: tx,
            auto_sync_rx: Mutex::new(Some(rx)),
            auto_sync_auth_paused: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn get_mobile_status(&self) -> MobileSyncStatus {
        self.mobile_status
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn set_mobile_status(&self, status: MobileSyncStatus) {
        if let Ok(mut guard) = self.mobile_status.lock() {
            *guard = status;
        }
    }

    pub fn backfill_manager(&self) -> Arc<BackfillManager> {
        Arc::clone(&self.backfill)
    }

    /// Triggers an immediate incremental mobile sync (e.g. after chapter summaries commit to SQLite).
    pub fn notify_summary_completed(&self) {
        let _ = self.auto_sync_tx.send(mobile::AutoSyncSignal::Immediate);
    }

    /// Schedules a 15-second debounced mobile sync (reading progress, summary anchor,
    /// highlights, group/completed metadata, SiYuan binding, or desktop chat updates).
    pub fn notify_local_change(&self) {
        let _ = self
            .auto_sync_tx
            .send(mobile::AutoSyncSignal::DebouncedChange);
    }

    /// Triggers a cooldown-protected incremental sync when the main desktop window regains focus.
    pub fn notify_window_focused(&self) {
        let _ = self.auto_sync_tx.send(mobile::AutoSyncSignal::WindowFocus);
    }

    /// Pauses automatic periodic/debounced retries after HTTP 401/403 authorization failure.
    pub fn pause_auto_sync_for_auth(&self) {
        self.auto_sync_auth_paused.store(true, Ordering::SeqCst);
        let _ = self
            .auto_sync_tx
            .send(mobile::AutoSyncSignal::PauseForAuthError);
    }

    /// Clears authorization pause and resumes automatic periodic retries after successful reconfiguration.
    pub fn resume_auto_sync_after_auth(&self) {
        let was_paused = self.auto_sync_auth_paused.swap(false, Ordering::SeqCst);
        if was_paused {
            let _ = self
                .auto_sync_tx
                .send(mobile::AutoSyncSignal::ResumeFromAuthPause);
        }
    }

    pub fn is_auto_sync_auth_paused(&self) -> bool {
        self.auto_sync_auth_paused.load(Ordering::SeqCst)
    }

    pub(crate) fn take_auto_sync_receiver(
        &self,
    ) -> Option<UnboundedReceiver<mobile::AutoSyncSignal>> {
        self.auto_sync_rx.lock().ok().and_then(|mut g| g.take())
    }

    pub(crate) fn auth_paused_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.auto_sync_auth_paused)
    }
}

/// Starts the background desktop mobile auto-sync scheduler once during Tauri setup.
pub fn start_auto_sync_scheduler(app: AppHandle) {
    let sync_state = app.state::<SyncBridgeState>();
    let Some(rx) = sync_state.take_auto_sync_receiver() else {
        return;
    };
    let auth_paused = sync_state.auth_paused_flag();

    tauri::async_runtime::spawn(async move {
        mobile::run_auto_sync_loop(rx, auth_paused, mobile::AutoSyncTimings::default(), |_reason| {
            let app_handle = app.clone();
            async move {
                let db = app_handle.state::<DbState>();
                let sync = app_handle.state::<SyncBridgeState>();
                mobile::run_auto_sync_once(&db, &sync, |status| {
                    let _ = app_handle.emit(EVENT_MOBILE_SYNC_STATUS, status);
                })
                .await
            }
        })
        .await;
    });
}

// =============================================================================
// Exported Tauri IPC Commands (1:1 parity with src/contracts/ipc.ts)
// =============================================================================

#[tauri::command]
pub async fn siyuan_status(db: State<'_, DbState>) -> Result<SiYuanStatus, String> {
    siyuan::get_siyuan_status(&db).await
}

#[tauri::command]
pub async fn siyuan_configure(
    db: State<'_, DbState>,
    server_url: String,
    token: String,
    auto_backfill_on_copy: bool,
) -> Result<SiYuanStatus, String> {
    siyuan::configure_siyuan(&db, server_url, token, auto_backfill_on_copy).await
}

#[tauri::command]
pub async fn siyuan_send_card(
    db: State<'_, DbState>,
    sync: State<'_, SyncBridgeState>,
    book_id: String,
    title: String,
    body: String,
    topic_label: String,
    level: Option<u8>,
    target_doc_id: Option<String>,
    force_create_new: Option<bool>,
) -> Result<SendSiYuanCardResult, String> {
    let result = siyuan::send_card_to_siyuan(
        &db,
        &book_id,
        &title,
        &body,
        &topic_label,
        level,
        target_doc_id.as_deref(),
        force_create_new.unwrap_or(false),
    )
    .await;
    if let Ok(ref res) = result {
        if res.status != "ambiguous" {
            sync.notify_local_change();
        }
    }
    result
}

#[tauri::command]
pub async fn siyuan_prepare_card_markdown(
    db: State<'_, DbState>,
    book_id: String,
    title: String,
    body: String,
    level: u8,
) -> Result<PrepareSiYuanCardResult, String> {
    siyuan::prepare_card_markdown_for_copy(&db, &book_id, &title, &body, level).await
}

#[tauri::command]
pub async fn siyuan_notify_card_copied(
    app: AppHandle,
    db: State<'_, DbState>,
    sync: State<'_, SyncBridgeState>,
    book_id: String,
    title: String,
    body: String,
    topic_label: String,
) -> Result<(), String> {
    let app_for_emit = app.clone();
    let emitter = Arc::new(move |event: crate::contracts::SiYuanBackfillEvent| {
        if event.status == "matched" {
            if let Some(sync_state) = app_for_emit.try_state::<SyncBridgeState>() {
                sync_state.notify_local_change();
            }
        }
        let _ = app_for_emit.emit(EVENT_SIYUAN_BACKFILL, &event);
    });
    let app_for_reload = app.clone();
    let book_id_for_reload = book_id.clone();
    let reload_binding: siyuan::BindingReloadFn = Arc::new(move || {
        let db_state = app_for_reload.try_state::<DbState>()?;
        siyuan::load_book_siyuan_state(&db_state, &book_id_for_reload)
            .ok()
            .and_then(|s| s.binding)
    });
    let app_for_save = app;
    let book_id_for_save = book_id.clone();
    let save_binding: siyuan::BindingSaveFn = Arc::new(move |binding| {
        let Some(db_state) = app_for_save.try_state::<DbState>() else {
            return;
        };
        let mut state = siyuan::load_book_siyuan_state(&db_state, &book_id_for_save)
            .unwrap_or_default();
        state.binding = Some(binding.clone());
        let _ = siyuan::save_book_siyuan_state(&db_state, &book_id_for_save, &state);
        if let Some(sync_state) = app_for_save.try_state::<SyncBridgeState>() {
            sync_state.notify_local_change();
        }
    });
    siyuan::notify_card_copied_with_hooks(
        &db,
        &sync.backfill,
        book_id,
        title,
        body,
        topic_label,
        emitter,
        Some(reload_binding),
        Some(save_binding),
    )
}

#[tauri::command]
pub fn siyuan_open_block(app: AppHandle, block_id: String) -> Result<(), String> {
    let uri = siyuan::build_siyuan_block_uri(&block_id)?;
    app.opener()
        .open_url(uri, None::<&str>)
        .map_err(|e| format!("无法打开思源笔记：{e}"))
}

#[tauri::command]
pub fn mobile_sync_status(
    db: State<'_, DbState>,
    sync: State<'_, SyncBridgeState>,
) -> Result<MobileSyncStatus, String> {
    mobile::get_mobile_sync_status(&db, &sync)
}

#[tauri::command]
pub fn mobile_sync_get_config(db: State<'_, DbState>) -> Result<MobileSyncConfigView, String> {
    mobile::get_mobile_sync_config(&db)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mobile_sync_configure(
    app: AppHandle,
    db: State<'_, DbState>,
    sync: State<'_, SyncBridgeState>,
    provider: Option<String>,
    username: Option<String>,
    password: Option<String>,
    enabled: bool,
    s3_endpoint: Option<String>,
    s3_region: Option<String>,
    s3_bucket: Option<String>,
    s3_prefix: Option<String>,
    s3_access_key_id: Option<String>,
    s3_secret_access_key: Option<String>,
) -> Result<MobileSyncStatus, String> {
    mobile::configure_mobile_sync_unified(
        &db,
        &sync,
        mobile::MobileSyncConfigureInput {
            provider: provider.unwrap_or_else(|| "webdav".to_string()),
            username: username.unwrap_or_default(),
            password,
            enabled,
            s3_endpoint: s3_endpoint.unwrap_or_default(),
            s3_region: s3_region.unwrap_or_default(),
            s3_bucket: s3_bucket.unwrap_or_default(),
            s3_prefix: s3_prefix.unwrap_or_default(),
            s3_access_key_id: s3_access_key_id.unwrap_or_default(),
            s3_secret_access_key,
        },
        |status| {
            let _ = app.emit(EVENT_MOBILE_SYNC_STATUS, status);
        },
    )
    .await
}

#[tauri::command]
pub async fn mobile_sync_trigger(
    app: AppHandle,
    db: State<'_, DbState>,
    sync: State<'_, SyncBridgeState>,
    book_id: Option<String>,
) -> Result<MobileSyncStatus, String> {
    mobile::trigger_mobile_sync(&db, &sync, book_id, |status| {
        let _ = app.emit(EVENT_MOBILE_SYNC_STATUS, status);
    })
    .await
}
