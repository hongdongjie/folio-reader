use crate::ai::markdown_summary::parse_and_validate_markdown_summary_with_figures;
use crate::contracts::{BookFigure, SourceBlock, SummaryBatchItem, SummaryCitation};
use crate::epub::strip_folio_epub_urls_for_search;
use rusqlite::{params, Connection};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const REQUIRED_FIELDS: [&str; 9] = [
    "id",
    "title",
    "body",
    "level",
    "topicLabel",
    "parentItemId",
    "sourceIds",
    "relatedItemIds",
    "citations",
];

#[derive(Debug, Clone)]
pub struct SummaryValidationResult {
    pub ok: bool,
    pub items: Vec<SummaryBatchItem>,
    pub error: Option<String>,
}

impl SummaryValidationResult {
    fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            items: Vec::new(),
            error: Some(msg.into()),
        }
    }
}

/// Strictly validates summary output JSON against Folio's citation contract
/// (1:1 Rust port of `src/contracts/validation.ts`, plus parent/related integrity checks):
/// - top-level object with exact single key `items`
/// - exact 9 required fields per item, no missing or unknown fields
/// - non-empty `id`, `title`, `body`, `topicLabel`, `sourceIds`, `citations`
/// - `level` in `{5, 6}`
/// - unique `id`
/// - all `sourceIds` exist in `known_source_ids`
/// - every `citation` has exact keys `after` and `sourceIds`
/// - every `citation.after` uniquely occurs once in `body` with no duplicate end offsets
/// - all `citation.sourceIds` are non-empty subset of the item's `sourceIds`
/// - `parentItemId` (if present) links a level-6 item to an existing level-5 item
/// - every `relatedItemIds` entry references an existing item in this payload
pub fn validate_summary_payload(
    raw_json: &str,
    known_source_ids: &HashSet<String>,
) -> SummaryValidationResult {
    let cleaned = raw_json.trim_start_matches('\u{FEFF}');
    let parsed: Value = match serde_json::from_str(cleaned) {
        Ok(v) => v,
        Err(_) => return SummaryValidationResult::err("结果不是合法 JSON 对象"),
    };

    let Some(root_obj) = parsed.as_object() else {
        return SummaryValidationResult::err("顶层必须且仅包含 items 数组");
    };
    if root_obj.len() != 1 {
        return SummaryValidationResult::err("顶层必须且仅包含 items 数组");
    }
    let Some(raw_items) = root_obj.get("items").and_then(Value::as_array) else {
        return SummaryValidationResult::err("顶层必须且仅包含 items 数组");
    };

    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut level_by_id: HashMap<String, u8> = HashMap::new();
    let mut validated: Vec<SummaryBatchItem> = Vec::with_capacity(raw_items.len());

    for (i, entry) in raw_items.iter().enumerate() {
        let Some(obj) = entry.as_object() else {
            return SummaryValidationResult::err(format!("第 {} 条卡片不是对象", i + 1));
        };

        for field in REQUIRED_FIELDS {
            if !obj.contains_key(field) {
                return SummaryValidationResult::err(format!("卡片 #{} 缺少字段 {}", i + 1, field));
            }
        }
        for key in obj.keys() {
            if !REQUIRED_FIELDS.contains(&key.as_str()) {
                return SummaryValidationResult::err(format!(
                    "卡片 #{} 包含未知字段 {}",
                    i + 1,
                    key
                ));
            }
        }

        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let body = obj
            .get("body")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let topic_label = obj
            .get("topicLabel")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");

        if id.is_empty() || title.is_empty() || body.is_empty() || topic_label.is_empty() {
            return SummaryValidationResult::err(format!(
                "卡片 #{} 的 id/title/body/topicLabel 不能为空",
                i + 1
            ));
        }

        if !seen_ids.insert(id.to_string()) {
            return SummaryValidationResult::err(format!("存在重复卡片 id：{}", id));
        }

        let level = match obj.get("level") {
            Some(Value::Number(n)) => match n.as_u64() {
                Some(5) => 5u8,
                Some(6) => 6u8,
                _ => {
                    return SummaryValidationResult::err(format!(
                        "卡片 {} 的 level 必须为 5 或 6",
                        id
                    ));
                }
            },
            _ => {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 level 必须为 5 或 6",
                    id
                ));
            }
        };
        level_by_id.insert(id.to_string(), level);

        let parent_item_id = match obj.get("parentItemId") {
            Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            }
            _ => {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 parentItemId 无效",
                    id
                ));
            }
        };

        let Some(raw_related) = obj.get("relatedItemIds").and_then(Value::as_array) else {
            return SummaryValidationResult::err(format!(
                "卡片 {} 的 relatedItemIds 必须为字符串数组",
                id
            ));
        };
        let mut related_item_ids: Vec<String> = Vec::with_capacity(raw_related.len());
        for rel in raw_related {
            let Some(s) = rel.as_str() else {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 relatedItemIds 必须为字符串数组",
                    id
                ));
            };
            related_item_ids.push(s.trim().to_string());
        }

        let Some(raw_sids) = obj.get("sourceIds").and_then(Value::as_array) else {
            return SummaryValidationResult::err(format!("卡片 {} 的 sourceIds 不能为空", id));
        };
        if raw_sids.is_empty() {
            return SummaryValidationResult::err(format!("卡片 {} 的 sourceIds 不能为空", id));
        }
        let mut source_ids: Vec<String> = Vec::new();
        for raw_sid in raw_sids {
            let Some(s) = raw_sid.as_str() else {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 包含未知 sourceId：{}",
                    id, raw_sid
                ));
            };
            let trimmed = s.trim();
            if trimmed.is_empty() || !known_source_ids.contains(trimmed) {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 包含未知 sourceId：{}",
                    id, s
                ));
            }
            if !source_ids.iter().any(|x| x == trimmed) {
                source_ids.push(trimmed.to_string());
            }
        }

        let Some(raw_citations) = obj.get("citations").and_then(Value::as_array) else {
            return SummaryValidationResult::err(format!("卡片 {} 的 citations 不能为空", id));
        };
        if raw_citations.is_empty() {
            return SummaryValidationResult::err(format!("卡片 {} 的 citations 不能为空", id));
        }

        let mut seen_ends: HashSet<usize> = HashSet::new();
        let mut citations: Vec<SummaryCitation> = Vec::with_capacity(raw_citations.len());

        for (c, raw_cit) in raw_citations.iter().enumerate() {
            let Some(cit_obj) = raw_cit.as_object() else {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}] 格式无效",
                    id, c
                ));
            };
            if cit_obj.len() != 2
                || !cit_obj.contains_key("after")
                || !cit_obj.contains_key("sourceIds")
            {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}] 格式无效",
                    id, c
                ));
            }
            let Some(after) = cit_obj.get("after").and_then(Value::as_str) else {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}] 格式无效",
                    id, c
                ));
            };
            if after.trim().is_empty() {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}] 格式无效",
                    id, c
                ));
            }
            let Some(cit_sids_raw) = cit_obj.get("sourceIds").and_then(Value::as_array) else {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}] 格式无效",
                    id, c
                ));
            };
            if cit_sids_raw.is_empty() {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}] 格式无效",
                    id, c
                ));
            }

            // `after` must uniquely occur once in `body`
            let Some(start) = body.find(after) else {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}].after 未唯一命中正文",
                    id, c
                ));
            };
            let next_byte = start
                + body[start..]
                    .chars()
                    .next()
                    .map(|ch| ch.len_utf8())
                    .unwrap_or(1);
            if next_byte <= body.len() && body[next_byte..].contains(after) {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}].after 未唯一命中正文",
                    id, c
                ));
            }
            let end = start + after.len();
            if !seen_ends.insert(end) {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 citations[{}] 锚点位置重复",
                    id, c
                ));
            }

            let mut cit_sids: Vec<String> = Vec::new();
            for raw_sid in cit_sids_raw {
                let Some(s) = raw_sid.as_str() else {
                    return SummaryValidationResult::err(format!(
                        "卡片 {} 的 citations[{}] 引用了卡片外的 sourceId",
                        id, c
                    ));
                };
                let trimmed = s.trim();
                if !source_ids.iter().any(|x| x == trimmed) {
                    return SummaryValidationResult::err(format!(
                        "卡片 {} 的 citations[{}] 引用了卡片外的 sourceId",
                        id, c
                    ));
                }
                if !cit_sids.iter().any(|x| x == trimmed) {
                    cit_sids.push(trimmed.to_string());
                }
            }

            citations.push(SummaryCitation {
                after: after.to_string(),
                source_ids: cit_sids,
            });
        }

        // Sort citations by end offset in body
        citations.sort_by_key(|cit| {
            body.find(&cit.after)
                .map(|pos| pos + cit.after.len())
                .unwrap_or(usize::MAX)
        });

        validated.push(SummaryBatchItem {
            id: id.to_string(),
            level,
            topic_label: topic_label.to_string(),
            title: title.to_string(),
            body: body.to_string(),
            parent_item_id,
            source_ids,
            related_item_ids,
            citations,
        });
    }

    // Second pass: verify parentItemId and relatedItemIds referential integrity
    for item in &validated {
        if let Some(ref pid) = item.parent_item_id {
            if pid == &item.id {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 parentItemId 不能指向自身",
                    item.id
                ));
            }
            match level_by_id.get(pid) {
                None => {
                    return SummaryValidationResult::err(format!(
                        "卡片 {} 的 parentItemId 指向不存在的卡片：{}",
                        item.id, pid
                    ));
                }
                Some(&parent_level) => {
                    if item.level != 6 || parent_level != 5 {
                        return SummaryValidationResult::err(format!(
                            "卡片 {} 的 parentItemId 只能将 6 级卡片关联到 5 级卡片",
                            item.id
                        ));
                    }
                }
            }
        }
        for rid in &item.related_item_ids {
            if !seen_ids.contains(rid) {
                return SummaryValidationResult::err(format!(
                    "卡片 {} 的 relatedItemIds 指向不存在的卡片：{}",
                    item.id, rid
                ));
            }
        }
    }

    SummaryValidationResult {
        ok: true,
        items: validated,
        error: None,
    }
}

/// Unified validator accepting either the native Markdown atomic-notes format (`result.md`
/// with `[sN]` citations) or the legacy strict JSON contract (`result.json`).
pub fn validate_summary_batch_output(
    raw: &str,
    batch_sources: &[&SourceBlock],
) -> SummaryValidationResult {
    validate_summary_batch_output_with_figures(raw, batch_sources, &[])
}

/// Unified validator that also validates and canonicalizes `![alt](imgN)` EPUB figure links
/// against the batch's ordered `BookFigure` list.
pub fn validate_summary_batch_output_with_figures(
    raw: &str,
    batch_sources: &[&SourceBlock],
    batch_figures: &[&BookFigure],
) -> SummaryValidationResult {
    let trimmed = raw.trim_start_matches('\u{FEFF}').trim_start();
    if trimmed.starts_with('{') {
        let known_set: HashSet<String> = batch_sources.iter().map(|s| s.id.clone()).collect();
        validate_summary_payload(raw, &known_set)
    } else {
        parse_and_validate_markdown_summary_with_figures(raw, batch_sources, batch_figures)
    }
}

/// Compacts consecutive citations within the same paragraph that share the exact same sourceIds set
/// (mirrors `compactSummaryCitations` in Koodo AI Reader).
pub fn compact_summary_citations(
    body: &str,
    citations: Vec<SummaryCitation>,
) -> Vec<SummaryCitation> {
    if citations.len() <= 1 {
        return citations;
    }
    let ends: Vec<usize> = citations
        .iter()
        .map(|c| body.find(&c.after).map(|p| p + c.after.len()).unwrap_or(0))
        .collect();

    let mut out = Vec::with_capacity(citations.len());
    for i in 0..citations.len() {
        let keep = if i + 1 >= citations.len() {
            true
        } else {
            let start = ends[i];
            let next_end = ends[i + 1];
            let crosses_para = if start <= next_end && next_end <= body.len() {
                body[start..next_end].contains('\n') || body[start..next_end].contains('\r')
            } else {
                true
            };
            if crosses_para {
                true
            } else {
                let curr = &citations[i].source_ids;
                let next = &citations[i + 1].source_ids;
                curr.len() != next.len() || curr.iter().any(|sid| !next.contains(sid))
            }
        };
        if keep {
            out.push(citations[i].clone());
        }
    }
    out
}

/// Prefixes item IDs with `<chapter_id>:<batch_id>:` (or `<batch_id>:` if `chapter_id` is empty)
/// to avoid cross-task and cross-chapter collisions while updating `parent_item_id` and
/// `related_item_ids` references consistently.
pub fn prefix_batch_items(
    chapter_id: &str,
    batch_id: &str,
    items: Vec<SummaryBatchItem>,
) -> Vec<SummaryBatchItem> {
    let clean_chapter = chapter_id.trim();
    let prefix = if clean_chapter.is_empty() {
        format!("{batch_id}:")
    } else {
        format!("{clean_chapter}:{batch_id}:")
    };
    let map_id = |id: &str| -> String {
        if id.starts_with(&prefix) {
            id.to_string()
        } else {
            format!("{prefix}{id}")
        }
    };

    items
        .into_iter()
        .map(|mut item| {
            item.citations = compact_summary_citations(&item.body, item.citations);
            item.id = map_id(&item.id);
            item.parent_item_id = item.parent_item_id.as_deref().map(map_id);
            item.related_item_ids = item
                .related_item_ids
                .iter()
                .map(|rid| map_id(rid))
                .collect();
            item
        })
        .collect()
}

/// Atomically commits a validated chapter's summary items into SQLite `summary_items`
/// and keeps `summary_items_fts` completely synchronized inside a single transaction.
pub fn commit_chapter_summary_items(
    conn: &mut Connection,
    book_id: &str,
    chapter_id: &str,
    task_id: &str,
    items: &[SummaryBatchItem],
) -> Result<(), String> {
    let now = chrono::Utc::now().to_rfc3339();
    let tx = conn
        .transaction()
        .map_err(|e| format!("开启摘要入库事务失败: {e}"))?;

    tx.execute(
        "DELETE FROM summary_items WHERE book_id = ?1 AND chapter_id = ?2",
        params![book_id, chapter_id],
    )
    .map_err(|e| format!("清理旧章节总结失败: {e}"))?;

    tx.execute(
        "DELETE FROM summary_items_fts WHERE book_id = ?1 AND chapter_id = ?2",
        params![book_id, chapter_id],
    )
    .map_err(|e| format!("清理旧章节总结 FTS5 索引失败: {e}"))?;

    {
        let mut insert_item = tx
            .prepare(
                "INSERT INTO summary_items (
                    book_id, chapter_id, item_id, task_id, sort_order, level,
                    topic_label, title, body, parent_item_id,
                    source_ids_json, related_ids_json, citations_json, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            )
            .map_err(|e| format!("预编译 summary_items 插入语句失败: {e}"))?;

        let mut insert_fts = tx
            .prepare(
                "INSERT INTO summary_items_fts (
                    book_id, chapter_id, item_id, title, body, topic_label
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(|e| format!("预编译 summary_items_fts 插入语句失败: {e}"))?;

        for (idx, item) in items.iter().enumerate() {
            let source_ids_json = serde_json::to_string(&item.source_ids)
                .map_err(|e| format!("序列化 sourceIds 失败: {e}"))?;
            let related_ids_json = serde_json::to_string(&item.related_item_ids)
                .map_err(|e| format!("序列化 relatedItemIds 失败: {e}"))?;
            let citations_json = serde_json::to_string(&item.citations)
                .map_err(|e| format!("序列化 citations 失败: {e}"))?;

            insert_item
                .execute(params![
                    book_id,
                    chapter_id,
                    item.id,
                    task_id,
                    idx as i64,
                    item.level as i64,
                    item.topic_label,
                    item.title,
                    item.body,
                    item.parent_item_id,
                    source_ids_json,
                    related_ids_json,
                    citations_json,
                    now,
                ])
                .map_err(|e| format!("写入总结卡片失败: {e}"))?;

            let fts_body = strip_folio_epub_urls_for_search(&item.body);
            insert_fts
                .execute(params![
                    book_id,
                    chapter_id,
                    item.id,
                    item.title,
                    fts_body,
                    item.topic_label,
                ])
                .map_err(|e| format!("写入总结 FTS5 索引失败: {e}"))?;
        }
    }

    tx.execute(
        "UPDATE chapters SET summarized_at = ?1 WHERE book_id = ?2 AND id = ?3",
        params![now, book_id, chapter_id],
    )
    .map_err(|e| format!("更新章节总结状态失败: {e}"))?;

    tx.execute(
        "UPDATE books SET updated_at = ?1 WHERE id = ?2",
        params![now, book_id],
    )
    .map_err(|e| format!("更新书籍时间戳失败: {e}"))?;

    tx.commit()
        .map_err(|e| format!("提交摘要入库事务失败: {e}"))?;
    Ok(())
}

/// Extracts the first top-level JSON object containing an `items` array from a free-form AI reply.
pub fn extract_json_items_object(text: &str) -> Option<String> {
    let mut depth = 0usize;
    let mut start = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut first: Option<String> = None;

    for (idx, ch) in text.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
        } else if ch == '{' {
            if depth == 0 {
                start = idx;
            }
            depth += 1;
        } else if depth > 0 && ch == '"' {
            in_string = true;
        } else if depth > 0 && ch == '}' {
            depth -= 1;
            if depth == 0 {
                let candidate = &text[start..=idx];
                if first.is_none() {
                    first = Some(candidate.to_string());
                }
                if let Ok(val) = serde_json::from_str::<Value>(candidate) {
                    if val.get("items").and_then(Value::as_array).is_some() {
                        return Some(candidate.to_string());
                    }
                }
            }
        }
    }

    first
}
