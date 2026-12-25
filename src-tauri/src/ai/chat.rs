use crate::ai::redact::{
    atomic_write_bytes, atomic_write_str, canonicalize_clean, is_path_inside, validate_session_id,
};
use crate::ai::workspace::{load_source_blocks_for_chapters, row_to_source_block};
use crate::contracts::{
    ChatAttachment, ChatAttachmentInput, ChatMessage, ChatSession, ExternalSource, SourceBlock,
    SummaryItem,
};
use crate::epub::zip_safe::{read_zip_entry_bytes, validate_zip_entry_name};
use crate::epub::infer_image_ext_and_mime;
use base64::Engine;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use zip::ZipArchive;

pub const BOOK_CITATION_PREFIX: &str = "#book-source-";

/// Maximum number of attachments accepted per chat turn.
pub const MAX_CHAT_ATTACHMENTS_PER_TURN: usize = 4;
/// Maximum number of image attachments accepted per chat turn.
pub const MAX_CHAT_IMAGES_PER_TURN: usize = 3;
/// Maximum decoded size of a single chat image attachment (5 MiB).
pub const MAX_CHAT_IMAGE_BYTES: usize = 5 * 1024 * 1024;
/// Maximum characters retained from a quoted text attachment.
pub const MAX_CHAT_ATTACHMENT_TEXT_CHARS: usize = 12_000;
/// Maximum characters retained from a LaTeX attachment.
pub const MAX_CHAT_ATTACHMENT_LATEX_CHARS: usize = 12_000;
/// Maximum characters retained from an image caption.
pub const MAX_CHAT_ATTACHMENT_CAPTION_CHARS: usize = 600;

const CHAT_ATTACHMENT_KINDS: [&str; 4] = ["text", "formula", "image", "mixed"];
const CHAT_ATTACHMENT_ORIGINS: [&str; 5] = [
    "summary_card",
    "summary_flow",
    "citation_peek",
    "epub_reader",
    "lightbox",
];
const RASTER_IMAGE_MIMES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// A chat attachment image that has been materialized into the session workspace and can be
/// handed to a multimodal engine (native image block) or referenced by workspace path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatTurnImage {
    pub attachment_id: String,
    pub abs_path: PathBuf,
    /// Path relative to the engine workspace root, e.g. `attachments/att_xxx.png`.
    pub relative_in_workspace: String,
    pub mime_type: String,
    pub caption: Option<String>,
}

impl ChatTurnImage {
    /// Whether the image MIME type can be sent as a native multimodal image block.
    pub fn is_raster(&self) -> bool {
        RASTER_IMAGE_MIMES
            .iter()
            .any(|m| m.eq_ignore_ascii_case(&self.mime_type))
    }
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in input.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn trim_to_option(raw: Option<&String>, max_chars: usize) -> Option<String> {
    raw.map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| truncate_chars(s, max_chars))
}

fn origin_label(origin: &str) -> &'static str {
    match origin {
        "summary_card" => "总结卡片",
        "summary_flow" => "总结流",
        "citation_peek" => "引文速览",
        "epub_reader" => "正文阅读器",
        "lightbox" => "图片查看",
        _ => "其他来源",
    }
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "text" => "划词文本",
        "formula" => "公式",
        "image" => "图片",
        "mixed" => "图文混合",
        _ => "未知类型",
    }
}

/// Materializes validated chat attachment inputs into persisted attachment records plus
/// workspace-local image files ready for multimodal engines.
pub fn materialize_chat_attachments(
    conn: &Connection,
    data_dir: &Path,
    session: &ChatSession,
    inputs: &[ChatAttachmentInput],
) -> Result<(Vec<ChatAttachment>, Vec<ChatTurnImage>), String> {
    if inputs.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    if inputs.len() > MAX_CHAT_ATTACHMENTS_PER_TURN {
        return Err(format!(
            "单次最多支持 {MAX_CHAT_ATTACHMENTS_PER_TURN} 个附件"
        ));
    }
    validate_session_id(&session.id)?;

    let attachments_dir = data_dir
        .join("ai-workspaces")
        .join("chat")
        .join(&session.id)
        .join("attachments");

    let mut attachments: Vec<ChatAttachment> = Vec::new();
    let mut images: Vec<ChatTurnImage> = Vec::new();

    for input in inputs {
        let kind = input.kind.trim().to_ascii_lowercase();
        if !CHAT_ATTACHMENT_KINDS.contains(&kind.as_str()) {
            return Err(format!("不支持的附件类型：{}", input.kind));
        }
        let origin = input.source_origin.trim().to_ascii_lowercase();
        if !CHAT_ATTACHMENT_ORIGINS.contains(&origin.as_str()) {
            return Err(format!("不支持的附件来源：{}", input.source_origin));
        }

        let text = trim_to_option(input.text.as_ref(), MAX_CHAT_ATTACHMENT_TEXT_CHARS);
        let latex = trim_to_option(input.latex.as_ref(), MAX_CHAT_ATTACHMENT_LATEX_CHARS);
        let caption = trim_to_option(input.image_caption.as_ref(), MAX_CHAT_ATTACHMENT_CAPTION_CHARS);
        let data_url = input
            .image_data_url
            .as_ref()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let zip_path = input
            .image_zip_path
            .as_ref()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());

        if text.is_none() && latex.is_none() && data_url.is_none() && zip_path.is_none() {
            continue;
        }

        let attachment_id = format!("att_{}", uuid::Uuid::new_v4().simple());
        let mut image_relative_path: Option<String> = None;
        let mut image_mime_type: Option<String> = None;

        if data_url.is_some() || zip_path.is_some() {
            if images.len() >= MAX_CHAT_IMAGES_PER_TURN {
                return Err(format!("单次最多支持 {MAX_CHAT_IMAGES_PER_TURN} 张图片"));
            }

            let (bytes, ext, mime) = if let Some(url) = data_url {
                decode_image_data_url(url)?
            } else {
                let raw_zip_path = zip_path.unwrap_or_default();
                read_epub_image_bytes(conn, data_dir, &session.book_id, raw_zip_path)?
            };

            if bytes.is_empty() || bytes.len() > MAX_CHAT_IMAGE_BYTES {
                return Err("图片大小超出允许范围".into());
            }
            if !RASTER_IMAGE_MIMES
                .iter()
                .any(|m| m.eq_ignore_ascii_case(mime))
            {
                return Err(format!("暂不支持该图片格式：{mime}"));
            }

            std::fs::create_dir_all(&attachments_dir)
                .map_err(|e| format!("创建附件目录失败: {e}"))?;
            let file_name = format!("{attachment_id}.{ext}");
            let abs_path = attachments_dir.join(&file_name);
            atomic_write_bytes(&abs_path, &bytes)?;

            image_relative_path = Some(format!(
                "ai-workspaces/chat/{}/attachments/{}",
                session.id, file_name
            ));
            image_mime_type = Some(mime.to_string());

            images.push(ChatTurnImage {
                attachment_id: attachment_id.clone(),
                abs_path,
                relative_in_workspace: format!("attachments/{file_name}"),
                mime_type: mime.to_string(),
                caption: caption.clone(),
            });
        }

        attachments.push(ChatAttachment {
            id: attachment_id,
            kind,
            text,
            latex,
            display_mode: input.display_mode,
            image_zip_path: zip_path.map(str::to_string),
            image_relative_path,
            image_mime_type,
            image_caption: caption,
            source_origin: origin,
            chapter_id: input.chapter_id.clone(),
            card_item_id: input.card_item_id.clone(),
            source_ids: input.source_ids.clone(),
        });
    }

    Ok((attachments, images))
}

fn decode_image_data_url(data_url: &str) -> Result<(Vec<u8>, String, &'static str), String> {
    let rest = data_url
        .strip_prefix("data:")
        .ok_or_else(|| "图片 data URL 格式无效".to_string())?;
    let (meta, payload) = rest
        .split_once(',')
        .ok_or_else(|| "图片 data URL 缺少数据段".to_string())?;
    if !meta.to_ascii_lowercase().ends_with(";base64") {
        return Err("图片 data URL 必须使用 base64 编码".into());
    }
    let mime_raw = meta
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let (ext, mime) = match mime_raw.as_str() {
        "image/png" => ("png", "image/png"),
        "image/jpeg" | "image/jpg" => ("jpg", "image/jpeg"),
        "image/webp" => ("webp", "image/webp"),
        "image/gif" => ("gif", "image/gif"),
        other => return Err(format!("暂不支持该图片格式：{other}")),
    };

    let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.len() > MAX_CHAT_IMAGE_BYTES * 4 / 3 + 8 {
        return Err("图片大小超出允许范围".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .map_err(|_| "图片 base64 数据无效".to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_CHAT_IMAGE_BYTES {
        return Err("图片大小超出允许范围".into());
    }
    Ok((bytes, ext.to_string(), mime))
}

fn read_epub_image_bytes(
    conn: &Connection,
    data_dir: &Path,
    book_id: &str,
    zip_path: &str,
) -> Result<(Vec<u8>, String, &'static str), String> {
    let clean_zip_path = validate_zip_entry_name(zip_path)?;
    let epub_rel: String = conn
        .query_row(
            "SELECT epub_path FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .map_err(|_| format!("未找到书籍：{book_id}"))?;
    let epub_abs = crate::db::resolve_safe_subpath(data_dir, &epub_rel)?;
    if !epub_abs.is_file() {
        return Err("本地 EPUB 文件不存在，无法读取插图".into());
    }
    let file = std::fs::File::open(&epub_abs).map_err(|e| format!("打开本地 EPUB 失败: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("解析本地 EPUB 失败: {e}"))?;
    let bytes = read_zip_entry_bytes(&mut archive, &clean_zip_path, MAX_CHAT_IMAGE_BYTES)?;
    if bytes.is_empty() || bytes.len() > MAX_CHAT_IMAGE_BYTES {
        return Err("图片大小超出允许范围".into());
    }
    let (ext, mime) = infer_image_ext_and_mime("", &clean_zip_path, &bytes);
    if !mime.starts_with("image/") {
        return Err("EPUB 条目不是有效图片".into());
    }
    Ok((bytes, ext.to_string(), mime))
}

/// Reads a previously materialized chat attachment image and returns it as a `data:` URL.
///
/// `relative_path` is relative to the app data directory (as persisted in
/// `ChatAttachment.image_relative_path`) and must resolve inside this session's
/// own `attachments/` directory.
pub fn read_chat_attachment_data_url(
    data_dir: &Path,
    session_id: &str,
    relative_path: &str,
) -> Result<Option<String>, String> {
    validate_session_id(session_id)?;
    let raw = relative_path.trim();
    if raw.is_empty() || raw.contains('\0') {
        return Err("无效的附件路径".into());
    }
    let normalized = raw.replace('\\', "/");
    if normalized.starts_with('/') || normalized.contains(':') {
        return Err("拒绝绝对路径的附件请求".into());
    }
    if normalized
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err("拒绝非法路径穿越的附件请求".into());
    }

    let expected_prefix = format!("ai-workspaces/chat/{session_id}/attachments/");
    let matches_session = normalized
        .to_ascii_lowercase()
        .starts_with(&expected_prefix.to_ascii_lowercase());
    if !matches_session {
        return Err("附件不属于当前对话会话".into());
    }

    let abs_path = data_dir.join(&normalized);
    let Ok(meta) = std::fs::symlink_metadata(&abs_path) else {
        return Ok(None);
    };
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return Err("附件不是有效文件".into());
    }
    if meta.len() > MAX_CHAT_IMAGE_BYTES as u64 {
        return Err("附件大小超出允许范围".into());
    }

    let attachments_dir = data_dir
        .join("ai-workspaces")
        .join("chat")
        .join(session_id)
        .join("attachments");
    let real_dir = canonicalize_clean(&attachments_dir)?;
    let real_file = canonicalize_clean(&abs_path)?;
    if !is_path_inside(&real_dir, &real_file) {
        return Err("附件路径超出会话附件目录".into());
    }

    let bytes = std::fs::read(&real_file).map_err(|e| format!("读取附件失败: {e}"))?;
    if bytes.is_empty() || bytes.len() > MAX_CHAT_IMAGE_BYTES {
        return Err("附件大小超出允许范围".into());
    }
    let file_name = real_file
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let (_, mime) = infer_image_ext_and_mime("", file_name, &bytes);
    if !mime.starts_with("image/") {
        return Err("附件不是有效图片".into());
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Some(format!("data:{mime};base64,{b64}")))
}

#[derive(Debug, Clone)]
pub struct ExtractedChatReply {
    pub content: String,
    pub source_ids: Vec<String>,
    pub external_sources: Vec<ExternalSource>,
}

/// Lists all chat sessions for a book, ordered by most recently updated first.
pub fn list_chat_sessions(conn: &Connection, book_id: &str) -> Result<Vec<ChatSession>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT s.id, s.book_id, s.scope, s.title, s.chapter_id, s.card_item_id,
                    s.selection_quote, s.provider, s.model_id, s.reasoning_effort,
                    s.external_session_id, s.created_at, s.updated_at,
                    (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count
             FROM chat_sessions s
             WHERE s.book_id = ?1
             ORDER BY s.updated_at DESC",
        )
        .map_err(|e| format!("查询对话会话列表失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], row_to_chat_session)
        .map_err(|e| format!("读取对话会话失败: {e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

pub fn load_chat_session(conn: &Connection, session_id: &str) -> Result<Option<ChatSession>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT s.id, s.book_id, s.scope, s.title, s.chapter_id, s.card_item_id,
                    s.selection_quote, s.provider, s.model_id, s.reasoning_effort,
                    s.external_session_id, s.created_at, s.updated_at,
                    (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count
             FROM chat_sessions s
             WHERE s.id = ?1",
        )
        .map_err(|e| format!("查询对话会话失败: {e}"))?;

    let mut rows = stmt
        .query(params![session_id])
        .map_err(|e| format!("执行对话会话查询失败: {e}"))?;

    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        Ok(Some(row_to_chat_session(row).map_err(|e| e.to_string())?))
    } else {
        Ok(None)
    }
}

fn row_to_chat_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatSession> {
    Ok(ChatSession {
        id: row.get(0)?,
        book_id: row.get(1)?,
        scope: row.get(2)?,
        title: row.get(3)?,
        chapter_id: row.get(4)?,
        card_item_id: row.get(5)?,
        selection_quote: row.get(6)?,
        provider: row.get(7)?,
        model_id: row.get(8)?,
        reasoning_effort: row.get(9)?,
        external_session_id: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
        message_count: row.get(13)?,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn create_chat_session(
    conn: &Connection,
    book_id: &str,
    scope: &str,
    title: &str,
    chapter_id: Option<String>,
    card_item_id: Option<String>,
    selection_quote: Option<String>,
    provider: &str,
    model_id: &str,
    reasoning_effort: &str,
) -> Result<ChatSession, String> {
    if !matches!(scope, "card" | "chapter" | "selection" | "book") {
        return Err(format!("不支持的对话作用域：{scope}"));
    }
    if !matches!(provider, "antigravity" | "codex") {
        return Err(format!("不支持的 AI 引擎：{provider}"));
    }

    let book_title: String = conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![book_id],
            |r| r.get(0),
        )
        .map_err(|_| format!("未找到书籍：{book_id}"))?;

    let mut effective_chapter_id = chapter_id.filter(|s| !s.trim().is_empty());
    let clean_card_id = card_item_id.filter(|s| !s.trim().is_empty());
    let clean_quote = selection_quote.filter(|s| !s.trim().is_empty());

    // Build initial context snapshot JSON (for card scope, capture card details now)
    let mut context_obj = json!({
        "bookTitle": book_title,
        "scope": scope,
    });
    if scope == "card" {
        if let Some(ref cid) = clean_card_id {
            if let Some(card) = load_summary_item(conn, book_id, effective_chapter_id.as_deref(), cid)? {
                if effective_chapter_id.is_none() {
                    effective_chapter_id = Some(card.chapter_id.clone());
                }
                context_obj["card"] = serde_json::to_value(&card).unwrap_or(Value::Null);
            }
        }
    }
    if let Some(ref q) = clean_quote {
        context_obj["selectionQuote"] = Value::String(q.clone());
    }

    let session_id = format!("chat_{}", uuid::Uuid::new_v4().simple());
    let now = chrono::Utc::now().to_rfc3339();
    let final_title = if title.trim().is_empty() {
        match scope {
            "card" => "单卡深读对话".to_string(),
            "selection" => "划词伴读对话".to_string(),
            "chapter" => "章节伴读对话".to_string(),
            _ => format!("《{book_title}》伴读对话"),
        }
    } else {
        title.trim().to_string()
    };

    let context_json =
        serde_json::to_string(&context_obj).map_err(|e| format!("序列化会话上下文失败: {e}"))?;

    conn.execute(
        "INSERT INTO chat_sessions (
            id, book_id, scope, title, chapter_id, card_item_id, selection_quote,
            provider, model_id, reasoning_effort, external_session_id,
            context_json, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, ?11, ?12, ?13)",
        params![
            session_id,
            book_id,
            scope,
            final_title,
            effective_chapter_id,
            clean_card_id,
            clean_quote,
            provider,
            model_id.trim(),
            reasoning_effort.trim(),
            context_json,
            now,
            now,
        ],
    )
    .map_err(|e| format!("创建对话会话失败: {e}"))?;

    Ok(ChatSession {
        id: session_id,
        book_id: book_id.to_string(),
        scope: scope.to_string(),
        title: final_title,
        chapter_id: effective_chapter_id,
        card_item_id: clean_card_id,
        selection_quote: clean_quote,
        provider: provider.to_string(),
        model_id: model_id.trim().to_string(),
        reasoning_effort: reasoning_effort.trim().to_string(),
        external_session_id: None,
        created_at: now.clone(),
        updated_at: now,
        message_count: 0,
    })
}

pub fn list_chat_messages(conn: &Connection, session_id: &str) -> Result<Vec<ChatMessage>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, session_id, role, content, source_ids_json, external_sources_json,
                    attachments_json, created_at
             FROM chat_messages
             WHERE session_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )
        .map_err(|e| format!("查询对话消息失败: {e}"))?;

    let rows = stmt
        .query_map(params![session_id], |row| {
            let source_ids_json: String = row.get(4)?;
            let external_sources_json: String = row.get(5)?;
            let attachments_json: String = row.get(6)?;
            Ok(ChatMessage {
                id: row.get(0)?,
                session_id: row.get(1)?,
                role: row.get(2)?,
                content: row.get(3)?,
                source_ids: serde_json::from_str(&source_ids_json).unwrap_or_default(),
                external_sources: serde_json::from_str(&external_sources_json).unwrap_or_default(),
                attachments: serde_json::from_str(&attachments_json).unwrap_or_default(),
                created_at: row.get(7)?,
            })
        })
        .map_err(|e| format!("读取对话消息失败: {e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

pub fn insert_chat_message(conn: &Connection, msg: &ChatMessage) -> Result<(), String> {
    let source_ids_json = serde_json::to_string(&msg.source_ids)
        .map_err(|e| format!("序列化消息 sourceIds 失败: {e}"))?;
    let external_sources_json = serde_json::to_string(&msg.external_sources)
        .map_err(|e| format!("序列化消息 externalSources 失败: {e}"))?;
    let attachments_json = serde_json::to_string(&msg.attachments)
        .map_err(|e| format!("序列化消息 attachments 失败: {e}"))?;

    conn.execute(
        "INSERT INTO chat_messages (
            id, session_id, role, content, source_ids_json, external_sources_json,
            attachments_json, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            msg.id,
            msg.session_id,
            msg.role,
            msg.content,
            source_ids_json,
            external_sources_json,
            attachments_json,
            msg.created_at,
        ],
    )
    .map_err(|e| format!("保存对话消息失败: {e}"))?;

    conn.execute(
        "UPDATE chat_sessions SET updated_at = ?1 WHERE id = ?2",
        params![msg.created_at, msg.session_id],
    )
    .map_err(|e| format!("更新会话时间失败: {e}"))?;

    Ok(())
}

pub fn update_chat_session_runtime(
    conn: &Connection,
    session_id: &str,
    provider: &str,
    model_id: &str,
    reasoning_effort: &str,
    external_session_id: Option<&str>,
) -> Result<(), String> {
    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE chat_sessions
         SET provider = ?1, model_id = ?2, reasoning_effort = ?3,
             external_session_id = ?4, updated_at = ?5
         WHERE id = ?6",
        params![
            provider,
            model_id,
            reasoning_effort,
            external_session_id,
            now,
            session_id
        ],
    )
    .map_err(|e| format!("更新对话会话引擎配置失败: {e}"))?;
    Ok(())
}

fn load_summary_item(
    conn: &Connection,
    book_id: &str,
    chapter_id: Option<&str>,
    item_id: &str,
) -> Result<Option<SummaryItem>, String> {
    let row_mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<SummaryItem> {
        let sids_json: String = row.get(10)?;
        let rel_json: String = row.get(11)?;
        let cit_json: String = row.get(12)?;
        Ok(SummaryItem {
            id: row.get(0)?,
            book_id: row.get(1)?,
            chapter_id: row.get(2)?,
            task_id: row.get(3)?,
            sort_order: row.get(4)?,
            level: row.get::<_, i64>(5)? as u8,
            topic_label: row.get(6)?,
            title: row.get(7)?,
            body: row.get(8)?,
            parent_item_id: row.get(9)?,
            source_ids: serde_json::from_str(&sids_json).unwrap_or_default(),
            related_item_ids: serde_json::from_str(&rel_json).unwrap_or_default(),
            citations: serde_json::from_str(&cit_json).unwrap_or_default(),
            chat_count: None,
        })
    };

    if let Some(ch_id) = chapter_id.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn
            .prepare(
                "SELECT item_id, book_id, chapter_id, task_id, sort_order, level,
                        topic_label, title, body, parent_item_id,
                        source_ids_json, related_ids_json, citations_json
                 FROM summary_items
                 WHERE book_id = ?1 AND chapter_id = ?2 AND item_id = ?3
                 LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![book_id, ch_id, item_id])
            .map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            return Ok(Some(row_mapper(row).map_err(|e| e.to_string())?));
        }
        return Ok(None);
    }

    let mut stmt = conn
        .prepare(
            "SELECT item_id, book_id, chapter_id, task_id, sort_order, level,
                    topic_label, title, body, parent_item_id,
                    source_ids_json, related_ids_json, citations_json
             FROM summary_items
             WHERE book_id = ?1 AND item_id = ?2
             LIMIT 1",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![book_id, item_id])
        .map_err(|e| e.to_string())?;
    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        Ok(Some(row_mapper(row).map_err(|e| e.to_string())?))
    } else {
        Ok(None)
    }
}

/// Retrieves relevant `SourceBlock`s from local SQLite FTS5 (`source_blocks_fts`),
/// gracefully falling back to `LIKE` for short CJK/Latin queries (< 3 chars).
pub fn search_relevant_source_blocks(
    conn: &Connection,
    book_id: &str,
    query: &str,
    limit: usize,
) -> Vec<SourceBlock> {
    let mut terms: Vec<String> = Vec::new();
    for part in query.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '，' | '。' | '？' | '！' | '、' | '；' | '：' | '（' | '）' | '“' | '”' | '‘' | '’'
                    | '《' | '》' | '【' | '】' | ',' | '.' | '?' | '!' | ';' | ':' | '(' | ')'
                    | '"' | '\'' | '/' | '\\' | '-' | '_' | '*'
            )
    }) {
        let t = part.trim();
        if !t.is_empty() && !terms.iter().any(|x| x == t) {
            terms.push(t.to_string());
        }
    }
    if terms.is_empty() {
        return Vec::new();
    }

    let mut results: Vec<SourceBlock> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // 1. Trigram FTS5 query for terms with >= 3 chars
    let fts_terms: Vec<String> = terms
        .iter()
        .filter(|t| t.chars().count() >= 3)
        .take(6)
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect();

    if !fts_terms.is_empty() {
        let match_expr = fts_terms.join(" OR ");
        if let Ok(mut stmt) = conn.prepare(
            "SELECT sb.id, sb.book_id, sb.book_hash, sb.chapter_id, sb.chapter_index,
                    sb.chapter_title, sb.logical_chapter_title, sb.spine_href, sb.block_index,
                    sb.sentence_index, sb.occurrence, sb.xpath, sb.text_quote, sb.text_hash,
                    sb.cfi_start, sb.cfi_end
             FROM source_blocks_fts f
             JOIN source_blocks sb ON sb.book_id = f.book_id AND sb.id = f.source_id
             WHERE f.book_id = ?1 AND source_blocks_fts MATCH ?2
             LIMIT ?3",
        ) {
            if let Ok(rows) = stmt.query_map(
                params![book_id, match_expr, limit as i64],
                row_to_source_block,
            ) {
                for block in rows.flatten() {
                    if seen.insert(block.id.clone()) {
                        results.push(block);
                    }
                }
            }
        }
    }

    // 2. LIKE fallback for short (<3 char) terms or when FTS5 yields few matches
    if results.len() < limit {
        for term in terms.iter().take(6) {
            if results.len() >= limit {
                break;
            }
            // Also try 2-char sub-phrases for long Chinese questions without spaces
            let like_pattern = format!("%{}%", term.replace('%', "\\%").replace('_', "\\_"));
            let remaining = (limit - results.len()) as i64;
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                        logical_chapter_title, spine_href, block_index, sentence_index,
                        occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
                 FROM source_blocks
                 WHERE book_id = ?1 AND text_quote LIKE ?2 ESCAPE '\\'
                 ORDER BY chapter_index ASC, block_index ASC, sentence_index ASC
                 LIMIT ?3",
            ) {
                if let Ok(rows) = stmt.query_map(
                    params![book_id, like_pattern, remaining],
                    row_to_source_block,
                ) {
                    for block in rows.flatten() {
                        if seen.insert(block.id.clone()) {
                            results.push(block);
                        }
                    }
                }
            }
        }
    }

    results
}

fn load_all_book_source_ids(conn: &Connection, book_id: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    if let Ok(mut stmt) = conn.prepare("SELECT id FROM source_blocks WHERE book_id = ?1") {
        if let Ok(rows) = stmt.query_map(params![book_id], |r| r.get::<_, String>(0)) {
            for sid in rows.flatten() {
                set.insert(sid);
            }
        }
    }
    set
}

pub struct PreparedChatTurn {
    pub workspace_dir: PathBuf,
    pub prompt_text: String,
    pub known_source_ids: HashSet<String>,
    pub images: Vec<ChatTurnImage>,
}

/// Loads explicit `source_blocks` rows by id (scoped to the session's book), preserving order.
fn load_source_blocks_by_ids(
    conn: &Connection,
    book_id: &str,
    source_ids: &[String],
) -> Vec<SourceBlock> {
    let mut out: Vec<SourceBlock> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for sid in source_ids {
        let sid = sid.trim();
        if sid.is_empty() || !seen.insert(sid.to_string()) {
            continue;
        }
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index,
                    occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
             FROM source_blocks
             WHERE book_id = ?1 AND id = ?2
             LIMIT 1",
        ) {
            if let Ok(mut rows) = stmt.query(params![book_id, sid]) {
                if let Ok(Some(row)) = rows.next() {
                    if let Ok(block) = row_to_source_block(row) {
                        out.push(block);
                    }
                }
            }
        }
    }
    out
}

/// Builds a compact human-readable description of the turn's attachments for the model prompt.
fn build_attachments_block(
    attachments: &[ChatAttachment],
    images: &[ChatTurnImage],
) -> String {
    if attachments.is_empty() {
        return String::new();
    }
    let mut lines: Vec<String> = Vec::new();
    for (idx, att) in attachments.iter().enumerate() {
        let mut header = format!(
            "附件{}（{}，来源：{}）",
            idx + 1,
            kind_label(&att.kind),
            origin_label(&att.source_origin)
        );
        if let Some(ch) = att.chapter_id.as_deref().filter(|s| !s.trim().is_empty()) {
            header.push_str(&format!("，章节：{ch}"));
        }
        lines.push(header);

        if let Some(latex) = att.latex.as_deref().filter(|s| !s.trim().is_empty()) {
            let mode = if att.display_mode.unwrap_or(false) {
                "独立公式"
            } else {
                "行内公式"
            };
            lines.push(format!("LaTeX（{mode}）：\n```latex\n{}\n```", latex.trim()));
        }
        if let Some(text) = att.text.as_deref().filter(|s| !s.trim().is_empty()) {
            lines.push(format!("引用的原文/选中文本：\n> {}", text.trim().replace('\n', "\n> ")));
        }
        if let Some(caption) = att.image_caption.as_deref().filter(|s| !s.trim().is_empty()) {
            lines.push(format!("图片说明：{}", caption.trim()));
        }
        if let Some(img) = images.iter().find(|i| i.attachment_id == att.id) {
            lines.push(format!(
                "图片文件位于工作目录：{}（{}）",
                img.relative_in_workspace, img.mime_type
            ));
        } else if let Some(zip_path) = att.image_zip_path.as_deref() {
            lines.push(format!("原始图片条目：{zip_path}"));
        }
    }
    format!("\n\n用户本轮附带的选中内容：\n{}", lines.join("\n"))
}

/// Compact one-line summary of a message's attachments, used in history blocks.
fn summarize_attachments_for_history(attachments: &[ChatAttachment]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for att in attachments {
        let mut part = kind_label(&att.kind).to_string();
        if let Some(text) = att.text.as_deref().filter(|s| !s.trim().is_empty()) {
            let snippet = truncate_chars(text.trim(), 120);
            part.push_str(&format!("「{snippet}」"));
        } else if let Some(latex) = att.latex.as_deref().filter(|s| !s.trim().is_empty()) {
            let snippet = truncate_chars(latex.trim(), 120);
            part.push_str(&format!("「{snippet}」"));
        }
        if att.image_relative_path.is_some() {
            part.push_str("（含图片）");
        }
        parts.push(part);
    }
    parts.join("；")
}

/// Prepares the isolated chat workspace (`.ai-reader-workspace`, `card.json`, `source.jsonl`, etc.)
/// and assembles the context-aware prompt for card / chapter / selection / book chat scopes.
#[allow(clippy::too_many_arguments)]
pub fn prepare_chat_turn_workspace(
    conn: &Connection,
    data_dir: &Path,
    session: &ChatSession,
    user_question: &str,
    prior_messages: &[ChatMessage],
    reusing_external_session: bool,
    turn_attachments: &[ChatAttachment],
    turn_images: &[ChatTurnImage],
) -> Result<PreparedChatTurn, String> {
    validate_session_id(&session.id)?;

    let book_title: String = conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![session.book_id],
            |r| r.get(0),
        )
        .map_err(|_| format!("未找到书籍：{}", session.book_id))?;

    let ws_dir = data_dir
        .join("ai-workspaces")
        .join("chat")
        .join(&session.id);
    std::fs::create_dir_all(&ws_dir).map_err(|e| format!("创建对话工作目录失败: {e}"))?;
    atomic_write_str(&ws_dir.join(".ai-reader-workspace"), &session.book_id)?;

    let mut workspace_sources: Vec<SourceBlock> = Vec::new();
    let mut seen_sids: HashSet<String> = HashSet::new();
    let mut push_unique = |blocks: Vec<SourceBlock>| {
        for b in blocks {
            if seen_sids.insert(b.id.clone()) {
                workspace_sources.push(b);
            }
        }
    };

    let mut scope_header = String::new();

    match session.scope.as_str() {
        "card" => {
            // Load card from DB or fallback to context_json snapshot
            let card_opt = if let Some(ref cid) = session.card_item_id {
                load_summary_item(conn, &session.book_id, session.chapter_id.as_deref(), cid)?
            } else {
                None
            };
            let card_opt = card_opt.or_else(|| {
                let raw: Option<String> = conn
                    .query_row(
                        "SELECT context_json FROM chat_sessions WHERE id = ?1",
                        params![session.id],
                        |r| r.get(0),
                    )
                    .ok();
                raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|v| v.get("card").cloned())
                    .and_then(|c| serde_json::from_value::<SummaryItem>(c).ok())
            });

            let mut target_chapters: Vec<String> = Vec::new();
            if let Some(ref ch_id) = session.chapter_id {
                target_chapters.push(ch_id.clone());
            }
            if let Some(ref card) = card_opt {
                if !target_chapters.contains(&card.chapter_id) {
                    target_chapters.push(card.chapter_id.clone());
                }
                // Include any additional chapters referenced by card.source_ids
                for sid in &card.source_ids {
                    if let Ok(ch_id) = conn.query_row::<String, _, _>(
                        "SELECT chapter_id FROM source_blocks WHERE book_id = ?1 AND id = ?2",
                        params![session.book_id, sid],
                        |r| r.get(0),
                    ) {
                        if !target_chapters.contains(&ch_id) {
                            target_chapters.push(ch_id);
                        }
                    }
                }
            }

            let chapter_blocks =
                load_source_blocks_for_chapters(conn, &session.book_id, &target_chapters)?;
            let chapter_title = chapter_blocks
                .first()
                .map(|b| {
                    if !b.logical_chapter_title.trim().is_empty() {
                        b.logical_chapter_title.clone()
                    } else {
                        b.chapter_title.clone()
                    }
                })
                .unwrap_or_default();

            if let Some(ref card) = card_opt {
                let quoted_sources: Vec<&SourceBlock> = chapter_blocks
                    .iter()
                    .filter(|sb| card.source_ids.iter().any(|id| id == &sb.id))
                    .collect();
                let card_json = serde_json::to_string_pretty(&json!({
                    "bookName": book_title,
                    "chapterTitle": chapter_title,
                    "item": card,
                    "quotedSources": quoted_sources,
                }))
                .map_err(|e| format!("序列化 card.json 失败: {e}"))?;
                atomic_write_str(&ws_dir.join("card.json"), &card_json)?;
                scope_header = format!(
                    "当前讨论的单张总结卡片：\n标题：{}\n所属主题：{}\n正文：{}\n\
                    工作目录中的 card.json 包含该卡片与直接引用原文，source.jsonl 保存卡片所在章节的完整索引正文。",
                    card.title, card.topic_label, card.body
                );
            }

            push_unique(chapter_blocks);
        }
        "chapter" => {
            if let Some(ref ch_id) = session.chapter_id {
                let ch_blocks =
                    load_source_blocks_for_chapters(conn, &session.book_id, &[ch_id.clone()])?;
                push_unique(ch_blocks);
            }
            let hits = search_relevant_source_blocks(conn, &session.book_id, user_question, 15);
            push_unique(hits);
            scope_header =
                "当前为章节自由伴读会话。工作目录中的 source.jsonl 包含本章节完整原文及与问题相关的全书原文片段。"
                    .to_string();
        }
        "selection" => {
            if let Some(ref ch_id) = session.chapter_id {
                let ch_blocks =
                    load_source_blocks_for_chapters(conn, &session.book_id, &[ch_id.clone()])?;
                push_unique(ch_blocks);
            }
            if let Some(ref quote) = session.selection_quote {
                let quote_hits = search_relevant_source_blocks(conn, &session.book_id, quote, 15);
                push_unique(quote_hits);
            }
            let q_hits = search_relevant_source_blocks(conn, &session.book_id, user_question, 15);
            push_unique(q_hits);

            let sel_json = serde_json::to_string_pretty(&json!({
                "bookName": book_title,
                "chapterId": session.chapter_id,
                "selectionQuote": session.selection_quote,
            }))
            .map_err(|e| format!("序列化 selection.json 失败: {e}"))?;
            atomic_write_str(&ws_dir.join("selection.json"), &sel_json)?;

            scope_header = format!(
                "当前为划词伴读会话。用户选中的原文：\n{}\n工作目录中的 selection.json 和 source.jsonl 包含上下文与相关原文。",
                session.selection_quote.as_deref().unwrap_or("")
            );
        }
        _ => {
            // "book" scope: FTS5 relevant SourceBlocks + summary overview
            let hits = search_relevant_source_blocks(conn, &session.book_id, user_question, 40);
            let had_hits = !hits.is_empty();
            push_unique(hits);

            if !had_hits {
                // Fallback to first 30 blocks if question has no direct keyword hits
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                            logical_chapter_title, spine_href, block_index, sentence_index,
                            occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
                     FROM source_blocks
                     WHERE book_id = ?1
                     ORDER BY chapter_index ASC, block_index ASC, sentence_index ASC
                     LIMIT 30",
                ) {
                    if let Ok(rows) = stmt.query_map(params![session.book_id], row_to_source_block)
                    {
                        push_unique(rows.flatten().collect());
                    }
                }
            }

            // Write condensed book summaries overview
            let mut summary_briefs: Vec<Value> = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT item_id, chapter_id, topic_label, title, body, source_ids_json
                 FROM summary_items WHERE book_id = ?1
                 ORDER BY chapter_id ASC, sort_order ASC LIMIT 120",
            ) {
                if let Ok(rows) = stmt.query_map(params![session.book_id], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "chapterId": r.get::<_, String>(1)?,
                        "topicLabel": r.get::<_, String>(2)?,
                        "title": r.get::<_, String>(3)?,
                        "body": r.get::<_, String>(4)?,
                        "sourceIds": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(json!([])),
                    }))
                }) {
                    for v in rows.flatten() {
                        summary_briefs.push(v);
                    }
                }
            }
            if let Ok(s) = serde_json::to_string_pretty(&json!({ "items": summary_briefs })) {
                let _ = atomic_write_str(&ws_dir.join("summaries.json"), &s);
            }

            scope_header =
                "当前为全书自由伴读会话。工作目录中的 source.jsonl 包含本地 FTS5 检索命中的相关原文句子，summaries.json 包含已生成的章节总结。"
                    .to_string();
        }
    }

    // Enrich grounding context from explicit attachment source_ids and attachment text/captions
    let mut attachment_source_ids: Vec<String> = Vec::new();
    let mut attachment_queries: Vec<String> = Vec::new();
    for att in turn_attachments {
        if let Some(ids) = att.source_ids.as_ref() {
            for sid in ids {
                if !sid.trim().is_empty() {
                    attachment_source_ids.push(sid.clone());
                }
            }
        }
        if let Some(text) = att.text.as_deref() {
            if !text.trim().is_empty() {
                attachment_queries.push(text.to_string());
            }
        }
        if let Some(latex) = att.latex.as_deref() {
            if !latex.trim().is_empty() {
                attachment_queries.push(latex.to_string());
            }
        }
        if let Some(caption) = att.image_caption.as_deref() {
            if !caption.trim().is_empty() {
                attachment_queries.push(caption.to_string());
            }
        }
    }
    if !attachment_source_ids.is_empty() {
        let explicit = load_source_blocks_by_ids(conn, &session.book_id, &attachment_source_ids);
        push_unique(explicit);
    }
    for query in attachment_queries.iter().take(4) {
        let hits = search_relevant_source_blocks(conn, &session.book_id, query, 10);
        push_unique(hits);
    }

    // Persist turn attachments (with their workspace-relative image paths) into the workspace,
    // or clean up any stale turn_attachments.json left by an earlier turn.
    let turn_attachments_file = ws_dir.join("turn_attachments.json");
    if !turn_attachments.is_empty() {
        let attachments_json = serde_json::to_string_pretty(&json!({
            "attachments": turn_attachments,
            "images": turn_images.iter().map(|img| json!({
                "attachmentId": img.attachment_id,
                "workspacePath": img.relative_in_workspace,
                "mimeType": img.mime_type,
                "caption": img.caption,
            })).collect::<Vec<_>>(),
        }))
        .map_err(|e| format!("序列化 turn_attachments.json 失败: {e}"))?;
        atomic_write_str(&turn_attachments_file, &attachments_json)?;
    } else if turn_attachments_file.exists() {
        let _ = std::fs::remove_file(&turn_attachments_file);
    }

    // Write source.jsonl snapshot into the session workspace
    let mut jsonl = String::new();
    for sb in &workspace_sources {
        if let Ok(line) = serde_json::to_string(sb) {
            jsonl.push_str(&line);
            jsonl.push('\n');
        }
    }
    atomic_write_str(&ws_dir.join("source.jsonl"), &jsonl)?;

    // Build inline excerpt of top relevant sources for immediate grounding
    let excerpt_lines: Vec<String> = workspace_sources
        .iter()
        .take(24)
        .map(|sb| format!("- [{}] {}", sb.id, sb.text_quote))
        .collect();
    let excerpt_block = if excerpt_lines.is_empty() {
        String::new()
    } else {
        format!(
            "\n\n已检索到的关键原文片段（完整列表见工作目录 source.jsonl）：\n{}",
            excerpt_lines.join("\n")
        )
    };

    let citation_rules = "引用格式要求：直接用自然中文 Markdown 回答。优先依据书内原文，把书内引用直接放在支持的句子标点之后，格式为 `[来源](#book-source-真实source_id)`（例如：利率降至零后常规降息失效。[来源](#book-source-src_a1b2c3d4_0_1_0_0123456789)）。若需引用网络资料，使用 `[来源名称](https://实际网址)`。不要在回答末尾单独列出参考文献区，不得把引用放进代码块，不得编造 source_id。只允许读取当前工作目录内文件，禁止修改文件或执行命令。";

    let attachments_block = build_attachments_block(turn_attachments, turn_images);

    let prompt_text = if reusing_external_session {
        format!(
            "{attachments_block}{excerpt_block}\n\n{citation_rules}\n\n用户追问：{user_question}"
        )
    } else {
        let history_block = if prior_messages.is_empty() {
            String::new()
        } else {
            let lines: Vec<String> = prior_messages
                .iter()
                .rev()
                .take(8)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .map(|m| {
                    let role = if m.role == "user" { "用户" } else { "助手" };
                    let mut line = format!("{role}：{}", m.content);
                    if !m.attachments.is_empty() {
                        let summary = summarize_attachments_for_history(&m.attachments);
                        if !summary.is_empty() {
                            line.push_str(&format!("\n（本轮附带：{summary}）"));
                        }
                    }
                    line
                })
                .collect();
            format!("\n\n此前对话记录：\n{}", lines.join("\n\n"))
        };

        format!(
            "你正在与用户伴读讨论《{book_title}》。\n{scope_header}\n\n{citation_rules}{attachments_block}{excerpt_block}{history_block}\n\n用户问题：{user_question}"
        )
    };

    let mut known_source_ids = load_all_book_source_ids(conn, &session.book_id);
    for sb in &workspace_sources {
        known_source_ids.insert(sb.id.clone());
    }

    Ok(PreparedChatTurn {
        workspace_dir: ws_dir,
        prompt_text,
        known_source_ids,
        images: turn_images.to_vec(),
    })
}

/// Parses an AI chat reply (supporting both direct streaming Markdown with inline `[来源](#book-source-<id>)`
/// / `[title](https://...)` links AND Koodo-style JSON envelopes `{ answerMarkdown, sourceIds, externalSources }`),
/// ignoring anything inside fenced or inline code blocks.
pub fn extract_chat_citations(
    raw_reply: &str,
    known_source_ids: &HashSet<String>,
) -> ExtractedChatReply {
    let trimmed = raw_reply.trim();
    let mut content = trimmed.to_string();
    let mut source_ids: Vec<String> = Vec::new();
    let mut external_sources: Vec<ExternalSource> = Vec::new();

    // 1. Check if the entire reply is a JSON envelope `{ answerMarkdown, sourceIds, externalSources }`
    let unwrapped_json_candidate = strip_single_json_fence(trimmed);
    if unwrapped_json_candidate.starts_with('{') && unwrapped_json_candidate.ends_with('}') {
        if let Ok(val) = serde_json::from_str::<Value>(unwrapped_json_candidate) {
            if let Some(answer) = val.get("answerMarkdown").and_then(Value::as_str) {
                content = answer.trim().to_string();
                if let Some(arr) = val.get("sourceIds").and_then(Value::as_array) {
                    for item in arr {
                        if let Some(sid) = item.as_str().map(str::trim) {
                            if known_source_ids.contains(sid)
                                && !source_ids.iter().any(|x| x == sid)
                            {
                                source_ids.push(sid.to_string());
                            }
                        }
                    }
                }
                if let Some(arr) = val.get("externalSources").and_then(Value::as_array) {
                    for item in arr {
                        let title = item
                            .get("title")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or("");
                        let url = item
                            .get("url")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or("");
                        if url.to_ascii_lowercase().starts_with("https://")
                            && !external_sources.iter().any(|e| e.url == url)
                        {
                            external_sources.push(ExternalSource {
                                title: if title.is_empty() {
                                    url.to_string()
                                } else {
                                    title.to_string()
                                },
                                url: url.to_string(),
                            });
                        }
                    }
                }
            }
        }
    }

    // 2. Scan Markdown links outside fenced & inline code blocks
    let non_code_text = strip_markdown_code(&content);
    for (label, href) in extract_markdown_links(&non_code_text) {
        if let Some(sid_raw) = href.strip_prefix(BOOK_CITATION_PREFIX) {
            let sid = sid_raw.trim();
            if known_source_ids.contains(sid) && !source_ids.iter().any(|x| x == sid) {
                source_ids.push(sid.to_string());
            }
        } else if href.to_ascii_lowercase().starts_with("https://") {
            let url = href.trim().to_string();
            if !external_sources.iter().any(|e| e.url == url) {
                let title = if label.trim().is_empty() || label.trim() == "来源" {
                    url.clone()
                } else {
                    label.trim().to_string()
                };
                external_sources.push(ExternalSource { title, url });
            }
        }
    }

    // 3. Fallback: scan for bare canonical sourceIds (`src_<hex8>_...`) outside code blocks if none found via links
    if source_ids.is_empty() && !known_source_ids.is_empty() {
        for token in scan_canonical_source_tokens(&non_code_text) {
            if known_source_ids.contains(&token) && !source_ids.iter().any(|x| x == &token) {
                source_ids.push(token);
            }
        }
    }

    ExtractedChatReply {
        content,
        source_ids,
        external_sources,
    }
}

fn strip_single_json_fence(input: &str) -> &str {
    let trimmed = input.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest);
        if let Some(body) = rest.strip_prefix('\n').or_else(|| rest.strip_prefix("\r\n")) {
            if let Some(inner) = body.strip_suffix("```") {
                return inner.trim();
            }
        }
    }
    trimmed
}

/// Removes fenced code blocks (``` / ~~~) and inline backtick spans from Markdown text
/// so examples inside code blocks are never mistaken for citations.
fn strip_markdown_code(md: &str) -> String {
    let mut out = String::with_capacity(md.len());
    let mut in_fence: Option<char> = None;

    for line in md.split_inclusive('\n') {
        let trimmed_start = line.trim_start();
        if let Some(fence_ch) = in_fence {
            if (fence_ch == '`' && trimmed_start.starts_with("```"))
                || (fence_ch == '~' && trimmed_start.starts_with("~~~"))
            {
                in_fence = None;
            }
            continue;
        }
        if trimmed_start.starts_with("```") {
            in_fence = Some('`');
            continue;
        }
        if trimmed_start.starts_with("~~~") {
            in_fence = Some('~');
            continue;
        }

        // Strip inline code spans on this line
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '`' {
                let mut tick_count = 1usize;
                while chars.peek() == Some(&'`') {
                    chars.next();
                    tick_count += 1;
                }
                // Consume until matching tick_count backticks or end of line
                let mut run = 0usize;
                for inner in chars.by_ref() {
                    if inner == '`' {
                        run += 1;
                        if run == tick_count {
                            break;
                        }
                    } else {
                        run = 0;
                    }
                }
                out.push(' ');
            } else {
                out.push(c);
            }
        }
    }
    out
}

/// Extracts `(label, href)` pairs for Markdown links `[label](href)`.
fn extract_markdown_links(text: &str) -> Vec<(String, String)> {
    let mut links = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'[' {
            // Skip image syntax `![alt](src)`
            let is_image = i > 0 && bytes[i - 1] == b'!';
            // Find matching `]`
            let mut j = i + 1;
            let mut bracket_depth = 1usize;
            while j < bytes.len() && bracket_depth > 0 {
                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                    j += 2;
                    continue;
                }
                if bytes[j] == b'[' {
                    bracket_depth += 1;
                } else if bytes[j] == b']' {
                    bracket_depth -= 1;
                }
                j += 1;
            }
            if bracket_depth == 0 && j < bytes.len() && bytes[j] == b'(' {
                let label = &text[i + 1..j - 1];
                let mut k = j + 1;
                let mut paren_depth = 1usize;
                while k < bytes.len() && paren_depth > 0 {
                    if bytes[k] == b'\\' && k + 1 < bytes.len() {
                        k += 2;
                        continue;
                    }
                    if bytes[k] == b'(' {
                        paren_depth += 1;
                    } else if bytes[k] == b')' {
                        paren_depth -= 1;
                    }
                    k += 1;
                }
                if paren_depth == 0 {
                    if !is_image {
                        let raw_inner = text[j + 1..k - 1].trim();
                        // Strip optional title part after whitespace (e.g. `https://a.com "title"`)
                        let href = raw_inner
                            .split_whitespace()
                            .next()
                            .unwrap_or("")
                            .trim_matches(|c| c == '<' || c == '>');
                        if !href.is_empty() {
                            links.push((label.to_string(), href.to_string()));
                        }
                    }
                    i = k;
                    continue;
                }
            }
        }
        i += 1;
    }

    links
}

fn scan_canonical_source_tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i + 4 < bytes.len() {
        if &bytes[i..i + 4] == b"src_" {
            let prev_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            if prev_ok {
                let mut end = i + 4;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_')
                {
                    end += 1;
                }
                let tok = &text[i..end];
                if tok.split('_').count() >= 5 {
                    out.push(tok.to_string());
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
    out
}
