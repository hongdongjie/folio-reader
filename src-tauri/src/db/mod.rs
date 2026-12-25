pub mod books;
pub mod highlights;
pub mod index_search;
pub mod settings;

use crate::contracts::{BookFigure, Chapter, SourceBlock, SummaryBatch, SummaryItem};
use crate::epub::{
    align_figures_to_chapter_map, parse_epub_bytes, strip_folio_epub_urls_for_search,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

const INIT_SQL: &str = include_str!("../../migrations/0001_init.sql");

pub struct DbState {
    pub conn: Mutex<Connection>,
    pub data_dir: PathBuf,
}

impl DbState {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        let data_dir = db_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        std::fs::create_dir_all(&data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
        let conn = Connection::open(db_path).map_err(|e| format!("打开数据库失败: {e}"))?;
        conn.execute_batch("PRAGMA busy_timeout = 5000;")
            .map_err(|e| format!("配置数据库超时失败: {e}"))?;
        conn.execute_batch(INIT_SQL)
            .map_err(|e| format!("初始化数据库结构失败: {e}"))?;
        ensure_books_schema(&conn)?;
        ensure_chapters_schema(&conn)?;
        ensure_chat_messages_schema(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
            data_dir,
        })
    }

    pub fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.conn.lock().map_err(|_| "数据库锁异常".to_string())
    }

    /// Safely resolve a relative path under `self.data_dir`, rejecting path traversal.
    pub fn resolve_data_subpath(&self, rel: &str) -> Result<PathBuf, String> {
        resolve_safe_subpath(&self.data_dir, rel)
    }
}

/// Safely resolve a relative path under `base_dir`, rejecting path traversal.
pub fn resolve_safe_subpath(base_dir: &Path, rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("无效的相对文件路径".into());
    }
    let normalized = trimmed.replace('\\', "/");
    let candidate = Path::new(&normalized);
    if candidate.is_absolute() {
        return Err(format!("不允许绝对路径: {rel}"));
    }
    let mut clean = PathBuf::new();
    for comp in candidate.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("拒绝非法路径穿越: {rel}"));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(format!("无效的相对文件路径: {rel}"));
    }
    Ok(base_dir.join(clean))
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339()
}

fn ensure_books_schema(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(books)")
        .map_err(|e| format!("检查 books 表结构失败: {e}"))?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("读取 books 列信息失败: {e}"))?;
    let mut has_completed = false;
    let mut has_figures_indexed_at = false;
    let mut has_source_format = false;
    for col in columns {
        let name = col.map_err(|e| format!("解析 books 列名失败: {e}"))?;
        if name == "completed" {
            has_completed = true;
        } else if name == "figures_indexed_at" {
            has_figures_indexed_at = true;
        } else if name == "source_format" {
            has_source_format = true;
        }
    }
    if !has_completed {
        conn.execute(
            "ALTER TABLE books ADD COLUMN completed INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| format!("升级 books.completed 字段失败: {e}"))?;
    }
    if !has_figures_indexed_at {
        conn.execute("ALTER TABLE books ADD COLUMN figures_indexed_at TEXT", [])
            .map_err(|e| format!("升级 books.figures_indexed_at 字段失败: {e}"))?;
    }
    if !has_source_format {
        conn.execute(
            "ALTER TABLE books ADD COLUMN source_format TEXT NOT NULL DEFAULT 'epub'",
            [],
        )
        .map_err(|e| format!("升级 books.source_format 字段失败: {e}"))?;
    }
    Ok(())
}

fn ensure_chapters_schema(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(chapters)")
        .map_err(|e| format!("检查 chapters 表结构失败: {e}"))?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("读取 chapters 列信息失败: {e}"))?;
    let mut has_summarized_at = false;
    for col in columns {
        let name = col.map_err(|e| format!("解析 chapters 列名失败: {e}"))?;
        if name == "summarized_at" {
            has_summarized_at = true;
            break;
        }
    }
    if !has_summarized_at {
        conn.execute("ALTER TABLE chapters ADD COLUMN summarized_at TEXT", [])
            .map_err(|e| format!("升级 chapters.summarized_at 字段失败: {e}"))?;
        backfill_chapter_summarized_at(conn)?;
    }
    Ok(())
}

/// Incrementally upgrades legacy `chat_messages` tables that predate quick-ask attachments.
fn ensure_chat_messages_schema(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(chat_messages)")
        .map_err(|e| format!("检查 chat_messages 表结构失败: {e}"))?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("读取 chat_messages 列信息失败: {e}"))?;
    let mut has_attachments_json = false;
    for col in columns {
        let name = col.map_err(|e| format!("解析 chat_messages 列名失败: {e}"))?;
        if name == "attachments_json" {
            has_attachments_json = true;
            break;
        }
    }
    if !has_attachments_json {
        conn.execute(
            "ALTER TABLE chat_messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )
        .map_err(|e| format!("升级 chat_messages.attachments_json 字段失败: {e}"))?;
    }
    Ok(())
}

/// One-time backfill for legacy databases upgraded with `chapters.summarized_at`:
/// marks chapters that either already have committed `summary_items` OR had all of
/// their batches reach `ready` in a non-outdated `summary_tasks` record (including
/// heading-only chapters where the AI legitimately returned `{"items": []}`).
fn backfill_chapter_summarized_at(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "UPDATE chapters
         SET summarized_at = (
             SELECT MAX(si.updated_at)
             FROM summary_items si
             WHERE si.book_id = chapters.book_id AND si.chapter_id = chapters.id
         )
         WHERE summarized_at IS NULL
           AND EXISTS(
               SELECT 1 FROM summary_items si
               WHERE si.book_id = chapters.book_id AND si.chapter_id = chapters.id
           )",
        [],
    )
    .map_err(|e| format!("回填已有卡片章节总结时间失败: {e}"))?;

    let mut task_rows: Vec<(String, String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT book_id, batches_json, updated_at
                 FROM summary_tasks
                 WHERE status != 'outdated'
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| format!("读取历史总结任务失败: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("查询历史总结任务失败: {e}"))?;
        for row in rows {
            task_rows.push(row.map_err(|e| format!("解析历史总结任务失败: {e}"))?);
        }
    }

    let mut update_stmt = conn
        .prepare(
            "UPDATE chapters
             SET summarized_at = COALESCE(summarized_at, ?1)
             WHERE book_id = ?2 AND id = ?3",
        )
        .map_err(|e| format!("预编译章节总结状态回填语句失败: {e}"))?;

    for (book_id, batches_json, updated_at) in task_rows {
        let Ok(batches) = serde_json::from_str::<Vec<SummaryBatch>>(&batches_json) else {
            continue;
        };
        let mut counts_by_chapter: HashMap<&str, (usize, usize)> = HashMap::new();
        for batch in &batches {
            let entry = counts_by_chapter
                .entry(batch.chapter_id.as_str())
                .or_insert((0, 0));
            entry.0 += 1;
            if batch.status == "ready" {
                entry.1 += 1;
            }
        }
        for (chapter_id, (total, ready)) in counts_by_chapter {
            if total > 0 && ready == total {
                update_stmt
                    .execute(params![updated_at, book_id, chapter_id])
                    .map_err(|e| format!("回填历史已完成章节状态失败: {e}"))?;
            }
        }
    }

    Ok(())
}

/// Escape SQLite `LIKE` wildcards (`%`, `_`, `\`) for use with `ESCAPE '\'`.
pub fn escape_like_pattern(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

/// Atomically replace a book's chapters, source blocks, and `source_blocks_fts` rows inside a transaction.
pub fn replace_book_index_tx(
    tx: &Transaction<'_>,
    book_id: &str,
    chapters: &[Chapter],
    blocks: &[SourceBlock],
    indexed_at: &str,
) -> Result<(), String> {
    let mut existing_summarized_at: HashMap<String, String> = HashMap::new();
    {
        let mut prev_stmt = tx
            .prepare(
                "SELECT id, summarized_at FROM chapters
                 WHERE book_id = ?1 AND summarized_at IS NOT NULL",
            )
            .map_err(|e| format!("读取已有章节总结状态失败: {e}"))?;
        let prev_rows = prev_stmt
            .query_map(params![book_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("查询已有章节总结状态失败: {e}"))?;
        for row in prev_rows {
            let (cid, ts) = row.map_err(|e| format!("解析已有章节总结状态失败: {e}"))?;
            existing_summarized_at.insert(cid, ts);
        }
    }

    tx.execute("DELETE FROM source_blocks_fts WHERE book_id = ?1", params![book_id])
        .map_err(|e| format!("清理原文 FTS 索引失败: {e}"))?;
    tx.execute("DELETE FROM source_blocks WHERE book_id = ?1", params![book_id])
        .map_err(|e| format!("清理原文块失败: {e}"))?;
    tx.execute("DELETE FROM chapters WHERE book_id = ?1", params![book_id])
        .map_err(|e| format!("清理章节目录失败: {e}"))?;

    {
        let mut ch_stmt = tx
            .prepare(
                "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count, summarized_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )
            .map_err(|e| format!("准备写入章节语句失败: {e}"))?;
        for ch in chapters {
            let preserved_summarized_at = existing_summarized_at.get(&ch.id).map(String::as_str);
            ch_stmt
                .execute(params![
                    ch.id,
                    book_id,
                    ch.spine_index,
                    ch.spine_href,
                    ch.title,
                    ch.depth,
                    if ch.from_toc { 1i64 } else { 0i64 },
                    ch.block_count,
                    preserved_summarized_at,
                ])
                .map_err(|e| format!("写入章节失败: {e}"))?;
        }
    }

    {
        let mut sb_stmt = tx
            .prepare(
                "INSERT INTO source_blocks (
                    id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index,
                    occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            )
            .map_err(|e| format!("准备写入原文块语句失败: {e}"))?;
        let mut fts_stmt = tx
            .prepare(
                "INSERT INTO source_blocks_fts (book_id, source_id, chapter_id, text_quote)
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| format!("准备写入原文 FTS 语句失败: {e}"))?;

        for sb in blocks {
            sb_stmt
                .execute(params![
                    sb.id,
                    book_id,
                    sb.book_hash,
                    sb.chapter_id,
                    sb.chapter_index,
                    sb.chapter_title,
                    sb.logical_chapter_title,
                    sb.spine_href,
                    sb.block_index,
                    sb.sentence_index,
                    sb.occurrence,
                    sb.xpath,
                    sb.text_quote,
                    sb.text_hash,
                    sb.cfi_start,
                    sb.cfi_end,
                ])
                .map_err(|e| format!("写入原文块失败: {e}"))?;
            fts_stmt
                .execute(params![book_id, sb.id, sb.chapter_id, sb.text_quote])
                .map_err(|e| format!("写入原文 FTS 失败: {e}"))?;
        }
    }

    tx.execute(
        "UPDATE books SET indexed_at = ?1, updated_at = ?2 WHERE id = ?3",
        params![indexed_at, indexed_at, book_id],
    )
    .map_err(|e| format!("更新书籍索引时间失败: {e}"))?;

    Ok(())
}

fn map_book_figure_row(row: &Row<'_>) -> rusqlite::Result<BookFigure> {
    let w: Option<i64> = row.get(8)?;
    let h: Option<i64> = row.get(9)?;
    Ok(BookFigure {
        id: row.get(0)?,
        book_id: row.get(1)?,
        chapter_id: row.get(2)?,
        spine_index: row.get(3)?,
        after_block_index: row.get(4)?,
        order_in_gap: row.get(5)?,
        zip_path: row.get(6)?,
        mime_type: row.get(7)?,
        width: w.and_then(|v| u32::try_from(v).ok()),
        height: h.and_then(|v| u32::try_from(v).ok()),
        alt: row.get(10)?,
        caption: row.get(11)?,
    })
}

/// Atomically replace a book's `book_figures` rows inside an existing transaction without touching
/// `chapters` or `source_blocks`.
pub fn replace_book_figures_tx(
    tx: &Transaction<'_>,
    book_id: &str,
    figures: &[BookFigure],
    indexed_at: &str,
) -> Result<(), String> {
    tx.execute("DELETE FROM book_figures WHERE book_id = ?1", params![book_id])
        .map_err(|e| format!("清理旧书籍插图索引失败: {e}"))?;

    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO book_figures (
                    id, book_id, chapter_id, spine_index, after_block_index, order_in_gap,
                    zip_path, mime_type, width, height, alt, caption
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            )
            .map_err(|e| format!("准备写入书籍插图索引语句失败: {e}"))?;
        for fig in figures {
            stmt.execute(params![
                fig.id,
                book_id,
                fig.chapter_id,
                fig.spine_index,
                fig.after_block_index,
                fig.order_in_gap,
                fig.zip_path,
                fig.mime_type,
                fig.width.map(i64::from),
                fig.height.map(i64::from),
                fig.alt,
                fig.caption,
            ])
            .map_err(|e| format!("写入书籍插图索引失败: {e}"))?;
        }
    }

    tx.execute(
        "UPDATE books SET figures_indexed_at = ?1 WHERE id = ?2",
        params![indexed_at, book_id],
    )
    .map_err(|e| format!("更新书籍插图索引时间失败: {e}"))?;

    Ok(())
}

fn load_db_block_chapter_map(
    conn: &Connection,
    book_id: &str,
) -> Result<Vec<(i64, i64, String)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT chapter_index, block_index, MIN(chapter_id)
             FROM source_blocks
             WHERE book_id = ?1
             GROUP BY chapter_index, block_index
             ORDER BY chapter_index ASC, block_index ASC",
        )
        .map_err(|e| format!("读取章节块映射失败: {e}"))?;
    let rows = stmt
        .query_map(params![book_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| format!("查询章节块映射失败: {e}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析章节块映射失败: {e}"))
}

/// Lazily backfill `book_figures` for an existing book whose `figures_indexed_at` is NULL.
/// Never modifies `chapters` or `source_blocks`.
pub fn ensure_book_figures_indexed(
    conn: &mut Connection,
    data_dir: &Path,
    book_id: &str,
) -> Result<(), String> {
    let meta: Option<(String, String, Option<String>)> = conn
        .query_row(
            "SELECT file_hash, epub_path, figures_indexed_at FROM books WHERE id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("查询书籍插图索引状态失败: {e}"))?;

    let Some((file_hash, epub_rel, figures_indexed_at)) = meta else {
        return Ok(());
    };
    if figures_indexed_at.is_some() {
        return Ok(());
    }

    let Ok(epub_abs) = resolve_safe_subpath(data_dir, &epub_rel) else {
        return Ok(());
    };
    let Ok(epub_bytes) = std::fs::read(&epub_abs) else {
        return Ok(());
    };
    if epub_bytes.is_empty() {
        return Ok(());
    }

    let Ok(parsed) = parse_epub_bytes(&epub_bytes, book_id, &file_hash) else {
        return Ok(());
    };
    let db_block_map = load_db_block_chapter_map(conn, book_id)?;
    let aligned = align_figures_to_chapter_map(parsed.figures, &db_block_map);
    let now = now_iso();

    let tx = conn
        .transaction()
        .map_err(|e| format!("开启插图回填事务失败: {e}"))?;
    replace_book_figures_tx(&tx, book_id, &aligned, &now)?;
    tx.commit()
        .map_err(|e| format!("提交插图回填事务失败: {e}"))?;
    Ok(())
}

/// Lock-friendly variant of `ensure_book_figures_indexed` for `DbState`: reads & parses the EPUB
/// file outside the SQLite mutex lock.
pub fn ensure_book_figures_indexed_state(state: &DbState, book_id: &str) -> Result<(), String> {
    let (file_hash, epub_rel) = {
        let conn = state.lock_conn()?;
        let meta: Option<(String, String, Option<String>)> = conn
            .query_row(
                "SELECT file_hash, epub_path, figures_indexed_at FROM books WHERE id = ?1",
                params![book_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| format!("查询书籍插图索引状态失败: {e}"))?;
        let Some((file_hash, epub_rel, figures_indexed_at)) = meta else {
            return Ok(());
        };
        if figures_indexed_at.is_some() {
            return Ok(());
        }
        (file_hash, epub_rel)
    };

    let Ok(epub_abs) = state.resolve_data_subpath(&epub_rel) else {
        return Ok(());
    };
    let Ok(epub_bytes) = std::fs::read(&epub_abs) else {
        return Ok(());
    };
    if epub_bytes.is_empty() {
        return Ok(());
    }

    let Ok(parsed) = parse_epub_bytes(&epub_bytes, book_id, &file_hash) else {
        return Ok(());
    };

    let mut conn = state.lock_conn()?;
    // Re-check inside lock to avoid duplicate work under concurrent requests
    let already: Option<String> = conn
        .query_row(
            "SELECT figures_indexed_at FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("复核书籍插图索引状态失败: {e}"))?
        .flatten();
    if already.is_some() {
        return Ok(());
    }

    let db_block_map = load_db_block_chapter_map(&conn, book_id)?;
    let aligned = align_figures_to_chapter_map(parsed.figures, &db_block_map);
    let now = now_iso();

    let tx = conn
        .transaction()
        .map_err(|e| format!("开启插图回填事务失败: {e}"))?;
    replace_book_figures_tx(&tx, book_id, &aligned, &now)?;
    tx.commit()
        .map_err(|e| format!("提交插图回填事务失败: {e}"))?;
    Ok(())
}

/// Load indexed `BookFigure` rows for a book (optionally restricted to one logical chapter).
pub fn load_book_figures(
    conn: &Connection,
    book_id: &str,
    chapter_id: Option<&str>,
) -> Result<Vec<BookFigure>, String> {
    if let Some(cid) = chapter_id {
        let mut stmt = conn
            .prepare(
                "SELECT id, book_id, chapter_id, spine_index, after_block_index, order_in_gap,
                        zip_path, mime_type, width, height, alt, caption
                 FROM book_figures
                 WHERE book_id = ?1 AND chapter_id = ?2
                 ORDER BY spine_index ASC, after_block_index ASC, order_in_gap ASC",
            )
            .map_err(|e| format!("查询章节插图失败: {e}"))?;
        let rows = stmt
            .query_map(params![book_id, cid], map_book_figure_row)
            .map_err(|e| format!("读取章节插图失败: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析章节插图失败: {e}"))
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, book_id, chapter_id, spine_index, after_block_index, order_in_gap,
                        zip_path, mime_type, width, height, alt, caption
                 FROM book_figures
                 WHERE book_id = ?1
                 ORDER BY spine_index ASC, after_block_index ASC, order_in_gap ASC",
            )
            .map_err(|e| format!("查询书籍插图失败: {e}"))?;
        let rows = stmt
            .query_map(params![book_id], map_book_figure_row)
            .map_err(|e| format!("读取书籍插图失败: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析书籍插图失败: {e}"))
    }
}

/// Atomically replace committed summary items for `(book_id, chapter_id)` and keep `summary_items_fts` in sync.
pub fn replace_chapter_summary_items_tx(
    tx: &Transaction<'_>,
    book_id: &str,
    chapter_id: &str,
    items: &[SummaryItem],
    updated_at: &str,
) -> Result<(), String> {
    tx.execute(
        "DELETE FROM summary_items_fts WHERE book_id = ?1 AND chapter_id = ?2",
        params![book_id, chapter_id],
    )
    .map_err(|e| format!("清理总结 FTS 索引失败: {e}"))?;
    tx.execute(
        "DELETE FROM summary_items WHERE book_id = ?1 AND chapter_id = ?2",
        params![book_id, chapter_id],
    )
    .map_err(|e| format!("清理旧章节总结失败: {e}"))?;

    let mut item_stmt = tx
        .prepare(
            "INSERT INTO summary_items (
                book_id, chapter_id, item_id, task_id, sort_order, level,
                topic_label, title, body, parent_item_id,
                source_ids_json, related_ids_json, citations_json, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        )
        .map_err(|e| format!("准备写入总结语句失败: {e}"))?;
    let mut fts_stmt = tx
        .prepare(
            "INSERT INTO summary_items_fts (book_id, chapter_id, item_id, title, body, topic_label)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )
        .map_err(|e| format!("准备写入总结 FTS 语句失败: {e}"))?;

    for (idx, item) in items.iter().enumerate() {
        let level = if item.level == 6 { 6i64 } else { 5i64 };
        let source_ids_json = serde_json::to_string(&item.source_ids)
            .map_err(|e| format!("序列化 sourceIds 失败: {e}"))?;
        let related_ids_json = serde_json::to_string(&item.related_item_ids)
            .map_err(|e| format!("序列化 relatedItemIds 失败: {e}"))?;
        let citations_json = serde_json::to_string(&item.citations)
            .map_err(|e| format!("序列化 citations 失败: {e}"))?;
        let sort_order = if item.sort_order > 0 || idx == 0 {
            item.sort_order
        } else {
            idx as i64
        };

        item_stmt
            .execute(params![
                book_id,
                chapter_id,
                item.id,
                item.task_id,
                sort_order,
                level,
                item.topic_label,
                item.title,
                item.body,
                item.parent_item_id,
                source_ids_json,
                related_ids_json,
                citations_json,
                updated_at,
            ])
            .map_err(|e| format!("写入总结条目失败: {e}"))?;

        let fts_body = strip_folio_epub_urls_for_search(&item.body);
        fts_stmt
            .execute(params![
                book_id,
                chapter_id,
                item.id,
                item.title,
                fts_body,
                item.topic_label,
            ])
            .map_err(|e| format!("写入总结 FTS 失败: {e}"))?;
    }

    tx.execute(
        "UPDATE chapters SET summarized_at = ?1 WHERE book_id = ?2 AND id = ?3",
        params![updated_at, book_id, chapter_id],
    )
    .map_err(|e| format!("更新章节总结状态失败: {e}"))?;

    Ok(())
}

// Re-export all Tauri commands at `crate::db::*` for clean handler wiring in `src-tauri/src/lib.rs`.
pub use books::{
    books_delete, books_get, books_import_epub, books_import_file, books_list,
    books_read_cover_data_url, books_read_epub_bytes, books_read_epub_image_data_url,
    books_update_meta,
};
pub use highlights::{highlights_create, highlights_delete, highlights_list};
pub use index_search::{
    book_chapters_list, book_ensure_index, book_figures_list, book_peek_citation, book_search,
    book_source_order, summary_items_list,
};
pub use settings::{db_settings_get_typography, settings_set_typography};

#[cfg(test)]
mod tests;
