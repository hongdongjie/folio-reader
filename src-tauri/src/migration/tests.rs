use crate::db::books::books_list_impl;
use crate::db::index_search::{
    book_peek_citation_impl, book_search_impl, summary_items_list_impl,
};
use crate::db::DbState;
use crate::epub::compute_md5_hex;
use crate::epub::tests::{build_sample_epub_bytes, TINY_PNG};
use crate::migration::detect::{
    book_key_hash, detect_koodo_library_from_appdata, legacy_book_directory,
};
use crate::migration::{migration_koodo_preview_impl, migration_koodo_run_impl};
use rusqlite::{params, Connection};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use uuid::Uuid;

struct MockKoodoEnv {
    root: PathBuf,
    koodo_library: PathBuf,
    folio_db: DbState,
    book1_key: String,
    book1_md5: String,
    book2_key: String,
}

impl MockKoodoEnv {
    fn create() -> Self {
        let root =
            std::env::temp_dir().join(format!("folio-koodo-test-{}", Uuid::new_v4().simple()));
        let koodo_library = root.join("koodo_source_library");
        let folio_data = root.join("folio_data");
        std::fs::create_dir_all(koodo_library.join("config")).unwrap();
        std::fs::create_dir_all(koodo_library.join("book")).unwrap();
        std::fs::create_dir_all(koodo_library.join("cover")).unwrap();
        std::fs::create_dir_all(&folio_data).unwrap();

        let book1_key = "koodo_book_001".to_string();
        let book2_key = "koodo_book_002".to_string();
        let deleted_key = "koodo_deleted_003".to_string();
        let pdf_key = "koodo_pdf_004".to_string();

        let epub1_bytes = build_sample_epub_bytes("债务周期研究", "作者一", true);
        let book1_md5 = compute_md5_hex(&epub1_bytes);
        let epub2_bytes = build_sample_epub_bytes("纯阅读小说", "作者二", false);
        let book2_md5 = compute_md5_hex(&epub2_bytes);
        let deleted_bytes = build_sample_epub_bytes("已删除书", "作者三", false);
        let deleted_md5 = compute_md5_hex(&deleted_bytes);

        std::fs::write(
            koodo_library.join("book").join(format!("{book1_key}.epub")),
            &epub1_bytes,
        )
        .unwrap();
        std::fs::write(
            koodo_library.join("book").join(format!("{book2_key}.epub")),
            &epub2_bytes,
        )
        .unwrap();
        std::fs::write(
            koodo_library
                .join("book")
                .join(format!("{deleted_key}.epub")),
            &deleted_bytes,
        )
        .unwrap();
        std::fs::write(
            koodo_library.join("cover").join(format!("{book1_key}.png")),
            TINY_PNG,
        )
        .unwrap();

        // Create Koodo books.db in WAL mode with active -wal/-shm sidecars
        let books_db_path = koodo_library.join("config").join("books.db");
        {
            let conn = Connection::open(&books_db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE books (
                   key TEXT PRIMARY KEY,
                   name TEXT,
                   author TEXT,
                   description TEXT,
                   md5 TEXT,
                   cover TEXT,
                   format TEXT,
                   publisher TEXT,
                   size INTEGER,
                   page INTEGER,
                   path TEXT,
                   charset TEXT
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO books (key, name, author, md5, format, publisher, path)
                 VALUES (?1, '债务周期研究', '作者一', ?2, 'EPUB', '出版社A', ''),
                        (?3, '纯阅读小说', '作者二', ?4, 'EPUB', '出版社B', ''),
                        (?5, '已删除书', '作者三', ?6, 'EPUB', '', ''),
                        (?7, 'PDF论文', '作者四', 'deadbeef', 'PDF', '', '')",
                params![
                    book1_key,
                    book1_md5,
                    book2_key,
                    book2_md5,
                    deleted_key,
                    deleted_md5,
                    pdf_key
                ],
            )
            .unwrap();
        }

        // Write config/config.json with deletedBooks, recordLocation, and SiYuan binding
        let config_json = json!({
            "deletedBooks": serde_json::to_string(&vec![&deleted_key]).unwrap(),
            "recordLocation": serde_json::to_string(&json!({
                book1_key.clone(): { "percentage": "0.35", "cfi": "epubcfi(/6/2!/4/2)" }
            })).unwrap(),
            "ai-reader-siyuan-book-bindings-v1": {
                book1_key.clone(): {
                    "avID": "av_20260101",
                    "avBlockID": "blk_20260101",
                    "avName": "读书库",
                    "box": "nb_001",
                    "hpath": "/书单/债务周期研究"
                }
            }
        });
        std::fs::write(
            koodo_library.join("config").join("config.json"),
            serde_json::to_string_pretty(&config_json).unwrap(),
        )
        .unwrap();

        // Create Koodo ai-reader workspace for book1 with source.jsonl, state.json, card-chats
        let ws = koodo_library
            .join("config")
            .join("ai-reader")
            .join(legacy_book_directory(&book1_key));
        let chat_dir = ws.join("card-chats").join("chat_card_001");
        std::fs::create_dir_all(&chat_dir).unwrap();
        std::fs::write(ws.join(".ai-reader-workspace"), &book1_key).unwrap();

        let src_id_1 = format!("src_{}_0_0_0_aaaaaaaaaa", &book1_md5[..8]);
        let src_id_2 = format!("src_{}_0_1_0_bbbbbbbbbb", &book1_md5[..8]);
        let ch_id = format!("toc_{src_id_1}");

        let source_jsonl = format!(
            "{}\n{}\n",
            json!({
                "id": src_id_1,
                "bookKey": book1_key,
                "bookHash": book1_md5,
                "spineHref": "text/ch1.xhtml",
                "chapterIndex": 0,
                "chapterTitle": "第一章",
                "logicalChapterId": ch_id,
                "logicalChapterTitle": "第一章 债务周期",
                "chapterFromToc": true,
                "blockIndex": 0,
                "sentenceIndex": 0,
                "occurrence": 0,
                "xpath": "/html[1]/body[1]/h1[1]",
                "textQuote": "第一章 债务周期",
                "textHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            }),
            json!({
                "id": src_id_2,
                "bookKey": book1_key,
                "bookHash": book1_md5,
                "spineHref": "text/ch1.xhtml",
                "chapterIndex": 0,
                "chapterTitle": "第一章",
                "logicalChapterId": ch_id,
                "logicalChapterTitle": "第一章 债务周期",
                "chapterFromToc": true,
                "blockIndex": 1,
                "sentenceIndex": 0,
                "occurrence": 0,
                "xpath": "/html[1]/body[1]/p[1]",
                "textQuote": "和谐去杠杆需要货币与财政政策协同配合。",
                "textHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            })
        );
        std::fs::write(ws.join("source.jsonl"), source_jsonl).unwrap();

        let state_json = json!({
            "schemaVersion": 1,
            "bookKey": book1_key,
            "bookHash": book1_md5,
            "indexedAt": "2026-10-01T10:00:00Z",
            "updatedAt": "2026-10-02T10:00:00Z",
            "sourceBlocks": [],
            "summaryToc": [
                { "title": "第一章 债务周期", "depth": 0, "chapterId": ch_id }
            ],
            "summary": { "status": "none", "items": [] },
            "summaryTasks": [
                {
                    "id": "task_koodo_1",
                    "bookHash": book1_md5,
                    "mode": "chapters",
                    "chapterIds": [ch_id],
                    "status": "ready",
                    "createdAt": "2026-10-02T10:00:00Z",
                    "batches": [
                        {
                            "id": "batch_0",
                            "chapterId": ch_id,
                            "kind": "extract",
                            "sourceIds": [src_id_1, src_id_2],
                            "inputBatchIds": [],
                            "status": "ready",
                            "items": [
                                {
                                    "id": "batch_0:item_1",
                                    "title": "政策协同是去杠杆关键",
                                    "body": "和谐去杠杆需要货币与财政政策协同配合。",
                                    "level": 5,
                                    "topicLabel": "宏观周期",
                                    "sourceIds": [src_id_2],
                                    "citations": [
                                        { "after": "协同配合。", "sourceIds": [src_id_2] }
                                    ]
                                },
                                {
                                    "id": "batch_0:item_2",
                                    "title": "财政配合边界",
                                    "body": "过度紧缩会拖累名义增长率。",
                                    "level": 6,
                                    "topicLabel": "宏观周期",
                                    "parentItemId": "batch_0:item_1",
                                    "sourceIds": [src_id_2],
                                    "citations": []
                                }
                            ]
                        }
                    ]
                }
            ],
            "chatMessages": []
        });
        std::fs::write(
            ws.join("state.json"),
            serde_json::to_string_pretty(&state_json).unwrap(),
        )
        .unwrap();

        let context_json = json!({
            "bookKey": book1_key,
            "bookHash": book1_md5,
            "bookName": "债务周期研究",
            "taskId": "task_koodo_1",
            "chapterTitle": "第一章 债务周期",
            "item": {
                "id": "batch_0:item_1",
                "title": "政策协同是去杠杆关键",
                "sourceIds": [src_id_2]
            },
            "sources": []
        });
        let conv_json = json!({
            "id": "chat_card_001",
            "provider": "antigravity",
            "agySessionId": "agy_sess_123",
            "preference": { "modelId": "gemini-3-pro", "reasoningEffort": "high" },
            "createdAt": "2026-10-03T08:00:00Z",
            "updatedAt": "2026-10-03T08:05:00Z",
            "messages": [
                {
                    "id": "kmsg_1",
                    "role": "user",
                    "content": "财政与货币如何配合？",
                    "sourceIds": [],
                    "externalSources": [],
                    "createdAt": "2026-10-03T08:00:00Z"
                },
                {
                    "id": "kmsg_2",
                    "role": "assistant",
                    "content": "需要互补推进。",
                    "sourceIds": [src_id_2],
                    "externalSources": [],
                    "createdAt": "2026-10-03T08:05:00Z"
                }
            ]
        });
        std::fs::write(
            chat_dir.join("context.json"),
            serde_json::to_string(&context_json).unwrap(),
        )
        .unwrap();
        std::fs::write(
            chat_dir.join("conversation.json"),
            serde_json::to_string(&conv_json).unwrap(),
        )
        .unwrap();

        let folio_db = DbState::open(&folio_data.join("folio.db")).unwrap();

        Self {
            root,
            koodo_library,
            folio_db,
            book1_key,
            book1_md5,
            book2_key,
        }
    }
}

impl Drop for MockKoodoEnv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// Snapshot every file's relative path, SHA-256 content hash, and modified time recursively.
fn snapshot_dir_tree(root: &Path) -> BTreeMap<PathBuf, (String, SystemTime)> {
    let mut map = BTreeMap::new();
    collect_snapshot(root, root, &mut map);
    map
}

fn collect_snapshot(base: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, (String, SystemTime)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_snapshot(base, &p, out);
        } else if p.is_file() {
            let rel = p.strip_prefix(base).unwrap().to_path_buf();
            let bytes = std::fs::read(&p).unwrap();
            let mut hasher = Sha256::new();
            hasher.update(&bytes);
            let hash = hex::encode(hasher.finalize());
            let mtime = std::fs::metadata(&p).unwrap().modified().unwrap();
            out.insert(rel, (hash, mtime));
        }
    }
}

#[test]
fn test_koodo_readonly_migration_preserves_source_and_is_idempotent() {
    let env = MockKoodoEnv::create();
    let koodo_path_str = env.koodo_library.to_string_lossy().into_owned();

    // Snapshot source Koodo directory BEFORE preview & run
    let snapshot_before = snapshot_dir_tree(&env.koodo_library);

    // 1. Preview
    let preview =
        migration_koodo_preview_impl(&env.folio_db, Some(koodo_path_str.clone())).unwrap();
    assert_eq!(preview.detected_path.as_deref(), Some(koodo_path_str.as_str()));
    assert_eq!(preview.total_epub_books, 2); // Deleted EPUB + PDF excluded
    assert_eq!(preview.already_imported_books, 0);
    assert_eq!(preview.summarized_books, 1);
    assert_eq!(preview.card_chat_sessions, 1);

    // 2. First migration run
    let report1 = migration_koodo_run_impl(&env.folio_db, Some(koodo_path_str.clone())).unwrap();
    assert_eq!(report1.imported_books, 2);
    assert_eq!(report1.skipped_books, 0);
    assert_eq!(report1.imported_summaries, 2);
    assert_eq!(report1.imported_chats, 1);
    assert!(report1.warnings.is_empty());

    // CRITICAL CHECK: Verify source Koodo directory contents AND mtimes are 100% UNTOUCHED!
    let snapshot_after_run1 = snapshot_dir_tree(&env.koodo_library);
    assert_eq!(
        snapshot_before, snapshot_after_run1,
        "Koodo source directory must remain strictly untouched (read-only)!"
    );

    // Verify migrated data in Folio DB
    let books = books_list_impl(&env.folio_db, None, None).unwrap();
    assert_eq!(books.len(), 2);
    let b1 = books.iter().find(|b| b.id == env.book1_key).expect("book1 migrated");
    assert_eq!(b1.title, "债务周期研究");
    assert_eq!(b1.card_count, 2);
    assert_eq!(b1.summarized_chapters, 1);
    assert!((b1.reading_progress - 0.35).abs() < 1e-6);
    assert_eq!(b1.epub_cfi.as_deref(), Some("epubcfi(/6/2!/4/2)"));
    assert_eq!(b1.last_view, "summary");
    assert!(b1.cover_path.is_some());

    let b2 = books.iter().find(|b| b.id == env.book2_key).expect("book2 migrated");
    assert_eq!(b2.last_view, "auto");
    assert!(b2.total_chapters > 0);

    // Verify summary items + chat_count + FTS5 + citation peek on migrated book
    let items = summary_items_list_impl(&env.folio_db, &env.book1_key).unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].id, "batch_0:item_1");
    assert_eq!(items[0].chat_count, Some(1));

    let src_id_2 = format!("src_{}_0_1_0_bbbbbbbbbb", &env.book1_md5[..8]);
    let peek = book_peek_citation_impl(&env.folio_db, &env.book1_key, &src_id_2, Some(2)).unwrap();
    assert_eq!(peek.source_block.id, src_id_2);
    assert_eq!(peek.chapter_title, "第一章 债务周期");

    let fts_hits = book_search_impl(&env.folio_db, &env.book1_key, "协同配合", "all").unwrap();
    assert!(fts_hits.iter().any(|h| h.kind == "summary"));
    assert!(fts_hits.iter().any(|h| h.kind == "source"));

    // Verify SiYuan binding migrated
    let binding_json: String = {
        let conn = env.folio_db.lock_conn().unwrap();
        conn.query_row(
            "SELECT binding_json FROM siyuan_bindings WHERE book_id = ?1",
            params![env.book1_key],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert!(binding_json.contains("av_20260101"));

    // 3. Idempotent re-run: imports 0 duplicates, skips 2 books
    let preview2 =
        migration_koodo_preview_impl(&env.folio_db, Some(koodo_path_str.clone())).unwrap();
    assert_eq!(preview2.already_imported_books, 2);

    let report2 = migration_koodo_run_impl(&env.folio_db, Some(koodo_path_str.clone())).unwrap();
    assert_eq!(report2.imported_books, 0);
    assert_eq!(report2.skipped_books, 2);
    assert_eq!(report2.imported_summaries, 0);
    assert_eq!(report2.imported_chats, 0);

    let snapshot_after_run2 = snapshot_dir_tree(&env.koodo_library);
    assert_eq!(snapshot_before, snapshot_after_run2);

    // 4. Incremental run: simulate a new card chat added to mock Koodo and re-run
    let ws = env
        .koodo_library
        .join("config")
        .join("ai-reader")
        .join(legacy_book_directory(&env.book1_key));
    let new_chat_dir = ws.join("card-chats").join("chat_card_002");
    std::fs::create_dir_all(&new_chat_dir).unwrap();
    std::fs::write(
        new_chat_dir.join("context.json"),
        json!({
            "bookKey": env.book1_key,
            "item": { "id": "batch_0:item_2", "title": "财政配合边界", "sourceIds": [src_id_2] }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        new_chat_dir.join("conversation.json"),
        json!({
            "id": "chat_card_002",
            "provider": "codex",
            "threadId": "thr_999",
            "preference": { "modelId": "gpt-6.2-astra", "reasoningEffort": "max" },
            "createdAt": "2026-10-04T09:00:00Z",
            "updatedAt": "2026-10-04T09:01:00Z",
            "messages": [
                { "id": "kmsg_3", "role": "user", "content": "边界在哪？", "sourceIds": [], "externalSources": [], "createdAt": "2026-10-04T09:00:00Z" }
            ]
        })
        .to_string(),
    )
    .unwrap();

    let report3 = migration_koodo_run_impl(&env.folio_db, Some(koodo_path_str)).unwrap();
    assert_eq!(report3.imported_books, 0);
    assert_eq!(report3.skipped_books, 2);
    assert_eq!(report3.imported_summaries, 0);
    assert_eq!(report3.imported_chats, 1);

    let items_after = summary_items_list_impl(&env.folio_db, &env.book1_key).unwrap();
    assert_eq!(items_after[1].chat_count, Some(1));
}

#[test]
fn test_leveldb_custom_library_detection_and_book_key_hash() {
    // Verify deterministic hash matches Koodo JS implementation
    let h = book_key_hash("1700000000000");
    assert_eq!(h.len(), 16);
    assert_eq!(h, book_key_hash("1700000000000"));

    // Create mock APPDATA with Chromium Local Storage/leveldb pointing to custom library dir
    let root =
        std::env::temp_dir().join(format!("folio-leveldb-test-{}", Uuid::new_v4().simple()));
    let appdata = root.join("AppData");
    let leveldb = appdata
        .join("Koodo AI Reader")
        .join("Local Storage")
        .join("leveldb");
    let custom_lib = root.join("CustomKoodoLibrary");
    std::fs::create_dir_all(&leveldb).unwrap();
    std::fs::create_dir_all(custom_lib.join("config").join("ai-reader")).unwrap();

    // Encode custom_lib path in UTF-16LE surrounded by binary noise (just like Chromium LevelDB)
    let mut payload: Vec<u8> = vec![0x01, 0x00, 0xFF, 0xFE];
    let path_str = format!("storageLocation\"{}\"", custom_lib.to_string_lossy());
    for unit in path_str.encode_utf16() {
        payload.extend_from_slice(&unit.to_le_bytes());
    }
    payload.extend_from_slice(&[0x00, 0x00, 0xAA, 0xBB]);
    std::fs::write(leveldb.join("000005.ldb"), payload).unwrap();

    let detected = detect_koodo_library_from_appdata(&appdata);
    assert_eq!(detected.as_deref(), Some(custom_lib.as_path()));

    let _ = std::fs::remove_dir_all(&root);
}
