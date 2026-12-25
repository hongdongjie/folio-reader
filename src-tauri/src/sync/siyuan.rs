//! SiYuan Notes HTTP integration and copy-triggered auto-backfill.
//!
//! Features:
//! - DPAPI-protected API token storage (`secrets/siyuan_token.dpapi`), never plaintext
//! - Strict HTTP/HTTPS serverUrl validation + request timeouts + token redaction
//! - Single-card send (`created` / `appended` / `duplicate` / `ambiguous`)
//! - H5/H6 heading markdown formatting with conservative paragraph breaks
//! - Per-book `siyuan_bindings` persistence (database linking + topic doc memory)
//! - Copy-triggered auto-backfill watcher emitting `folio://siyuan-backfill`

use crate::contracts::{
    PrepareSiYuanCardResult, SendSiYuanCardResult, SiYuanBackfillEvent, SiYuanCandidate,
    SiYuanStatus,
};
use crate::db::DbState;
use crate::epub::figures::{decode_folio_epub_url, FOLIO_EPUB_SCHEME};
use crate::epub::opf::infer_image_ext_and_mime;
use crate::epub::zip_safe::{read_zip_entry_bytes, validate_zip_entry_name};
use crate::sync::dpapi::{
    has_dpapi_secret, load_dpapi_secret, redact_secrets, save_dpapi_secret,
};
use chrono::{Local, Utc};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use reqwest::Client;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::AbortHandle;
use url::Url;
use zip::ZipArchive;

pub type BindingReloadFn = Arc<dyn Fn() -> Option<SiYuanBookBinding> + Send + Sync>;
pub type BindingSaveFn = Arc<dyn Fn(&SiYuanBookBinding) + Send + Sync>;
pub type ClipboardSeqFn = Arc<dyn Fn() -> Option<u32> + Send + Sync>;

fn book_db_init_lock() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

pub const DEFAULT_SIYUAN_SERVER_URL: &str = "http://127.0.0.1:6806";
pub const SIYUAN_CONFIG_KEY: &str = "siyuan_config";
pub const SIYUAN_TOKEN_SECRET_NAME: &str = "siyuan_token";

const REQUEST_TIMEOUT_SECS: u64 = 8;
const UPLOAD_TIMEOUT_SECS: u64 = 25;
pub const MAX_SIYUAN_ASSET_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONCURRENT_WATCHES: usize = 10;
const MAX_CLAIMED_BLOCK_IDS: usize = 500;
const BACKFILL_MAX_CONSECUTIVE_ERRORS: usize = 6;
pub const DEFAULT_BACKFILL_POLL_INTERVAL: Duration = Duration::from_secs(2);
pub const DEFAULT_BACKFILL_TIMEOUT: Duration = Duration::from_secs(600);
pub const DEFAULT_CLIPBOARD_CHANGE_GRACE: Duration = Duration::from_secs(6);

/// Reads the OS clipboard sequence number without locking or inspecting clipboard contents.
#[cfg(windows)]
pub fn current_clipboard_sequence() -> Option<u32> {
    use windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber;
    // SAFETY: Win32 `GetClipboardSequenceNumber` takes no arguments and returns 0 if unavailable.
    let seq = unsafe { GetClipboardSequenceNumber() };
    (seq != 0).then_some(seq)
}

#[cfg(not(windows))]
pub fn current_clipboard_sequence() -> Option<u32> {
    None
}

/// Computes the next backfill poll interval using tiered backoff for production watches:
/// - During the clipboard-change grace window (or sub-second test intervals): `base` (2s)
/// - 0s..30s: `base` (2s)
/// - 30s..120s: 5s
/// - 120s..600s: 10s
pub fn compute_backfill_poll_interval(
    base: Duration,
    elapsed: Duration,
    clipboard_changed: bool,
) -> Duration {
    if clipboard_changed || base < Duration::from_secs(1) {
        return base;
    }
    if elapsed < Duration::from_secs(30) {
        base
    } else if elapsed < Duration::from_secs(120) {
        (base * 5 / 2).max(Duration::from_secs(5))
    } else {
        (base * 5).max(Duration::from_secs(10))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiYuanStoredConfig {
    pub server_url: String,
    pub auto_backfill_on_copy: bool,
}

impl Default for SiYuanStoredConfig {
    fn default() -> Self {
        Self {
            server_url: DEFAULT_SIYUAN_SERVER_URL.to_string(),
            auto_backfill_on_copy: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SiYuanConnection {
    pub server_url: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SiYuanNotebook {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub closed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SiYuanDatabaseInfo {
    #[serde(rename = "avID")]
    pub av_id: String,
    #[serde(rename = "avBlockID")]
    pub av_block_id: String,
    #[serde(rename = "avName")]
    pub av_name: String,
    #[serde(rename = "box")]
    pub box_id: String,
    #[serde(rename = "rootId")]
    pub root_id: String,
    pub hpath: String,
    pub updated: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SiYuanBookBinding {
    #[serde(rename = "avID")]
    pub av_id: String,
    #[serde(rename = "avBlockID")]
    pub av_block_id: String,
    #[serde(rename = "avName")]
    pub av_name: String,
    #[serde(rename = "box")]
    pub box_id: String,
    pub hpath: String,
    #[serde(rename = "rootId", default)]
    pub root_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct StoredBookSiYuanState {
    pub binding: Option<SiYuanBookBinding>,
    pub topic_memory: HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct ExtractedCardText {
    pub topic: String,
    pub clean_title: String,
    pub formatted_body: String,
    pub full_markdown: String,
}

#[derive(Debug, Clone)]
struct TopicDocCandidateInternal {
    id: String,
    box_id: String,
    notebook_name: String,
    hpath: String,
    title: String,
    updated: String,
    match_kind_title: bool,
}

#[derive(Debug, Clone)]
struct ChildBlock {
    id: String,
    block_type: Option<String>,
    subtype: Option<String>,
    content: Option<String>,
}

enum WatchTaskHandle {
    Tokio(AbortHandle),
    Tauri(tauri::async_runtime::JoinHandle<()>),
}

impl WatchTaskHandle {
    fn abort(&self) {
        match self {
            Self::Tokio(handle) => handle.abort(),
            Self::Tauri(handle) => handle.abort(),
        }
    }
}

/// Spawns a backfill watcher future safely both inside an active Tokio runtime
/// (async commands / `#[tokio::test]`) and from non-Tokio threads (sync callers).
fn spawn_backfill_task<F>(fut: F) -> WatchTaskHandle
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => WatchTaskHandle::Tokio(handle.spawn(fut).abort_handle()),
        Err(_) => WatchTaskHandle::Tauri(tauri::async_runtime::spawn(fut)),
    }
}

/// Manages active copy-triggered auto-backfill polling tasks.
pub struct BackfillManager {
    inner: Mutex<BackfillInner>,
}

#[derive(Default)]
struct BackfillInner {
    next_run_id: u64,
    active_jobs: VecDeque<(String, u64, WatchTaskHandle)>,
    claimed_block_ids: VecDeque<String>,
    claimed_set: HashSet<String>,
    in_flight_block_ids: HashSet<String>,
}

impl Default for BackfillManager {
    fn default() -> Self {
        Self::new()
    }
}

impl BackfillManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(BackfillInner::default()),
        }
    }

    pub fn active_count(&self) -> usize {
        self.inner
            .lock()
            .map(|g| g.active_jobs.len())
            .unwrap_or_default()
    }

    pub fn cancel_all(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            for (_, _, handle) in guard.active_jobs.drain(..) {
                handle.abort();
            }
            guard.claimed_block_ids.clear();
            guard.claimed_set.clear();
            guard.in_flight_block_ids.clear();
        }
    }

    fn is_block_available(&self, block_id: &str) -> bool {
        let Ok(guard) = self.inner.lock() else {
            return false;
        };
        !guard.claimed_set.contains(block_id) && !guard.in_flight_block_ids.contains(block_id)
    }

    fn try_claim_in_flight(&self, block_id: &str) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        if guard.claimed_set.contains(block_id) || guard.in_flight_block_ids.contains(block_id) {
            return false;
        }
        guard.in_flight_block_ids.insert(block_id.to_string());
        true
    }

    fn release_in_flight(&self, block_id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.in_flight_block_ids.remove(block_id);
        }
    }

    fn mark_claimed(&self, block_id: &str) {
        if block_id.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.inner.lock() {
            guard.in_flight_block_ids.remove(block_id);
            if guard.claimed_set.insert(block_id.to_string()) {
                guard.claimed_block_ids.push_back(block_id.to_string());
                while guard.claimed_block_ids.len() > MAX_CLAIMED_BLOCK_IDS {
                    if let Some(oldest) = guard.claimed_block_ids.pop_front() {
                        guard.claimed_set.remove(&oldest);
                    }
                }
            }
        }
    }

    fn finish_job(&self, job_id: &str, run_id: u64) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(pos) = guard
                .active_jobs
                .iter()
                .position(|(id, rid, _)| id == job_id && *rid == run_id)
            {
                guard.active_jobs.remove(pos);
            }
        }
    }

    /// Starts a background polling watch for a copied card.
    /// Emits `SiYuanBackfillEvent` via `emit` when matched or on terminal error.
    #[allow(clippy::too_many_arguments)]
    pub fn start_watch_with_callback(
        self: &Arc<Self>,
        conn: SiYuanConnection,
        book_id: String,
        book_name: String,
        saved_binding: Option<SiYuanBookBinding>,
        title: String,
        body: String,
        topic_label: String,
        poll_interval: Duration,
        timeout: Duration,
        emit: Arc<dyn Fn(SiYuanBackfillEvent) + Send + Sync>,
    ) -> bool {
        self.start_watch_with_hooks(
            conn,
            book_id,
            book_name,
            saved_binding,
            title,
            body,
            topic_label,
            poll_interval,
            timeout,
            emit,
            None,
            None,
        )
    }

    /// Starts a background polling watch with optional SQLite binding reload/save hooks.
    /// If the book does not yet have a SiYuan database, the watcher still waits for the pasted
    /// heading and automatically creates & binds the book database once a paste is matched.
    #[allow(clippy::too_many_arguments)]
    pub fn start_watch_with_hooks(
        self: &Arc<Self>,
        conn: SiYuanConnection,
        book_id: String,
        book_name: String,
        saved_binding: Option<SiYuanBookBinding>,
        title: String,
        body: String,
        topic_label: String,
        poll_interval: Duration,
        timeout: Duration,
        emit: Arc<dyn Fn(SiYuanBackfillEvent) + Send + Sync>,
        reload_binding: Option<BindingReloadFn>,
        save_binding: Option<BindingSaveFn>,
    ) -> bool {
        self.start_watch_with_options(
            conn,
            book_id,
            book_name,
            saved_binding,
            title,
            body,
            topic_label,
            poll_interval,
            timeout,
            emit,
            reload_binding,
            save_binding,
            None,
            Duration::ZERO,
        )
    }

    /// Starts a background polling watch with full options including clipboard-change
    /// grace-period cancellation and tiered backoff.
    #[allow(clippy::too_many_arguments)]
    pub fn start_watch_with_options(
        self: &Arc<Self>,
        conn: SiYuanConnection,
        book_id: String,
        book_name: String,
        saved_binding: Option<SiYuanBookBinding>,
        title: String,
        body: String,
        topic_label: String,
        poll_interval: Duration,
        timeout: Duration,
        emit: Arc<dyn Fn(SiYuanBackfillEvent) + Send + Sync>,
        reload_binding: Option<BindingReloadFn>,
        save_binding: Option<BindingSaveFn>,
        clipboard_seq: Option<ClipboardSeqFn>,
        clipboard_grace: Duration,
    ) -> bool {
        let extracted = extract_topic_and_title(&title, &topic_label, &body, "");
        if extracted.clean_title.is_empty() {
            return false;
        }

        let clean_title = extracted.clean_title;
        let body_snippet = extract_distinctive_body_snippet(&body);
        let now_local = Local::now();
        let copy_boundary_ts = format_siyuan_timestamp_from(now_local);
        let since_ts = format_siyuan_timestamp_from(now_local - chrono::Duration::seconds(5));
        let initial_clipboard_seq = clipboard_seq.as_ref().and_then(|f| f());
        let job_id = format!("{book_id}::{clean_title}");
        let manager = Arc::clone(self);
        let job_id_for_task = job_id.clone();

        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        if let Some(pos) = guard.active_jobs.iter().position(|(id, _, _)| id == &job_id) {
            if let Some((_, _, old)) = guard.active_jobs.remove(pos) {
                old.abort();
            }
        }
        while guard.active_jobs.len() >= MAX_CONCURRENT_WATCHES {
            if let Some((_, _, oldest)) = guard.active_jobs.pop_front() {
                oldest.abort();
            }
        }
        guard.next_run_id = guard.next_run_id.wrapping_add(1);
        let run_id = guard.next_run_id;

        let handle = spawn_backfill_task(async move {
            let started = Instant::now();
            let mut clipboard_changed_at: Option<Instant> = None;
            let mut consecutive_errors: usize = 0;
            let poll_client = build_siyuan_client().ok();
            let setup = match resolve_backfill_setup(
                &conn,
                poll_client.as_ref(),
                &book_name,
                saved_binding,
                &clean_title,
                &copy_boundary_ts,
            )
            .await
            {
                Ok(setup) => setup,
                Err(err) => {
                    emit(SiYuanBackfillEvent {
                        book_id: book_id.clone(),
                        status: "error".to_string(),
                        message: redact_secrets(&err, &[&conn.token]),
                        block_id: None,
                    });
                    manager.finish_job(&job_id_for_task, run_id);
                    return;
                }
            };

            let mut binding = setup.binding;
            let mut binding_verified_live = setup.binding_verified_live;
            if setup.binding_changed {
                if let (Some(b), Some(save_fn)) = (binding.as_ref(), save_binding.as_ref()) {
                    save_fn(b);
                }
            }
            let snapshot_ids = setup.snapshot_ids;

            loop {
                match find_newly_pasted_heading(
                    &conn,
                    poll_client.as_ref(),
                    &clean_title,
                    &body_snippet,
                    &since_ts,
                    &snapshot_ids,
                    &manager,
                )
                .await
                {
                    Ok(Some(matched)) => {
                        consecutive_errors = 0;
                        if !manager.try_claim_in_flight(&matched.id) {
                            // Another watch already claimed it.
                        } else {
                            let mut created_now = false;
                            let exclude_doc =
                                (!matched.root_id.is_empty()).then_some(matched.root_id.as_str());
                            let ensure_res = match binding.clone() {
                                Some(existing) => Ok((existing, false)),
                                None => {
                                    ensure_book_database_for_note(
                                        &conn,
                                        &book_name,
                                        None,
                                        &matched.box_id,
                                        exclude_doc,
                                        reload_binding.as_ref(),
                                        save_binding.as_ref(),
                                        false,
                                    )
                                    .await
                                }
                            };

                            let active_binding = match ensure_res {
                                Ok((resolved, created)) => {
                                    if created || binding.is_none() {
                                        binding = Some(resolved.clone());
                                        binding_verified_live = true;
                                    }
                                    created_now = created;
                                    Some(resolved)
                                }
                                Err(err) => {
                                    manager.release_in_flight(&matched.id);
                                    if started.elapsed() >= timeout {
                                        emit(SiYuanBackfillEvent {
                                            book_id: book_id.clone(),
                                            status: "error".to_string(),
                                            message: redact_secrets(&err, &[&conn.token]),
                                            block_id: None,
                                        });
                                        manager.finish_job(&job_id_for_task, run_id);
                                        return;
                                    }
                                    None
                                }
                            };

                            if let Some(mut active_binding) = active_binding {
                                let canonical_book_name = format_book_display_name(&book_name);
                                let fallback_name = if active_binding.av_name.trim().is_empty() {
                                    canonical_book_name.clone()
                                } else {
                                    active_binding.av_name.clone()
                                };

                                if ial_contains_av_id(&matched.ial, &active_binding.av_id) {
                                    let _ = ensure_siyuan_database_named(
                                        &conn,
                                        &active_binding.av_id,
                                        &canonical_book_name,
                                    )
                                    .await;
                                    manager.mark_claimed(&matched.id);
                                    emit(SiYuanBackfillEvent {
                                        book_id: book_id.clone(),
                                        status: "matched".to_string(),
                                        message: format!(
                                            "已在思源书籍数据库「{}」中关联该笔记。",
                                            fallback_name
                                        ),
                                        block_id: Some(matched.id.clone()),
                                    });
                                    manager.finish_job(&job_id_for_task, run_id);
                                    return;
                                }

                                let mut link_res = add_block_to_siyuan_database(
                                    &conn,
                                    &active_binding.av_id,
                                    &active_binding.av_block_id,
                                    &matched.id,
                                    Some(&matched.ial),
                                    Some(&canonical_book_name),
                                )
                                .await;

                                if link_res.is_err() && !binding_verified_live {
                                    if let Ok((recreated, created)) = ensure_book_database_for_note(
                                        &conn,
                                        &book_name,
                                        None,
                                        &matched.box_id,
                                        exclude_doc,
                                        reload_binding.as_ref(),
                                        save_binding.as_ref(),
                                        true,
                                    )
                                    .await
                                    {
                                        created_now = created;
                                        active_binding = recreated.clone();
                                        binding = Some(recreated);
                                        binding_verified_live = true;
                                        let recreated_name =
                                            if active_binding.av_name.trim().is_empty() {
                                                format_book_display_name(&book_name)
                                            } else {
                                                active_binding.av_name.clone()
                                            };
                                        link_res = add_block_to_siyuan_database(
                                            &conn,
                                            &active_binding.av_id,
                                            &active_binding.av_block_id,
                                            &matched.id,
                                            None,
                                            Some(&recreated_name),
                                        )
                                        .await;
                                    }
                                }

                                match link_res {
                                    Ok(_) => {
                                        manager.mark_claimed(&matched.id);
                                        let display_name =
                                            if active_binding.av_name.trim().is_empty() {
                                                format_book_display_name(&book_name)
                                            } else {
                                                active_binding.av_name.clone()
                                            };
                                        let message = if created_now {
                                            format!(
                                                "已自动创建并关联到思源书籍数据库「{}」。",
                                                display_name
                                            )
                                        } else {
                                            format!(
                                                "已自动关联到思源书籍数据库「{}」。",
                                                display_name
                                            )
                                        };
                                        emit(SiYuanBackfillEvent {
                                            book_id: book_id.clone(),
                                            status: "matched".to_string(),
                                            message,
                                            block_id: Some(matched.id.clone()),
                                        });
                                        manager.finish_job(&job_id_for_task, run_id);
                                        return;
                                    }
                                    Err(err) => {
                                        manager.release_in_flight(&matched.id);
                                        if started.elapsed() >= timeout {
                                            emit(SiYuanBackfillEvent {
                                                book_id: book_id.clone(),
                                                status: "error".to_string(),
                                                message: redact_secrets(&err, &[&conn.token]),
                                                block_id: None,
                                            });
                                            manager.finish_job(&job_id_for_task, run_id);
                                            return;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Ok(None) => {
                        consecutive_errors = 0;
                    }
                    Err(err) => {
                        consecutive_errors += 1;
                        if started.elapsed() >= timeout {
                            emit(SiYuanBackfillEvent {
                                book_id: book_id.clone(),
                                status: "error".to_string(),
                                message: redact_secrets(&err, &[&conn.token]),
                                block_id: None,
                            });
                            manager.finish_job(&job_id_for_task, run_id);
                            return;
                        }
                        if consecutive_errors >= BACKFILL_MAX_CONSECUTIVE_ERRORS {
                            manager.finish_job(&job_id_for_task, run_id);
                            return;
                        }
                    }
                }

                // After polling SiYuan (so a paste right before re-copying still matches),
                // cancel quietly once the clipboard has changed and the grace window elapses.
                if let (Some(initial_seq), Some(seq_fn)) =
                    (initial_clipboard_seq, clipboard_seq.as_ref())
                {
                    if let Some(current_seq) = seq_fn() {
                        if current_seq != initial_seq {
                            let changed_at = *clipboard_changed_at.get_or_insert_with(Instant::now);
                            if changed_at.elapsed() >= clipboard_grace {
                                manager.finish_job(&job_id_for_task, run_id);
                                return;
                            }
                        }
                    }
                }

                let elapsed = started.elapsed();
                if elapsed >= timeout {
                    manager.finish_job(&job_id_for_task, run_id);
                    return;
                }

                let mut next_sleep = compute_backfill_poll_interval(
                    poll_interval,
                    elapsed,
                    clipboard_changed_at.is_some(),
                );
                let remaining_total = timeout.saturating_sub(elapsed);
                next_sleep = next_sleep.min(remaining_total);
                if let Some(changed_at) = clipboard_changed_at {
                    let remaining_grace = clipboard_grace.saturating_sub(changed_at.elapsed());
                    if remaining_grace.is_zero() {
                        manager.finish_job(&job_id_for_task, run_id);
                        return;
                    }
                    next_sleep = next_sleep.min(remaining_grace);
                }
                if !next_sleep.is_zero() {
                    tokio::time::sleep(next_sleep).await;
                }
            }
        });

        guard.active_jobs.push_back((job_id, run_id, handle));
        true
    }
}

struct MatchedPastedHeading {
    id: String,
    ial: String,
    box_id: String,
    root_id: String,
}

struct BackfillSetup {
    binding: Option<SiYuanBookBinding>,
    binding_changed: bool,
    binding_verified_live: bool,
    snapshot_ids: HashSet<String>,
}

async fn resolve_backfill_setup(
    conn: &SiYuanConnection,
    client: Option<&Client>,
    book_name: &str,
    saved_binding: Option<SiYuanBookBinding>,
    clean_title: &str,
    copy_boundary_ts: &str,
) -> Result<BackfillSetup, String> {
    let baseline_sql = format!(
        "SELECT id FROM blocks WHERE type = 'h' AND subtype IN ('h5', 'h6') AND content = '{}' AND created < '{}' LIMIT 100",
        sql_escape(clean_title),
        sql_escape(copy_boundary_ts)
    );
    let (db_res, baseline_res) = tokio::join!(
        resolve_book_database_remote(conn, book_name, saved_binding),
        query_siyuan_sql_with_client(conn, client, &baseline_sql)
    );

    let resolved = db_res?;
    let baseline_rows = baseline_res?;
    let snapshot_ids: HashSet<String> = baseline_rows
        .into_iter()
        .filter_map(|row| row.get("id").and_then(Value::as_str).map(String::from))
        .filter(|id| !id.is_empty())
        .collect();

    Ok(BackfillSetup {
        binding: resolved.binding,
        binding_changed: resolved.changed,
        binding_verified_live: resolved.verified_live,
        snapshot_ids,
    })
}

async fn find_newly_pasted_heading(
    conn: &SiYuanConnection,
    client: Option<&Client>,
    clean_title: &str,
    body_snippet: &str,
    since_ts: &str,
    snapshot_ids: &HashSet<String>,
    manager: &BackfillManager,
) -> Result<Option<MatchedPastedHeading>, String> {
    // 1. Exact H5/H6 heading match created/updated after copy timestamp.
    let heading_sql = format!(
        "SELECT id, box, root_id, hpath, ial, created, updated FROM blocks WHERE type = 'h' AND subtype IN ('h5', 'h6') AND content = '{}' AND updated >= '{}' ORDER BY updated DESC LIMIT 8",
        sql_escape(clean_title),
        sql_escape(since_ts)
    );
    let heading_rows = query_siyuan_sql_with_client(conn, client, &heading_sql).await?;
    for row in heading_rows {
        let id = row.get("id").and_then(Value::as_str).unwrap_or("");
        if !id.is_empty() && !snapshot_ids.contains(id) && manager.is_block_available(id) {
            let ial = row
                .get("ial")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let box_id = row
                .get("box")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let root_id = row
                .get("root_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            return Ok(Some(MatchedPastedHeading {
                id: id.to_string(),
                ial,
                box_id,
                root_id,
            }));
        }
    }

    // 2. Fallback: match distinctive body snippet and find its preceding H5/H6 heading.
    if body_snippet.chars().count() >= 12 {
        let para_sql = format!(
            "SELECT id, box, root_id, hpath, created FROM blocks WHERE type = 'p' AND content LIKE '%{}%' AND created >= '{}' ORDER BY created DESC LIMIT 5",
            sql_escape(body_snippet),
            sql_escape(since_ts)
        );
        let para_rows = query_siyuan_sql_with_client(conn, client, &para_sql).await?;
        for para in para_rows {
            let para_id = para.get("id").and_then(Value::as_str).unwrap_or("");
            let root_id = para.get("root_id").and_then(Value::as_str).unwrap_or("");
            let box_id = para.get("box").and_then(Value::as_str).unwrap_or("");
            if para_id.is_empty() || root_id.is_empty() {
                continue;
            }
            let children = get_child_blocks_with_client(conn, client, root_id).await?;
            let Some(para_idx) = children.iter().position(|c| c.id == para_id) else {
                continue;
            };
            if para_idx == 0 {
                continue;
            }
            let start = para_idx.saturating_sub(4);
            for idx in (start..para_idx).rev() {
                let candidate = &children[idx];
                let is_heading = candidate.block_type.as_deref() == Some("h")
                    && matches!(candidate.subtype.as_deref(), None | Some("h5") | Some("h6"));
                if is_heading
                    && !snapshot_ids.contains(&candidate.id)
                    && manager.is_block_available(&candidate.id)
                {
                    return Ok(Some(MatchedPastedHeading {
                        id: candidate.id.clone(),
                        ial: String::new(),
                        box_id: box_id.to_string(),
                        root_id: root_id.to_string(),
                    }));
                }
            }
        }
    }

    Ok(None)
}

/// Validates and normalizes a SiYuan server URL.
/// Defaults empty input to `http://127.0.0.1:6806`; rejects non-HTTP(S) schemes or malformed URLs.
pub fn normalize_and_validate_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(DEFAULT_SIYUAN_SERVER_URL.to_string());
    }

    let bytes = trimmed.as_bytes();
    let candidate = if (bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"http://"))
        || (bytes.len() >= 8 && bytes[..8].eq_ignore_ascii_case(b"https://"))
    {
        trimmed.to_string()
    } else if trimmed.contains("://") {
        return Err("思源笔记服务地址仅支持 HTTP 或 HTTPS 协议。".to_string());
    } else {
        let host_part = trimmed.split('/').next().unwrap_or("").to_ascii_lowercase();
        let host_without_port = if host_part.starts_with('[') {
            host_part
                .find(']')
                .map(|idx| &host_part[..=idx])
                .unwrap_or(&host_part)
        } else {
            host_part
                .rsplit_once(':')
                .map(|(h, _)| h)
                .unwrap_or(&host_part)
        };
        let is_loopback = matches!(
            host_without_port,
            "localhost" | "127.0.0.1" | "[::1]" | "::1"
        );
        format!(
            "{}://{trimmed}",
            if is_loopback { "http" } else { "https" }
        )
    };

    let parsed = Url::parse(&candidate).map_err(|_| "思源笔记服务地址格式无效。".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("思源笔记服务地址仅支持 HTTP 或 HTTPS 协议。".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("思源笔记服务地址缺少有效主机名。".to_string());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("思源笔记服务地址不得包含内嵌凭据、查询参数或片段。".to_string());
    }

    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

pub fn sql_escape(value: &str) -> String {
    value.replace('\'', "''")
}

pub fn sanitize_doc_title(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    let mut prev_invalid = false;
    for ch in title.chars() {
        if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n') {
            if !prev_invalid {
                out.push('_');
                prev_invalid = true;
            }
        } else {
            out.push(ch);
            prev_invalid = false;
        }
    }
    out.trim().to_string()
}

pub fn format_siyuan_timestamp_from(dt: chrono::DateTime<Local>) -> String {
    dt.format("%Y%m%d%H%M%S").to_string()
}

pub fn generate_siyuan_id() -> String {
    const ALPHABET: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let ts = format_siyuan_timestamp_from(Local::now());
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let mut suffix = String::with_capacity(7);
    for b in &bytes[..7] {
        suffix.push(ALPHABET[(*b as usize) % 36] as char);
    }
    format!("{ts}-{suffix}")
}

pub fn format_book_display_name(book_name: &str) -> String {
    let norm = normalize_book_title(book_name);
    if norm.bare.is_empty() {
        "《未命名书籍》".to_string()
    } else {
        format!("《{}》", norm.bare)
    }
}

/// Conservative paragraph break formatter matching `summaryParagraphs.ts`.
pub fn format_summary_body(body: &str) -> String {
    if body.chars().count() < 180 || body.contains('\n') || body.contains('\r') {
        return body.to_string();
    }

    let chars: Vec<(usize, char)> = body.char_indices().collect();
    let total_chars = chars.len();
    let mut stack: Vec<char> = Vec::new();
    let mut breaks: Vec<usize> = Vec::new();
    let mut last_break_char_idx = 0usize;

    let mut i = 0;
    while i < total_chars {
        let (_, ch) = chars[i];
        update_quote_stack(&mut stack, ch);

        if matches!(ch, '。' | '！' | '？' | '!' | '?') {
            // Consume trailing closing quotes/brackets that belong to the sentence.
            let mut j = i + 1;
            while j < total_chars {
                let (_, next_ch) = chars[j];
                if matches!(
                    next_ch,
                    '”' | '’' | '」' | '』' | '）' | ')' | '】' | ']' | '》' | '"' | '\''
                ) {
                    update_quote_stack(&mut stack, next_ch);
                    j += 1;
                } else {
                    break;
                }
            }
            let end_char_idx = j;
            if stack.is_empty()
                && end_char_idx.saturating_sub(last_break_char_idx) >= 100
                && total_chars.saturating_sub(end_char_idx) >= 40
            {
                let break_byte = if end_char_idx < total_chars {
                    chars[end_char_idx].0
                } else {
                    body.len()
                };
                breaks.push(break_byte);
                last_break_char_idx = end_char_idx;
            }
            i = j;
            continue;
        }

        i += 1;
    }

    if breaks.is_empty() {
        return body.to_string();
    }

    let mut segments = Vec::with_capacity(breaks.len() + 1);
    let mut start = 0;
    for end in breaks {
        segments.push(&body[start..end]);
        start = end;
    }
    segments.push(&body[start..]);
    segments.join("\n\n")
}

fn update_quote_stack(stack: &mut Vec<char>, ch: char) {
    if stack.last().copied() == Some(ch) {
        stack.pop();
        return;
    }
    let closing = match ch {
        '“' => Some('”'),
        '‘' => Some('’'),
        '「' => Some('」'),
        '『' => Some('』'),
        '（' => Some('）'),
        '(' => Some(')'),
        '【' => Some('】'),
        '[' => Some(']'),
        '《' => Some('》'),
        '"' => Some('"'),
        _ => None,
    };
    if let Some(close) = closing {
        stack.push(close);
    }
}

pub fn normalize_heading_level(level: Option<u8>) -> u8 {
    if level == Some(6) {
        6
    } else {
        5
    }
}

fn heading_markdown_prefix(level: u8) -> &'static str {
    if level == 6 {
        "######"
    } else {
        "#####"
    }
}

fn heading_subtype(level: u8) -> &'static str {
    if level == 6 {
        "h6"
    } else {
        "h5"
    }
}

fn format_heading_markdown(level: u8, clean_title: &str, body: &str) -> String {
    let prefix = heading_markdown_prefix(level);
    if body.is_empty() {
        format!("{prefix} {clean_title}")
    } else {
        format!("{prefix} {clean_title}\n\n{body}")
    }
}

pub fn extract_topic_and_title(
    title: &str,
    topic_label: &str,
    body: &str,
    fallback_topic: &str,
) -> ExtractedCardText {
    extract_topic_and_title_with_level(title, topic_label, body, fallback_topic, 5)
}

pub fn extract_topic_and_title_with_level(
    title: &str,
    topic_label: &str,
    body: &str,
    fallback_topic: &str,
    level: u8,
) -> ExtractedCardText {
    let heading_level = normalize_heading_level(Some(level));
    let raw_title = title.trim();
    let (clean_title, inline_topic) = split_inline_topic_suffix(raw_title);
    let topic = if !topic_label.trim().is_empty() {
        topic_label.trim().to_string()
    } else if !inline_topic.is_empty() {
        inline_topic
    } else {
        fallback_topic.trim().to_string()
    };
    let formatted_body = format_summary_body(body);
    let full_markdown = format_heading_markdown(heading_level, &clean_title, &formatted_body);

    ExtractedCardText {
        topic,
        clean_title,
        formatted_body,
        full_markdown,
    }
}

fn split_inline_topic_suffix(raw_title: &str) -> (String, String) {
    if let Some(without_close) = raw_title.strip_suffix('】') {
        if let Some(open_idx) = without_close.rfind('【') {
            let inside = without_close[open_idx + '【'.len_utf8()..].trim();
            if !inside.is_empty() && !inside.contains('】') {
                let before = without_close[..open_idx].trim();
                let clean = if before.is_empty() {
                    raw_title.to_string()
                } else {
                    before.to_string()
                };
                return (clean, inside.to_string());
            }
        }
    }
    (raw_title.to_string(), String::new())
}

fn find_unescaped_byte(s: &str, target: char) -> Option<usize> {
    let mut escaped = false;
    for (idx, ch) in s.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '\n' || ch == '\r' {
            return None;
        }
        if ch == target {
            return Some(idx);
        }
    }
    None
}

fn parse_markdown_image_at(text: &str, start: usize) -> Option<(&str, &str, usize)> {
    let rest = &text[start..];
    if !rest.starts_with("![") {
        return None;
    }
    let after_bang = &rest[2..];
    let close_bracket = find_unescaped_byte(after_bang, ']')?;
    let alt = &after_bang[..close_bracket];
    let after_bracket = &after_bang[close_bracket + 1..];
    if !after_bracket.starts_with('(') {
        return None;
    }
    let after_paren = &after_bracket[1..];
    let close_paren = find_unescaped_byte(after_paren, ')')?;
    let dest = after_paren[..close_paren].trim();
    if dest.is_empty() {
        return None;
    }
    let consumed = 2 + close_bracket + 1 + 1 + close_paren + 1;
    Some((alt, dest, start + consumed))
}

fn strip_markdown_images_from_line(line: &str) -> String {
    if !line.contains("![") {
        return line.to_string();
    }
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            if let Some((_, _, end_idx)) = parse_markdown_image_at(line, i) {
                i = end_idx;
                continue;
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_standalone_markdown_image_line(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with("![") {
        return false;
    }
    matches!(parse_markdown_image_at(trimmed, 0), Some((_, _, end_idx)) if end_idx == trimmed.len())
}

pub fn extract_distinctive_body_snippet(body: &str) -> String {
    let formatted = format_summary_body(body);
    let first_para = formatted
        .lines()
        .filter(|line| !is_standalone_markdown_image_line(line))
        .map(|line| {
            let without_images = strip_markdown_images_from_line(line);
            without_images
                .chars()
                .filter(|c| {
                    !matches!(
                        c,
                        '*' | '_'
                            | '`'
                            | '~'
                            | '='
                            | '#'
                            | '>'
                            | '['
                            | ']'
                            | '('
                            | ')'
                            | '（'
                            | '）'
                            | '《'
                            | '》'
                            | '“'
                            | '”'
                            | '"'
                            | '\''
                    )
                })
                .collect::<String>()
                .trim()
                .to_string()
        })
        .find(|line| line.chars().count() >= 10);

    let Some(first_para) = first_para else {
        return String::new();
    };

    let sentence = first_para
        .split(['。', '！', '？', '!', '?', '；', ';'])
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&first_para);

    if sentence.chars().count() >= 12 {
        sentence.chars().take(24).collect()
    } else {
        first_para.chars().take(24).collect()
    }
}

pub struct NormalizedBookTitle {
    pub full: String,
    pub primary: String,
    pub bare: String,
}

pub fn normalize_book_title(name: &str) -> NormalizedBookTitle {
    let trimmed = name.trim();
    let without_ext = strip_ebook_extension(trimmed);
    let bare: String = without_ext
        .chars()
        .filter(|c| !matches!(c, '《' | '》' | '<' | '>' | '〈' | '〉' | '「' | '」' | '『' | '』'))
        .collect::<String>()
        .trim()
        .to_string();

    let collapse = |s: &str| -> String {
        s.chars()
            .filter(|c| {
                !c.is_whitespace()
                    && !matches!(
                        c,
                        '\u{3000}'
                            | '·'
                            | '•'
                            | '.'
                            | ','
                            | '，'
                            | '。'
                            | '!'
                            | '?'
                            | '！'
                            | '？'
                            | '、'
                            | '"'
                            | '\''
                            | '“'
                            | '”'
                            | '‘'
                            | '’'
                    )
            })
            .flat_map(char::to_lowercase)
            .collect()
    };

    let full = collapse(&bare);
    let primary_raw = bare
        .split(['：', ':', '—', '–', '-', '（', '('])
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&bare);
    let primary = collapse(primary_raw);

    NormalizedBookTitle {
        full,
        primary,
        bare,
    }
}

fn strip_ebook_extension(s: &str) -> &str {
    let bytes = s.as_bytes();
    for ext in [".epub", ".pdf", ".mobi", ".azw3", ".txt", ".md"] {
        let ext_bytes = ext.as_bytes();
        if bytes.len() > ext_bytes.len()
            && bytes[bytes.len() - ext_bytes.len()..].eq_ignore_ascii_case(ext_bytes)
        {
            return &s[..bytes.len() - ext_bytes.len()];
        }
    }
    s
}

pub fn parse_av_id_from_markdown(markdown: &str) -> Option<String> {
    let marker = "data-av-id=\"";
    let start = markdown.find(marker)? + marker.len();
    let end = markdown[start..].find('"')?;
    let id = &markdown[start..start + end];
    if id.is_empty() {
        None
    } else {
        Some(id.to_string())
    }
}

pub fn parse_av_name_from_row(content: &str, hpath: &str) -> String {
    let trimmed = content.trim();
    if !trimmed.is_empty() {
        let keywords = [
            "表格", "列表", "画廊", "看板", "日历", "Table", "List", "Gallery", "Kanban",
            "Calendar", "主键",
        ];
        let starts_with_keyword = keywords.iter().any(|kw| {
            trimmed.len() >= kw.len()
                && trimmed.is_char_boundary(kw.len())
                && trimmed[..kw.len()].eq_ignore_ascii_case(kw)
                && (trimmed.len() == kw.len()
                    || trimmed[kw.len()..]
                        .chars()
                        .next()
                        .is_some_and(char::is_whitespace))
        });
        if !starts_with_keyword {
            for kw in keywords {
                if let Some(pos) = find_whitespace_keyword(trimmed, kw) {
                    let prefix = trimmed[..pos].trim();
                    if !prefix.is_empty() {
                        return prefix.to_string();
                    }
                }
            }
        }
    }
    let hpath_trimmed = hpath.trim();
    if !hpath_trimmed.is_empty() {
        if let Some(last) = hpath_trimmed.split('/').rfind(|seg| !seg.is_empty()) {
            return last.to_string();
        }
    }
    trimmed.chars().take(40).collect()
}

fn find_whitespace_keyword(text: &str, kw: &str) -> Option<usize> {
    let lower_text = text.to_ascii_lowercase();
    let lower_kw = kw.to_ascii_lowercase();
    let mut search_from = 0;
    while let Some(rel) = lower_text[search_from..].find(&lower_kw) {
        let pos = search_from + rel;
        let before_ok = pos > 0
            && text[..pos]
                .chars()
                .next_back()
                .is_some_and(char::is_whitespace);
        let after_pos = pos + kw.len();
        let after_ok = after_pos == text.len()
            || text[after_pos..]
                .chars()
                .next()
                .is_some_and(char::is_whitespace);
        if before_ok && after_ok {
            return Some(pos);
        }
        search_from = pos + kw.len().max(1);
    }
    None
}

pub fn match_book_database<'a>(
    book_name: &str,
    databases: &'a [SiYuanDatabaseInfo],
) -> Option<&'a SiYuanDatabaseInfo> {
    let target = normalize_book_title(book_name);
    if target.full.is_empty() {
        return None;
    }

    let mut best: Option<(&SiYuanDatabaseInfo, i32)> = None;
    for db in databases {
        let av_norm = normalize_book_title(&db.av_name);
        let doc_base = db
            .hpath
            .split('/')
            .rfind(|seg| !seg.is_empty())
            .unwrap_or("");
        let doc_norm = normalize_book_title(doc_base);

        let target_primary_len = target.primary.chars().count();
        let av_primary_len = av_norm.primary.chars().count();
        let doc_primary_len = doc_norm.primary.chars().count();
        let av_full_len = av_norm.full.chars().count() as i32;
        let doc_full_len = doc_norm.full.chars().count() as i32;
        let target_full_len = target.full.chars().count() as i32;

        let score = if !av_norm.full.is_empty() && av_norm.full == target.full {
            1000
        } else if !doc_norm.full.is_empty() && doc_norm.full == target.full {
            950
        } else if target_primary_len >= 2
            && av_primary_len >= 2
            && av_norm.primary == target.primary
        {
            900
        } else if target_primary_len >= 2
            && doc_primary_len >= 2
            && doc_norm.primary == target.primary
        {
            860
        } else if target_primary_len >= 3
            && av_full_len >= 3
            && (av_norm.full.contains(&target.primary)
                || (!av_norm.primary.is_empty() && target.full.contains(&av_norm.primary)))
        {
            let delta = (av_full_len - target_full_len).abs();
            (780 - delta * 8).max(500)
        } else if target_primary_len >= 3
            && doc_full_len >= 3
            && (doc_norm.full.contains(&target.primary)
                || (!doc_norm.primary.is_empty() && target.full.contains(&doc_norm.primary)))
        {
            let delta = (doc_full_len - target_full_len).abs();
            (720 - delta * 8).max(450)
        } else {
            0
        };

        if score > 0 && best.map_or(true, |(_, prev)| score > prev) {
            best = Some((db, score));
        }
    }

    best.map(|(db, _)| db)
}

pub fn split_siyuan_aliases(alias: &str) -> Vec<String> {
    alias
        .split([',', '，', '、', ';', '；'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

pub fn ial_contains_av_id(ial: &str, av_id: &str) -> bool {
    if ial.is_empty() || av_id.is_empty() {
        return false;
    }
    let marker = "custom-avs=\"";
    let Some(start) = ial.find(marker).map(|i| i + marker.len()) else {
        return false;
    };
    let Some(end) = ial[start..].find('"') else {
        return false;
    };
    ial[start..start + end]
        .split(',')
        .map(str::trim)
        .any(|id| id == av_id)
}

fn extract_node_id_from_html(html: &str, prefer_heading: bool) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut cursor = 0;
    let mut div_tags: Vec<&str> = Vec::new();
    while let Some(rel) = lower[cursor..].find("<div") {
        let start = cursor + rel;
        let after_div = start + 4;
        if let Some(next_byte) = html.as_bytes().get(after_div) {
            if !next_byte.is_ascii_whitespace() && *next_byte != b'>' {
                cursor = after_div;
                continue;
            }
        }
        let Some(end_rel) = html[start..].find('>') else {
            break;
        };
        let end = start + end_rel + 1;
        div_tags.push(&html[start..end]);
        cursor = end;
    }

    let extract_attr = |tag: &str| -> Option<String> {
        let tag_lower = tag.to_ascii_lowercase();
        let needle = "data-node-id=\"";
        let pos = tag_lower.find(needle)? + needle.len();
        let close = tag[pos..].find('"')?;
        let val = &tag[pos..pos + close];
        if val.is_empty() {
            None
        } else {
            Some(val.to_string())
        }
    };

    if prefer_heading {
        for tag in &div_tags {
            let tag_lower = tag.to_ascii_lowercase();
            if tag_lower.contains("data-type=\"nodeheading\"")
                || tag_lower.contains("data-subtype=\"h5\"")
                || tag_lower.contains("data-subtype=\"h6\"")
            {
                if let Some(id) = extract_attr(tag) {
                    return Some(id);
                }
            }
        }
        return None;
    }

    for tag in &div_tags {
        if let Some(id) = extract_attr(tag) {
            return Some(id);
        }
    }
    None
}

fn extract_inserted_block_id(append_result: &Value, prefer_heading: bool) -> Option<String> {
    let transactions = append_result.as_array()?;
    let mut ops: Vec<&Value> = Vec::new();
    for tx in transactions {
        if let Some(do_ops) = tx.get("doOperations").and_then(Value::as_array) {
            for op in do_ops {
                ops.push(op);
            }
        }
    }

    if prefer_heading {
        for op in &ops {
            if let Some(data) = op.get("data").and_then(Value::as_str) {
                if let Some(id) = extract_node_id_from_html(data, true) {
                    return Some(id);
                }
                let lower = data.to_ascii_lowercase();
                if lower.contains("data-type=\"nodeheading\"")
                    || lower.contains("data-subtype=\"h5\"")
                    || lower.contains("data-subtype=\"h6\"")
                {
                    if let Some(id) = op
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        return Some(id.to_string());
                    }
                }
            }
        }
        return None;
    }

    for op in &ops {
        let action = op.get("action").and_then(Value::as_str).unwrap_or("insert");
        if action == "insert" {
            if let Some(id) = op
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                return Some(id.to_string());
            }
            if let Some(data) = op.get("data").and_then(Value::as_str) {
                if let Some(id) = extract_node_id_from_html(data, false) {
                    return Some(id);
                }
            }
        }
    }

    ops.iter()
        .find_map(|op| op.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()))
        .map(String::from)
}

// =============================================================================
// SiYuan HTTP API Layer
// =============================================================================

fn build_siyuan_client() -> Result<Client, String> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("初始化思源 HTTP 客户端失败: {e}"))
}

fn build_siyuan_upload_client() -> Result<Client, String> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(UPLOAD_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("初始化思源上传客户端失败: {e}"))
}

pub fn sanitize_siyuan_asset_filename(raw_path: &str, ext_fallback: &str) -> String {
    let normalized = raw_path.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or("folio-figure");
    let mut cleaned = String::with_capacity(base.len());
    let mut prev_underscore = false;
    for ch in base.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            cleaned.push(ch);
            prev_underscore = ch == '_';
        } else if !prev_underscore {
            cleaned.push('_');
            prev_underscore = true;
        }
    }
    let cleaned = cleaned.trim_matches(|c| matches!(c, '.' | '_')).to_string();
    let safe_ext = ext_fallback
        .trim_start_matches('.')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    let safe_ext = if safe_ext.is_empty() {
        "png".to_string()
    } else {
        safe_ext
    };

    let mut name = if cleaned.is_empty() {
        format!("folio-figure.{safe_ext}")
    } else if !cleaned.contains('.') {
        format!("{cleaned}.{safe_ext}")
    } else {
        cleaned
    };

    if name.len() > 80 {
        let ext_part = name
            .rsplit_once('.')
            .map(|(_, e)| e.to_string())
            .filter(|e| !e.is_empty() && e.len() <= 8)
            .unwrap_or_else(|| safe_ext.clone());
        let stem_max = 80usize.saturating_sub(ext_part.len() + 1);
        let stem: String = name.chars().take(stem_max).collect();
        let stem = stem.trim_matches(|c| matches!(c, '.' | '_'));
        name = if stem.is_empty() {
            format!("folio-figure.{ext_part}")
        } else {
            format!("{stem}.{ext_part}")
        };
    }

    name
}

fn build_multipart_asset_body(
    boundary: &str,
    filename: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 512);
    out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    out.extend_from_slice(b"Content-Disposition: form-data; name=\"assetsDirPath\"\r\n\r\n");
    out.extend_from_slice(b"/assets/\r\n");
    out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    out.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file[]\"; filename=\"{filename}\"\r\n"
        )
        .as_bytes(),
    );
    out.extend_from_slice(format!("Content-Type: {mime_type}\r\n\r\n").as_bytes());
    out.extend_from_slice(bytes);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}

/// Uploads a binary image asset to SiYuan `/api/asset/upload` via RFC 7578 multipart/form-data
/// without requiring reqwest's `multipart` feature. Returns the SiYuan `assets/...` path.
pub async fn upload_asset_to_siyuan(
    conn: &SiYuanConnection,
    filename: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("待上传插图数据为空。".to_string());
    }
    if bytes.len() > MAX_SIYUAN_ASSET_BYTES {
        return Err("插图文件超过 8MB 限制，无法上传至思源笔记。".to_string());
    }
    let clean_mime = mime_type.trim().to_ascii_lowercase();
    if !clean_mime.starts_with("image/")
        || clean_mime.contains('\r')
        || clean_mime.contains('\n')
    {
        return Err("仅支持上传合法的图片类型至思源笔记。".to_string());
    }

    let base = normalize_and_validate_server_url(&conn.server_url)?;
    let token = conn.token.trim();
    if token.is_empty() {
        return Err("请先配置思源笔记 API Token。".to_string());
    }

    let safe_filename = sanitize_siyuan_asset_filename(filename, "png");
    let mut boundary = format!("----FolioBoundary{}", uuid::Uuid::new_v4().simple());
    while bytes
        .windows(boundary.len())
        .any(|w| w == boundary.as_bytes())
    {
        boundary = format!("----FolioBoundary{}", uuid::Uuid::new_v4().simple());
    }
    let body = build_multipart_asset_body(&boundary, &safe_filename, &clean_mime, bytes);

    let url = format!("{base}/api/asset/upload");
    let auth_header = format!("Token {token}");
    let client = build_siyuan_upload_client()?;
    let resp = client
        .post(&url)
        .header(
            CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header(AUTHORIZATION, &auth_header)
        .body(body)
        .send()
        .await
        .map_err(|e| {
            let msg = if e.is_timeout() {
                "上传插图至思源笔记超时，请确认思源笔记正在运行。".to_string()
            } else {
                format!("上传插图至思源笔记失败: {e}")
            };
            redact_secrets(&msg, &[token, &auth_header])
        })?;

    let status = resp.status().as_u16();
    if matches!(status, 401 | 403) {
        return Err("思源笔记 API Token 无效或未授权。".to_string());
    }
    if !(200..300).contains(&status) {
        let body_text = resp.text().await.unwrap_or_default();
        let detail = if body_text.trim().is_empty() {
            format!("上传插图至思源笔记失败（HTTP {status}）。")
        } else {
            let snippet: String = body_text.trim().chars().take(160).collect();
            format!("上传插图至思源笔记失败（HTTP {status}）：{snippet}")
        };
        return Err(redact_secrets(&detail, &[token, &auth_header]));
    }

    let json: Value = resp.json().await.map_err(|e| {
        redact_secrets(
            &format!("解析思源插图上传响应失败: {e}"),
            &[token, &auth_header],
        )
    })?;
    if let Some(code) = json.get("code").and_then(Value::as_i64) {
        if code != 0 {
            let raw_msg = json
                .get("msg")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("思源笔记插图上传错误（code {code}）。"));
            return Err(redact_secrets(&raw_msg, &[token, &auth_header]));
        }
    }

    let succ_map = json
        .get("data")
        .and_then(|d| d.get("succMap"))
        .and_then(Value::as_object);
    if let Some(map) = succ_map {
        if let Some(path) = map
            .get(&safe_filename)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            return Ok(path.trim().to_string());
        }
        if let Some(path) = map
            .values()
            .filter_map(Value::as_str)
            .map(str::trim)
            .find(|s| !s.is_empty())
        {
            return Ok(path.to_string());
        }
    }

    Err("思源笔记未返回上传后的插图资源路径。".to_string())
}

#[derive(Debug, Clone)]
struct FolioImageSpan {
    start: usize,
    end: usize,
    alt: String,
    url: String,
}

fn collect_folio_epub_image_spans(text: &str) -> Vec<FolioImageSpan> {
    if !text.contains(FOLIO_EPUB_SCHEME) {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            if let Some((alt, dest, end_idx)) = parse_markdown_image_at(text, i) {
                if dest.starts_with(FOLIO_EPUB_SCHEME) {
                    out.push(FolioImageSpan {
                        start: i,
                        end: end_idx,
                        alt: alt.to_string(),
                        url: dest.to_string(),
                    });
                    i = end_idx;
                    continue;
                }
            }
        }
        let ch = text[i..].chars().next().unwrap();
        i += ch.len_utf8();
    }
    out
}

/// Strips `folio-epub://` image syntax cleanly when copying without SiYuan asset upload.
pub fn strip_folio_epub_images_for_plain_copy(body: &str) -> String {
    if !body.contains(FOLIO_EPUB_SCHEME) {
        return body.to_string();
    }
    let mut kept_lines: Vec<String> = Vec::new();
    let mut prev_blank = false;
    for raw_line in body.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            if !kept_lines.is_empty() && !prev_blank {
                kept_lines.push(String::new());
                prev_blank = true;
            }
            continue;
        }
        if let Some((_, dest, end_idx)) = parse_markdown_image_at(trimmed, 0) {
            if end_idx == trimmed.len() && dest.starts_with(FOLIO_EPUB_SCHEME) {
                continue;
            }
        }
        let line_clean = if raw_line.contains(FOLIO_EPUB_SCHEME) {
            let spans = collect_folio_epub_image_spans(raw_line);
            let mut out = String::with_capacity(raw_line.len());
            let mut cursor = 0usize;
            for sp in spans {
                out.push_str(&raw_line[cursor..sp.start]);
                cursor = sp.end;
            }
            out.push_str(&raw_line[cursor..]);
            out.trim_end().to_string()
        } else {
            raw_line.to_string()
        };
        if !line_clean.trim().is_empty() {
            kept_lines.push(line_clean);
            prev_blank = false;
        }
    }
    while kept_lines.last().is_some_and(|l| l.is_empty()) {
        kept_lines.pop();
    }
    kept_lines.join("\n")
}

/// Uploads unique `folio-epub://` images found in `body` to SiYuan and replaces each link inline
/// in its exact paragraph position. Assets missing from the EPUB are stripped rather than leaking
/// broken `folio-epub://` URLs into SiYuan.
pub async fn resolve_epub_images_for_siyuan_with_reader<F>(
    conn: &SiYuanConnection,
    body: &str,
    mut read_asset: F,
) -> Result<(String, usize), String>
where
    F: FnMut(&str) -> Result<Option<(Vec<u8>, String, String)>, String>,
{
    let spans = collect_folio_epub_image_spans(body);
    if spans.is_empty() {
        return Ok((body.to_string(), 0));
    }

    // Deduplicate uploads per normalized zip_path within this card.
    let mut uploaded_by_key: HashMap<String, Option<String>> = HashMap::new();
    let mut uploaded_count = 0usize;

    for sp in &spans {
        let Ok(zip_path) = decode_folio_epub_url(&sp.url) else {
            continue;
        };
        let key = zip_path.to_ascii_lowercase();
        if uploaded_by_key.contains_key(&key) {
            continue;
        }
        match read_asset(&zip_path)? {
            Some((bytes, mime, filename)) => {
                let asset_path = upload_asset_to_siyuan(conn, &filename, &mime, &bytes).await?;
                uploaded_by_key.insert(key, Some(asset_path));
                uploaded_count += 1;
            }
            None => {
                uploaded_by_key.insert(key, None);
            }
        }
    }

    let mut out = String::with_capacity(body.len());
    let mut cursor = 0usize;
    let mut had_dropped = false;
    for sp in spans {
        out.push_str(&body[cursor..sp.start]);
        let resolved = decode_folio_epub_url(&sp.url)
            .ok()
            .and_then(|zp| uploaded_by_key.get(&zp.to_ascii_lowercase()))
            .and_then(|opt| opt.as_deref());
        if let Some(asset_path) = resolved {
            out.push_str(&format!("![{}]({asset_path})", sp.alt));
        } else {
            had_dropped = true;
        }
        cursor = sp.end;
    }
    out.push_str(&body[cursor..]);

    let final_body = if had_dropped {
        collapse_extra_blank_lines(&out)
    } else {
        out
    };
    Ok((final_body, uploaded_count))
}

fn collapse_extra_blank_lines(text: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    let mut prev_blank = false;
    for line in text.lines() {
        if line.trim().is_empty() {
            if !lines.is_empty() && !prev_blank {
                lines.push("");
                prev_blank = true;
            }
        } else {
            lines.push(line);
            prev_blank = false;
        }
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

fn read_epub_assets_for_book(
    db: &DbState,
    book_id: &str,
    zip_paths: &[String],
) -> Result<HashMap<String, (Vec<u8>, String, String)>, String> {
    if zip_paths.is_empty() {
        return Ok(HashMap::new());
    }
    let epub_rel: Option<String> = {
        let conn = db.lock_conn()?;
        conn.query_row(
            "SELECT epub_path FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("查询书籍路径失败: {e}"))?
    };
    let Some(rel) = epub_rel else {
        return Ok(HashMap::new());
    };
    let epub_abs = db.resolve_data_subpath(&rel)?;
    if !epub_abs.is_file() {
        return Ok(HashMap::new());
    }
    let file = std::fs::File::open(&epub_abs)
        .map_err(|e| format!("打开本地 EPUB 文件失败: {e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("解析本地 EPUB 压缩包失败: {e}"))?;

    let mut out = HashMap::new();
    for raw_zp in zip_paths {
        let Ok(clean_zp) = validate_zip_entry_name(raw_zp) else {
            continue;
        };
        let key = clean_zp.to_ascii_lowercase();
        if out.contains_key(&key) {
            continue;
        }
        let Ok(bytes) = read_zip_entry_bytes(&mut archive, &clean_zp, MAX_SIYUAN_ASSET_BYTES) else {
            continue;
        };
        if bytes.is_empty() {
            continue;
        }
        let (ext, mime) = infer_image_ext_and_mime("", &clean_zp, &bytes);
        if !mime.starts_with("image/") {
            continue;
        }
        let filename = sanitize_siyuan_asset_filename(&clean_zp, ext);
        out.insert(key, (bytes, mime.to_string(), filename));
    }
    Ok(out)
}

pub async fn resolve_epub_images_for_siyuan(
    conn: &SiYuanConnection,
    db: &DbState,
    book_id: &str,
    body: &str,
) -> Result<(String, usize), String> {
    let spans = collect_folio_epub_image_spans(body);
    if spans.is_empty() {
        return Ok((body.to_string(), 0));
    }
    let unique_paths: Vec<String> = spans
        .iter()
        .filter_map(|sp| decode_folio_epub_url(&sp.url).ok())
        .collect();
    let mut loaded = read_epub_assets_for_book(db, book_id, &unique_paths)?;
    resolve_epub_images_for_siyuan_with_reader(conn, body, |zip_path| {
        Ok(loaded.remove(&zip_path.to_ascii_lowercase()))
    })
    .await
}

pub async fn siyuan_request_raw(
    conn: &SiYuanConnection,
    endpoint: &str,
    payload: &Value,
) -> Result<Value, String> {
    let client = build_siyuan_client()?;
    siyuan_request_with_client(&client, conn, endpoint, payload).await
}

async fn siyuan_request_with_client(
    client: &Client,
    conn: &SiYuanConnection,
    endpoint: &str,
    payload: &Value,
) -> Result<Value, String> {
    let base = normalize_and_validate_server_url(&conn.server_url)?;
    let token = conn.token.trim();
    if token.is_empty() {
        return Err("请先配置思源笔记 API Token。".to_string());
    }

    let url = format!("{base}{endpoint}");
    let auth_header = format!("Token {token}");

    let resp = client
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, &auth_header)
        .json(payload)
        .send()
        .await
        .map_err(|e| {
            let msg = if e.is_timeout() {
                "连接思源笔记超时，请确认思源笔记正在运行。".to_string()
            } else {
                format!("无法连接思源笔记，请确认已开启伺服（设置 → 关于 → 网络伺服）: {e}")
            };
            redact_secrets(&msg, &[token, &auth_header])
        })?;

    let status = resp.status().as_u16();
    if matches!(status, 401 | 403) {
        return Err("思源笔记 API Token 无效或未授权。".to_string());
    }
    if !(200..300).contains(&status) {
        let body_text = resp.text().await.unwrap_or_default();
        let detail = if body_text.trim().is_empty() {
            format!("思源笔记请求失败（HTTP {status}）。")
        } else {
            let snippet: String = body_text.trim().chars().take(160).collect();
            format!("思源笔记请求失败（HTTP {status}）：{snippet}")
        };
        return Err(redact_secrets(&detail, &[token, &auth_header]));
    }

    let json: Value = resp.json().await.map_err(|e| {
        redact_secrets(
            &format!("解析思源笔记响应失败: {e}"),
            &[token, &auth_header],
        )
    })?;

    if let Some(code) = json.get("code").and_then(Value::as_i64) {
        if code != 0 {
            let raw_msg = json
                .get("msg")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("思源笔记接口错误（code {code}）。"));
            return Err(redact_secrets(&raw_msg, &[token, &auth_header]));
        }
    }

    Ok(json.get("data").cloned().unwrap_or(Value::Null))
}

pub async fn probe_siyuan_version(conn: &SiYuanConnection) -> Result<String, String> {
    let data = siyuan_request_raw(conn, "/api/system/version", &json!({})).await?;
    Ok(data.as_str().unwrap_or("").to_string())
}

pub async fn query_siyuan_sql(
    conn: &SiYuanConnection,
    stmt: &str,
) -> Result<Vec<Value>, String> {
    query_siyuan_sql_with_client(conn, None, stmt).await
}

async fn query_siyuan_sql_with_client(
    conn: &SiYuanConnection,
    client: Option<&Client>,
    stmt: &str,
) -> Result<Vec<Value>, String> {
    let payload = json!({ "stmt": stmt });
    let data = match client {
        Some(c) => siyuan_request_with_client(c, conn, "/api/query/sql", &payload).await?,
        None => siyuan_request_raw(conn, "/api/query/sql", &payload).await?,
    };
    Ok(data.as_array().cloned().unwrap_or_default())
}

pub async fn list_siyuan_notebooks(
    conn: &SiYuanConnection,
) -> Result<Vec<SiYuanNotebook>, String> {
    let data = siyuan_request_raw(conn, "/api/notebook/lsNotebooks", &json!({})).await?;
    let raw = data
        .get("notebooks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut open = Vec::new();
    for entry in raw {
        if let Ok(nb) = serde_json::from_value::<SiYuanNotebook>(entry) {
            if !nb.closed && !nb.id.is_empty() {
                open.push(nb);
            }
        }
    }
    Ok(open)
}

pub async fn list_siyuan_databases(
    conn: &SiYuanConnection,
) -> Result<Vec<SiYuanDatabaseInfo>, String> {
    let sql = "SELECT id, box, root_id, hpath, content, markdown, updated FROM blocks WHERE type = 'av' ORDER BY updated DESC LIMIT 300";
    let search_payload = json!({ "keyword": "", "excludes": [], "includeViewMatches": false });
    let (rows_res, search_res) = tokio::join!(
        query_siyuan_sql(conn, sql),
        siyuan_request_raw(conn, "/api/av/searchAttributeView", &search_payload)
    );

    let rows = rows_res?;
    let mut exact_name_by_av_id: HashMap<String, String> = HashMap::new();
    if let Ok(search_val) = search_res {
        if let Some(views) = search_val
            .get("results")
            .or_else(|| search_val.get("views"))
            .and_then(Value::as_array)
        {
            for view in views {
                let av_id = view.get("avID").and_then(Value::as_str).unwrap_or("");
                let av_name = view
                    .get("avName")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if !av_id.is_empty() && !av_name.is_empty() {
                    exact_name_by_av_id.insert(av_id.to_string(), av_name.to_string());
                }
            }
        }
    }

    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for row in rows {
        let markdown = row.get("markdown").and_then(Value::as_str).unwrap_or("");
        let Some(av_id) = parse_av_id_from_markdown(markdown) else {
            continue;
        };
        if !seen.insert(av_id.clone()) {
            continue;
        }
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let box_id = row
            .get("box")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let root_id = row
            .get("root_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let hpath = row
            .get("hpath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let content = row.get("content").and_then(Value::as_str).unwrap_or("");
        let updated = row
            .get("updated")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let av_name = exact_name_by_av_id
            .get(&av_id)
            .cloned()
            .unwrap_or_else(|| {
                let parsed = parse_av_name_from_row(content, &hpath);
                if parsed.is_empty() {
                    av_id.clone()
                } else {
                    parsed
                }
            });

        result.push(SiYuanDatabaseInfo {
            av_id,
            av_block_id: id,
            av_name,
            box_id,
            root_id,
            hpath,
            updated,
        });
    }

    Ok(result)
}

struct BookDbResolution {
    binding: Option<SiYuanBookBinding>,
    changed: bool,
    verified_live: bool,
}

async fn resolve_book_database_remote(
    conn: &SiYuanConnection,
    book_name: &str,
    saved: Option<SiYuanBookBinding>,
) -> Result<BookDbResolution, String> {
    let databases = list_siyuan_databases(conn).await?;
    if let Some(existing) = saved {
        if let Some(live) = databases.iter().find(|d| d.av_id == existing.av_id) {
            let refreshed = SiYuanBookBinding {
                av_id: live.av_id.clone(),
                av_block_id: live.av_block_id.clone(),
                av_name: live.av_name.clone(),
                box_id: live.box_id.clone(),
                hpath: live.hpath.clone(),
                root_id: Some(live.root_id.clone()),
            };
            let changed = refreshed != existing;
            return Ok(BookDbResolution {
                binding: Some(refreshed),
                changed,
                verified_live: true,
            });
        }
        return Ok(BookDbResolution {
            binding: Some(existing),
            changed: false,
            verified_live: false,
        });
    }

    if let Some(matched) = match_book_database(book_name, &databases) {
        let binding = SiYuanBookBinding {
            av_id: matched.av_id.clone(),
            av_block_id: matched.av_block_id.clone(),
            av_name: matched.av_name.clone(),
            box_id: matched.box_id.clone(),
            hpath: matched.hpath.clone(),
            root_id: Some(matched.root_id.clone()),
        };
        return Ok(BookDbResolution {
            binding: Some(binding),
            changed: true,
            verified_live: true,
        });
    }

    Ok(BookDbResolution {
        binding: None,
        changed: false,
        verified_live: false,
    })
}

struct ExistingBookDoc {
    id: String,
    box_id: String,
    hpath: String,
}

async fn find_existing_book_doc(
    conn: &SiYuanConnection,
    book_name: &str,
    notebooks: &[SiYuanNotebook],
    exclude_doc_id: Option<&str>,
) -> Result<Option<ExistingBookDoc>, String> {
    let display_name = format_book_display_name(book_name);
    let open_ids: HashSet<&str> = notebooks.iter().map(|nb| nb.id.as_str()).collect();
    let sql = format!(
        "SELECT id, box, hpath, content, updated FROM blocks WHERE type = 'd' AND content = '{}' ORDER BY updated DESC LIMIT 5",
        sql_escape(&display_name)
    );
    let rows = query_siyuan_sql(conn, &sql).await?;
    for row in rows {
        let id = row.get("id").and_then(Value::as_str).unwrap_or("");
        let box_id = row.get("box").and_then(Value::as_str).unwrap_or("");
        if id.is_empty() || exclude_doc_id == Some(id) {
            continue;
        }
        if !open_ids.is_empty() && !open_ids.contains(box_id) {
            continue;
        }
        let hpath = row
            .get("hpath")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("/{}", sanitize_doc_title(&display_name)));
        return Ok(Some(ExistingBookDoc {
            id: id.to_string(),
            box_id: box_id.to_string(),
            hpath,
        }));
    }
    Ok(None)
}

async fn find_existing_av_in_doc(
    conn: &SiYuanConnection,
    doc_id: &str,
    fallback_name: &str,
) -> Result<Option<SiYuanBookBinding>, String> {
    let sql = format!(
        "SELECT id, box, root_id, hpath, content, markdown FROM blocks WHERE root_id = '{}' AND type = 'av' ORDER BY updated DESC LIMIT 1",
        sql_escape(doc_id)
    );
    let rows = query_siyuan_sql(conn, &sql).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let markdown = row.get("markdown").and_then(Value::as_str).unwrap_or("");
    let Some(av_id) = parse_av_id_from_markdown(markdown) else {
        return Ok(None);
    };
    let av_block_id = row.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    if av_block_id.is_empty() {
        return Ok(None);
    }
    let box_id = row.get("box").and_then(Value::as_str).unwrap_or("").to_string();
    let hpath = row.get("hpath").and_then(Value::as_str).unwrap_or("").to_string();
    let content = row.get("content").and_then(Value::as_str).unwrap_or("");
    let parsed_name = parse_av_name_from_row(content, &hpath);
    let av_name = if parsed_name.is_empty() {
        fallback_name.to_string()
    } else {
        parsed_name
    };
    Ok(Some(SiYuanBookBinding {
        av_id,
        av_block_id,
        av_name,
        box_id,
        hpath,
        root_id: Some(doc_id.to_string()),
    }))
}

fn pick_book_database_notebook_id(notebooks: &[SiYuanNotebook], preferred_box: &str) -> String {
    let open_ids: HashSet<&str> = notebooks.iter().map(|nb| nb.id.as_str()).collect();
    if let Some(general) = notebooks.iter().find(|nb| nb.name == "通识") {
        return general.id.clone();
    }
    if !preferred_box.is_empty() && open_ids.contains(preferred_box) {
        return preferred_box.to_string();
    }
    notebooks
        .first()
        .map(|nb| nb.id.clone())
        .unwrap_or_default()
}

pub async fn create_book_database_in_siyuan(
    conn: &SiYuanConnection,
    book_name: &str,
    notebooks: &[SiYuanNotebook],
    preferred_box: &str,
    exclude_doc_id: Option<&str>,
) -> Result<(SiYuanBookBinding, bool), String> {
    let av_name = format_book_display_name(book_name);
    let mut doc_id = String::new();
    let mut box_id = String::new();
    let mut hpath = format!("/{}", sanitize_doc_title(&av_name));
    let mut prefer_prepend = false;

    if let Ok(Some(existing)) =
        find_existing_book_doc(conn, book_name, notebooks, exclude_doc_id).await
    {
        if let Ok(Some(existing_av)) = find_existing_av_in_doc(conn, &existing.id, &av_name).await {
            let _ = ensure_siyuan_database_named(conn, &existing_av.av_id, &av_name).await;
            return Ok((existing_av, false));
        }
        let existing_children = get_child_blocks(conn, &existing.id).await.unwrap_or_default();
        prefer_prepend = existing_children
            .iter()
            .all(|c| c.content.as_deref().map(str::trim).unwrap_or("").is_empty());
        doc_id = existing.id;
        box_id = existing.box_id;
        hpath = existing.hpath;
    }

    if doc_id.is_empty() {
        box_id = pick_book_database_notebook_id(notebooks, preferred_box);
        if box_id.is_empty() {
            return Err("思源笔记中没有已打开的笔记本，无法创建书籍数据库。".to_string());
        }
        let created = siyuan_request_raw(
            conn,
            "/api/filetree/createDocWithMd",
            &json!({
                "notebook": box_id,
                "path": hpath,
                "markdown": ""
            }),
        )
        .await?;
        let created_id = created
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "在思源笔记中创建书籍文档失败。".to_string())?
            .to_string();
        doc_id = created_id;
        prefer_prepend = true;
    }

    let av_id = generate_siyuan_id();
    let av_dom = format!(
        "<div data-type=\"NodeAttributeView\" data-av-id=\"{av_id}\" data-av-type=\"table\"></div>"
    );
    let insert_payload = json!({
        "parentID": doc_id,
        "dataType": "dom",
        "data": av_dom
    });
    let insert_res = if prefer_prepend {
        match siyuan_request_raw(conn, "/api/block/prependBlock", &insert_payload).await {
            Ok(v) => v,
            Err(_) => siyuan_request_raw(conn, "/api/block/appendBlock", &insert_payload).await?,
        }
    } else {
        siyuan_request_raw(conn, "/api/block/appendBlock", &insert_payload).await?
    };

    let mut av_block_id = extract_inserted_block_id(&insert_res, false);
    if av_block_id.is_none() {
        let children = get_child_blocks(conn, &doc_id).await.unwrap_or_default();
        av_block_id = children
            .iter()
            .rev()
            .find(|c| c.block_type.as_deref() == Some("av"))
            .or_else(|| {
                if prefer_prepend {
                    children.first()
                } else {
                    children.last()
                }
            })
            .map(|c| c.id.clone());
    }
    let av_block_id = av_block_id
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "已创建书籍数据库块，但未能读取其块 ID。".to_string())?;

    // Initialize the underlying Attribute View JSON storage and set its display name to 《Book Title》.
    let render_res = siyuan_request_raw(
        conn,
        "/api/av/renderAttributeView",
        &json!({
            "id": av_id,
            "createIfNotExist": true
        }),
    )
    .await?;

    if let Some(view_id) = render_res
        .get("viewID")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let _ = siyuan_request_raw(
            conn,
            "/api/attr/setBlockAttrs",
            &json!({
                "id": av_block_id,
                "attrs": { "custom-sy-av-view": view_id }
            }),
        )
        .await;
    }

    let _ = set_siyuan_database_name(conn, &av_id, &av_name).await;

    Ok((
        SiYuanBookBinding {
            av_id,
            av_block_id,
            av_name,
            box_id,
            hpath,
            root_id: Some(doc_id),
        },
        true,
    ))
}

async fn get_siyuan_database_name(
    conn: &SiYuanConnection,
    av_id: &str,
) -> Result<Option<String>, String> {
    if av_id.trim().is_empty() {
        return Ok(None);
    }
    let data = siyuan_request_raw(conn, "/api/av/getAttributeView", &json!({ "id": av_id })).await?;
    if let Some(name) = data
        .get("av")
        .and_then(|av| av.get("name"))
        .and_then(Value::as_str)
    {
        return Ok(Some(name.to_string()));
    }
    if let Some(name) = data.get("name").and_then(Value::as_str) {
        return Ok(Some(name.to_string()));
    }
    Ok(None)
}

async fn set_siyuan_database_name(
    conn: &SiYuanConnection,
    av_id: &str,
    av_name: &str,
) -> Result<(), String> {
    let clean_name = av_name.trim();
    if av_id.trim().is_empty() || clean_name.is_empty() {
        return Ok(());
    }
    let req_id = Utc::now().timestamp_millis();
    siyuan_request_raw(
        conn,
        "/api/transactions",
        &json!({
            "reqId": req_id,
            "session": "folio-reader",
            "app": "folio-reader",
            "transactions": [{
                "doOperations": [{
                    "action": "setAttrViewName",
                    "id": av_id,
                    "data": clean_name
                }],
                "undoOperations": []
            }]
        }),
    )
    .await?;

    // `/api/transactions` enqueues `setAttrViewName` onto SiYuan's async 50ms txQueue.
    // Poll briefly until persisted so subsequent `addAttributeViewBlocks` computes the real name
    // instead of "未命名".
    for _ in 0..12 {
        match get_siyuan_database_name(conn, av_id).await {
            Ok(Some(live_name)) if live_name.trim() == clean_name => return Ok(()),
            Ok(None) | Err(_) => return Ok(()),
            Ok(Some(_)) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
    Ok(())
}

/// Repairs a book database whose Attribute View `name` is empty (`""`, rendered as "未命名" in SiYuan).
/// Never overwrites a database that already has a non-empty name.
async fn ensure_siyuan_database_named(
    conn: &SiYuanConnection,
    av_id: &str,
    expected_name: &str,
) -> Result<(), String> {
    let clean_name = expected_name.trim();
    if av_id.trim().is_empty() || clean_name.is_empty() {
        return Ok(());
    }
    if let Ok(Some(live_name)) = get_siyuan_database_name(conn, av_id).await {
        if live_name.trim().is_empty() {
            let _ = set_siyuan_database_name(conn, av_id, clean_name).await;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn ensure_book_database_for_note(
    conn: &SiYuanConnection,
    book_name: &str,
    preloaded_notebooks: Option<&[SiYuanNotebook]>,
    preferred_box: &str,
    exclude_doc_id: Option<&str>,
    reload_binding: Option<&BindingReloadFn>,
    save_binding: Option<&BindingSaveFn>,
    ignore_saved_binding: bool,
) -> Result<(SiYuanBookBinding, bool), String> {
    let _guard = book_db_init_lock().lock().await;

    if !ignore_saved_binding {
        if let Some(reload_fn) = reload_binding {
            if let Some(saved) = reload_fn() {
                return Ok((saved, false));
            }
        }
    }

    if let Ok(resolved) = resolve_book_database_remote(conn, book_name, None).await {
        if let Some(found) = resolved.binding {
            if let Some(save_fn) = save_binding {
                save_fn(&found);
            }
            return Ok((found, false));
        }
    }

    let owned_notebooks;
    let notebooks = match preloaded_notebooks {
        Some(nbs) => nbs,
        None => {
            owned_notebooks = list_siyuan_notebooks(conn).await?;
            &owned_notebooks
        }
    };

    let (binding, created) =
        create_book_database_in_siyuan(conn, book_name, notebooks, preferred_box, exclude_doc_id)
            .await?;
    if let Some(save_fn) = save_binding {
        save_fn(&binding);
    }
    Ok((binding, created))
}

async fn get_child_blocks(
    conn: &SiYuanConnection,
    parent_id: &str,
) -> Result<Vec<ChildBlock>, String> {
    get_child_blocks_with_client(conn, None, parent_id).await
}

async fn get_child_blocks_with_client(
    conn: &SiYuanConnection,
    client: Option<&Client>,
    parent_id: &str,
) -> Result<Vec<ChildBlock>, String> {
    let payload = json!({ "id": parent_id });
    let data = match client {
        Some(c) => siyuan_request_with_client(c, conn, "/api/block/getChildBlocks", &payload).await?,
        None => siyuan_request_raw(conn, "/api/block/getChildBlocks", &payload).await?,
    };
    let Some(arr) = data.as_array() else {
        return Ok(Vec::new());
    };
    let mut children = Vec::new();
    for entry in arr {
        if let Some(id_str) = entry.as_str() {
            if !id_str.is_empty() {
                children.push(ChildBlock {
                    id: id_str.to_string(),
                    block_type: None,
                    subtype: None,
                    content: None,
                });
            }
        } else if let Some(obj) = entry.as_object() {
            let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
            if !id.is_empty() {
                children.push(ChildBlock {
                    id: id.to_string(),
                    block_type: obj.get("type").and_then(Value::as_str).map(String::from),
                    subtype: obj
                        .get("subType")
                        .or_else(|| obj.get("subtype"))
                        .and_then(Value::as_str)
                        .map(String::from),
                    content: obj
                        .get("content")
                        .or_else(|| obj.get("markdown"))
                        .and_then(Value::as_str)
                        .map(String::from),
                });
            }
        }
    }
    Ok(children)
}

async fn add_block_to_siyuan_database(
    conn: &SiYuanConnection,
    av_id: &str,
    av_block_id: &str,
    block_id: &str,
    existing_ial: Option<&str>,
    expected_av_name: Option<&str>,
) -> Result<bool, String> {
    if let Some(name) = expected_av_name {
        let _ = ensure_siyuan_database_named(conn, av_id, name).await;
    }

    if let Some(ial) = existing_ial {
        if ial_contains_av_id(ial, av_id) {
            return Ok(true);
        }
    }

    if let Ok(attrs) =
        siyuan_request_raw(conn, "/api/attr/getBlockAttrs", &json!({ "id": block_id })).await
    {
        let avs = attrs
            .get("custom-avs")
            .and_then(Value::as_str)
            .unwrap_or("");
        if avs.split(',').map(str::trim).any(|id| id == av_id) {
            return Ok(true);
        }
    }

    siyuan_request_raw(
        conn,
        "/api/av/addAttributeViewBlocks",
        &json!({
            "avID": av_id,
            "blockID": av_block_id,
            "srcs": [{ "id": block_id, "isDetached": false }]
        }),
    )
    .await?;

    Ok(true)
}

fn pick_default_notebook_id(
    notebooks: &[SiYuanNotebook],
    book_binding: Option<&SiYuanBookBinding>,
) -> String {
    let open_ids: HashSet<&str> = notebooks.iter().map(|nb| nb.id.as_str()).collect();
    if let Some(binding) = book_binding {
        if !binding.box_id.is_empty() && open_ids.contains(binding.box_id.as_str()) {
            return binding.box_id.clone();
        }
    }
    if let Some(general) = notebooks.iter().find(|nb| nb.name == "通识") {
        return general.id.clone();
    }
    notebooks
        .first()
        .map(|nb| nb.id.clone())
        .unwrap_or_default()
}

async fn find_topic_documents(
    conn: &SiYuanConnection,
    topic: &str,
    notebooks: &[SiYuanNotebook],
    preferred_box: &str,
) -> Result<Vec<TopicDocCandidateInternal>, String> {
    let clean_topic = topic.trim();
    if clean_topic.is_empty() {
        return Ok(Vec::new());
    }

    let notebook_names: HashMap<&str, &str> = notebooks
        .iter()
        .map(|nb| (nb.id.as_str(), nb.name.as_str()))
        .collect();
    let sql = format!(
        "SELECT id, box, hpath, content, alias, updated FROM blocks WHERE type = 'd' AND (content = '{}' OR alias LIKE '%{}%') ORDER BY updated DESC LIMIT 30",
        sql_escape(clean_topic),
        sql_escape(clean_topic)
    );
    let rows = query_siyuan_sql(conn, &sql).await?;

    let mut matched = Vec::new();
    for row in rows {
        let id = row.get("id").and_then(Value::as_str).unwrap_or("");
        let box_id = row.get("box").and_then(Value::as_str).unwrap_or("");
        if id.is_empty() {
            continue;
        }
        if !notebook_names.is_empty() && !notebook_names.contains_key(box_id) {
            continue;
        }
        let content = row
            .get("content")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let alias = row
            .get("alias")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let is_title_match = content == clean_topic;
        let is_alias_match =
            !is_title_match && split_siyuan_aliases(alias).iter().any(|a| a == clean_topic);
        if !is_title_match && !is_alias_match {
            continue;
        }
        let hpath = row
            .get("hpath")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("/{content}"));
        let updated = row
            .get("updated")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let notebook_name = notebook_names
            .get(box_id)
            .copied()
            .unwrap_or(box_id)
            .to_string();

        matched.push(TopicDocCandidateInternal {
            id: id.to_string(),
            box_id: box_id.to_string(),
            notebook_name,
            hpath,
            title: content.to_string(),
            updated,
            match_kind_title: is_title_match,
        });
    }

    matched.sort_by(|a, b| {
        b.match_kind_title
            .cmp(&a.match_kind_title)
            .then_with(|| {
                let a_pref = !preferred_box.is_empty() && a.box_id == preferred_box;
                let b_pref = !preferred_box.is_empty() && b.box_id == preferred_box;
                b_pref.cmp(&a_pref)
            })
            .then_with(|| b.updated.cmp(&a.updated))
    });

    Ok(matched)
}

async fn resolve_heading_block_in_doc(
    conn: &SiYuanConnection,
    doc_id: &str,
    clean_title: &str,
    heading_level: u8,
    search_from_end: bool,
) -> Result<Option<String>, String> {
    let expected_subtype = heading_subtype(heading_level);
    let children = get_child_blocks(conn, doc_id).await.unwrap_or_default();
    let iter: Box<dyn Iterator<Item = &ChildBlock>> = if search_from_end {
        Box::new(children.iter().rev())
    } else {
        Box::new(children.iter())
    };
    for child in iter {
        let is_expected_heading = child.block_type.as_deref() == Some("h")
            && match child.subtype.as_deref() {
                None => true,
                Some(sub) => sub.eq_ignore_ascii_case(expected_subtype),
            };
        let content_matches = child.content.as_deref().map_or(true, |c| {
            let trimmed = c.trim();
            trimmed.is_empty()
                || trimmed == clean_title
                || trimmed.trim_start_matches('#').trim() == clean_title
        });
        if is_expected_heading && content_matches {
            return Ok(Some(child.id.clone()));
        }
    }

    let sql = format!(
        "SELECT id FROM blocks WHERE root_id = '{}' AND type = 'h' AND subtype = '{}' AND content = '{}' ORDER BY updated DESC LIMIT 1",
        sql_escape(doc_id),
        expected_subtype,
        sql_escape(clean_title)
    );
    let rows = query_siyuan_sql(conn, &sql).await?;
    Ok(rows
        .first()
        .and_then(|r| r.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from))
}

// =============================================================================
// SQLite Config & Binding Persistence (Never stores plaintext token!)
// =============================================================================

pub fn load_siyuan_config(db: &DbState) -> Result<SiYuanStoredConfig, String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![SIYUAN_CONFIG_KEY],
            |row| row.get(0),
        )
        .ok();
    match raw {
        Some(json_str) => serde_json::from_str(&json_str).or_else(|_| Ok(SiYuanStoredConfig::default())),
        None => Ok(SiYuanStoredConfig::default()),
    }
}

pub fn save_siyuan_config(db: &DbState, config: &SiYuanStoredConfig) -> Result<(), String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let json_str = serde_json::to_string(config).map_err(|e| format!("序列化思源配置失败: {e}"))?;
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![SIYUAN_CONFIG_KEY, json_str, now],
    )
    .map_err(|e| format!("保存思源配置失败: {e}"))?;
    Ok(())
}

pub fn load_siyuan_connection(db: &DbState) -> Result<(SiYuanStoredConfig, Option<SiYuanConnection>), String> {
    let config = load_siyuan_config(db)?;
    let token = load_dpapi_secret(&db.data_dir, SIYUAN_TOKEN_SECRET_NAME)?;
    let connection = token.map(|t| SiYuanConnection {
        server_url: config.server_url.clone(),
        token: t,
    });
    Ok((config, connection))
}

pub fn parse_stored_book_state(raw: &str) -> StoredBookSiYuanState {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return StoredBookSiYuanState::default();
    };
    let binding = val
        .get("binding")
        .and_then(|v| serde_json::from_value::<SiYuanBookBinding>(v.clone()).ok())
        .or_else(|| serde_json::from_value::<SiYuanBookBinding>(val.clone()).ok())
        .filter(|b| !b.av_id.is_empty() && !b.av_block_id.is_empty());

    let mut topic_memory = HashMap::new();
    if let Some(map) = val.get("topicMemory").and_then(Value::as_object) {
        for (k, v) in map {
            if let Some(doc_id) = v.as_str() {
                if !k.trim().is_empty() && !doc_id.is_empty() {
                    topic_memory.insert(k.trim().to_string(), doc_id.to_string());
                }
            }
        }
    }

    StoredBookSiYuanState {
        binding,
        topic_memory,
    }
}

pub fn serialize_stored_book_state(state: &StoredBookSiYuanState) -> Result<String, String> {
    let mut obj = serde_json::Map::new();
    if let Some(binding) = &state.binding {
        if let Value::Object(map) =
            serde_json::to_value(binding).map_err(|e| format!("序列化思源绑定失败: {e}"))?
        {
            for (k, v) in map {
                obj.insert(k, v);
            }
        }
    }
    if !state.topic_memory.is_empty() {
        obj.insert(
            "topicMemory".to_string(),
            serde_json::to_value(&state.topic_memory)
                .map_err(|e| format!("序列化思源主题记忆失败: {e}"))?,
        );
    }
    serde_json::to_string(&Value::Object(obj)).map_err(|e| format!("序列化思源状态失败: {e}"))
}

pub fn load_book_siyuan_state(db: &DbState, book_id: &str) -> Result<StoredBookSiYuanState, String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT binding_json FROM siyuan_bindings WHERE book_id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .ok();
    Ok(raw
        .as_deref()
        .map(parse_stored_book_state)
        .unwrap_or_default())
}

pub fn save_book_siyuan_state(
    db: &DbState,
    book_id: &str,
    state: &StoredBookSiYuanState,
) -> Result<(), String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    // Ensure book row exists before writing foreign-keyed `siyuan_bindings`.
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
            params![book_id],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if !exists {
        return Ok(());
    }
    let json_str = serialize_stored_book_state(state)?;
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO siyuan_bindings (book_id, binding_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(book_id) DO UPDATE SET binding_json = excluded.binding_json, updated_at = excluded.updated_at",
        params![book_id, json_str, now],
    )
    .map_err(|e| format!("保存思源书籍绑定失败: {e}"))?;
    Ok(())
}

pub fn lookup_book_title(db: &DbState, book_id: &str) -> Result<String, String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let title: Option<String> = conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .ok();
    Ok(title.unwrap_or_else(|| book_id.to_string()))
}

// =============================================================================
// High-level Service Operations (used by Tauri commands & unit tests)
// =============================================================================

pub async fn get_siyuan_status(db: &DbState) -> Result<SiYuanStatus, String> {
    let (config, maybe_conn) = load_siyuan_connection(db)?;
    let has_token = has_dpapi_secret(&db.data_dir, SIYUAN_TOKEN_SECRET_NAME);
    let connected = match maybe_conn {
        Some(conn) => probe_siyuan_version(&conn).await.is_ok(),
        None => false,
    };
    Ok(SiYuanStatus {
        connected,
        server_url: config.server_url,
        auto_backfill_on_copy: config.auto_backfill_on_copy,
        has_token,
    })
}

pub async fn configure_siyuan(
    db: &DbState,
    server_url: String,
    token: String,
    auto_backfill_on_copy: bool,
) -> Result<SiYuanStatus, String> {
    let normalized_url = normalize_and_validate_server_url(&server_url)?;
    let trimmed_token = token.trim();
    if !trimmed_token.is_empty() {
        save_dpapi_secret(&db.data_dir, SIYUAN_TOKEN_SECRET_NAME, trimmed_token)?;
    }

    let config = SiYuanStoredConfig {
        server_url: normalized_url.clone(),
        auto_backfill_on_copy,
    };
    save_siyuan_config(db, &config)?;

    let effective_token = if !trimmed_token.is_empty() {
        Some(trimmed_token.to_string())
    } else {
        load_dpapi_secret(&db.data_dir, SIYUAN_TOKEN_SECRET_NAME)?
    };
    let has_token = effective_token.is_some();
    let connected = match effective_token {
        Some(t) => probe_siyuan_version(&SiYuanConnection {
            server_url: normalized_url.clone(),
            token: t,
        })
        .await
        .is_ok(),
        None => false,
    };

    Ok(SiYuanStatus {
        connected,
        server_url: normalized_url,
        auto_backfill_on_copy,
        has_token,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn send_card_to_siyuan(
    db: &DbState,
    book_id: &str,
    title: &str,
    body: &str,
    topic_label: &str,
    level: Option<u8>,
    target_doc_id: Option<&str>,
    force_create_new: bool,
) -> Result<SendSiYuanCardResult, String> {
    let (_config, maybe_conn) = load_siyuan_connection(db)?;
    let conn = maybe_conn
        .ok_or_else(|| "尚未配置思源笔记连接，请先在设置中填写地址与 API Token。".to_string())?;

    let book_name = lookup_book_title(db, book_id)?;
    let mut stored_state = load_book_siyuan_state(db, book_id)?;

    let result = send_card_with_connection_inner(
        &conn,
        Some((db, book_id)),
        &book_name,
        &mut stored_state,
        title,
        body,
        topic_label,
        level,
        target_doc_id,
        force_create_new,
    )
    .await;

    // Merge updated binding / topic doc memory with latest DB state so concurrent calls don't clobber each other.
    if stored_state.binding.is_some() || !stored_state.topic_memory.is_empty() {
        let mut merged = load_book_siyuan_state(db, book_id).unwrap_or_default();
        if let Some(binding) = stored_state.binding {
            merged.binding = Some(binding);
        }
        for (k, v) in stored_state.topic_memory {
            merged.topic_memory.insert(k, v);
        }
        let _ = save_book_siyuan_state(db, book_id, &merged);
    }

    result
}

#[allow(clippy::too_many_arguments)]
pub async fn send_card_with_connection(
    conn: &SiYuanConnection,
    book_name: &str,
    book_state: &mut StoredBookSiYuanState,
    title: &str,
    body: &str,
    topic_label: &str,
    level: Option<u8>,
    target_doc_id: Option<&str>,
    force_create_new: bool,
) -> Result<SendSiYuanCardResult, String> {
    send_card_with_connection_inner(
        conn,
        None,
        book_name,
        book_state,
        title,
        body,
        topic_label,
        level,
        target_doc_id,
        force_create_new,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn send_card_with_connection_inner(
    conn: &SiYuanConnection,
    db_ctx: Option<(&DbState, &str)>,
    book_name: &str,
    book_state: &mut StoredBookSiYuanState,
    title: &str,
    body: &str,
    topic_label: &str,
    level: Option<u8>,
    target_doc_id: Option<&str>,
    force_create_new: bool,
) -> Result<SendSiYuanCardResult, String> {
    let heading_level = normalize_heading_level(level);
    let extracted = extract_topic_and_title_with_level(title, topic_label, body, "", heading_level);
    if extracted.topic.is_empty() {
        return Err("该笔记缺少【所属笔记】主题标签，无法匹配或新建思源文档。".to_string());
    }

    let (notebooks_res, db_res) = tokio::join!(
        list_siyuan_notebooks(conn),
        resolve_book_database_remote(conn, book_name, book_state.binding.clone())
    );
    let notebooks = notebooks_res?;
    let (mut book_db, mut book_db_verified_live) = match db_res {
        Ok(resolved) => {
            if resolved.changed && resolved.binding.is_some() {
                book_state.binding = resolved.binding.clone();
            }
            (resolved.binding, resolved.verified_live)
        }
        Err(_) => (book_state.binding.clone(), false),
    };

    let default_notebook_id = pick_default_notebook_id(&notebooks, book_db.as_ref());

    struct TargetDoc {
        id: String,
        box_id: String,
        hpath: String,
        title: String,
    }

    let mut target_doc: Option<TargetDoc> = None;

    if let Some(explicit_id) = target_doc_id.map(str::trim).filter(|s| !s.is_empty()) {
        let sql = format!(
            "SELECT id, box, hpath, content FROM blocks WHERE id = '{}' AND type = 'd' LIMIT 1",
            sql_escape(explicit_id)
        );
        let rows = query_siyuan_sql(conn, &sql).await?;
        if let Some(row) = rows.first() {
            target_doc = Some(TargetDoc {
                id: row
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or(explicit_id)
                    .to_string(),
                box_id: row
                    .get("box")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| default_notebook_id.clone()),
                hpath: row
                    .get("hpath")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("/{}", extracted.topic)),
                title: row
                    .get("content")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| extracted.topic.clone()),
            });
        } else {
            target_doc = Some(TargetDoc {
                id: explicit_id.to_string(),
                box_id: default_notebook_id.clone(),
                hpath: format!("/{}", extracted.topic),
                title: extracted.topic.clone(),
            });
        }
        book_state
            .topic_memory
            .insert(extracted.topic.clone(), explicit_id.to_string());
    } else if !force_create_new {
        let preferred_box = book_db
            .as_ref()
            .map(|b| b.box_id.as_str())
            .unwrap_or("");
        let matches =
            find_topic_documents(conn, &extracted.topic, &notebooks, preferred_box).await?;
        if matches.len() == 1 {
            let m = &matches[0];
            target_doc = Some(TargetDoc {
                id: m.id.clone(),
                box_id: m.box_id.clone(),
                hpath: m.hpath.clone(),
                title: m.title.clone(),
            });
        } else if matches.len() > 1 {
            let remembered_id = book_state
                .topic_memory
                .get(&extracted.topic)
                .map(String::as_str);
            if let Some(found) = remembered_id
                .and_then(|rid| matches.iter().find(|m| m.id == rid))
            {
                target_doc = Some(TargetDoc {
                    id: found.id.clone(),
                    box_id: found.box_id.clone(),
                    hpath: found.hpath.clone(),
                    title: found.title.clone(),
                });
            } else {
                let candidates = matches
                    .into_iter()
                    .map(|m| SiYuanCandidate {
                        id: m.id,
                        title: m.title,
                        hpath: m.hpath,
                        notebook_name: m.notebook_name,
                    })
                    .collect();
                return Ok(SendSiYuanCardResult {
                    status: "ambiguous".to_string(),
                    topic: extracted.topic,
                    doc_id: None,
                    block_id: None,
                    doc_title: None,
                    hpath: None,
                    database_linked: None,
                    candidates: Some(candidates),
                });
            }
        }
    }

    let status: String;
    let doc_id: String;
    let doc_title: String;
    let hpath: String;
    let note_box_id: String;
    let heading_block_id: Option<String>;
    let mut existing_ial: Option<String> = None;

    if let Some(target) = target_doc {
        doc_id = target.id;
        note_box_id = target.box_id;
        doc_title = if target.title.is_empty() {
            extracted.topic.clone()
        } else {
            target.title
        };
        hpath = if target.hpath.is_empty() {
            format!("/{doc_title}")
        } else {
            target.hpath
        };

        // Check for duplicate H5/H6 heading + matching distinctive body snippet inside the same doc.
        let dup_sql = format!(
            "SELECT id, ial FROM blocks WHERE root_id = '{}' AND type = 'h' AND subtype IN ('h5', 'h6') AND content = '{}' LIMIT 20",
            sql_escape(&doc_id),
            sql_escape(&extracted.clean_title)
        );
        let existing_headings = query_siyuan_sql(conn, &dup_sql).await?;
        let mut matched_dup: Option<(String, String)> = None;

        if !existing_headings.is_empty() {
            let body_snippet = extract_distinctive_body_snippet(body);
            if body_snippet.is_empty() {
                if let Some(first) = existing_headings.first() {
                    let id = first.get("id").and_then(Value::as_str).unwrap_or("");
                    if !id.is_empty() {
                        let ial = first
                            .get("ial")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        matched_dup = Some((id.to_string(), ial));
                    }
                }
            } else {
                let doc_children = get_child_blocks(conn, &doc_id).await?;
                for heading in &existing_headings {
                    let hid = heading.get("id").and_then(Value::as_str).unwrap_or("");
                    if hid.is_empty() {
                        continue;
                    }
                    let Some(idx) = doc_children.iter().position(|c| c.id == hid) else {
                        continue;
                    };
                    let end = (idx + 7).min(doc_children.len());
                    let mut body_matched = false;
                    for child in &doc_children[idx + 1..end] {
                        if child.block_type.as_deref() == Some("h") {
                            break;
                        }
                        if child
                            .content
                            .as_deref()
                            .is_some_and(|c| c.contains(&body_snippet))
                        {
                            body_matched = true;
                            break;
                        }
                    }
                    if body_matched {
                        let ial = heading
                            .get("ial")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        matched_dup = Some((hid.to_string(), ial));
                        break;
                    }
                }
            }
        }

        if let Some((dup_id, ial)) = matched_dup {
            status = "duplicate".to_string();
            heading_block_id = Some(dup_id);
            existing_ial = Some(ial);
        } else {
            let markdown_to_send = if extracted.formatted_body.contains(FOLIO_EPUB_SCHEME) {
                if let Some((db, book_id)) = db_ctx {
                    let (resolved_body, _) = resolve_epub_images_for_siyuan(
                        conn,
                        db,
                        book_id,
                        &extracted.formatted_body,
                    )
                    .await?;
                    format_heading_markdown(heading_level, &extracted.clean_title, &resolved_body)
                } else {
                    extracted.full_markdown.clone()
                }
            } else {
                extracted.full_markdown.clone()
            };
            let append_res = siyuan_request_raw(
                conn,
                "/api/block/appendBlock",
                &json!({
                    "parentID": doc_id,
                    "dataType": "markdown",
                    "data": markdown_to_send
                }),
            )
            .await?;
            let resolved = extract_inserted_block_id(&append_res, true);
            heading_block_id = match resolved {
                Some(id) => Some(id),
                None => resolve_heading_block_in_doc(
                    conn,
                    &doc_id,
                    &extracted.clean_title,
                    heading_level,
                    true,
                )
                .await
                .ok()
                .flatten(),
            };
            status = "appended".to_string();
        }
    } else {
        if default_notebook_id.is_empty() {
            return Err("思源笔记中没有已打开的笔记本，无法创建新文档。".to_string());
        }
        let safe_path = format!("/{}", sanitize_doc_title(&extracted.topic));
        let markdown_to_send = if extracted.formatted_body.contains(FOLIO_EPUB_SCHEME) {
            if let Some((db, book_id)) = db_ctx {
                let (resolved_body, _) = resolve_epub_images_for_siyuan(
                    conn,
                    db,
                    book_id,
                    &extracted.formatted_body,
                )
                .await?;
                format_heading_markdown(heading_level, &extracted.clean_title, &resolved_body)
            } else {
                extracted.full_markdown.clone()
            }
        } else {
            extracted.full_markdown.clone()
        };
        let created = siyuan_request_raw(
            conn,
            "/api/filetree/createDocWithMd",
            &json!({
                "notebook": default_notebook_id,
                "path": safe_path,
                "markdown": markdown_to_send
            }),
        )
        .await?;
        let created_id = created
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "在思源笔记中创建文档失败。".to_string())?
            .to_string();
        doc_id = created_id;
        note_box_id = default_notebook_id.clone();
        doc_title = extracted.topic.clone();
        hpath = safe_path;
        status = "created".to_string();
        heading_block_id = resolve_heading_block_in_doc(
            conn,
            &doc_id,
            &extracted.clean_title,
            heading_level,
            false,
        )
        .await
        .ok()
        .flatten();
    }

    let mut database_linked = false;
    if let Some(block_id) = heading_block_id.as_deref() {
        if book_db.is_none() {
            if let Ok((ensured, _)) = ensure_book_database_for_send(
                conn,
                db_ctx,
                book_name,
                &notebooks,
                &note_box_id,
                Some(doc_id.as_str()),
                false,
            )
            .await
            {
                book_state.binding = Some(ensured.clone());
                book_db = Some(ensured);
                book_db_verified_live = true;
            }
        }

        if let Some(binding) = book_db.as_ref() {
            let canonical_book_name = format_book_display_name(book_name);
            match add_block_to_siyuan_database(
                conn,
                &binding.av_id,
                &binding.av_block_id,
                block_id,
                existing_ial.as_deref(),
                Some(&canonical_book_name),
            )
            .await
            {
                Ok(linked) => {
                    database_linked = linked;
                }
                Err(_) if !book_db_verified_live => {
                    // Saved binding was not found in live SiYuan databases and failed to link
                    // (e.g. deleted in SiYuan). Re-resolve or recreate the book database once.
                    if let Ok((recreated, _)) = ensure_book_database_for_send(
                        conn,
                        db_ctx,
                        book_name,
                        &notebooks,
                        &note_box_id,
                        Some(doc_id.as_str()),
                        true,
                    )
                    .await
                    {
                        book_state.binding = Some(recreated.clone());
                        let recreated_name = if recreated.av_name.trim().is_empty() {
                            format_book_display_name(book_name)
                        } else {
                            recreated.av_name.clone()
                        };
                        if let Ok(linked) = add_block_to_siyuan_database(
                            conn,
                            &recreated.av_id,
                            &recreated.av_block_id,
                            block_id,
                            None,
                            Some(&recreated_name),
                        )
                        .await
                        {
                            database_linked = linked;
                        }
                    }
                }
                Err(_) => {}
            }
        }
    }

    Ok(SendSiYuanCardResult {
        status,
        topic: extracted.topic,
        doc_id: Some(doc_id),
        block_id: heading_block_id,
        doc_title: Some(doc_title),
        hpath: Some(hpath),
        database_linked: Some(database_linked),
        candidates: None,
    })
}

async fn ensure_book_database_for_send(
    conn: &SiYuanConnection,
    db_ctx: Option<(&DbState, &str)>,
    book_name: &str,
    notebooks: &[SiYuanNotebook],
    preferred_box: &str,
    exclude_doc_id: Option<&str>,
    ignore_saved_binding: bool,
) -> Result<(SiYuanBookBinding, bool), String> {
    let _guard = book_db_init_lock().lock().await;

    if !ignore_saved_binding {
        if let Some((db, book_id)) = db_ctx {
            if let Ok(state) = load_book_siyuan_state(db, book_id) {
                if let Some(saved) = state.binding {
                    return Ok((saved, false));
                }
            }
        }
    }

    if let Ok(resolved) = resolve_book_database_remote(conn, book_name, None).await {
        if let Some(found) = resolved.binding {
            persist_book_binding_if_db(db_ctx, &found);
            return Ok((found, false));
        }
    }

    let (binding, created) =
        create_book_database_in_siyuan(conn, book_name, notebooks, preferred_box, exclude_doc_id)
            .await?;
    persist_book_binding_if_db(db_ctx, &binding);
    Ok((binding, created))
}

fn persist_book_binding_if_db(db_ctx: Option<(&DbState, &str)>, binding: &SiYuanBookBinding) {
    if let Some((db, book_id)) = db_ctx {
        let mut latest = load_book_siyuan_state(db, book_id).unwrap_or_default();
        latest.binding = Some(binding.clone());
        let _ = save_book_siyuan_state(db, book_id, &latest);
    }
}

/// Validates a SiYuan block/document ID and builds a safe `siyuan://blocks/<id>` deep link.
pub fn build_siyuan_block_uri(block_id: &str) -> Result<String, String> {
    let trimmed = block_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("无效的思源笔记块 ID。".to_string());
    }
    Ok(format!("siyuan://blocks/{trimmed}"))
}

pub fn notify_card_copied_with_callback(
    db: &DbState,
    backfill: &Arc<BackfillManager>,
    book_id: String,
    title: String,
    body: String,
    topic_label: String,
    emit: Arc<dyn Fn(SiYuanBackfillEvent) + Send + Sync>,
) -> Result<(), String> {
    notify_card_copied_with_hooks(db, backfill, book_id, title, body, topic_label, emit, None, None)
}

#[allow(clippy::too_many_arguments)]
pub fn notify_card_copied_with_hooks(
    db: &DbState,
    backfill: &Arc<BackfillManager>,
    book_id: String,
    title: String,
    body: String,
    topic_label: String,
    emit: Arc<dyn Fn(SiYuanBackfillEvent) + Send + Sync>,
    reload_binding: Option<BindingReloadFn>,
    save_binding: Option<BindingSaveFn>,
) -> Result<(), String> {
    let (config, maybe_conn) = load_siyuan_connection(db)?;
    if !config.auto_backfill_on_copy {
        return Ok(());
    }
    let Some(conn) = maybe_conn else {
        return Ok(());
    };
    let book_name = lookup_book_title(db, &book_id)?;
    let stored_state = load_book_siyuan_state(db, &book_id)?;
    backfill.start_watch_with_options(
        conn,
        book_id,
        book_name,
        stored_state.binding,
        title,
        body,
        topic_label,
        DEFAULT_BACKFILL_POLL_INTERVAL,
        DEFAULT_BACKFILL_TIMEOUT,
        emit,
        reload_binding,
        save_binding,
        Some(Arc::new(current_clipboard_sequence)),
        DEFAULT_CLIPBOARD_CHANGE_GRACE,
    );
    Ok(())
}

/// Prepares Markdown for clipboard copy: when the card contains `folio-epub://` images and SiYuan
/// is configured & reachable, uploads the images to SiYuan `/api/asset/upload` and substitutes
/// `assets/...` paths inline; otherwise strips `folio-epub://` links cleanly so plain Markdown paste works.
pub async fn prepare_card_markdown_for_copy(
    db: &DbState,
    book_id: &str,
    title: &str,
    body: &str,
    level: u8,
) -> Result<PrepareSiYuanCardResult, String> {
    let heading_level = normalize_heading_level(Some(level));
    if !body.contains(FOLIO_EPUB_SCHEME) {
        let markdown = format_heading_markdown(heading_level, title, body);
        return Ok(PrepareSiYuanCardResult {
            markdown,
            uploaded_assets: 0,
        });
    }

    let (_config, maybe_conn) = load_siyuan_connection(db)?;
    if let Some(conn) = maybe_conn {
        if let Ok((resolved_body, uploaded_assets)) =
            resolve_epub_images_for_siyuan(&conn, db, book_id, body).await
        {
            let markdown = format_heading_markdown(heading_level, title, &resolved_body);
            return Ok(PrepareSiYuanCardResult {
                markdown,
                uploaded_assets,
            });
        }
    }

    let clean_body = strip_folio_epub_images_for_plain_copy(body);
    let markdown = format_heading_markdown(heading_level, title, &clean_body);
    Ok(PrepareSiYuanCardResult {
        markdown,
        uploaded_assets: 0,
    })
}

/// Pure helper used by tests to inspect whether any secret string appears inside an error.
pub fn redact_siyuan_error(msg: &str, token: &str) -> String {
    redact_secrets(msg, &[token])
}
