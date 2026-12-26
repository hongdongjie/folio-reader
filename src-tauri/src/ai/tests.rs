use crate::ai::agy_acp::{
    build_agy_prompt_blocks, evaluate_agy_permission, fallback_agy_models, group_agy_models,
    resolve_agy_runtime_model, AgyAvailableModel, AgyPolicy,
};
use crate::ai::chat::{
    create_chat_session, extract_chat_citations, insert_chat_message, list_chat_messages,
    list_chat_sessions, materialize_chat_attachments, prepare_chat_turn_workspace,
    read_chat_attachment_data_url, search_relevant_source_blocks, ChatTurnImage,
    MAX_CHAT_IMAGE_BYTES,
};
use crate::ai::codex_app::{build_codex_turn_input, parse_codex_model_list};
use crate::ai::commands::{load_persisted_models, save_persisted_models};
use crate::ai::markdown_summary::{
    extract_markdown_summary_reply, format_notes_as_markdown, format_source_blocks_as_text,
    parse_and_validate_markdown_summary,
};
use crate::ai::redact::{
    redact_secrets, resolve_contained_path, validate_manual_task_workspace, validate_workspace_dir,
};
use crate::ai::validator::{
    commit_chapter_summary_items, compact_summary_citations, extract_json_items_object,
    validate_summary_batch_output, validate_summary_payload,
};
use crate::ai::watcher::{load_watch_dir_config, save_watch_dir_config};
use crate::ai::web_zip::{
    build_manual_python_validator, export_web_task_zip, extract_batch_results_from_zip_bytes,
    extract_task_id_from_result_zip_name, import_batch_map_into_db_with_options,
    import_web_zip_file, is_matching_result_zip_name, BatchImportOptions,
};
use crate::ai::desktop_notice::{
    compute_notice_capacity, compute_notice_slot, escape_json_for_inline_script,
    parse_notice_nav_action, sanitize_notice_text, LogicalWorkArea, SummaryNoticeOutcome,
};
use crate::ai::workspace::{
    build_summary_task, load_book_summary_seed, load_summary_task, manual_validator_js_sha256,
    reconcile_interrupted_tasks, reconcile_interrupted_tasks_with_recovery,
    select_next_dispatch_window, upsert_summary_task, write_task_workspace,
    DEFAULT_ATOMIC_NOTES_SKILL,
};
use crate::tray::{
    format_background_notice_book_label, format_tray_status_label, format_tray_tooltip,
};
use crate::contracts::{
    ChatAttachment, ChatAttachmentInput, ChatMessage, DispatchProgressEvent, FocusBookScreenEvent,
    SummaryCitation, WatchDirConfig, WebZipAutoImportFailedEvent, WebZipAutoImportedEvent,
};
use crate::db::DbState;
use rusqlite::params;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "folio-ai-test-{}-{}",
        label,
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn seed_test_db(dir: &Path) -> DbState {
    let db = DbState::open(&dir.join("folio.db")).expect("open test db");
    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().to_rfc3339();

    conn.execute(
        "INSERT INTO books (id, file_hash, title, author, epub_path, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            "book_1",
            "a1b2c3d4e5f60000",
            "债务危机研究",
            "测试作者",
            "books/book_1.epub",
            now,
            now
        ],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
         VALUES (?1, ?2, 0, 'ch1.xhtml', '第一章 去杠杆机制', 0, 1, 2)",
        params!["ch_0", "book_1"],
    )
    .unwrap();

    let blocks = [
        (
            "src_a1b2c3d4_0_1_0_0123456789",
            1i64,
            0i64,
            "当利率触及零下限时，常规降息刺激需求的效果明显减弱。",
        ),
        (
            "src_a1b2c3d4_0_2_0_abcdef0123",
            2i64,
            0i64,
            "和谐去杠杆需要通过债务重组、紧缩与适度货币化平衡通缩压力。",
        ),
    ];

    for (sid, blk, sent, quote) in blocks {
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
            ) VALUES (?1, 'book_1', 'a1b2c3d4e5f60000', 'ch_0', 0, '第一章 去杠杆机制',
                      '第一章 去杠杆机制', 'ch1.xhtml', ?2, ?3, 0, '/html/body/p[1]', ?4, 'hash01')",
            params![sid, blk, sent, quote],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO source_blocks_fts (book_id, source_id, chapter_id, text_quote)
             VALUES ('book_1', ?1, 'ch_0', ?2)",
            params![sid, quote],
        )
        .unwrap();
    }

    drop(conn);
    db
}

fn known_sids() -> HashSet<String> {
    [
        "src_a1b2c3d4_0_1_0_0123456789".to_string(),
        "src_a1b2c3d4_0_2_0_abcdef0123".to_string(),
    ]
    .into_iter()
    .collect()
}

fn valid_payload_json() -> String {
    json!({
        "items": [
            {
                "id": "card_1",
                "title": "去杠杆需要通缩与通胀平衡",
                "body": "利率触及零下限时常规降息失效。需要结合货币化对冲通缩。",
                "level": 5,
                "topicLabel": "宏观机制",
                "parentItemId": null,
                "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789", "src_a1b2c3d4_0_2_0_abcdef0123"],
                "relatedItemIds": [],
                "citations": [
                    { "after": "常规降息失效。", "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"] },
                    { "after": "货币化对冲通缩。", "sourceIds": ["src_a1b2c3d4_0_2_0_abcdef0123"] }
                ]
            },
            {
                "id": "card_2",
                "title": "和谐去杠杆的组合工具",
                "body": "通过重组与货币化配合可以缓解衰退。",
                "level": 6,
                "topicLabel": "宏观机制",
                "parentItemId": "card_1",
                "sourceIds": ["src_a1b2c3d4_0_2_0_abcdef0123"],
                "relatedItemIds": ["card_1"],
                "citations": [
                    { "after": "缓解衰退。", "sourceIds": ["src_a1b2c3d4_0_2_0_abcdef0123"] }
                ]
            }
        ]
    })
    .to_string()
}

#[test]
fn validator_accepts_valid_payload_with_unique_citations_and_hierarchy() {
    let res = validate_summary_payload(&valid_payload_json(), &known_sids());
    assert!(res.ok, "expected valid payload, got error: {:?}", res.error);
    assert_eq!(res.items.len(), 2);
    assert_eq!(res.items[0].citations.len(), 2);
    assert_eq!(res.items[1].parent_item_id.as_deref(), Some("card_1"));
}

#[test]
fn validator_rejects_malformed_and_contract_violating_payloads() {
    let known = known_sids();

    // 1. Not valid JSON
    assert!(!validate_summary_payload("not json", &known).ok);

    // 2. Extra top-level key
    let extra_root = json!({ "items": [], "extra": 1 }).to_string();
    assert!(!validate_summary_payload(&extra_root, &known).ok);

    // 3. Unknown sourceId (mirrors validation.test.ts)
    let bad_sid = json!({
        "items": [{
            "id": "card_bad",
            "title": "测试",
            "body": "正文。",
            "level": 5,
            "topicLabel": "主题",
            "parentItemId": null,
            "sourceIds": ["src_unknown"],
            "relatedItemIds": [],
            "citations": [{ "after": "正文。", "sourceIds": ["src_unknown"] }]
        }]
    })
    .to_string();
    let res = validate_summary_payload(&bad_sid, &known);
    assert!(!res.ok);
    assert!(res.error.unwrap().contains("未知 sourceId"));

    // 4. Duplicate citation.after match in body
    let dup_after = json!({
        "items": [{
            "id": "card_dup",
            "title": "重复句尾",
            "body": "同样结论。同样结论。",
            "level": 5,
            "topicLabel": "主题",
            "parentItemId": null,
            "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"],
            "relatedItemIds": [],
            "citations": [{ "after": "同样结论。", "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"] }]
        }]
    })
    .to_string();
    assert!(!validate_summary_payload(&dup_after, &known).ok);

    // 5. Duplicate end offset from overlapping after suffixes
    let dup_end = json!({
        "items": [{
            "id": "card_overlap",
            "title": "重叠锚点",
            "body": "利率触及零下限时常规降息失效。",
            "level": 5,
            "topicLabel": "主题",
            "parentItemId": null,
            "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"],
            "relatedItemIds": [],
            "citations": [
                { "after": "常规降息失效。", "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"] },
                { "after": "降息失效。", "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"] }
            ]
        }]
    })
    .to_string();
    assert!(!validate_summary_payload(&dup_end, &known).ok);

    // 6. Citation sourceId outside item.sourceIds
    let outside_sid = json!({
        "items": [{
            "id": "card_out",
            "title": "越界引用",
            "body": "利率触及零下限时常规降息失效。",
            "level": 5,
            "topicLabel": "主题",
            "parentItemId": null,
            "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"],
            "relatedItemIds": [],
            "citations": [
                { "after": "常规降息失效。", "sourceIds": ["src_a1b2c3d4_0_2_0_abcdef0123"] }
            ]
        }]
    })
    .to_string();
    assert!(!validate_summary_payload(&outside_sid, &known).ok);

    // 7. Unknown extra field on item
    let extra_field = json!({
        "items": [{
            "id": "card_ext",
            "title": "多字段",
            "body": "正文。",
            "level": 5,
            "topicLabel": "主题",
            "parentItemId": null,
            "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"],
            "relatedItemIds": [],
            "citations": [{ "after": "正文。", "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"] }],
            "unexpected": true
        }]
    })
    .to_string();
    assert!(!validate_summary_payload(&extra_field, &known).ok);

    // 8. Invalid level & invalid parent relationship
    let bad_level = json!({
        "items": [{
            "id": "card_lvl",
            "title": "非法层级",
            "body": "正文。",
            "level": 4,
            "topicLabel": "主题",
            "parentItemId": null,
            "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"],
            "relatedItemIds": [],
            "citations": [{ "after": "正文。", "sourceIds": ["src_a1b2c3d4_0_1_0_0123456789"] }]
        }]
    })
    .to_string();
    assert!(!validate_summary_payload(&bad_level, &known).ok);
}

#[test]
fn citation_compaction_merges_same_paragraph_only() {
    let body = "第一句。第二句。\n\n第三句。";
    let cits = vec![
        SummaryCitation {
            after: "第一句。".into(),
            source_ids: vec!["s1".into()],
        },
        SummaryCitation {
            after: "第二句。".into(),
            source_ids: vec!["s1".into()],
        },
        SummaryCitation {
            after: "第三句。".into(),
            source_ids: vec!["s1".into()],
        },
    ];
    let compacted = compact_summary_citations(body, cits);
    assert_eq!(compacted.len(), 2);
    assert_eq!(compacted[0].after, "第二句。");
    assert_eq!(compacted[1].after, "第三句。");
}

#[test]
fn workspace_generation_containment_sentinel_and_acp_permissions() {
    let tmp = make_temp_dir("workspace");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();
    let seed = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();
    let task = build_summary_task(
        &seed,
        "antigravity",
        "gemini-3.1-pro",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash123",
        None,
        None,
    )
    .unwrap();

    let ws_dir = write_task_workspace(
        &db.data_dir,
        &task,
        &seed.book_title,
        &seed.chapter_titles,
        &seed.source_blocks,
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();

    // Check required sentinel & lean v2 Markdown workspace files
    for required in [
        ".ai-reader-workspace",
        "MANIFEST.json",
        "README.md",
        "SKILL.md",
        "PROMPT.md",
        "validate-result.cjs",
        "batch_0/source.txt",
        "batch_0/SKILL.md",
        "batch_0/PROMPT.md",
        "batch_0/validate-result.cjs",
    ] {
        assert!(
            ws_dir.join(required).is_file(),
            "missing expected workspace file: {required}"
        );
    }

    // Ensure bloated legacy JSONL / schema files are no longer emitted into workspaces
    for removed in [
        "source.jsonl",
        "schema.json",
        "batch_0/source.jsonl",
        "batch_0/schema.json",
        "batch_0/notes.json",
    ] {
        assert!(
            !ws_dir.join(removed).exists(),
            "unexpected legacy workspace file present: {removed}"
        );
    }

    // Verify canonical SHA-256 of validate-result.cjs
    let validator_bytes = std::fs::read(ws_dir.join("batch_0/validate-result.cjs")).unwrap();
    let mut hasher = Sha256::new();
    hasher.update(&validator_bytes);
    assert_eq!(hex::encode(hasher.finalize()), manual_validator_js_sha256());

    // Sentinel validation passes on valid workspace, fails on random directory
    let valid_ws = validate_manual_task_workspace(&ws_dir).unwrap();
    assert!(validate_workspace_dir(&ws_dir).is_ok());
    assert!(validate_manual_task_workspace(&tmp).is_err());

    // Path containment checks
    assert!(resolve_contained_path(&valid_ws, &valid_ws, "batch_0/source.txt", false).is_ok());
    assert!(resolve_contained_path(&valid_ws, &valid_ws, "../outside.txt", false).is_err());
    assert!(resolve_contained_path(&valid_ws, &valid_ws, "batch_0/../../folio.db", false).is_err());
    assert!(resolve_contained_path(&valid_ws, &valid_ws, "bad\0name", false).is_err());

    // Antigravity ACP permission policy tests
    // 1. Read inside workspace allowed
    let read_ok = json!({
        "name": "read_file",
        "kind": "read",
        "args": { "path": "batch_0/source.txt" }
    });
    assert!(evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &read_ok
    ));

    // 2. Write ONLY allowed for batch_N/result.md (and legacy batch_N/result.json)
    let write_md_ok = json!({
        "name": "write_file",
        "kind": "write",
        "args": { "path": "batch_0/result.md" }
    });
    assert!(evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &write_md_ok
    ));

    let write_result_ok = json!({
        "name": "write_file",
        "kind": "write",
        "args": { "path": "batch_0/result.json" }
    });
    assert!(evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &write_result_ok
    ));

    let write_source_denied = json!({
        "name": "write_file",
        "kind": "write",
        "args": { "path": "batch_0/source.txt" }
    });
    assert!(!evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &write_source_denied
    ));

    let write_manifest_denied = json!({
        "name": "write_file",
        "kind": "write",
        "args": { "path": "MANIFEST.json" }
    });
    assert!(!evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &write_manifest_denied
    ));

    // 3. Execute ONLY allowed for canonical `node batch_0/validate-result.cjs` (with optional result.md / result.json arg)
    let exec_ok = json!({
        "name": "run_command",
        "kind": "execute",
        "args": { "CommandLine": "node batch_0/validate-result.cjs" }
    });
    assert!(evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &exec_ok
    ));
    let exec_md_ok = json!({
        "name": "run_command",
        "kind": "execute",
        "args": { "CommandLine": "node batch_0/validate-result.cjs batch_0/result.md" }
    });
    assert!(evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &exec_md_ok
    ));

    // 4. Shell injection rejected
    let exec_injected = json!({
        "name": "run_command",
        "kind": "execute",
        "args": { "CommandLine": "node batch_0/validate-result.cjs && whoami" }
    });
    assert!(!evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &exec_injected
    ));

    // 5. Chat policy denies all writes
    assert!(!evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::Chat,
        &write_result_ok
    ));

    // 6. Tampering with validate-result.cjs causes SHA-256 rejection
    std::fs::write(
        ws_dir.join("batch_0/validate-result.cjs"),
        "console.log('tampered');",
    )
    .unwrap();
    assert!(!evaluate_agy_permission(
        &valid_ws,
        AgyPolicy::ManualTask,
        &exec_ok
    ));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn gemini_web_zip_export_import_fts5_sync_and_zip_slip_protection() {
    let tmp = make_temp_dir("webzip");
    let db = seed_test_db(&tmp);
    let mut conn = db.conn.lock().unwrap();

    let seed = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();
    let mut task = build_summary_task(
        &seed,
        "gemini_web_zip",
        "",
        "",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_web",
        None,
        None,
    )
    .unwrap();
    let ws_dir = write_task_workspace(
        &db.data_dir,
        &task,
        &seed.book_title,
        &seed.chapter_titles,
        &seed.source_blocks,
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();
    task.workspace_path = Some(ws_dir.to_string_lossy().to_string());
    upsert_summary_task(&conn, &task).unwrap();

    // 1. Export Gemini Web Task ZIP
    let exported = export_web_task_zip(
        &db.data_dir,
        &task,
        &seed.book_title,
        &seed.chapter_titles,
        &seed.source_blocks,
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();

    assert_eq!(exported.task_id, task.id);
    assert_eq!(exported.batch_count, 1);
    assert_eq!(
        exported.expected_result_zip_name,
        format!("folio-results-{}.zip", task.id)
    );
    assert!(exported.short_prompt.contains(&exported.expected_result_zip_name));
    assert!(exported.short_prompt.contains("validate_result.py"));

    let exported_path = PathBuf::from(&exported.zip_path);
    assert!(exported_path.is_file());
    assert!(exported_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("folio-task-"));

    // Verify all required files exist in the exported task ZIP
    {
        let file = std::fs::File::open(&exported_path).unwrap();
        let mut zip = ZipArchive::new(file).unwrap();
        let names: HashSet<String> = (0..zip.len())
            .map(|i| zip.by_index(i).unwrap().name().to_string())
            .collect();
        for expected in [
            "README.md",
            "MANIFEST.json",
            "validate_result.py",
            "SKILL.md",
            "PROMPT.md",
            "batch_0/source.txt",
            "batch_0/SKILL.md",
            "batch_0/PROMPT.md",
            "batch_0/validate-result.cjs",
        ] {
            assert!(names.contains(expected), "task ZIP missing {expected}");
        }
        assert!(!names.contains("source.jsonl"));
        assert!(!names.contains("schema.json"));
        assert!(!names.contains("batch_0/source.jsonl"));
    }

    // 2. Zip-slip protection test
    let mut bad_zip_buf = Cursor::new(Vec::new());
    {
        let mut zw = ZipWriter::new(&mut bad_zip_buf);
        zw.start_file("../escape/result.md", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(b"##### bad").unwrap();
        zw.finish().unwrap();
    }
    let slip_err = extract_batch_results_from_zip_bytes(bad_zip_buf.get_ref(), &["batch_0".into()]);
    assert!(slip_err.is_err(), "expected zip-slip to be rejected");

    // 3. Build a valid native Markdown result ZIP (result.md) and import into SQLite + FTS5
    let valid_md = r#"##### 去杠杆需要通缩与通胀平衡【宏观机制】

利率触及零下限时常规降息失效。[s1] 需要结合货币化对冲通缩。[s2]

###### 和谐去杠杆的组合工具

通过重组与货币化配合可以缓解衰退，见【去杠杆需要通缩与通胀平衡】。[s2]
"#;
    let result_zip_path = tmp.join(format!("folio-results-{}.zip", task.id));
    {
        let f = std::fs::File::create(&result_zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file("batch_0/result.md", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(valid_md.as_bytes()).unwrap();
        zw.finish().unwrap();
    }

    let report =
        import_web_zip_file(&mut conn, &db.data_dir, "book_1", &task.id, &result_zip_path).unwrap();
    assert_eq!(report.imported_batch_ids, vec!["batch_0".to_string()]);
    assert_eq!(report.remaining_batches, 0);
    assert!(report.errors.is_empty());

    // Verify SQLite summary_items committed
    let item_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items WHERE book_id = 'book_1' AND chapter_id = 'ch_0'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(item_count, 2);

    // Verify FTS5 summary_items_fts synchronized atomically
    let fts_hits: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items_fts WHERE book_id = 'book_1' AND summary_items_fts MATCH '\"货币化\"'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(fts_hits, 2);

    // Verify atomic replacement on re-commit doesn't leave duplicate FTS rows
    let single_item = validate_summary_payload(&valid_payload_json(), &known_sids()).items;
    commit_chapter_summary_items(&mut conn, "book_1", "ch_0", &task.id, &single_item[..1])
        .unwrap();
    let fts_hits_after: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items_fts WHERE book_id = 'book_1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(fts_hits_after, 1);

    drop(conn);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn watch_filename_matching_and_config_persistence() {
    let tid = "task_1732700000_ab12cd34";
    assert_eq!(
        extract_task_id_from_result_zip_name("folio-results-task_1732700000_ab12cd34.zip")
            .as_deref(),
        Some(tid)
    );
    assert_eq!(
        extract_task_id_from_result_zip_name("koodo-results-task_1732700000_ab12cd34.zip")
            .as_deref(),
        Some(tid)
    );
    assert!(is_matching_result_zip_name(
        "folio-results-task_1732700000_ab12cd34 (1).zip",
        tid
    ));
    assert!(is_matching_result_zip_name(
        "KOODO-RESULTS-task_1732700000_ab12cd34 (2).ZIP",
        tid
    ));

    // Reject incomplete browser temp downloads and invalid names
    assert!(extract_task_id_from_result_zip_name("folio-results-task_123.zip.crdownload").is_none());
    assert!(extract_task_id_from_result_zip_name("folio-results-task_123.part").is_none());
    assert!(extract_task_id_from_result_zip_name("folio-results-notatask.zip").is_none());
    assert!(extract_task_id_from_result_zip_name("../folio-results-task_123.zip").is_none());

    // Persistence roundtrip in app_settings
    let tmp = make_temp_dir("watchcfg");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();
    let cfg = WatchDirConfig {
        dir_path: tmp.to_string_lossy().to_string(),
        enabled: true,
    };
    save_watch_dir_config(&conn, &cfg).unwrap();
    let loaded = load_watch_dir_config(&conn);
    assert_eq!(loaded.dir_path, cfg.dir_path);
    assert!(loaded.enabled);

    drop(conn);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn chat_citation_extraction_ignores_code_and_supports_markdown_and_json() {
    let known = known_sids();

    // 1. Direct Markdown streaming reply with inline citations, external URL, and code block decoy
    let md_reply = r#"常规降息在零利率下限处会失效。[来源](#book-source-src_a1b2c3d4_0_1_0_0123456789)
参考扩展研究可见 [BIS 报告](https://www.bis.org/publ/example) 以及不可信链接 [HTTP](http://insecure.example)。

```markdown
示例格式：[来源](#book-source-src_a1b2c3d4_0_2_0_abcdef0123)
```

行内代码 `[来源](#book-source-src_a1b2c3d4_0_2_0_abcdef0123)` 也不应误提取。
未知来源 [来源](#book-source-src_nonexistent_0_0_0_0000000000) 应被过滤。"#;

    let extracted = extract_chat_citations(md_reply, &known);
    assert_eq!(
        extracted.source_ids,
        vec!["src_a1b2c3d4_0_1_0_0123456789".to_string()]
    );
    assert_eq!(extracted.external_sources.len(), 1);
    assert_eq!(extracted.external_sources[0].title, "BIS 报告");
    assert_eq!(
        extracted.external_sources[0].url,
        "https://www.bis.org/publ/example"
    );

    // 2. Koodo-compatible JSON envelope reply
    let json_reply = json!({
        "answerMarkdown": "和谐去杠杆需平衡通胀与通缩。[来源](#book-source-src_a1b2c3d4_0_2_0_abcdef0123)",
        "sourceIds": ["src_a1b2c3d4_0_2_0_abcdef0123", "src_fake"],
        "externalSources": [{ "title": "IMF", "url": "https://www.imf.org/test" }]
    })
    .to_string();
    let extracted_json = extract_chat_citations(&json_reply, &known);
    assert!(extracted_json.content.contains("和谐去杠杆"));
    assert_eq!(
        extracted_json.source_ids,
        vec!["src_a1b2c3d4_0_2_0_abcdef0123".to_string()]
    );
    assert_eq!(extracted_json.external_sources.len(), 1);

    // 3. Bare canonical sourceId fallback
    let bare_reply = "如原文 src_a1b2c3d4_0_1_0_0123456789 所述。";
    let extracted_bare = extract_chat_citations(bare_reply, &known);
    assert_eq!(
        extracted_bare.source_ids,
        vec!["src_a1b2c3d4_0_1_0_0123456789".to_string()]
    );
}

#[test]
fn chat_sessions_messages_fts5_and_workspace_snapshots() {
    let tmp = make_temp_dir("chat");
    let db = seed_test_db(&tmp);
    let mut conn = db.conn.lock().unwrap();

    // Commit a summary card first so card scope can bind it
    let items = validate_summary_payload(&valid_payload_json(), &known_sids()).items;
    commit_chapter_summary_items(&mut conn, "book_1", "ch_0", "task_seed_1", &items).unwrap();

    // Create card-bound chat session
    let card_sess = create_chat_session(
        &conn,
        "book_1",
        "card",
        "关于去杠杆的提问",
        Some("ch_0".into()),
        Some("card_1".into()),
        None,
        "antigravity",
        "gemini-3.1-pro",
        "high",
    )
    .unwrap();
    assert_eq!(card_sess.scope, "card");
    assert_eq!(card_sess.message_count, 0);

    // Insert message and verify count
    let msg = ChatMessage {
        id: "msg_1".into(),
        session_id: card_sess.id.clone(),
        role: "user".into(),
        content: "为什么零利率下常规降息失效？".into(),
        source_ids: Vec::new(),
        external_sources: Vec::new(),
        attachments: Vec::new(),
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    insert_chat_message(&conn, &msg).unwrap();

    let sessions = list_chat_sessions(&conn, "book_1").unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].message_count, 1);

    let msgs = list_chat_messages(&conn, &card_sess.id).unwrap();
    assert_eq!(msgs.len(), 1);

    // Prepare card chat workspace snapshot
    let prepared = prepare_chat_turn_workspace(
        &conn,
        &db.data_dir,
        &card_sess,
        "详细解释货币化",
        &msgs,
        false,
        &[],
        &[],
    )
    .unwrap();
    assert!(prepared.workspace_dir.join(".ai-reader-workspace").is_file());
    assert!(prepared.workspace_dir.join("card.json").is_file());
    assert!(prepared.workspace_dir.join("source.jsonl").is_file());
    assert!(prepared.prompt_text.contains("去杠杆需要通缩与通胀平衡"));
    assert_eq!(prepared.known_source_ids.len(), 2);

    // Verify FTS5 retrieval (3+ chars) and short-query LIKE fallback (2 chars)
    let fts_hits = search_relevant_source_blocks(&conn, "book_1", "货币化 压力", 10);
    assert!(!fts_hits.is_empty());
    assert_eq!(fts_hits[0].id, "src_a1b2c3d4_0_2_0_abcdef0123");

    let short_hits = search_relevant_source_blocks(&conn, "book_1", "降息", 10);
    assert!(!short_hits.is_empty());
    assert_eq!(short_hits[0].id, "src_a1b2c3d4_0_1_0_0123456789");

    drop(conn);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn model_grouping_json_extraction_and_secret_redaction() {
    // Antigravity model grouping & runtime model resolution
    let raw_models = vec![
        AgyAvailableModel {
            model_id: "gemini-3.1-pro-low".into(),
            name: "Gemini 3.1 Pro (Low)".into(),
        },
        AgyAvailableModel {
            model_id: "gemini-3.1-pro-high".into(),
            name: "Gemini 3.1 Pro (High)".into(),
        },
        AgyAvailableModel {
            model_id: "claude-sonnet".into(),
            name: "Claude Sonnet".into(),
        },
    ];
    let grouped = group_agy_models(&raw_models, Some("gemini-3.1-pro-high"), &[]);
    assert_eq!(grouped.len(), 2);
    assert_eq!(grouped[0].id, "gemini-3.1-pro");
    assert!(grouped[0].is_default);
    assert_eq!(grouped[0].default_effort, "high");
    assert_eq!(grouped[0].supported_efforts, vec!["low", "high"]);

    assert_eq!(
        resolve_agy_runtime_model(&raw_models, None, "gemini-3.1-pro", "low").unwrap(),
        "gemini-3.1-pro-low"
    );

    // Codex model/list parsing
    let codex_payload = json!({
        "data": [{
            "id": "gpt-5.4",
            "displayName": "GPT-5.4",
            "defaultReasoningEffort": "high",
            "supportedReasoningEfforts": [
                { "reasoningEffort": "medium" },
                { "reasoningEffort": "high" }
            ],
            "isDefault": true
        }]
    });
    let codex_models = parse_codex_model_list(&codex_payload);
    assert_eq!(codex_models.len(), 1);
    assert_eq!(codex_models[0].id, "gpt-5.4");
    assert_eq!(codex_models[0].supported_efforts, vec!["medium", "high"]);

    // JSON items extraction from prose
    let prose = "已完成整理：\n{\"items\":[{\"id\":\"c1\"}]}\n完毕。";
    assert_eq!(
        extract_json_items_object(prose).as_deref(),
        Some("{\"items\":[{\"id\":\"c1\"}]}")
    );

    // Log secret redaction
    let raw_log = "Authorization: Bearer super_secret_token_999 api_key=sk-1234567890abcdef password=my_pass";
    let safe = redact_secrets(raw_log);
    assert!(!safe.contains("super_secret_token_999"));
    assert!(!safe.contains("sk-1234567890abcdef"));
    assert!(!safe.contains("my_pass"));
    assert!(safe.contains("[REDACTED]"));
}

#[test]
fn reconcile_interrupted_tasks_marks_only_orphaned_running_rows() {
    let tmp = make_temp_dir("reconcile");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();
    let seed = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();

    let mut running_task = build_summary_task(
        &seed,
        "antigravity",
        "gemini-3.1-pro",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_a",
        None,
        None,
    )
    .unwrap();
    running_task.status = "running".into();
    upsert_summary_task(&conn, &running_task).unwrap();

    let mut failed_task = build_summary_task(
        &seed,
        "codex",
        "gpt-5.4",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_b",
        None,
        None,
    )
    .unwrap();
    failed_task.status = "failed".into();
    failed_task.error = Some("保留既有错误".into());
    upsert_summary_task(&conn, &failed_task).unwrap();

    let updated = reconcile_interrupted_tasks(&conn).unwrap();
    assert_eq!(updated, 1);

    let reloaded_running = load_summary_task(&conn, &running_task.id).unwrap().unwrap();
    assert_eq!(reloaded_running.status, "interrupted");
    assert!(reloaded_running
        .error
        .as_deref()
        .unwrap_or("")
        .contains("应用退出而中断"));

    let reloaded_failed = load_summary_task(&conn, &failed_task.id).unwrap().unwrap();
    assert_eq!(reloaded_failed.status, "failed");
    assert_eq!(reloaded_failed.error.as_deref(), Some("保留既有错误"));

    drop(conn);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn desktop_notice_layout_sanitization_and_event_contracts() {
    let area = LogicalWorkArea {
        x: 0.0,
        y: 0.0,
        width: 1920.0,
        height: 1040.0,
    };
    assert_eq!(compute_notice_capacity(area), 3);

    let (x0, y0, w0, h0) = compute_notice_slot(area, 0);
    let (x1, y1, w1, h1) = compute_notice_slot(area, 1);
    assert_eq!(w0, w1);
    assert_eq!(h0, h1);
    assert_eq!(x0, x1);
    assert!(x0 + w0 <= area.width);
    assert!(y0 + h0 <= area.height);
    assert!(y1 + h1 < y0, "stacked notices must not overlap");

    let small_area = LogicalWorkArea {
        x: 0.0,
        y: 0.0,
        width: 400.0,
        height: 200.0,
    };
    assert_eq!(compute_notice_capacity(small_area), 1);

    let sanitized = sanitize_notice_text("第一行\nBearer secret_token_123456\n第三行", 100);
    assert!(!sanitized.contains("secret_token_123456"));
    assert!(sanitized.contains("[REDACTED]"));
    assert!(sanitized.contains("第一行"));

    let escaped = escape_json_for_inline_script("{\"msg\":\"</script>\u{2028}\u{2029}\"}");
    assert!(!escaped.contains("</script>"));
    assert!(escaped.contains("\\u003c/script>"));
    assert!(escaped.contains("\\u2028"));

    let open_url = tauri::Url::parse("http://folio-notice.local/open").unwrap();
    let dismiss_url = tauri::Url::parse("http://folio-notice.local/dismiss").unwrap();
    let other_url = tauri::Url::parse("https://example.com/open").unwrap();
    assert_eq!(parse_notice_nav_action(&open_url), Some("open"));
    assert_eq!(parse_notice_nav_action(&dismiss_url), Some("dismiss"));
    assert_eq!(parse_notice_nav_action(&other_url), None);

    // Contract JSON serialization sanity (camelCase alignment with src/contracts/ipc.ts)
    let dp = serde_json::to_value(DispatchProgressEvent {
        book_id: "b1".into(),
        book_title: Some("债务危机".into()),
        task_id: "t1".into(),
        channel: Some("antigravity".into()),
        phase: "partial".into(),
        progress_text: "已入库 1 批".into(),
        imported_batch_ids: vec!["batch_0".into()],
        remaining: 1,
        total_batches: Some(2),
        error: Some("batch_1: 失败".into()),
    })
    .unwrap();
    assert_eq!(dp["bookTitle"], "债务危机");
    assert_eq!(dp["totalBatches"], 2);
    assert_eq!(dp["phase"], "partial");

    let zip_ok = serde_json::to_value(WebZipAutoImportedEvent {
        book_id: "b1".into(),
        book_title: Some("债务危机".into()),
        task_id: "t1".into(),
        file_name: "folio-results-t1.zip".into(),
        imported_batch_ids: vec!["batch_0".into()],
        remaining: 1,
        error: Some("batch_1: invalid".into()),
    })
    .unwrap();
    assert_eq!(zip_ok["bookTitle"], "债务危机");
    assert_eq!(zip_ok["error"], "batch_1: invalid");

    let zip_fail = serde_json::to_value(WebZipAutoImportFailedEvent {
        book_id: "b1".into(),
        book_title: Some("债务危机".into()),
        task_id: "t1".into(),
        file_name: "folio-results-t1.zip".into(),
        error: "损坏 ZIP".into(),
    })
    .unwrap();
    assert_eq!(zip_fail["fileName"], "folio-results-t1.zip");

    let focus = serde_json::to_value(FocusBookScreenEvent {
        book_id: "b1".into(),
        book_title: Some("债务危机".into()),
        screen: "dispatch".into(),
    })
    .unwrap();
    assert_eq!(focus["bookId"], "b1");
    assert_eq!(focus["screen"], "dispatch");
}

fn seed_two_chapter_db(dir: &Path) -> DbState {
    let db = seed_test_db(dir);
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
         VALUES (?1, ?2, 1, 'ch2.xhtml', '第二章 周期演化', 0, 1, 1)",
        params!["ch_1", "book_1"],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO source_blocks (
            id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
            logical_chapter_title, spine_href, block_index, sentence_index,
            occurrence, xpath, text_quote, text_hash
        ) VALUES ('src_a1b2c3d4_1_1_0_9988776655', 'book_1', 'a1b2c3d4e5f60000', 'ch_1', 1, '第二章 周期演化',
                  '第二章 周期演化', 'ch2.xhtml', 1, 0, 0, '/html/body/p[1]',
                  '长期债务周期通常跨越数十年并伴随杠杆见顶。', 'hash02')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO source_blocks_fts (book_id, source_id, chapter_id, text_quote)
         VALUES ('book_1', 'src_a1b2c3d4_1_1_0_9988776655', 'ch_1', '长期债务周期通常跨越数十年并伴随杠杆见顶。')",
        [],
    )
    .unwrap();
    drop(conn);
    db
}

fn ch1_valid_payload_json() -> String {
    json!({
        "items": [{
            "id": "card_ch1",
            "title": "长期债务周期的杠杆演进",
            "body": "长期债务周期往往横跨数十年并在杠杆见顶后拐头。",
            "level": 5,
            "topicLabel": "债务周期",
            "parentItemId": null,
            "sourceIds": ["src_a1b2c3d4_1_1_0_9988776655"],
            "relatedItemIds": [],
            "citations": [
                { "after": "杠杆见顶后拐头。", "sourceIds": ["src_a1b2c3d4_1_1_0_9988776655"] }
            ]
        }]
    })
    .to_string()
}

#[test]
fn live_incremental_import_commits_valid_batches_keeps_running_and_ignores_half_written() {
    let tmp = make_temp_dir("live-incremental");
    let db = seed_two_chapter_db(&tmp);
    let mut conn = db.conn.lock().unwrap();
    let seed =
        load_book_summary_seed(&conn, "book_1", &["ch_0".into(), "ch_1".into()]).unwrap();
    let mut task = build_summary_task(
        &seed,
        "antigravity",
        "gemini-4-carbon",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_live",
        None,
        None,
    )
    .unwrap();
    let ws_dir = write_task_workspace(
        &db.data_dir,
        &task,
        &seed.book_title,
        &seed.chapter_titles,
        &seed.source_blocks,
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();
    task.workspace_path = Some(ws_dir.to_string_lossy().to_string());
    task.status = "running".into();
    upsert_summary_task(&conn, &task).unwrap();

    // Simulate batch_0 valid + batch_1 half-written JSON during live AI turn
    let mut candidates = std::collections::BTreeMap::new();
    candidates.insert("batch_0".to_string(), valid_payload_json());
    candidates.insert("batch_1".to_string(), "{ \"items\": [".to_string());

    let report = import_batch_map_into_db_with_options(
        &mut conn,
        &db.data_dir,
        "book_1",
        &task.id,
        &candidates,
        BatchImportOptions::live_incremental(),
    )
    .unwrap();

    assert_eq!(report.imported_batch_ids, vec!["batch_0".to_string()]);
    assert!(report.errors.is_empty(), "half-written batch must be silently skipped during live poll");
    assert_eq!(report.remaining_batches, 1);

    // Task stays `running` with no error, while ch_0 is ALREADY committed in summary_items
    let reloaded = load_summary_task(&conn, &task.id).unwrap().unwrap();
    assert_eq!(reloaded.status, "running");
    assert!(reloaded.error.is_none());
    assert_eq!(reloaded.batches[0].status, "ready");
    assert_eq!(reloaded.batches[1].status, "pending");

    let ch0_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items WHERE book_id = 'book_1' AND chapter_id = 'ch_0'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(ch0_count, 2);

    drop(conn);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn reconcile_interrupted_tasks_with_recovery_salvages_partial_and_complete_workspaces() {
    let tmp = make_temp_dir("reconcile-recovery");
    let db = seed_two_chapter_db(&tmp);
    let mut conn = db.conn.lock().unwrap();
    let seed =
        load_book_summary_seed(&conn, "book_1", &["ch_0".into(), "ch_1".into()]).unwrap();

    // Task A: 1 of 2 batches written on disk before abrupt exit
    let mut partial_task = build_summary_task(
        &seed,
        "antigravity",
        "gemini-4-carbon",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_p",
        None,
        None,
    )
    .unwrap();
    let ws_a = write_task_workspace(
        &db.data_dir,
        &partial_task,
        &seed.book_title,
        &seed.chapter_titles,
        &seed.source_blocks,
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();
    partial_task.workspace_path = Some(ws_a.to_string_lossy().to_string());
    partial_task.status = "running".into();
    upsert_summary_task(&conn, &partial_task).unwrap();
    std::fs::write(ws_a.join("batch_0").join("result.json"), valid_payload_json()).unwrap();

    // Task B: all 2 batches written on disk right before abrupt exit
    let mut complete_task = build_summary_task(
        &seed,
        "codex",
        "gpt-5.4",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_c",
        None,
        None,
    )
    .unwrap();
    let ws_b = write_task_workspace(
        &db.data_dir,
        &complete_task,
        &seed.book_title,
        &seed.chapter_titles,
        &seed.source_blocks,
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();
    complete_task.workspace_path = Some(ws_b.to_string_lossy().to_string());
    complete_task.status = "running".into();
    upsert_summary_task(&conn, &complete_task).unwrap();
    std::fs::write(ws_b.join("batch_0").join("result.json"), valid_payload_json()).unwrap();
    std::fs::write(ws_b.join("batch_1").join("result.json"), ch1_valid_payload_json()).unwrap();

    let (reconciled, recovered) =
        reconcile_interrupted_tasks_with_recovery(&mut conn, &db.data_dir).unwrap();
    assert_eq!(reconciled, 2);
    assert_eq!(recovered, 3);

    let reloaded_a = load_summary_task(&conn, &partial_task.id).unwrap().unwrap();
    assert_eq!(reloaded_a.status, "interrupted");
    assert_eq!(reloaded_a.batches[0].status, "ready");
    assert_eq!(reloaded_a.batches[1].status, "pending");
    assert!(reloaded_a
        .error
        .as_deref()
        .unwrap_or("")
        .contains("已自动保留入库 1/2 批"));

    let reloaded_b = load_summary_task(&conn, &complete_task.id).unwrap().unwrap();
    assert_eq!(reloaded_b.status, "ready");
    assert!(reloaded_b.error.is_none());

    let total_cards: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items WHERE book_id = 'book_1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(total_cards, 3);

    drop(conn);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn tray_labels_and_background_notice_outcome_behave_consistently() {
    assert_eq!(
        format_tray_tooltip(&[]),
        "Folio · 后台总结已完成（点击恢复窗口）"
    );
    assert_eq!(
        format_tray_tooltip(&["研究是一门艺术".to_string()]),
        "Folio · 后台正在总结《研究是一门艺术》（点击恢复窗口）"
    );
    assert_eq!(
        format_tray_tooltip(&["书A".to_string(), "书B".to_string()]),
        "Folio · 后台正在总结 2 本书（点击恢复窗口）"
    );
    assert_eq!(format_tray_status_label(0), "后台任务：已全部完成");
    assert_eq!(format_tray_status_label(2), "后台总结进行中（2 个任务）");
    assert_eq!(
        format_background_notice_book_label(&["研究是一门艺术".to_string()]),
        "研究是一门艺术"
    );
    assert_eq!(
        format_background_notice_book_label(&["书A".to_string(), "书B".to_string()]),
        "《书A》等 2 本书"
    );

    assert_eq!(SummaryNoticeOutcome::Background.as_str(), "background");
    assert_eq!(SummaryNoticeOutcome::Background.default_action_label(), "恢复窗口");
    assert_eq!(SummaryNoticeOutcome::Background.target_screen(), "dispatch");
}

#[test]
fn import_empty_items_batch_marks_heading_chapter_summarized() {
    let tmp = make_temp_dir("empty-heading-batch");
    let db = seed_test_db(&tmp);
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES ('ch_heading', 'book_1', -1, 'part1.xhtml', '第一部分 研究、研究人员、读者', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
             ) VALUES (
                'src_a1b2c3d4_h_0_0_0000000001', 'book_1', 'a1b2c3d4e5f60000', 'ch_heading', -1,
                '第一部分 研究、研究人员、读者', '第一部分 研究、研究人员、读者', 'part1.xhtml',
                0, 0, 0, '/html/body/h1[1]', '第一部分 研究、研究人员、读者', 'hash_h1'
             )",
            [],
        )
        .unwrap();
    }

    let task_id = {
        let mut conn = db.conn.lock().unwrap();
        let seed = load_book_summary_seed(
            &conn,
            "book_1",
            &["ch_heading".to_string(), "ch_0".to_string()],
        )
        .unwrap();
        let mut task = build_summary_task(
            &seed,
            "antigravity",
            "gemini-2.5-pro",
            "medium",
            DEFAULT_ATOMIC_NOTES_SKILL,
            "hash_empty_heading",
            None,
            None,
        )
        .unwrap();
        let ws = write_task_workspace(
            &db.data_dir,
            &task,
            &seed.book_title,
            &seed.chapter_titles,
            &seed.source_blocks,
            DEFAULT_ATOMIC_NOTES_SKILL,
        )
        .unwrap();
        task.workspace_path = Some(ws.to_string_lossy().to_string());
        upsert_summary_task(&conn, &task).unwrap();

        let mut batch_map = std::collections::BTreeMap::new();
        for b in &task.batches {
            if b.chapter_id == "ch_heading" {
                batch_map.insert(b.id.clone(), r#"{"items": []}"#.to_string());
            } else {
                batch_map.insert(b.id.clone(), valid_payload_json());
            }
        }
        let report = import_batch_map_into_db_with_options(
            &mut conn,
            &db.data_dir,
            "book_1",
            &task.id,
            &batch_map,
            BatchImportOptions::final_import(),
        )
        .unwrap();
        assert_eq!(report.remaining_batches, 0);
        assert!(report.errors.is_empty());
        task.id
    };

    let chapters = crate::db::index_search::book_chapters_list_impl(&db, "book_1").unwrap();
    let heading = chapters.iter().find(|c| c.id == "ch_heading").unwrap();
    let body = chapters.iter().find(|c| c.id == "ch_0").unwrap();
    assert!(heading.summarized, "heading-only chapter returning [] should be marked summarized");
    assert!(body.summarized);

    let book = crate::db::books::books_get_impl(&db, "book_1")
        .unwrap()
        .unwrap();
    assert_eq!(book.summarized_chapters, 2);
    assert!(book.card_count >= 1);

    let loaded_task = {
        let conn = db.conn.lock().unwrap();
        load_summary_task(&conn, &task_id).unwrap().unwrap()
    };
    assert_eq!(loaded_task.status, "ready");

    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn separate_summary_tasks_produce_chapter_scoped_non_colliding_item_ids() {
    let tmp = make_temp_dir("chapter-scoped-item-ids");
    let db = seed_test_db(&tmp);
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES ('ch_1', 'book_1', 1, 'ch1.xhtml', '第二章 紧缩周期', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
             ) VALUES (
                'src_a1b2c3d4_1_0_0_9876543210', 'book_1', 'a1b2c3d4e5f60000', 'ch_1', 1,
                '第二章 紧缩周期', '第二章 紧缩周期', 'ch1.xhtml',
                0, 0, 0, '/html/body/p[1]', '紧缩期需要控制债务杠杆。', 'hash_ch1_1'
             )",
            [],
        )
        .unwrap();
    }

    let mut conn = db.conn.lock().unwrap();

    // Task A summarizes ch_0 as batch_0 with raw item IDs card_1 / card_2
    let seed_a = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();
    let task_a = build_summary_task(
        &seed_a,
        "antigravity",
        "gemini-2.5-pro",
        "medium",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_a",
        None,
        None,
    )
    .unwrap();
    upsert_summary_task(&conn, &task_a).unwrap();
    let mut map_a = std::collections::BTreeMap::new();
    map_a.insert("batch_0".to_string(), valid_payload_json());
    import_batch_map_into_db_with_options(
        &mut conn,
        &db.data_dir,
        "book_1",
        &task_a.id,
        &map_a,
        BatchImportOptions::final_import(),
    )
    .unwrap();

    // Task B separately summarizes ch_1 — ALSO numbered batch_0 with identical raw item ID card_1
    let seed_b = load_book_summary_seed(&conn, "book_1", &["ch_1".into()]).unwrap();
    let task_b = build_summary_task(
        &seed_b,
        "antigravity",
        "gemini-2.5-pro",
        "medium",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_b",
        None,
        None,
    )
    .unwrap();
    upsert_summary_task(&conn, &task_b).unwrap();
    let payload_b = json!({
        "items": [{
            "id": "card_1",
            "title": "第二章卡片",
            "body": "紧缩期需要控制债务杠杆。",
            "level": 5,
            "topicLabel": "债务周期",
            "parentItemId": null,
            "sourceIds": ["src_a1b2c3d4_1_0_0_9876543210"],
            "relatedItemIds": [],
            "citations": [{ "after": "控制债务杠杆。", "sourceIds": ["src_a1b2c3d4_1_0_0_9876543210"] }]
        }]
    })
    .to_string();
    let mut map_b = std::collections::BTreeMap::new();
    map_b.insert("batch_0".to_string(), payload_b);
    import_batch_map_into_db_with_options(
        &mut conn,
        &db.data_dir,
        "book_1",
        &task_b.id,
        &map_b,
        BatchImportOptions::final_import(),
    )
    .unwrap();

    drop(conn);

    let items = crate::db::index_search::summary_items_list_impl(&db, "book_1").unwrap();
    let ch0_card1 = items
        .iter()
        .find(|it| it.chapter_id == "ch_0" && it.level == 5)
        .unwrap();
    let ch0_card2 = items
        .iter()
        .find(|it| it.chapter_id == "ch_0" && it.level == 6)
        .unwrap();
    let ch1_card1 = items.iter().find(|it| it.chapter_id == "ch_1").unwrap();

    assert_eq!(ch0_card1.id, "ch_0:batch_0:card_1");
    assert_eq!(ch0_card2.id, "ch_0:batch_0:card_2");
    assert_eq!(ch0_card2.parent_item_id.as_deref(), Some("ch_0:batch_0:card_1"));
    assert_eq!(ch0_card2.related_item_ids, vec!["ch_0:batch_0:card_1"]);
    assert_eq!(ch1_card1.id, "ch_1:batch_0:card_1");
    assert_ne!(ch0_card1.id, ch1_card1.id);

    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn persisted_ai_model_cache_round_trips_and_fallbacks_are_current() {
    let tmp = make_temp_dir("model_cache");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();

    assert!(load_persisted_models(&conn, "antigravity").is_empty());
    assert!(load_persisted_models(&conn, "codex").is_empty());

    let agy_raw = vec![
        AgyAvailableModel {
            model_id: "gemini-4-neon-high".into(),
            name: "Gemini 4 Neon (High)".into(),
        },
        AgyAvailableModel {
            model_id: "gemini-4-neon-xhigh".into(),
            name: "Gemini 4 Neon (XHigh)".into(),
        },
        AgyAvailableModel {
            model_id: "gemini-4-carbon-high".into(),
            name: "Gemini 4 Carbon (High)".into(),
        },
        AgyAvailableModel {
            model_id: "gemini-4-carbon-low".into(),
            name: "Gemini 4 Carbon (Low)".into(),
        },
    ];
    let config_opts = vec![json!({
        "id": "model",
        "category": "model",
        "options": [
            { "value": "gemini-4-neon", "name": "Gemini 4 Neon" },
            { "value": "gemini-4-carbon", "name": "Gemini 4 Carbon" }
        ]
    })];
    let grouped = group_agy_models(&agy_raw, Some("gemini-4-neon-high"), &config_opts);
    assert_eq!(grouped.len(), 2);
    assert_eq!(grouped[0].id, "gemini-4-neon");
    assert_eq!(grouped[0].display_name, "Gemini 4 Neon");
    assert!(grouped[0].is_default);
    assert_eq!(grouped[0].default_effort, "high");
    assert_eq!(grouped[0].supported_efforts, vec!["high", "xhigh"]);

    save_persisted_models(&conn, "antigravity", &grouped);
    let loaded = load_persisted_models(&conn, "antigravity");
    assert_eq!(loaded.len(), 2);
    assert_eq!(loaded[0].id, "gemini-4-neon");
    assert_eq!(loaded[1].id, "gemini-4-carbon");
    assert!(load_persisted_models(&conn, "codex").is_empty());

    let agy_fallback = fallback_agy_models();
    assert!(!agy_fallback.is_empty());
    assert!(agy_fallback.iter().any(|m| m.is_default));
    assert!(agy_fallback
        .iter()
        .all(|m| m.id != "gemini-3-pro" && m.id != "gemini-3.1-pro"));

    // With no saved models, let Codex choose its own default. Never invent a model ID.
    let target = crate::ai::regenerate::resolve_rewrite_target_with_availability(
        &conn, None, None, None, false, true,
    )
    .unwrap();
    assert_eq!(target.provider, "codex");
    assert!(target.model_id.is_empty());

    let codex = parse_codex_model_list(&json!({
        "data": [{ "id": "gpt-6.3-astra", "displayName": "GPT-6.3-Astra", "isDefault": true }]
    }));
    save_persisted_models(&conn, "codex", &codex);
    assert_eq!(load_persisted_models(&conn, "codex")[0].id, "gpt-6.3-astra");
    conn.execute(
        "UPDATE app_settings SET updated_at = '2000-01-01T00:00:00Z' WHERE key = 'ai_models_cache:codex'",
        [],
    )
    .unwrap();
    assert!(load_persisted_models(&conn, "codex").is_empty());

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn markdown_summary_protocol_parses_validates_and_matches_frozen_json_contract() {
    let tmp = make_temp_dir("md-protocol");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();
    // Add two more sentences (one sharing block_index=1 to verify paragraph grouping)
    conn.execute(
        "INSERT INTO source_blocks (
            id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
            logical_chapter_title, spine_href, block_index, sentence_index,
            occurrence, xpath, text_quote, text_hash
        ) VALUES
            ('src_a1b2c3d4_0_1_1_1111111111', 'book_1', 'a1b2c3d4e5f60000', 'ch_0', 0, '第一章 去杠杆机制',
             '第一章 去杠杆机制', 'ch1.xhtml', 1, 1, 0, '/html/body/p[1]',
             '此时信贷扩张难以依靠价格工具重启。', 'hash03'),
            ('src_a1b2c3d4_0_3_0_2222222222', 'book_1', 'a1b2c3d4e5f60000', 'ch_0', 0, '第一章 去杠杆机制',
             '第一章 去杠杆机制', 'ch1.xhtml', 3, 0, 0, '/html/body/p[3]',
             '过度印钞则会触发货币贬值与资本外流。', 'hash04')",
        [],
    )
    .unwrap();
    let seed = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();
    let refs: Vec<&crate::contracts::SourceBlock> = seed.source_blocks.iter().collect();
    assert_eq!(refs.len(), 4);

    // 1. Minimal numbered text keeps paragraph breaks and stays lean
    let source_txt = format_source_blocks_as_text(&refs, Some("第一章 去杠杆机制"));
    assert!(source_txt.contains("[s1] 当利率触及零下限时，常规降息刺激需求的效果明显减弱。 [s2] 此时信贷扩张难以依靠价格工具重启。\n\n[s3] 和谐去杠杆需要通过债务重组、紧缩与适度货币化平衡通缩压力。\n\n[s4] 过度印钞则会触发货币贬值与资本外流。"));

    // 2. Native Markdown with ranges, adjacent badges, pre-punctuation badge, duplicated short tail,
    //    preserved prose brackets `[1]` / `[0,1]`, inline code decoy ``[s999]``, and `【目标标题】` link
    let md = r#"```markdown
##### 零利率下限的政策约束【宏观机制】

当利率触及零下限时，参考文献 [1] 与区间 [0,1] 下的常规降息会失效。[s1][s2] 同一结论重复时也应唯一锚定：常规降息会失效。[s1]

行内代码 `[s999]` 不应被误解析，且标点前的引用也能归一[s1-s3]。

###### 过度货币化的风险【宏观机制】

如果货币化超出均衡边界，就会触发贬值与资本外流，并反过来影响【零利率下限的政策约束】。[s3, s4]
```"#;

    let parsed = parse_and_validate_markdown_summary(md, &refs);
    assert!(parsed.ok, "expected valid markdown, got error: {:?}", parsed.error);
    assert_eq!(parsed.items.len(), 2);

    let l5 = &parsed.items[0];
    let l6 = &parsed.items[1];
    assert_eq!(l5.level, 5);
    assert_eq!(l5.title, "零利率下限的政策约束");
    assert_eq!(l5.topic_label, "宏观机制");
    assert_eq!(l5.parent_item_id, None);
    assert!(l5.body.contains("参考文献 [1] 与区间 [0,1]"));
    assert!(l5.body.contains("`[s999]`"));
    assert!(!l5.body.contains("[s1]"));
    assert!(!l5.body.contains("[s1-s3]"));
    assert_eq!(l5.citations.len(), 3);
    // Pre-punctuation `[s1-s3]。` must anchor AFTER the trailing `。`
    assert!(l5.citations[2].after.ends_with('。'));
    assert_eq!(l5.citations[2].source_ids.len(), 3);

    assert_eq!(l6.level, 6);
    assert_eq!(l6.title, "过度货币化的风险");
    assert_eq!(l6.topic_label, "宏观机制");
    assert_eq!(l6.parent_item_id.as_deref(), Some(l5.id.as_str()));
    assert_eq!(l6.related_item_ids, vec![l5.id.clone()]);

    // 3. Cross-check 100% compatibility with the strict frozen JSON validator
    let known: HashSet<String> = refs.iter().map(|s| s.id.clone()).collect();
    let serialized = json!({ "items": parsed.items }).to_string();
    let json_check = validate_summary_payload(&serialized, &known);
    assert!(
        json_check.ok,
        "Markdown output must satisfy frozen JSON contract: {:?}",
        json_check.error
    );

    // 4. Roundtrip through `format_notes_as_markdown` (used by chapterMerge)
    let merge_md = format_notes_as_markdown(&parsed.items, &refs);
    assert!(merge_md.contains("##### 零利率下限的政策约束【宏观机制】"));
    assert!(merge_md.contains("###### 过度货币化的风险"));
    assert!(merge_md.contains("[s1-s3]"));
    let reparsed = parse_and_validate_markdown_summary(&merge_md, &refs);
    assert!(reparsed.ok, "roundtrip notes.md failed: {:?}", reparsed.error);
    assert_eq!(reparsed.items.len(), 2);

    // 5. Empty batch marker & chat fallback extractor
    let empty_res = parse_and_validate_markdown_summary("<!-- EMPTY -->\n", &refs);
    assert!(empty_res.ok && empty_res.items.is_empty());

    let chat_wrapped = "已整理完成：\n\n```markdown\n##### 测试标题【测试主题】\n\n测试正文。[s1]\n```\n\n请查收。";
    let extracted_reply = extract_markdown_summary_reply(chat_wrapped).unwrap();
    let reply_res = validate_summary_batch_output(&extracted_reply, &refs);
    assert!(reply_res.ok && reply_res.items.len() == 1);

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn markdown_summary_rejects_invalid_headings_missing_citations_and_out_of_range() {
    let tmp = make_temp_dir("md-reject");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();
    let seed = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();
    let refs: Vec<&crate::contracts::SourceBlock> = seed.source_blocks.iter().collect();

    // 1. Preamble before first #####
    assert!(!parse_and_validate_markdown_summary("前言说明\n\n##### 标题【主题】\n\n正文。[s1]", &refs).ok);
    // 2. Illegal heading level (####)
    assert!(!parse_and_validate_markdown_summary("#### 标题【主题】\n\n正文。[s1]", &refs).ok);
    // 3. Level-5 missing 【所属笔记】
    assert!(!parse_and_validate_markdown_summary("##### 缺少主题\n\n正文。[s1]", &refs).ok);
    // 4. Orphan level-6 before any level-5
    assert!(!parse_and_validate_markdown_summary("###### 孤立子标题\n\n正文。[s1]", &refs).ok);
    // 5. Missing citations
    assert!(!parse_and_validate_markdown_summary("##### 无引用【主题】\n\n只有正文没有来源。", &refs).ok);
    // 6. Out-of-range citation [s9] (only s1..s2 exist)
    let oor = parse_and_validate_markdown_summary("##### 越界【主题】\n\n正文。[s9]", &refs);
    assert!(!oor.ok);
    assert!(oor.error.unwrap().contains("s1..s2"));
    // 7. Reversed range [s2-s1] and zero [s0]
    assert!(!parse_and_validate_markdown_summary("##### 倒置【主题】\n\n正文。[s2-s1]", &refs).ok);
    assert!(!parse_and_validate_markdown_summary("##### 零号【主题】\n\n正文。[s0]", &refs).ok);
    // 8. Orphan citation with no preceding text
    assert!(!parse_and_validate_markdown_summary("##### 孤立角标【主题】\n\n[s1]", &refs).ok);

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn offline_node_and_python_validators_accept_valid_and_reject_bad_markdown() {
    let tmp = make_temp_dir("offline-validators");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();
    let seed = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();
    let task = build_summary_task(
        &seed,
        "antigravity",
        "gemini-4-neon",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_val",
        None,
        None,
    )
    .unwrap();
    let ws = write_task_workspace(
        &db.data_dir,
        &task,
        &seed.book_title,
        &seed.chapter_titles,
        &seed.source_blocks,
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();
    std::fs::write(ws.join("validate_result.py"), build_manual_python_validator()).unwrap();

    let good_md = "##### 常规降息失效【宏观机制】\n\n利率触及零下限时常规降息效果减弱。[s1]\n\n###### 和谐去杠杆\n\n通过债务重组与适度货币化平衡通缩压力。[s1-s2]\n";
    let bad_md = "##### 越界引用【宏观机制】\n\n越界编号。[s9]\n";

    let batch_result = ws.join("batch_0").join("result.md");
    std::fs::write(&batch_result, good_md).unwrap();

    // Run Node validator if `node` is installed on host
    if let Ok(out) = std::process::Command::new("node")
        .arg(ws.join("batch_0").join("validate-result.cjs"))
        .output()
    {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "node validator failed on valid md: {stderr}");
        assert!(stdout.contains("VALID_SUMMARY_RESULT (2 items)"), "unexpected node stdout: {stdout}");

        // Empty batch check
        std::fs::write(&batch_result, "<!-- EMPTY -->\n").unwrap();
        let empty_out = std::process::Command::new("node")
            .arg(ws.join("batch_0").join("validate-result.cjs"))
            .output()
            .unwrap();
        assert!(empty_out.status.success());
        assert!(String::from_utf8_lossy(&empty_out.stdout).contains("VALID_SUMMARY_RESULT (0 items)"));

        // Invalid batch check
        std::fs::write(&batch_result, bad_md).unwrap();
        let bad_out = std::process::Command::new("node")
            .arg(ws.join("batch_0").join("validate-result.cjs"))
            .output()
            .unwrap();
        assert!(!bad_out.status.success(), "node validator must reject out-of-range citation");
    }

    // Run Python validator if `python` or `python3` is installed on host
    std::fs::write(&batch_result, good_md).unwrap();
    let py_bin = ["python", "python3"]
        .into_iter()
        .find(|bin| std::process::Command::new(bin).arg("--version").output().is_ok());
    if let Some(py) = py_bin {
        let out = std::process::Command::new(py)
            .arg(ws.join("validate_result.py"))
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "python validator failed on valid md: {stderr}");
        assert!(stdout.contains("ALL_BATCHES_VALID"), "unexpected python stdout: {stdout}");

        std::fs::write(&batch_result, bad_md).unwrap();
        let bad_out = std::process::Command::new(py)
            .arg(ws.join("validate_result.py"))
            .output()
            .unwrap();
        assert!(!bad_out.status.success(), "python validator must reject out-of-range citation");
    }

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn windowed_dispatch_selection_and_overwrite_ready_batch_behavior() {
    let tmp = make_temp_dir("windowed-dispatch");
    let db = seed_two_chapter_db(&tmp);
    let mut conn = db.conn.lock().unwrap();
    // Seed 5 more chapters (total 7 chapters) to verify multi-session window capping
    let mut all_ch_ids = vec!["ch_0".to_string(), "ch_1".to_string()];
    for i in 2..7 {
        let cid = format!("ch_{i}");
        all_ch_ids.push(cid.clone());
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES (?1, 'book_1', ?2, 'ch.xhtml', ?3, 0, 1, 1)",
            params![cid, i as i64, format!("第 {i} 章")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
            ) VALUES (?1, 'book_1', 'a1b2c3d4e5f60000', ?2, ?3, ?4, ?4, 'ch.xhtml', 0, 0, 0, '/html/body/p[1]', ?5, 'h')",
            params![
                format!("src_a1b2c3d4_{i}_0_0_000000000{i}"),
                cid,
                i as i64,
                format!("第 {i} 章"),
                format!("这是第 {i} 章的核心论述内容。")
            ],
        )
        .unwrap();
    }

    let seed = load_book_summary_seed(&conn, "book_1", &all_ch_ids).unwrap();
    let mut task = build_summary_task(
        &seed,
        "antigravity",
        "gemini-4-neon",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_win",
        None,
        None,
    )
    .unwrap();
    assert_eq!(task.batches.len(), 7);
    upsert_summary_task(&conn, &task).unwrap();

    // Window respects max_batches=5
    let w1 = select_next_dispatch_window(&task, &seed.source_blocks, 5, 100_000);
    assert_eq!(w1, vec!["batch_0", "batch_1", "batch_2", "batch_3", "batch_4"]);

    // Window respects tight max_tokens while always making at least 1 batch of progress
    let w_tiny = select_next_dispatch_window(&task, &seed.source_blocks, 5, 1);
    assert_eq!(w_tiny, vec!["batch_0"]);

    // Live import draft -> then window_finalize_import overwrites ready batch_0 with revised Markdown
    let mut draft_map = std::collections::BTreeMap::new();
    draft_map.insert(
        "batch_0".to_string(),
        "##### 初稿标题【宏观机制】\n\n初稿内容。[s1]\n".to_string(),
    );
    let r1 = import_batch_map_into_db_with_options(
        &mut conn,
        &db.data_dir,
        "book_1",
        &task.id,
        &draft_map,
        BatchImportOptions::live_incremental(),
    )
    .unwrap();
    assert_eq!(r1.imported_batch_ids, vec!["batch_0"]);

    let mut revised_map = std::collections::BTreeMap::new();
    revised_map.insert(
        "batch_0".to_string(),
        "##### 修订终稿标题【宏观机制】\n\n修订后的更准确内容。[s1,s2]\n".to_string(),
    );
    let r2 = import_batch_map_into_db_with_options(
        &mut conn,
        &db.data_dir,
        "book_1",
        &task.id,
        &revised_map,
        BatchImportOptions::window_finalize_import(),
    )
    .unwrap();
    assert_eq!(r2.imported_batch_ids, vec!["batch_0"]);

    let committed_title: String = conn
        .query_row(
            "SELECT title FROM summary_items WHERE book_id = 'book_1' AND chapter_id = 'ch_0'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(committed_title, "修订终稿标题");

    // Next window now advances past batch_0
    task = load_summary_task(&conn, &task.id).unwrap().unwrap();
    let w2 = select_next_dispatch_window(&task, &seed.source_blocks, 5, 100_000);
    assert_eq!(w2, vec!["batch_1", "batch_2", "batch_3", "batch_4", "batch_5"]);

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn summary_dispatch_prefs_persists_channel_and_per_provider_models_without_clearing() {
    use crate::ai::regenerate::{load_summary_dispatch_prefs, save_summary_dispatch_prefs};

    let tmp = make_temp_dir("dispatch-prefs");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();

    let defaults = load_summary_dispatch_prefs(&conn);
    assert_eq!(defaults.channel, "antigravity");
    assert_eq!(defaults.antigravity.model_id, "");
    assert_eq!(defaults.codex.model_id, "");

    // Save Antigravity model
    let p1 = save_summary_dispatch_prefs(
        &conn,
        Some("antigravity"),
        Some("antigravity"),
        Some("gemini-4-neon"),
        Some("xhigh"),
    )
    .unwrap();
    assert_eq!(p1.channel, "antigravity");
    assert_eq!(p1.antigravity.model_id, "gemini-4-neon");
    assert_eq!(p1.antigravity.reasoning_effort, "xhigh");

    // Switch to Codex and save Codex model — Antigravity memory must remain intact
    let p2 = save_summary_dispatch_prefs(
        &conn,
        Some("codex"),
        Some("codex"),
        Some("gpt-6-luna"),
        Some("high"),
    )
    .unwrap();
    assert_eq!(p2.channel, "codex");
    assert_eq!(p2.antigravity.model_id, "gemini-4-neon");
    assert_eq!(p2.antigravity.reasoning_effort, "xhigh");
    assert_eq!(p2.codex.model_id, "gpt-6-luna");
    assert_eq!(p2.codex.reasoning_effort, "high");

    // Empty modelId/effort update while switching channel must not wipe remembered model
    let p3 = save_summary_dispatch_prefs(
        &conn,
        Some("gemini_web_zip"),
        Some("codex"),
        Some(""),
        Some(""),
    )
    .unwrap();
    assert_eq!(p3.channel, "gemini_web_zip");
    assert_eq!(p3.codex.model_id, "gpt-6-luna");
    assert_eq!(p3.codex.reasoning_effort, "high");

    // Reload from SQLite
    let reloaded = load_summary_dispatch_prefs(&conn);
    assert_eq!(reloaded, p3);

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn resolve_rewrite_target_uses_dedicated_rewrite_prefs_and_ignores_summary_tasks() {
    use crate::ai::regenerate::{
        load_summary_rewrite_prefs, resolve_rewrite_target_with_availability,
        save_summary_dispatch_prefs, save_summary_rewrite_prefs,
    };

    let tmp = make_temp_dir("rewrite-target");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();

    // Seed summary_dispatch_prefs AND a book summary task with heavy carbon/high settings
    save_summary_dispatch_prefs(
        &conn,
        Some("codex"),
        Some("codex"),
        Some("gpt-6-luna"),
        Some("xhigh"),
    )
    .unwrap();
    let seed = load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap();
    let mut agy_task = build_summary_task(
        &seed,
        "antigravity",
        "gemini-4-carbon",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "ph1",
        None,
        None,
    )
    .unwrap();
    agy_task.created_at = "2026-11-30T10:00:00Z".into();
    upsert_summary_task(&conn, &agy_task).unwrap();

    // 1. Before configuring summary_rewrite_prefs: MUST ignore BOTH summary_tasks (gemini-4-carbon)
    //    and summary_dispatch_prefs (codex/gpt-6-luna), falling back to default Antigravity model.
    let r1 =
        resolve_rewrite_target_with_availability(&conn, None, None, None, true, true).unwrap();
    assert_eq!(r1.provider, "antigravity");
    assert_eq!(r1.model_id, "gemini-4-neon");
    assert_eq!(r1.reasoning_effort, "high");

    // 2. Persist dedicated summary_rewrite_prefs independently per provider
    let p1 = save_summary_rewrite_prefs(&conn, Some("antigravity"), Some("gemini-4-neon"), Some("medium"))
        .unwrap();
    assert_eq!(p1.provider, "antigravity");
    assert_eq!(p1.antigravity.model_id, "gemini-4-neon");
    assert_eq!(p1.antigravity.reasoning_effort, "medium");

    let p2 = save_summary_rewrite_prefs(&conn, Some("codex"), Some("gpt-5.6-terra"), Some("low"))
        .unwrap();
    assert_eq!(p2.provider, "codex");
    assert_eq!(p2.antigravity.model_id, "gemini-4-neon");
    assert_eq!(p2.codex.model_id, "gpt-5.6-terra");
    assert_eq!(p2.codex.reasoning_effort, "low");

    // Switching provider with empty modelId/effort must not wipe remembered values
    let p3 = save_summary_rewrite_prefs(&conn, Some("antigravity"), Some(""), Some("")).unwrap();
    assert_eq!(p3.provider, "antigravity");
    assert_eq!(p3.antigravity.model_id, "gemini-4-neon");
    assert_eq!(p3.antigravity.reasoning_effort, "medium");
    assert_eq!(p3.codex.model_id, "gpt-5.6-terra");
    assert_eq!(load_summary_rewrite_prefs(&conn), p3);

    // 3. Resolution follows dedicated summary_rewrite_prefs, still ignoring book summary_tasks
    let r2 =
        resolve_rewrite_target_with_availability(&conn, None, None, None, true, true).unwrap();
    assert_eq!(r2.provider, "antigravity");
    assert_eq!(r2.model_id, "gemini-4-neon");
    assert_eq!(r2.reasoning_effort, "medium");

    // 4. Explicit per-call override takes precedence over saved rewrite prefs
    let r3 = resolve_rewrite_target_with_availability(
        &conn,
        Some("codex"),
        Some("gpt-6-luna"),
        Some("high"),
        true,
        true,
    )
    .unwrap();
    assert_eq!(r3.provider, "codex");
    assert_eq!(r3.model_id, "gpt-6-luna");
    assert_eq!(r3.reasoning_effort, "high");

    // Explicit override to an unavailable provider fails clearly instead of silently switching
    let r3_err = resolve_rewrite_target_with_availability(
        &conn,
        Some("codex"),
        Some("gpt-6-luna"),
        Some("high"),
        true,
        false,
    );
    assert!(r3_err.is_err());

    // 5. Without explicit override, if preferred provider CLI is unavailable, gracefully falls back
    //    to the ready provider using its own remembered rewrite model
    let r4 =
        resolve_rewrite_target_with_availability(&conn, None, None, None, false, true).unwrap();
    assert_eq!(r4.provider, "codex");
    assert_eq!(r4.model_id, "gpt-5.6-terra");
    assert_eq!(r4.reasoning_effort, "low");

    // 6. Neither CLI ready -> explicit error
    let r5 = resolve_rewrite_target_with_availability(&conn, None, None, None, false, false);
    assert!(r5.is_err());

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn single_note_rewrite_window_prompt_omits_old_draft_and_parses_l5_and_l6() {
    use crate::ai::markdown_summary::parse_single_rewritten_markdown_note;
    use crate::ai::regenerate::{
        build_rewrite_context, build_single_note_rewrite_prompt, select_rewrite_source_window,
        MAX_REWRITE_CONTEXT_TOKENS,
    };

    let tmp = make_temp_dir("rewrite-window");
    let db = seed_test_db(&tmp);
    let mut conn = db.conn.lock().unwrap();

    // Seed 5 paragraphs (blocks 0..4) in ch_0
    conn.execute("DELETE FROM source_blocks WHERE book_id = 'book_1'", [])
        .unwrap();
    for blk in 0..5i64 {
        let sid = format!("src_a1b2c3d4_0_{blk}_0_000000000{blk}");
        let quote = format!("第{blk}段的核心事实陈述句，用于测试局部窗口边界。");
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
             ) VALUES (?1, 'book_1', 'a1b2c3d4e5f60000', 'ch_0', 0, '第一章', '第一章', 'ch1.xhtml',
                       ?2, 0, 0, '/html/body/p', ?3, ?4)",
            params![sid, blk, quote, format!("h_{blk}")],
        )
        .unwrap();
    }

    // Commit 3 notes: prev L5, target L5 (citing block 2), child L6 (citing block 2)
    let items = vec![
        crate::contracts::SummaryBatchItem {
            id: "ch_0:b0:prev".into(),
            level: 5,
            topic_label: "宏观机制".into(),
            title: "前序卡片标题".into(),
            body: "前序卡片内容。".into(),
            parent_item_id: None,
            source_ids: vec!["src_a1b2c3d4_0_0_0_0000000000".into()],
            related_item_ids: vec![],
            citations: vec![SummaryCitation {
                after: "前序卡片内容。".into(),
                source_ids: vec!["src_a1b2c3d4_0_0_0_0000000000".into()],
            }],
        },
        crate::contracts::SummaryBatchItem {
            id: "ch_0:b0:target".into(),
            level: 5,
            topic_label: "宏观机制".into(),
            title: "旧版写得很差的标题".into(),
            body: "这是绝对不应出现在默认盲重写提示词里的旧草稿独有词XYZ999。".into(),
            parent_item_id: None,
            source_ids: vec!["src_a1b2c3d4_0_2_0_0000000002".into()],
            related_item_ids: vec![],
            citations: vec![SummaryCitation {
                after: "旧草稿独有词XYZ999。".into(),
                source_ids: vec!["src_a1b2c3d4_0_2_0_0000000002".into()],
            }],
        },
        crate::contracts::SummaryBatchItem {
            id: "ch_0:b0:child".into(),
            level: 6,
            topic_label: "宏观机制".into(),
            title: "子要点卡片".into(),
            body: "子要点正文内容。".into(),
            parent_item_id: Some("ch_0:b0:target".into()),
            source_ids: vec!["src_a1b2c3d4_0_2_0_0000000002".into()],
            related_item_ids: vec![],
            citations: vec![SummaryCitation {
                after: "子要点正文内容。".into(),
                source_ids: vec!["src_a1b2c3d4_0_2_0_0000000002".into()],
            }],
        },
    ];
    commit_chapter_summary_items(&mut conn, "book_1", "ch_0", "task_seed", &items).unwrap();

    // Tight budget window keeps core block 2 and stops expanding once budget is hit
    let all_blocks =
        crate::ai::workspace::load_source_blocks_for_chapters(&conn, "book_1", &["ch_0".into()])
            .unwrap();
    let (tight_win, cs, ce) = select_rewrite_source_window(
        &all_blocks,
        &["src_a1b2c3d4_0_2_0_0000000002".into()],
        1,
    );
    assert_eq!(tight_win.len(), 1);
    assert_eq!(tight_win[0].id, "src_a1b2c3d4_0_2_0_0000000002");
    assert_eq!((cs, ce), (1, 1));

    // Normal context builds expanded window + immediate neighbor titles only
    let ctx = build_rewrite_context(&conn, "book_1", "ch_0", "ch_0:b0:target").unwrap();
    assert_eq!(ctx.prev_note_title.as_deref(), Some("前序卡片标题"));
    assert_eq!(ctx.next_note_title.as_deref(), Some("子要点卡片"));
    assert!(ctx.window_blocks.len() >= 3);
    assert!(MAX_REWRITE_CONTEXT_TOKENS >= 3000);

    // Default rewrite prompt (instruction=None) MUST omit old draft body & title to avoid anchoring
    // and explicitly prioritize the single-block structure constraint over splitting rules.
    let blind_prompt = build_single_note_rewrite_prompt(&ctx, DEFAULT_ATOMIC_NOTES_SKILL, None);
    assert!(!blind_prompt.contains("XYZ999"));
    assert!(!blind_prompt.contains("旧版写得很差的标题"));
    assert!(blind_prompt.contains("前序卡片标题"));
    assert!(blind_prompt.contains("子要点卡片"));
    assert!(blind_prompt.contains("单条结构约束优先于拆块规则"));
    assert!(blind_prompt.contains("忽略外部通用对话或全局写作样式规则"));
    assert!(!blind_prompt.contains("加粗"));

    // Retry correction prompt MUST be self-contained with original source context (no session/resume dependency)
    let retry_prompt = crate::ai::regenerate::build_single_note_correction_prompt(
        &blind_prompt,
        "单条重写必须只输出 1 条原子笔记",
        5,
        ctx.window_blocks.len(),
    );
    assert!(retry_prompt.contains("封闭原文"));
    assert!(retry_prompt.contains("单条重写必须只输出 1 条原子笔记"));

    // Guided rewrite prompt (instruction=Some) includes existing note + instruction
    let guided_prompt =
        build_single_note_rewrite_prompt(&ctx, DEFAULT_ATOMIC_NOTES_SKILL, Some("补充具体边界条件"));
    assert!(guided_prompt.contains("XYZ999"));
    assert!(guided_prompt.contains("补充具体边界条件"));

    // Parse valid single L5 rewrite and reject multi-note output
    let win_refs: Vec<&crate::contracts::SourceBlock> = ctx.window_blocks.iter().collect();
    let parsed_l5 = parse_single_rewritten_markdown_note(
        "##### 重写后的清晰标题【宏观机制】\n\n这是基于原文重写的清晰表述。[s3]\n",
        5,
        "宏观机制",
        &win_refs,
    )
    .unwrap();
    assert_eq!(parsed_l5.level, 5);
    assert_eq!(parsed_l5.title, "重写后的清晰标题");
    assert_eq!(parsed_l5.topic_label, "宏观机制");
    assert_eq!(parsed_l5.citations.len(), 1);

    let multi_err = parse_single_rewritten_markdown_note(
        "##### 第一条【宏观机制】\n\n内容一。[s1]\n\n##### 第二条【宏观机制】\n\n内容二。[s2]\n",
        5,
        "宏观机制",
        &win_refs,
    );
    assert!(multi_err.is_err());

    // Parse valid L6 rewrite (keeps parent topic label) AND tolerate empty echoed parent `#####` header
    let child_ctx = build_rewrite_context(&conn, "book_1", "ch_0", "ch_0:b0:child").unwrap();
    assert_eq!(child_ctx.parent_note_title.as_deref(), Some("旧版写得很差的标题"));
    assert_eq!(
        child_ctx.parent_note_body.as_deref(),
        Some("这是绝对不应出现在默认盲重写提示词里的旧草稿独有词XYZ999。")
    );

    // L6 blind rewrite prompt MUST include the parent note body to prevent repeating parent content,
    // while still omitting the child's own old draft body to avoid anchoring.
    let child_blind_prompt =
        build_single_note_rewrite_prompt(&child_ctx, DEFAULT_ATOMIC_NOTES_SKILL, None);
    assert!(child_blind_prompt.contains("已展开的正文"));
    assert!(child_blind_prompt.contains("禁止重复复述"));
    assert!(child_blind_prompt.contains("XYZ999"));
    assert!(!child_blind_prompt.contains("子要点正文内容。"));
    assert!(!child_blind_prompt.contains("- 上一条笔记：旧版写得很差的标题"));

    let child_refs: Vec<&crate::contracts::SourceBlock> = child_ctx.window_blocks.iter().collect();
    let parsed_l6 = parse_single_rewritten_markdown_note(
        "###### 精炼后的子要点\n\n聚焦子要点的准确陈述。[s3]\n",
        6,
        "宏观机制",
        &child_refs,
    )
    .unwrap();
    assert_eq!(parsed_l6.level, 6);
    assert_eq!(parsed_l6.title, "精炼后的子要点");
    assert_eq!(parsed_l6.topic_label, "宏观机制");

    let parsed_l6_with_empty_parent = parse_single_rewritten_markdown_note(
        "##### 旧版写得很差的标题【宏观机制】\n\n###### 精炼后的子要点二\n\n聚焦子要点的准确陈述。[s3]\n",
        6,
        "宏观机制",
        &child_refs,
    )
    .unwrap();
    assert_eq!(parsed_l6_with_empty_parent.level, 6);
    assert_eq!(parsed_l6_with_empty_parent.title, "精炼后的子要点二");
    assert_eq!(parsed_l6_with_empty_parent.topic_label, "宏观机制");

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn single_note_in_place_update_preserves_ids_syncs_fts_and_restores_cleanly() {
    use crate::ai::regenerate::update_single_summary_item_in_db;

    let tmp = make_temp_dir("rewrite-inplace");
    let db = seed_test_db(&tmp);
    let mut conn = db.conn.lock().unwrap();

    let seed_items = vec![
        crate::contracts::SummaryBatchItem {
            id: "ch_0:b0:card_1".into(),
            level: 5,
            topic_label: "宏观机制".into(),
            title: "原版标题甲".into(),
            body: "原版独有关键词ALPHA123。".into(),
            parent_item_id: None,
            source_ids: vec!["src_a1b2c3d4_0_1_0_0123456789".into()],
            related_item_ids: vec![],
            citations: vec![SummaryCitation {
                after: "ALPHA123。".into(),
                source_ids: vec!["src_a1b2c3d4_0_1_0_0123456789".into()],
            }],
        },
        crate::contracts::SummaryBatchItem {
            id: "ch_0:b0:card_2".into(),
            level: 6,
            topic_label: "宏观机制".into(),
            title: "子卡不受影响".into(),
            body: "子卡原文内容。".into(),
            parent_item_id: Some("ch_0:b0:card_1".into()),
            source_ids: vec!["src_a1b2c3d4_0_2_0_abcdef1234".into()],
            related_item_ids: vec![],
            citations: vec![SummaryCitation {
                after: "子卡原文内容。".into(),
                source_ids: vec!["src_a1b2c3d4_0_2_0_abcdef1234".into()],
            }],
        },
    ];
    commit_chapter_summary_items(&mut conn, "book_1", "ch_0", "task_orig", &seed_items).unwrap();

    // Update card_1 in place
    let updated = update_single_summary_item_in_db(
        &mut conn,
        "book_1",
        "ch_0",
        "ch_0:b0:card_1",
        "新版重写标题乙",
        "政策机制",
        "新版独有关键词BETA789。",
        &["src_a1b2c3d4_0_1_0_0123456789".into()],
        &[],
        &[SummaryCitation {
            after: "BETA789。".into(),
            source_ids: vec!["src_a1b2c3d4_0_1_0_0123456789".into()],
        }],
    )
    .unwrap();

    assert_eq!(updated.id, "ch_0:b0:card_1");
    assert_eq!(updated.sort_order, 0);
    assert_eq!(updated.level, 5);
    assert_eq!(updated.task_id, "task_orig");
    assert_eq!(updated.title, "新版重写标题乙");
    assert_eq!(updated.topic_label, "政策机制");

    // Verify FTS5 index reflects ONLY the new text, not the replaced old text
    let old_hits: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items_fts WHERE summary_items_fts MATCH '\"ALPHA123\"'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let new_hits: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items_fts WHERE summary_items_fts MATCH '\"BETA789\"'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(old_hits, 0);
    assert_eq!(new_hits, 1);

    // Child card remains untouched with intact parent link
    let child_parent: Option<String> = conn
        .query_row(
            "SELECT parent_item_id FROM summary_items WHERE book_id = 'book_1' AND item_id = 'ch_0:b0:card_2'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(child_parent.as_deref(), Some("ch_0:b0:card_1"));

    // Restore original snapshot cleanly (Undo)
    let restored = update_single_summary_item_in_db(
        &mut conn,
        "book_1",
        "ch_0",
        "ch_0:b0:card_1",
        "原版标题甲",
        "宏观机制",
        "原版独有关键词ALPHA123。",
        &["src_a1b2c3d4_0_1_0_0123456789".into()],
        &[],
        &[SummaryCitation {
            after: "ALPHA123。".into(),
            source_ids: vec!["src_a1b2c3d4_0_1_0_0123456789".into()],
        }],
    )
    .unwrap();
    assert_eq!(restored.title, "原版标题甲");
    let restored_hits: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM summary_items_fts WHERE summary_items_fts MATCH '\"ALPHA123\"'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(restored_hits, 1);

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn agy_text_only_policy_denies_all_tool_calls() {
    let tmp = make_temp_dir("text-only-policy");
    let ws = tmp.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(ws.join(".ai-reader-workspace"), "single-note-rewrite").unwrap();
    std::fs::write(ws.join("source.txt"), "[s1] hello").unwrap();

    let read_tool = json!({
        "kind": "read",
        "name": "read_file",
        "args": { "path": ws.join("source.txt").to_string_lossy() }
    });
    assert!(evaluate_agy_permission(&ws, AgyPolicy::Chat, &read_tool));
    assert!(!evaluate_agy_permission(&ws, AgyPolicy::TextOnly, &read_tool));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn agy_session_update_parser_tracks_thoughts_text_and_other_activity() {
    use crate::ai::agy_acp::{
        extract_acp_prompt_result_text, parse_agy_session_update, AgyUpdateEvent,
    };

    // Standard text chunk object
    let ev = parse_agy_session_update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "content": { "type": "text", "text": "hello" }
    }));
    assert_eq!(ev, AgyUpdateEvent::TextChunk("hello".into()));

    // Array content shape
    let ev_arr = parse_agy_session_update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "content": [
            { "type": "text", "text": "part1" },
            { "type": "text", "text": "part2" }
        ]
    }));
    assert_eq!(ev_arr, AgyUpdateEvent::TextChunk("part1part2".into()));

    // Thinking chunk must emit ThoughtChunk so idle timeout refreshes while reasoning
    let ev_thought = parse_agy_session_update(&json!({
        "sessionUpdate": "agent_thought_chunk",
        "content": { "type": "text", "text": "internal thinking" }
    }));
    assert_eq!(ev_thought, AgyUpdateEvent::ThoughtChunk);

    // Other updates (e.g. plan / usage_update) must emit Activity rather than being dropped
    let ev_other = parse_agy_session_update(&json!({
        "sessionUpdate": "usage_update",
        "used": 100
    }));
    assert_eq!(
        ev_other,
        AgyUpdateEvent::Activity {
            kind: "usage_update".into()
        }
    );

    // Prompt result fallback extraction
    assert_eq!(
        extract_acp_prompt_result_text(&json!({
            "stopReason": "end_turn",
            "message": { "content": [{ "type": "text", "text": "fallback md" }] }
        })),
        Some("fallback md".into())
    );
}

#[test]
fn agy_permission_option_selector_avoids_spurious_cancel_on_reject() {
    use crate::ai::agy_acp::select_agy_permission_option;

    let opts = vec![
        json!({ "optionId": "opt-allow", "kind": "allow_once" }),
        json!({ "optionId": "opt-reject-all", "kind": "reject_always" }),
    ];
    assert_eq!(
        select_agy_permission_option(AgyPolicy::TextOnly, false, &opts),
        Some("opt-reject-all".into())
    );
    assert_eq!(
        select_agy_permission_option(AgyPolicy::ManualTask, false, &opts),
        Some("opt-reject-all".into())
    );

    let custom_opts = vec![
        json!({ "optionId": "allow_custom", "kind": "other" }),
        json!({ "optionId": "deny_custom", "kind": "other" }),
    ];
    assert_eq!(
        select_agy_permission_option(AgyPolicy::TextOnly, false, &custom_opts),
        Some("deny_custom".into())
    );
    // ManualTask must still refuse non-allow_once approvals
    assert_eq!(
        select_agy_permission_option(AgyPolicy::ManualTask, true, &custom_opts),
        None
    );
}

#[test]
fn agy_trace_recorder_coalesces_and_timeout_error_diagnoses_cause() {
    use crate::ai::agy_acp::{build_agy_timeout_error, AgyTraceRecorder, AgyTurnDiagnostics};

    let mut rec = AgyTraceRecorder::default();
    rec.record("init_ok", 100);
    rec.record("upd:thought", 2000);
    rec.record("upd:thought", 5500);
    rec.record("upd:thought", 9000);
    rec.record("err:Authorization: Bearer secret_token_1234567890", 9500);
    let rendered = rec.render();
    assert_eq!(rendered.len(), 3);
    assert_eq!(rendered[0], "+0.1s init_ok");
    assert_eq!(rendered[1], "+2.0s..+9.0s upd:thought x3");
    assert!(!rendered[2].contains("secret_token_1234567890"));

    // Rate-limit clue in stderr
    let diag_rate = AgyTurnDiagnostics {
        elapsed_ms: 185_000,
        idle_ms: 180_000,
        stderr_tail: vec!["HTTP 429 RESOURCE_EXHAUSTED retrying".into()],
        ..Default::default()
    };
    let msg_rate = build_agy_timeout_error(&diag_rate, "idle");
    assert!(msg_rate.contains("限流") || msg_rate.contains("排队"));

    // Long thinking hitting hard deadline
    let diag_think = AgyTurnDiagnostics {
        elapsed_ms: 600_000,
        idle_ms: 1_200,
        thought_chunks: 120,
        text_chunks: 0,
        ..Default::default()
    };
    let msg_think = build_agy_timeout_error(&diag_think, "hard_deadline");
    assert!(msg_think.contains("深度思考"));
    assert!(msg_think.contains("600"));

    // Silent idle timeout
    let diag_idle = AgyTurnDiagnostics {
        elapsed_ms: 365_000,
        idle_ms: 360_000,
        ..Default::default()
    };
    let msg_idle = build_agy_timeout_error(&diag_idle, "idle");
    assert!(msg_idle.contains("360"));
}

#[test]
fn summary_markdown_protocol_interleaves_figures_roundtrips_merge_and_offline_validators() {
    use crate::ai::markdown_summary::{
        format_notes_as_markdown_with_figures, format_source_blocks_as_text_with_figures,
        parse_and_validate_markdown_summary_with_figures,
        parse_single_rewritten_markdown_note_with_figures,
    };
    use crate::ai::web_zip::build_manual_python_validator;
    use crate::ai::workspace::write_task_workspace_with_figures;
    use crate::contracts::{BookFigure, SourceBlock};
    use crate::epub::tests::build_illustrated_epub_bytes;
    use std::collections::HashMap;

    let tmp = make_temp_dir("summary-figures-protocol");
    let db = seed_test_db(&tmp);
    let epub_path = tmp.join("illustrated.epub");
    std::fs::write(&epub_path, build_illustrated_epub_bytes()).unwrap();

    let sources = {
        let conn = db.conn.lock().unwrap();
        crate::ai::workspace::load_source_blocks_for_chapters(&conn, "book_1", &["ch_0".into()])
            .unwrap()
    };
    let source_refs: Vec<&SourceBlock> = sources.iter().collect();
    assert!(source_refs.len() >= 2);

    let fig1 = BookFigure {
        id: "fig_a1b2c3d4_0_0_0000000001".into(),
        book_id: "book_1".into(),
        chapter_id: "ch_0".into(),
        spine_index: 0,
        after_block_index: source_refs[0].block_index,
        order_in_gap: 0,
        zip_path: "OEBPS/images/fig1.png".into(),
        mime_type: "image/png".into(),
        width: Some(480),
        height: Some(320),
        alt: "stock-flow".into(),
        caption: "图 1 存量与流量".into(),
    };
    let fig2 = BookFigure {
        id: "fig_a1b2c3d4_0_1_0000000002".into(),
        book_id: "book_1".into(),
        chapter_id: "ch_0".into(),
        spine_index: 0,
        after_block_index: source_refs[1].block_index,
        order_in_gap: 0,
        zip_path: "OEBPS/images/fig2.png".into(),
        mime_type: "image/png".into(),
        width: Some(420),
        height: Some(260),
        alt: "".into(),
        caption: "图 2 云朵边界".into(),
    };
    let figs = vec![fig1.clone(), fig2.clone()];
    let fig_refs: Vec<&BookFigure> = figs.iter().collect();

    // 1. Source formatting injects [img1] and [img2] in reading order + header bounds
    let formatted = format_source_blocks_as_text_with_figures(&source_refs, &fig_refs, Some("第一章"), None);
    assert!(formatted.contains("合法原书插图编号：img1..img2"));
    assert!(formatted.contains("[img1] 原书插图"));
    assert!(formatted.contains("[img2] 原书插图"));
    assert!(formatted.find("[s1]").unwrap() < formatted.find("[img1]").unwrap());
    assert!(formatted.find("[img1]").unwrap() < formatted.find("[img2]").unwrap());

    // 2. Parse interleaved per-paragraph figures (both `img1` and `./images/img2.png`)
    let valid_md = [
        "##### 存量流量图示方法【系统思考】",
        "",
        "第一段解释存量用方框、流量用带箭头水管表示。[s1]",
        "",
        "![图 1 存量与流量](img1)",
        "",
        "第二段解释云朵图案代表系统边界外的来源与去处。[s2]",
        "",
        "![图 2 云朵边界](./images/img2.png)",
        "",
    ]
    .join("\n");
    let parsed = parse_and_validate_markdown_summary_with_figures(
        &valid_md,
        &source_refs,
        &fig_refs,
    );
    assert!(parsed.ok, "valid interleaved figure markdown failed: {:?}", parsed.error);
    assert_eq!(parsed.items.len(), 1);
    let body = &parsed.items[0].body;
    assert!(body.contains("![图 1 存量与流量](folio-epub://OEBPS/images/fig1.png)"));
    assert!(body.contains("![图 2 云朵边界](folio-epub://OEBPS/images/fig2.png)"));
    assert!(body.find("第一段解释").unwrap() < body.find("fig1.png").unwrap());
    assert!(body.find("fig1.png").unwrap() < body.find("第二段解释").unwrap());
    assert!(body.find("第二段解释").unwrap() < body.find("fig2.png").unwrap());
    assert_eq!(parsed.items[0].citations.len(), 2);

    // 3. Reject out-of-range imgN and external URLs
    let oob_md = "##### 越界图【系统思考】\n\n第一段正文。[s1]\n\n![越界](img9)\n";
    let oob = parse_and_validate_markdown_summary_with_figures(oob_md, &source_refs, &fig_refs);
    assert!(!oob.ok, "out-of-range img9 must be rejected");

    let ext_md = "##### 外链图【系统思考】\n\n第一段正文。[s1]\n\n![外链](https://evil.test/x.png)\n";
    let ext = parse_and_validate_markdown_summary_with_figures(ext_md, &source_refs, &fig_refs);
    assert!(!ext.ok, "external image URL must be rejected");

    // 4. chapterMerge round-trip: folio-epub:// -> img1/img2 -> re-parse back to folio-epub://
    let notes_md = format_notes_as_markdown_with_figures(&parsed.items, &source_refs, &fig_refs);
    assert!(notes_md.contains("![图 1 存量与流量](img1)"));
    assert!(notes_md.contains("![图 2 云朵边界](img2)"));
    assert!(!notes_md.contains("folio-epub://"));
    let reparsed = parse_and_validate_markdown_summary_with_figures(
        &notes_md,
        &source_refs,
        &fig_refs,
    );
    assert!(reparsed.ok, "chapterMerge roundtrip failed: {:?}", reparsed.error);
    assert!(reparsed.items[0].body.contains("folio-epub://OEBPS/images/fig1.png"));
    assert!(reparsed.items[0].body.contains("folio-epub://OEBPS/images/fig2.png"));

    // 5. Single-card rewrite with figures preserves figure canonicalization
    let rewritten = parse_single_rewritten_markdown_note_with_figures(
        &valid_md,
        5,
        "系统思考",
        &source_refs,
        &fig_refs,
    )
    .expect("single-note rewrite with figures");
    assert!(rewritten.body.contains("folio-epub://OEBPS/images/fig1.png"));
    assert!(rewritten.body.contains("folio-epub://OEBPS/images/fig2.png"));

    // 6. Workspace export + Node & Python offline validators enforce img1..img2 bounds
    let seed = {
        let conn = db.conn.lock().unwrap();
        load_book_summary_seed(&conn, "book_1", &["ch_0".into()]).unwrap()
    };
    let task = build_summary_task(
        &seed,
        "codex",
        "gpt-5.4",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_fig",
        None,
        None,
    )
    .unwrap();
    let ch_titles: HashMap<String, String> = [("ch_0".to_string(), "第一章".to_string())].into();
    let ws = write_task_workspace_with_figures(
        &db.data_dir,
        &task,
        "系统之美",
        &ch_titles,
        &sources,
        &figs,
        Some(&epub_path),
        DEFAULT_ATOMIC_NOTES_SKILL,
    )
    .unwrap();
    assert!(ws.join("batch_0").join("images").join("img1.png").is_file());
    assert!(ws.join("batch_0").join("images").join("img2.png").is_file());

    let batch_result = ws.join("batch_0").join("result.md");
    std::fs::write(&batch_result, &valid_md).unwrap();
    let py_validator = build_manual_python_validator();
    std::fs::write(ws.join("validate_result.py"), py_validator).unwrap();

    if std::process::Command::new("node").arg("--version").output().is_ok() {
        let ok_out = std::process::Command::new("node")
            .arg(ws.join("batch_0").join("validate-result.cjs"))
            .output()
            .unwrap();
        assert!(
            ok_out.status.success(),
            "node validator failed on valid figure md: {}",
            String::from_utf8_lossy(&ok_out.stderr)
        );

        std::fs::write(&batch_result, oob_md).unwrap();
        let bad_oob = std::process::Command::new("node")
            .arg(ws.join("batch_0").join("validate-result.cjs"))
            .output()
            .unwrap();
        assert!(!bad_oob.status.success(), "node validator must reject out-of-range img9");

        std::fs::write(&batch_result, ext_md).unwrap();
        let bad_ext = std::process::Command::new("node")
            .arg(ws.join("batch_0").join("validate-result.cjs"))
            .output()
            .unwrap();
        assert!(!bad_ext.status.success(), "node validator must reject external image url");
    }

    let py_bin = ["python", "python3"]
        .into_iter()
        .find(|bin| std::process::Command::new(bin).arg("--version").output().is_ok());
    if let Some(py) = py_bin {
        std::fs::write(&batch_result, &valid_md).unwrap();
        let ok_out = std::process::Command::new(py)
            .arg(ws.join("validate_result.py"))
            .output()
            .unwrap();
        assert!(
            ok_out.status.success(),
            "python validator failed on valid figure md: {}",
            String::from_utf8_lossy(&ok_out.stderr)
        );

        std::fs::write(&batch_result, oob_md).unwrap();
        let bad_oob = std::process::Command::new(py)
            .arg(ws.join("validate_result.py"))
            .output()
            .unwrap();
        assert!(!bad_oob.status.success(), "python validator must reject out-of-range img9");

        std::fs::write(&batch_result, ext_md).unwrap();
        let bad_ext = std::process::Command::new(py)
            .arg(ws.join("validate_result.py"))
            .output()
            .unwrap();
        assert!(!bad_ext.status.success(), "python validator must reject external image url");
    }

    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn load_atomic_notes_skill_prefers_newest_modified_candidate_and_keeps_updated_fallback() {
    use crate::ai::workspace::load_atomic_notes_skill_from_paths;
    use std::time::{Duration, SystemTime};

    let tmp = make_temp_dir("skill-loader-mtime");
    let older_path = tmp.join("older_skill.md");
    let newer_path = tmp.join("newer_skill.md");
    let blank_path = tmp.join("blank_skill.md");
    let missing_path = tmp.join("missing_skill.md");

    std::fs::write(&older_path, "# older skill rules").unwrap();
    std::fs::write(&newer_path, "# newer skill rules with short paragraphs").unwrap();
    std::fs::write(&blank_path, "   \n\t  ").unwrap();

    let now = SystemTime::now();
    let older_time = now - Duration::from_secs(3600);
    let newer_time = now - Duration::from_secs(60);

    std::fs::File::options()
        .write(true)
        .open(&older_path)
        .unwrap()
        .set_modified(older_time)
        .unwrap();
    std::fs::File::options()
        .write(true)
        .open(&newer_path)
        .unwrap()
        .set_modified(newer_time)
        .unwrap();
    std::fs::File::options()
        .write(true)
        .open(&blank_path)
        .unwrap()
        .set_modified(now)
        .unwrap();

    // Even when older_path appears earlier in the slice, newer_path wins by mtime and blank_path is skipped
    let (loaded, hash) = load_atomic_notes_skill_from_paths(&[
        missing_path.clone(),
        older_path.clone(),
        newer_path.clone(),
        blank_path.clone(),
    ]);
    assert_eq!(loaded, "# newer skill rules with short paragraphs");
    assert_eq!(hash.len(), 64);

    // Equal mtime preserves candidate order
    std::fs::File::options()
        .write(true)
        .open(&older_path)
        .unwrap()
        .set_modified(newer_time)
        .unwrap();
    let (tie_loaded, _) =
        load_atomic_notes_skill_from_paths(&[older_path.clone(), newer_path.clone()]);
    assert_eq!(tie_loaded, "# older skill rules");

    // Fallback snapshot stays in sync with latest short-paragraph & deduplication rules
    let (fallback, _) = load_atomic_notes_skill_from_paths(&[missing_path, blank_path]);
    assert_eq!(fallback, DEFAULT_ATOMIC_NOTES_SKILL);
    assert!(fallback.contains("每段默认 1–2 句话"));
    assert!(fallback.contains("合并并去重同一核心知识的换形式重述"));
    assert!(fallback.contains("流程、顺序和操作步骤优先使用有序列表"));
    assert!(fallback.contains("长期主题文档名"));
    assert!(fallback.contains("独立自明"));
    assert!(fallback.contains("粒度适中"));
    assert!(fallback.contains("命名收敛"));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn widened_session_window_and_jittered_inter_window_pause_respect_bounds() {
    use crate::ai::dispatch::{
        sample_inter_window_pause, INTER_WINDOW_PAUSE_MAX_MS, INTER_WINDOW_PAUSE_MIN_MS,
    };
    use crate::ai::workspace::{MAX_BATCHES_PER_SESSION, MAX_SESSION_SOURCE_TOKENS};
    use std::collections::HashSet;

    assert_eq!(MAX_BATCHES_PER_SESSION, 20);
    assert_eq!(MAX_SESSION_SOURCE_TOKENS, 120_000);

    let tmp = make_temp_dir("widened-window");
    let db = seed_test_db(&tmp);
    let conn = db.conn.lock().unwrap();

    // 22 short chapters: first 20 fit into one session window, remaining 2 wait for the next
    let mut short_ch_ids = vec!["ch_0".to_string()];
    for i in 1..22usize {
        let cid = format!("ch_short_{i}");
        short_ch_ids.push(cid.clone());
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES (?1, 'book_1', ?2, 'ch.xhtml', ?3, 0, 1, 1)",
            params![cid, (i + 10) as i64, format!("短节 {i}")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
            ) VALUES (?1, 'book_1', 'a1b2c3d4e5f60000', ?2, ?3, ?4, ?4, 'ch.xhtml', 0, 0, 0, '/html/body/p[1]', ?5, 'h')",
            params![
                format!("src_a1b2c3d4_s{i}_0_0_0000000000"),
                cid,
                (i + 10) as i64,
                format!("短节 {i}"),
                format!("这是第 {i} 个短节的核心观点。")
            ],
        )
        .unwrap();
    }

    let short_seed = load_book_summary_seed(&conn, "book_1", &short_ch_ids).unwrap();
    let short_task = build_summary_task(
        &short_seed,
        "antigravity",
        "gemini-4-neon",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_widened_short",
        None,
        None,
    )
    .unwrap();
    assert_eq!(short_task.batches.len(), 22);
    let w_short = select_next_dispatch_window(
        &short_task,
        &short_seed.source_blocks,
        MAX_BATCHES_PER_SESSION,
        MAX_SESSION_SOURCE_TOKENS,
    );
    assert_eq!(w_short.len(), 20);
    assert_eq!(w_short.first().map(String::as_str), Some("batch_0"));
    assert_eq!(w_short.last().map(String::as_str), Some("batch_19"));

    // 4 hefty chapters (~18,000 CJK chars ≈ 36,000 Folio tokens each): first 3 fit in 120,000, 4th rolls over
    let long_sentence = "测".repeat(18_000);
    let mut long_ch_ids = Vec::new();
    for i in 0..4usize {
        let cid = format!("ch_long_{i}");
        long_ch_ids.push(cid.clone());
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES (?1, 'book_1', ?2, 'ch.xhtml', ?3, 0, 1, 1)",
            params![cid, (i + 50) as i64, format!("大章 {i}")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_blocks (
                id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index,
                occurrence, xpath, text_quote, text_hash
            ) VALUES (?1, 'book_1', 'a1b2c3d4e5f60000', ?2, ?3, ?4, ?4, 'ch.xhtml', 0, 0, 0, '/html/body/p[1]', ?5, 'h')",
            params![
                format!("src_a1b2c3d4_l{i}_0_0_0000000000"),
                cid,
                (i + 50) as i64,
                format!("大章 {i}"),
                &long_sentence
            ],
        )
        .unwrap();
    }

    let long_seed = load_book_summary_seed(&conn, "book_1", &long_ch_ids).unwrap();
    let long_task = build_summary_task(
        &long_seed,
        "antigravity",
        "gemini-4-neon",
        "high",
        DEFAULT_ATOMIC_NOTES_SKILL,
        "hash_widened_long",
        None,
        None,
    )
    .unwrap();
    assert_eq!(long_task.batches.len(), 4);
    let w_long = select_next_dispatch_window(
        &long_task,
        &long_seed.source_blocks,
        MAX_BATCHES_PER_SESSION,
        MAX_SESSION_SOURCE_TOKENS,
    );
    assert_eq!(w_long, vec!["batch_0", "batch_1", "batch_2"]);

    // Jittered inter-window pause always stays in [5s, 12s] and varies across samples
    let mut seen = HashSet::new();
    for _ in 0..32 {
        let ms = sample_inter_window_pause().as_millis() as u64;
        assert!(
            (INTER_WINDOW_PAUSE_MIN_MS..=INTER_WINDOW_PAUSE_MAX_MS).contains(&ms),
            "inter-window pause {ms}ms outside [{INTER_WINDOW_PAUSE_MIN_MS}, {INTER_WINDOW_PAUSE_MAX_MS}]"
        );
        seen.insert(ms);
    }
    assert!(seen.len() > 1, "inter-window pause should vary with random jitter");

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

fn tiny_png_data_url() -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(crate::epub::tests::TINY_PNG);
    format!("data:image/png;base64,{b64}")
}

fn seed_chat_session(db: &DbState, scope: &str) -> crate::contracts::ChatSession {
    let conn = db.conn.lock().unwrap();
    create_chat_session(
        &conn,
        "book_1",
        scope,
        "快捷提问",
        Some("ch_0".into()),
        None,
        None,
        "antigravity",
        "gemini-3.1-pro",
        "high",
    )
    .unwrap()
}

#[test]
fn chat_attachments_materialize_text_formula_and_data_url_image() {
    let tmp = make_temp_dir("chat-attach-materialize");
    let db = seed_test_db(&tmp);
    let session = seed_chat_session(&db, "selection");
    let conn = db.conn.lock().unwrap();

    let inputs = vec![
        ChatAttachmentInput {
            kind: "text".into(),
            text: Some("  利率触及零下限时降息失效。  ".into()),
            latex: None,
            display_mode: None,
            image_zip_path: None,
            image_data_url: None,
            image_caption: None,
            source_origin: "epub_reader".into(),
            chapter_id: Some("ch_0".into()),
            card_item_id: None,
            source_ids: Some(vec!["src_a1b2c3d4_0_1_0_0123456789".into()]),
        },
        ChatAttachmentInput {
            kind: "formula".into(),
            text: None,
            latex: Some("  E = mc^2  ".into()),
            display_mode: Some(true),
            image_zip_path: None,
            image_data_url: None,
            image_caption: None,
            source_origin: "summary_card".into(),
            chapter_id: None,
            card_item_id: Some("card_1".into()),
            source_ids: None,
        },
        ChatAttachmentInput {
            kind: "image".into(),
            text: None,
            latex: None,
            display_mode: None,
            image_zip_path: None,
            image_data_url: Some(tiny_png_data_url()),
            image_caption: Some("图 1 债务周期".into()),
            source_origin: "lightbox".into(),
            chapter_id: None,
            card_item_id: None,
            source_ids: None,
        },
    ];

    // Empty attachment input slice succeeds cleanly (normal non-attachment chat turns)
    let (empty_atts, empty_imgs) =
        materialize_chat_attachments(&conn, &db.data_dir, &session, &[]).unwrap();
    assert!(empty_atts.is_empty());
    assert!(empty_imgs.is_empty());

    let (attachments, images) =
        materialize_chat_attachments(&conn, &db.data_dir, &session, &inputs).unwrap();
    assert_eq!(attachments.len(), 3);
    assert_eq!(images.len(), 1);

    assert_eq!(attachments[0].kind, "text");
    assert_eq!(attachments[0].text.as_deref(), Some("利率触及零下限时降息失效。"));
    assert!(attachments[0].id.starts_with("att_"));

    assert_eq!(attachments[1].kind, "formula");
    assert_eq!(attachments[1].latex.as_deref(), Some("E = mc^2"));
    assert_eq!(attachments[1].display_mode, Some(true));

    let img_att = &attachments[2];
    assert_eq!(img_att.kind, "image");
    assert_eq!(img_att.image_mime_type.as_deref(), Some("image/png"));
    let rel = img_att.image_relative_path.as_deref().unwrap();
    assert!(rel.starts_with(&format!("ai-workspaces/chat/{}/attachments/", session.id)));
    assert!(rel.ends_with(".png"));

    let img = &images[0];
    assert!(img.abs_path.is_file());
    assert!(img.is_raster());
    assert!(img.relative_in_workspace.starts_with("attachments/"));
    assert_eq!(img.mime_type, "image/png");

    // Read-back through the IPC helper
    let data_url = read_chat_attachment_data_url(&db.data_dir, &session.id, rel)
        .unwrap()
        .expect("data url");
    assert!(data_url.starts_with("data:image/png;base64,"));

    // Path traversal & cross-session requests are rejected
    let cross_session = format!(
        "ai-workspaces/chat/chat_deadbeef/attachments/att_other.png"
    );
    assert!(read_chat_attachment_data_url(&db.data_dir, &session.id, &cross_session).is_err());
    assert!(read_chat_attachment_data_url(
        &db.data_dir,
        &session.id,
        "ai-workspaces/chat/../attachments/x.png"
    )
    .is_err());
    assert!(read_chat_attachment_data_url(
        &db.data_dir,
        &session.id,
        "C:/Windows/win.ini"
    )
    .is_err());

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn chat_attachments_reject_bad_mime_oversize_and_count_caps() {
    let tmp = make_temp_dir("chat-attach-limits");
    let db = seed_test_db(&tmp);
    let session = seed_chat_session(&db, "selection");
    let conn = db.conn.lock().unwrap();

    // Unsupported data URL MIME
    let bad_mime = vec![ChatAttachmentInput {
        kind: "image".into(),
        text: None,
        latex: None,
        display_mode: None,
        image_zip_path: None,
        image_data_url: Some("data:image/bmp;base64,AAAA".into()),
        image_caption: None,
        source_origin: "lightbox".into(),
        chapter_id: None,
        card_item_id: None,
        source_ids: None,
    }];
    assert!(materialize_chat_attachments(&conn, &db.data_dir, &session, &bad_mime).is_err());

    // Oversized image (just over the 5 MiB decoded cap)
    use base64::Engine;
    let oversize = vec![0u8; MAX_CHAT_IMAGE_BYTES + 1];
    let oversize_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&oversize)
    );
    let oversize_input = vec![ChatAttachmentInput {
        kind: "image".into(),
        text: None,
        latex: None,
        display_mode: None,
        image_zip_path: None,
        image_data_url: Some(oversize_url),
        image_caption: None,
        source_origin: "lightbox".into(),
        chapter_id: None,
        card_item_id: None,
        source_ids: None,
    }];
    assert!(materialize_chat_attachments(&conn, &db.data_dir, &session, &oversize_input).is_err());

    // Too many attachments in one turn (max 4)
    let text_input = |t: &str| ChatAttachmentInput {
        kind: "text".into(),
        text: Some(t.into()),
        latex: None,
        display_mode: None,
        image_zip_path: None,
        image_data_url: None,
        image_caption: None,
        source_origin: "epub_reader".into(),
        chapter_id: None,
        card_item_id: None,
        source_ids: None,
    };
    let too_many = vec![
        text_input("a"),
        text_input("b"),
        text_input("c"),
        text_input("d"),
        text_input("e"),
    ];
    assert!(materialize_chat_attachments(&conn, &db.data_dir, &session, &too_many).is_err());

    // Too many images in one turn (max 3)
    let image_input = || ChatAttachmentInput {
        kind: "image".into(),
        text: None,
        latex: None,
        display_mode: None,
        image_zip_path: None,
        image_data_url: Some(tiny_png_data_url()),
        image_caption: None,
        source_origin: "lightbox".into(),
        chapter_id: None,
        card_item_id: None,
        source_ids: None,
    };
    let too_many_images = vec![image_input(), image_input(), image_input(), image_input()];
    assert!(
        materialize_chat_attachments(&conn, &db.data_dir, &session, &too_many_images).is_err()
    );

    // Unsupported kind / origin are rejected
    let mut bad_kind = text_input("a");
    bad_kind.kind = "video".into();
    assert!(materialize_chat_attachments(&conn, &db.data_dir, &session, &[bad_kind]).is_err());
    let mut bad_origin = text_input("a");
    bad_origin.source_origin = "random".into();
    assert!(materialize_chat_attachments(&conn, &db.data_dir, &session, &[bad_origin]).is_err());

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn chat_attachments_extract_image_from_epub_zip_path() {
    let tmp = make_temp_dir("chat-attach-epub");
    let db = seed_test_db(&tmp);

    // Replace the seeded (missing) epub with a real sample EPUB containing OEBPS/images/cover.png
    let epub_bytes = crate::epub::tests::build_sample_epub_bytes("债务危机", "测试作者", true);
    let epub_rel = "books/book_1.epub";
    let epub_abs = db.data_dir.join(epub_rel);
    std::fs::create_dir_all(epub_abs.parent().unwrap()).unwrap();
    std::fs::write(&epub_abs, &epub_bytes).unwrap();

    let session = seed_chat_session(&db, "selection");
    let conn = db.conn.lock().unwrap();

    let inputs = vec![ChatAttachmentInput {
        kind: "image".into(),
        text: None,
        latex: None,
        display_mode: None,
        image_zip_path: Some("OEBPS/images/cover.png".into()),
        image_data_url: None,
        image_caption: Some("封面图".into()),
        source_origin: "summary_flow".into(),
        chapter_id: None,
        card_item_id: None,
        source_ids: None,
    }];
    // Empty attachment input slice succeeds cleanly (normal non-attachment chat turns)
    let (empty_atts, empty_imgs) =
        materialize_chat_attachments(&conn, &db.data_dir, &session, &[]).unwrap();
    assert!(empty_atts.is_empty());
    assert!(empty_imgs.is_empty());

    let (attachments, images) =
        materialize_chat_attachments(&conn, &db.data_dir, &session, &inputs).unwrap();
    assert_eq!(images.len(), 1);
    assert_eq!(attachments[0].image_mime_type.as_deref(), Some("image/png"));
    assert_eq!(
        attachments[0].image_zip_path.as_deref(),
        Some("OEBPS/images/cover.png")
    );
    assert_eq!(std::fs::read(&images[0].abs_path).unwrap(), crate::epub::tests::TINY_PNG);

    // Zip-slip style entry names are rejected
    let bad_zip = vec![ChatAttachmentInput {
        kind: "image".into(),
        text: None,
        latex: None,
        display_mode: None,
        image_zip_path: Some("../secret.png".into()),
        image_data_url: None,
        image_caption: None,
        source_origin: "summary_flow".into(),
        chapter_id: None,
        card_item_id: None,
        source_ids: None,
    }];
    assert!(materialize_chat_attachments(&conn, &db.data_dir, &session, &bad_zip).is_err());

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn chat_messages_round_trip_attachments() {
    let tmp = make_temp_dir("chat-msg-attach");
    let db = seed_test_db(&tmp);
    let session = seed_chat_session(&db, "selection");
    let conn = db.conn.lock().unwrap();

    let attachments = vec![
        ChatAttachment {
            id: "att_text".into(),
            kind: "text".into(),
            text: Some("选中原文".into()),
            latex: None,
            display_mode: None,
            image_zip_path: None,
            image_relative_path: None,
            image_mime_type: None,
            image_caption: None,
            source_origin: "epub_reader".into(),
            chapter_id: Some("ch_0".into()),
            card_item_id: None,
            source_ids: Some(vec!["src_a1b2c3d4_0_1_0_0123456789".into()]),
        },
        ChatAttachment {
            id: "att_img".into(),
            kind: "image".into(),
            text: None,
            latex: None,
            display_mode: None,
            image_zip_path: Some("OEBPS/images/cover.png".into()),
            image_relative_path: Some(format!(
                "ai-workspaces/chat/{}/attachments/att_img.png",
                session.id
            )),
            image_mime_type: Some("image/png".into()),
            image_caption: Some("图注".into()),
            source_origin: "lightbox".into(),
            chapter_id: None,
            card_item_id: None,
            source_ids: None,
        },
    ];

    let msg = ChatMessage {
        id: "msg_attach".into(),
        session_id: session.id.clone(),
        role: "user".into(),
        content: "请解释这段内容".into(),
        source_ids: Vec::new(),
        external_sources: Vec::new(),
        attachments: attachments.clone(),
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    insert_chat_message(&conn, &msg).unwrap();

    let loaded = list_chat_messages(&conn, &session.id).unwrap();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].attachments, attachments);

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn prepare_chat_turn_injects_attachment_context_in_fresh_and_reused_sessions() {
    let tmp = make_temp_dir("chat-attach-prepare");
    let db = seed_test_db(&tmp);
    let session = seed_chat_session(&db, "selection");
    let conn = db.conn.lock().unwrap();

    let attachments = vec![
        ChatAttachment {
            id: "att_quote".into(),
            kind: "text".into(),
            text: Some("和谐去杠杆需要平衡通缩压力。".into()),
            latex: None,
            display_mode: None,
            image_zip_path: None,
            image_relative_path: None,
            image_mime_type: None,
            image_caption: None,
            source_origin: "epub_reader".into(),
            chapter_id: Some("ch_0".into()),
            card_item_id: None,
            source_ids: Some(vec!["src_a1b2c3d4_0_2_0_abcdef0123".into()]),
        },
        ChatAttachment {
            id: "att_formula".into(),
            kind: "formula".into(),
            text: None,
            latex: Some("y = a + b x".into()),
            display_mode: Some(false),
            image_zip_path: None,
            image_relative_path: None,
            image_mime_type: None,
            image_caption: None,
            source_origin: "summary_card".into(),
            chapter_id: None,
            card_item_id: None,
            source_ids: None,
        },
    ];
    let images: Vec<ChatTurnImage> = Vec::new();

    for reusing in [false, true] {
        let prepared = prepare_chat_turn_workspace(
            &conn,
            &db.data_dir,
            &session,
            "这段话怎么理解？",
            &[],
            reusing,
            &attachments,
            &images,
        )
        .unwrap();
        assert!(
            prepared.prompt_text.contains("和谐去杠杆需要平衡通缩压力。"),
            "attachment text missing (reusing={reusing})"
        );
        assert!(
            prepared.prompt_text.contains("y = a + b x"),
            "attachment latex missing (reusing={reusing})"
        );
        assert!(prepared.prompt_text.contains("附件1"));
        assert!(prepared
            .workspace_dir
            .join("turn_attachments.json")
            .is_file());
        assert!(prepared.images.is_empty());
        // Explicit source_ids were loaded into the grounding set
        assert!(prepared
            .known_source_ids
            .contains("src_a1b2c3d4_0_2_0_abcdef0123"));
    }

    // Prior messages with attachments surface compact summaries in history block
    let prior = vec![ChatMessage {
        id: "msg_prior".into(),
        session_id: session.id.clone(),
        role: "user".into(),
        content: "上一轮问题".into(),
        source_ids: Vec::new(),
        external_sources: Vec::new(),
        attachments: attachments.clone(),
        created_at: chrono::Utc::now().to_rfc3339(),
    }];
    let prepared = prepare_chat_turn_workspace(
        &conn,
        &db.data_dir,
        &session,
        "继续",
        &prior,
        false,
        &[],
        &images,
    )
    .unwrap();
    assert!(prepared.prompt_text.contains("此前对话记录"));
    assert!(prepared.prompt_text.contains("本轮附带"));
    assert!(
        !prepared.workspace_dir.join("turn_attachments.json").exists(),
        "stale turn_attachments.json must be removed on attachment-free turns"
    );

    drop(conn);
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn build_agy_prompt_blocks_emits_images_or_workspace_note() {
    let tmp = make_temp_dir("agy-prompt-blocks");
    let img_path = tmp.join("att_demo.png");
    std::fs::write(&img_path, crate::epub::tests::TINY_PNG).unwrap();
    let images = vec![ChatTurnImage {
        attachment_id: "att_demo".into(),
        abs_path: img_path,
        relative_in_workspace: "attachments/att_demo.png".into(),
        mime_type: "image/png".into(),
        caption: Some("示意图".into()),
    }];

    // Native image support: text + image blocks
    let blocks = build_agy_prompt_blocks("请看这张图", &images, true);
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0]["type"], "text");
    assert_eq!(blocks[0]["text"], "请看这张图");
    assert_eq!(blocks[1]["type"], "image");
    assert_eq!(blocks[1]["mimeType"], "image/png");
    assert!(blocks[1]["data"].as_str().map(|s| !s.is_empty()).unwrap_or(false));

    // No native support: single text block annotated with the workspace path
    let blocks = build_agy_prompt_blocks("请看这张图", &images, false);
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "text");
    let text = blocks[0]["text"].as_str().unwrap();
    assert!(text.contains("attachments/att_demo.png"));
    assert!(text.contains("不支持直接接收图片"));

    // No images always yields a single text block
    let blocks = build_agy_prompt_blocks("纯文本", &[], false);
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["text"], "纯文本");

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn agy_chat_policy_allows_view_file_inside_workspace_only() {
    let tmp = make_temp_dir("agy-view-file");
    let ws = tmp.join("ws");
    std::fs::create_dir_all(ws.join("attachments")).unwrap();
    std::fs::write(ws.join(".ai-reader-workspace"), "book_1").unwrap();
    let img = ws.join("attachments/att_demo.png");
    std::fs::write(&img, crate::epub::tests::TINY_PNG).unwrap();

    let inside = json!({
        "kind": "read",
        "name": "view_file",
        "args": { "path": img.to_string_lossy() }
    });
    assert!(evaluate_agy_permission(&ws, AgyPolicy::Chat, &inside));

    let inside_abs = json!({
        "kind": "read",
        "name": "view_file",
        "args": { "AbsolutePath": img.to_string_lossy() }
    });
    assert!(evaluate_agy_permission(&ws, AgyPolicy::Chat, &inside_abs));

    let outside = json!({
        "kind": "read",
        "name": "view_file",
        "args": { "path": tmp.join("outside.png").to_string_lossy() }
    });
    assert!(!evaluate_agy_permission(&ws, AgyPolicy::Chat, &outside));

    // Writes remain denied under Chat policy
    let write = json!({
        "kind": "write",
        "name": "write_file",
        "args": { "path": img.to_string_lossy() }
    });
    assert!(!evaluate_agy_permission(&ws, AgyPolicy::Chat, &write));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[cfg(windows)]
#[test]
fn codex_prefers_path_cli_over_private_desktop_build() {
    use crate::ai::codex_app::resolve_windows_codex_binary;
    let tmp = make_temp_dir("codex-lookup");
    let desktop = tmp.join("OpenAI/Codex/bin/old/codex.exe");
    let cli = tmp.join("CLI with spaces/codex.cmd");
    for path in [&desktop, &cli] {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"").unwrap();
    }
    let search = std::env::join_paths([cli.parent().unwrap()]).unwrap();
    let resolve = || resolve_windows_codex_binary(&search, Some(tmp.clone()), None);
    assert_eq!(resolve().as_ref(), Some(&cli));
    std::fs::remove_file(&cli).unwrap();
    assert_eq!(resolve(), Some(desktop));
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
#[ignore = "requires a configured Codex CLI, queries model/list without starting a turn"]
async fn codex_live_model_discovery() {
    let binary = crate::ai::codex_app::resolve_codex_binary().expect("Codex CLI");
    eprintln!("Using {}", binary.display());
    let models = crate::ai::codex_app::list_codex_models_live()
        .await
        .expect("live model/list");
    for model in &models {
        eprintln!(
            "{}: {} {:?} default={} effort={}",
            model.id,
            model.display_name,
            model.supported_efforts,
            model.is_default,
            model.default_effort
        );
    }
    assert!(models.iter().any(|model| model.is_default));
}

#[test]
fn build_codex_turn_input_emits_local_image_only_when_contained() {
    let tmp = make_temp_dir("codex-turn-input");
    let ws = tmp.join("ws");
    std::fs::create_dir_all(ws.join("attachments")).unwrap();
    std::fs::write(ws.join(".ai-reader-workspace"), "book_1").unwrap();
    let inside_path = ws.join("attachments/att_demo.png");
    std::fs::write(&inside_path, crate::epub::tests::TINY_PNG).unwrap();
    let outside_path = tmp.join("outside.png");
    std::fs::write(&outside_path, crate::epub::tests::TINY_PNG).unwrap();

    let images = vec![
        ChatTurnImage {
            attachment_id: "att_in".into(),
            abs_path: inside_path.clone(),
            relative_in_workspace: "attachments/att_demo.png".into(),
            mime_type: "image/png".into(),
            caption: None,
        },
        ChatTurnImage {
            attachment_id: "att_out".into(),
            abs_path: outside_path,
            relative_in_workspace: "attachments/att_out.png".into(),
            mime_type: "image/png".into(),
            caption: None,
        },
    ];

    let input = build_codex_turn_input(&ws, "请看图", &images);
    assert_eq!(input.len(), 2);
    assert_eq!(input[0]["type"], "text");
    assert_eq!(input[1]["type"], "localImage");
    let canonical_inside =
        crate::ai::redact::canonicalize_clean(&inside_path).expect("canonicalize image");
    assert_eq!(
        input[1]["path"].as_str().unwrap(),
        canonical_inside.to_string_lossy()
    );

    let _ = std::fs::remove_dir_all(&tmp);
}
