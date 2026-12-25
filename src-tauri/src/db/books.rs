use crate::contracts::{Book, SummaryReadingAnchor};
use crate::db::{
    escape_like_pattern, now_iso, replace_book_figures_tx, replace_book_index_tx, DbState,
};
use crate::epub::{
    compute_md5_hex, infer_image_ext_and_mime, parse_epub_bytes, zip_safe, MAX_FIGURE_BYTES,
};
use crate::markdown::{compile_markdown_file_to_epub, is_markdown_path};
use base64::Engine;
use rusqlite::{params, OptionalExtension, Row};
use std::path::Path;
use tauri::State;
use uuid::Uuid;
use zip::ZipArchive;

const BOOK_SELECT_COLUMNS: &str = "
    b.id, b.file_hash, b.title, b.author, b.publisher, b.language,
    b.cover_path, b.epub_path, b.source_format, b.group_name, b.completed, b.last_view,
    b.reading_progress, b.epub_cfi, b.summary_anchor,
    b.indexed_at, b.created_at, b.updated_at, b.last_opened_at,
    (SELECT COUNT(*) FROM chapters c WHERE c.book_id = b.id) AS total_chapters,
    CASE
        WHEN EXISTS(SELECT 1 FROM summary_items si WHERE si.book_id = b.id) THEN (
            SELECT COUNT(*) FROM (
                SELECT si.chapter_id AS cid FROM summary_items si WHERE si.book_id = b.id
                UNION
                SELECT c.id AS cid FROM chapters c WHERE c.book_id = b.id AND c.summarized_at IS NOT NULL
            )
        )
        ELSE 0
    END AS summarized_chapters,
    (SELECT COUNT(*) FROM summary_items si WHERE si.book_id = b.id) AS card_count
";

fn map_book_row(row: &Row<'_>) -> rusqlite::Result<Book> {
    let summary_anchor_raw: Option<String> = row.get(14)?;
    let summary_anchor = summary_anchor_raw
        .as_deref()
        .and_then(|raw| serde_json::from_str::<SummaryReadingAnchor>(raw).ok());
    let raw_format: String = row.get(8)?;
    let source_format = if raw_format.eq_ignore_ascii_case("markdown") {
        "markdown".to_string()
    } else {
        "epub".to_string()
    };

    Ok(Book {
        id: row.get(0)?,
        file_hash: row.get(1)?,
        title: row.get(2)?,
        author: row.get(3)?,
        publisher: row.get(4)?,
        language: row.get(5)?,
        cover_path: row.get(6)?,
        epub_path: row.get(7)?,
        source_format,
        group_name: row.get(9)?,
        completed: row.get::<_, i64>(10)? != 0,
        last_view: row.get(11)?,
        reading_progress: row.get(12)?,
        epub_cfi: row.get(13)?,
        summary_anchor,
        indexed_at: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
        last_opened_at: row.get(18)?,
        total_chapters: row.get(19)?,
        summarized_chapters: row.get(20)?,
        card_count: row.get(21)?,
    })
}

pub fn books_list_impl(
    state: &DbState,
    query: Option<String>,
    group_name: Option<String>,
) -> Result<Vec<Book>, String> {
    let conn = state.lock_conn()?;
    let query_filter = query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", escape_like_pattern(&s.to_lowercase())));
    let group_filter = group_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let group_filter_mode: i64 = match group_filter.as_deref() {
        Some(g) if g.eq_ignore_ascii_case("done") => 1,
        Some("默认") => 2,
        _ => 0,
    };

    let sql = format!(
        "SELECT {BOOK_SELECT_COLUMNS}
         FROM books b
         WHERE (
             ?1 IS NULL
             OR (?3 = 1 AND (b.completed = 1 OR LOWER(TRIM(b.group_name)) = 'done'))
             OR (?3 = 2 AND b.completed = 0 AND (TRIM(b.group_name) = '' OR TRIM(b.group_name) = '默认'))
             OR (?3 = 0 AND b.completed = 0 AND b.group_name = ?1)
         )
           AND (
             ?2 IS NULL
             OR LOWER(b.title) LIKE ?2 ESCAPE '\\'
             OR LOWER(b.author) LIKE ?2 ESCAPE '\\'
             OR LOWER(b.publisher) LIKE ?2 ESCAPE '\\'
           )
         ORDER BY COALESCE(b.last_opened_at, b.updated_at, b.created_at) DESC, b.created_at DESC"
    );

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询书架列表失败: {e}"))?;
    let rows = stmt
        .query_map(params![group_filter, query_filter, group_filter_mode], map_book_row)
        .map_err(|e| format!("读取书架列表失败: {e}"))?;

    let mut books = Vec::new();
    for r in rows {
        books.push(r.map_err(|e| format!("解析书籍记录失败: {e}"))?);
    }
    Ok(books)
}

pub fn books_get_impl(state: &DbState, book_id: &str) -> Result<Option<Book>, String> {
    let conn = state.lock_conn()?;
    let sql = format!("SELECT {BOOK_SELECT_COLUMNS} FROM books b WHERE b.id = ?1");
    conn.query_row(&sql, params![book_id], map_book_row)
        .optional()
        .map_err(|e| format!("读取书籍详情失败: {e}"))
}

#[derive(Debug, Clone)]
pub struct ImportedBookOutcome {
    pub book: Book,
    pub already_existed: bool,
}

fn import_compiled_epub_bytes_with_status_impl(
    state: &DbState,
    epub_bytes: Vec<u8>,
    fallback_title: &str,
    group_name: Option<String>,
    source_format: &str,
) -> Result<ImportedBookOutcome, String> {
    if epub_bytes.is_empty() {
        return Err("文件内容为空".into());
    }

    let file_hash = compute_md5_hex(&epub_bytes);
    let clean_group = match group_name.unwrap_or_default().trim() {
        g if g.eq_ignore_ascii_case("done") || g == "默认" => String::new(),
        g => g.to_string(),
    };
    let clean_format = if source_format.eq_ignore_ascii_case("markdown") {
        "markdown"
    } else {
        "epub"
    };

    // If an identical document (by compiled EPUB MD5) already exists, return it instead of creating a duplicate
    {
        let conn = state.lock_conn()?;
        let existing_id: Option<String> = conn
            .query_row(
                "SELECT id FROM books WHERE file_hash = ?1 LIMIT 1",
                params![file_hash],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("查重失败: {e}"))?;
        if let Some(book_id) = existing_id {
            if !clean_group.is_empty() {
                let now = now_iso();
                let _ = conn.execute(
                    "UPDATE books SET group_name = ?1, updated_at = ?2 WHERE id = ?3 AND group_name = ''",
                    params![clean_group, now, book_id],
                );
            }
            drop(conn);
            if let Some(book) = books_get_impl(state, &book_id)? {
                return Ok(ImportedBookOutcome {
                    book,
                    already_existed: true,
                });
            }
        }
    }

    let book_id = format!("book_{}", Uuid::new_v4().simple());
    let parsed = parse_epub_bytes(&epub_bytes, &book_id, &file_hash)?;

    let title = if parsed.metadata.title.trim().is_empty() {
        fallback_title.to_string()
    } else {
        parsed.metadata.title.trim().to_string()
    };

    let books_dir = state.data_dir.join("books");
    std::fs::create_dir_all(&books_dir).map_err(|e| format!("创建 books 目录失败: {e}"))?;
    let rel_epub_path = format!("books/{book_id}.epub");
    let abs_epub_path = state.data_dir.join(&rel_epub_path);
    std::fs::write(&abs_epub_path, &epub_bytes)
        .map_err(|e| format!("写入电子书至应用数据目录失败: {e}"))?;

    let mut rel_cover_path: Option<String> = None;
    let mut abs_cover_path: Option<std::path::PathBuf> = None;
    if let Some(ref cover) = parsed.cover {
        let covers_dir = state.data_dir.join("covers");
        if std::fs::create_dir_all(&covers_dir).is_ok() {
            let rel = format!("covers/{book_id}.{}", cover.extension);
            let abs = state.data_dir.join(&rel);
            if std::fs::write(&abs, &cover.bytes).is_ok() {
                rel_cover_path = Some(rel);
                abs_cover_path = Some(abs);
            }
        }
    }

    let now = now_iso();
    let db_result = (|| -> Result<(), String> {
        let mut conn = state.lock_conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启导入事务失败: {e}"))?;
        tx.execute(
            "INSERT INTO books (
                id, file_hash, title, author, publisher, language,
                cover_path, epub_path, source_format, group_name, last_view, reading_progress,
                epub_cfi, summary_anchor, indexed_at, created_at, updated_at, last_opened_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'auto', 0.0, NULL, NULL, ?11, ?12, ?13, NULL)",
            params![
                book_id,
                file_hash,
                title,
                parsed.metadata.author,
                parsed.metadata.publisher,
                parsed.metadata.language,
                rel_cover_path,
                rel_epub_path,
                clean_format,
                clean_group,
                now,
                now,
                now,
            ],
        )
        .map_err(|e| format!("写入书籍元数据失败: {e}"))?;

        replace_book_index_tx(&tx, &book_id, &parsed.chapters, &parsed.source_blocks, &now)?;
        replace_book_figures_tx(&tx, &book_id, &parsed.figures, &now)?;

        tx.commit().map_err(|e| format!("提交导入事务失败: {e}"))?;
        Ok(())
    })();

    if let Err(err) = db_result {
        let _ = std::fs::remove_file(&abs_epub_path);
        if let Some(cp) = abs_cover_path {
            let _ = std::fs::remove_file(cp);
        }
        return Err(err);
    }

    let book = books_get_impl(state, &book_id)?
        .ok_or_else(|| "导入完成但无法重新读取书籍记录".to_string())?;
    Ok(ImportedBookOutcome {
        book,
        already_existed: false,
    })
}

pub fn books_import_epub_with_status_impl(
    state: &DbState,
    file_path: &str,
    group_name: Option<String>,
) -> Result<ImportedBookOutcome, String> {
    let src_path = Path::new(file_path.trim());
    if !src_path.is_file() {
        return Err(format!("找不到要导入的 EPUB 文件: {file_path}"));
    }

    let epub_bytes =
        std::fs::read(src_path).map_err(|e| format!("读取 EPUB 文件失败 ({file_path}): {e}"))?;
    if epub_bytes.is_empty() {
        return Err("EPUB 文件为空".into());
    }

    let fallback_title = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("未命名书籍");

    import_compiled_epub_bytes_with_status_impl(
        state,
        epub_bytes,
        fallback_title,
        group_name,
        "epub",
    )
}

pub fn books_import_epub_impl(
    state: &DbState,
    file_path: &str,
    group_name: Option<String>,
) -> Result<Book, String> {
    books_import_epub_with_status_impl(state, file_path, group_name).map(|o| o.book)
}

pub fn books_import_markdown_with_status_impl(
    state: &DbState,
    file_path: &str,
    group_name: Option<String>,
) -> Result<ImportedBookOutcome, String> {
    let src_path = Path::new(file_path.trim());
    if !src_path.is_file() {
        return Err(format!("找不到要导入的 Markdown 文件: {file_path}"));
    }

    let compiled = compile_markdown_file_to_epub(src_path)?;
    let effective_group = group_name
        .filter(|g| !g.trim().is_empty())
        .or(compiled.group_name_hint);

    import_compiled_epub_bytes_with_status_impl(
        state,
        compiled.epub_bytes,
        &compiled.title,
        effective_group,
        "markdown",
    )
}

pub fn books_import_markdown_impl(
    state: &DbState,
    file_path: &str,
    group_name: Option<String>,
) -> Result<Book, String> {
    books_import_markdown_with_status_impl(state, file_path, group_name).map(|o| o.book)
}

pub fn books_import_file_with_status_impl(
    state: &DbState,
    file_path: &str,
    group_name: Option<String>,
) -> Result<ImportedBookOutcome, String> {
    let src_path = Path::new(file_path.trim());
    if is_markdown_path(src_path) {
        return books_import_markdown_with_status_impl(state, file_path, group_name);
    }
    let is_epub = src_path
        .extension()
        .and_then(|s| s.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("epub"))
        .unwrap_or(false);
    if is_epub {
        return books_import_epub_with_status_impl(state, file_path, group_name);
    }
    Err(format!("暂不支持该文件格式，仅支持 .epub、.md 或 .markdown: {file_path}"))
}

pub fn books_import_file_impl(
    state: &DbState,
    file_path: &str,
    group_name: Option<String>,
) -> Result<Book, String> {
    books_import_file_with_status_impl(state, file_path, group_name).map(|o| o.book)
}

pub fn books_update_meta_impl(
    state: &DbState,
    book_id: &str,
    group_name: Option<String>,
    completed: Option<bool>,
    last_view: Option<String>,
    reading_progress: Option<f64>,
    epub_cfi: Option<String>,
    summary_anchor: Option<SummaryReadingAnchor>,
) -> Result<Book, String> {
    if let Some(ref view) = last_view {
        if !matches!(view.as_str(), "auto" | "summary" | "epub") {
            return Err(format!("无效的视图模式: {view}"));
        }
    }
    let clamped_progress = match reading_progress {
        Some(p) => {
            if !p.is_finite() {
                return Err("阅读进度数值无效".into());
            }
            Some(p.clamp(0.0, 1.0))
        }
        None => None,
    };
    let anchor_json = match summary_anchor {
        Some(ref anchor) => {
            Some(serde_json::to_string(anchor).map_err(|e| format!("序列化阅读锚点失败: {e}"))?)
        }
        None => None,
    };

    let touch_opened = last_view.is_some()
        || clamped_progress.is_some()
        || epub_cfi.is_some()
        || anchor_json.is_some();
    let now = now_iso();
    let raw_group = group_name.map(|g| {
        let trimmed = g.trim();
        if trimmed == "默认" {
            String::new()
        } else {
            trimmed.to_string()
        }
    });
    let group_is_done = raw_group
        .as_deref()
        .is_some_and(|g| g.eq_ignore_ascii_case("done"));
    let effective_completed = if group_is_done && completed.is_none() {
        Some(true)
    } else {
        completed
    };
    let clean_group = if group_is_done { None } else { raw_group };
    let completed_int = effective_completed.map(|v| if v { 1i64 } else { 0i64 });

    {
        let conn = state.lock_conn()?;
        let affected = conn
            .execute(
                "UPDATE books
                 SET group_name       = CASE
                                            WHEN ?1 IS NOT NULL THEN ?1
                                            WHEN ?2 = 0 AND LOWER(TRIM(group_name)) = 'done' THEN ''
                                            ELSE group_name
                                        END,
                     completed        = COALESCE(?2, completed),
                     last_view        = COALESCE(?3, last_view),
                     reading_progress = COALESCE(?4, reading_progress),
                     epub_cfi         = COALESCE(?5, epub_cfi),
                     summary_anchor   = COALESCE(?6, summary_anchor),
                     updated_at       = ?7,
                     last_opened_at   = CASE WHEN ?8 THEN ?7 ELSE last_opened_at END
                 WHERE id = ?9",
                params![
                    clean_group,
                    completed_int,
                    last_view,
                    clamped_progress,
                    epub_cfi,
                    anchor_json,
                    now,
                    touch_opened,
                    book_id,
                ],
            )
            .map_err(|e| format!("更新书籍信息失败: {e}"))?;
        if affected == 0 {
            return Err(format!("找不到指定书籍: {book_id}"));
        }
    }

    books_get_impl(state, book_id)?.ok_or_else(|| format!("找不到指定书籍: {book_id}"))
}

pub fn books_delete_impl(state: &DbState, book_id: &str) -> Result<(), String> {
    let paths: Option<(String, Option<String>)> = {
        let conn = state.lock_conn()?;
        conn.query_row(
            "SELECT epub_path, cover_path FROM books WHERE id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("查询待删除书籍失败: {e}"))?
    };

    {
        let mut conn = state.lock_conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启删除事务失败: {e}"))?;
        tx.execute(
            "DELETE FROM source_blocks_fts WHERE book_id = ?1",
            params![book_id],
        )
        .map_err(|e| format!("删除原文 FTS 失败: {e}"))?;
        tx.execute(
            "DELETE FROM summary_items_fts WHERE book_id = ?1",
            params![book_id],
        )
        .map_err(|e| format!("删除总结 FTS 失败: {e}"))?;
        tx.execute("DELETE FROM books WHERE id = ?1", params![book_id])
            .map_err(|e| format!("删除书籍记录失败: {e}"))?;
        tx.commit().map_err(|e| format!("提交删除事务失败: {e}"))?;
    }

    if let Some((epub_rel, cover_rel)) = paths {
        if let Ok(epub_abs) = state.resolve_data_subpath(&epub_rel) {
            let _ = std::fs::remove_file(epub_abs);
        }
        if let Some(c_rel) = cover_rel {
            if let Ok(cover_abs) = state.resolve_data_subpath(&c_rel) {
                let _ = std::fs::remove_file(cover_abs);
            }
        }
    }

    Ok(())
}

pub fn books_read_epub_bytes_impl(state: &DbState, book_id: &str) -> Result<Vec<u8>, String> {
    let epub_rel: String = {
        let conn = state.lock_conn()?;
        conn.query_row(
            "SELECT epub_path FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("查询书籍路径失败: {e}"))?
        .ok_or_else(|| format!("找不到指定书籍: {book_id}"))?
    };

    let epub_abs = state.resolve_data_subpath(&epub_rel)?;
    std::fs::read(&epub_abs).map_err(|e| format!("读取本地 EPUB 文件失败: {e}"))
}

pub fn books_read_cover_data_url_impl(
    state: &DbState,
    book_id: &str,
) -> Result<Option<String>, String> {
    let cover_rel: Option<String> = {
        let conn = state.lock_conn()?;
        conn.query_row(
            "SELECT cover_path FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("查询书籍封面路径失败: {e}"))?
        .flatten()
    };

    let Some(rel) = cover_rel.filter(|s| !s.trim().is_empty()) else {
        return Ok(None);
    };

    let cover_abs = state.resolve_data_subpath(&rel)?;
    if !cover_abs.is_file() {
        return Ok(None);
    }

    let bytes = std::fs::read(&cover_abs).map_err(|e| format!("读取封面文件失败: {e}"))?;
    if bytes.is_empty() {
        return Ok(None);
    }

    let (_, mime) = infer_image_ext_and_mime("", &rel, &bytes);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Some(format!("data:{mime};base64,{b64}")))
}

pub fn books_read_epub_image_data_url_impl(
    state: &DbState,
    book_id: &str,
    zip_path: &str,
) -> Result<Option<String>, String> {
    let clean_zip_path = zip_safe::validate_zip_entry_name(zip_path)?;
    let epub_rel: String = {
        let conn = state.lock_conn()?;
        conn.query_row(
            "SELECT epub_path FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("查询书籍路径失败: {e}"))?
        .ok_or_else(|| format!("找不到指定书籍: {book_id}"))?
    };

    let epub_abs = state.resolve_data_subpath(&epub_rel)?;
    if !epub_abs.is_file() {
        return Ok(None);
    }

    let file = std::fs::File::open(&epub_abs)
        .map_err(|e| format!("打开本地 EPUB 文件失败: {e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("解析本地 EPUB 压缩包失败: {e}"))?;
    let bytes = match zip_safe::read_zip_entry_bytes(&mut archive, &clean_zip_path, MAX_FIGURE_BYTES)
    {
        Ok(b) if !b.is_empty() => b,
        _ => return Ok(None),
    };

    let (_, mime) = infer_image_ext_and_mime("", &clean_zip_path, &bytes);
    if !mime.starts_with("image/") {
        return Ok(None);
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Some(format!("data:{mime};base64,{b64}")))
}

#[tauri::command]
pub fn books_list(
    state: State<'_, DbState>,
    query: Option<String>,
    group_name: Option<String>,
) -> Result<Vec<Book>, String> {
    books_list_impl(&state, query, group_name)
}

#[tauri::command]
pub fn books_get(state: State<'_, DbState>, book_id: String) -> Result<Option<Book>, String> {
    books_get_impl(&state, &book_id)
}

#[tauri::command]
pub fn books_import_epub(
    state: State<'_, DbState>,
    file_path: String,
    group_name: Option<String>,
) -> Result<Book, String> {
    books_import_epub_impl(&state, &file_path, group_name)
}

#[tauri::command]
pub fn books_import_file(
    state: State<'_, DbState>,
    file_path: String,
    group_name: Option<String>,
) -> Result<Book, String> {
    books_import_file_impl(&state, &file_path, group_name)
}

#[tauri::command]
pub fn books_update_meta(
    state: State<'_, DbState>,
    book_id: String,
    group_name: Option<String>,
    completed: Option<bool>,
    last_view: Option<String>,
    reading_progress: Option<f64>,
    epub_cfi: Option<String>,
    summary_anchor: Option<SummaryReadingAnchor>,
) -> Result<Book, String> {
    books_update_meta_impl(
        &state,
        &book_id,
        group_name,
        completed,
        last_view,
        reading_progress,
        epub_cfi,
        summary_anchor,
    )
}

#[tauri::command]
pub fn books_delete(state: State<'_, DbState>, book_id: String) -> Result<(), String> {
    books_delete_impl(&state, &book_id)
}

#[tauri::command]
pub fn books_read_epub_bytes(
    state: State<'_, DbState>,
    book_id: String,
) -> Result<Vec<u8>, String> {
    books_read_epub_bytes_impl(&state, &book_id)
}

#[tauri::command]
pub fn books_read_cover_data_url(
    state: State<'_, DbState>,
    book_id: String,
) -> Result<Option<String>, String> {
    books_read_cover_data_url_impl(&state, &book_id)
}

#[tauri::command]
pub fn books_read_epub_image_data_url(
    state: State<'_, DbState>,
    book_id: String,
    zip_path: String,
) -> Result<Option<String>, String> {
    books_read_epub_image_data_url_impl(&state, &book_id, &zip_path)
}
