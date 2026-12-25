use crate::ai::agy_acp::{
    fallback_agy_models, resolve_agy_binary, run_agy_turn_with_diagnostics, AgyPolicy,
    AgyTurnDiagnostics,
};
use crate::ai::codex_app::{
    fallback_codex_models, resolve_codex_binary, run_codex_turn, CodexPolicy,
};
use crate::ai::commands::load_persisted_models;
use crate::ai::markdown_summary::{
    extract_bracketed_links, extract_folio_epub_zip_paths,
    format_notes_as_markdown_with_figures, format_source_blocks_as_text_with_figures,
    parse_single_rewritten_markdown_note_with_figures, select_figures_for_sources,
};
use crate::ai::redact::{atomic_write_str, redact_secrets};
use crate::ai::validator::compact_summary_citations;
use crate::ai::workspace::{
    estimate_summary_tokens, load_atomic_notes_skill, load_source_blocks_for_chapters,
};
use crate::ai::AiRuntimeState;
use crate::contracts::{
    AiModelOption, BookFigure, ProviderModelPref, RegenerateSummaryItemResult, SourceBlock,
    SummaryBatchItem, SummaryCitation, SummaryDispatchPrefs, SummaryItem, SummaryRewritePrefs,
};
use crate::db::{ensure_book_figures_indexed_state, load_book_figures, DbState};
use crate::epub::{decode_folio_epub_url, strip_folio_epub_urls_for_search, FOLIO_EPUB_SCHEME};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::watch;

pub const SUMMARY_DISPATCH_PREFS_KEY: &str = "summary_dispatch_prefs";
pub const SUMMARY_REWRITE_PREFS_KEY: &str = "summary_rewrite_prefs";

/// Hard upper bound on estimated tokens for the expanded source context window of a single-note rewrite.
pub const MAX_REWRITE_CONTEXT_TOKENS: usize = 3_200;
/// Preferred minimum context budget before stopping paragraph expansion at 1 buffer paragraph per side.
pub const MIN_COMFORT_CONTEXT_TOKENS: usize = 1_600;
/// Maximum natural paragraphs expanded before and after the core source span.
pub const MAX_BUFFER_PARAGRAPHS_PER_SIDE: usize = 2;
/// Guard against expanding into gigantic single-block paragraphs (e.g. unsplit raw HTML blocks).
const MAX_CORE_PARAGRAPH_SENTENCE_EXTENSION: usize = 12;

fn sanitize_channel(raw: &str) -> String {
    match raw.trim() {
        "codex" => "codex".into(),
        "gemini_web_zip" => "gemini_web_zip".into(),
        _ => "antigravity".into(),
    }
}

fn sanitize_provider_pref(pref: ProviderModelPref) -> ProviderModelPref {
    ProviderModelPref {
        model_id: pref.model_id.trim().to_string(),
        reasoning_effort: pref.reasoning_effort.trim().to_string(),
    }
}

fn sanitize_dispatch_prefs(prefs: SummaryDispatchPrefs) -> SummaryDispatchPrefs {
    SummaryDispatchPrefs {
        channel: sanitize_channel(&prefs.channel),
        antigravity: sanitize_provider_pref(prefs.antigravity),
        codex: sanitize_provider_pref(prefs.codex),
    }
}

pub fn load_summary_dispatch_prefs(conn: &Connection) -> SummaryDispatchPrefs {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![SUMMARY_DISPATCH_PREFS_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|json| serde_json::from_str::<SummaryDispatchPrefs>(&json).ok())
        .map(sanitize_dispatch_prefs)
        .unwrap_or_default()
}

pub fn save_summary_dispatch_prefs(
    conn: &Connection,
    channel: Option<&str>,
    provider: Option<&str>,
    model_id: Option<&str>,
    reasoning_effort: Option<&str>,
) -> Result<SummaryDispatchPrefs, String> {
    let mut prefs = load_summary_dispatch_prefs(conn);

    if let Some(ch) = channel.map(str::trim).filter(|s| !s.is_empty()) {
        if !matches!(ch, "antigravity" | "codex" | "gemini_web_zip") {
            return Err(format!("不支持的总结通道：{ch}"));
        }
        prefs.channel = ch.to_string();
    }

    if let Some(prov) = provider.map(str::trim).filter(|s| !s.is_empty()) {
        if !matches!(prov, "antigravity" | "codex") {
            return Err(format!("不支持的 AI 引擎：{prov}"));
        }
        let target = if prov == "codex" {
            &mut prefs.codex
        } else {
            &mut prefs.antigravity
        };
        if let Some(mid) = model_id.map(str::trim).filter(|s| !s.is_empty()) {
            target.model_id = mid.to_string();
        }
        if let Some(eff) = reasoning_effort.map(str::trim) {
            if !eff.is_empty() || model_id.map(str::trim).map(|s| !s.is_empty()).unwrap_or(false) {
                target.reasoning_effort = eff.to_string();
            }
        }
    }

    let cleaned = sanitize_dispatch_prefs(prefs);
    let json =
        serde_json::to_string(&cleaned).map_err(|e| format!("序列化总结通道偏好失败: {e}"))?;
    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![SUMMARY_DISPATCH_PREFS_KEY, json, now],
    )
    .map_err(|e| format!("保存总结通道偏好失败: {e}"))?;

    Ok(cleaned)
}

fn sanitize_rewrite_provider(raw: &str) -> String {
    match raw.trim() {
        "codex" => "codex".into(),
        _ => "antigravity".into(),
    }
}

fn sanitize_rewrite_prefs(prefs: SummaryRewritePrefs) -> SummaryRewritePrefs {
    SummaryRewritePrefs {
        provider: sanitize_rewrite_provider(&prefs.provider),
        antigravity: sanitize_provider_pref(prefs.antigravity),
        codex: sanitize_provider_pref(prefs.codex),
    }
}

pub fn load_summary_rewrite_prefs(conn: &Connection) -> SummaryRewritePrefs {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![SUMMARY_REWRITE_PREFS_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|json| serde_json::from_str::<SummaryRewritePrefs>(&json).ok())
        .map(sanitize_rewrite_prefs)
        .unwrap_or_default()
}

pub fn save_summary_rewrite_prefs(
    conn: &Connection,
    provider: Option<&str>,
    model_id: Option<&str>,
    reasoning_effort: Option<&str>,
) -> Result<SummaryRewritePrefs, String> {
    let mut prefs = load_summary_rewrite_prefs(conn);

    let effective_provider = if let Some(prov) = provider.map(str::trim).filter(|s| !s.is_empty()) {
        if !matches!(prov, "antigravity" | "codex") {
            return Err(format!("不支持的 AI 引擎：{prov}"));
        }
        prefs.provider = prov.to_string();
        prov.to_string()
    } else {
        prefs.provider.clone()
    };

    if model_id.is_some() || reasoning_effort.is_some() {
        let target = if effective_provider == "codex" {
            &mut prefs.codex
        } else {
            &mut prefs.antigravity
        };
        let has_model = model_id.map(str::trim).map(|s| !s.is_empty()).unwrap_or(false);
        if let Some(mid) = model_id.map(str::trim).filter(|s| !s.is_empty()) {
            target.model_id = mid.to_string();
        }
        if let Some(eff) = reasoning_effort.map(str::trim) {
            if !eff.is_empty() || has_model {
                target.reasoning_effort = eff.to_string();
            }
        }
    }

    let cleaned = sanitize_rewrite_prefs(prefs);
    let json =
        serde_json::to_string(&cleaned).map_err(|e| format!("序列化单条重写模型偏好失败: {e}"))?;
    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![SUMMARY_REWRITE_PREFS_KEY, json, now],
    )
    .map_err(|e| format!("保存单条重写模型偏好失败: {e}"))?;

    Ok(cleaned)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRewriteTarget {
    pub provider: String,
    pub model_id: String,
    pub reasoning_effort: String,
}

fn models_for_provider(conn: &Connection, provider: &str) -> Vec<AiModelOption> {
    let persisted = load_persisted_models(conn, provider);
    if !persisted.is_empty() {
        persisted
    } else if provider == "codex" {
        fallback_codex_models()
    } else {
        fallback_agy_models()
    }
}

fn fill_model_for_rewrite_provider(
    conn: &Connection,
    provider: &str,
    preferred_model: &str,
    preferred_effort: &str,
    prefs: &SummaryRewritePrefs,
) -> ResolvedRewriteTarget {
    let saved_pref = if provider == "codex" {
        &prefs.codex
    } else {
        &prefs.antigravity
    };
    let models = models_for_provider(conn, provider);

    let mut model_id = preferred_model.trim().to_string();
    let mut effort = preferred_effort.trim().to_string();

    if model_id.is_empty() && !saved_pref.model_id.trim().is_empty() {
        model_id = saved_pref.model_id.trim().to_string();
        if effort.is_empty() {
            effort = saved_pref.reasoning_effort.trim().to_string();
        }
    }

    if model_id.is_empty() {
        let chosen = models.iter().find(|m| m.is_default).or_else(|| models.first());
        if let Some(m) = chosen {
            model_id = m.id.clone();
            if effort.is_empty() {
                effort = m.default_effort.clone();
            }
        }
    } else if effort.is_empty() {
        if saved_pref.model_id.trim() == model_id && !saved_pref.reasoning_effort.trim().is_empty()
        {
            effort = saved_pref.reasoning_effort.trim().to_string();
        } else if let Some(found) = models.iter().find(|m| m.id == model_id) {
            effort = found.default_effort.clone();
        }
    }

    ResolvedRewriteTarget {
        provider: provider.to_string(),
        model_id,
        reasoning_effort: effort,
    }
}

/// Resolves which provider/model/effort to use when rewriting a single atomic note.
/// Intentionally decoupled from `summary_tasks` and `summary_dispatch_prefs`:
/// 1. Explicit per-call override (`provider` / `model_id` / `reasoning_effort`) if supplied.
/// 2. Dedicated persisted `summary_rewrite_prefs` (configured via the right-click menu).
/// 3. First available local provider (`antigravity` -> `codex`) with its own default model & effort.
pub fn resolve_rewrite_target_with_availability(
    conn: &Connection,
    override_provider: Option<&str>,
    override_model_id: Option<&str>,
    override_reasoning_effort: Option<&str>,
    agy_ready: bool,
    codex_ready: bool,
) -> Result<ResolvedRewriteTarget, String> {
    let is_ready = |p: &str| match p {
        "antigravity" => agy_ready,
        "codex" => codex_ready,
        _ => false,
    };

    let prefs = load_summary_rewrite_prefs(conn);
    let clean_model = override_model_id.map(str::trim).unwrap_or("");
    let clean_effort = override_reasoning_effort.map(str::trim).unwrap_or("");

    if let Some(explicit_prov) = override_provider.map(str::trim).filter(|s| !s.is_empty()) {
        if !matches!(explicit_prov, "antigravity" | "codex") {
            return Err(format!("不支持的 AI 引擎：{explicit_prov}"));
        }
        if !is_ready(explicit_prov) {
            let label = if explicit_prov == "codex" {
                "Codex"
            } else {
                "Antigravity"
            };
            return Err(format!(
                "所选 AI 引擎（{label}）未就绪，请先在设置中确认 CLI 状态或切换其他引擎"
            ));
        }
        return Ok(fill_model_for_rewrite_provider(
            conn,
            explicit_prov,
            clean_model,
            clean_effort,
            &prefs,
        ));
    }

    if !agy_ready && !codex_ready {
        return Err(
            "未检测到可用的 Antigravity 或 Codex CLI，请先在设置中确认 AI 通道状态".into(),
        );
    }

    let target_provider = if is_ready(&prefs.provider) {
        prefs.provider.as_str()
    } else if agy_ready {
        "antigravity"
    } else {
        "codex"
    };

    Ok(fill_model_for_rewrite_provider(
        conn,
        target_provider,
        clean_model,
        clean_effort,
        &prefs,
    ))
}

pub fn resolve_rewrite_target(
    conn: &Connection,
    override_provider: Option<&str>,
    override_model_id: Option<&str>,
    override_reasoning_effort: Option<&str>,
) -> Result<ResolvedRewriteTarget, String> {
    let agy_ready = resolve_agy_binary().is_some();
    let codex_ready = resolve_codex_binary().is_some();
    resolve_rewrite_target_with_availability(
        conn,
        override_provider,
        override_model_id,
        override_reasoning_effort,
        agy_ready,
        codex_ready,
    )
}

#[derive(Debug, Clone)]
pub struct RewriteContext {
    pub book_title: String,
    pub chapter_title: String,
    pub item: SummaryItem,
    pub window_blocks: Vec<SourceBlock>,
    pub window_figures: Vec<BookFigure>,
    /// 1-based inclusive `[sA..sB]` bounds of the core source span inside `window_blocks`.
    pub core_s_start: usize,
    pub core_s_end: usize,
    pub prev_note_title: Option<String>,
    pub next_note_title: Option<String>,
    pub parent_note_title: Option<String>,
    pub parent_note_body: Option<String>,
    pub parent_topic_label: Option<String>,
    pub chapter_level5_titles: HashMap<String, String>,
}

fn load_summary_item_with_chat_count(
    conn: &Connection,
    book_id: &str,
    chapter_id: &str,
    item_id: &str,
) -> Result<Option<SummaryItem>, String> {
    let row = conn
        .query_row(
            "SELECT si.item_id, si.book_id, si.chapter_id, si.task_id, si.sort_order, si.level,
                    si.topic_label, si.title, si.body, si.parent_item_id,
                    si.source_ids_json, si.related_ids_json, si.citations_json,
                    (SELECT COUNT(*) FROM chat_sessions cs
                     WHERE cs.book_id = si.book_id AND cs.scope = 'card' AND cs.card_item_id = si.item_id) AS chat_count
             FROM summary_items si
             WHERE si.book_id = ?1 AND si.chapter_id = ?2 AND si.item_id = ?3
             LIMIT 1",
            params![book_id, chapter_id, item_id],
            |row| {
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
                    chat_count: Some(row.get(13)?),
                })
            },
        )
        .optional()
        .map_err(|e| format!("查询目标原子笔记失败: {e}"))?;
    Ok(row)
}

fn paragraph_bounds(blocks: &[SourceBlock], idx: usize) -> (usize, usize) {
    let key = (blocks[idx].chapter_index, blocks[idx].block_index);
    let mut start = idx;
    while start > 0
        && (blocks[start - 1].chapter_index, blocks[start - 1].block_index) == key
    {
        start -= 1;
    }
    let mut end = idx;
    while end + 1 < blocks.len()
        && (blocks[end + 1].chapter_index, blocks[end + 1].block_index) == key
    {
        end += 1;
    }
    (start, end)
}

fn estimate_slice_tokens(blocks: &[SourceBlock]) -> usize {
    blocks
        .iter()
        .map(|b| estimate_summary_tokens(b.text_quote.trim()) + 4)
        .sum()
}

/// Computes a bounded, paragraph-aligned source window around the note's cited sentences.
/// Returns `(window_blocks, core_s_start, core_s_end)` with 1-based inclusive indices.
pub fn select_rewrite_source_window(
    chapter_blocks: &[SourceBlock],
    cited_source_ids: &[String],
    max_tokens: usize,
) -> (Vec<SourceBlock>, usize, usize) {
    if chapter_blocks.is_empty() {
        return (Vec::new(), 0, 0);
    }

    let wanted: HashSet<&str> = cited_source_ids.iter().map(String::as_str).collect();
    let mut matched_indices: Vec<usize> = chapter_blocks
        .iter()
        .enumerate()
        .filter(|(_, sb)| wanted.contains(sb.id.as_str()))
        .map(|(i, _)| i)
        .collect();

    let (raw_core_start, raw_core_end) = if !matched_indices.is_empty() {
        matched_indices.sort_unstable();
        (*matched_indices.first().unwrap(), *matched_indices.last().unwrap())
    } else {
        let fallback_end = chapter_blocks.len().min(20).saturating_sub(1);
        (0, fallback_end)
    };

    // Complete partial start/end sentences to natural paragraph boundaries (bounded)
    let (p_start, _) = paragraph_bounds(chapter_blocks, raw_core_start);
    let core_start = if raw_core_start.saturating_sub(p_start) <= MAX_CORE_PARAGRAPH_SENTENCE_EXTENSION {
        p_start
    } else {
        raw_core_start
    };
    let (_, p_end) = paragraph_bounds(chapter_blocks, raw_core_end);
    let core_end = if p_end.saturating_sub(raw_core_end) <= MAX_CORE_PARAGRAPH_SENTENCE_EXTENSION {
        p_end
    } else {
        raw_core_end
    };

    let mut win_start = core_start;
    let mut win_end = core_end;
    let mut current_tokens = estimate_slice_tokens(&chapter_blocks[win_start..=win_end]);

    // Expand up to MAX_BUFFER_PARAGRAPHS_PER_SIDE natural paragraphs on each side within token budget
    for round in 0..MAX_BUFFER_PARAGRAPHS_PER_SIDE {
        if round > 0 && current_tokens >= MIN_COMFORT_CONTEXT_TOKENS {
            break;
        }
        let mut grew = false;

        if win_start > 0 {
            let (prev_p_start, prev_p_end) = paragraph_bounds(chapter_blocks, win_start - 1);
            let add_tokens = estimate_slice_tokens(&chapter_blocks[prev_p_start..=prev_p_end]);
            if current_tokens.saturating_add(add_tokens) <= max_tokens {
                win_start = prev_p_start;
                current_tokens = current_tokens.saturating_add(add_tokens);
                grew = true;
            }
        }

        if win_end + 1 < chapter_blocks.len() {
            let (next_p_start, next_p_end) = paragraph_bounds(chapter_blocks, win_end + 1);
            let add_tokens = estimate_slice_tokens(&chapter_blocks[next_p_start..=next_p_end]);
            if current_tokens.saturating_add(add_tokens) <= max_tokens {
                win_end = next_p_end;
                current_tokens = current_tokens.saturating_add(add_tokens);
                grew = true;
            }
        }

        if !grew {
            break;
        }
    }

    let window = chapter_blocks[win_start..=win_end].to_vec();
    let core_s_start = (core_start - win_start) + 1;
    let core_s_end = (core_end - win_start) + 1;
    (window, core_s_start, core_s_end)
}

pub fn build_rewrite_context(
    conn: &Connection,
    book_id: &str,
    chapter_id: &str,
    item_id: &str,
) -> Result<RewriteContext, String> {
    let book_title: String = conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .map_err(|_| format!("未找到书籍：{book_id}"))?;

    let item = load_summary_item_with_chat_count(conn, book_id, chapter_id, item_id)?
        .ok_or_else(|| "未找到需要重新生成的原子笔记".to_string())?;

    let chapter_title: String = conn
        .query_row(
            "SELECT title FROM chapters WHERE book_id = ?1 AND id = ?2",
            params![book_id, chapter_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("查询章节标题失败: {e}"))?
        .filter(|t: &String| !t.trim().is_empty())
        .unwrap_or_else(|| chapter_id.to_string());

    let chapter_blocks =
        load_source_blocks_for_chapters(conn, book_id, &[chapter_id.to_string()])?;
    if chapter_blocks.is_empty() {
        return Err("当前章节缺少原文句子索引，无法重新生成笔记".into());
    }

    let mut cited_sids: Vec<String> = item.source_ids.clone();
    if cited_sids.is_empty() {
        for c in &item.citations {
            for sid in &c.source_ids {
                if !cited_sids.contains(sid) {
                    cited_sids.push(sid.clone());
                }
            }
        }
    }

    // Load lightweight sibling metadata within the same chapter
    struct ChapterItemMeta {
        id: String,
        level: u8,
        title: String,
        topic_label: String,
    }
    let mut chapter_items: Vec<ChapterItemMeta> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT item_id, level, title, topic_label
                 FROM summary_items
                 WHERE book_id = ?1 AND chapter_id = ?2
                 ORDER BY sort_order ASC",
            )
            .map_err(|e| format!("查询章节笔记列表失败: {e}"))?;
        let rows = stmt
            .query_map(params![book_id, chapter_id], |row| {
                Ok(ChapterItemMeta {
                    id: row.get(0)?,
                    level: row.get::<_, i64>(1)? as u8,
                    title: row.get(2)?,
                    topic_label: row.get(3)?,
                })
            })
            .map_err(|e| format!("读取章节笔记列表失败: {e}"))?;
        for r in rows {
            chapter_items.push(r.map_err(|e| e.to_string())?);
        }
    }

    let self_pos = chapter_items.iter().position(|it| it.id == item.id);
    let prev_note_title = self_pos
        .and_then(|pos| pos.checked_sub(1))
        .and_then(|i| chapter_items.get(i))
        .map(|it| it.title.clone());
    let next_note_title = self_pos
        .and_then(|pos| chapter_items.get(pos + 1))
        .map(|it| it.title.clone());

    let mut parent_note_title: Option<String> = None;
    let mut parent_note_body: Option<String> = None;
    let mut parent_topic_label: Option<String> = None;
    if item.level == 6 {
        let explicit_parent = item
            .parent_item_id
            .as_deref()
            .and_then(|pid| chapter_items.iter().find(|it| it.id == pid));
        let fallback_parent = self_pos.and_then(|pos| {
            chapter_items[..pos]
                .iter()
                .rev()
                .find(|it| it.level == 5)
        });
        if let Some(parent) = explicit_parent.or(fallback_parent) {
            parent_note_title = Some(parent.title.clone());
            if !parent.topic_label.trim().is_empty() {
                parent_topic_label = Some(parent.topic_label.clone());
            }
            let body_opt: Option<String> = conn
                .query_row(
                    "SELECT body FROM summary_items
                     WHERE book_id = ?1 AND chapter_id = ?2 AND item_id = ?3
                     LIMIT 1",
                    params![book_id, chapter_id, &parent.id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("查询所属母笔记正文失败: {e}"))?;
            if let Some(body) = body_opt {
                let trimmed = body.trim();
                if !trimmed.is_empty() {
                    parent_note_body = Some(trimmed.to_string());
                }
            }
        }
    }

    let chapter_level5_titles: HashMap<String, String> = chapter_items
        .iter()
        .filter(|it| it.level == 5 && it.id != item.id)
        .map(|it| (it.title.clone(), it.id.clone()))
        .collect();

    let (window_blocks, core_s_start, core_s_end) =
        select_rewrite_source_window(&chapter_blocks, &cited_sids, MAX_REWRITE_CONTEXT_TOKENS);

    let all_book_figures = load_book_figures(conn, book_id, None).unwrap_or_default();
    let window_refs: Vec<&SourceBlock> = window_blocks.iter().collect();
    let mut window_figures: Vec<BookFigure> =
        select_figures_for_sources(&window_refs, &all_book_figures, Some(&chapter_blocks))
            .into_iter()
            .cloned()
            .collect();
    // Preserve any figure already attached to this card even if it sits outside the local block window
    let existing_zips = extract_folio_epub_zip_paths(&item.body);
    for zp in existing_zips {
        if window_figures
            .iter()
            .any(|f| f.zip_path.eq_ignore_ascii_case(&zp))
        {
            continue;
        }
        if let Some(found) = all_book_figures
            .iter()
            .find(|f| f.zip_path.eq_ignore_ascii_case(&zp))
        {
            window_figures.push(found.clone());
        }
    }
    window_figures.sort_by(|a, b| {
        (a.spine_index, a.after_block_index, a.order_in_gap, a.id.as_str()).cmp(&(
            b.spine_index,
            b.after_block_index,
            b.order_in_gap,
            b.id.as_str(),
        ))
    });

    Ok(RewriteContext {
        book_title,
        chapter_title,
        item,
        window_blocks,
        window_figures,
        core_s_start,
        core_s_end,
        prev_note_title,
        next_note_title,
        parent_note_title,
        parent_note_body,
        parent_topic_label,
        chapter_level5_titles,
    })
}

/// Builds a lean, noise-free single-turn rewrite prompt:
/// - When `instruction` is empty: intentionally omits the old note body to eliminate anchoring bias.
/// - When `instruction` is provided: includes the existing note as the edit target alongside user guidance.
pub fn build_single_note_rewrite_prompt(
    ctx: &RewriteContext,
    skill_content: &str,
    instruction: Option<&str>,
) -> String {
    let window_refs: Vec<&SourceBlock> = ctx.window_blocks.iter().collect();
    let fig_refs: Vec<&BookFigure> = ctx.window_figures.iter().collect();
    let source_txt = format_source_blocks_as_text_with_figures(
        &window_refs,
        &fig_refs,
        Some(&ctx.chapter_title),
        None,
    );
    let total_sources = ctx.window_blocks.len();
    let total_figures = ctx.window_figures.len();
    let has_buffer = ctx.core_s_start > 1 || ctx.core_s_end < total_sources;

    let scope_note = if has_buffer {
        format!(
            "核心提炼句段：s{}..s{}（其余前后段落仅供补全代词指代与语境理解，如核心主张确实直接依赖紧邻句也可引用，不要把无关主题硬揉进来）。",
            ctx.core_s_start, ctx.core_s_end
        )
    } else {
        format!("核心提炼句段：s1..s{total_sources}。")
    };

    let level_rule = if ctx.item.level == 6 {
        let parent_line = match ctx.parent_note_title.as_deref() {
            Some(pt) if !pt.trim().is_empty() => format!("所属五级母笔记：「{pt}」。"),
            _ => String::new(),
        };
        format!(
            "目标格式：仅输出恰好 1 条六级从属笔记，以 `###### 子标题` 开头（末尾不加 `【所属笔记】`）。{parent_line}"
        )
    } else {
        let topic_hint = if !ctx.item.topic_label.trim().is_empty() {
            format!(
                "（原所属笔记主题为「{}」，若仍贴切可保持同名以维持主题一致，不贴切可修正）。",
                ctx.item.topic_label.trim()
            )
        } else {
            String::new()
        };
        format!(
            "目标格式：仅输出恰好 1 条五级主笔记，以 `##### 标题【所属笔记】` 开头{topic_hint}"
        )
    };

    let parent_context_block = if ctx.item.level == 6 {
        ctx.parent_note_body
            .as_deref()
            .map(|raw| truncate_chars(strip_folio_epub_urls_for_search(raw).trim(), 1500))
            .filter(|s| !s.is_empty())
            .map(|clean_body| {
                let title_part = ctx
                    .parent_note_title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|pt| format!("「{pt}」"))
                    .unwrap_or_default();
                format!(
                    "\n所属五级母笔记{title_part}已展开的正文（禁止重复复述其中已交代的定义、核心论断或细节；本条六级子笔记只提炼直接服务于当前子主题的从属展开内容，如具体案例、操作步骤、特殊情况或限制条件）：\n{clean_body}\n"
                )
            })
            .unwrap_or_default()
    } else {
        String::new()
    };

    let mut boundary_lines: Vec<String> = Vec::new();
    if let Some(ref prev) = ctx.prev_note_title {
        let same_as_parent_with_body = !parent_context_block.is_empty()
            && ctx.parent_note_title.as_deref() == Some(prev.as_str());
        if !same_as_parent_with_body {
            boundary_lines.push(format!("- 上一条笔记：{prev}"));
        }
    }
    if let Some(ref next) = ctx.next_note_title {
        boundary_lines.push(format!("- 下一条笔记：{next}"));
    }
    let boundary_block = if boundary_lines.is_empty() {
        String::new()
    } else {
        format!(
            "\n相邻笔记边界（避免重复展开它们已涵盖的内容）：\n{}\n",
            boundary_lines.join("\n")
        )
    };

    let clean_instruction = instruction.map(str::trim).filter(|s| !s.is_empty());
    let revision_block = if let Some(user_inst) = clean_instruction {
        let existing_batch_item = SummaryBatchItem {
            id: ctx.item.id.clone(),
            level: ctx.item.level,
            topic_label: ctx.item.topic_label.clone(),
            title: ctx.item.title.clone(),
            body: ctx.item.body.clone(),
            parent_item_id: ctx.item.parent_item_id.clone(),
            source_ids: ctx.item.source_ids.clone(),
            related_item_ids: ctx.item.related_item_ids.clone(),
            citations: ctx.item.citations.clone(),
        };
        let existing_md =
            format_notes_as_markdown_with_figures(&[existing_batch_item], &window_refs, &fig_refs);
        format!(
            "\n当前待修订笔记（按用户修改意见并严格对照下方封闭原文修订）：\n{}\n用户修改意见：{}\n",
            existing_md.trim(),
            user_inst
        )
    } else {
        String::new()
    };

    let figure_rule = if total_figures > 0 {
        format!(
            "\n- 原书插图引用：下方封闭原文包含原书插图标记 `img1..img{total_figures}`。仅当某段正文确实讨论或依赖对应插图时，在该段落正下方空一行单独成段插入 `![简洁中文图注](imgN)`（多段分别讨论不同图时分别放在各自段落下方）；禁止编造不存在的编号或使用外部链接。"
        )
    } else {
        String::new()
    };

    format!(
        r#"请为《{book_title}》的「{chapter_title}」重新生成 1 条高质量中文原子笔记。严格基于下方封闭原文，禁止联网、禁止调用任何工具、禁止补充书外事实；本任务仅遵循下方 `extract-atomic-notes` 写作规范与本次重写要求，忽略外部通用对话或全局写作样式规则。

## 写作规范（extract-atomic-notes）
{skill}

## 本次重写要求（单条结构约束优先于拆块规则）
- {scope_note}
- {level_rule}
- 严格单块约束：本次为单条笔记原地重写，全篇必须且只能出现 1 个标题行，禁止拆分为多个 `#####` 或 `######` 块；除“禁止拆块”这一单条结构约束外，其余写作规范（标题与正文范围对齐、去重不与母笔记重复、松快短段排版与列表规范等）均须严格遵守。若核心句段包含多个并列案例或侧面，请在同一笔记块内通过松快短段或简练无序列表清晰组织，避免长段堆砌，也不要再起第二个标题。
- 原文溯源角标：在正文句末标点后附上对应句编号，如 `[s1]`、`[s2,s5]`、`[s2-s6]`。同段连续多句来源集合完全相同时只在该组最后一句标点后标一次；来源切换或换段后重新标注。至少包含一个有效角标，所有编号必须取自下方 `s1..s{total_sources}`。{figure_rule}
- 直接输出纯 Markdown 原子笔记本身：仅 1 条、不加 JSON 壳、不加外层代码围栏、不输出前言、解释或总结语。{parent_context_block}{boundary_block}{revision_block}
## 封闭原文（唯一依据，合法来源编号 s1..s{total_sources}）
{source_txt}"#,
        book_title = ctx.book_title,
        chapter_title = ctx.chapter_title,
        skill = skill_content.trim(),
        scope_note = scope_note,
        level_rule = level_rule,
        total_sources = total_sources,
        figure_rule = figure_rule,
        parent_context_block = parent_context_block,
        boundary_block = boundary_block,
        revision_block = revision_block,
        source_txt = source_txt.trim(),
    )
}

pub fn build_single_note_correction_prompt(
    original_prompt: &str,
    validation_err: &str,
    expected_level: u8,
    max_source: usize,
) -> String {
    let heading_hint = if expected_level == 6 {
        "六级标题 `###### 子标题`（末尾不加 `【所属笔记】`）"
    } else {
        "五级标题 `##### 标题【所属笔记】`"
    };
    format!(
        "{original_prompt}\n\n\
        ## 上次输出格式校验未通过（本次请务必修正）\n\
        - 报错原因：{validation_err}\n\
        - 必须直接输出恰好 1 条纯 Markdown 原子笔记（仅 1 个{heading_hint}，句末附 `[s1]`..`[s{max_source}]` 有效角标，不要拆成多条、不要加代码围栏、不要加前言或解释、不要调用任何工具）。"
    )
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in text.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn write_rewrite_diagnostic(
    sandbox_dir: &Path,
    book_id: &str,
    chapter_id: &str,
    item_id: &str,
    provider: &str,
    model_id: &str,
    reasoning_effort: &str,
    outcome: &str,
    prompt_chars: usize,
    window_source_count: usize,
    first_error: Option<&str>,
    final_error: Option<&str>,
    first_reply: Option<&str>,
    second_reply: Option<&str>,
    first_diag: Option<&AgyTurnDiagnostics>,
    second_diag: Option<&AgyTurnDiagnostics>,
) {
    let payload = serde_json::json!({
        "timestamp": chrono::Utc::now().to_rfc3339(),
        "bookId": book_id,
        "chapterId": chapter_id,
        "itemId": item_id,
        "provider": provider,
        "modelId": model_id,
        "reasoningEffort": reasoning_effort,
        "outcome": outcome,
        "promptChars": prompt_chars,
        "windowSourceCount": window_source_count,
        "firstError": first_error.map(redact_secrets),
        "finalError": final_error.map(redact_secrets),
        "firstReplyPreview": first_reply.map(|s| truncate_chars(&redact_secrets(s), 1200)),
        "secondReplyPreview": second_reply.map(|s| truncate_chars(&redact_secrets(s), 1200)),
        "firstTurnDiagnostics": first_diag,
        "secondTurnDiagnostics": second_diag,
    });
    if let Ok(pretty) = serde_json::to_string_pretty(&payload) {
        let _ = atomic_write_str(&sandbox_dir.join("last-attempt.json"), &pretty);
    }
}

fn compute_related_ids(body: &str, chapter_level5_titles: &HashMap<String, String>) -> Vec<String> {
    let mut related = Vec::new();
    for link_title in extract_bracketed_links(body) {
        if let Some(target_id) = chapter_level5_titles.get(&link_title) {
            if !related.contains(target_id) {
                related.push(target_id.clone());
            }
        }
    }
    related
}

/// Atomically updates a single summary item in place (preserving `item_id`, `level`,
/// `parent_item_id`, `sort_order`, and `task_id`) and keeps `summary_items_fts` in sync.
pub fn update_single_summary_item_in_db(
    conn: &mut Connection,
    book_id: &str,
    chapter_id: &str,
    item_id: &str,
    title: &str,
    topic_label: &str,
    body: &str,
    source_ids: &[String],
    related_item_ids: &[String],
    citations: &[SummaryCitation],
) -> Result<SummaryItem, String> {
    let clean_title = title.trim();
    let clean_topic = topic_label.trim();
    let clean_body = body.trim();
    if clean_title.is_empty() || clean_body.is_empty() {
        return Err("笔记标题和正文不能为空".into());
    }

    let compacted_citations = compact_summary_citations(clean_body, citations.to_vec());
    let source_ids_json = serde_json::to_string(source_ids)
        .map_err(|e| format!("序列化 sourceIds 失败: {e}"))?;
    let related_ids_json = serde_json::to_string(related_item_ids)
        .map_err(|e| format!("序列化 relatedItemIds 失败: {e}"))?;
    let citations_json = serde_json::to_string(&compacted_citations)
        .map_err(|e| format!("序列化 citations 失败: {e}"))?;
    let now = chrono::Utc::now().to_rfc3339();

    let tx = conn
        .transaction()
        .map_err(|e| format!("开启笔记更新事务失败: {e}"))?;

    let updated = tx
        .execute(
            "UPDATE summary_items
             SET topic_label = ?1,
                 title = ?2,
                 body = ?3,
                 source_ids_json = ?4,
                 related_ids_json = ?5,
                 citations_json = ?6,
                 updated_at = ?7
             WHERE book_id = ?8 AND chapter_id = ?9 AND item_id = ?10",
            params![
                clean_topic,
                clean_title,
                clean_body,
                source_ids_json,
                related_ids_json,
                citations_json,
                now,
                book_id,
                chapter_id,
                item_id,
            ],
        )
        .map_err(|e| format!("更新原子笔记失败: {e}"))?;

    if updated == 0 {
        return Err("目标原子笔记不存在或已被替换".into());
    }

    tx.execute(
        "DELETE FROM summary_items_fts WHERE book_id = ?1 AND chapter_id = ?2 AND item_id = ?3",
        params![book_id, chapter_id, item_id],
    )
    .map_err(|e| format!("清理旧笔记 FTS5 索引失败: {e}"))?;

    let fts_body = strip_folio_epub_urls_for_search(clean_body);
    tx.execute(
        "INSERT INTO summary_items_fts (book_id, chapter_id, item_id, title, body, topic_label)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            book_id,
            chapter_id,
            item_id,
            clean_title,
            fts_body,
            clean_topic,
        ],
    )
    .map_err(|e| format!("更新笔记 FTS5 索引失败: {e}"))?;

    tx.execute(
        "UPDATE books SET updated_at = ?1 WHERE id = ?2",
        params![now, book_id],
    )
    .map_err(|e| format!("更新书籍时间戳失败: {e}"))?;

    tx.commit()
        .map_err(|e| format!("提交笔记更新事务失败: {e}"))?;

    load_summary_item_with_chat_count(conn, book_id, chapter_id, item_id)?
        .ok_or_else(|| "更新后无法读取原子笔记".into())
}

/// Validates and updates only a summary item's `body` (e.g. when manually attaching/removing an
/// EPUB figure), preserving `citations`, `source_ids`, `title`, and `topic_label` safely.
pub fn update_summary_item_body_in_db(
    conn: &mut Connection,
    book_id: &str,
    chapter_id: &str,
    item_id: &str,
    new_body: &str,
) -> Result<SummaryItem, String> {
    let clean_body = new_body.trim();
    if clean_body.is_empty() {
        return Err("笔记正文不能为空".into());
    }

    let existing = load_summary_item_with_chat_count(conn, book_id, chapter_id, item_id)?
        .ok_or_else(|| "找不到要更新的原子笔记".to_string())?;

    // Verify all existing citation anchors remain uniquely matched in the updated body
    let mut seen_ends: HashSet<usize> = HashSet::new();
    for (idx, cit) in existing.citations.iter().enumerate() {
        let Some(start) = clean_body.find(&cit.after) else {
            return Err(format!(
                "更新后的正文丢失了第 {} 处来源引用锚点，已取消保存",
                idx + 1
            ));
        };
        let next_byte = start
            + clean_body[start..]
                .chars()
                .next()
                .map(|c| c.len_utf8())
                .unwrap_or(1);
        if next_byte <= clean_body.len() && clean_body[next_byte..].contains(&cit.after) {
            return Err(format!(
                "更新后的正文中第 {} 处来源引用锚点不再唯一，已取消保存",
                idx + 1
            ));
        }
        let end = start + cit.after.len();
        if !seen_ends.insert(end) {
            return Err(format!(
                "更新后的正文中第 {} 处来源引用锚点位置重复，已取消保存",
                idx + 1
            ));
        }
    }

    // Verify every folio-epub:// image URL in the body has a safe normalized ZIP path
    let mut rest = clean_body;
    while let Some(pos) = rest.find(FOLIO_EPUB_SCHEME) {
        let after = &rest[pos..];
        let end = after
            .find(|c: char| matches!(c, ')' | '\n' | '\r' | ' ' | '\t'))
            .unwrap_or(after.len());
        let url = &after[..end];
        decode_folio_epub_url(url)?;
        rest = &after[end..];
    }

    update_single_summary_item_in_db(
        conn,
        book_id,
        chapter_id,
        item_id,
        &existing.title,
        &existing.topic_label,
        clean_body,
        &existing.source_ids,
        &existing.related_item_ids,
        &existing.citations,
    )
}

pub fn make_rewrite_key(book_id: &str, chapter_id: &str, item_id: &str) -> String {
    format!("{book_id}\u{1f}{chapter_id}\u{1f}{item_id}")
}

fn ensure_rewrite_sandbox_dir(data_dir: &Path) -> Result<std::path::PathBuf, String> {
    let dir = data_dir.join("ai-workspaces").join("rewrite");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建重写沙盒目录失败: {e}"))?;
    atomic_write_str(&dir.join(".ai-reader-workspace"), "single-note-rewrite")?;
    Ok(dir)
}

struct TextOnlyTurnOutput {
    reply: String,
    cancelled: bool,
    diagnostics: Option<AgyTurnDiagnostics>,
}

struct TextOnlyTurnError {
    message: String,
    diagnostics: Option<AgyTurnDiagnostics>,
}

async fn run_text_only_turn(
    provider: &str,
    sandbox_dir: &Path,
    existing_session_id: Option<&str>,
    model_id: &str,
    reasoning_effort: &str,
    prompt_text: &str,
    cancel_rx: watch::Receiver<bool>,
) -> Result<TextOnlyTurnOutput, TextOnlyTurnError> {
    if provider == "antigravity" {
        match run_agy_turn_with_diagnostics(
            AgyPolicy::TextOnly,
            sandbox_dir,
            existing_session_id,
            model_id,
            reasoning_effort,
            prompt_text,
            &[],
            cancel_rx,
            |_| {},
            |_| {},
        )
        .await
        {
            Ok(outcome) => {
                let text = if !outcome.post_tool_text.trim().is_empty() {
                    outcome.post_tool_text
                } else {
                    outcome.full_text
                };
                Ok(TextOnlyTurnOutput {
                    reply: text,
                    cancelled: outcome.cancelled,
                    diagnostics: Some(outcome.diagnostics),
                })
            }
            Err(err) => Err(TextOnlyTurnError {
                message: redact_secrets(&err.message),
                diagnostics: Some(err.diagnostics),
            }),
        }
    } else {
        match run_codex_turn(
            CodexPolicy::TextOnly,
            sandbox_dir,
            existing_session_id,
            model_id,
            reasoning_effort,
            prompt_text,
            cancel_rx,
            |_| {},
            |_| {},
        )
        .await
        {
            Ok(outcome) => Ok(TextOnlyTurnOutput {
                reply: outcome.text,
                cancelled: outcome.cancelled,
                diagnostics: None,
            }),
            Err(err) => Err(TextOnlyTurnError {
                message: redact_secrets(&err),
                diagnostics: None,
            }),
        }
    }
}

/// Regenerates a single atomic note in place using a clean, zero-tool, network-disabled turn.
#[allow(clippy::too_many_arguments)]
pub async fn regenerate_summary_item(
    db: &DbState,
    ai: &AiRuntimeState,
    book_id: String,
    chapter_id: String,
    item_id: String,
    instruction: Option<String>,
    provider: Option<String>,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
) -> Result<RegenerateSummaryItemResult, String> {
    let rewrite_key = make_rewrite_key(&book_id, &chapter_id, &item_id);
    let (cancel_tx, cancel_rx) = watch::channel(false);
    {
        let mut active = ai
            .active_rewrites
            .lock()
            .map_err(|_| "笔记重写运行态锁异常".to_string())?;
        if active.contains_key(&rewrite_key) {
            return Err("该原子笔记正在重新生成中，请稍候或先取消".into());
        }
        active.insert(rewrite_key.clone(), cancel_tx);
    }

    struct RewriteActiveGuard {
        map: Arc<std::sync::Mutex<HashMap<String, watch::Sender<bool>>>>,
        key: String,
    }
    impl Drop for RewriteActiveGuard {
        fn drop(&mut self) {
            if let Ok(mut guard) = self.map.lock() {
                guard.remove(&self.key);
            }
        }
    }
    let _active_guard = RewriteActiveGuard {
        map: Arc::clone(&ai.active_rewrites),
        key: rewrite_key,
    };

    let _ = ensure_book_figures_indexed_state(db, &book_id);
    let (target, ctx, prompt_text, sandbox_dir) = {
        let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
        let target = resolve_rewrite_target(
            &conn,
            provider.as_deref(),
            model_id.as_deref(),
            reasoning_effort.as_deref(),
        )?;
        let ctx = build_rewrite_context(&conn, &book_id, &chapter_id, &item_id)?;
        let (skill_content, _) = load_atomic_notes_skill();
        let prompt_text =
            build_single_note_rewrite_prompt(&ctx, &skill_content, instruction.as_deref());
        let sandbox_dir = ensure_rewrite_sandbox_dir(&db.data_dir)?;
        (target, ctx, prompt_text, sandbox_dir)
    };
    let prompt_chars = prompt_text.chars().count();
    let window_source_count = ctx.window_blocks.len();

    let first_turn = run_text_only_turn(
        &target.provider,
        &sandbox_dir,
        None,
        &target.model_id,
        &target.reasoning_effort,
        &prompt_text,
        cancel_rx.clone(),
    )
    .await;

    let TextOnlyTurnOutput {
        reply: first_reply,
        cancelled: first_cancelled,
        diagnostics: first_diag,
    } = match first_turn {
        Ok(res) => res,
        Err(err) => {
            write_rewrite_diagnostic(
                &sandbox_dir,
                &book_id,
                &chapter_id,
                &item_id,
                &target.provider,
                &target.model_id,
                &target.reasoning_effort,
                "error",
                prompt_chars,
                window_source_count,
                Some(&err.message),
                Some(&err.message),
                None,
                None,
                err.diagnostics.as_ref(),
                None,
            );
            return Err(err.message);
        }
    };

    if first_cancelled {
        let user_cancelled = *cancel_rx.borrow();
        let msg = if user_cancelled {
            "已取消重新生成".to_string()
        } else {
            "AI 会话意外中止，未能生成结果，请重试".to_string()
        };
        write_rewrite_diagnostic(
            &sandbox_dir,
            &book_id,
            &chapter_id,
            &item_id,
            &target.provider,
            &target.model_id,
            &target.reasoning_effort,
            if user_cancelled { "cancelled" } else { "aborted" },
            prompt_chars,
            window_source_count,
            None,
            Some(&msg),
            Some(&first_reply),
            None,
            first_diag.as_ref(),
            None,
        );
        return Err(msg);
    }

    let window_refs: Vec<&SourceBlock> = ctx.window_blocks.iter().collect();
    let fig_refs: Vec<&BookFigure> = ctx.window_figures.iter().collect();
    let fallback_topic = ctx
        .parent_topic_label
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&ctx.item.topic_label);

    let mut first_validation_err: Option<String> = None;
    let mut second_reply_opt: Option<String> = None;
    let mut second_diag_opt: Option<AgyTurnDiagnostics> = None;

    let parsed = match parse_single_rewritten_markdown_note_with_figures(
        &first_reply,
        ctx.item.level,
        fallback_topic,
        &window_refs,
        &fig_refs,
    ) {
        Ok(item) => item,
        Err(first_err) => {
            first_validation_err = Some(first_err.clone());
            if *cancel_rx.borrow() {
                write_rewrite_diagnostic(
                    &sandbox_dir,
                    &book_id,
                    &chapter_id,
                    &item_id,
                    &target.provider,
                    &target.model_id,
                    &target.reasoning_effort,
                    "cancelled",
                    prompt_chars,
                    window_source_count,
                    Some(&first_err),
                    Some("已取消重新生成"),
                    Some(&first_reply),
                    None,
                    first_diag.as_ref(),
                    None,
                );
                return Err("已取消重新生成".into());
            }
            // Run self-contained fresh retry turn with full source + exact validation error
            // (never rely on ephemeral `session/resume` across killed subprocesses).
            let retry_prompt = build_single_note_correction_prompt(
                &prompt_text,
                &first_err,
                ctx.item.level,
                window_refs.len(),
            );
            let second_turn = run_text_only_turn(
                &target.provider,
                &sandbox_dir,
                None,
                &target.model_id,
                &target.reasoning_effort,
                &retry_prompt,
                cancel_rx.clone(),
            )
            .await;

            let TextOnlyTurnOutput {
                reply: second_reply,
                cancelled: second_cancelled,
                diagnostics: second_diag,
            } = match second_turn {
                Ok(res) => res,
                Err(err) => {
                    write_rewrite_diagnostic(
                        &sandbox_dir,
                        &book_id,
                        &chapter_id,
                        &item_id,
                        &target.provider,
                        &target.model_id,
                        &target.reasoning_effort,
                        "retry_error",
                        prompt_chars,
                        window_source_count,
                        Some(&first_err),
                        Some(&err.message),
                        Some(&first_reply),
                        None,
                        first_diag.as_ref(),
                        err.diagnostics.as_ref(),
                    );
                    return Err(err.message);
                }
            };

            second_reply_opt = Some(second_reply.clone());
            second_diag_opt = second_diag;

            if second_cancelled {
                let user_cancelled = *cancel_rx.borrow();
                let msg = if user_cancelled {
                    "已取消重新生成".to_string()
                } else {
                    "AI 纠错重试会话意外中止，请重试".to_string()
                };
                write_rewrite_diagnostic(
                    &sandbox_dir,
                    &book_id,
                    &chapter_id,
                    &item_id,
                    &target.provider,
                    &target.model_id,
                    &target.reasoning_effort,
                    if user_cancelled { "cancelled" } else { "retry_aborted" },
                    prompt_chars,
                    window_source_count,
                    Some(&first_err),
                    Some(&msg),
                    Some(&first_reply),
                    Some(&second_reply),
                    first_diag.as_ref(),
                    second_diag_opt.as_ref(),
                );
                return Err(msg);
            }

            match parse_single_rewritten_markdown_note_with_figures(
                &second_reply,
                ctx.item.level,
                fallback_topic,
                &window_refs,
                &fig_refs,
            ) {
                Ok(item) => item,
                Err(second_err) => {
                    let msg = format!("重写结果未通过格式校验：{second_err}");
                    write_rewrite_diagnostic(
                        &sandbox_dir,
                        &book_id,
                        &chapter_id,
                        &item_id,
                        &target.provider,
                        &target.model_id,
                        &target.reasoning_effort,
                        "validation_failed",
                        prompt_chars,
                        window_source_count,
                        Some(&first_err),
                        Some(&msg),
                        Some(&first_reply),
                        Some(&second_reply),
                        first_diag.as_ref(),
                        second_diag_opt.as_ref(),
                    );
                    return Err(msg);
                }
            }
        }
    };

    let related_ids = compute_related_ids(&parsed.body, &ctx.chapter_level5_titles);

    let updated_item = {
        let mut conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
        update_single_summary_item_in_db(
            &mut conn,
            &book_id,
            &chapter_id,
            &item_id,
            &parsed.title,
            &parsed.topic_label,
            &parsed.body,
            &parsed.source_ids,
            &related_ids,
            &parsed.citations,
        )?
    };

    write_rewrite_diagnostic(
        &sandbox_dir,
        &book_id,
        &chapter_id,
        &item_id,
        &target.provider,
        &target.model_id,
        &target.reasoning_effort,
        if first_validation_err.is_some() {
            "ok_after_retry"
        } else {
            "ok"
        },
        prompt_chars,
        window_source_count,
        first_validation_err.as_deref(),
        None,
        Some(&first_reply),
        second_reply_opt.as_deref(),
        first_diag.as_ref(),
        second_diag_opt.as_ref(),
    );

    Ok(RegenerateSummaryItemResult {
        item: updated_item,
        previous_item: ctx.item,
        provider: target.provider,
        model_id: target.model_id,
        reasoning_effort: target.reasoning_effort,
    })
}

pub fn cancel_summary_item_regenerate(
    ai: &AiRuntimeState,
    book_id: &str,
    chapter_id: &str,
    item_id: &str,
) {
    let key = make_rewrite_key(book_id, chapter_id, item_id);
    if let Ok(active) = ai.active_rewrites.lock() {
        if let Some(tx) = active.get(&key) {
            let _ = tx.send(true);
        }
    }
}
