use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SummaryReadingAnchor {
    pub book_hash: String,
    pub chapter_id: String,
    pub anchor_id: String,
    pub offset_ratio: f64,
}

fn default_source_format() -> String {
    "epub".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub id: String,
    pub file_hash: String,
    pub title: String,
    pub author: String,
    pub publisher: String,
    pub language: String,
    pub cover_path: Option<String>,
    pub epub_path: String,
    #[serde(default = "default_source_format")]
    pub source_format: String,
    pub group_name: String,
    #[serde(default)]
    pub completed: bool,
    pub last_view: String,
    pub reading_progress: f64,
    pub epub_cfi: Option<String>,
    pub summary_anchor: Option<SummaryReadingAnchor>,
    pub indexed_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_opened_at: Option<String>,
    pub total_chapters: i64,
    pub summarized_chapters: i64,
    pub card_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub id: String,
    pub book_id: String,
    pub spine_index: i64,
    pub spine_href: String,
    pub title: String,
    pub depth: i64,
    pub from_toc: bool,
    pub block_count: i64,
    pub summarized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceBlock {
    pub id: String,
    pub book_id: String,
    pub book_hash: String,
    pub chapter_id: String,
    pub chapter_index: i64,
    pub chapter_title: String,
    pub logical_chapter_title: String,
    pub spine_href: String,
    pub block_index: i64,
    pub sentence_index: i64,
    pub occurrence: i64,
    pub xpath: String,
    pub text_quote: String,
    pub text_hash: String,
    pub cfi_start: Option<String>,
    pub cfi_end: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BookFigure {
    pub id: String,
    pub book_id: String,
    pub chapter_id: String,
    pub spine_index: i64,
    pub after_block_index: i64,
    pub order_in_gap: i64,
    pub zip_path: String,
    pub mime_type: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub alt: String,
    pub caption: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SummaryCitation {
    pub after: String,
    pub source_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryItem {
    pub id: String,
    pub book_id: String,
    pub chapter_id: String,
    pub task_id: String,
    pub sort_order: i64,
    pub level: u8,
    pub topic_label: String,
    pub title: String,
    pub body: String,
    pub parent_item_id: Option<String>,
    pub source_ids: Vec<String>,
    pub related_item_ids: Vec<String>,
    pub citations: Vec<SummaryCitation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryBatchItem {
    pub id: String,
    pub level: u8,
    pub topic_label: String,
    pub title: String,
    pub body: String,
    pub parent_item_id: Option<String>,
    pub source_ids: Vec<String>,
    pub related_item_ids: Vec<String>,
    pub citations: Vec<SummaryCitation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryBatch {
    pub id: String,
    pub chapter_id: String,
    pub kind: String,
    pub source_ids: Vec<String>,
    pub input_batch_ids: Vec<String>,
    pub status: String,
    pub items: Vec<SummaryBatchItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryTask {
    pub id: String,
    pub book_id: String,
    pub book_hash: String,
    pub channel: String,
    pub model_id: String,
    pub reasoning_effort: String,
    pub prompt_hash: String,
    pub chapter_ids: Vec<String>,
    pub batches: Vec<SummaryBatch>,
    pub status: String,
    pub error: Option<String>,
    pub workspace_path: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportWebZipPayload {
    pub task_id: String,
    pub zip_path: String,
    pub expected_result_zip_name: String,
    pub batch_count: usize,
    pub short_prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchStartResult {
    pub task: SummaryTask,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_zip: Option<ExportWebZipPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchImportError {
    pub batch_id: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummaryReport {
    pub task_id: String,
    pub imported_batch_ids: Vec<String>,
    pub remaining_batches: usize,
    pub errors: Vec<BatchImportError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchDirConfig {
    pub dir_path: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProvidersStatus {
    pub antigravity_ready: bool,
    pub antigravity_detail: String,
    pub codex_ready: bool,
    pub codex_detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelOption {
    pub id: String,
    pub display_name: String,
    pub default_effort: String,
    pub supported_efforts: Vec<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelPref {
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub reasoning_effort: String,
}

fn default_dispatch_channel() -> String {
    "antigravity".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SummaryDispatchPrefs {
    #[serde(default = "default_dispatch_channel")]
    pub channel: String,
    #[serde(default)]
    pub antigravity: ProviderModelPref,
    #[serde(default)]
    pub codex: ProviderModelPref,
}

impl Default for SummaryDispatchPrefs {
    fn default() -> Self {
        Self {
            channel: default_dispatch_channel(),
            antigravity: ProviderModelPref::default(),
            codex: ProviderModelPref::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SummaryRewritePrefs {
    #[serde(default = "default_dispatch_channel")]
    pub provider: String,
    #[serde(default)]
    pub antigravity: ProviderModelPref,
    #[serde(default)]
    pub codex: ProviderModelPref,
}

impl Default for SummaryRewritePrefs {
    fn default() -> Self {
        Self {
            provider: default_dispatch_channel(),
            antigravity: ProviderModelPref::default(),
            codex: ProviderModelPref::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegenerateSummaryItemResult {
    pub item: SummaryItem,
    pub previous_item: SummaryItem,
    pub provider: String,
    pub model_id: String,
    pub reasoning_effort: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSource {
    pub title: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSession {
    pub id: String,
    pub book_id: String,
    pub scope: String,
    pub title: String,
    pub chapter_id: Option<String>,
    pub card_item_id: Option<String>,
    pub selection_quote: Option<String>,
    pub provider: String,
    pub model_id: String,
    pub reasoning_effort: String,
    pub external_session_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub message_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    pub id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_zip_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_relative_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_caption: Option<String>,
    pub source_origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentInput {
    pub kind: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub latex: Option<String>,
    #[serde(default)]
    pub display_mode: Option<bool>,
    #[serde(default)]
    pub image_zip_path: Option<String>,
    #[serde(default)]
    pub image_data_url: Option<String>,
    #[serde(default)]
    pub image_caption: Option<String>,
    pub source_origin: String,
    #[serde(default)]
    pub chapter_id: Option<String>,
    #[serde(default)]
    pub card_item_id: Option<String>,
    #[serde(default)]
    pub source_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub source_ids: Vec<String>,
    pub external_sources: Vec<ExternalSource>,
    #[serde(default)]
    pub attachments: Vec<ChatAttachment>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    pub id: String,
    pub book_id: String,
    pub chapter_id: String,
    pub cfi_range: String,
    pub source_id: Option<String>,
    pub quote: String,
    pub color: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureIndexResult {
    pub block_count: usize,
    pub chapter_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceBlockOrder {
    pub chapter_id: String,
    pub order_index: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitationPeekPayload {
    pub source_block: SourceBlock,
    pub surrounding_blocks: Vec<SourceBlock>,
    #[serde(default)]
    pub surrounding_figures: Vec<BookFigure>,
    pub chapter_title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub kind: String,
    pub book_id: String,
    pub chapter_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    pub title: String,
    pub snippet: String,
}

fn default_summary_view_mode() -> String {
    "flow".into()
}

fn default_show_summary_title() -> bool {
    true
}

fn default_summary_title_position() -> String {
    "below".into()
}

fn default_summary_title_color() -> String {
    "default".into()
}

fn default_citation_font_size() -> u32 {
    16
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypographySettings {
    pub theme: String,
    #[serde(default = "default_summary_view_mode")]
    pub summary_view_mode: String,
    #[serde(default = "default_show_summary_title")]
    pub show_summary_title: bool,
    #[serde(default = "default_summary_title_position")]
    pub summary_title_position: String,
    #[serde(default = "default_summary_title_color")]
    pub summary_title_color: String,
    #[serde(default)]
    pub show_topic_label: bool,
    pub font_size: u32,
    #[serde(default = "default_citation_font_size")]
    pub citation_font_size: u32,
    pub line_height: f64,
    pub page_width: u32,
    pub font_family: String,
    pub epub_layout: String,
}

impl Default for TypographySettings {
    fn default() -> Self {
        Self {
            theme: "sugar".into(),
            summary_view_mode: default_summary_view_mode(),
            show_summary_title: default_show_summary_title(),
            summary_title_position: default_summary_title_position(),
            summary_title_color: default_summary_title_color(),
            show_topic_label: false,
            font_size: 16,
            citation_font_size: default_citation_font_size(),
            line_height: 1.85,
            page_width: 680,
            font_family: "serif".into(),
            epub_layout: "scroll".into(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypographySettingsPatch {
    pub theme: Option<String>,
    pub summary_view_mode: Option<String>,
    pub show_summary_title: Option<bool>,
    pub summary_title_position: Option<String>,
    pub summary_title_color: Option<String>,
    pub show_topic_label: Option<bool>,
    pub font_size: Option<u32>,
    pub citation_font_size: Option<u32>,
    pub line_height: Option<f64>,
    pub page_width: Option<u32>,
    pub font_family: Option<String>,
    pub epub_layout: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiYuanStatus {
    pub connected: bool,
    pub server_url: String,
    pub auto_backfill_on_copy: bool,
    #[serde(default)]
    pub has_token: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSiYuanCardInput {
    pub book_id: String,
    pub title: String,
    pub body: String,
    pub topic_label: String,
    #[serde(default)]
    pub level: Option<u8>,
    pub target_doc_id: Option<String>,
    pub force_create_new: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiYuanCandidate {
    pub id: String,
    pub title: String,
    pub hpath: String,
    pub notebook_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSiYuanCardResult {
    pub status: String,
    pub topic: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hpath: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database_linked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<SiYuanCandidate>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareSiYuanCardResult {
    pub markdown: String,
    pub uploaded_assets: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSyncStatus {
    pub available: bool,
    pub phase: String,
    pub connected: bool,
    pub busy: bool,
    pub last_sync: Option<String>,
    pub error: Option<String>,
    pub warnings: Vec<String>,
    pub books: usize,
    pub uploaded: usize,
    pub cards: usize,
}

impl Default for MobileSyncStatus {
    fn default() -> Self {
        Self {
            available: false,
            phase: "idle".into(),
            connected: false,
            busy: false,
            last_sync: None,
            error: None,
            warnings: Vec::new(),
            books: 0,
            uploaded: 0,
            cards: 0,
        }
    }
}

fn default_sync_provider() -> String {
    "webdav".into()
}

fn default_s3_prefix() -> String {
    "folio-sync".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSyncConfigView {
    #[serde(default = "default_sync_provider")]
    pub provider: String,
    pub username: String,
    pub has_password: bool,
    pub enabled: bool,
    pub remote_dir: String,
    #[serde(default)]
    pub s3_endpoint: String,
    #[serde(default)]
    pub s3_region: String,
    #[serde(default)]
    pub s3_bucket: String,
    #[serde(default = "default_s3_prefix")]
    pub s3_prefix: String,
    #[serde(default)]
    pub s3_access_key_id: String,
    #[serde(default)]
    pub has_s3_secret_key: bool,
}

/// 100% compatible with existing Android APK MobileSnapshot v1 contract.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSnapshotV1 {
    pub version: u8,
    pub book: MobileSnapshotBook,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<Vec<MobileSnapshotDirectoryEntry>>,
    pub chapters: Vec<MobileSnapshotChapter>,
    pub sources: Vec<MobileSnapshotSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSnapshotBook {
    pub key: String,
    pub hash: String,
    pub title: String,
    pub format: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSnapshotDirectoryEntry {
    pub id: String,
    pub title: String,
    pub chapter_index: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSnapshotChapter {
    pub id: String,
    pub title: String,
    pub items: Vec<MobileSnapshotItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSnapshotItem {
    pub id: String,
    pub title: String,
    pub body: String,
    pub level: u8,
    pub topic_label: String,
    pub source_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citations: Option<Vec<SummaryCitation>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSnapshotSource {
    pub id: String,
    pub book_hash: String,
    pub spine_href: String,
    pub chapter_index: i64,
    pub chapter_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logical_chapter_title: Option<String>,
    pub block_index: i64,
    pub sentence_index: i64,
    pub occurrence: i64,
    pub xpath: String,
    pub text_quote: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KoodoMigrationPreview {
    pub detected_path: Option<String>,
    pub total_epub_books: usize,
    pub already_imported_books: usize,
    pub summarized_books: usize,
    pub card_chat_sessions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KoodoMigrationReport {
    pub imported_books: usize,
    pub skipped_books: usize,
    pub imported_summaries: usize,
    pub imported_chats: usize,
    pub warnings: Vec<String>,
}

// Streaming Tauri Events (folio://*)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchProgressEvent {
    pub book_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub book_title: Option<String>,
    pub task_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    pub phase: String,
    pub progress_text: String,
    pub imported_batch_ids: Vec<String>,
    pub remaining: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_batches: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebZipAutoImportedEvent {
    pub book_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub book_title: Option<String>,
    pub task_id: String,
    pub file_name: String,
    pub imported_batch_ids: Vec<String>,
    pub remaining: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebZipAutoImportFailedEvent {
    pub book_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub book_title: Option<String>,
    pub task_id: String,
    pub file_name: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusBookScreenEvent {
    pub book_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub book_title: Option<String>,
    pub screen: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatDeltaEvent {
    pub session_id: String,
    pub message_id: String,
    pub delta: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiYuanBackfillEvent {
    pub book_id: String,
    pub status: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
}
