//! Nutstore WebDAV mobile card sync engine.
//!
//! 100% compatible with existing Android APK contracts:
//! - `MobileSnapshotV1` (`version: 1`, `book`, `directory`, `chapters`, `sources`)
//! - `library-v2.json` (`version: 2`, content-addressed `book-<md5>-<sha256>.epub` & `cards-<md5>-<sha256>.json`)
//! - Size guardrails: 150 MB EPUB limit, 16 MB cards JSON limit
//! - Immutable temp-PUT + MOVE upload ordering; `library-v2.json` published LAST
//! - Per-device progress sync under `/AI阅读卡片/progress/progress-<deviceId>.json`
//!   with non-destructive merge and SQLite `books.reading_progress` / `summary_anchor` write-back.

use crate::contracts::{
    Highlight, MobileSnapshotBook, MobileSnapshotChapter, MobileSnapshotDirectoryEntry,
    MobileSnapshotItem, MobileSnapshotSource, MobileSnapshotV1, MobileSyncConfigView,
    MobileSyncStatus, SourceBlock, SummaryCitation, SummaryReadingAnchor,
};
use crate::db::DbState;
use crate::sync::dpapi::{
    has_dpapi_secret, load_dpapi_secret, redact_secrets, save_dpapi_secret,
};
use crate::sync::s3::{
    is_folio_immutable_object_filename, validate_s3_access_key_id, validate_s3_bucket,
    validate_s3_endpoint, validate_s3_prefix, validate_s3_region, ConditionalJsonDownload,
    RemoteListedObject, RemoteObjectMeta, S3Client, DEFAULT_S3_PREFIX,
};
use crate::sync::siyuan::{
    parse_stored_book_state, save_book_siyuan_state, SiYuanBookBinding, StoredBookSiYuanState,
};
use crate::sync::webdav::{
    is_auth_error_message, is_valid_desktop_chats_filename, is_valid_device_id,
    DownloadJsonError, WebDavClient, MAX_DESKTOP_CHATS_BYTES as WEBDAV_MAX_DESKTOP_CHATS_BYTES,
    MAX_STATE_RESPONSE_BYTES, NUTSTORE_DEFAULT_ENDPOINT, REMOTE_ROOT_DISPLAY,
};
use crate::sync::SyncBridgeState;
use chrono::{DateTime, Utc};
use md5::{Digest, Md5};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::time::{Instant, MissedTickBehavior};
use uuid::Uuid;

pub const MAX_EPUB_BYTES: usize = 150 * 1024 * 1024;
pub const MAX_CARDS_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_DESKTOP_CHATS_BYTES: usize = WEBDAV_MAX_DESKTOP_CHATS_BYTES;
pub const MAX_STATE_DOC_BYTES: usize = MAX_STATE_RESPONSE_BYTES;
pub const MAX_FUTURE_CLOCK_SKEW_MS: i64 = 300_000;

pub const MOBILE_SYNC_CONFIG_KEY: &str = "mobile_sync_config";
pub const MOBILE_SYNC_STATE_KEY: &str = "mobile_sync_state";
pub const MOBILE_WEBDAV_PASSWORD_SECRET: &str = "mobile_webdav_password";
pub const MOBILE_S3_SECRET_KEY_SECRET: &str = "mobile_s3_secret_key";
pub const SYNC_PROVIDER_WEBDAV: &str = "webdav";
pub const SYNC_PROVIDER_S3: &str = "s3";

// =============================================================================
// Manifest v2 & Progress Protocol Types (100% compatible with protocol.js)
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryManifestEntry {
    pub id: String,
    pub title: String,
    pub bytes: u64,
    pub epub_revision: String,
    pub cards_revision: String,
    pub epub_file: String,
    pub cards_file: String,
    pub cards: usize,
    pub chapters: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryManifestV2 {
    pub version: u8,
    pub books: Vec<LibraryManifestEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPosition {
    pub version: u8,
    pub book_hash: String,
    pub kind: String,
    pub event_id: String,
    pub updated_at: i64,
    pub offset: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapter_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapter_index: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_index: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProgressDocument {
    pub version: u8,
    pub positions: BTreeMap<String, ProgressPosition>,
}

impl Default for ProgressDocument {
    fn default() -> Self {
        Self {
            version: 1,
            positions: BTreeMap::new(),
        }
    }
}

// =============================================================================
// Folio Mobile Extension Schemas (Frozen v1 Contracts — Spec Section 3.2)
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolioMobileExtBookEntry {
    pub id: String,
    pub author: String,
    pub group_name: String,
    pub completed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop_chats_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop_chats_file: Option<String>,
    pub chat_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolioMobileExtManifestV1 {
    pub version: u8,
    pub updated_at: i64,
    pub books: Vec<FolioMobileExtBookEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopChatExternalSource {
    pub title: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopChatMessageSnapshot {
    pub id: String,
    pub role: String,
    pub content: String,
    pub source_ids: Vec<String>,
    pub external_sources: Vec<DesktopChatExternalSource>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopChatSessionSnapshot {
    pub id: String,
    pub scope: String,
    pub title: String,
    pub chapter_id: Option<String>,
    pub card_item_id: Option<String>,
    pub selection_quote: Option<String>,
    pub provider: String,
    pub model_id: String,
    pub created_at: String,
    pub updated_at: String,
    pub messages: Vec<DesktopChatMessageSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopChatsSnapshotV1 {
    pub version: u8,
    pub book_hash: String,
    pub sessions: Vec<DesktopChatSessionSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedHighlightRecord {
    pub id: String,
    pub book_hash: String,
    pub chapter_id: String,
    pub cfi_range: String,
    pub source_id: Option<String>,
    pub quote: String,
    pub color: String,
    pub created_at: String,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedBookMetaRecord {
    pub book_hash: String,
    pub group_name: String,
    pub completed: bool,
    pub updated_at: i64,
    pub event_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SharedSiYuanBindingPayload {
    #[serde(rename = "avID")]
    pub av_id: String,
    #[serde(rename = "avBlockID")]
    pub av_block_id: String,
    #[serde(rename = "avName")]
    pub av_name: String,
    #[serde(rename = "box")]
    pub box_id: String,
    pub hpath: String,
    #[serde(rename = "rootId", default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
}

impl From<&SiYuanBookBinding> for SharedSiYuanBindingPayload {
    fn from(b: &SiYuanBookBinding) -> Self {
        Self {
            av_id: b.av_id.clone(),
            av_block_id: b.av_block_id.clone(),
            av_name: b.av_name.clone(),
            box_id: b.box_id.clone(),
            hpath: b.hpath.clone(),
            root_id: b.root_id.clone(),
        }
    }
}

impl From<&SharedSiYuanBindingPayload> for SiYuanBookBinding {
    fn from(p: &SharedSiYuanBindingPayload) -> Self {
        Self {
            av_id: p.av_id.clone(),
            av_block_id: p.av_block_id.clone(),
            av_name: p.av_name.clone(),
            box_id: p.box_id.clone(),
            hpath: p.hpath.clone(),
            root_id: p.root_id.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedSiYuanBindingRecord {
    pub book_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding: Option<SharedSiYuanBindingPayload>,
    #[serde(default)]
    pub topic_memory: BTreeMap<String, String>,
    pub updated_at: i64,
    pub event_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileDeviceStateDocV1 {
    pub version: u8,
    pub device_id: String,
    #[serde(default)]
    pub highlights: BTreeMap<String, SharedHighlightRecord>,
    #[serde(default)]
    pub book_meta: BTreeMap<String, SharedBookMetaRecord>,
    #[serde(default)]
    pub siyuan_bindings: BTreeMap<String, SharedSiYuanBindingRecord>,
}

impl MobileDeviceStateDocV1 {
    pub fn empty(device_id: impl Into<String>) -> Self {
        Self {
            version: 1,
            device_id: device_id.into(),
            highlights: BTreeMap::new(),
            book_meta: BTreeMap::new(),
            siyuan_bindings: BTreeMap::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.highlights.is_empty() && self.book_meta.is_empty() && self.siyuan_bindings.is_empty()
    }
}

// =============================================================================
// Auto-Sync Scheduler Signal & Timing Types
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AutoSyncTimings {
    pub startup_delay: Duration,
    pub debounce_delay: Duration,
    pub periodic_interval: Duration,
    pub busy_retry_delay: Duration,
}

impl Default for AutoSyncTimings {
    fn default() -> Self {
        Self {
            startup_delay: Duration::from_secs(5),
            debounce_delay: Duration::from_secs(15),
            periodic_interval: Duration::from_secs(60),
            busy_retry_delay: Duration::from_secs(2),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoSyncSignal {
    Immediate,
    DebouncedChange,
    WindowFocus,
    ResumeFromAuthPause,
    PauseForAuthError,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoSyncReason {
    Startup,
    Immediate,
    Debounced,
    WindowFocus,
    Periodic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoSyncOutcome {
    RanOk,
    SkippedNotConfigured,
    SkippedBusy,
    AuthError,
    TransientError,
}

// =============================================================================
// Persisted Config & Sync State (NEVER stores plaintext secrets!)
// =============================================================================

fn default_provider_str() -> String {
    SYNC_PROVIDER_WEBDAV.to_string()
}

fn default_s3_prefix_str() -> String {
    DEFAULT_S3_PREFIX.to_string()
}

fn default_remote_dir_str() -> String {
    REMOTE_ROOT_DISPLAY.to_string()
}

pub fn normalize_sync_provider(raw: &str) -> Result<&'static str, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed == SYNC_PROVIDER_WEBDAV {
        Ok(SYNC_PROVIDER_WEBDAV)
    } else if trimmed == SYNC_PROVIDER_S3 {
        Ok(SYNC_PROVIDER_S3)
    } else {
        Err("不支持的同步协议类型，仅支持 webdav 或 s3。".to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSyncStoredConfig {
    #[serde(default = "default_provider_str")]
    pub provider: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_remote_dir_str")]
    pub remote_dir: String,
    #[serde(default)]
    pub s3_endpoint: String,
    #[serde(default)]
    pub s3_region: String,
    #[serde(default)]
    pub s3_bucket: String,
    #[serde(default = "default_s3_prefix_str")]
    pub s3_prefix: String,
    #[serde(default)]
    pub s3_access_key_id: String,
}

impl Default for MobileSyncStoredConfig {
    fn default() -> Self {
        Self {
            provider: default_provider_str(),
            username: String::new(),
            enabled: false,
            remote_dir: REMOTE_ROOT_DISPLAY.to_string(),
            s3_endpoint: String::new(),
            s3_region: String::new(),
            s3_bucket: String::new(),
            s3_prefix: DEFAULT_S3_PREFIX.to_string(),
            s3_access_key_id: String::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct MobileSyncConfigureInput {
    pub provider: String,
    pub username: String,
    pub password: Option<String>,
    pub enabled: bool,
    pub s3_endpoint: String,
    pub s3_region: String,
    pub s3_bucket: String,
    pub s3_prefix: String,
    pub s3_access_key_id: String,
    pub s3_secret_access_key: Option<String>,
}

/// Unified remote sync backend supporting both Nutstore WebDAV and Universal S3 (Qiniu/R2/OSS/COS/MinIO).
pub enum RemoteSyncBackend<'a> {
    WebDav(&'a WebDavClient),
    S3(&'a S3Client),
}

impl<'a> RemoteSyncBackend<'a> {
    async fn connect(&self) -> Result<(), String> {
        match self {
            Self::WebDav(c) => c.connect().await,
            Self::S3(c) => c.connect().await,
        }
    }

    async fn object_exists(&self, name: &str) -> Result<Option<RemoteObjectMeta>, String> {
        match self {
            Self::WebDav(c) => c.object_exists(name).await,
            Self::S3(c) => c.object_exists(name).await,
        }
    }

    async fn upload(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        match self {
            Self::WebDav(c) => c.upload(name, contents).await,
            Self::S3(c) => c.upload(name, contents).await,
        }
    }

    async fn upload_state_json(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        match self {
            Self::WebDav(c) => c.upload_state_json(name, contents).await,
            Self::S3(c) => c.upload_state_json(name, contents).await,
        }
    }

    async fn upload_ext_manifest_json(&self, contents: &[u8]) -> Result<(), String> {
        match self {
            Self::WebDav(c) => c.upload_ext_manifest_json(contents).await,
            Self::S3(c) => c.upload_ext_manifest_json(contents).await,
        }
    }

    async fn upload_desktop_chats(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        match self {
            Self::WebDav(c) => c.upload_desktop_chats(name, contents).await,
            Self::S3(c) => c.upload_desktop_chats(name, contents).await,
        }
    }

    async fn list_root_files(&self) -> Result<Vec<RemoteListedObject>, String> {
        match self {
            Self::WebDav(c) => c.list_root_files().await,
            Self::S3(c) => c.list_root_files().await,
        }
    }

    async fn delete_orphan_root_object(&self, name: &str) -> Result<(), String> {
        match self {
            Self::WebDav(c) => c.delete_orphan_root_object(name).await,
            Self::S3(c) => c.delete_orphan_root_object(name).await,
        }
    }

    async fn progress_files_with_meta(&self) -> Result<Vec<RemoteListedObject>, String> {
        match self {
            Self::WebDav(c) => c.progress_files_with_meta().await,
            Self::S3(c) => c.progress_files_with_meta().await,
        }
    }

    async fn download_progress_json_conditional(
        &self,
        name: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalJsonDownload, DownloadJsonError> {
        match self {
            Self::WebDav(c) => c.download_progress_json_conditional(name, if_none_match).await,
            Self::S3(c) => c.download_progress_json_conditional(name, if_none_match).await,
        }
    }

    async fn state_files_with_meta(&self) -> Result<Vec<RemoteListedObject>, String> {
        match self {
            Self::WebDav(c) => c.state_files_with_meta().await,
            Self::S3(c) => c.state_files_with_meta().await,
        }
    }

    async fn download_state_json_conditional(
        &self,
        name: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalJsonDownload, DownloadJsonError> {
        match self {
            Self::WebDav(c) => c.download_state_json_conditional(name, if_none_match).await,
            Self::S3(c) => c.download_state_json_conditional(name, if_none_match).await,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalProgressRecord {
    signature: String,
    position: ProgressPosition,
    from_remote: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalHighlightSyncRecord {
    signature: String,
    record: SharedHighlightRecord,
    from_remote: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalBookMetaSyncRecord {
    signature: String,
    record: SharedBookMetaRecord,
    from_remote: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalSiYuanSyncRecord {
    last_db_signature: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    own_record: Option<SharedSiYuanBindingRecord>,
    merged_record: SharedSiYuanBindingRecord,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSyncState {
    #[serde(default)]
    account_scope: String,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    objects: HashMap<String, bool>,
    #[serde(default)]
    manifest_revision: Option<String>,
    #[serde(default)]
    ext_manifest_revision: Option<String>,
    #[serde(default)]
    progress_revision: Option<String>,
    #[serde(default)]
    state_revision: Option<String>,
    #[serde(default)]
    last_sync: Option<String>,
    #[serde(default)]
    progress_records: HashMap<String, LocalProgressRecord>,
    #[serde(default)]
    highlight_records: HashMap<String, LocalHighlightSyncRecord>,
    #[serde(default)]
    book_meta_records: HashMap<String, LocalBookMetaSyncRecord>,
    #[serde(default)]
    siyuan_binding_records: HashMap<String, LocalSiYuanSyncRecord>,
    #[serde(default)]
    remote_progress_etags: HashMap<String, String>,
    #[serde(default)]
    remote_state_etags: HashMap<String, String>,
    #[serde(default)]
    known_book_hashes: Vec<String>,
    #[serde(default)]
    last_gc_signature: Option<String>,
}

// =============================================================================
// Snapshot Building & Validation (100% compatible with mobileExport.ts)
// =============================================================================

#[derive(Debug, Clone)]
pub struct MobileBookInput {
    pub id: String,
    pub file_hash: String,
    pub title: String,
    pub epub_path: String,
    pub reading_progress: f64,
    pub summary_anchor: Option<SummaryReadingAnchor>,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub struct MobileCardInput {
    pub id: String,
    pub chapter_id: String,
    pub sort_order: i64,
    pub title: String,
    pub body: String,
    pub level: u8,
    pub topic_label: String,
    pub source_ids: Vec<String>,
    /// `None` for legacy cards without inline citations; `Some(vec)` triggers strict validation.
    pub citations: Option<Vec<SummaryCitation>>,
}

pub struct ScannedSyncBook {
    pub book: MobileBookInput,
    pub epub_full_path: PathBuf,
    pub cards_bytes: Vec<u8>,
    pub snapshot: MobileSnapshotV1,
    pub warning: Option<String>,
    pub entry: LibraryManifestEntry,
}

pub fn is_md5_hex(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn md5_hex(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Strictly validates inline citations against a card's `body` and `source_ids`.
pub fn validate_card_citations(
    card_label: &str,
    body: &str,
    card_source_ids: &[String],
    citations: &[SummaryCitation],
) -> Result<Vec<SummaryCitation>, String> {
    if citations.is_empty() {
        return Err(format!("卡片「{card_label}」的逐句引用无效，无法导出。"));
    }

    let allowed: HashSet<&str> = card_source_ids.iter().map(String::as_str).collect();
    let mut seen_ends: HashSet<usize> = HashSet::new();
    let mut validated = Vec::with_capacity(citations.len());

    for citation in citations {
        if citation.after.trim().is_empty() || citation.source_ids.is_empty() {
            return Err(format!("卡片「{card_label}」的逐句引用无效，无法导出。"));
        }

        let Some(start) = body.find(&citation.after) else {
            return Err(format!("卡片「{card_label}」的逐句引用锚点无效，无法导出。"));
        };
        let step = body[start..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        if body[start + step..].contains(&citation.after) {
            return Err(format!("卡片「{card_label}」的逐句引用锚点无效，无法导出。"));
        }

        let end = start + citation.after.len();
        if !seen_ends.insert(end) {
            return Err(format!("卡片「{card_label}」存在重复的逐句引用位置，无法导出。"));
        }

        let mut dedup_ids = Vec::with_capacity(citation.source_ids.len());
        let mut seen_ids = HashSet::new();
        for sid in &citation.source_ids {
            if !allowed.contains(sid.as_str()) {
                return Err(format!("卡片「{card_label}」的逐句引用来源已失效，无法导出。"));
            }
            if seen_ids.insert(sid.as_str()) {
                dedup_ids.push(sid.clone());
            }
        }

        validated.push(SummaryCitation {
            after: citation.after.clone(),
            source_ids: dedup_ids,
        });
    }

    Ok(validated)
}

/// Builds a strictly validated `MobileSnapshotV1` 100% compatible with the Android APK.
pub fn build_mobile_snapshot_from_records(
    book: &MobileBookInput,
    source_blocks: &[SourceBlock],
    chapter_titles: &HashMap<String, String>,
    cards: &[MobileCardInput],
) -> Result<MobileSnapshotV1, String> {
    let book_hash = book.file_hash.trim().to_ascii_lowercase();
    if book.id.trim().is_empty() || book_hash.is_empty() {
        return Err("原书版本与卡片不一致，请重新生成总结后再同步。".to_string());
    }

    // Group committed cards by chapter_id while preserving sort_order.
    let mut grouped: HashMap<String, Vec<&MobileCardInput>> = HashMap::new();
    for card in cards {
        grouped
            .entry(card.chapter_id.clone())
            .or_default()
            .push(card);
    }
    if grouped.is_empty() {
        return Err("还没有已完成的章节卡片，请先在电脑上完成章节总结。".to_string());
    }

    let source_map: HashMap<&str, &SourceBlock> = source_blocks
        .iter()
        .map(|sb| (sb.id.as_str(), sb))
        .collect();

    // Build reading-order chapter index and directory from source_blocks.
    let mut chapter_order: HashMap<String, usize> = HashMap::new();
    let mut directory_entries: Vec<MobileSnapshotDirectoryEntry> = Vec::new();
    for (idx, sb) in source_blocks.iter().enumerate() {
        if !chapter_order.contains_key(&sb.chapter_id) {
            chapter_order.insert(sb.chapter_id.clone(), idx);
            let title = if !sb.logical_chapter_title.trim().is_empty() {
                sb.logical_chapter_title.clone()
            } else if !sb.chapter_title.trim().is_empty() {
                sb.chapter_title.clone()
            } else if let Some(ch_title) = chapter_titles.get(&sb.chapter_id) {
                ch_title.clone()
            } else {
                format!("原书第 {} 节", sb.chapter_index + 1)
            };
            directory_entries.push(MobileSnapshotDirectoryEntry {
                id: sb.chapter_id.clone(),
                title,
                chapter_index: sb.chapter_index,
            });
        }
    }

    // Sort chapters in reading order.
    let mut ordered_chapters: Vec<(String, Vec<&MobileCardInput>)> = grouped.into_iter().collect();
    for (_, list) in &mut ordered_chapters {
        list.sort_by(|a, b| a.sort_order.cmp(&b.sort_order).then_with(|| a.id.cmp(&b.id)));
    }
    ordered_chapters.sort_by_key(|(ch_id, list)| {
        if let Some(&pos) = chapter_order.get(ch_id) {
            return pos;
        }
        list.first()
            .and_then(|c| c.source_ids.first())
            .and_then(|sid| source_blocks.iter().position(|sb| &sb.id == sid))
            .unwrap_or(usize::MAX)
    });

    let mut used_source_ids: HashSet<String> = HashSet::new();
    let mut snapshot_chapters: Vec<MobileSnapshotChapter> =
        Vec::with_capacity(ordered_chapters.len());

    for (ch_id, list) in ordered_chapters {
        let mut items = Vec::with_capacity(list.len());
        for card in &list {
            if card.source_ids.is_empty() {
                return Err("卡片缺少原文引用，无法导出。".to_string());
            }
            let mut clean_sids = Vec::with_capacity(card.source_ids.len());
            for sid in &card.source_ids {
                let Some(sb) = source_map.get(sid.as_str()) else {
                    return Err("卡片引用的原文索引已失效，请重新生成总结。".to_string());
                };
                if !sb.book_hash.eq_ignore_ascii_case(&book_hash) {
                    return Err("卡片引用的原文索引已失效，请重新生成总结。".to_string());
                }
                used_source_ids.insert(sid.clone());
                clean_sids.push(sid.clone());
            }

            let card_label = if card.title.trim().is_empty() {
                card.id.as_str()
            } else {
                card.title.as_str()
            };
            let validated_citations = match &card.citations {
                Some(cits) => Some(validate_card_citations(
                    card_label,
                    &card.body,
                    &clean_sids,
                    cits,
                )?),
                None => None,
            };

            items.push(MobileSnapshotItem {
                id: card.id.clone(),
                title: card.title.clone(),
                body: card.body.clone(),
                level: card.level,
                topic_label: card.topic_label.clone(),
                source_ids: clean_sids,
                citations: validated_citations,
            });
        }

        let ch_source = source_blocks
            .iter()
            .find(|sb| sb.chapter_id == ch_id)
            .or_else(|| {
                items
                    .first()
                    .and_then(|i| i.source_ids.first())
                    .and_then(|sid| source_map.get(sid.as_str()).copied())
            });
        let ch_title = ch_source
            .and_then(|sb| {
                if !sb.logical_chapter_title.trim().is_empty() {
                    Some(sb.logical_chapter_title.clone())
                } else if !sb.chapter_title.trim().is_empty() {
                    Some(sb.chapter_title.clone())
                } else {
                    None
                }
            })
            .or_else(|| chapter_titles.get(&ch_id).cloned())
            .unwrap_or_else(|| {
                format!(
                    "原书第 {} 节",
                    ch_source.map_or(0, |sb| sb.chapter_index) + 1
                )
            });

        snapshot_chapters.push(MobileSnapshotChapter {
            id: ch_id,
            title: ch_title,
            items,
        });
    }

    // Filter sources strictly to used sourceIds in reading order.
    let sources: Vec<MobileSnapshotSource> = source_blocks
        .iter()
        .filter(|sb| used_source_ids.contains(&sb.id))
        .map(|sb| MobileSnapshotSource {
            id: sb.id.clone(),
            book_hash: sb.book_hash.to_ascii_lowercase(),
            spine_href: sb.spine_href.clone(),
            chapter_index: sb.chapter_index,
            chapter_title: sb.chapter_title.clone(),
            logical_chapter_title: if sb.logical_chapter_title.is_empty() {
                None
            } else {
                Some(sb.logical_chapter_title.clone())
            },
            block_index: sb.block_index,
            sentence_index: sb.sentence_index,
            occurrence: sb.occurrence,
            xpath: sb.xpath.clone(),
            text_quote: sb.text_quote.clone(),
        })
        .collect();

    Ok(MobileSnapshotV1 {
        version: 1,
        book: MobileSnapshotBook {
            key: book.id.clone(),
            hash: book_hash,
            title: book.title.clone(),
            format: "EPUB".to_string(),
        },
        directory: if directory_entries.is_empty() {
            None
        } else {
            Some(directory_entries)
        },
        chapters: snapshot_chapters,
        sources,
    })
}

/// Validates `library-v2.json` against the exact Android APK manifest schema (`protocol.js`).
pub fn validate_manifest_v2(manifest: &LibraryManifestV2) -> Result<(), String> {
    if manifest.version != 2 || manifest.books.len() > 10_000 {
        return Err("书架版本不兼容，请更新手机阅读器。".to_string());
    }
    let mut seen = HashSet::new();
    for b in &manifest.books {
        let expected_epub = format!("book-{}-{}.epub", b.id, b.epub_revision);
        let expected_cards = format!("cards-{}-{}.json", b.id, b.cards_revision);
        if !is_md5_hex(&b.id)
            || !seen.insert(b.id.as_str())
            || !is_sha256_hex(&b.epub_revision)
            || !is_sha256_hex(&b.cards_revision)
            || b.epub_file != expected_epub
            || b.cards_file != expected_cards
            || b.bytes == 0
            || b.bytes > MAX_EPUB_BYTES as u64
        {
            return Err("书架数据无效，未发布清单。".to_string());
        }
    }
    Ok(())
}

/// Validates `folio-ext-v1.json` against frozen cross-platform contracts (`mobile/shared/contracts.ts`).
pub fn validate_ext_manifest_v1(manifest: &FolioMobileExtManifestV1) -> Result<(), String> {
    if manifest.version != 1 || manifest.updated_at <= 0 || manifest.books.len() > 10_000 {
        return Err("扩展书架清单版本无效。".to_string());
    }
    let mut seen = HashSet::new();
    for b in &manifest.books {
        if !is_md5_hex(&b.id) || !seen.insert(b.id.as_str()) {
            return Err("扩展书架清单包含无效或重复书籍 ID。".to_string());
        }
        match (&b.desktop_chats_revision, &b.desktop_chats_file) {
            (None, None) => {}
            (Some(rev), Some(file)) => {
                let expected = format!("desktop-chats-{}-{}.json", b.id, rev);
                if !is_sha256_hex(rev)
                    || file != &expected
                    || !is_valid_desktop_chats_filename(file)
                {
                    return Err("扩展书架清单中的桌面对话快照引用无效。".to_string());
                }
            }
            _ => {
                return Err("扩展书架清单中的桌面对话快照字段不完整。".to_string());
            }
        }
    }
    Ok(())
}

/// Validates `desktop-chats-<md5>-<sha256>.json` against frozen contracts.
pub fn validate_desktop_chats_snapshot_v1(
    snapshot: &DesktopChatsSnapshotV1,
) -> Result<(), String> {
    if snapshot.version != 1 || !is_md5_hex(&snapshot.book_hash) {
        return Err("桌面对话快照头信息无效。".to_string());
    }
    for s in &snapshot.sessions {
        if s.id.trim().is_empty()
            || !matches!(s.scope.as_str(), "card" | "chapter" | "selection" | "book")
        {
            return Err("桌面对话快照包含无效会话记录。".to_string());
        }
        for m in &s.messages {
            if m.id.trim().is_empty() || !matches!(m.role.as_str(), "user" | "assistant") {
                return Err("桌面对话快照包含无效消息记录。".to_string());
            }
        }
    }
    Ok(())
}

// =============================================================================
// Streaming EPUB Hashing & Book Scanning
// =============================================================================

struct EpubHashes {
    size: u64,
    md5: String,
    sha256: String,
}

fn stream_epub_hashes(path: &Path) -> Result<EpubHashes, String> {
    let meta = std::fs::metadata(path).map_err(|_| "找不到 EPUB 原书。".to_string())?;
    if meta.len() > MAX_EPUB_BYTES as u64 {
        return Err("手机阅读器暂时支持 150 MB 以内的 EPUB。".to_string());
    }
    let mut file = File::open(path).map_err(|_| "找不到 EPUB 原书。".to_string())?;
    let mut md5_hasher = Md5::new();
    let mut sha256_hasher = Sha256::new();
    let mut buf = vec![0u8; 65536];
    let mut total: usize = 0;

    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取 EPUB 原书失败: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n);
        if total > MAX_EPUB_BYTES {
            return Err("手机阅读器暂时支持 150 MB 以内的 EPUB。".to_string());
        }
        md5_hasher.update(&buf[..n]);
        sha256_hasher.update(&buf[..n]);
    }
    if total == 0 {
        return Err("EPUB 原书为空，无法同步。".to_string());
    }

    Ok(EpubHashes {
        size: total as u64,
        md5: hex::encode(md5_hasher.finalize()),
        sha256: hex::encode(sha256_hasher.finalize()),
    })
}

fn read_verified_epub(
    path: &Path,
    expected_md5: &str,
    expected_sha256: &str,
) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|_| "找不到 EPUB 原书。".to_string())?;
    if meta.len() > MAX_EPUB_BYTES as u64 {
        return Err("手机阅读器暂时支持 150 MB 以内的 EPUB。".to_string());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("读取 EPUB 原书失败: {e}"))?;
    if bytes.len() > MAX_EPUB_BYTES {
        return Err("手机阅读器暂时支持 150 MB 以内的 EPUB。".to_string());
    }
    if md5_hex(&bytes) != expected_md5 {
        return Err("原书校验失败，请重新导入。".to_string());
    }
    if sha256_hex(&bytes) != expected_sha256 {
        return Err("原书在同步过程中发生变化，请稍后重试。".to_string());
    }
    Ok(bytes)
}

fn resolve_epub_path(data_dir: &Path, epub_path: &str) -> PathBuf {
    let p = Path::new(epub_path);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        data_dir.join(p)
    }
}

pub fn scan_sync_book(
    data_dir: &Path,
    book: &MobileBookInput,
    source_blocks: &[SourceBlock],
    chapter_titles: &HashMap<String, String>,
    cards: &[MobileCardInput],
) -> Result<ScannedSyncBook, String> {
    let epub_full_path = resolve_epub_path(data_dir, &book.epub_path);
    if !epub_full_path.exists() {
        return Err("找不到 EPUB 原书。".to_string());
    }
    let hashes = stream_epub_hashes(&epub_full_path)?;
    if !hashes.md5.eq_ignore_ascii_case(book.file_hash.trim()) {
        return Err("原书校验失败，请重新导入。".to_string());
    }

    let mut warning: Option<String> = None;
    let empty_snapshot = || MobileSnapshotV1 {
        version: 1,
        book: MobileSnapshotBook {
            key: book.id.clone(),
            hash: hashes.md5.clone(),
            title: book.title.clone(),
            format: "EPUB".to_string(),
        },
        directory: None,
        chapters: Vec::new(),
        sources: Vec::new(),
    };
    let snapshot = match build_mobile_snapshot_from_records(book, source_blocks, chapter_titles, cards)
    {
        Ok(snap) => snap,
        Err(err) if err.contains("还没有") => empty_snapshot(),
        Err(err)
            if err.contains("原书已变更")
                || err.contains("请重新生成总结")
                || err.contains("原书版本与卡片不一致") =>
        {
            warning = Some(err);
            empty_snapshot()
        }
        Err(err) => return Err(err),
    };

    let cards_bytes =
        serde_json::to_vec(&snapshot).map_err(|e| format!("序列化手机卡片快照失败: {e}"))?;
    if cards_bytes.len() > MAX_CARDS_BYTES {
        return Err("卡片数据超过手机端 16 MB 同步上限。".to_string());
    }
    let cards_revision = sha256_hex(&cards_bytes);
    let epub_file = format!("book-{}-{}.epub", hashes.md5, hashes.sha256);
    let cards_file = format!("cards-{}-{}.json", hashes.md5, cards_revision);
    let total_cards: usize = snapshot.chapters.iter().map(|c| c.items.len()).sum();
    let total_chapters = snapshot.chapters.len();

    let entry = LibraryManifestEntry {
        id: hashes.md5,
        title: book.title.clone(),
        bytes: hashes.size,
        epub_revision: hashes.sha256,
        cards_revision,
        epub_file,
        cards_file,
        cards: total_cards,
        chapters: total_chapters,
    };

    Ok(ScannedSyncBook {
        book: book.clone(),
        epub_full_path,
        cards_bytes,
        snapshot,
        warning,
        entry,
    })
}

// =============================================================================
// Progress Merge Protocol (100% compatible with protocol.js)
// =============================================================================

pub fn is_valid_position(p: &ProgressPosition, now_ms: i64) -> bool {
    if p.version != 1
        || !is_md5_hex(&p.book_hash)
        || !matches!(p.kind.as_str(), "cards" | "original")
        || p.event_id.len() > 100
        || p.updated_at <= 0
        || p.updated_at >= now_ms.saturating_add(300_000)
        || !p.offset.is_finite()
        || !(0.0..=1.0).contains(&p.offset)
    {
        return false;
    }

    if p.kind == "cards" {
        p.chapter_id.is_some() && p.anchor.is_some()
    } else {
        p.chapter_index.is_some_and(|i| i >= 0)
            && p.text.as_deref().is_some_and(|t| t.chars().count() <= 2000)
            && p.block_index.map_or(true, |b| b >= 0)
    }
}

pub fn pick_latest_position(
    a: Option<&ProgressPosition>,
    b: Option<&ProgressPosition>,
    now_ms: i64,
) -> Option<ProgressPosition> {
    let a_valid = a.filter(|p| is_valid_position(p, now_ms));
    let b_valid = b.filter(|p| is_valid_position(p, now_ms));
    match (a_valid, b_valid) {
        (None, None) => None,
        (Some(p), None) | (None, Some(p)) => Some(p.clone()),
        (Some(pa), Some(pb)) => {
            if pa.updated_at > pb.updated_at
                || (pa.updated_at == pb.updated_at && pa.event_id >= pb.event_id)
            {
                Some(pa.clone())
            } else {
                Some(pb.clone())
            }
        }
    }
}

pub fn merge_progress_documents(docs: &[ProgressDocument], now_ms: i64) -> ProgressDocument {
    let mut merged = ProgressDocument::default();
    for doc in docs {
        for pos in doc.positions.values() {
            if !is_valid_position(pos, now_ms) {
                continue;
            }
            let key = format!("{}:{}", pos.book_hash, pos.kind);
            let winner = pick_latest_position(merged.positions.get(&key), Some(pos), now_ms);
            if let Some(w) = winner {
                merged.positions.insert(key, w);
            }
        }
    }
    merged
}

// =============================================================================
// Device State Merge Protocol (Spec Section 3.2.4 — byte-level parity with TS)
// =============================================================================

pub fn is_valid_highlight_color(color: &str) -> bool {
    matches!(color, "amber" | "sage" | "sky")
}

pub fn is_valid_state_timestamp(updated_at: i64, now_ms: i64) -> bool {
    updated_at > 0 && updated_at < now_ms.saturating_add(MAX_FUTURE_CLOCK_SKEW_MS)
}

pub fn is_valid_highlight_record(rec: &SharedHighlightRecord, now_ms: i64) -> bool {
    if rec.id.trim().is_empty()
        || rec.id.len() > 128
        || !is_md5_hex(&rec.book_hash)
        || !is_valid_highlight_color(&rec.color)
        || !is_valid_state_timestamp(rec.updated_at, now_ms)
        || rec.chapter_id.len() > 256
        || rec.cfi_range.len() > 2000
        || rec.quote.chars().count() > 10_000
    {
        return false;
    }
    if !rec.deleted.unwrap_or(false)
        && (rec.cfi_range.trim().is_empty() || rec.quote.trim().is_empty())
    {
        return false;
    }
    true
}

pub fn is_valid_book_meta_record(rec: &SharedBookMetaRecord, now_ms: i64) -> bool {
    is_md5_hex(&rec.book_hash)
        && is_valid_state_timestamp(rec.updated_at, now_ms)
        && !rec.event_id.is_empty()
        && rec.event_id.len() <= 128
        && rec.group_name.chars().count() <= 128
}

pub fn is_valid_siyuan_binding_payload(payload: &SharedSiYuanBindingPayload) -> bool {
    !payload.av_id.trim().is_empty() && !payload.av_block_id.trim().is_empty()
}

pub fn is_valid_siyuan_binding_record(rec: &SharedSiYuanBindingRecord, now_ms: i64) -> bool {
    is_md5_hex(&rec.book_hash)
        && is_valid_state_timestamp(rec.updated_at, now_ms)
        && !rec.event_id.is_empty()
        && rec.event_id.len() <= 128
        && rec
            .binding
            .as_ref()
            .map_or(true, is_valid_siyuan_binding_payload)
}

pub fn pick_latest_highlight(
    a: Option<&SharedHighlightRecord>,
    b: Option<&SharedHighlightRecord>,
    now_ms: i64,
) -> Option<SharedHighlightRecord> {
    let a_valid = a.filter(|r| is_valid_highlight_record(r, now_ms));
    let b_valid = b.filter(|r| is_valid_highlight_record(r, now_ms));
    match (a_valid, b_valid) {
        (None, None) => None,
        (Some(r), None) | (None, Some(r)) => Some(r.clone()),
        (Some(ra), Some(rb)) => {
            if ra.updated_at > rb.updated_at {
                Some(ra.clone())
            } else if rb.updated_at > ra.updated_at {
                Some(rb.clone())
            } else {
                // Same timestamp: deleted: true strictly wins to prevent resurrection.
                let a_del = ra.deleted.unwrap_or(false);
                let b_del = rb.deleted.unwrap_or(false);
                if b_del && !a_del {
                    Some(rb.clone())
                } else {
                    Some(ra.clone())
                }
            }
        }
    }
}

pub fn pick_latest_book_meta(
    a: Option<&SharedBookMetaRecord>,
    b: Option<&SharedBookMetaRecord>,
    now_ms: i64,
) -> Option<SharedBookMetaRecord> {
    let a_valid = a.filter(|r| is_valid_book_meta_record(r, now_ms));
    let b_valid = b.filter(|r| is_valid_book_meta_record(r, now_ms));
    match (a_valid, b_valid) {
        (None, None) => None,
        (Some(r), None) | (None, Some(r)) => Some(r.clone()),
        (Some(ra), Some(rb)) => {
            if ra.updated_at > rb.updated_at
                || (ra.updated_at == rb.updated_at && ra.event_id >= rb.event_id)
            {
                Some(ra.clone())
            } else {
                Some(rb.clone())
            }
        }
    }
}

fn is_newer_ts_event(ts: i64, event_id: &str, cur_ts: i64, cur_event_id: &str) -> bool {
    ts > cur_ts || (ts == cur_ts && event_id >= cur_event_id)
}

/// Merges multiple `MobileDeviceStateDocV1` documents according to Spec Section 3.2.4:
/// - `highlights`: LWW by `id` (`updatedAt` desc; tie -> `deleted: true` wins)
/// - `bookMeta`: LWW by `bookHash` (`updatedAt` desc; tie -> `eventId >=` wins)
/// - `siyuanBindings`: by `bookHash`, `binding` takes latest `updatedAt`,
///   `topicMemory` takes key-level union (per-key conflict -> latest `updatedAt`).
pub fn merge_state_documents(
    docs: &[MobileDeviceStateDocV1],
    now_ms: i64,
) -> MobileDeviceStateDocV1 {
    let mut merged = MobileDeviceStateDocV1::empty("merged");

    struct SiYuanAccum {
        best_binding: Option<(i64, String, SharedSiYuanBindingPayload)>,
        topic_memory: BTreeMap<String, (i64, String, String)>,
        best_ts: i64,
        best_event_id: String,
    }
    let mut sy_accums: BTreeMap<String, SiYuanAccum> = BTreeMap::new();

    for doc in docs {
        if doc.version != 1 {
            continue;
        }

        for hl in doc.highlights.values() {
            if !is_valid_highlight_record(hl, now_ms) {
                continue;
            }
            let key = hl.id.clone();
            let winner = pick_latest_highlight(merged.highlights.get(&key), Some(hl), now_ms);
            if let Some(w) = winner {
                merged.highlights.insert(key, w);
            }
        }

        for meta in doc.book_meta.values() {
            if !is_valid_book_meta_record(meta, now_ms) {
                continue;
            }
            let key = meta.book_hash.clone();
            let winner = pick_latest_book_meta(merged.book_meta.get(&key), Some(meta), now_ms);
            if let Some(w) = winner {
                merged.book_meta.insert(key, w);
            }
        }

        for sy in doc.siyuan_bindings.values() {
            if !is_valid_siyuan_binding_record(sy, now_ms) {
                continue;
            }
            let entry = sy_accums
                .entry(sy.book_hash.clone())
                .or_insert_with(|| SiYuanAccum {
                    best_binding: None,
                    topic_memory: BTreeMap::new(),
                    best_ts: sy.updated_at,
                    best_event_id: sy.event_id.clone(),
                });

            if is_newer_ts_event(sy.updated_at, &sy.event_id, entry.best_ts, &entry.best_event_id) {
                entry.best_ts = sy.updated_at;
                entry.best_event_id = sy.event_id.clone();
            }

            if let Some(ref b) = sy.binding {
                let replace = match &entry.best_binding {
                    None => true,
                    Some((cur_ts, cur_ev, _)) => {
                        is_newer_ts_event(sy.updated_at, &sy.event_id, *cur_ts, cur_ev)
                    }
                };
                if replace {
                    entry.best_binding = Some((sy.updated_at, sy.event_id.clone(), b.clone()));
                }
            }

            for (raw_topic, raw_doc_id) in &sy.topic_memory {
                let topic = raw_topic.trim();
                let doc_id = raw_doc_id.trim();
                if topic.is_empty() || doc_id.is_empty() {
                    continue;
                }
                let replace = match entry.topic_memory.get(topic) {
                    None => true,
                    Some((cur_ts, cur_ev, _)) => {
                        is_newer_ts_event(sy.updated_at, &sy.event_id, *cur_ts, cur_ev)
                    }
                };
                if replace {
                    entry.topic_memory.insert(
                        topic.to_string(),
                        (sy.updated_at, sy.event_id.clone(), doc_id.to_string()),
                    );
                }
            }
        }
    }

    for (book_hash, acc) in sy_accums {
        let topic_memory: BTreeMap<String, String> = acc
            .topic_memory
            .into_iter()
            .map(|(k, (_, _, v))| (k, v))
            .collect();
        merged.siyuan_bindings.insert(
            book_hash.clone(),
            SharedSiYuanBindingRecord {
                book_hash,
                binding: acc.best_binding.map(|(_, _, b)| b),
                topic_memory,
                updated_at: acc.best_ts,
                event_id: acc.best_event_id,
            },
        );
    }

    merged
}

// =============================================================================
// SQLite Queries & Persistence Helpers
// =============================================================================

pub fn load_mobile_sync_config(db: &DbState) -> Result<MobileSyncStoredConfig, String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![MOBILE_SYNC_CONFIG_KEY],
            |row| row.get(0),
        )
        .ok();
    match raw {
        Some(json_str) => {
            serde_json::from_str(&json_str).or_else(|_| Ok(MobileSyncStoredConfig::default()))
        }
        None => Ok(MobileSyncStoredConfig::default()),
    }
}

fn save_mobile_sync_config(db: &DbState, config: &MobileSyncStoredConfig) -> Result<(), String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let json_str =
        serde_json::to_string(config).map_err(|e| format!("序列化手机同步配置失败: {e}"))?;
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![MOBILE_SYNC_CONFIG_KEY, json_str, now],
    )
    .map_err(|e| format!("保存手机同步配置失败: {e}"))?;
    Ok(())
}

fn load_persisted_sync_state(db: &DbState) -> Result<PersistedSyncState, String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![MOBILE_SYNC_STATE_KEY],
            |row| row.get(0),
        )
        .ok();
    match raw {
        Some(json_str) => {
            serde_json::from_str(&json_str).or_else(|_| Ok(PersistedSyncState::default()))
        }
        None => Ok(PersistedSyncState::default()),
    }
}

fn save_persisted_sync_state(db: &DbState, state: &PersistedSyncState) -> Result<(), String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let json_str =
        serde_json::to_string(state).map_err(|e| format!("序列化手机同步状态失败: {e}"))?;
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![MOBILE_SYNC_STATE_KEY, json_str, now],
    )
    .map_err(|e| format!("保存手机同步状态失败: {e}"))?;
    Ok(())
}

struct BookSyncData {
    book: MobileBookInput,
    author: String,
    group_name: String,
    completed: bool,
    source_blocks: Vec<SourceBlock>,
    chapter_titles: HashMap<String, String>,
    total_chapters: usize,
    cards: Vec<MobileCardInput>,
    chat_sessions: Vec<DesktopChatSessionSnapshot>,
    highlights: Vec<Highlight>,
    siyuan_state: StoredBookSiYuanState,
    siyuan_updated_at: Option<String>,
}

fn load_books_for_sync(db: &DbState) -> Result<Vec<BookSyncData>, String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;

    let mut book_stmt = conn
        .prepare(
            "SELECT id, file_hash, title, author, group_name, completed, epub_path,
                    reading_progress, summary_anchor, updated_at
             FROM books ORDER BY COALESCE(last_opened_at, updated_at) DESC, created_at DESC",
        )
        .map_err(|e| format!("读取书籍列表失败: {e}"))?;

    struct BookRowRaw {
        book: MobileBookInput,
        author: String,
        group_name: String,
        completed: bool,
    }

    let books: Vec<BookRowRaw> = book_stmt
        .query_map([], |row| {
            let anchor_json: Option<String> = row.get(8)?;
            let summary_anchor = anchor_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<SummaryReadingAnchor>(s).ok());
            let completed_int: i64 = row.get(5)?;
            Ok(BookRowRaw {
                book: MobileBookInput {
                    id: row.get(0)?,
                    file_hash: row.get(1)?,
                    title: row.get(2)?,
                    epub_path: row.get(6)?,
                    reading_progress: row.get(7)?,
                    summary_anchor,
                    updated_at: row.get(9)?,
                },
                author: row.get(3)?,
                group_name: row.get(4)?,
                completed: completed_int != 0,
            })
        })
        .map_err(|e| format!("查询书籍列表失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析书籍记录失败: {e}"))?;

    let mut result = Vec::with_capacity(books.len());
    for raw_row in books {
        let book = raw_row.book;
        let mut ch_stmt = conn
            .prepare("SELECT id, title FROM chapters WHERE book_id = ?1 ORDER BY spine_index ASC")
            .map_err(|e| format!("查询章节失败: {e}"))?;
        let chapter_pairs: Vec<(String, String)> = ch_stmt
            .query_map(params![&book.id], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| format!("读取章节失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析章节失败: {e}"))?;
        let total_chapters = chapter_pairs.len();
        let chapter_titles: HashMap<String, String> = chapter_pairs.into_iter().collect();

        let mut sb_stmt = conn
            .prepare(
                "SELECT id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                        logical_chapter_title, spine_href, block_index, sentence_index,
                        occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
                 FROM source_blocks
                 WHERE book_id = ?1
                 ORDER BY chapter_index ASC, block_index ASC, sentence_index ASC",
            )
            .map_err(|e| format!("查询原文索引失败: {e}"))?;
        let source_blocks: Vec<SourceBlock> = sb_stmt
            .query_map(params![&book.id], |row| {
                Ok(SourceBlock {
                    id: row.get(0)?,
                    book_id: row.get(1)?,
                    book_hash: row.get(2)?,
                    chapter_id: row.get(3)?,
                    chapter_index: row.get(4)?,
                    chapter_title: row.get(5)?,
                    logical_chapter_title: row.get(6)?,
                    spine_href: row.get(7)?,
                    block_index: row.get(8)?,
                    sentence_index: row.get(9)?,
                    occurrence: row.get(10)?,
                    xpath: row.get(11)?,
                    text_quote: row.get(12)?,
                    text_hash: row.get(13)?,
                    cfi_start: row.get(14)?,
                    cfi_end: row.get(15)?,
                })
            })
            .map_err(|e| format!("读取原文索引失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析原文索引失败: {e}"))?;

        // Export committed cards only (excluding tasks explicitly marked outdated or mismatched hash).
        let mut card_stmt = conn
            .prepare(
                "SELECT s.item_id, s.chapter_id, s.sort_order, s.title, s.body, s.level,
                        s.topic_label, s.source_ids_json, s.citations_json
                 FROM summary_items s
                 LEFT JOIN summary_tasks t ON t.id = s.task_id
                 WHERE s.book_id = ?1
                   AND (t.id IS NULL OR (t.status != 'outdated' AND LOWER(t.book_hash) = LOWER(?2)))
                 ORDER BY s.chapter_id ASC, s.sort_order ASC",
            )
            .map_err(|e| format!("查询总结卡片失败: {e}"))?;
        let cards: Vec<MobileCardInput> = card_stmt
            .query_map(params![&book.id, &book.file_hash], |row| {
                let source_ids_json: String = row.get(7)?;
                let citations_json: String = row.get(8)?;
                let source_ids: Vec<String> =
                    serde_json::from_str(&source_ids_json).unwrap_or_default();
                let citations = parse_db_citations(&citations_json);
                let level_i64: i64 = row.get(5)?;
                Ok(MobileCardInput {
                    id: row.get(0)?,
                    chapter_id: row.get(1)?,
                    sort_order: row.get(2)?,
                    title: row.get(3)?,
                    body: row.get(4)?,
                    level: level_i64 as u8,
                    topic_label: row.get(6)?,
                    source_ids,
                    citations,
                })
            })
            .map_err(|e| format!("读取总结卡片失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析总结卡片失败: {e}"))?;

        // Export desktop AI chat sessions & messages (read-only snapshot for mobile).
        let mut chat_stmt = conn
            .prepare(
                "SELECT id, scope, title, chapter_id, card_item_id, selection_quote,
                        provider, model_id, created_at, updated_at
                 FROM chat_sessions
                 WHERE book_id = ?1
                 ORDER BY updated_at DESC, id ASC",
            )
            .map_err(|e| format!("查询 AI 对话会话失败: {e}"))?;
        let raw_sessions: Vec<DesktopChatSessionSnapshot> = chat_stmt
            .query_map(params![&book.id], |row| {
                Ok(DesktopChatSessionSnapshot {
                    id: row.get(0)?,
                    scope: row.get(1)?,
                    title: row.get(2)?,
                    chapter_id: row.get(3)?,
                    card_item_id: row.get(4)?,
                    selection_quote: row.get(5)?,
                    provider: row.get(6)?,
                    model_id: row.get(7)?,
                    created_at: row.get(8)?,
                    updated_at: row.get(9)?,
                    messages: Vec::new(),
                })
            })
            .map_err(|e| format!("读取 AI 对话会话失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析 AI 对话会话失败: {e}"))?;

        let mut msg_stmt = conn
            .prepare(
                "SELECT id, role, content, source_ids_json, external_sources_json, created_at
                 FROM chat_messages
                 WHERE session_id = ?1
                 ORDER BY created_at ASC, id ASC",
            )
            .map_err(|e| format!("查询 AI 对话消息失败: {e}"))?;
        let mut chat_sessions = Vec::with_capacity(raw_sessions.len());
        for mut session in raw_sessions {
            let messages: Vec<DesktopChatMessageSnapshot> = msg_stmt
                .query_map(params![&session.id], |row| {
                    let source_ids_json: String = row.get(3)?;
                    let ext_sources_json: String = row.get(4)?;
                    let source_ids: Vec<String> =
                        serde_json::from_str(&source_ids_json).unwrap_or_default();
                    let external_sources: Vec<DesktopChatExternalSource> =
                        serde_json::from_str(&ext_sources_json).unwrap_or_default();
                    Ok(DesktopChatMessageSnapshot {
                        id: row.get(0)?,
                        role: row.get(1)?,
                        content: row.get(2)?,
                        source_ids,
                        external_sources,
                        created_at: row.get(5)?,
                    })
                })
                .map_err(|e| format!("读取 AI 对话消息失败: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("解析 AI 对话消息失败: {e}"))?;
            session.messages = messages;
            chat_sessions.push(session);
        }

        // Load lightweight EPUB highlights for bidirectional state sync.
        let mut hl_stmt = conn
            .prepare(
                "SELECT id, book_id, chapter_id, cfi_range, source_id, quote, color, created_at
                 FROM highlights
                 WHERE book_id = ?1
                 ORDER BY created_at ASC, id ASC",
            )
            .map_err(|e| format!("查询高亮记录失败: {e}"))?;
        let highlights: Vec<Highlight> = hl_stmt
            .query_map(params![&book.id], |row| {
                Ok(Highlight {
                    id: row.get(0)?,
                    book_id: row.get(1)?,
                    chapter_id: row.get(2)?,
                    cfi_range: row.get(3)?,
                    source_id: row.get(4)?,
                    quote: row.get(5)?,
                    color: row.get(6)?,
                    created_at: row.get(7)?,
                })
            })
            .map_err(|e| format!("读取高亮记录失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析高亮记录失败: {e}"))?;

        // Load per-book SiYuan database binding & topic memory.
        let siyuan_row: Option<(String, String)> = conn
            .query_row(
                "SELECT binding_json, updated_at FROM siyuan_bindings WHERE book_id = ?1",
                params![&book.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok();
        let (siyuan_state, siyuan_updated_at) = match siyuan_row {
            Some((raw, updated)) => (parse_stored_book_state(&raw), Some(updated)),
            None => (StoredBookSiYuanState::default(), None),
        };

        result.push(BookSyncData {
            book,
            author: raw_row.author,
            group_name: raw_row.group_name,
            completed: raw_row.completed,
            source_blocks,
            chapter_titles,
            total_chapters,
            cards,
            chat_sessions,
            highlights,
            siyuan_state,
            siyuan_updated_at,
        });
    }

    Ok(result)
}

fn parse_db_citations(raw: &str) -> Option<Vec<SummaryCitation>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "null" || trimmed == "[]" {
        return None;
    }
    serde_json::from_str::<Vec<SummaryCitation>>(trimmed).ok()
}

fn apply_remote_progress_to_db(
    db: &DbState,
    book_id: &str,
    pos: &ProgressPosition,
    total_chapters: usize,
) -> Result<(), String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let now = Utc::now().to_rfc3339();

    if pos.kind == "cards" {
        let anchor = SummaryReadingAnchor {
            book_hash: pos.book_hash.clone(),
            chapter_id: pos.chapter_id.clone().unwrap_or_default(),
            anchor_id: pos.anchor.clone().unwrap_or_default(),
            offset_ratio: pos.offset.clamp(0.0, 1.0),
        };
        let anchor_json =
            serde_json::to_string(&anchor).map_err(|e| format!("序列化总结锚点失败: {e}"))?;
        conn.execute(
            "UPDATE books SET summary_anchor = ?1, updated_at = ?2 WHERE id = ?3",
            params![anchor_json, now, book_id],
        )
        .map_err(|e| format!("更新书籍总结进度失败: {e}"))?;
    } else if pos.kind == "original" {
        let progress = if pos.offset > 0.0 || pos.chapter_index.unwrap_or(0) == 0 {
            pos.offset.clamp(0.0, 1.0)
        } else if total_chapters > 0 {
            (pos.chapter_index.unwrap_or(0) as f64 / total_chapters as f64).clamp(0.0, 1.0)
        } else {
            0.0
        };
        conn.execute(
            "UPDATE books SET reading_progress = ?1, updated_at = ?2 WHERE id = ?3",
            params![progress, now, book_id],
        )
        .map_err(|e| format!("更新书籍阅读进度失败: {e}"))?;
    }

    Ok(())
}

fn apply_remote_highlight_to_db(
    db: &DbState,
    book_id: &str,
    rec: &SharedHighlightRecord,
) -> Result<(), String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    if rec.deleted.unwrap_or(false) {
        conn.execute("DELETE FROM highlights WHERE id = ?1", params![rec.id])
            .map_err(|e| format!("删除远端同步高亮失败: {e}"))?;
    } else {
        let created_at = if rec.created_at.trim().is_empty() {
            Utc::now().to_rfc3339()
        } else {
            rec.created_at.clone()
        };
        conn.execute(
            "INSERT INTO highlights (id, book_id, chapter_id, cfi_range, source_id, quote, color, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               book_id = excluded.book_id,
               chapter_id = excluded.chapter_id,
               cfi_range = excluded.cfi_range,
               source_id = excluded.source_id,
               quote = excluded.quote,
               color = excluded.color",
            params![
                rec.id,
                book_id,
                rec.chapter_id,
                rec.cfi_range,
                rec.source_id,
                rec.quote,
                rec.color,
                created_at,
            ],
        )
        .map_err(|e| format!("写入远端同步高亮失败: {e}"))?;
    }
    Ok(())
}

fn apply_remote_book_meta_to_db(
    db: &DbState,
    book_id: &str,
    rec: &SharedBookMetaRecord,
) -> Result<(), String> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| "数据库锁异常。".to_string())?;
    let now = Utc::now().to_rfc3339();
    let completed_int: i64 = if rec.completed { 1 } else { 0 };
    let clean_group = rec.group_name.trim();
    conn.execute(
        "UPDATE books SET group_name = ?1, completed = ?2, updated_at = ?3 WHERE id = ?4",
        params![clean_group, completed_int, now, book_id],
    )
    .map_err(|e| format!("更新远端同步书籍分组与完结状态失败: {e}"))?;
    Ok(())
}

fn parse_timestamp_ms(rfc3339: &str, fallback_ms: i64) -> i64 {
    DateTime::parse_from_rfc3339(rfc3339)
        .map(|dt| dt.timestamp_millis())
        .ok()
        .filter(|&ms| ms > 0)
        .unwrap_or(fallback_ms)
}

fn compute_webdav_account_scope(endpoint: &str, username: &str) -> String {
    sha256_hex(format!("{endpoint}::{}", username.trim()).as_bytes())
}

pub fn compute_s3_account_scope(
    endpoint: &str,
    region: &str,
    bucket: &str,
    prefix: &str,
    access_key_id: &str,
) -> String {
    sha256_hex(
        format!(
            "s3::{}::{}::{}::{}::{}",
            endpoint.trim().trim_end_matches('/'),
            region.trim().to_ascii_lowercase(),
            bucket.trim(),
            prefix.trim().trim_matches('/'),
            access_key_id.trim()
        )
        .as_bytes(),
    )
}

fn is_config_ready(db: &DbState, config: &MobileSyncStoredConfig) -> bool {
    if !config.enabled {
        return false;
    }
    if config.provider.eq_ignore_ascii_case(SYNC_PROVIDER_S3) {
        !config.s3_endpoint.trim().is_empty()
            && !config.s3_region.trim().is_empty()
            && !config.s3_bucket.trim().is_empty()
            && !config.s3_access_key_id.trim().is_empty()
            && has_dpapi_secret(&db.data_dir, MOBILE_S3_SECRET_KEY_SECRET)
    } else {
        !config.username.trim().is_empty()
            && has_dpapi_secret(&db.data_dir, MOBILE_WEBDAV_PASSWORD_SECRET)
    }
}

/// Returns true only when mobile sync (Nutstore WebDAV or S3) is enabled and credentials are complete.
pub fn is_mobile_sync_ready(db: &DbState) -> bool {
    let Ok(config) = load_mobile_sync_config(db) else {
        return false;
    };
    is_config_ready(db, &config)
}

// =============================================================================
// High-level Mobile Sync Operations
// =============================================================================

pub fn get_mobile_sync_config(db: &DbState) -> Result<MobileSyncConfigView, String> {
    let config = load_mobile_sync_config(db)?;
    let has_password = has_dpapi_secret(&db.data_dir, MOBILE_WEBDAV_PASSWORD_SECRET);
    let has_s3_secret_key = has_dpapi_secret(&db.data_dir, MOBILE_S3_SECRET_KEY_SECRET);
    let provider = normalize_sync_provider(&config.provider)
        .unwrap_or(SYNC_PROVIDER_WEBDAV)
        .to_string();
    let s3_prefix = if config.s3_prefix.trim().is_empty() {
        DEFAULT_S3_PREFIX.to_string()
    } else {
        config.s3_prefix
    };
    Ok(MobileSyncConfigView {
        provider,
        username: config.username,
        has_password,
        enabled: config.enabled,
        remote_dir: config.remote_dir,
        s3_endpoint: config.s3_endpoint,
        s3_region: config.s3_region,
        s3_bucket: config.s3_bucket,
        s3_prefix,
        s3_access_key_id: config.s3_access_key_id,
        has_s3_secret_key,
    })
}

pub fn get_mobile_sync_status(
    db: &DbState,
    sync: &SyncBridgeState,
) -> Result<MobileSyncStatus, String> {
    let config = load_mobile_sync_config(db)?;
    let persisted = load_persisted_sync_state(db)?;
    let mut cached = sync.get_mobile_status();

    if !cached.busy {
        let configured = is_config_ready(db, &config);
        cached.available = configured;
        if cached.last_sync.is_none() {
            cached.last_sync = persisted.last_sync;
        }
        if !configured {
            cached.connected = false;
            if cached.phase != "error" {
                cached.phase = "idle".to_string();
            }
        }
    }
    Ok(cached)
}

pub async fn configure_mobile_sync(
    db: &DbState,
    sync: &SyncBridgeState,
    username: String,
    password: Option<String>,
    enabled: bool,
    emit: impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    configure_mobile_sync_with_endpoint(
        db,
        sync,
        username,
        password,
        enabled,
        NUTSTORE_DEFAULT_ENDPOINT,
        false,
        emit,
    )
    .await
}

pub async fn configure_mobile_sync_unified(
    db: &DbState,
    sync: &SyncBridgeState,
    input: MobileSyncConfigureInput,
    emit: impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    let provider = normalize_sync_provider(&input.provider)?;
    if provider == SYNC_PROVIDER_S3 {
        configure_mobile_sync_s3(db, sync, input, emit).await
    } else {
        configure_mobile_sync_with_endpoint(
            db,
            sync,
            input.username,
            input.password,
            input.enabled,
            NUTSTORE_DEFAULT_ENDPOINT,
            false,
            emit,
        )
        .await
    }
}

pub async fn configure_mobile_sync_s3(
    db: &DbState,
    sync: &SyncBridgeState,
    input: MobileSyncConfigureInput,
    emit: impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    let existing = load_mobile_sync_config(db).unwrap_or_default();
    let trimmed_endpoint = input.s3_endpoint.trim().trim_end_matches('/').to_string();
    let trimmed_region = input.s3_region.trim().to_ascii_lowercase();
    let trimmed_bucket = input.s3_bucket.trim().to_string();
    let normalized_prefix = if input.s3_prefix.trim().is_empty() {
        DEFAULT_S3_PREFIX.to_string()
    } else {
        validate_s3_prefix(&input.s3_prefix)?
    };
    let trimmed_ak = input.s3_access_key_id.trim().to_string();
    let new_sk = input
        .s3_secret_access_key
        .and_then(|s| if s.is_empty() { None } else { Some(s) });

    if let Some(ref sk) = new_sk {
        save_dpapi_secret(&db.data_dir, MOBILE_S3_SECRET_KEY_SECRET, sk)?;
    }

    let stored_config = MobileSyncStoredConfig {
        provider: SYNC_PROVIDER_S3.to_string(),
        username: existing.username,
        enabled: input.enabled,
        remote_dir: format!("/{normalized_prefix}"),
        s3_endpoint: trimmed_endpoint.clone(),
        s3_region: trimmed_region.clone(),
        s3_bucket: trimmed_bucket.clone(),
        s3_prefix: normalized_prefix.clone(),
        s3_access_key_id: trimmed_ak.clone(),
    };
    save_mobile_sync_config(db, &stored_config)?;

    if !input.enabled {
        sync.resume_auto_sync_after_auth();
        let mut status = sync.get_mobile_status();
        status.available = false;
        status.connected = false;
        status.busy = false;
        status.phase = "idle".to_string();
        status.error = None;
        sync.set_mobile_status(status.clone());
        emit(&status);
        return Ok(status);
    }

    let fail_cfg = |msg: String| -> Result<MobileSyncStatus, String> {
        let mut status = sync.get_mobile_status();
        status.available = false;
        status.connected = false;
        status.busy = false;
        status.phase = "error".to_string();
        status.error = Some(msg.clone());
        sync.set_mobile_status(status.clone());
        emit(&status);
        Err(msg)
    };

    if let Err(err) = validate_s3_endpoint(&trimmed_endpoint, true) {
        return fail_cfg(err);
    }
    if let Err(err) = validate_s3_region(&trimmed_region) {
        return fail_cfg(err);
    }
    if let Err(err) = validate_s3_bucket(&trimmed_bucket) {
        return fail_cfg(err);
    }
    if let Err(err) = validate_s3_access_key_id(&trimmed_ak) {
        return fail_cfg(err);
    }

    let effective_sk = match new_sk {
        Some(sk) => sk,
        None => match load_dpapi_secret(&db.data_dir, MOBILE_S3_SECRET_KEY_SECRET)? {
            Some(sk) => sk,
            None => return fail_cfg("请填写 SecretKey（SK）。".to_string()),
        },
    };

    let client = S3Client::new(
        &trimmed_endpoint,
        &trimmed_region,
        &trimmed_bucket,
        &normalized_prefix,
        &trimmed_ak,
        &effective_sk,
    )?;

    let probe = client.connect().await;
    let mut status = sync.get_mobile_status();
    status.available = true;
    status.busy = false;
    match probe {
        Ok(()) => {
            sync.resume_auto_sync_after_auth();
            status.connected = true;
            status.error = None;
            status.phase = if status.last_sync.is_some() {
                "synced".to_string()
            } else {
                "idle".to_string()
            };
            sync.set_mobile_status(status.clone());
            emit(&status);
            Ok(status)
        }
        Err(err) => {
            let safe_err = redact_secrets(&err, &[&effective_sk]);
            if is_auth_error_message(&safe_err) {
                sync.pause_auto_sync_for_auth();
            }
            status.connected = false;
            status.phase = "error".to_string();
            status.error = Some(safe_err.clone());
            sync.set_mobile_status(status.clone());
            emit(&status);
            Err(safe_err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn configure_mobile_sync_with_endpoint(
    db: &DbState,
    sync: &SyncBridgeState,
    username: String,
    password: Option<String>,
    enabled: bool,
    endpoint: &str,
    allow_loopback_mock: bool,
    emit: impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    let existing = load_mobile_sync_config(db).unwrap_or_default();
    let trimmed_user = username.trim().to_string();
    let new_password = password.and_then(|p| if p.is_empty() { None } else { Some(p) });

    if let Some(ref pw) = new_password {
        save_dpapi_secret(&db.data_dir, MOBILE_WEBDAV_PASSWORD_SECRET, pw)?;
    }

    let stored_config = MobileSyncStoredConfig {
        provider: SYNC_PROVIDER_WEBDAV.to_string(),
        username: trimmed_user.clone(),
        enabled,
        remote_dir: REMOTE_ROOT_DISPLAY.to_string(),
        s3_endpoint: existing.s3_endpoint,
        s3_region: existing.s3_region,
        s3_bucket: existing.s3_bucket,
        s3_prefix: existing.s3_prefix,
        s3_access_key_id: existing.s3_access_key_id,
    };
    save_mobile_sync_config(db, &stored_config)?;

    if !enabled {
        sync.resume_auto_sync_after_auth();
        let mut status = sync.get_mobile_status();
        status.available = false;
        status.connected = false;
        status.busy = false;
        status.phase = "idle".to_string();
        status.error = None;
        sync.set_mobile_status(status.clone());
        emit(&status);
        return Ok(status);
    }

    if trimmed_user.is_empty() {
        let mut status = sync.get_mobile_status();
        status.available = false;
        status.connected = false;
        status.phase = "error".to_string();
        status.error = Some("请填写坚果云账号。".to_string());
        sync.set_mobile_status(status.clone());
        emit(&status);
        return Err("请填写坚果云账号。".to_string());
    }

    let effective_password = match new_password {
        Some(pw) => pw,
        None => load_dpapi_secret(&db.data_dir, MOBILE_WEBDAV_PASSWORD_SECRET)?
            .ok_or_else(|| "请填写坚果云专用应用密码。".to_string())?,
    };

    let client = WebDavClient::new_with_base(
        endpoint,
        &trimmed_user,
        &effective_password,
        allow_loopback_mock,
    )?;

    let probe = client.connect().await;
    let mut status = sync.get_mobile_status();
    status.available = true;
    status.busy = false;
    match probe {
        Ok(()) => {
            sync.resume_auto_sync_after_auth();
            status.connected = true;
            status.error = None;
            status.phase = if status.last_sync.is_some() {
                "synced".to_string()
            } else {
                "idle".to_string()
            };
            sync.set_mobile_status(status.clone());
            emit(&status);
            Ok(status)
        }
        Err(err) => {
            let safe_err = redact_secrets(&err, &[&effective_password]);
            if is_auth_error_message(&safe_err) {
                sync.pause_auto_sync_for_auth();
            }
            status.connected = false;
            status.phase = "error".to_string();
            status.error = Some(safe_err.clone());
            sync.set_mobile_status(status.clone());
            emit(&status);
            Err(safe_err)
        }
    }
}

pub async fn trigger_mobile_sync(
    db: &DbState,
    sync: &SyncBridgeState,
    book_id: Option<String>,
    emit: impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    let config = load_mobile_sync_config(db)?;
    let is_s3 = config.provider.eq_ignore_ascii_case(SYNC_PROVIDER_S3);

    if !config.enabled {
        let mut status = sync.get_mobile_status();
        status.available = false;
        status.connected = false;
        status.busy = false;
        status.phase = "disconnected".to_string();
        status.error = Some("手机同步尚未启用，请先在设置中开启并配置同步服务。".to_string());
        sync.set_mobile_status(status.clone());
        emit(&status);
        return Err("手机同步尚未启用，请先在设置中开启并配置同步服务。".to_string());
    }

    if is_s3 {
        if config.s3_endpoint.trim().is_empty()
            || config.s3_region.trim().is_empty()
            || config.s3_bucket.trim().is_empty()
            || config.s3_access_key_id.trim().is_empty()
        {
            let mut status = sync.get_mobile_status();
            status.available = false;
            status.connected = false;
            status.busy = false;
            status.phase = "disconnected".to_string();
            status.error = Some("S3 同步配置不完整，请先在设置中补全参数。".to_string());
            sync.set_mobile_status(status.clone());
            emit(&status);
            return Err("S3 同步配置不完整，请先在设置中补全参数。".to_string());
        }
        let secret_key = load_dpapi_secret(&db.data_dir, MOBILE_S3_SECRET_KEY_SECRET)?
            .ok_or_else(|| "尚未保存 S3 SecretKey，请在设置中重新配置。".to_string())?;
        let prefix = validate_s3_prefix(&config.s3_prefix)?;
        let client = S3Client::new(
            &config.s3_endpoint,
            &config.s3_region,
            &config.s3_bucket,
            &prefix,
            &config.s3_access_key_id,
            &secret_key,
        )?;
        let account_scope = compute_s3_account_scope(
            &config.s3_endpoint,
            &config.s3_region,
            &config.s3_bucket,
            &prefix,
            &config.s3_access_key_id,
        );
        return run_mobile_sync_with_s3_client(
            db,
            sync,
            &client,
            &account_scope,
            &secret_key,
            book_id.as_deref(),
            emit,
        )
        .await;
    }

    if config.username.trim().is_empty() {
        let mut status = sync.get_mobile_status();
        status.available = false;
        status.connected = false;
        status.busy = false;
        status.phase = "disconnected".to_string();
        status.error = Some("手机同步尚未启用，请先在设置中配置坚果云账号和密码。".to_string());
        sync.set_mobile_status(status.clone());
        emit(&status);
        return Err("手机同步尚未启用，请先在设置中配置坚果云账号和密码。".to_string());
    }

    let password = load_dpapi_secret(&db.data_dir, MOBILE_WEBDAV_PASSWORD_SECRET)?
        .ok_or_else(|| "尚未保存坚果云专用应用密码，请在设置中重新配置。".to_string())?;
    let client = WebDavClient::new_nutstore(&config.username, &password)?;
    let account_scope = compute_webdav_account_scope(NUTSTORE_DEFAULT_ENDPOINT, &config.username);

    run_mobile_sync_with_client(
        db,
        sync,
        &client,
        &account_scope,
        &password,
        book_id.as_deref(),
        emit,
    )
    .await
}

/// Executes a single automatic incremental sync run, checking configuration readiness,
/// non-overlapping `sync_lock`, and mapping 401/403 authorization errors for circuit-breaking.
pub async fn run_auto_sync_once(
    db: &DbState,
    sync: &SyncBridgeState,
    emit: impl Fn(&MobileSyncStatus),
) -> AutoSyncOutcome {
    if !is_mobile_sync_ready(db) {
        return AutoSyncOutcome::SkippedNotConfigured;
    }
    let Ok(config) = load_mobile_sync_config(db) else {
        return AutoSyncOutcome::SkippedNotConfigured;
    };

    if config.provider.eq_ignore_ascii_case(SYNC_PROVIDER_S3) {
        let Ok(Some(secret_key)) = load_dpapi_secret(&db.data_dir, MOBILE_S3_SECRET_KEY_SECRET)
        else {
            return AutoSyncOutcome::SkippedNotConfigured;
        };
        let Ok(prefix) = validate_s3_prefix(&config.s3_prefix) else {
            return AutoSyncOutcome::SkippedNotConfigured;
        };
        let Ok(client) = S3Client::new(
            &config.s3_endpoint,
            &config.s3_region,
            &config.s3_bucket,
            &prefix,
            &config.s3_access_key_id,
            &secret_key,
        ) else {
            return AutoSyncOutcome::SkippedNotConfigured;
        };
        let account_scope = compute_s3_account_scope(
            &config.s3_endpoint,
            &config.s3_region,
            &config.s3_bucket,
            &prefix,
            &config.s3_access_key_id,
        );
        return run_auto_sync_with_backend_outcome(
            db,
            sync,
            &RemoteSyncBackend::S3(&client),
            &account_scope,
            &secret_key,
            emit,
        )
        .await;
    }

    let Ok(Some(password)) = load_dpapi_secret(&db.data_dir, MOBILE_WEBDAV_PASSWORD_SECRET) else {
        return AutoSyncOutcome::SkippedNotConfigured;
    };
    let Ok(client) = WebDavClient::new_nutstore(&config.username, &password) else {
        return AutoSyncOutcome::SkippedNotConfigured;
    };
    let account_scope = compute_webdav_account_scope(NUTSTORE_DEFAULT_ENDPOINT, &config.username);

    run_auto_sync_with_client_outcome(db, sync, &client, &account_scope, &password, emit).await
}

/// Testable auto-sync execution wrapper using an injected `WebDavClient`.
pub async fn run_auto_sync_with_client_outcome(
    db: &DbState,
    sync: &SyncBridgeState,
    client: &WebDavClient,
    account_scope: &str,
    secret_for_redaction: &str,
    emit: impl Fn(&MobileSyncStatus),
) -> AutoSyncOutcome {
    run_auto_sync_with_backend_outcome(
        db,
        sync,
        &RemoteSyncBackend::WebDav(client),
        account_scope,
        secret_for_redaction,
        emit,
    )
    .await
}

async fn run_auto_sync_with_backend_outcome(
    db: &DbState,
    sync: &SyncBridgeState,
    backend: &RemoteSyncBackend<'_>,
    account_scope: &str,
    secret_for_redaction: &str,
    emit: impl Fn(&MobileSyncStatus),
) -> AutoSyncOutcome {
    let (res, acquired_lock) = run_mobile_sync_with_backend_inner(
        db,
        sync,
        backend,
        account_scope,
        secret_for_redaction,
        None,
        emit,
    )
    .await;
    if !acquired_lock {
        return AutoSyncOutcome::SkippedBusy;
    }
    match res {
        Ok(_) => AutoSyncOutcome::RanOk,
        Err(err) if is_auth_error_message(&err) => AutoSyncOutcome::AuthError,
        Err(_) => AutoSyncOutcome::TransientError,
    }
}

/// Core desktop auto-sync scheduler loop:
/// 1) Startup delayed sync (default 5s);
/// 2) Immediate sync on summary completion;
/// 3) Trailing debounced sync (default 15s) on progress/anchor/highlight/meta/SiYuan mutations;
/// 4) Window-focus sync with cooldown (default 15s) when switching back to desktop Folio;
/// 5) Periodic incremental sync (default 60s), auto-paused on 401/403 until reconfigured.
pub async fn run_auto_sync_loop<F, Fut>(
    mut rx: UnboundedReceiver<AutoSyncSignal>,
    auth_paused: Arc<AtomicBool>,
    timings: AutoSyncTimings,
    mut run_sync: F,
) where
    F: FnMut(AutoSyncReason) -> Fut,
    Fut: Future<Output = AutoSyncOutcome>,
{
    let mut startup_deadline: Option<Instant> = Some(Instant::now() + timings.startup_delay);
    let mut debounce_deadline: Option<Instant> = None;
    let mut last_completed_at: Option<Instant> = None;
    let mut periodic =
        tokio::time::interval_at(Instant::now() + timings.periodic_interval, timings.periodic_interval);
    periodic.set_missed_tick_behavior(MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            maybe_sig = rx.recv() => {
                let Some(sig) = maybe_sig else {
                    break;
                };
                match sig {
                    AutoSyncSignal::Shutdown => break,
                    AutoSyncSignal::PauseForAuthError => {
                        auth_paused.store(true, Ordering::SeqCst);
                        debounce_deadline = None;
                        startup_deadline = None;
                    }
                    AutoSyncSignal::ResumeFromAuthPause => {
                        auth_paused.store(false, Ordering::SeqCst);
                        periodic.reset();
                    }
                    AutoSyncSignal::DebouncedChange => {
                        if !auth_paused.load(Ordering::SeqCst) {
                            debounce_deadline = Some(Instant::now() + timings.debounce_delay);
                        }
                    }
                    AutoSyncSignal::WindowFocus => {
                        if !auth_paused.load(Ordering::SeqCst)
                            && startup_deadline.is_none()
                            && last_completed_at
                                .map_or(true, |t| t.elapsed() >= timings.debounce_delay)
                        {
                            match run_sync(AutoSyncReason::WindowFocus).await {
                                AutoSyncOutcome::AuthError => {
                                    auth_paused.store(true, Ordering::SeqCst);
                                    debounce_deadline = None;
                                }
                                AutoSyncOutcome::RanOk => {
                                    auth_paused.store(false, Ordering::SeqCst);
                                    last_completed_at = Some(Instant::now());
                                }
                                AutoSyncOutcome::SkippedNotConfigured
                                | AutoSyncOutcome::SkippedBusy
                                | AutoSyncOutcome::TransientError => {}
                            }
                        }
                    }
                    AutoSyncSignal::Immediate => {
                        if !auth_paused.load(Ordering::SeqCst) {
                            debounce_deadline = None;
                            startup_deadline = None;
                            match run_sync(AutoSyncReason::Immediate).await {
                                AutoSyncOutcome::AuthError => {
                                    auth_paused.store(true, Ordering::SeqCst);
                                    debounce_deadline = None;
                                }
                                AutoSyncOutcome::SkippedBusy => {
                                    debounce_deadline = Some(Instant::now() + timings.busy_retry_delay);
                                }
                                AutoSyncOutcome::RanOk => {
                                    auth_paused.store(false, Ordering::SeqCst);
                                    last_completed_at = Some(Instant::now());
                                }
                                AutoSyncOutcome::SkippedNotConfigured | AutoSyncOutcome::TransientError => {}
                            }
                        }
                    }
                }
            }
            _ = async {
                match startup_deadline {
                    Some(d) => tokio::time::sleep_until(d).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                startup_deadline = None;
                if !auth_paused.load(Ordering::SeqCst) {
                    match run_sync(AutoSyncReason::Startup).await {
                        AutoSyncOutcome::AuthError => {
                            auth_paused.store(true, Ordering::SeqCst);
                            debounce_deadline = None;
                        }
                        AutoSyncOutcome::SkippedBusy => {
                            debounce_deadline = Some(Instant::now() + timings.busy_retry_delay);
                        }
                        AutoSyncOutcome::RanOk => {
                            auth_paused.store(false, Ordering::SeqCst);
                            last_completed_at = Some(Instant::now());
                        }
                        AutoSyncOutcome::SkippedNotConfigured | AutoSyncOutcome::TransientError => {}
                    }
                }
            }
            _ = async {
                match debounce_deadline {
                    Some(d) => tokio::time::sleep_until(d).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                debounce_deadline = None;
                if !auth_paused.load(Ordering::SeqCst) {
                    match run_sync(AutoSyncReason::Debounced).await {
                        AutoSyncOutcome::AuthError => {
                            auth_paused.store(true, Ordering::SeqCst);
                            debounce_deadline = None;
                        }
                        AutoSyncOutcome::SkippedBusy => {
                            debounce_deadline = Some(Instant::now() + timings.busy_retry_delay);
                        }
                        AutoSyncOutcome::RanOk => {
                            auth_paused.store(false, Ordering::SeqCst);
                            last_completed_at = Some(Instant::now());
                        }
                        AutoSyncOutcome::SkippedNotConfigured | AutoSyncOutcome::TransientError => {}
                    }
                }
            }
            _ = periodic.tick() => {
                if !auth_paused.load(Ordering::SeqCst) {
                    match run_sync(AutoSyncReason::Periodic).await {
                        AutoSyncOutcome::AuthError => {
                            auth_paused.store(true, Ordering::SeqCst);
                            debounce_deadline = None;
                        }
                        AutoSyncOutcome::RanOk => {
                            auth_paused.store(false, Ordering::SeqCst);
                            last_completed_at = Some(Instant::now());
                        }
                        AutoSyncOutcome::SkippedNotConfigured
                        | AutoSyncOutcome::SkippedBusy
                        | AutoSyncOutcome::TransientError => {}
                    }
                }
            }
        }
    }
}

/// Core mobile sync pipeline decoupled from production endpoint & Tauri `AppHandle` for full testability.
#[allow(clippy::too_many_arguments)]
pub async fn run_mobile_sync_with_client(
    db: &DbState,
    sync: &SyncBridgeState,
    client: &WebDavClient,
    account_scope: &str,
    secret_for_redaction: &str,
    target_book_id: Option<&str>,
    emit: impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    let (res, _) = run_mobile_sync_with_backend_inner(
        db,
        sync,
        &RemoteSyncBackend::WebDav(client),
        account_scope,
        secret_for_redaction,
        target_book_id,
        emit,
    )
    .await;
    res
}

/// Core mobile sync pipeline using an S3 client (Qiniu Kodo / Cloudflare R2 / Aliyun OSS / MinIO / AWS S3).
#[allow(clippy::too_many_arguments)]
pub async fn run_mobile_sync_with_s3_client(
    db: &DbState,
    sync: &SyncBridgeState,
    client: &S3Client,
    account_scope: &str,
    secret_for_redaction: &str,
    target_book_id: Option<&str>,
    emit: impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    let (res, _) = run_mobile_sync_with_backend_inner(
        db,
        sync,
        &RemoteSyncBackend::S3(client),
        account_scope,
        secret_for_redaction,
        target_book_id,
        emit,
    )
    .await;
    res
}

#[allow(clippy::too_many_arguments)]
async fn run_mobile_sync_with_backend_inner(
    db: &DbState,
    sync: &SyncBridgeState,
    backend: &RemoteSyncBackend<'_>,
    account_scope: &str,
    secret_for_redaction: &str,
    target_book_id: Option<&str>,
    emit: impl Fn(&MobileSyncStatus),
) -> (Result<MobileSyncStatus, String>, bool) {
    // Prevent overlapping sync runs using the in-flight guard.
    let Ok(_guard) = sync.sync_lock.try_lock() else {
        return (Ok(sync.get_mobile_status()), false);
    };

    let mut status = sync.get_mobile_status();
    status.available = true;
    status.busy = true;
    status.phase = "starting".to_string();
    status.error = None;
    status.warnings.clear();
    sync.set_mobile_status(status.clone());
    emit(&status);

    let outcome = run_sync_inner(
        db,
        sync,
        backend,
        account_scope,
        target_book_id,
        &mut status,
        &emit,
    )
    .await;

    match outcome {
        Ok(final_status) => {
            sync.resume_auto_sync_after_auth();
            sync.set_mobile_status(final_status.clone());
            emit(&final_status);
            (Ok(final_status), true)
        }
        Err(raw_err) => {
            let safe_err = redact_secrets(&raw_err, &[secret_for_redaction]);
            if is_auth_error_message(&safe_err) {
                sync.pause_auto_sync_for_auth();
            }
            status.busy = false;
            status.phase = "error".to_string();
            status.error = Some(safe_err.clone());
            if safe_err.contains("授权失败") || safe_err.contains("无法连接") || safe_err.contains("超时")
            {
                status.connected = false;
            }
            sync.set_mobile_status(status.clone());
            emit(&status);
            (Err(safe_err), true)
        }
    }
}

struct PreparedDesktopChats {
    revision: String,
    file: String,
    bytes: Vec<u8>,
    chat_count: usize,
}

struct BookExtRuntimeInfo {
    book_id: String,
    author: String,
    group_name: String,
    completed: bool,
    updated_at: String,
    highlights: Vec<Highlight>,
    siyuan_state: StoredBookSiYuanState,
    siyuan_updated_at: Option<String>,
    desktop_chats: Option<PreparedDesktopChats>,
}

async fn ensure_immutable_object_uploaded(
    backend: &RemoteSyncBackend<'_>,
    file_name: &str,
    expected_len: u64,
    load_bytes: impl FnOnce() -> Result<Vec<u8>, String>,
) -> Result<(), String> {
    if let Ok(Some(meta)) = backend.object_exists(file_name).await {
        if meta.size.map_or(true, |sz| sz == expected_len) {
            return Ok(());
        }
    }
    let bytes = load_bytes()?;
    backend.upload(file_name, &bytes).await
}

async fn run_sync_inner(
    db: &DbState,
    sync: &SyncBridgeState,
    backend: &RemoteSyncBackend<'_>,
    account_scope: &str,
    target_book_id: Option<&str>,
    status: &mut MobileSyncStatus,
    emit: &impl Fn(&MobileSyncStatus),
) -> Result<MobileSyncStatus, String> {
    backend.connect().await?;

    status.connected = true;
    status.phase = "syncing".to_string();
    sync.set_mobile_status(status.clone());
    emit(status);

    let mut state = load_persisted_sync_state(db)?;
    if state.device_id.is_empty() || !is_valid_device_id(&state.device_id) {
        state.device_id = Uuid::new_v4().to_string();
    }
    if state.account_scope != account_scope {
        state.account_scope = account_scope.to_string();
        state.objects.clear();
        state.manifest_revision = None;
        state.ext_manifest_revision = None;
        state.progress_revision = None;
        state.state_revision = None;
        state.remote_progress_etags.clear();
        state.remote_state_etags.clear();
        state.known_book_hashes.clear();
        state.last_gc_signature = None;
    }

    let books_data = load_books_for_sync(db)?;
    let mut warnings: Vec<String> = Vec::new();
    let mut had_scan_error = false;
    let mut scanned_books: Vec<ScannedSyncBook> = Vec::new();
    let mut seen_hashes: HashSet<String> = HashSet::new();
    let mut hash_to_book_info: HashMap<String, (String, usize, MobileBookInput)> = HashMap::new();
    let mut hash_to_ext_info: HashMap<String, BookExtRuntimeInfo> = HashMap::new();

    for bd in books_data {
        let should_scan_strict = target_book_id.map_or(true, |tid| tid == bd.book.id);
        match scan_sync_book(
            &db.data_dir,
            &bd.book,
            &bd.source_blocks,
            &bd.chapter_titles,
            &bd.cards,
        ) {
            Ok(scanned) => {
                let book_hash = scanned.entry.id.clone();
                if !seen_hashes.insert(book_hash.clone()) {
                    continue;
                }
                if let Some(w) = &scanned.warning {
                    if should_scan_strict {
                        warnings.push(format!("《{}》：{}", bd.book.title, w));
                    }
                }

                // Prepare immutable desktop AI chat snapshot when book has desktop chat sessions.
                let desktop_chats = if !bd.chat_sessions.is_empty() {
                    let chats_snapshot = DesktopChatsSnapshotV1 {
                        version: 1,
                        book_hash: book_hash.clone(),
                        sessions: bd.chat_sessions,
                    };
                    match validate_desktop_chats_snapshot_v1(&chats_snapshot)
                        .and_then(|()| {
                            serde_json::to_vec(&chats_snapshot)
                                .map_err(|e| format!("序列化桌面 AI 对话快照失败: {e}"))
                        }) {
                        Ok(bytes) if bytes.len() <= MAX_DESKTOP_CHATS_BYTES => {
                            let revision = sha256_hex(&bytes);
                            let file = format!("desktop-chats-{book_hash}-{revision}.json");
                            Some(PreparedDesktopChats {
                                revision,
                                file,
                                bytes,
                                chat_count: chats_snapshot.sessions.len(),
                            })
                        }
                        Ok(_) => {
                            if should_scan_strict {
                                warnings.push(format!(
                                    "《{}》：桌面 AI 对话快照超过 8 MB 上限，已跳过对话导出。",
                                    bd.book.title
                                ));
                            }
                            None
                        }
                        Err(err) => {
                            if should_scan_strict {
                                warnings.push(format!("《{}》：{}", bd.book.title, err));
                            }
                            None
                        }
                    }
                } else {
                    None
                };

                hash_to_book_info.insert(
                    book_hash.clone(),
                    (bd.book.id.clone(), bd.total_chapters, bd.book.clone()),
                );
                hash_to_ext_info.insert(
                    book_hash,
                    BookExtRuntimeInfo {
                        book_id: bd.book.id.clone(),
                        author: bd.author,
                        group_name: bd.group_name,
                        completed: bd.completed,
                        updated_at: bd.book.updated_at.clone(),
                        highlights: bd.highlights,
                        siyuan_state: bd.siyuan_state,
                        siyuan_updated_at: bd.siyuan_updated_at,
                        desktop_chats,
                    },
                );
                scanned_books.push(scanned);
            }
            Err(err) => {
                had_scan_error = true;
                if should_scan_strict {
                    warnings.push(format!("《{}》同步跳过：{}", bd.book.title, err));
                }
            }
        }
    }

    let previous_known: HashSet<&str> =
        state.known_book_hashes.iter().map(String::as_str).collect();
    let has_new_local_book = seen_hashes.iter().any(|h| !previous_known.contains(h.as_str()));

    // 1. Upload ALL immutable content-addressed objects FIRST (EPUB + cards JSON + desktop-chats JSON).
    //    Checks remote existence before uploading and checkpoints SQLite state per book so any
    //    mid-sync failure never re-uploads completed books.
    for scanned in &scanned_books {
        let upload_this = target_book_id.map_or(true, |tid| tid == scanned.book.id);
        if !upload_this {
            continue;
        }
        let mut book_objects_updated = false;
        if !state.objects.get(&scanned.entry.epub_file).copied().unwrap_or(false) {
            ensure_immutable_object_uploaded(
                backend,
                &scanned.entry.epub_file,
                scanned.entry.bytes,
                || {
                    read_verified_epub(
                        &scanned.epub_full_path,
                        &scanned.entry.id,
                        &scanned.entry.epub_revision,
                    )
                },
            )
            .await?;
            state.objects.insert(scanned.entry.epub_file.clone(), true);
            book_objects_updated = true;
        }
        if !state.objects.get(&scanned.entry.cards_file).copied().unwrap_or(false) {
            ensure_immutable_object_uploaded(
                backend,
                &scanned.entry.cards_file,
                scanned.cards_bytes.len() as u64,
                || Ok(scanned.cards_bytes.clone()),
            )
            .await?;
            state.objects.insert(scanned.entry.cards_file.clone(), true);
            book_objects_updated = true;
        }
        if let Some(ext) = hash_to_ext_info.get(&scanned.entry.id) {
            if let Some(chats) = &ext.desktop_chats {
                if !state.objects.get(&chats.file).copied().unwrap_or(false) {
                    let exists_remotely = match backend.object_exists(&chats.file).await {
                        Ok(Some(meta)) => {
                            meta.size.map_or(true, |sz| sz == chats.bytes.len() as u64)
                        }
                        _ => false,
                    };
                    if !exists_remotely {
                        backend.upload_desktop_chats(&chats.file, &chats.bytes).await?;
                    }
                    state.objects.insert(chats.file.clone(), true);
                    book_objects_updated = true;
                }
            }
        }
        if book_objects_updated {
            save_persisted_sync_state(db, &state)?;
        }
    }

    // 2. Publish `library-v2.json` (100% backward compatible, canonical ID order so
    //    reading progress updates on other books never reorder the manifest or bust ETags).
    let mut published_entries: Vec<LibraryManifestEntry> = scanned_books
        .iter()
        .filter(|b| {
            state.objects.get(&b.entry.epub_file).copied().unwrap_or(false)
                && state.objects.get(&b.entry.cards_file).copied().unwrap_or(false)
        })
        .map(|b| b.entry.clone())
        .collect();
    published_entries.sort_by(|a, b| a.id.cmp(&b.id));

    let manifest = LibraryManifestV2 {
        version: 2,
        books: published_entries,
    };
    validate_manifest_v2(&manifest)?;
    let manifest_bytes =
        serde_json::to_vec(&manifest).map_err(|e| format!("序列化 library-v2.json 失败: {e}"))?;
    let manifest_revision = sha256_hex(&manifest_bytes);
    if state.manifest_revision.as_deref() != Some(manifest_revision.as_str()) {
        backend.upload("library-v2.json", &manifest_bytes).await?;
        state.manifest_revision = Some(manifest_revision.clone());
    }

    // 3. Sync per-device reading progress documents & update local SQLite when remote is newer.
    sync_progress_documents(
        db,
        backend,
        &hash_to_book_info,
        &mut state,
        has_new_local_book,
    )
    .await?;

    // 4. Sync per-device lightweight state documents (`state/state-<deviceId>.json`):
    //    highlights (with tombstones), bookMeta (groupName/completed), and siyuanBindings.
    sync_state_documents(
        db,
        backend,
        &mut hash_to_ext_info,
        &mut state,
        has_new_local_book,
    )
    .await?;

    // 5. Publish `folio-ext-v1.json` with post-merge group/completed metadata and uploaded desktop chats.
    let ext_books: Vec<FolioMobileExtBookEntry> = manifest
        .books
        .iter()
        .filter_map(|entry| {
            let ext = hash_to_ext_info.get(&entry.id)?;
            let (desktop_chats_revision, desktop_chats_file, chat_count) = match &ext.desktop_chats
            {
                Some(chats) if state.objects.get(&chats.file).copied().unwrap_or(false) => (
                    Some(chats.revision.clone()),
                    Some(chats.file.clone()),
                    chats.chat_count,
                ),
                _ => (None, None, 0),
            };
            Some(FolioMobileExtBookEntry {
                id: entry.id.clone(),
                author: ext.author.clone(),
                group_name: ext.group_name.clone(),
                completed: ext.completed,
                desktop_chats_revision,
                desktop_chats_file,
                chat_count,
            })
        })
        .collect();

    let ext_books_bytes = serde_json::to_vec(&ext_books)
        .map_err(|e| format!("序列化 folio-ext-v1.json 书籍列表失败: {e}"))?;
    let ext_books_rev = sha256_hex(&ext_books_bytes);
    if state.ext_manifest_revision.as_deref() != Some(ext_books_rev.as_str()) {
        let ext_manifest = FolioMobileExtManifestV1 {
            version: 1,
            updated_at: Utc::now().timestamp_millis(),
            books: ext_books.clone(),
        };
        validate_ext_manifest_v1(&ext_manifest)?;
        let ext_bytes = serde_json::to_vec(&ext_manifest)
            .map_err(|e| format!("序列化 folio-ext-v1.json 失败: {e}"))?;
        backend.upload_ext_manifest_json(&ext_bytes).await?;
        state.ext_manifest_revision = Some(ext_books_rev.clone());
    }

    // 6. Best-effort orphan snapshot garbage collection (runs only on full, error-free sync
    //    when published manifests changed, so idle polls incur ZERO extra root directory listings).
    let gc_signature = format!("{manifest_revision}:{ext_books_rev}");
    if target_book_id.is_none()
        && !had_scan_error
        && state.last_gc_signature.as_deref() != Some(gc_signature.as_str())
    {
        let mut referenced: HashSet<String> = HashSet::new();
        for entry in &manifest.books {
            referenced.insert(entry.epub_file.clone());
            referenced.insert(entry.cards_file.clone());
        }
        for ext_entry in &ext_books {
            if let Some(chat_file) = &ext_entry.desktop_chats_file {
                referenced.insert(chat_file.clone());
            }
        }
        if let Ok(root_files) = backend.list_root_files().await {
            let mut all_deletes_ok = true;
            for obj in root_files {
                if is_folio_immutable_object_filename(&obj.name) && !referenced.contains(&obj.name)
                {
                    if backend.delete_orphan_root_object(&obj.name).await.is_ok() {
                        state.objects.remove(&obj.name);
                    } else {
                        all_deletes_ok = false;
                    }
                }
            }
            if all_deletes_ok {
                state.last_gc_signature = Some(gc_signature);
            }
        }
    }

    let mut sorted_hashes: Vec<String> = seen_hashes.into_iter().collect();
    sorted_hashes.sort();
    state.known_book_hashes = sorted_hashes;

    let now_rfc3339 = Utc::now().to_rfc3339();
    state.last_sync = Some(now_rfc3339.clone());
    save_persisted_sync_state(db, &state)?;

    let uploaded_count = manifest.books.len();
    let total_cards: usize = manifest.books.iter().map(|b| b.cards).sum();
    let phase = if warnings.is_empty() {
        "synced".to_string()
    } else {
        "warning".to_string()
    };

    Ok(MobileSyncStatus {
        available: true,
        phase,
        connected: true,
        busy: false,
        last_sync: Some(now_rfc3339),
        error: None,
        warnings,
        books: scanned_books.len(),
        uploaded: uploaded_count,
        cards: total_cards,
    })
}

fn next_monotonic_local_ts(now_ms: i64, prev_ts: i64) -> i64 {
    let max_valid = now_ms.saturating_add(MAX_FUTURE_CLOCK_SKEW_MS - 1_000);
    now_ms.max(prev_ts.saturating_add(1)).min(max_valid).max(1)
}

fn highlight_alive_sig(book_hash: &str, h: &Highlight) -> String {
    format!(
        "alive|{}|{}|{}|{}|{}|{}",
        book_hash,
        h.chapter_id,
        h.cfi_range,
        h.source_id.as_deref().unwrap_or(""),
        h.quote,
        h.color
    )
}

fn highlight_record_sig(rec: &SharedHighlightRecord) -> String {
    if rec.deleted.unwrap_or(false) {
        format!("deleted|{}", rec.book_hash)
    } else {
        format!(
            "alive|{}|{}|{}|{}|{}|{}",
            rec.book_hash,
            rec.chapter_id,
            rec.cfi_range,
            rec.source_id.as_deref().unwrap_or(""),
            rec.quote,
            rec.color
        )
    }
}

fn book_meta_sig(group_name: &str, completed: bool) -> String {
    format!("meta|{}|{}", group_name.trim(), completed)
}

fn siyuan_state_sig(
    binding: Option<&SharedSiYuanBindingPayload>,
    topic_memory: &BTreeMap<String, String>,
) -> String {
    serde_json::to_string(&(binding, topic_memory)).unwrap_or_default()
}

async fn sync_state_documents(
    db: &DbState,
    backend: &RemoteSyncBackend<'_>,
    hash_to_ext_info: &mut HashMap<String, BookExtRuntimeInfo>,
    state: &mut PersistedSyncState,
    bypass_etag_cache: bool,
) -> Result<(), String> {
    let now_ms = Utc::now().timestamp_millis();
    let device_id = state.device_id.to_ascii_lowercase();
    let mut own = MobileDeviceStateDocV1::empty(device_id.clone());

    // -------------------------------------------------------------------------
    // Phase A: Collect THIS device's own local records (strict Anti-Echo)
    // -------------------------------------------------------------------------
    let mut current_hl_ids_by_book: HashSet<String> = HashSet::new();

    for (book_hash, ext) in hash_to_ext_info.iter() {
        // 1) Highlights currently alive in SQLite
        for hl in &ext.highlights {
            current_hl_ids_by_book.insert(hl.id.clone());
            let color = if is_valid_highlight_color(&hl.color) {
                hl.color.clone()
            } else {
                "amber".to_string()
            };
            let normalized_hl = Highlight {
                color,
                ..hl.clone()
            };
            let sig = highlight_alive_sig(book_hash, &normalized_hl);
            let existing = state.highlight_records.get(&normalized_hl.id).cloned();

            let rec_for_own = match existing {
                Some(rec) if rec.signature == sig => {
                    if rec.from_remote {
                        None // Anti-Echo: never re-emit unmodified remote highlight
                    } else {
                        Some(rec.record)
                    }
                }
                prev => {
                    let updated_at = match &prev {
                        None => parse_timestamp_ms(&normalized_hl.created_at, now_ms).min(now_ms),
                        Some(p) => next_monotonic_local_ts(now_ms, p.record.updated_at),
                    };
                    let shared = SharedHighlightRecord {
                        id: normalized_hl.id.clone(),
                        book_hash: book_hash.clone(),
                        chapter_id: normalized_hl.chapter_id.clone(),
                        cfi_range: normalized_hl.cfi_range.clone(),
                        source_id: normalized_hl.source_id.clone(),
                        quote: normalized_hl.quote.clone(),
                        color: normalized_hl.color.clone(),
                        created_at: normalized_hl.created_at.clone(),
                        updated_at,
                        deleted: None,
                    };
                    state.highlight_records.insert(
                        shared.id.clone(),
                        LocalHighlightSyncRecord {
                            signature: sig,
                            record: shared.clone(),
                            from_remote: false,
                        },
                    );
                    Some(shared)
                }
            };

            if let Some(rec) = rec_for_own {
                if is_valid_highlight_record(&rec, now_ms) {
                    own.highlights.insert(rec.id.clone(), rec);
                }
            }
        }

        // 2) Book metadata (groupName + completed)
        let clean_group = ext.group_name.trim().to_string();
        let meta_sig = book_meta_sig(&clean_group, ext.completed);
        let existing_meta = state.book_meta_records.get(book_hash).cloned();
        let meta_for_own = match existing_meta {
            Some(rec) if rec.signature == meta_sig => {
                if rec.from_remote {
                    None // Anti-Echo
                } else {
                    Some(rec.record)
                }
            }
            None if clean_group.is_empty() && !ext.completed => {
                // Unmodified default shelf state: record baseline with updated_at = 0 so
                // any remote change wins, while later local edits emit a fresh update.
                state.book_meta_records.insert(
                    book_hash.clone(),
                    LocalBookMetaSyncRecord {
                        signature: meta_sig,
                        record: SharedBookMetaRecord {
                            book_hash: book_hash.clone(),
                            group_name: String::new(),
                            completed: false,
                            updated_at: 0,
                            event_id: String::new(),
                        },
                        from_remote: true,
                    },
                );
                None
            }
            prev => {
                let updated_at = match &prev {
                    None => parse_timestamp_ms(&ext.updated_at, now_ms).min(now_ms),
                    Some(p) => next_monotonic_local_ts(now_ms, p.record.updated_at),
                };
                let rec = SharedBookMetaRecord {
                    book_hash: book_hash.clone(),
                    group_name: clean_group,
                    completed: ext.completed,
                    updated_at,
                    event_id: format!("desktop-meta-{}", Uuid::new_v4()),
                };
                state.book_meta_records.insert(
                    book_hash.clone(),
                    LocalBookMetaSyncRecord {
                        signature: meta_sig,
                        record: rec.clone(),
                        from_remote: false,
                    },
                );
                Some(rec)
            }
        };
        if let Some(rec) = meta_for_own {
            if is_valid_book_meta_record(&rec, now_ms) {
                own.book_meta.insert(book_hash.clone(), rec);
            }
        }

        // 3) SiYuan book database bindings & topicMemory
        let db_binding = ext
            .siyuan_state
            .binding
            .as_ref()
            .map(SharedSiYuanBindingPayload::from)
            .filter(is_valid_siyuan_binding_payload);
        let db_topics: BTreeMap<String, String> = ext
            .siyuan_state
            .topic_memory
            .iter()
            .filter_map(|(k, v)| {
                let tk = k.trim();
                let tv = v.trim();
                if tk.is_empty() || tv.is_empty() {
                    None
                } else {
                    Some((tk.to_string(), tv.to_string()))
                }
            })
            .collect();
        let db_sy_sig = siyuan_state_sig(db_binding.as_ref(), &db_topics);
        let has_local_sy = db_binding.is_some() || !db_topics.is_empty();

        let sy_for_own = match state.siyuan_binding_records.get(book_hash).cloned() {
            Some(rec) if rec.last_db_signature == db_sy_sig => {
                // SQLite unchanged since last sync -> only emit this device's own edits (never remote ones).
                rec.own_record
            }
            Some(mut rec) => {
                if !has_local_sy {
                    rec.own_record.clone()
                } else {
                    // SQLite changed locally: diff against previously merged state to avoid echoing remote keys.
                    let mut next_own = rec.own_record.unwrap_or_else(|| SharedSiYuanBindingRecord {
                        book_hash: book_hash.clone(),
                        binding: None,
                        topic_memory: BTreeMap::new(),
                        updated_at: 0,
                        event_id: String::new(),
                    });
                    let mut changed = false;
                    if db_binding != rec.merged_record.binding {
                        next_own.binding = db_binding.clone();
                        changed = true;
                    }
                    for (k, v) in &db_topics {
                        if rec.merged_record.topic_memory.get(k) != Some(v) {
                            next_own.topic_memory.insert(k.clone(), v.clone());
                            changed = true;
                        }
                    }
                    if changed {
                        let base_ts = rec.merged_record.updated_at.max(next_own.updated_at);
                        next_own.updated_at = next_monotonic_local_ts(now_ms, base_ts);
                        next_own.event_id = format!("desktop-sy-{}", Uuid::new_v4());
                    }
                    let own_opt = if next_own.binding.is_some() || !next_own.topic_memory.is_empty()
                    {
                        if next_own.updated_at <= 0 {
                            next_own.updated_at = now_ms;
                            next_own.event_id = format!("desktop-sy-{}", Uuid::new_v4());
                        }
                        Some(next_own)
                    } else {
                        None
                    };
                    rec.last_db_signature = db_sy_sig;
                    rec.own_record = own_opt.clone();
                    state.siyuan_binding_records.insert(book_hash.clone(), rec);
                    own_opt
                }
            }
            None => {
                if !has_local_sy {
                    None
                } else {
                    let ts = ext
                        .siyuan_updated_at
                        .as_deref()
                        .map(|s| parse_timestamp_ms(s, now_ms).min(now_ms))
                        .unwrap_or(now_ms);
                    let rec = SharedSiYuanBindingRecord {
                        book_hash: book_hash.clone(),
                        binding: db_binding,
                        topic_memory: db_topics,
                        updated_at: ts,
                        event_id: format!("desktop-sy-{}", Uuid::new_v4()),
                    };
                    state.siyuan_binding_records.insert(
                        book_hash.clone(),
                        LocalSiYuanSyncRecord {
                            last_db_signature: db_sy_sig,
                            own_record: Some(rec.clone()),
                            merged_record: rec.clone(),
                        },
                    );
                    Some(rec)
                }
            }
        };

        if let Some(rec) = sy_for_own {
            if is_valid_siyuan_binding_record(&rec, now_ms) {
                own.siyuan_bindings.insert(book_hash.clone(), rec);
            }
        }
    }

    // Detect highlights that were previously synced for known books and deleted locally on desktop.
    let known_hl_keys: Vec<String> = state.highlight_records.keys().cloned().collect();
    for hl_id in known_hl_keys {
        if current_hl_ids_by_book.contains(&hl_id) {
            continue;
        }
        let Some(mut rec) = state.highlight_records.get(&hl_id).cloned() else {
            continue;
        };
        if !hash_to_ext_info.contains_key(&rec.record.book_hash) {
            continue;
        }
        if rec.record.deleted.unwrap_or(false) {
            // Already tombstoned: emit ONLY if created by this device (Anti-Echo).
            if !rec.from_remote && is_valid_highlight_record(&rec.record, now_ms) {
                own.highlights.insert(rec.record.id.clone(), rec.record);
            }
        } else {
            // Was alive in SQLite at previous sync, now deleted locally -> emit tombstone!
            let updated_at = next_monotonic_local_ts(now_ms, rec.record.updated_at);
            rec.record.deleted = Some(true);
            rec.record.updated_at = updated_at;
            rec.signature = format!("deleted|{}", rec.record.book_hash);
            rec.from_remote = false;
            state.highlight_records.insert(hl_id.clone(), rec.clone());
            if is_valid_highlight_record(&rec.record, now_ms) {
                own.highlights.insert(rec.record.id.clone(), rec.record);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Phase B: Upload `state-<ownDeviceId>.json` if changed (<= 4 MB, MKCOL on first write)
    // -------------------------------------------------------------------------
    let own_state_file = format!("state-{device_id}.json");
    let own_bytes =
        serde_json::to_vec(&own).map_err(|e| format!("序列化本地同步状态文档失败: {e}"))?;
    if own_bytes.len() > MAX_STATE_DOC_BYTES {
        return Err("本地同步状态文档超过 4 MB 上限。".to_string());
    }
    let own_revision = sha256_hex(&own_bytes);
    if (!own.is_empty() || state.state_revision.is_some())
        && state.state_revision.as_deref() != Some(own_revision.as_str())
    {
        backend.upload_state_json(&own_state_file, &own_bytes).await?;
        state.state_revision = Some(own_revision);
    }

    // -------------------------------------------------------------------------
    // Phase C: Download changed peer `state-*.json` files (ETag skip + If-None-Match 304)
    // -------------------------------------------------------------------------
    let mut all_docs = vec![own];
    let listed_state_files = backend.state_files_with_meta().await?;
    let active_peer_names: HashSet<String> = listed_state_files
        .iter()
        .filter(|entry| !entry.name.eq_ignore_ascii_case(&own_state_file))
        .map(|entry| entry.name.clone())
        .collect();
    let mut pending_etags: HashMap<String, String> = HashMap::new();

    for entry in listed_state_files {
        if entry.name.eq_ignore_ascii_case(&own_state_file) {
            continue;
        }
        let cached_etag = if bypass_etag_cache {
            None
        } else {
            state.remote_state_etags.get(&entry.name).map(String::as_str)
        };
        if let (Some(listed_tag), Some(prev_tag)) = (entry.etag.as_deref(), cached_etag) {
            if listed_tag == prev_tag {
                continue;
            }
        }
        match backend
            .download_state_json_conditional(&entry.name, cached_etag)
            .await
        {
            Ok(ConditionalJsonDownload::Modified { value, etag }) => {
                if let Ok(doc) = serde_json::from_value::<MobileDeviceStateDocV1>(value) {
                    if doc.version == 1 {
                        all_docs.push(doc);
                        if let Some(tag) = etag.or(entry.etag) {
                            pending_etags.insert(entry.name, tag);
                        }
                    }
                }
            }
            Ok(ConditionalJsonDownload::NotModified) => {
                if let Some(tag) = entry.etag {
                    pending_etags.insert(entry.name, tag);
                }
            }
            Ok(ConditionalJsonDownload::NotFound) => {}
            Err(DownloadJsonError::InvalidJson(_)) | Err(DownloadJsonError::TooLarge(_)) => {
                // Skip corrupt or oversized peer state documents without failing sync.
            }
            Err(DownloadJsonError::NetworkOrHttp(err)) => {
                return Err(err);
            }
        }
    }

    let combined = merge_state_documents(&all_docs, now_ms);

    // -------------------------------------------------------------------------
    // Phase D: Apply winning remote state back into SQLite (marking `from_remote = true`)
    // -------------------------------------------------------------------------

    // 1) Highlights -> SQLite `highlights` (DELETE on tombstone, UPSERT otherwise)
    for (hl_id, winning_hl) in combined.highlights {
        let Some(ext) = hash_to_ext_info.get(&winning_hl.book_hash) else {
            continue;
        };
        let existing = state.highlight_records.get(&hl_id);
        let winning_sig = highlight_record_sig(&winning_hl);
        let should_apply = match existing {
            None => true,
            Some(old) => {
                let winner = pick_latest_highlight(Some(&old.record), Some(&winning_hl), now_ms);
                match winner {
                    Some(w) => {
                        w.updated_at > old.record.updated_at
                            || (w.updated_at == old.record.updated_at
                                && w.deleted.unwrap_or(false)
                                && !old.record.deleted.unwrap_or(false))
                            || highlight_record_sig(&w) != old.signature
                    }
                    None => false,
                }
            }
        };

        if should_apply {
            apply_remote_highlight_to_db(db, &ext.book_id, &winning_hl)?;
            state.highlight_records.insert(
                hl_id,
                LocalHighlightSyncRecord {
                    signature: winning_sig,
                    record: winning_hl,
                    from_remote: true,
                },
            );
        }
    }

    // 2) BookMeta -> SQLite `books.group_name` & `books.completed`
    for (book_hash, winning_meta) in combined.book_meta {
        let Some(ext) = hash_to_ext_info.get_mut(&book_hash) else {
            continue;
        };
        let existing = state.book_meta_records.get(&book_hash);
        let existing_valid = existing
            .map(|r| &r.record)
            .filter(|r| is_valid_book_meta_record(r, now_ms));
        let winner = pick_latest_book_meta(existing_valid, Some(&winning_meta), now_ms);
        let is_remote_winner = match (existing_valid, &winner) {
            (None, Some(_)) => true,
            (Some(old), Some(w)) => {
                w.updated_at > old.updated_at
                    || (w.updated_at == old.updated_at && w.event_id != old.event_id)
            }
            _ => false,
        };

        if is_remote_winner {
            if let Some(w) = winner {
                let clean_group = w.group_name.trim().to_string();
                let mut normalized_w = w;
                normalized_w.group_name = clean_group.clone();
                if ext.group_name.trim() != clean_group || ext.completed != normalized_w.completed {
                    apply_remote_book_meta_to_db(db, &ext.book_id, &normalized_w)?;
                    ext.group_name = clean_group.clone();
                    ext.completed = normalized_w.completed;
                }
                state.book_meta_records.insert(
                    book_hash,
                    LocalBookMetaSyncRecord {
                        signature: book_meta_sig(&clean_group, normalized_w.completed),
                        record: normalized_w,
                        from_remote: true,
                    },
                );
            }
        }
    }

    // 3) SiYuanBindings -> SQLite `siyuan_bindings`
    for (book_hash, winning_sy) in combined.siyuan_bindings {
        let Some(ext) = hash_to_ext_info.get(&book_hash) else {
            continue;
        };
        let current_binding = ext
            .siyuan_state
            .binding
            .as_ref()
            .map(SharedSiYuanBindingPayload::from)
            .filter(is_valid_siyuan_binding_payload);
        let current_topics: BTreeMap<String, String> = ext
            .siyuan_state
            .topic_memory
            .iter()
            .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
            .filter(|(k, v)| !k.is_empty() && !v.is_empty())
            .collect();

        let merged_binding = winning_sy.binding.clone().or(current_binding.clone());
        let mut merged_topics = current_topics.clone();
        for (k, v) in &winning_sy.topic_memory {
            merged_topics.insert(k.clone(), v.clone());
        }

        let current_sig = siyuan_state_sig(current_binding.as_ref(), &current_topics);
        let next_sig = siyuan_state_sig(merged_binding.as_ref(), &merged_topics);

        if next_sig != current_sig {
            let next_stored = StoredBookSiYuanState {
                binding: merged_binding.as_ref().map(SiYuanBookBinding::from),
                topic_memory: merged_topics
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            };
            save_book_siyuan_state(db, &ext.book_id, &next_stored)?;
        }

        let existing_own = state
            .siyuan_binding_records
            .get(&book_hash)
            .and_then(|r| r.own_record.clone());
        state.siyuan_binding_records.insert(
            book_hash.clone(),
            LocalSiYuanSyncRecord {
                last_db_signature: next_sig,
                own_record: existing_own,
                merged_record: SharedSiYuanBindingRecord {
                    book_hash,
                    binding: merged_binding,
                    topic_memory: merged_topics,
                    updated_at: winning_sy.updated_at,
                    event_id: winning_sy.event_id,
                },
            },
        );
    }

    state
        .remote_state_etags
        .retain(|k, _| active_peer_names.contains(k));
    for (k, v) in pending_etags {
        state.remote_state_etags.insert(k, v);
    }

    Ok(())
}

async fn sync_progress_documents(
    db: &DbState,
    backend: &RemoteSyncBackend<'_>,
    hash_to_book_info: &HashMap<String, (String, usize, MobileBookInput)>,
    state: &mut PersistedSyncState,
    bypass_etag_cache: bool,
) -> Result<(), String> {
    let now_ms = Utc::now().timestamp_millis();
    let mut own = ProgressDocument::default();

    // Build this device's own progress document without echoing unmodified remote progress.
    for (book_hash, (_book_id, total_chapters, book)) in hash_to_book_info {
        let local_ts = parse_timestamp_ms(&book.updated_at, now_ms).min(now_ms);

        // Summary cards progress
        if let Some(anchor) = &book.summary_anchor {
            let key = format!("{book_hash}:cards");
            let offset = anchor.offset_ratio.clamp(0.0, 1.0);
            let sig = format!(
                "cards|{}|{}|{:.6}",
                anchor.chapter_id, anchor.anchor_id, offset
            );
            let existing_rec = state.progress_records.get(&key).cloned();
            let pos = match existing_rec {
                Some(rec) if rec.signature == sig => {
                    if rec.from_remote {
                        // Do not re-echo remote progress as a fresh local edit.
                        None
                    } else {
                        Some(rec.position)
                    }
                }
                prev => {
                    let prev_ts = prev.as_ref().map_or(0, |r| r.position.updated_at);
                    let updated_at = local_ts.max(prev_ts.saturating_add(1)).min(now_ms);
                    let pos = ProgressPosition {
                        version: 1,
                        book_hash: book_hash.clone(),
                        kind: "cards".to_string(),
                        event_id: format!("desktop-{}", Uuid::new_v4()),
                        updated_at,
                        offset,
                        chapter_id: Some(anchor.chapter_id.clone()),
                        anchor: Some(anchor.anchor_id.clone()),
                        chapter_index: None,
                        text: None,
                        block_index: None,
                    };
                    state.progress_records.insert(
                        key.clone(),
                        LocalProgressRecord {
                            signature: sig,
                            position: pos.clone(),
                            from_remote: false,
                        },
                    );
                    Some(pos)
                }
            };
            if let Some(p) = pos {
                if is_valid_position(&p, now_ms) {
                    own.positions.insert(key, p);
                }
            }
        }

        // Original EPUB reading progress
        if book.reading_progress.is_finite() && book.reading_progress > 0.0 {
            let key = format!("{book_hash}:original");
            let offset = book.reading_progress.clamp(0.0, 1.0);
            let chapter_index = if *total_chapters > 0 {
                ((offset * (*total_chapters as f64)).floor() as i64)
                    .min((*total_chapters as i64).saturating_sub(1))
                    .max(0)
            } else {
                0
            };
            let sig = format!("original|{chapter_index}|{offset:.6}");
            let existing_rec = state.progress_records.get(&key).cloned();
            let pos = match existing_rec {
                Some(rec) if rec.signature == sig => {
                    if rec.from_remote {
                        None
                    } else {
                        Some(rec.position)
                    }
                }
                prev => {
                    let prev_ts = prev.as_ref().map_or(0, |r| r.position.updated_at);
                    let updated_at = local_ts.max(prev_ts.saturating_add(1)).min(now_ms);
                    let pos = ProgressPosition {
                        version: 1,
                        book_hash: book_hash.clone(),
                        kind: "original".to_string(),
                        event_id: format!("desktop-{}", Uuid::new_v4()),
                        updated_at,
                        offset,
                        chapter_id: None,
                        anchor: None,
                        chapter_index: Some(chapter_index),
                        text: Some(String::new()),
                        block_index: Some(0),
                    };
                    state.progress_records.insert(
                        key.clone(),
                        LocalProgressRecord {
                            signature: sig,
                            position: pos.clone(),
                            from_remote: false,
                        },
                    );
                    Some(pos)
                }
            };
            if let Some(p) = pos {
                if is_valid_position(&p, now_ms) {
                    own.positions.insert(key, p);
                }
            }
        }
    }

    let mut own_clean = merge_progress_documents(&[own], now_ms);
    let own_progress_file = format!("progress-{}.json", state.device_id.to_ascii_lowercase());

    // Download only changed peer device progress documents (skip own file + ETag / 304 skip).
    let mut all_docs = vec![own_clean.clone()];
    let listed_progress_files = backend.progress_files_with_meta().await?;
    let active_peer_names: HashSet<String> = listed_progress_files
        .iter()
        .filter(|entry| !entry.name.eq_ignore_ascii_case(&own_progress_file))
        .map(|entry| entry.name.clone())
        .collect();
    let mut pending_etags: HashMap<String, String> = HashMap::new();

    for entry in listed_progress_files {
        if entry.name.eq_ignore_ascii_case(&own_progress_file) {
            continue;
        }
        let cached_etag = if bypass_etag_cache {
            None
        } else {
            state
                .remote_progress_etags
                .get(&entry.name)
                .map(String::as_str)
        };
        if let (Some(listed_tag), Some(prev_tag)) = (entry.etag.as_deref(), cached_etag) {
            if listed_tag == prev_tag {
                continue;
            }
        }
        match backend
            .download_progress_json_conditional(&entry.name, cached_etag)
            .await
        {
            Ok(ConditionalJsonDownload::Modified { value, etag }) => {
                if let Ok(doc) = serde_json::from_value::<ProgressDocument>(value) {
                    all_docs.push(doc);
                    if let Some(tag) = etag.or(entry.etag) {
                        pending_etags.insert(entry.name, tag);
                    }
                }
            }
            Ok(ConditionalJsonDownload::NotModified) => {
                if let Some(tag) = entry.etag {
                    pending_etags.insert(entry.name, tag);
                }
            }
            Ok(ConditionalJsonDownload::NotFound) => {}
            Err(DownloadJsonError::InvalidJson(_)) | Err(DownloadJsonError::TooLarge(_)) => {
                // Skip corrupt peer JSON documents without failing the sync.
            }
            Err(DownloadJsonError::NetworkOrHttp(err)) => {
                return Err(err);
            }
        }
    }

    let combined = merge_progress_documents(&all_docs, now_ms);
    for (key, winning_pos) in combined.positions {
        let Some((book_id, total_chapters, _book)) = hash_to_book_info.get(&winning_pos.book_hash)
        else {
            continue;
        };

        let existing = state.progress_records.get(&key).map(|r| &r.position);
        let winner = pick_latest_position(existing, Some(&winning_pos), now_ms);
        let is_newer = match (existing, &winner) {
            (None, Some(_)) => true,
            (Some(old), Some(w)) => {
                w.updated_at > old.updated_at
                    || (w.updated_at == old.updated_at && w.event_id != old.event_id)
            }
            _ => false,
        };

        if is_newer {
            if let Some(w) = winner {
                apply_remote_progress_to_db(db, book_id, &w, *total_chapters)?;
                // Drop superseded local position from own progress doc so we never echo or require a second convergence upload.
                own_clean.positions.remove(&key);
                let sig = if w.kind == "cards" {
                    format!(
                        "cards|{}|{}|{:.6}",
                        w.chapter_id.as_deref().unwrap_or(""),
                        w.anchor.as_deref().unwrap_or(""),
                        w.offset.clamp(0.0, 1.0)
                    )
                } else {
                    let eff_offset = if w.offset > 0.0 || w.chapter_index.unwrap_or(0) == 0 {
                        w.offset.clamp(0.0, 1.0)
                    } else if *total_chapters > 0 {
                        (w.chapter_index.unwrap_or(0) as f64 / *total_chapters as f64)
                            .clamp(0.0, 1.0)
                    } else {
                        0.0
                    };
                    let eff_ch = if *total_chapters > 0 {
                        ((eff_offset * (*total_chapters as f64)).floor() as i64)
                            .min((*total_chapters as i64).saturating_sub(1))
                            .max(0)
                    } else {
                        0
                    };
                    format!("original|{eff_ch}|{eff_offset:.6}")
                };
                state.progress_records.insert(
                    key,
                    LocalProgressRecord {
                        signature: sig,
                        position: w,
                        from_remote: true,
                    },
                );
            }
        }
    }

    let own_bytes =
        serde_json::to_vec(&own_clean).map_err(|e| format!("序列化本地进度文档失败: {e}"))?;
    let own_revision = sha256_hex(&own_bytes);
    if (!own_clean.positions.is_empty() || state.progress_revision.is_some())
        && state.progress_revision.as_deref() != Some(own_revision.as_str())
    {
        backend.upload(&own_progress_file, &own_bytes).await?;
        state.progress_revision = Some(own_revision);
    }

    state
        .remote_progress_etags
        .retain(|k, _| active_peer_names.contains(k));
    for (k, v) in pending_etags {
        state.remote_progress_etags.insert(k, v);
    }

    Ok(())
}
