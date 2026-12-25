//! Strict read-only, idempotent incremental importer for legacy `Koodo AI Reader` libraries.
//! Always copies `books.db` + WAL/SHM to an isolated temp directory before opening read-only.
//! Owned by Phase 2 Swarm worker `storage-epub`.

pub mod detect;
pub mod koodo_reader;

use crate::contracts::{
    Chapter, KoodoMigrationPreview, KoodoMigrationReport, SourceBlock, SummaryItem,
};
use crate::db::{now_iso, replace_book_index_tx, replace_chapter_summary_items_tx, DbState};
use crate::epub::{compute_md5_hex, infer_image_ext_and_mime, parse_epub_bytes};
use base64::Engine;
use detect::{book_key_hash, detect_koodo_library, normalize_library_candidate};
use koodo_reader::{
    locate_koodo_cover_file, locate_koodo_epub_path, read_koodo_auxiliary_meta,
    read_koodo_book_ai_data, read_koodo_epub_books_readonly, KoodoBookAiData, KoodoBookRow,
    KoodoCommittedChapter,
};
use rusqlite::{params, OptionalExtension, Transaction};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::State;

const SOURCE_SYSTEM_KOODO: &str = "koodo_ai_reader";

fn resolve_target_library(custom_path: Option<&str>) -> Result<Option<PathBuf>, String> {
    if let Some(raw) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        let normalized = normalize_library_candidate(&p).ok_or_else(|| {
            format!("指定的目录不包含有效的 Koodo 书库（未找到 config/books.db）: {raw}")
        })?;
        return Ok(Some(normalized));
    }
    Ok(detect_koodo_library())
}

pub fn migration_koodo_preview_impl(
    state: &DbState,
    custom_path: Option<String>,
) -> Result<KoodoMigrationPreview, String> {
    let is_auto = custom_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none();
    let Some(library) = resolve_target_library(custom_path.as_deref())? else {
        return Ok(KoodoMigrationPreview {
            detected_path: None,
            total_epub_books: 0,
            already_imported_books: 0,
            summarized_books: 0,
            card_chat_sessions: 0,
        });
    };

    let aux = read_koodo_auxiliary_meta(&library, is_auto);
    let epub_books = read_koodo_epub_books_readonly(&library, &aux.deleted_keys)?;

    let (migrated_keys, existing_hashes) = {
        let conn = state.lock_conn()?;
        let mut keys = HashSet::new();
        let mut stmt = conn
            .prepare(
                "SELECT mr.source_book_key
                 FROM migration_records mr
                 INNER JOIN books b ON b.id = mr.folio_book_id
                 WHERE mr.source_system = ?1",
            )
            .map_err(|e| format!("查询迁移台账失败: {e}"))?;
        let rows = stmt
            .query_map(params![SOURCE_SYSTEM_KOODO], |row| row.get::<_, String>(0))
            .map_err(|e| format!("读取迁移台账失败: {e}"))?;
        for r in rows.flatten() {
            keys.insert(r);
        }

        let mut hashes = HashSet::new();
        let mut hstmt = conn
            .prepare("SELECT file_hash FROM books")
            .map_err(|e| format!("查询现有书库哈希失败: {e}"))?;
        let hrows = hstmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("读取现有书库哈希失败: {e}"))?;
        for h in hrows.flatten() {
            hashes.insert(h);
        }
        (keys, hashes)
    };

    let mut already_imported_books = 0usize;
    let mut summarized_books = 0usize;
    let mut card_chat_sessions = 0usize;

    for book in &epub_books {
        if migrated_keys.contains(&book.key)
            || (!book.md5.is_empty() && existing_hashes.contains(&book.md5))
        {
            already_imported_books += 1;
        }
        if let Some(ai_data) = read_koodo_book_ai_data(&library, book, &book.key) {
            if !ai_data.committed_chapters.is_empty() {
                summarized_books += 1;
            }
            card_chat_sessions += ai_data
                .card_chats
                .iter()
                .filter(|c| c.scope == "card")
                .count();
        }
    }

    Ok(KoodoMigrationPreview {
        detected_path: Some(library.to_string_lossy().into_owned()),
        total_epub_books: epub_books.len(),
        already_imported_books,
        summarized_books,
        card_chat_sessions,
    })
}

pub fn migration_koodo_run_impl(
    state: &DbState,
    custom_path: Option<String>,
) -> Result<KoodoMigrationReport, String> {
    let is_auto = custom_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none();
    let library = resolve_target_library(custom_path.as_deref())?
        .ok_or_else(|| "未自动检测到 Koodo AI Reader 数据目录，请手动选择 Koodo 存储路径。".to_string())?;

    let aux = read_koodo_auxiliary_meta(&library, is_auto);
    let epub_books = read_koodo_epub_books_readonly(&library, &aux.deleted_keys)?;

    let mut report = KoodoMigrationReport {
        imported_books: 0,
        skipped_books: 0,
        imported_summaries: 0,
        imported_chats: 0,
        warnings: Vec::new(),
    };

    for book in &epub_books {
        match migrate_single_koodo_book(state, &library, book, &aux) {
            Ok(outcome) => {
                if outcome.created_book {
                    report.imported_books += 1;
                } else {
                    report.skipped_books += 1;
                }
                report.imported_summaries += outcome.imported_summaries;
                report.imported_chats += outcome.imported_chats;
                report.warnings.extend(outcome.warnings);
            }
            Err(err) => {
                report.warnings.push(format!(
                    "书籍「{}」({}) 迁移跳过: {err}",
                    if book.name.is_empty() {
                        &book.key
                    } else {
                        &book.name
                    },
                    book.key
                ));
            }
        }
    }

    Ok(report)
}

struct SingleBookOutcome {
    created_book: bool,
    imported_summaries: usize,
    imported_chats: usize,
    warnings: Vec<String>,
}

fn migrate_single_koodo_book(
    state: &DbState,
    library: &Path,
    book: &KoodoBookRow,
    aux: &koodo_reader::KoodoAuxiliaryMeta,
) -> Result<SingleBookOutcome, String> {
    let mut warnings = Vec::new();
    let now = now_iso();

    // Check migration ledger first (and fallback to matching file_hash if book was imported directly before)
    let existing_folio_id: Option<String> = {
        let conn = state.lock_conn()?;
        let from_ledger: Option<String> = conn
            .query_row(
                "SELECT mr.folio_book_id
                 FROM migration_records mr
                 INNER JOIN books b ON b.id = mr.folio_book_id
                 WHERE mr.source_system = ?1 AND mr.source_book_key = ?2",
                params![SOURCE_SYSTEM_KOODO, book.key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("查询迁移记录失败: {e}"))?;

        if from_ledger.is_some() {
            from_ledger
        } else if !book.md5.trim().is_empty() {
            conn.query_row(
                "SELECT id FROM books WHERE file_hash = ?1 LIMIT 1",
                params![book.md5.trim()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("按哈希查重失败: {e}"))?
        } else {
            None
        }
    };

    let (folio_book_id, created_book, resolved_hash, ai_data_opt) =
        if let Some(existing_id) = existing_folio_id {
            let ai_data = read_koodo_book_ai_data(library, book, &existing_id);
            let current_hash: String = {
                let conn = state.lock_conn()?;
                conn.query_row(
                    "SELECT file_hash FROM books WHERE id = ?1",
                    params![existing_id],
                    |row| row.get(0),
                )
                .unwrap_or_else(|_| book.md5.clone())
            };
            (existing_id, false, current_hash, ai_data)
        } else {
            // New book: locate & copy EPUB read-only into Folio data_dir/books/
            let epub_src = locate_koodo_epub_path(library, book)
                .ok_or_else(|| "找不到原 EPUB 文件".to_string())?;
            let epub_bytes = std::fs::read(&epub_src)
                .map_err(|e| format!("只读读取 Koodo EPUB 文件失败: {e}"))?;
            if epub_bytes.is_empty() {
                return Err("Koodo EPUB 文件为空".into());
            }

            let actual_md5 = compute_md5_hex(&epub_bytes);
            let file_hash = if !book.md5.trim().is_empty() {
                if !book.md5.trim().eq_ignore_ascii_case(&actual_md5) {
                    warnings.push(format!(
                        "书籍「{}」原文件 MD5 与 Koodo 记录不一致，已采用实际文件哈希",
                        book.name
                    ));
                    actual_md5
                } else {
                    book.md5.trim().to_string()
                }
            } else {
                actual_md5
            };

            let folio_id = allocate_folio_book_id(state, &book.key)?;
            let safe_stem = sanitize_file_stem(&folio_id);
            let ai_data = read_koodo_book_ai_data(library, book, &folio_id);

            // Parse EPUB metadata/cover/fallback index
            let parsed_opt = match parse_epub_bytes(&epub_bytes, &folio_id, &file_hash) {
                Ok(parsed) => Some(parsed),
                Err(e) => {
                    warnings.push(format!("解析 EPUB 结构出现警告: {e}"));
                    None
                }
            };

            // Save copied EPUB to Folio data_dir/books/
            let books_dir = state.data_dir.join("books");
            std::fs::create_dir_all(&books_dir)
                .map_err(|e| format!("创建 Folio books 目录失败: {e}"))?;
            let rel_epub_path = format!("books/{safe_stem}.epub");
            let abs_epub_path = state.data_dir.join(&rel_epub_path);
            std::fs::write(&abs_epub_path, &epub_bytes)
                .map_err(|e| format!("复制 EPUB 至 Folio 失败: {e}"))?;

            // Extract or copy cover image into Folio data_dir/covers/
            let rel_cover_path =
                copy_or_extract_cover(state, library, book, &safe_stem, parsed_opt.as_ref());

            let title = if !book.name.trim().is_empty() {
                book.name.trim().to_string()
            } else if let Some(ref p) = parsed_opt {
                if !p.metadata.title.trim().is_empty() {
                    p.metadata.title.trim().to_string()
                } else {
                    book.key.clone()
                }
            } else {
                book.key.clone()
            };
            let author = if !book.author.trim().is_empty() {
                book.author.trim().to_string()
            } else {
                parsed_opt
                    .as_ref()
                    .map(|p| p.metadata.author.clone())
                    .unwrap_or_default()
            };
            let publisher = if !book.publisher.trim().is_empty() {
                book.publisher.trim().to_string()
            } else {
                parsed_opt
                    .as_ref()
                    .map(|p| p.metadata.publisher.clone())
                    .unwrap_or_default()
            };
            let language = parsed_opt
                .as_ref()
                .map(|p| p.metadata.language.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "zh-CN".to_string());

            let progress = aux.progress_by_key.get(&book.key);
            let reading_progress = progress.map(|p| p.percentage).unwrap_or(0.0);
            let epub_cfi = progress.and_then(|p| p.epub_cfi.clone());
            let summary_anchor_json = progress
                .and_then(|p| p.summary_anchor.as_ref())
                .and_then(|a| serde_json::to_string(a).ok());

            let has_summaries = ai_data
                .as_ref()
                .map(|d| !d.committed_chapters.is_empty())
                .unwrap_or(false);
            let last_view = aux
                .last_view_by_key
                .get(&book.key)
                .cloned()
                .unwrap_or_else(|| {
                    if has_summaries {
                        "summary".to_string()
                    } else {
                        "auto".to_string()
                    }
                });

            // Choose sourceBlocks: preserve Koodo's indexed blocks verbatim if available (so migrated citations stay 100% valid!), else use freshly parsed EPUB blocks.
            let (chapters, source_blocks, indexed_at) =
                if let Some(ref ai) = ai_data {
                    if !ai.source_blocks.is_empty() {
                        let derived_chapters = derive_chapters_from_koodo_sources(
                            &folio_id,
                            &ai.source_blocks,
                            &ai.toc_entries,
                        );
                        (
                            derived_chapters,
                            ai.source_blocks.clone(),
                            ai.indexed_at.clone().or_else(|| Some(now.clone())),
                        )
                    } else if let Some(ref parsed) = parsed_opt {
                        (
                            parsed.chapters.clone(),
                            parsed.source_blocks.clone(),
                            Some(now.clone()),
                        )
                    } else {
                        (Vec::new(), Vec::new(), None)
                    }
                } else if let Some(ref parsed) = parsed_opt {
                    (
                        parsed.chapters.clone(),
                        parsed.source_blocks.clone(),
                        Some(now.clone()),
                    )
                } else {
                    (Vec::new(), Vec::new(), None)
                };

            let write_res = (|| -> Result<(), String> {
                let mut conn = state.lock_conn()?;
                let tx = conn
                    .transaction()
                    .map_err(|e| format!("开启迁移写入事务失败: {e}"))?;

                tx.execute(
                    "INSERT INTO books (
                        id, file_hash, title, author, publisher, language,
                        cover_path, epub_path, group_name, last_view, reading_progress,
                        epub_cfi, summary_anchor, indexed_at, created_at, updated_at, last_opened_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '', ?9, ?10, ?11, ?12, ?13, ?14, ?15, NULL)",
                    params![
                        folio_id,
                        file_hash,
                        title,
                        author,
                        publisher,
                        language,
                        rel_cover_path,
                        rel_epub_path,
                        last_view,
                        reading_progress,
                        epub_cfi,
                        summary_anchor_json,
                        indexed_at,
                        now,
                        now,
                    ],
                )
                .map_err(|e| format!("写入迁移书籍记录失败: {e}"))?;

                if !source_blocks.is_empty() || !chapters.is_empty() {
                    let idx_ts = indexed_at.as_deref().unwrap_or(&now);
                    replace_book_index_tx(&tx, &folio_id, &chapters, &source_blocks, idx_ts)?;
                }

                tx.commit().map_err(|e| format!("提交迁移书籍事务失败: {e}"))?;
                Ok(())
            })();

            if let Err(err) = write_res {
                let _ = std::fs::remove_file(&abs_epub_path);
                if let Some(ref cp) = rel_cover_path {
                    if let Ok(abs_c) = state.resolve_data_subpath(cp) {
                        let _ = std::fs::remove_file(abs_c);
                    }
                }
                return Err(err);
            }

            (folio_id, true, file_hash, ai_data)
        };

    // Incrementally sync summaries, card-chats, SiYuan bindings, and migration ledger inside one transaction
    let mut imported_summaries = 0usize;
    let mut imported_chats = 0usize;

    {
        let mut conn = state.lock_conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启增量同步事务失败: {e}"))?;

        // Ensure migration_records entry is persisted idempotently
        tx.execute(
            "INSERT INTO migration_records (source_system, source_book_key, source_book_hash, folio_book_id, imported_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(source_system, source_book_key) DO UPDATE SET
               source_book_hash = excluded.source_book_hash,
               folio_book_id = excluded.folio_book_id",
            params![
                SOURCE_SYSTEM_KOODO,
                book.key,
                resolved_hash,
                folio_book_id,
                now,
            ],
        )
        .map_err(|e| format!("更新迁移台账失败: {e}"))?;

        if let Some(ref ai_data) = ai_data_opt {
            // If existing book had no source_blocks yet but Koodo now has them, import them!
            if !created_book && !ai_data.source_blocks.is_empty() {
                let existing_sb_count: i64 = tx
                    .query_row(
                        "SELECT COUNT(*) FROM source_blocks WHERE book_id = ?1",
                        params![folio_book_id],
                        |row| row.get(0),
                    )
                    .unwrap_or(0);
                if existing_sb_count == 0 {
                    let derived = derive_chapters_from_koodo_sources(
                        &folio_book_id,
                        &ai_data.source_blocks,
                        &ai_data.toc_entries,
                    );
                    let idx_ts = ai_data.indexed_at.as_deref().unwrap_or(&now);
                    replace_book_index_tx(
                        &tx,
                        &folio_book_id,
                        &derived,
                        &ai_data.source_blocks,
                        idx_ts,
                    )?;
                }
            }

            // Incremental committed chapter summaries
            for ch in &ai_data.committed_chapters {
                let count = sync_committed_chapter_tx(&tx, &folio_book_id, ch)?;
                imported_summaries += count;
            }

            // Incremental card-chats (and whole-book chat)
            imported_chats += sync_card_chats_tx(&tx, &folio_book_id, &book.key, ai_data)?;

            // SiYuan binding from workspace or auxiliary config/LevelDB
            let binding = ai_data
                .siyuan_binding
                .as_ref()
                .or_else(|| aux.siyuan_bindings_by_key.get(&book.key));
            if let Some(binding_val) = binding {
                let has_existing: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM siyuan_bindings WHERE book_id = ?1)",
                        params![folio_book_id],
                        |row| row.get::<_, i64>(0),
                    )
                    .map(|v| v != 0)
                    .unwrap_or(false);
                if !has_existing {
                    if let Ok(json_str) = serde_json::to_string(binding_val) {
                        tx.execute(
                            "INSERT INTO siyuan_bindings (book_id, binding_json, updated_at) VALUES (?1, ?2, ?3)",
                            params![folio_book_id, json_str, now],
                        )
                        .map_err(|e| format!("写入思源绑定失败: {e}"))?;
                    }
                }
            }
        } else if let Some(binding_val) = aux.siyuan_bindings_by_key.get(&book.key) {
            let has_existing: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM siyuan_bindings WHERE book_id = ?1)",
                    params![folio_book_id],
                    |row| row.get::<_, i64>(0),
                )
                .map(|v| v != 0)
                .unwrap_or(false);
            if !has_existing {
                if let Ok(json_str) = serde_json::to_string(binding_val) {
                    tx.execute(
                        "INSERT INTO siyuan_bindings (book_id, binding_json, updated_at) VALUES (?1, ?2, ?3)",
                        params![folio_book_id, json_str, now],
                    )
                    .map_err(|e| format!("写入思源绑定失败: {e}"))?;
                }
            }
        }

        tx.commit().map_err(|e| format!("提交增量迁移事务失败: {e}"))?;
    }

    Ok(SingleBookOutcome {
        created_book,
        imported_summaries,
        imported_chats,
        warnings,
    })
}

fn sync_committed_chapter_tx(
    tx: &Transaction<'_>,
    folio_book_id: &str,
    committed: &KoodoCommittedChapter,
) -> Result<usize, String> {
    if committed.items.is_empty() {
        return Ok(0);
    }

    // Check existing summary_items for this (book_id, chapter_id)
    let mut existing_stmt = tx
        .prepare(
            "SELECT item_id, title, body, updated_at
             FROM summary_items
             WHERE book_id = ?1 AND chapter_id = ?2
             ORDER BY sort_order ASC",
        )
        .map_err(|e| format!("查询已有章节总结失败: {e}"))?;
    let existing_rows: Vec<(String, String, String, String)> = existing_stmt
        .query_map(params![folio_book_id, committed.chapter_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .map_err(|e| format!("读取已有章节总结失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析已有章节总结失败: {e}"))?;
    drop(existing_stmt);

    let should_write = if existing_rows.is_empty() {
        true
    } else {
        let max_existing_ts = existing_rows
            .iter()
            .map(|r| r.3.as_str())
            .max()
            .unwrap_or("");
        let same_content = existing_rows.len() == committed.items.len()
            && existing_rows
                .iter()
                .zip(committed.items.iter())
                .all(|(old, new)| old.0 == new.id && old.1 == new.title && old.2 == new.body);
        !same_content && committed.updated_at.as_str() > max_existing_ts
    };

    if !should_write {
        return Ok(0);
    }

    // Ensure the chapter exists in `chapters` (handles legacy `"summary"` fallback chapter)
    let chapter_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM chapters WHERE book_id = ?1 AND id = ?2)",
            params![folio_book_id, committed.chapter_id],
            |row| row.get::<_, i64>(0),
        )
        .map(|v| v != 0)
        .unwrap_or(false);
    if !chapter_exists {
        let fallback_title = if committed.chapter_id == "summary" {
            "全书总结".to_string()
        } else {
            committed.chapter_id.clone()
        };
        tx.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES (?1, ?2, 0, '', ?3, 0, 0, 0)",
            params![committed.chapter_id, folio_book_id, fallback_title],
        )
        .map_err(|e| format!("补全迁移章节记录失败: {e}"))?;
    }

    let summary_items: Vec<SummaryItem> = committed
        .items
        .iter()
        .enumerate()
        .map(|(idx, raw)| SummaryItem {
            id: raw.id.clone(),
            book_id: folio_book_id.to_string(),
            chapter_id: committed.chapter_id.clone(),
            task_id: committed.task_id.clone(),
            sort_order: idx as i64,
            level: raw.level,
            topic_label: raw.topic_label.clone(),
            title: raw.title.clone(),
            body: raw.body.clone(),
            parent_item_id: raw.parent_item_id.clone(),
            source_ids: raw.source_ids.clone(),
            related_item_ids: raw.related_item_ids.clone(),
            citations: raw.citations.clone(),
            chat_count: None,
        })
        .collect();

    replace_chapter_summary_items_tx(
        tx,
        folio_book_id,
        &committed.chapter_id,
        &summary_items,
        &committed.updated_at,
    )?;

    Ok(summary_items.len())
}

fn sync_card_chats_tx(
    tx: &Transaction<'_>,
    folio_book_id: &str,
    source_book_key: &str,
    ai_data: &KoodoBookAiData,
) -> Result<usize, String> {
    let mut imported_chats = 0usize;
    let key_tag = &book_key_hash(source_book_key)[..8];

    for chat in &ai_data.card_chats {
        // Resolve session ID without colliding across different books
        let existing_owner: Option<String> = tx
            .query_row(
                "SELECT book_id FROM chat_sessions WHERE id = ?1",
                params![chat.id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("检查对话会话失败: {e}"))?;

        let session_id = match existing_owner.as_deref() {
            Some(owner) if owner != folio_book_id => format!("{}_{key_tag}", chat.id),
            _ => chat.id.clone(),
        };

        let session_exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM chat_sessions WHERE id = ?1)",
                params![session_id],
                |row| row.get::<_, i64>(0),
            )
            .map(|v| v != 0)
            .unwrap_or(false);

        let mut changed = false;
        if !session_exists {
            tx.execute(
                "INSERT INTO chat_sessions (
                    id, book_id, scope, title, chapter_id, card_item_id, selection_quote,
                    provider, model_id, reasoning_effort, external_session_id, context_json,
                    created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    session_id,
                    folio_book_id,
                    chat.scope,
                    chat.title,
                    chat.chapter_id,
                    chat.card_item_id,
                    chat.provider,
                    chat.model_id,
                    chat.reasoning_effort,
                    chat.external_session_id,
                    chat.context_json,
                    chat.created_at,
                    chat.updated_at,
                ],
            )
            .map_err(|e| format!("写入迁移对话会话失败: {e}"))?;
            changed = true;
        }

        let mut inserted_msgs = 0usize;
        for msg in &chat.messages {
            let msg_id = if session_id == chat.id {
                msg.id.clone()
            } else {
                format!("{}_{key_tag}", msg.id)
            };
            let source_ids_json =
                serde_json::to_string(&msg.source_ids).unwrap_or_else(|_| "[]".into());
            let ext_sources_json =
                serde_json::to_string(&msg.external_sources).unwrap_or_else(|_| "[]".into());
            let affected = tx
                .execute(
                    "INSERT OR IGNORE INTO chat_messages (
                        id, session_id, role, content, source_ids_json, external_sources_json, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        msg_id,
                        session_id,
                        msg.role,
                        msg.content,
                        source_ids_json,
                        ext_sources_json,
                        msg.created_at,
                    ],
                )
                .map_err(|e| format!("写入迁移对话消息失败: {e}"))?;
            if affected > 0 {
                inserted_msgs += 1;
            }
        }

        if inserted_msgs > 0 && session_exists {
            let _ = tx.execute(
                "UPDATE chat_sessions SET updated_at = ?1 WHERE id = ?2 AND updated_at < ?1",
                params![chat.updated_at, session_id],
            );
            changed = true;
        }

        if changed {
            imported_chats += 1;
        }
    }

    Ok(imported_chats)
}

fn allocate_folio_book_id(state: &DbState, koodo_key: &str) -> Result<String, String> {
    let conn = state.lock_conn()?;
    let trimmed = koodo_key.trim();
    if !trimmed.is_empty() && trimmed.len() <= 128 {
        let taken: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
                params![trimmed],
                |row| row.get::<_, i64>(0),
            )
            .map(|v| v != 0)
            .unwrap_or(false);
        if !taken {
            return Ok(trimmed.to_string());
        }
    }
    Ok(format!("koodo_{}", book_key_hash(koodo_key)))
}

fn sanitize_file_stem(id: &str) -> String {
    let clean: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if clean.is_empty() || clean.chars().all(|c| c == '_') {
        format!("koodo_{}", book_key_hash(id))
    } else {
        clean
    }
}

fn copy_or_extract_cover(
    state: &DbState,
    library: &Path,
    book: &KoodoBookRow,
    safe_stem: &str,
    parsed_opt: Option<&crate::epub::ParsedEpub>,
) -> Option<String> {
    let covers_dir = state.data_dir.join("covers");
    std::fs::create_dir_all(&covers_dir).ok()?;

    // 1. Copy Koodo cover file if present
    if let Some(src_cover) = locate_koodo_cover_file(library, &book.key) {
        if let Ok(bytes) = std::fs::read(&src_cover) {
            if !bytes.is_empty() {
                let (ext, _) = infer_image_ext_and_mime(
                    "",
                    src_cover.to_string_lossy().as_ref(),
                    &bytes,
                );
                let rel = format!("covers/{safe_stem}.{ext}");
                if std::fs::write(state.data_dir.join(&rel), &bytes).is_ok() {
                    return Some(rel);
                }
            }
        }
    }

    // 2. Decode Koodo inline data URL cover if present
    if let Some((ext, bytes)) = decode_data_url_image(&book.cover) {
        let rel = format!("covers/{safe_stem}.{ext}");
        if std::fs::write(state.data_dir.join(&rel), &bytes).is_ok() {
            return Some(rel);
        }
    }

    // 3. Fallback: cover extracted from the EPUB itself
    if let Some(cover) = parsed_opt.and_then(|p| p.cover.as_ref()) {
        let rel = format!("covers/{safe_stem}.{}", cover.extension);
        if std::fs::write(state.data_dir.join(&rel), &cover.bytes).is_ok() {
            return Some(rel);
        }
    }

    None
}

fn decode_data_url_image(raw: &str) -> Option<(&'static str, Vec<u8>)> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("data:image/") {
        return None;
    }
    let (header, data) = trimmed.split_once(";base64,")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).ok()?;
    if bytes.is_empty() {
        return None;
    }
    let mime = header.strip_prefix("data:").unwrap_or("");
    let (ext, _) = infer_image_ext_and_mime(mime, "", &bytes);
    Some((ext, bytes))
}

fn derive_chapters_from_koodo_sources(
    folio_book_id: &str,
    source_blocks: &[SourceBlock],
    toc_entries: &[koodo_reader::KoodoTocEntryRaw],
) -> Vec<Chapter> {
    let toc_depth_by_ch: HashMap<&str, i64> = toc_entries
        .iter()
        .filter_map(|e| e.chapter_id.as_deref().map(|cid| (cid, e.depth)))
        .collect();

    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, Chapter> = HashMap::new();

    for sb in source_blocks {
        if let Some(ch) = map.get_mut(&sb.chapter_id) {
            ch.block_count += 1;
        } else {
            let from_toc = sb.chapter_id.starts_with("toc_")
                || toc_depth_by_ch.contains_key(sb.chapter_id.as_str());
            let depth = *toc_depth_by_ch.get(sb.chapter_id.as_str()).unwrap_or(&0);
            let title = if !sb.logical_chapter_title.trim().is_empty() {
                sb.logical_chapter_title.clone()
            } else if !sb.chapter_title.trim().is_empty() {
                sb.chapter_title.clone()
            } else {
                format!("第 {} 节", sb.chapter_index + 1)
            };
            order.push(sb.chapter_id.clone());
            map.insert(
                sb.chapter_id.clone(),
                Chapter {
                    id: sb.chapter_id.clone(),
                    book_id: folio_book_id.to_string(),
                    spine_index: sb.chapter_index,
                    spine_href: sb.spine_href.clone(),
                    title,
                    depth,
                    from_toc,
                    block_count: 1,
                    summarized: false,
                },
            );
        }
    }

    order
        .into_iter()
        .filter_map(|id| map.remove(&id))
        .collect()
}

#[tauri::command]
pub fn migration_koodo_preview(
    state: State<'_, DbState>,
    custom_path: Option<String>,
) -> Result<KoodoMigrationPreview, String> {
    migration_koodo_preview_impl(&state, custom_path)
}

#[tauri::command]
pub fn migration_koodo_run(
    state: State<'_, DbState>,
    custom_path: Option<String>,
) -> Result<KoodoMigrationReport, String> {
    migration_koodo_run_impl(&state, custom_path)
}

#[cfg(test)]
mod tests;
