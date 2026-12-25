use crate::contracts::{SummaryCitation, SummaryItem, SummaryReadingAnchor, TypographySettingsPatch};
use crate::db::books::{
    books_delete_impl, books_get_impl, books_import_epub_impl, books_list_impl,
    books_read_cover_data_url_impl, books_read_epub_bytes_impl, books_update_meta_impl,
};
use crate::db::highlights::{highlights_create_impl, highlights_delete_impl, highlights_list_impl};
use crate::db::index_search::{
    book_chapters_list_impl, book_ensure_index_impl, book_peek_citation_impl,
    book_peek_citation_span_impl, book_search_impl, book_source_order_impl,
    summary_items_list_impl,
};
use crate::db::settings::{settings_get_typography_impl, settings_set_typography_impl};
use crate::db::{now_iso, replace_chapter_summary_items_tx, DbState};
use crate::epub::tests::build_sample_epub_bytes;
use rusqlite::params;
use std::path::PathBuf;
use uuid::Uuid;

struct TestEnv {
    root: PathBuf,
    db: DbState,
}

impl TestEnv {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("folio-db-test-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let db = DbState::open(&root.join("folio.db")).expect("open test db");
        Self { root, db }
    }

    fn write_sample_epub(&self, filename: &str, title: &str, author: &str) -> PathBuf {
        let p = self.root.join(filename);
        let bytes = build_sample_epub_bytes(title, author, true);
        std::fs::write(&p, bytes).unwrap();
        p
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn test_book_import_crud_cover_bytes_and_delete() {
    let env = TestEnv::new();
    let epub_file = env.write_sample_epub("debt.epub", "债务危机", "瑞·达利欧");

    let imported = books_import_epub_impl(&env.db, epub_file.to_str().unwrap(), Some("精读".into()))
        .expect("import epub");
    assert_eq!(imported.title, "债务危机");
    assert_eq!(imported.author, "瑞·达利欧");
    assert_eq!(imported.group_name, "精读");
    assert_eq!(imported.last_view, "auto");
    assert_eq!(imported.total_chapters, 3);
    assert_eq!(imported.summarized_chapters, 0);
    assert!(imported.cover_path.is_some());

    // Re-importing identical EPUB deduplicates by MD5
    let dedup = books_import_epub_impl(&env.db, epub_file.to_str().unwrap(), None).unwrap();
    assert_eq!(dedup.id, imported.id);

    // List filters
    let all = books_list_impl(&env.db, None, None).unwrap();
    assert_eq!(all.len(), 1);
    let by_query = books_list_impl(&env.db, Some("达利欧".into()), None).unwrap();
    assert_eq!(by_query.len(), 1);
    let by_group = books_list_impl(&env.db, None, Some("小说".into())).unwrap();
    assert!(by_group.is_empty());

    // Update meta
    let anchor = SummaryReadingAnchor {
        book_hash: imported.file_hash.clone(),
        chapter_id: "ch1".into(),
        anchor_id: "card_1".into(),
        offset_ratio: 0.42,
    };
    let updated = books_update_meta_impl(
        &env.db,
        &imported.id,
        Some("宏观".into()),
        None,
        Some("summary".into()),
        Some(0.65),
        Some("epubcfi(/6/4!/4/2)".into()),
        Some(anchor.clone()),
    )
    .unwrap();
    assert_eq!(updated.group_name, "宏观");
    assert!(!updated.completed);
    assert_eq!(updated.last_view, "summary");
    assert!((updated.reading_progress - 0.65).abs() < 1e-6);
    assert_eq!(updated.epub_cfi.as_deref(), Some("epubcfi(/6/4!/4/2)"));
    assert_eq!(updated.summary_anchor, Some(anchor));
    assert!(updated.last_opened_at.is_some());

    // Invalid last_view rejected
    assert!(books_update_meta_impl(
        &env.db,
        &imported.id,
        None,
        None,
        Some("invalid".into()),
        None,
        None,
        None
    )
    .is_err());

    // Read EPUB bytes & Cover data URL
    let bytes = books_read_epub_bytes_impl(&env.db, &imported.id).unwrap();
    assert!(!bytes.is_empty());
    let cover_url = books_read_cover_data_url_impl(&env.db, &imported.id)
        .unwrap()
        .expect("cover data url");
    assert!(cover_url.starts_with("data:image/png;base64,"));

    let epub_disk = env.db.resolve_data_subpath(&imported.epub_path).unwrap();
    let cover_disk = env
        .db
        .resolve_data_subpath(imported.cover_path.as_deref().unwrap())
        .unwrap();
    assert!(epub_disk.is_file());
    assert!(cover_disk.is_file());

    // Delete removes DB row, FTS, and local files
    books_delete_impl(&env.db, &imported.id).unwrap();
    assert!(books_get_impl(&env.db, &imported.id).unwrap().is_none());
    assert!(!epub_disk.exists());
    assert!(!cover_disk.exists());
    assert!(book_search_impl(&env.db, &imported.id, "去杠杆", "all")
        .unwrap()
        .is_empty());
}

#[test]
fn test_index_peek_fts5_short_cjk_search_and_chat_count() {
    let env = TestEnv::new();
    let epub_file = env.write_sample_epub("cycle.epub", "周期规律", "作者甲");
    let book = books_import_epub_impl(&env.db, epub_file.to_str().unwrap(), None).unwrap();

    // Ensure index returns cached counts
    let idx1 = book_ensure_index_impl(&env.db, &book.id, false).unwrap();
    assert_eq!(idx1.chapter_count, 3);
    assert!(idx1.block_count >= 10);

    // Clearing index forces re-index via book_ensure_index
    {
        let conn = env.db.lock_conn().unwrap();
        conn.execute("DELETE FROM source_blocks WHERE book_id = ?1", params![book.id])
            .unwrap();
        conn.execute("DELETE FROM chapters WHERE book_id = ?1", params![book.id])
            .unwrap();
        conn.execute(
            "UPDATE books SET indexed_at = NULL WHERE id = ?1",
            params![book.id],
        )
        .unwrap();
    }
    let idx2 = book_ensure_index_impl(&env.db, &book.id, false).unwrap();
    assert_eq!(idx2.block_count, idx1.block_count);
    assert_eq!(idx2.chapter_count, idx1.chapter_count);

    // Force re-index rebuilds even when indexed_at is already set and marks stale unfinished tasks outdated
    {
        let conn = env.db.lock_conn().unwrap();
        conn.execute(
            "DELETE FROM chapters WHERE book_id = ?1 AND spine_index > 0",
            params![book.id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO summary_tasks (
                id, book_id, book_hash, channel, chapter_ids_json, batches_json, status, created_at, updated_at
             ) VALUES ('t_stale_reindex', ?1, 'h1', 'antigravity', '[\"old\"]', '[]', 'pending', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            params![book.id],
        )
        .unwrap();
    }
    let cached_stale = book_ensure_index_impl(&env.db, &book.id, false).unwrap();
    assert!(cached_stale.chapter_count < idx1.chapter_count);
    let idx3 = book_ensure_index_impl(&env.db, &book.id, true).unwrap();
    assert_eq!(idx3.chapter_count, idx1.chapter_count);
    assert_eq!(idx3.block_count, idx1.block_count);
    {
        let conn = env.db.lock_conn().unwrap();
        let stale_status: String = conn
            .query_row(
                "SELECT status FROM summary_tasks WHERE id = 't_stale_reindex'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stale_status, "outdated");
    }

    let chapters = book_chapters_list_impl(&env.db, &book.id).unwrap();
    assert_eq!(chapters.len(), 3);
    assert!(!chapters[1].summarized);

    // Find a source block in chapter 1 for citation peek
    let target_source_id: String = {
        let conn = env.db.lock_conn().unwrap();
        conn.query_row(
            "SELECT id FROM source_blocks WHERE book_id = ?1 AND text_quote LIKE '%和谐去杠杆%' LIMIT 1",
            params![book.id],
            |r| r.get(0),
        )
        .unwrap()
    };

    let peek = book_peek_citation_impl(&env.db, &book.id, &target_source_id, Some(2)).unwrap();
    assert_eq!(peek.source_block.id, target_source_id);
    assert_eq!(peek.chapter_title, "第一节 去杠杆机制");
    assert!(peek.surrounding_blocks.len() >= 3);
    assert!(peek
        .surrounding_blocks
        .iter()
        .any(|b| b.id == target_source_id));

    // Insert summary items atomically with FTS5
    let ch1_id = chapters[1].id.clone();
    let now = now_iso();
    let items = vec![
        SummaryItem {
            id: "card_1".into(),
            book_id: book.id.clone(),
            chapter_id: ch1_id.clone(),
            task_id: "task_1".into(),
            sort_order: 0,
            level: 5,
            topic_label: "宏观经济".into(),
            title: "去杠杆依赖通缩与通胀平衡".into(),
            body: "和谐去杠杆依赖通缩与通胀力量的动态平衡，印钞可对冲名义增长塌方。".into(),
            parent_item_id: None,
            source_ids: vec![target_source_id.clone()],
            related_item_ids: vec![],
            citations: vec![SummaryCitation {
                after: "名义增长塌方。".into(),
                source_ids: vec![target_source_id.clone()],
            }],
            chat_count: None,
        },
        SummaryItem {
            id: "card_2".into(),
            book_id: book.id.clone(),
            chapter_id: ch1_id.clone(),
            task_id: "task_1".into(),
            sort_order: 1,
            level: 6,
            topic_label: "货币政策".into(),
            title: "AI 辅助分析工具".into(),
            body: "定量工具有助于跟踪信用扩张与税制变化。".into(),
            parent_item_id: Some("card_1".into()),
            source_ids: vec![target_source_id.clone()],
            related_item_ids: vec![],
            citations: vec![],
            chat_count: None,
        },
    ];
    {
        let mut conn = env.db.lock_conn().unwrap();
        let tx = conn.transaction().unwrap();
        replace_chapter_summary_items_tx(&tx, &book.id, &ch1_id, &items, &now).unwrap();
        // Add 2 card chat sessions for card_1 (1 with messages, 1 empty draft) + 1 more with messages
        tx.execute(
            "INSERT INTO chat_sessions (id, book_id, scope, title, chapter_id, card_item_id, provider, model_id, reasoning_effort, created_at, updated_at)
             VALUES ('chat_a', ?1, 'card', '讨论1', ?2, 'card_1', 'antigravity', 'm', 'high', ?3, ?3),
                    ('chat_b', ?1, 'card', '讨论2', ?2, 'card_1', 'codex', 'm', 'high', ?3, ?3),
                    ('chat_empty', ?1, 'card', '空会话', ?2, 'card_2', 'codex', 'm', 'high', ?3, ?3)",
            params![book.id, ch1_id, now],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, created_at)
             VALUES ('m1', 'chat_a', 'user', '为什么？', ?1),
                    ('m2', 'chat_a', 'assistant', '因为...', ?1),
                    ('m3', 'chat_b', 'user', '再解释一下', ?1)",
            params![now],
        )
        .unwrap();
        tx.commit().unwrap();
    }

    // Chapters now show summarized = true
    let chapters_after = book_chapters_list_impl(&env.db, &book.id).unwrap();
    assert!(chapters_after[1].summarized);

    // summary_items_list populates chat_count per card (counts non-empty sessions)
    let listed = summary_items_list_impl(&env.db, &book.id).unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, "card_1");
    assert_eq!(listed[0].chat_count, Some(2));
    assert_eq!(listed[1].id, "card_2");
    assert_eq!(listed[1].chat_count, Some(0));

    // FTS5 trigram search (>= 3 chars)
    let hits_fts = book_search_impl(&env.db, &book.id, "去杠杆", "all").unwrap();
    assert!(hits_fts.iter().any(|h| h.kind == "summary" && h.item_id.as_deref() == Some("card_1")));
    assert!(hits_fts.iter().any(|h| h.kind == "source" && h.source_id.as_deref() == Some(target_source_id.as_str())));

    // 2-char CJK LIKE fallback (trigram cannot match < 3 chars!)
    let hits_2char = book_search_impl(&env.db, &book.id, "印钞", "all").unwrap();
    assert!(hits_2char.iter().any(|h| h.kind == "summary"));
    assert!(hits_2char.iter().any(|h| h.kind == "source"));

    // 1-char CJK LIKE fallback
    let hits_1char = book_search_impl(&env.db, &book.id, "税", "summary").unwrap();
    assert_eq!(hits_1char.len(), 1);
    assert_eq!(hits_1char[0].item_id.as_deref(), Some("card_2"));

    // 2-char ASCII case-insensitive LIKE fallback
    let hits_ai = book_search_impl(&env.db, &book.id, "ai", "summary").unwrap();
    assert_eq!(hits_ai.len(), 1);
    assert_eq!(hits_ai[0].item_id.as_deref(), Some("card_2"));

    // Special FTS characters do not cause SQL errors
    let _ = book_search_impl(&env.db, &book.id, "\"clear\" (sentence)*", "source").unwrap();
}

#[test]
fn test_highlights_and_typography_settings() {
    let env = TestEnv::new();
    let epub_file = env.write_sample_epub("hl.epub", "高亮书", "作者乙");
    let book = books_import_epub_impl(&env.db, epub_file.to_str().unwrap(), None).unwrap();

    let h = highlights_create_impl(
        &env.db,
        &book.id,
        "ch_0",
        "epubcfi(/6/4!/4/2/1:0,/1:10)",
        None,
        "一段精彩原文",
        Some("sage".into()),
    )
    .unwrap();
    assert_eq!(h.color, "sage");

    let list = highlights_list_impl(&env.db, &book.id).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, h.id);

    highlights_delete_impl(&env.db, &h.id).unwrap();
    assert!(highlights_list_impl(&env.db, &book.id).unwrap().is_empty());

    // Typography settings defaults & validation (no dark mode, title below/above only, flow/card view mode)
    let defaults = settings_get_typography_impl(&env.db).unwrap();
    assert_eq!(defaults.theme, "sugar");
    assert_eq!(defaults.summary_view_mode, "flow");
    assert!(defaults.show_summary_title);
    assert_eq!(defaults.summary_title_position, "below");
    assert_eq!(defaults.summary_title_color, "default");
    assert!(!defaults.show_topic_label);
    assert_eq!(defaults.citation_font_size, 16);

    let updated = settings_set_typography_impl(
        &env.db,
        TypographySettingsPatch {
            theme: Some("light".into()),
            summary_view_mode: Some("card".into()),
            show_summary_title: Some(false),
            summary_title_position: Some("above".into()),
            summary_title_color: Some("siyuan".into()),
            show_topic_label: Some(true),
            font_size: Some(18),
            citation_font_size: Some(30),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(updated.theme, "light");
    assert_eq!(updated.summary_view_mode, "card");
    assert!(!updated.show_summary_title);
    assert_eq!(updated.summary_title_position, "above");
    assert_eq!(updated.summary_title_color, "siyuan");
    assert!(updated.show_topic_label);
    assert_eq!(updated.font_size, 18);
    assert_eq!(updated.citation_font_size, 24);

    let custom_hex = settings_set_typography_impl(
        &env.db,
        TypographySettingsPatch {
            summary_title_color: Some(" #2E8B57 ".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(custom_hex.summary_title_color, "#2e8b57");

    // Reject dark mode, invalid title position, invalid title color, and invalid summary view mode
    assert!(settings_set_typography_impl(
        &env.db,
        TypographySettingsPatch {
            theme: Some("dark".into()),
            ..Default::default()
        }
    )
    .is_err());
    assert!(settings_set_typography_impl(
        &env.db,
        TypographySettingsPatch {
            summary_title_position: Some("hidden".into()),
            ..Default::default()
        }
    )
    .is_err());
    assert!(settings_set_typography_impl(
        &env.db,
        TypographySettingsPatch {
            summary_title_color: Some("neon-green".into()),
            ..Default::default()
        }
    )
    .is_err());
    assert!(settings_set_typography_impl(
        &env.db,
        TypographySettingsPatch {
            summary_title_color: Some("#123".into()),
            ..Default::default()
        }
    )
    .is_err());
    assert!(settings_set_typography_impl(
        &env.db,
        TypographySettingsPatch {
            summary_view_mode: Some("flashcard-srs".into()),
            ..Default::default()
        }
    )
    .is_err());

    // Backward compatibility: legacy persisted JSON without summaryViewMode / showSummaryTitle / summaryTitleColor
    {
        let conn = env.db.lock_conn().unwrap();
        let legacy_json = r#"{"theme":"sugar","summaryTitlePosition":"below","showTopicLabel":false,"fontSize":16,"lineHeight":1.85,"pageWidth":680,"fontFamily":"serif","epubLayout":"scroll"}"#;
        conn.execute(
            "UPDATE app_settings SET value_json = ?1 WHERE key = 'typography'",
            params![legacy_json],
        )
        .unwrap();
    }
    let legacy_loaded = settings_get_typography_impl(&env.db).unwrap();
    assert_eq!(legacy_loaded.summary_view_mode, "flow");
    assert!(legacy_loaded.show_summary_title);
    assert_eq!(legacy_loaded.summary_title_color, "default");
    assert_eq!(legacy_loaded.citation_font_size, 16);
}

#[test]
fn test_book_completed_done_group_and_legacy_schema_upgrade() {
    let env = TestEnv::new();
    let epub_a = env.write_sample_epub("book_a.epub", "债务危机", "瑞·达利欧");
    let epub_b = env.write_sample_epub("book_b.epub", "芯片战争", "克里斯·米勒");

    let book_a =
        books_import_epub_impl(&env.db, epub_a.to_str().unwrap(), Some("精读".into())).unwrap();
    // Importing with reserved group_name="done" must not pre-assign book_b to "done"
    let book_b =
        books_import_epub_impl(&env.db, epub_b.to_str().unwrap(), Some("done".into())).unwrap();
    assert!(!book_a.completed);
    assert_eq!(book_a.group_name, "精读");
    assert!(!book_b.completed);
    assert_eq!(book_b.group_name, "");

    // Mark book_a as completed: preserves original group_name while moving to done filter
    let done_a = books_update_meta_impl(
        &env.db,
        &book_a.id,
        None,
        Some(true),
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(done_a.completed);
    assert_eq!(done_a.group_name, "精读");

    let done_list = books_list_impl(&env.db, None, Some("done".into())).unwrap();
    assert_eq!(done_list.len(), 1);
    assert_eq!(done_list[0].id, book_a.id);

    let intensive_list = books_list_impl(&env.db, None, Some("精读".into())).unwrap();
    assert!(intensive_list.is_empty());

    // Unmarking restores book_a to its original group and removes it from done
    let restored_a = books_update_meta_impl(
        &env.db,
        &book_a.id,
        None,
        Some(false),
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(!restored_a.completed);
    assert_eq!(restored_a.group_name, "精读");
    assert!(books_list_impl(&env.db, None, Some("done".into()))
        .unwrap()
        .is_empty());
    assert_eq!(
        books_list_impl(&env.db, None, Some("精读".into()))
            .unwrap()
            .len(),
        1
    );

    // Passing group_name="Done" maps to completed=true without erasing original group
    let via_group = books_update_meta_impl(
        &env.db,
        &book_a.id,
        Some("Done".into()),
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(via_group.completed);
    assert_eq!(via_group.group_name, "精读");

    // Legacy DB row with group_name='done' and completed=0 still shows in done and clears cleanly on unmark
    {
        let conn = env.db.lock_conn().unwrap();
        conn.execute(
            "UPDATE books SET group_name = 'done', completed = 0 WHERE id = ?1",
            params![book_b.id],
        )
        .unwrap();
    }
    let done_with_legacy = books_list_impl(&env.db, None, Some("done".into())).unwrap();
    assert_eq!(done_with_legacy.len(), 2);

    let cleared_b = books_update_meta_impl(
        &env.db,
        &book_b.id,
        None,
        Some(false),
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(!cleared_b.completed);
    assert_eq!(cleared_b.group_name, "");

    // Reserved group_name="默认" normalizes to "" and books_list("默认") returns only ungrouped active books
    let epub_c = env.write_sample_epub("book_c.epub", "系统之美", "德内拉·梅多斯");
    let book_c =
        books_import_epub_impl(&env.db, epub_c.to_str().unwrap(), Some("默认".into())).unwrap();
    assert_eq!(book_c.group_name, "");
    let default_list = books_list_impl(&env.db, None, Some("默认".into())).unwrap();
    let default_ids: Vec<&str> = default_list.iter().map(|b| b.id.as_str()).collect();
    assert!(default_ids.contains(&book_b.id.as_str()));
    assert!(default_ids.contains(&book_c.id.as_str()));
    assert!(!default_ids.contains(&book_a.id.as_str()));

    let moved_a_to_default = books_update_meta_impl(
        &env.db,
        &book_a.id,
        Some("默认".into()),
        Some(false),
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(moved_a_to_default.group_name, "");
    let default_list_after = books_list_impl(&env.db, None, Some("默认".into())).unwrap();
    assert_eq!(default_list_after.len(), 3);

    // Opening a legacy database created without the `completed` column upgrades cleanly
    let legacy_dir =
        std::env::temp_dir().join(format!("folio-legacy-schema-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&legacy_dir).unwrap();
    let legacy_db_path = legacy_dir.join("folio.db");
    {
        let raw_conn = rusqlite::Connection::open(&legacy_db_path).unwrap();
        raw_conn
            .execute_batch(
                "CREATE TABLE books (
                    id TEXT PRIMARY KEY,
                    file_hash TEXT NOT NULL,
                    title TEXT NOT NULL,
                    author TEXT NOT NULL DEFAULT '',
                    publisher TEXT NOT NULL DEFAULT '',
                    language TEXT NOT NULL DEFAULT 'zh-CN',
                    cover_path TEXT,
                    epub_path TEXT NOT NULL,
                    group_name TEXT NOT NULL DEFAULT '',
                    last_view TEXT NOT NULL DEFAULT 'auto',
                    reading_progress REAL NOT NULL DEFAULT 0.0,
                    epub_cfi TEXT,
                    summary_anchor TEXT,
                    indexed_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    last_opened_at TEXT
                 );
                 INSERT INTO books (id, file_hash, title, epub_path, group_name, created_at, updated_at)
                 VALUES ('legacy_1', 'h1', '旧库书', 'books/legacy_1.epub', '精读', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
            )
            .unwrap();
    }
    let upgraded_db = DbState::open(&legacy_db_path).expect("upgrade legacy db");
    let legacy_book = books_get_impl(&upgraded_db, "legacy_1")
        .unwrap()
        .expect("legacy book exists");
    assert!(!legacy_book.completed);
    assert_eq!(legacy_book.group_name, "精读");
    drop(upgraded_db);
    let _ = std::fs::remove_dir_all(&legacy_dir);
}

#[test]
fn test_empty_summary_chapter_marks_summarized_and_backfills_legacy_tasks() {
    let env = TestEnv::new();
    let epub_path = env.write_sample_epub("craft.epub", "研究是一门艺术", "韦恩·布斯");
    let book = books_import_epub_impl(&env.db, epub_path.to_str().unwrap(), None).unwrap();
    let chapters = book_chapters_list_impl(&env.db, &book.id).unwrap();
    assert!(chapters.len() >= 2);
    let ch0 = chapters[0].clone();
    let ch1 = chapters[1].clone();

    // Committing an empty items array for a heading-only chapter marks it summarized,
    // while keeping book.summarized_chapters = 0 until at least one actual card exists.
    {
        let mut conn = env.db.lock_conn().unwrap();
        crate::ai::validator::commit_chapter_summary_items(
            &mut conn,
            &book.id,
            &ch0.id,
            "task_empty_1",
            &[],
        )
        .unwrap();
    }
    let chs_after_empty = book_chapters_list_impl(&env.db, &book.id).unwrap();
    assert!(chs_after_empty[0].summarized);
    assert!(!chs_after_empty[1].summarized);
    let book_only_empty = books_get_impl(&env.db, &book.id).unwrap().unwrap();
    assert_eq!(book_only_empty.card_count, 0);
    assert_eq!(book_only_empty.summarized_chapters, 0);

    // Once another chapter has real summary cards, book.summarized_chapters counts both.
    let now = now_iso();
    {
        let mut conn = env.db.lock_conn().unwrap();
        let tx = conn.transaction().unwrap();
        let items = vec![SummaryItem {
            id: "n1".into(),
            book_id: book.id.clone(),
            chapter_id: ch1.id.clone(),
            task_id: "task_real_1".into(),
            sort_order: 0,
            level: 5,
            topic_label: "研究方法".into(),
            title: "研究的核心目标".into(),
            body: "研究帮助人们提出并回答值得关注的问题。".into(),
            parent_item_id: None,
            source_ids: vec![],
            related_item_ids: vec![],
            citations: vec![],
            chat_count: None,
        }];
        replace_chapter_summary_items_tx(&tx, &book.id, &ch1.id, &items, &now).unwrap();
        tx.commit().unwrap();
    }
    let book_with_cards = books_get_impl(&env.db, &book.id).unwrap().unwrap();
    assert_eq!(book_with_cards.card_count, 1);
    assert_eq!(book_with_cards.summarized_chapters, 2);

    // Re-indexing chapters preserves summarized_at for heading-only chapters with matching IDs.
    {
        let mut conn = env.db.lock_conn().unwrap();
        let tx = conn.transaction().unwrap();
        crate::db::replace_book_index_tx(&tx, &book.id, &chapters, &[], &now).unwrap();
        tx.commit().unwrap();
    }
    let chs_after_reindex = book_chapters_list_impl(&env.db, &book.id).unwrap();
    assert!(chs_after_reindex[0].summarized);
    assert!(chs_after_reindex[1].summarized);

    // Legacy DB upgrade without `chapters.summarized_at` backfills ready 0-item task batches.
    let legacy_dir =
        std::env::temp_dir().join(format!("folio-legacy-chapters-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&legacy_dir).unwrap();
    let legacy_db_path = legacy_dir.join("folio.db");
    {
        let raw = rusqlite::Connection::open(&legacy_db_path).unwrap();
        raw.execute_batch(
            "CREATE TABLE books (
                id TEXT PRIMARY KEY,
                file_hash TEXT NOT NULL,
                title TEXT NOT NULL,
                author TEXT NOT NULL DEFAULT '',
                publisher TEXT NOT NULL DEFAULT '',
                language TEXT NOT NULL DEFAULT 'zh-CN',
                cover_path TEXT,
                epub_path TEXT NOT NULL,
                group_name TEXT NOT NULL DEFAULT '',
                completed INTEGER NOT NULL DEFAULT 0,
                last_view TEXT NOT NULL DEFAULT 'auto',
                reading_progress REAL NOT NULL DEFAULT 0.0,
                epub_cfi TEXT,
                summary_anchor TEXT,
                indexed_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                last_opened_at TEXT
             );
             CREATE TABLE chapters (
                id TEXT NOT NULL,
                book_id TEXT NOT NULL,
                spine_index INTEGER NOT NULL,
                spine_href TEXT NOT NULL,
                title TEXT NOT NULL,
                depth INTEGER NOT NULL DEFAULT 0,
                from_toc INTEGER NOT NULL DEFAULT 1,
                block_count INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (book_id, id)
             );
             CREATE TABLE summary_items (
                book_id TEXT NOT NULL,
                chapter_id TEXT NOT NULL,
                item_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                sort_order INTEGER NOT NULL,
                level INTEGER NOT NULL,
                topic_label TEXT NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                parent_item_id TEXT,
                source_ids_json TEXT NOT NULL,
                related_ids_json TEXT NOT NULL DEFAULT '[]',
                citations_json TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (book_id, chapter_id, item_id)
             );
             CREATE TABLE summary_tasks (
                id TEXT PRIMARY KEY,
                book_id TEXT NOT NULL,
                book_hash TEXT NOT NULL,
                channel TEXT NOT NULL,
                model_id TEXT NOT NULL DEFAULT '',
                reasoning_effort TEXT NOT NULL DEFAULT '',
                prompt_hash TEXT NOT NULL DEFAULT '',
                chapter_ids_json TEXT NOT NULL,
                batches_json TEXT NOT NULL,
                status TEXT NOT NULL,
                error TEXT,
                workspace_path TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
             );
             INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('b1', 'h1', '研究是一门艺术', 'books/b1.epub', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
             INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count) VALUES
                ('ch_part', 'b1', 0, 'p1.xhtml', '第一部分 研究、研究人员、读者', 0, 1, 2),
                ('ch_body', 'b1', 1, 'c1.xhtml', '谁需要做研究？', 1, 1, 30),
                ('ch_pending', 'b1', 2, 'c2.xhtml', '未完成章节', 1, 1, 15),
                ('ch_outdated', 'b1', 3, 'c3.xhtml', '过期任务章节', 1, 1, 2);
             INSERT INTO summary_items (
                book_id, chapter_id, item_id, task_id, sort_order, level, topic_label, title, body,
                parent_item_id, source_ids_json, related_ids_json, citations_json, updated_at
             ) VALUES (
                'b1', 'ch_body', 'item_1', 't_active', 0, 5, '研究', '谁需要做研究', '正文内容。',
                NULL, '[]', '[]', '[]', '2026-01-02T00:00:00Z'
             );",
        )
        .unwrap();

        let active_batches = serde_json::json!([
            {
                "id": "batch_0",
                "chapterId": "ch_part",
                "kind": "extract",
                "sourceIds": ["s1", "s2"],
                "inputBatchIds": [],
                "status": "ready",
                "items": []
            },
            {
                "id": "batch_1",
                "chapterId": "ch_body",
                "kind": "extract",
                "sourceIds": ["s3"],
                "inputBatchIds": [],
                "status": "ready",
                "items": []
            },
            {
                "id": "batch_2",
                "chapterId": "ch_pending",
                "kind": "extract",
                "sourceIds": ["s4"],
                "inputBatchIds": [],
                "status": "pending",
                "items": []
            }
        ])
        .to_string();
        raw.execute(
            "INSERT INTO summary_tasks (
                id, book_id, book_hash, channel, chapter_ids_json, batches_json, status, created_at, updated_at
             ) VALUES ('t_active', 'b1', 'h1', 'antigravity', '[\"ch_part\",\"ch_body\",\"ch_pending\"]', ?1, 'pending', '2026-01-02T00:00:00Z', '2026-01-02T01:00:00Z')",
            params![active_batches],
        )
        .unwrap();

        let outdated_batches = serde_json::json!([
            {
                "id": "batch_0",
                "chapterId": "ch_outdated",
                "kind": "extract",
                "sourceIds": ["s5"],
                "inputBatchIds": [],
                "status": "ready",
                "items": []
            }
        ])
        .to_string();
        raw.execute(
            "INSERT INTO summary_tasks (
                id, book_id, book_hash, channel, chapter_ids_json, batches_json, status, created_at, updated_at
             ) VALUES ('t_old', 'b1', 'h1', 'antigravity', '[\"ch_outdated\"]', ?1, 'outdated', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z')",
            params![outdated_batches],
        )
        .unwrap();
    }

    let upgraded = DbState::open(&legacy_db_path).expect("upgrade legacy chapters db");
    let upgraded_chs = book_chapters_list_impl(&upgraded, "b1").unwrap();
    assert_eq!(upgraded_chs.len(), 4);
    assert!(upgraded_chs[0].summarized, "ch_part ready with [] should backfill as summarized");
    assert!(upgraded_chs[1].summarized, "ch_body with card should be summarized");
    assert!(!upgraded_chs[2].summarized, "ch_pending must stay unsummarized");
    assert!(!upgraded_chs[3].summarized, "ch_outdated from outdated task must stay unsummarized");

    let upgraded_book = books_get_impl(&upgraded, "b1").unwrap().unwrap();
    assert_eq!(upgraded_book.card_count, 1);
    assert_eq!(upgraded_book.summarized_chapters, 2);

    drop(upgraded);
    let _ = std::fs::remove_dir_all(&legacy_dir);
}

#[test]
fn summary_items_chat_count_is_scoped_by_chapter_when_item_ids_collide() {
    let env = TestEnv::new();
    let epub_file = env.write_sample_epub("dup-chat.epub", "跨章重名测试", "测试作者");
    let book = books_import_epub_impl(&env.db, epub_file.to_str().unwrap(), None).unwrap();
    let chapters = book_chapters_list_impl(&env.db, &book.id).unwrap();
    assert!(chapters.len() >= 2);
    let ch_a = chapters[0].id.clone();
    let ch_b = chapters[1].id.clone();
    let now = now_iso();

    let make_card = |chapter_id: &str, title: &str| SummaryItem {
        id: "batch_0:b0_1".into(),
        book_id: book.id.clone(),
        chapter_id: chapter_id.into(),
        task_id: "task_x".into(),
        sort_order: 0,
        level: 5,
        topic_label: "主题".into(),
        title: title.into(),
        body: "正文内容。".into(),
        parent_item_id: None,
        source_ids: vec![],
        related_item_ids: vec![],
        citations: vec![],
        chat_count: None,
    };

    {
        let mut conn = env.db.lock_conn().unwrap();
        let tx = conn.transaction().unwrap();
        replace_chapter_summary_items_tx(&tx, &book.id, &ch_a, &[make_card(&ch_a, "前章卡片")], &now)
            .unwrap();
        replace_chapter_summary_items_tx(&tx, &book.id, &ch_b, &[make_card(&ch_b, "后章卡片")], &now)
            .unwrap();

        // Bind a non-empty card chat strictly to ch_a's `batch_0:b0_1`
        tx.execute(
            "INSERT INTO chat_sessions (id, book_id, scope, title, chapter_id, card_item_id, provider, model_id, reasoning_effort, created_at, updated_at)
             VALUES ('chat_ch_a', ?1, 'card', '前章追问', ?2, 'batch_0:b0_1', 'antigravity', 'm', 'high', ?3, ?3)",
            params![book.id, ch_a, now],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, created_at)
             VALUES ('msg_1', 'chat_ch_a', 'user', '问题', ?1)",
            params![now],
        )
        .unwrap();
        tx.commit().unwrap();
    }

    let listed = summary_items_list_impl(&env.db, &book.id).unwrap();
    let card_a = listed.iter().find(|it| it.chapter_id == ch_a).unwrap();
    let card_b = listed.iter().find(|it| it.chapter_id == ch_b).unwrap();
    assert_eq!(card_a.chat_count, Some(1));
    assert_eq!(card_b.chat_count, Some(0));
}

#[test]
fn book_peek_citation_preserves_expanded_window_and_completes_edge_paragraphs() {
    let env = TestEnv::new();
    let now = now_iso();
    {
        let conn = env.db.lock_conn().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, author, epub_path, created_at, updated_at)
             VALUES ('b_peek', 'hash_peek', '乡土中国', '费孝通', 'test.epub', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES ('ch_1', 'b_peek', 0, 'ch1.xhtml', '乡土本色', 0, 1, 36)",
            [],
        )
        .unwrap();
        // 36 sentences across 12 paragraphs (3 sentences per paragraph)
        for idx in 0..36_i64 {
            let block_idx = idx / 3;
            conn.execute(
                "INSERT INTO source_blocks (
                    id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index,
                    occurrence, xpath, text_quote, text_hash
                 ) VALUES (
                    ?1, 'b_peek', 'hash_peek', 'ch_1', 0, '乡土本色',
                    '乡土本色', 'ch1.xhtml', ?2, ?3,
                    0, ?4, ?5, ?6
                 )",
                params![
                    format!("src_{idx}"),
                    block_idx,
                    idx,
                    format!("/html/body/p[{}]", block_idx + 1),
                    format!("第 {} 句原文内容。", idx + 1),
                    format!("th_{idx}"),
                ],
            )
            .unwrap();
        }
    }

    // Near chapter start (sentence #4 -> src_3) with default radius gets the full 36-sentence chapter
    let default_peek = book_peek_citation_impl(&env.db, "b_peek", "src_3", None).unwrap();
    assert_eq!(default_peek.source_block.id, "src_3");
    assert_eq!(default_peek.surrounding_blocks.len(), 36);

    // Near chapter start with radius=5 preserves >= 11 sentences and finishes the trailing paragraph
    let near_start = book_peek_citation_impl(&env.db, "b_peek", "src_3", Some(5)).unwrap();
    assert_eq!(near_start.surrounding_blocks.first().unwrap().id, "src_0");
    assert!(near_start.surrounding_blocks.len() >= 11);
    assert_eq!(
        near_start.surrounding_blocks.last().unwrap().sentence_index % 3,
        2,
        "trailing edge paragraph should not be cut mid-paragraph"
    );

    // Mid-chapter (src_18) with radius=4 completes both leading and trailing edge paragraphs
    let mid = book_peek_citation_impl(&env.db, "b_peek", "src_18", Some(4)).unwrap();
    assert_eq!(mid.surrounding_blocks.first().unwrap().sentence_index % 3, 0);
    assert_eq!(mid.surrounding_blocks.last().unwrap().sentence_index % 3, 2);
}

#[test]
fn test_book_figures_persistence_lazy_backfill_peek_fts_and_body_update() {
    use crate::ai::regenerate::update_summary_item_body_in_db;
    use crate::db::books::books_read_epub_image_data_url_impl;
    use crate::db::index_search::book_figures_list_impl;
    use crate::epub::tests::build_illustrated_epub_bytes;

    let env = TestEnv::new();
    let epub_file = env.root.join("systems.epub");
    std::fs::write(&epub_file, build_illustrated_epub_bytes()).unwrap();

    let book = books_import_epub_impl(&env.db, epub_file.to_str().unwrap(), None).unwrap();
    let chapters = book_chapters_list_impl(&env.db, &book.id).unwrap();
    let ch1_id = chapters[0].id.clone();

    // 1. Figures indexed on import
    let figs = book_figures_list_impl(&env.db, &book.id, Some(&ch1_id)).unwrap();
    assert_eq!(figs.len(), 3);
    assert_eq!(figs[0].zip_path, "OEBPS/images/fig1.png");

    // 2. Legacy book simulation (figures_indexed_at = NULL & empty table) triggers lazy backfill
    {
        let conn = env.db.lock_conn().unwrap();
        conn.execute("DELETE FROM book_figures WHERE book_id = ?1", params![book.id])
            .unwrap();
        conn.execute(
            "UPDATE books SET figures_indexed_at = NULL WHERE id = ?1",
            params![book.id],
        )
        .unwrap();
    }
    let backfilled = book_figures_list_impl(&env.db, &book.id, None).unwrap();
    assert_eq!(backfilled.len(), 3);
    {
        let conn = env.db.lock_conn().unwrap();
        let ts: Option<String> = conn
            .query_row(
                "SELECT figures_indexed_at FROM books WHERE id = ?1",
                params![book.id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(ts.is_some());
    }

    // 3. Streaming image read succeeds for valid asset and rejects traversal
    let data_url = books_read_epub_image_data_url_impl(&env.db, &book.id, "OEBPS/images/fig1.png")
        .unwrap()
        .expect("png data url");
    assert!(data_url.starts_with("data:image/png;base64,"));
    assert!(books_read_epub_image_data_url_impl(&env.db, &book.id, "../secret.png").is_err());

    // 4. Citation peek returns surrounding_figures anchored near the cited block
    let src_id: String = {
        let conn = env.db.lock_conn().unwrap();
        conn.query_row(
            "SELECT id FROM source_blocks WHERE book_id = ?1 AND text_quote LIKE '%存量用方框表示%' LIMIT 1",
            params![book.id],
            |r| r.get(0),
        )
        .unwrap()
    };
    let peek = book_peek_citation_impl(&env.db, &book.id, &src_id, Some(6)).unwrap();
    assert!(
        peek.surrounding_figures
            .iter()
            .any(|f| f.zip_path == "OEBPS/images/fig1.png"),
        "peek should include figure anchored near cited paragraph"
    );

    // 5. FTS5 and snippets strip folio-epub:// URLs while keeping captions & prose searchable
    let now = now_iso();
    let card = SummaryItem {
        id: "card_fig".into(),
        book_id: book.id.clone(),
        chapter_id: ch1_id.clone(),
        task_id: "t1".into(),
        sort_order: 0,
        level: 5,
        topic_label: "系统思考".into(),
        title: "存量流量图图示".into(),
        body: "存量用方框表示，流量用带箭头水管表示。\n\n![图 1 存量与带水龙头的流量](folio-epub://OEBPS/images/fig1.png)".into(),
        parent_item_id: None,
        source_ids: vec![src_id.clone()],
        related_item_ids: vec![],
        citations: vec![SummaryCitation {
            after: "带箭头水管表示。".into(),
            source_ids: vec![src_id.clone()],
        }],
        chat_count: None,
    };
    {
        let mut conn = env.db.lock_conn().unwrap();
        let tx = conn.transaction().unwrap();
        replace_chapter_summary_items_tx(&tx, &book.id, &ch1_id, &[card], &now).unwrap();
        tx.commit().unwrap();
    }
    assert!(book_search_impl(&env.db, &book.id, "folio-epub", "summary")
        .unwrap()
        .is_empty());
    let caption_hits = book_search_impl(&env.db, &book.id, "水龙头", "summary").unwrap();
    assert_eq!(caption_hits.len(), 1);
    assert!(!caption_hits[0].snippet.contains("folio-epub://"));

    // 6. Manual body update preserves citations, rejects broken citations or unsafe URLs
    let mut conn = env.db.lock_conn().unwrap();
    let updated_body = "存量用方框表示，流量用带箭头水管表示。\n\n![图 1 存量](folio-epub://OEBPS/images/fig1.png)\n\n![图 2 云朵](folio-epub://OEBPS/images/fig2.png)";
    let updated = update_summary_item_body_in_db(
        &mut conn,
        &book.id,
        &ch1_id,
        "card_fig",
        updated_body,
    )
    .unwrap();
    assert_eq!(updated.body, updated_body);
    assert_eq!(updated.citations.len(), 1);

    // Unsafe traversal URL rejected
    assert!(update_summary_item_body_in_db(
        &mut conn,
        &book.id,
        &ch1_id,
        "card_fig",
        "存量用方框表示，流量用带箭头水管表示。\n\n![坏](folio-epub://../etc/passwd)",
    )
    .is_err());

    // Deleting prose that breaks citations[].after rejected
    assert!(update_summary_item_body_in_db(
        &mut conn,
        &book.id,
        &ch1_id,
        "card_fig",
        "完全改写掉了引用锚点。",
    )
    .is_err());
}

#[test]
fn book_peek_citation_completes_table_rows_and_preserves_headers_for_deep_rows() {
    let env = TestEnv::new();
    let now = now_iso();
    {
        let conn = env.db.lock_conn().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, author, epub_path, created_at, updated_at)
             VALUES ('b_tbl', 'hash_tbl', '文献台账', '研究者', 'tbl.epub', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES ('ch_thead', 'b_tbl', 0, 'ch1.xhtml', '带表头台账', 0, 1, 100),
                    ('ch_direct', 'b_tbl', 1, 'ch2.xhtml', '无thead表', 0, 1, 60),
                    ('ch_rowhdr', 'b_tbl', 2, 'ch3.xhtml', '行头表', 0, 1, 60)",
            [],
        )
        .unwrap();

        let insert_block = |conn: &rusqlite::Connection,
                            id: &str,
                            ch_id: &str,
                            ch_idx: i64,
                            blk_idx: i64,
                            xpath: &str,
                            quote: &str| {
            conn.execute(
                "INSERT INTO source_blocks (
                    id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index,
                    occurrence, xpath, text_quote, text_hash
                 ) VALUES (
                    ?1, 'b_tbl', 'hash_tbl', ?2, ?3, '测试章',
                    '测试章', 'ch.xhtml', ?4, 0,
                    0, ?5, ?6, ?1
                 )",
                params![id, ch_id, ch_idx, blk_idx, xpath, quote],
            )
            .unwrap();
        };

        // 1. Standard table with <thead> (6 cols x 15 body rows)
        let mut blk = 0_i64;
        insert_block(&conn, "p_before", "ch_thead", 0, blk, "/html[1]/body[1]/p[1]", "表前说明。");
        blk += 1;
        for c in 1..=6 {
            insert_block(
                &conn,
                &format!("th_{c}"),
                "ch_thead",
                0,
                blk,
                &format!("/html[1]/body[1]/table[1]/thead[1]/tr[1]/th[{c}]"),
                &format!("列头{c}"),
            );
            blk += 1;
        }
        for r in 1..=15 {
            for c in 1..=6 {
                insert_block(
                    &conn,
                    &format!("r{r}_c{c}"),
                    "ch_thead",
                    0,
                    blk,
                    &format!("/html[1]/body[1]/table[1]/tbody[1]/tr[{r}]/td[{c}]"),
                    &format!("行{r}列{c}"),
                );
                blk += 1;
            }
        }
        insert_block(&conn, "p_after", "ch_thead", 0, blk, "/html[1]/body[1]/p[2]", "表后总结。");

        // 2. Direct table without <thead> where tr[1] is all <th> (4 cols x 12 rows)
        let mut d_blk = 0_i64;
        for c in 1..=4 {
            insert_block(
                &conn,
                &format!("d_th_{c}"),
                "ch_direct",
                1,
                d_blk,
                &format!("/html[1]/body[1]/table[1]/tr[1]/th[{c}]"),
                &format!("标题{c}"),
            );
            d_blk += 1;
        }
        for r in 2..=12 {
            for c in 1..=4 {
                insert_block(
                    &conn,
                    &format!("d_r{r}_c{c}"),
                    "ch_direct",
                    1,
                    d_blk,
                    &format!("/html[1]/body[1]/table[1]/tr[{r}]/td[{c}]"),
                    &format!("值{r}_{c}"),
                );
                d_blk += 1;
            }
        }

        // 3. Row-header table without <thead> where every row starts with <th> + 3 <td>s
        let mut rh_blk = 0_i64;
        for r in 1..=12 {
            insert_block(
                &conn,
                &format!("rh_r{r}_h"),
                "ch_rowhdr",
                2,
                rh_blk,
                &format!("/html[1]/body[1]/table[1]/tr[{r}]/th[1]"),
                &format!("项目{r}"),
            );
            rh_blk += 1;
            for c in 1..=3 {
                insert_block(
                    &conn,
                    &format!("rh_r{r}_d{c}"),
                    "ch_rowhdr",
                    2,
                    rh_blk,
                    &format!("/html[1]/body[1]/table[1]/tr[{r}]/td[{c}]"),
                    &format!("数{r}_{c}"),
                );
                rh_blk += 1;
            }
        }
    }

    // Deep row in <thead> table: prepends all 6 header cells and completes both edge rows
    let peek_thead = book_peek_citation_impl(&env.db, "b_tbl", "r12_c4", Some(8)).unwrap();
    let ids: Vec<&str> = peek_thead.surrounding_blocks.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(&ids[..6], &["th_1", "th_2", "th_3", "th_4", "th_5", "th_6"]);
    assert!(ids.contains(&"r12_c4"));
    // First body block after headers must start at col 1, last body block must end at col 6
    assert!(
        ids[6].ends_with("_c1"),
        "leading body row must not be sliced mid-row, got {}",
        ids[6]
    );
    assert!(
        ids.last().unwrap().ends_with("_c6"),
        "trailing body row must not be sliced mid-row, got {}",
        ids.last().unwrap()
    );
    // Strict ascending block_index order with no duplicates
    for pair in peek_thead.surrounding_blocks.windows(2) {
        assert!(pair[0].block_index < pair[1].block_index);
    }

    // Direct all-<th> header table: prepends tr[1] headers for deep row
    let peek_direct = book_peek_citation_impl(&env.db, "b_tbl", "d_r10_c2", Some(5)).unwrap();
    let d_ids: Vec<&str> = peek_direct.surrounding_blocks.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(&d_ids[..4], &["d_th_1", "d_th_2", "d_th_3", "d_th_4"]);
    assert!(d_ids[4].ends_with("_c1"));
    assert!(d_ids.last().unwrap().ends_with("_c4"));

    // Row-header table (mixed th+td on row 1): does NOT falsely prepend row 1 as column headers,
    // while still completing edge rows cleanly
    let peek_rh = book_peek_citation_impl(&env.db, "b_tbl", "rh_r10_d2", Some(5)).unwrap();
    let rh_ids: Vec<&str> = peek_rh.surrounding_blocks.iter().map(|b| b.id.as_str()).collect();
    assert!(!rh_ids.contains(&"rh_r1_h"));
    assert!(rh_ids.first().unwrap().ends_with("_h"));
    assert!(rh_ids.last().unwrap().ends_with("_d3"));
}

#[test]
fn legacy_chat_messages_table_is_upgraded_with_attachments_json() {
    let root = std::env::temp_dir().join(format!("folio-db-legacy-chat-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&root).unwrap();
    let db_path = root.join("folio.db");

    // Build a legacy DB whose chat_messages lacks attachments_json
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE chat_messages (
                 id                    TEXT PRIMARY KEY,
                 session_id            TEXT NOT NULL,
                 role                  TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
                 content               TEXT NOT NULL,
                 source_ids_json       TEXT NOT NULL DEFAULT '[]',
                 external_sources_json TEXT NOT NULL DEFAULT '[]',
                 created_at            TEXT NOT NULL
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, created_at)
             VALUES ('msg_legacy', 'chat_legacy', 'user', '旧消息', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    // Opening through DbState should migrate the schema in place
    let db = DbState::open(&db_path).expect("open and migrate legacy db");
    {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn.prepare("PRAGMA table_info(chat_messages)").unwrap();
        let cols: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert!(
            cols.iter().any(|c| c == "attachments_json"),
            "attachments_json column must be added, got {cols:?}"
        );

        // Existing rows default to an empty attachment array
        let value: String = conn
            .query_row(
                "SELECT attachments_json FROM chat_messages WHERE id = 'msg_legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(value, "[]");
    }

    // Re-opening is idempotent
    drop(db);
    let db2 = DbState::open(&db_path).expect("reopen migrated db");
    drop(db2);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn book_source_order_tracks_true_contiguity_across_block_gaps_and_span_peek_covers_entire_range() {
    let env = TestEnv::new();
    let now = now_iso();
    {
        let conn = env.db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('b_span', 'h_span', '故事', 'books/b_span.epub', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES ('ch_1', 'b_span', 0, 'ch1.xhtml', '第一章', 0, 1, 20),
                    ('ch_2', 'b_span', 1, 'ch2.xhtml', '第二章', 0, 1, 2)",
            [],
        )
        .unwrap();

        // Insert 20 sentences across paragraphs with an intentional gap in block_index (block 2 skipped)
        // para 0 (block 0): s0, s1
        // para 1 (block 1): s2, s3
        // (block 2 skipped as empty/image)
        // para 2 (block 3): s4, s5
        // para 3..9 (blocks 4..10): s6..s19 (2 sentences each)
        let mut seq = 0usize;
        for &blk in &[0i64, 1, 3, 4, 5, 6, 7, 8, 9, 10] {
            for sent in 0..2i64 {
                conn.execute(
                    "INSERT INTO source_blocks (
                        id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                        logical_chapter_title, spine_href, block_index, sentence_index,
                        occurrence, xpath, text_quote, text_hash
                     ) VALUES (?1, 'b_span', 'h_span', 'ch_1', 0, '第一章', '第一章', 'ch1.xhtml', ?2, ?3, 0, ?4, ?5, ?6)",
                    params![
                        format!("s_{seq}"),
                        blk,
                        sent,
                        format!("/html[1]/body[1]/p[{}]", blk + 1),
                        format!("第 {seq} 句正文。"),
                        format!("hash_{seq}"),
                    ],
                )
                .unwrap();
                seq += 1;
            }
        }
        // Another chapter block starts at order_index 0 independently
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
             ) VALUES ('c2_0', 'b_span', 'h_span', 'ch_2', 1, '第二章', '第二章', 'ch2.xhtml', 0, 0, 0, '/html[1]/body[1]/p[1]', '第二章第一句。', 'hash_c2_0')",
            [],
        )
        .unwrap();

        let item = SummaryItem {
            id: "card_span".into(),
            book_id: "b_span".into(),
            chapter_id: "ch_1".into(),
            task_id: "task_span".into(),
            sort_order: 0,
            level: 5,
            topic_label: "叙事".into(),
            title: "连续段落测试".into(),
            body: "横跨空块间隙的连续段落。".into(),
            parent_item_id: None,
            source_ids: vec!["s_2".into(), "s_3".into(), "s_4".into(), "s_5".into()],
            related_item_ids: vec![],
            citations: vec![SummaryCitation {
                after: "连续段落。".into(),
                source_ids: vec!["s_2".into(), "s_3".into(), "s_4".into(), "s_5".into()],
            }],
            chat_count: None,
        };
        drop(conn);
        let mut conn = env.db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        replace_chapter_summary_items_tx(&tx, "b_span", "ch_1", &[item], &now).unwrap();
        tx.commit().unwrap();
    }

    // 1. Default query resolves all summary-referenced source_ids, proving s_3 (block 1, sent 1)
    //    and s_4 (block 3, sent 0) are strictly adjacent (order_index 3 and 4) despite skipped block 2.
    let order = book_source_order_impl(&env.db, "b_span", None).unwrap();
    assert_eq!(order.len(), 4);
    assert_eq!(order["s_2"].chapter_id, "ch_1");
    assert_eq!(order["s_2"].order_index, 2);
    assert_eq!(order["s_3"].order_index, 3);
    assert_eq!(order["s_4"].order_index, 4);
    assert_eq!(order["s_5"].order_index, 5);

    // 2. Explicit source_ids filter supports cross-chapter queries with per-chapter 0-based order
    let explicit = book_source_order_impl(
        &env.db,
        "b_span",
        Some(&["s_10".to_string(), "c2_0".to_string()]),
    )
    .unwrap();
    assert_eq!(explicit["s_10"].chapter_id, "ch_1");
    assert_eq!(explicit["s_10"].order_index, 10);
    assert_eq!(explicit["c2_0"].chapter_id, "ch_2");
    assert_eq!(explicit["c2_0"].order_index, 0);

    // 3. Span peek with a small radius (radius = 2) and a 10-sentence span (s_4..=s_13)
    //    must include the ENTIRE span plus balanced leading/trailing context (never clipping the tail).
    let span_ids: Vec<String> = (4..=13).map(|i| format!("s_{i}")).collect();
    let peek = book_peek_citation_span_impl(&env.db, "b_span", "s_4", Some(&span_ids), Some(2)).unwrap();
    assert_eq!(peek.source_block.id, "s_4");
    let got_ids: Vec<&str> = peek.surrounding_blocks.iter().map(|b| b.id.as_str()).collect();
    for expected in &span_ids {
        assert!(
            got_ids.contains(&expected.as_str()),
            "span peek must contain {expected}, got {got_ids:?}"
        );
    }
    assert!(got_ids.contains(&"s_2"), "leading context included");
    assert!(got_ids.contains(&"s_15"), "trailing context included");
}
