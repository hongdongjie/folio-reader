use crate::ai::AiRuntimeState;
use crate::contracts::{
    BookFigure, Chapter, CitationPeekPayload, EnsureIndexResult, SearchHit, SourceBlock,
    SourceBlockOrder, SummaryCitation, SummaryItem,
};
use crate::db::{
    ensure_book_figures_indexed_state, escape_like_pattern, load_book_figures, now_iso,
    replace_book_figures_tx, replace_book_index_tx, DbState,
};
use crate::epub::{parse_epub_bytes, strip_folio_epub_urls_for_search};
use rusqlite::{params, OptionalExtension, Row};
use std::collections::{HashMap, HashSet};
use tauri::State;

const SEARCH_LIMIT_PER_SCOPE: i64 = 80;

fn map_source_block_row(row: &Row<'_>) -> rusqlite::Result<SourceBlock> {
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
}

pub fn book_chapters_list_impl(state: &DbState, book_id: &str) -> Result<Vec<Chapter>, String> {
    let conn = state.lock_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT
                c.id, c.book_id, c.spine_index, c.spine_href, c.title,
                c.depth, c.from_toc, c.block_count,
                (
                    c.summarized_at IS NOT NULL
                    OR EXISTS(
                        SELECT 1 FROM summary_items si
                        WHERE si.book_id = c.book_id AND si.chapter_id = c.id
                    )
                ) AS summarized
             FROM chapters c
             WHERE c.book_id = ?1
             ORDER BY
                c.spine_index ASC,
                COALESCE(
                    (SELECT MIN(sb.block_index * 100000 + sb.sentence_index)
                     FROM source_blocks sb
                     WHERE sb.book_id = c.book_id AND sb.chapter_id = c.id),
                    0
                ) ASC,
                c.rowid ASC",
        )
        .map_err(|e| format!("查询章节列表失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], |row| {
            let from_toc_int: i64 = row.get(6)?;
            let summarized_int: i64 = row.get(8)?;
            Ok(Chapter {
                id: row.get(0)?,
                book_id: row.get(1)?,
                spine_index: row.get(2)?,
                spine_href: row.get(3)?,
                title: row.get(4)?,
                depth: row.get(5)?,
                from_toc: from_toc_int != 0,
                block_count: row.get(7)?,
                summarized: summarized_int != 0,
            })
        })
        .map_err(|e| format!("读取章节列表失败: {e}"))?;

    let mut chapters = Vec::new();
    for r in rows {
        chapters.push(r.map_err(|e| format!("解析章节记录失败: {e}"))?);
    }
    Ok(chapters)
}

pub fn book_ensure_index_impl(
    state: &DbState,
    book_id: &str,
    force: bool,
) -> Result<EnsureIndexResult, String> {
    let (file_hash, epub_rel) = {
        let conn = state.lock_conn()?;
        let meta: Option<(String, String, Option<String>)> = conn
            .query_row(
                "SELECT file_hash, epub_path, indexed_at FROM books WHERE id = ?1",
                params![book_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| format!("查询书籍索引状态失败: {e}"))?;
        let Some((file_hash, epub_rel, indexed_at)) = meta else {
            return Err(format!("找不到指定书籍: {book_id}"));
        };

        if !force {
            let block_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM source_blocks WHERE book_id = ?1",
                    params![book_id],
                    |row| row.get(0),
                )
                .map_err(|e| format!("统计原文索引块失败: {e}"))?;
            let chapter_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM chapters WHERE book_id = ?1",
                    params![book_id],
                    |row| row.get(0),
                )
                .map_err(|e| format!("统计章节数量失败: {e}"))?;

            if indexed_at.is_some() && block_count > 0 && chapter_count > 0 {
                return Ok(EnsureIndexResult {
                    block_count: block_count as usize,
                    chapter_count: chapter_count as usize,
                });
            }
        }
        (file_hash, epub_rel)
    };

    let epub_abs = state.resolve_data_subpath(&epub_rel)?;
    let epub_bytes =
        std::fs::read(&epub_abs).map_err(|e| format!("读取 EPUB 文件建立索引失败: {e}"))?;
    let parsed = parse_epub_bytes(&epub_bytes, book_id, &file_hash)?;
    let now = now_iso();

    {
        let mut conn = state.lock_conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启索引事务失败: {e}"))?;

        let old_chapter_ids: Vec<String> = if force {
            let mut stmt = tx
                .prepare("SELECT id FROM chapters WHERE book_id = ?1 ORDER BY spine_index ASC, rowid ASC")
                .map_err(|e| format!("读取旧章节列表失败: {e}"))?;
            let rows = stmt
                .query_map(params![book_id], |row| row.get::<_, String>(0))
                .map_err(|e| format!("查询旧章节列表失败: {e}"))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("解析旧章节列表失败: {e}"))?
        } else {
            Vec::new()
        };

        replace_book_index_tx(&tx, book_id, &parsed.chapters, &parsed.source_blocks, &now)?;
        replace_book_figures_tx(&tx, book_id, &parsed.figures, &now)?;

        if force {
            let new_chapter_ids: Vec<&str> = parsed.chapters.iter().map(|c| c.id.as_str()).collect();
            let old_refs: Vec<&str> = old_chapter_ids.iter().map(String::as_str).collect();
            if old_refs != new_chapter_ids {
                tx.execute(
                    "UPDATE summary_tasks
                     SET status = 'outdated', updated_at = ?1
                     WHERE book_id = ?2 AND status IN ('pending', 'failed', 'interrupted')",
                    params![now, book_id],
                )
                .map_err(|e| format!("更新过期总结任务状态失败: {e}"))?;
            }
        }

        tx.commit().map_err(|e| format!("提交索引事务失败: {e}"))?;
    }

    Ok(EnsureIndexResult {
        block_count: parsed.source_blocks.len(),
        chapter_count: parsed.chapters.len(),
    })
}

const DEFAULT_CITATION_PEEK_RADIUS: usize = 25;
const MAX_CITATION_PEEK_RADIUS: usize = 120;
const MAX_PARAGRAPH_BOUNDARY_EXTENSION: usize = 12;
const MAX_TABLE_ROW_EXTENSION: usize = 80;
const MAX_TABLE_HEADER_BLOCKS: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq)]
struct TableXPathRef<'a> {
    table_xpath: &'a str,
    row_xpath: &'a str,
    in_thead: bool,
    is_th: bool,
}

fn xpath_segment_tag(seg: &str) -> &str {
    match seg.find('[') {
        Some(idx) => &seg[..idx],
        None => seg,
    }
}

/// Parse the innermost `/table[...]/(thead|tbody|tfoot)?/tr[...]/(th|td)[...]` coordinates
/// from a `SourceBlock.xpath`.
fn parse_table_xpath(xpath: &str) -> Option<TableXPathRef<'_>> {
    let mut segments: Vec<(&str, usize)> = Vec::new();
    let mut offset = 0usize;
    for raw in xpath.split('/') {
        let end = offset + raw.len();
        if !raw.is_empty() {
            segments.push((raw, end));
        }
        offset = end + 1;
    }

    let table_pos = segments
        .iter()
        .rposition(|(seg, _)| xpath_segment_tag(seg).eq_ignore_ascii_case("table"))?;
    let table_xpath = &xpath[..segments[table_pos].1];

    let mut cursor = table_pos + 1;
    let mut in_thead = false;
    if let Some((seg, _)) = segments.get(cursor) {
        let tag = xpath_segment_tag(seg);
        if tag.eq_ignore_ascii_case("thead") {
            in_thead = true;
            cursor += 1;
        } else if tag.eq_ignore_ascii_case("tbody") || tag.eq_ignore_ascii_case("tfoot") {
            cursor += 1;
        }
    }

    let (tr_seg, tr_end) = *segments.get(cursor)?;
    if !xpath_segment_tag(tr_seg).eq_ignore_ascii_case("tr") {
        return None;
    }
    let row_xpath = &xpath[..tr_end];

    let (cell_seg, _) = *segments.get(cursor + 1)?;
    let cell_tag = xpath_segment_tag(cell_seg);
    let is_th = if cell_tag.eq_ignore_ascii_case("th") {
        true
    } else if cell_tag.eq_ignore_ascii_case("td") {
        false
    } else {
        return None;
    };

    Some(TableXPathRef {
        table_xpath,
        row_xpath,
        in_thead,
        is_th,
    })
}

fn select_surrounding_blocks_span(
    chapter_blocks: &[SourceBlock],
    start_pos: usize,
    end_pos: usize,
    radius: usize,
) -> (Vec<SourceBlock>, std::ops::Range<usize>) {
    let len = chapter_blocks.len();
    if len == 0 || start_pos >= len {
        return (Vec::new(), 0..0);
    }
    let clamped_end = end_pos.min(len - 1).max(start_pos);

    let mut start = start_pos.saturating_sub(radius);
    let mut end = (clamped_end + radius + 1).min(len);

    // Keep a generous, balanced reading window even near chapter start/end,
    // and avoid slicing edge paragraphs or table rows mid-unit when radius is non-trivial.
    if radius >= 3 {
        let span_len = clamped_end - start_pos + 1;
        let desired = span_len.saturating_add(radius.saturating_mul(2)).min(len);
        if end - start < desired {
            if start == 0 {
                end = (start + desired).min(len);
            } else if end == len {
                start = end.saturating_sub(desired);
            }
        }

        let start_block_idx = chapter_blocks[start].block_index;
        let mut extended_left = 0;
        while start > 0
            && extended_left < MAX_PARAGRAPH_BOUNDARY_EXTENSION
            && chapter_blocks[start - 1].block_index == start_block_idx
        {
            start -= 1;
            extended_left += 1;
        }

        let end_block_idx = chapter_blocks[end - 1].block_index;
        let mut extended_right = 0;
        while end < len
            && extended_right < MAX_PARAGRAPH_BOUNDARY_EXTENSION
            && chapter_blocks[end].block_index == end_block_idx
        {
            end += 1;
            extended_right += 1;
        }

        // Complete edge table rows so wide tables never render half-sliced rows.
        if let Some(start_tbl) = parse_table_xpath(&chapter_blocks[start].xpath) {
            let spine = chapter_blocks[start].chapter_index;
            let row_xp = start_tbl.row_xpath.to_string();
            let mut row_ext_left = 0;
            while start > 0
                && row_ext_left < MAX_TABLE_ROW_EXTENSION
                && chapter_blocks[start - 1].chapter_index == spine
                && parse_table_xpath(&chapter_blocks[start - 1].xpath)
                    .is_some_and(|t| t.row_xpath == row_xp)
            {
                start -= 1;
                row_ext_left += 1;
            }
        }

        if let Some(end_tbl) = parse_table_xpath(&chapter_blocks[end - 1].xpath) {
            let spine = chapter_blocks[end - 1].chapter_index;
            let row_xp = end_tbl.row_xpath.to_string();
            let mut row_ext_right = 0;
            while end < len
                && row_ext_right < MAX_TABLE_ROW_EXTENSION
                && chapter_blocks[end].chapter_index == spine
                && parse_table_xpath(&chapter_blocks[end].xpath)
                    .is_some_and(|t| t.row_xpath == row_xp)
            {
                end += 1;
                row_ext_right += 1;
            }
        }

        // If the window begins deep inside a table whose header row(s) were sliced off above `start`,
        // prepend the table's header blocks so the frontend always has column labels.
        if start > 0 {
            if let Some(start_tbl) = parse_table_xpath(&chapter_blocks[start].xpath) {
                let spine = chapter_blocks[start].chapter_index;
                let table_xp = start_tbl.table_xpath;
                let mut thead_indices: Vec<usize> = Vec::new();
                let mut first_row_xpath: Option<&str> = None;
                let mut first_row_indices: Vec<usize> = Vec::new();
                let mut first_row_all_th = true;

                for (idx, blk) in chapter_blocks[..start].iter().enumerate() {
                    if blk.chapter_index != spine {
                        continue;
                    }
                    let Some(info) = parse_table_xpath(&blk.xpath) else {
                        continue;
                    };
                    if info.table_xpath != table_xp {
                        continue;
                    }
                    if info.in_thead {
                        if thead_indices.len() < MAX_TABLE_HEADER_BLOCKS {
                            thead_indices.push(idx);
                        }
                    } else if thead_indices.is_empty() {
                        match first_row_xpath {
                            None => {
                                first_row_xpath = Some(info.row_xpath);
                                first_row_all_th = info.is_th;
                                if first_row_indices.len() < MAX_TABLE_HEADER_BLOCKS {
                                    first_row_indices.push(idx);
                                }
                            }
                            Some(first_rx) if info.row_xpath == first_rx => {
                                if !info.is_th {
                                    first_row_all_th = false;
                                }
                                if first_row_indices.len() < MAX_TABLE_HEADER_BLOCKS {
                                    first_row_indices.push(idx);
                                }
                            }
                            Some(_) => {}
                        }
                    }
                }

                let has_thead_in_window = chapter_blocks[start..end].iter().any(|blk| {
                    blk.chapter_index == spine
                        && parse_table_xpath(&blk.xpath)
                            .is_some_and(|t| t.table_xpath == table_xp && t.in_thead)
                });

                let header_indices = if !thead_indices.is_empty() {
                    thead_indices
                } else if !has_thead_in_window && first_row_all_th && !first_row_indices.is_empty()
                {
                    first_row_indices
                } else {
                    Vec::new()
                };

                if !header_indices.is_empty() {
                    let mut combined = Vec::with_capacity(header_indices.len() + (end - start));
                    for idx in header_indices {
                        combined.push(chapter_blocks[idx].clone());
                    }
                    combined.extend_from_slice(&chapter_blocks[start..end]);
                    return (combined, start..end);
                }
            }
        }
    }

    (chapter_blocks[start..end].to_vec(), start..end)
}

pub fn book_figures_list_impl(
    state: &DbState,
    book_id: &str,
    chapter_id: Option<&str>,
) -> Result<Vec<BookFigure>, String> {
    ensure_book_figures_indexed_state(state, book_id)?;
    let conn = state.lock_conn()?;
    load_book_figures(&conn, book_id, chapter_id)
}

pub fn book_source_order_impl(
    state: &DbState,
    book_id: &str,
    source_ids: Option<&[String]>,
) -> Result<HashMap<String, SourceBlockOrder>, String> {
    let conn = state.lock_conn()?;

    let mut wanted: HashSet<String> = HashSet::new();
    match source_ids {
        Some(list) => {
            for raw in list {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    wanted.insert(trimmed.to_string());
                }
            }
        }
        None => {
            let mut s_stmt = conn
                .prepare(
                    "SELECT source_ids_json, citations_json
                     FROM summary_items
                     WHERE book_id = ?1",
                )
                .map_err(|e| format!("查询摘要引用列表失败: {e}"))?;
            let s_rows = s_stmt
                .query_map(params![book_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| format!("读取摘要引用列表失败: {e}"))?;
            for r in s_rows {
                let (sids_raw, cits_raw) =
                    r.map_err(|e| format!("解析摘要引用记录失败: {e}"))?;
                if let Ok(sids) = serde_json::from_str::<Vec<String>>(&sids_raw) {
                    for sid in sids {
                        let trimmed = sid.trim();
                        if !trimmed.is_empty() {
                            wanted.insert(trimmed.to_string());
                        }
                    }
                }
                if let Ok(cits) = serde_json::from_str::<Vec<SummaryCitation>>(&cits_raw) {
                    for cit in cits {
                        for sid in cit.source_ids {
                            let trimmed = sid.trim();
                            if !trimmed.is_empty() {
                                wanted.insert(trimmed.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    if wanted.is_empty() {
        return Ok(HashMap::new());
    }

    let mut stmt = conn
        .prepare(
            "SELECT id, chapter_id
             FROM source_blocks
             WHERE book_id = ?1
             ORDER BY chapter_index ASC, block_index ASC, sentence_index ASC, occurrence ASC",
        )
        .map_err(|e| format!("查询原文顺序失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| format!("读取原文顺序失败: {e}"))?;

    let mut per_chapter_seq: HashMap<String, i64> = HashMap::new();
    let mut out: HashMap<String, SourceBlockOrder> = HashMap::with_capacity(wanted.len());

    for r in rows {
        let (id, chapter_id) = r.map_err(|e| format!("解析原文顺序记录失败: {e}"))?;
        let seq = per_chapter_seq.entry(chapter_id.clone()).or_insert(0);
        let order_index = *seq;
        *seq += 1;
        if wanted.contains(&id) {
            out.insert(
                id,
                SourceBlockOrder {
                    chapter_id,
                    order_index,
                },
            );
            if out.len() == wanted.len() {
                break;
            }
        }
    }

    Ok(out)
}

pub fn book_peek_citation_impl(
    state: &DbState,
    book_id: &str,
    source_id: &str,
    radius: Option<usize>,
) -> Result<CitationPeekPayload, String> {
    book_peek_citation_span_impl(state, book_id, source_id, None, radius)
}

pub fn book_peek_citation_span_impl(
    state: &DbState,
    book_id: &str,
    source_id: &str,
    source_ids: Option<&[String]>,
    radius: Option<usize>,
) -> Result<CitationPeekPayload, String> {
    let r = radius
        .unwrap_or(DEFAULT_CITATION_PEEK_RADIUS)
        .min(MAX_CITATION_PEEK_RADIUS);
    let _ = ensure_book_figures_indexed_state(state, book_id);
    let conn = state.lock_conn()?;

    let target: SourceBlock = conn
        .query_row(
            "SELECT id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index,
                    occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
             FROM source_blocks
             WHERE book_id = ?1 AND id = ?2",
            params![book_id, source_id],
            map_source_block_row,
        )
        .optional()
        .map_err(|e| format!("查询原文引用失败: {e}"))?
        .ok_or_else(|| format!("找不到对应的原文引用片段: {source_id}"))?;

    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index,
                    occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
             FROM source_blocks
             WHERE book_id = ?1 AND chapter_id = ?2
             ORDER BY chapter_index ASC, block_index ASC, sentence_index ASC, occurrence ASC",
        )
        .map_err(|e| format!("查询引用上下文失败: {e}"))?;

    let chapter_blocks: Vec<SourceBlock> = stmt
        .query_map(params![book_id, target.chapter_id], map_source_block_row)
        .map_err(|e| format!("读取引用上下文失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析引用上下文失败: {e}"))?;

    let mut span_start: Option<usize> = chapter_blocks.iter().position(|b| b.id == target.id);
    let mut span_end: Option<usize> = span_start;
    if let Some(ids) = source_ids {
        let id_set: HashSet<&str> = ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if !id_set.is_empty() {
            for (idx, blk) in chapter_blocks.iter().enumerate() {
                if id_set.contains(blk.id.as_str()) {
                    span_start = Some(span_start.map_or(idx, |s| s.min(idx)));
                    span_end = Some(span_end.map_or(idx, |e| e.max(idx)));
                }
            }
        }
    }

    let (primary_block, surrounding_blocks, figure_anchor_slice) =
        if let (Some(s_pos), Some(e_pos)) = (span_start, span_end) {
            let (blocks, range) =
                select_surrounding_blocks_span(&chapter_blocks, s_pos, e_pos, r);
            (
                chapter_blocks[s_pos].clone(),
                blocks,
                &chapter_blocks[range],
            )
        } else {
            (
                target.clone(),
                vec![target.clone()],
                std::slice::from_ref(&target),
            )
        };

    let chapter_figures =
        load_book_figures(&conn, book_id, Some(&primary_block.chapter_id)).unwrap_or_default();
    let surrounding_figures =
        select_surrounding_figures(figure_anchor_slice, &chapter_blocks, &chapter_figures);

    let chapter_title = if !primary_block.logical_chapter_title.trim().is_empty() {
        primary_block.logical_chapter_title.clone()
    } else if !primary_block.chapter_title.trim().is_empty() {
        primary_block.chapter_title.clone()
    } else {
        conn.query_row(
            "SELECT title FROM chapters WHERE book_id = ?1 AND id = ?2",
            params![book_id, primary_block.chapter_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("第 {} 节", primary_block.chapter_index + 1))
    };

    Ok(CitationPeekPayload {
        source_block: primary_block,
        surrounding_blocks,
        surrounding_figures,
        chapter_title,
    })
}

fn select_surrounding_figures(
    surrounding_blocks: &[SourceBlock],
    chapter_blocks: &[SourceBlock],
    chapter_figures: &[BookFigure],
) -> Vec<BookFigure> {
    if surrounding_blocks.is_empty() || chapter_figures.is_empty() {
        return Vec::new();
    }
    let mut spine_ranges: HashMap<i64, (i64, i64)> = HashMap::new();
    for b in surrounding_blocks {
        spine_ranges
            .entry(b.chapter_index)
            .and_modify(|(min_b, max_b)| {
                if b.block_index < *min_b {
                    *min_b = b.block_index;
                }
                if b.block_index > *max_b {
                    *max_b = b.block_index;
                }
            })
            .or_insert((b.block_index, b.block_index));
    }
    let mut first_block_per_spine: HashMap<i64, i64> = HashMap::new();
    for b in chapter_blocks {
        first_block_per_spine
            .entry(b.chapter_index)
            .and_modify(|min_b| {
                if b.block_index < *min_b {
                    *min_b = b.block_index;
                }
            })
            .or_insert(b.block_index);
    }

    chapter_figures
        .iter()
        .filter(|fig| {
            let Some(&(min_b, max_b)) = spine_ranges.get(&fig.spine_index) else {
                return false;
            };
            if fig.after_block_index < 0 {
                first_block_per_spine
                    .get(&fig.spine_index)
                    .is_some_and(|&first_b| min_b <= first_b)
            } else {
                fig.after_block_index >= min_b && fig.after_block_index <= max_b
            }
        })
        .cloned()
        .collect()
}

pub fn book_search_impl(
    state: &DbState,
    book_id: &str,
    query: &str,
    scope: &str,
) -> Result<Vec<SearchHit>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if !matches!(scope, "summary" | "source" | "all") {
        return Err(format!("不支持的检索范围: {scope}"));
    }

    let conn = state.lock_conn()?;
    let use_fts = trimmed.chars().count() >= 3;
    let fts_match = format!("\"{}\"", trimmed.replace('"', "\"\""));
    let like_pattern = format!("%{}%", escape_like_pattern(&trimmed.to_lowercase()));

    let mut hits = Vec::new();

    if scope == "summary" || scope == "all" {
        let summary_hits = if use_fts {
            search_summaries_fts(&conn, book_id, &fts_match, trimmed)
                .or_else(|_| search_summaries_like(&conn, book_id, &like_pattern, trimmed))?
        } else {
            search_summaries_like(&conn, book_id, &like_pattern, trimmed)?
        };
        hits.extend(summary_hits);
    }

    if scope == "source" || scope == "all" {
        let source_hits = if use_fts {
            search_sources_fts(&conn, book_id, &fts_match, trimmed)
                .or_else(|_| search_sources_like(&conn, book_id, &like_pattern, trimmed))?
        } else {
            search_sources_like(&conn, book_id, &like_pattern, trimmed)?
        };
        hits.extend(source_hits);
    }

    Ok(hits)
}

fn search_summaries_fts(
    conn: &rusqlite::Connection,
    book_id: &str,
    fts_match: &str,
    raw_query: &str,
) -> Result<Vec<SearchHit>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT si.book_id, si.chapter_id, si.item_id, si.title, si.body, si.topic_label
             FROM summary_items_fts f
             JOIN summary_items si
               ON si.book_id = f.book_id AND si.chapter_id = f.chapter_id AND si.item_id = f.item_id
             WHERE f.book_id = ?1 AND summary_items_fts MATCH ?2
             LIMIT ?3",
        )
        .map_err(|e| format!("FTS 检索总结失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id, fts_match, SEARCH_LIMIT_PER_SCOPE], |row| {
            let book_id: String = row.get(0)?;
            let chapter_id: String = row.get(1)?;
            let item_id: String = row.get(2)?;
            let title: String = row.get(3)?;
            let body: String = row.get(4)?;
            let topic_label: String = row.get(5)?;
            let snippet = build_summary_snippet(&title, &body, &topic_label, raw_query);
            Ok(SearchHit {
                kind: "summary".to_string(),
                book_id,
                chapter_id,
                item_id: Some(item_id),
                source_id: None,
                title,
                snippet,
            })
        })
        .map_err(|e| format!("读取总结 FTS 检索结果失败: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析总结检索结果失败: {e}"))
}

fn search_summaries_like(
    conn: &rusqlite::Connection,
    book_id: &str,
    like_pattern: &str,
    raw_query: &str,
) -> Result<Vec<SearchHit>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT si.book_id, si.chapter_id, si.item_id, si.title, si.body, si.topic_label
             FROM summary_items si
             LEFT JOIN chapters c ON c.book_id = si.book_id AND c.id = si.chapter_id
             WHERE si.book_id = ?1
               AND (
                 LOWER(si.title) LIKE ?2 ESCAPE '\\'
                 OR LOWER(si.body) LIKE ?2 ESCAPE '\\'
                 OR LOWER(si.topic_label) LIKE ?2 ESCAPE '\\'
               )
             ORDER BY COALESCE(c.spine_index, 999999) ASC, c.rowid ASC, si.sort_order ASC
             LIMIT ?3",
        )
        .map_err(|e| format!("短词检索总结失败: {e}"))?;

    let rows = stmt
        .query_map(
            params![book_id, like_pattern, SEARCH_LIMIT_PER_SCOPE],
            |row| {
                let book_id: String = row.get(0)?;
                let chapter_id: String = row.get(1)?;
                let item_id: String = row.get(2)?;
                let title: String = row.get(3)?;
                let body: String = row.get(4)?;
                let topic_label: String = row.get(5)?;
                let snippet = build_summary_snippet(&title, &body, &topic_label, raw_query);
                Ok(SearchHit {
                    kind: "summary".to_string(),
                    book_id,
                    chapter_id,
                    item_id: Some(item_id),
                    source_id: None,
                    title,
                    snippet,
                })
            },
        )
        .map_err(|e| format!("读取短词总结结果失败: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析短词总结结果失败: {e}"))
}

fn search_sources_fts(
    conn: &rusqlite::Connection,
    book_id: &str,
    fts_match: &str,
    raw_query: &str,
) -> Result<Vec<SearchHit>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT sb.book_id, sb.chapter_id, sb.id, sb.logical_chapter_title, sb.chapter_title, sb.chapter_index, sb.text_quote
             FROM source_blocks_fts f
             JOIN source_blocks sb ON sb.book_id = f.book_id AND sb.id = f.source_id
             WHERE f.book_id = ?1 AND source_blocks_fts MATCH ?2
             LIMIT ?3",
        )
        .map_err(|e| format!("FTS 检索原文失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id, fts_match, SEARCH_LIMIT_PER_SCOPE], |row| {
            let book_id: String = row.get(0)?;
            let chapter_id: String = row.get(1)?;
            let source_id: String = row.get(2)?;
            let logical_title: String = row.get(3)?;
            let ch_title: String = row.get(4)?;
            let ch_idx: i64 = row.get(5)?;
            let text_quote: String = row.get(6)?;
            let title = pick_chapter_title(&logical_title, &ch_title, ch_idx);
            let snippet = build_snippet(&text_quote, raw_query, 44);
            Ok(SearchHit {
                kind: "source".to_string(),
                book_id,
                chapter_id,
                item_id: None,
                source_id: Some(source_id),
                title,
                snippet,
            })
        })
        .map_err(|e| format!("读取原文 FTS 检索结果失败: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析原文检索结果失败: {e}"))
}

fn search_sources_like(
    conn: &rusqlite::Connection,
    book_id: &str,
    like_pattern: &str,
    raw_query: &str,
) -> Result<Vec<SearchHit>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT book_id, chapter_id, id, logical_chapter_title, chapter_title, chapter_index, text_quote
             FROM source_blocks
             WHERE book_id = ?1 AND LOWER(text_quote) LIKE ?2 ESCAPE '\\'
             ORDER BY chapter_index ASC, block_index ASC, sentence_index ASC
             LIMIT ?3",
        )
        .map_err(|e| format!("短词检索原文失败: {e}"))?;

    let rows = stmt
        .query_map(
            params![book_id, like_pattern, SEARCH_LIMIT_PER_SCOPE],
            |row| {
                let book_id: String = row.get(0)?;
                let chapter_id: String = row.get(1)?;
                let source_id: String = row.get(2)?;
                let logical_title: String = row.get(3)?;
                let ch_title: String = row.get(4)?;
                let ch_idx: i64 = row.get(5)?;
                let text_quote: String = row.get(6)?;
                let title = pick_chapter_title(&logical_title, &ch_title, ch_idx);
                let snippet = build_snippet(&text_quote, raw_query, 44);
                Ok(SearchHit {
                    kind: "source".to_string(),
                    book_id,
                    chapter_id,
                    item_id: None,
                    source_id: Some(source_id),
                    title,
                    snippet,
                })
            },
        )
        .map_err(|e| format!("读取短词原文结果失败: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析短词原文结果失败: {e}"))
}

fn pick_chapter_title(logical: &str, fallback: &str, chapter_index: i64) -> String {
    if !logical.trim().is_empty() {
        logical.trim().to_string()
    } else if !fallback.trim().is_empty() {
        fallback.trim().to_string()
    } else {
        format!("第 {} 节", chapter_index + 1)
    }
}

fn build_summary_snippet(title: &str, body: &str, topic_label: &str, query: &str) -> String {
    let clean_body = strip_folio_epub_urls_for_search(body);
    let q_low = query.to_lowercase();
    if clean_body.to_lowercase().contains(&q_low) {
        build_snippet(&clean_body, query, 44)
    } else if title.to_lowercase().contains(&q_low) {
        build_snippet(title, query, 44)
    } else if topic_label.to_lowercase().contains(&q_low) {
        format!("【{topic_label}】 {}", build_snippet(&clean_body, query, 36))
    } else {
        build_snippet(&clean_body, query, 44)
    }
}

/// Build a Unicode-safe contextual snippet around the first case-insensitive occurrence of `query`.
fn build_snippet(text: &str, query: &str, radius_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    let query_chars: Vec<char> = query.to_lowercase().chars().collect();
    let lower_chars: Vec<char> = chars
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();

    let match_pos = if !query_chars.is_empty() && query_chars.len() <= lower_chars.len() {
        (0..=lower_chars.len() - query_chars.len())
            .find(|&i| lower_chars[i..i + query_chars.len()] == query_chars[..])
    } else {
        None
    };

    let (start, end) = match match_pos {
        Some(pos) => (
            pos.saturating_sub(radius_chars),
            (pos + query_chars.len() + radius_chars).min(chars.len()),
        ),
        None => (0, (radius_chars * 2).min(chars.len())),
    };

    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    for &c in &chars[start..end] {
        out.push(if c == '\n' || c == '\r' { ' ' } else { c });
    }
    if end < chars.len() {
        out.push('…');
    }
    out
}

pub fn summary_items_list_impl(
    state: &DbState,
    book_id: &str,
) -> Result<Vec<SummaryItem>, String> {
    let conn = state.lock_conn()?;

    // Count non-empty card-bound chat sessions per (chapter_id, card_item_id),
    // keeping a fallback map for legacy sessions without a chapter_id.
    let mut chat_counts_by_chapter: HashMap<(String, String), i64> = HashMap::new();
    let mut legacy_chat_counts: HashMap<String, i64> = HashMap::new();
    {
        let mut cstmt = conn
            .prepare(
                "SELECT COALESCE(NULLIF(TRIM(cs.chapter_id), ''), ''), cs.card_item_id, COUNT(DISTINCT cs.id)
                 FROM chat_sessions cs
                 INNER JOIN chat_messages cm ON cm.session_id = cs.id
                 WHERE cs.book_id = ?1 AND cs.card_item_id IS NOT NULL
                 GROUP BY COALESCE(NULLIF(TRIM(cs.chapter_id), ''), ''), cs.card_item_id",
            )
            .map_err(|e| format!("统计笔记对话计数失败: {e}"))?;
        let crows = cstmt
            .query_map(params![book_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(|e| format!("读取笔记对话计数失败: {e}"))?;
        for r in crows {
            let (ch_id, card_id, cnt) = r.map_err(|e| format!("解析笔记对话计数失败: {e}"))?;
            if ch_id.is_empty() {
                *legacy_chat_counts.entry(card_id).or_insert(0) += cnt;
            } else {
                chat_counts_by_chapter.insert((ch_id, card_id), cnt);
            }
        }
    }

    let mut stmt = conn
        .prepare(
            "SELECT
                si.item_id, si.book_id, si.chapter_id, si.task_id, si.sort_order,
                si.level, si.topic_label, si.title, si.body, si.parent_item_id,
                si.source_ids_json, si.related_ids_json, si.citations_json
             FROM summary_items si
             LEFT JOIN chapters c ON c.book_id = si.book_id AND c.id = si.chapter_id
             WHERE si.book_id = ?1
             ORDER BY
                COALESCE(c.spine_index, 999999) ASC,
                COALESCE(
                    (SELECT MIN(sb.block_index * 100000 + sb.sentence_index)
                     FROM source_blocks sb
                     WHERE sb.book_id = si.book_id AND sb.chapter_id = si.chapter_id),
                    0
                ) ASC,
                COALESCE(c.rowid, 999999) ASC,
                si.sort_order ASC",
        )
        .map_err(|e| format!("查询总结列表失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], |row| {
            let item_id: String = row.get(0)?;
            let chapter_id: String = row.get(2)?;
            let level_i64: i64 = row.get(5)?;
            let source_ids_raw: String = row.get(10)?;
            let related_ids_raw: String = row.get(11)?;
            let citations_raw: String = row.get(12)?;

            let source_ids: Vec<String> = serde_json::from_str(&source_ids_raw).unwrap_or_default();
            let related_item_ids: Vec<String> =
                serde_json::from_str(&related_ids_raw).unwrap_or_default();
            let citations: Vec<SummaryCitation> =
                serde_json::from_str(&citations_raw).unwrap_or_default();
            let scoped_cnt = chat_counts_by_chapter
                .get(&(chapter_id.clone(), item_id.clone()))
                .copied()
                .unwrap_or(0);
            let legacy_cnt = legacy_chat_counts.get(&item_id).copied().unwrap_or(0);
            let chat_count = Some(scoped_cnt + legacy_cnt);

            Ok(SummaryItem {
                id: item_id,
                book_id: row.get(1)?,
                chapter_id,
                task_id: row.get(3)?,
                sort_order: row.get(4)?,
                level: if level_i64 == 6 { 6 } else { 5 },
                topic_label: row.get(6)?,
                title: row.get(7)?,
                body: row.get(8)?,
                parent_item_id: row.get(9)?,
                source_ids,
                related_item_ids,
                citations,
                chat_count,
            })
        })
        .map_err(|e| format!("读取总结列表失败: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析总结条目失败: {e}"))
}

#[tauri::command]
pub fn book_chapters_list(
    state: State<'_, DbState>,
    book_id: String,
) -> Result<Vec<Chapter>, String> {
    book_chapters_list_impl(&state, &book_id)
}

#[tauri::command]
pub fn book_ensure_index(
    state: State<'_, DbState>,
    ai: State<'_, AiRuntimeState>,
    book_id: String,
    force: Option<bool>,
) -> Result<EnsureIndexResult, String> {
    let force_reindex = force.unwrap_or(false);
    if force_reindex {
        let active = ai
            .active_dispatches
            .lock()
            .map_err(|_| "AI 运行态锁异常".to_string())?;
        if active.values().any(|entry| entry.book_id == book_id) {
            return Err("当前书籍正在生成总结，请先停止或等待完成后再重新解析目录".into());
        }
    }
    book_ensure_index_impl(&state, &book_id, force_reindex)
}

#[tauri::command]
pub fn book_figures_list(
    state: State<'_, DbState>,
    book_id: String,
    chapter_id: Option<String>,
) -> Result<Vec<BookFigure>, String> {
    book_figures_list_impl(&state, &book_id, chapter_id.as_deref())
}

#[tauri::command]
pub fn book_source_order(
    state: State<'_, DbState>,
    book_id: String,
    source_ids: Option<Vec<String>>,
) -> Result<HashMap<String, SourceBlockOrder>, String> {
    book_source_order_impl(&state, &book_id, source_ids.as_deref())
}

#[tauri::command]
pub fn book_peek_citation(
    state: State<'_, DbState>,
    book_id: String,
    source_id: String,
    source_ids: Option<Vec<String>>,
    radius: Option<usize>,
) -> Result<CitationPeekPayload, String> {
    book_peek_citation_span_impl(&state, &book_id, &source_id, source_ids.as_deref(), radius)
}

#[tauri::command]
pub fn book_search(
    state: State<'_, DbState>,
    book_id: String,
    query: String,
    scope: String,
) -> Result<Vec<SearchHit>, String> {
    book_search_impl(&state, &book_id, &query, &scope)
}

#[tauri::command]
pub fn summary_items_list(
    state: State<'_, DbState>,
    book_id: String,
) -> Result<Vec<SummaryItem>, String> {
    summary_items_list_impl(&state, &book_id)
}
