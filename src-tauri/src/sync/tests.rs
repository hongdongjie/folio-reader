use crate::contracts::{
    MobileSyncStatus, SendSiYuanCardInput, SiYuanBackfillEvent, SourceBlock, SummaryCitation,
    SummaryReadingAnchor,
};
use crate::db::DbState;
use crate::sync::dpapi::{
    has_dpapi_secret, load_dpapi_secret, protect_secret, redact_secrets, save_dpapi_secret,
    unprotect_secret, DPAPI_PREFIX,
};
use crate::sync::mobile::{
    build_mobile_snapshot_from_records, configure_mobile_sync_with_endpoint,
    get_mobile_sync_config, is_valid_book_meta_record, is_valid_highlight_record,
    is_valid_siyuan_binding_record, md5_hex, merge_progress_documents, merge_state_documents,
    run_auto_sync_loop, run_mobile_sync_with_client, scan_sync_book, sha256_hex,
    validate_ext_manifest_v1,
    validate_manifest_v2, AutoSyncOutcome, AutoSyncReason, AutoSyncSignal, AutoSyncTimings,
    DesktopChatsSnapshotV1, FolioMobileExtManifestV1, LibraryManifestEntry, LibraryManifestV2,
    MobileBookInput, MobileCardInput, MobileDeviceStateDocV1, ProgressDocument, ProgressPosition,
    SharedBookMetaRecord, SharedHighlightRecord, SharedSiYuanBindingPayload,
    SharedSiYuanBindingRecord, MAX_DESKTOP_CHATS_BYTES, MAX_EPUB_BYTES, MAX_STATE_DOC_BYTES,
    MOBILE_WEBDAV_PASSWORD_SECRET,
};
use crate::sync::siyuan::{
    build_siyuan_block_uri, compute_backfill_poll_interval, configure_siyuan,
    extract_topic_and_title, extract_topic_and_title_with_level, format_book_display_name,
    format_summary_body, generate_siyuan_id, get_siyuan_status, load_book_siyuan_state,
    normalize_and_validate_server_url, normalize_heading_level, send_card_to_siyuan,
    BackfillManager, SiYuanBookBinding, SiYuanConnection, DEFAULT_BACKFILL_POLL_INTERVAL,
    DEFAULT_BACKFILL_TIMEOUT, DEFAULT_CLIPBOARD_CHANGE_GRACE, SIYUAN_TOKEN_SECRET_NAME,
};
use crate::sync::webdav::{
    encode_path_segment, is_valid_desktop_chats_filename, is_valid_device_id,
    is_valid_progress_filename, is_valid_state_filename, parse_progress_files_from_propfind_xml,
    parse_state_files_from_propfind_xml, validate_base_url, validate_remote_path, WebDavClient,
    REMOTE_FOLDER,
};
use crate::sync::SyncBridgeState;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::Utc;
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;
use uuid::Uuid;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("folio_sync_test_{prefix}_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn open_test_db(prefix: &str) -> (TempDirGuard, DbState) {
    let dir = TempDirGuard::new(prefix);
    let db = DbState::open(&dir.path.join("folio.db")).expect("open test db");
    (dir, db)
}

// =============================================================================
// Minimal Async HTTP/1.1 Mock Server (supports WebDAV methods & SiYuan POSTs)
// =============================================================================

#[derive(Debug, Clone)]
struct MockRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct MockResponse {
    status: u16,
    reason: &'static str,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockResponse {
    fn new(status: u16, reason: &'static str, body: Vec<u8>) -> Self {
        Self {
            status,
            reason,
            headers: Vec::new(),
            body,
        }
    }

    fn json(status: u16, val: &Value) -> Self {
        let reason = match status {
            200 => "OK",
            401 => "Unauthorized",
            500 => "Internal Server Error",
            _ => "Status",
        };
        let bytes = serde_json::to_vec(val).unwrap();
        Self {
            status,
            reason,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: bytes,
        }
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<MockRequest> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > 1024 * 1024 {
            return None;
        }
    }

    let header_text = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_length);

    Some(MockRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn start_mock_server<F>(handler: F) -> (String, tokio::task::AbortHandle)
where
    F: Fn(MockRequest) -> MockResponse + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback mock server");
    let addr = listener.local_addr().expect("local_addr");
    let handler = Arc::new(handler);

    let join = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                if let Some(req) = read_http_request(&mut stream).await {
                    let is_head = req.method == "HEAD";
                    let resp = h(req);
                    let has_custom_cl = resp
                        .headers
                        .iter()
                        .any(|(k, _)| k.eq_ignore_ascii_case("content-length"));
                    let mut out = format!("HTTP/1.1 {} {}\r\n", resp.status, resp.reason);
                    if !has_custom_cl {
                        out.push_str(&format!("Content-Length: {}\r\n", resp.body.len()));
                    }
                    out.push_str("Connection: close\r\n");
                    for (k, v) in resp.headers {
                        out.push_str(&format!("{k}: {v}\r\n"));
                    }
                    out.push_str("\r\n");
                    let _ = stream.write_all(out.as_bytes()).await;
                    if !is_head {
                        let _ = stream.write_all(&resp.body).await;
                    }
                    let _ = stream.flush().await;
                }
            });
        }
    });

    (format!("http://127.0.0.1:{}", addr.port()), join.abort_handle())
}

// =============================================================================
// 1. Windows DPAPI & Secret Redaction Tests
// =============================================================================

#[test]
fn dpapi_round_trip_and_no_plaintext_leakage() {
    let secret = "Nutstore-App-Pass!9876_中文测试";
    let protected = protect_secret(secret).expect("DPAPI encrypt should succeed on Windows");
    assert!(
        protected.starts_with(DPAPI_PREFIX),
        "protected blob must be prefixed with dpapi:"
    );
    assert!(
        !protected.contains(secret),
        "ciphertext must not contain plaintext password"
    );
    assert!(
        !protected.contains(&STANDARD.encode(secret.as_bytes())),
        "ciphertext must not simply be base64 of plaintext"
    );

    let recovered = unprotect_secret(&protected).expect("DPAPI decrypt should succeed");
    assert_eq!(recovered, secret);

    // Reject raw plaintext lacking the dpapi: prefix.
    assert!(unprotect_secret(secret).is_err());
    assert!(unprotect_secret("not-encrypted").is_err());

    // Empty string round-trip.
    let empty_blob = protect_secret("").expect("DPAPI encrypt empty string");
    assert!(empty_blob.starts_with(DPAPI_PREFIX));
    assert_eq!(unprotect_secret(&empty_blob).expect("decrypt empty"), "");

    // File persistence check.
    let dir = TempDirGuard::new("dpapi_file");
    save_dpapi_secret(&dir.path, "test_secret", secret).expect("save dpapi secret");
    assert!(has_dpapi_secret(&dir.path, "test_secret"));
    let on_disk = std::fs::read_to_string(dir.path.join("secrets").join("test_secret.dpapi"))
        .expect("read secret file");
    assert!(on_disk.starts_with(DPAPI_PREFIX));
    assert!(!on_disk.contains(secret));
    assert_eq!(
        load_dpapi_secret(&dir.path, "test_secret").expect("load secret"),
        Some(secret.to_string())
    );
}

#[test]
fn secret_redaction_strips_tokens_and_auth_headers() {
    let token = "my_super_secret_siyuan_token_123";
    let basic = "Basic dXNlcjpwYXNzd29yZA==";
    let raw = format!(
        "Request failed with Authorization: Token {token} and {basic} and raw={token}"
    );
    let redacted = redact_secrets(&raw, &[token, basic]);
    assert!(!redacted.contains(token));
    assert!(!redacted.contains("dXNlcjpwYXNzd29yZA=="));
    assert!(redacted.contains("[REDACTED]"));
}

// =============================================================================
// 2. MobileSnapshotV1 & library-v2.json Contract Tests
// =============================================================================

fn sample_source_block(
    book_id: &str,
    book_hash: &str,
    id: &str,
    chapter_id: &str,
    chapter_index: i64,
    chapter_title: &str,
    logical_title: &str,
    block_index: i64,
    sentence_index: i64,
    quote: &str,
) -> SourceBlock {
    SourceBlock {
        id: id.to_string(),
        book_id: book_id.to_string(),
        book_hash: book_hash.to_string(),
        chapter_id: chapter_id.to_string(),
        chapter_index,
        chapter_title: chapter_title.to_string(),
        logical_chapter_title: logical_title.to_string(),
        spine_href: format!("Text/ch{chapter_index}.xhtml"),
        block_index,
        sentence_index,
        occurrence: 0,
        xpath: format!("/html/body/p[{}]", block_index + 1),
        text_quote: quote.to_string(),
        text_hash: sha256_hex(quote.as_bytes())[..10].to_string(),
        cfi_start: None,
        cfi_end: None,
    }
}

#[test]
fn mobile_snapshot_v1_exact_contract_ordering_filtering_and_validation() {
    let book_hash = "0123456789abcdef0123456789abcdef";
    let book = MobileBookInput {
        id: "book_alpha".to_string(),
        file_hash: book_hash.to_string(),
        title: "思考，快与慢".to_string(),
        epub_path: "books/book_alpha.epub".to_string(),
        reading_progress: 0.25,
        summary_anchor: None,
        updated_at: Utc::now().to_rfc3339(),
    };

    let sb_ch0_used = sample_source_block(
        "book_alpha",
        book_hash,
        "src_01234567_0_0_0_aaaa111111",
        "ch_0",
        0,
        "第一章",
        "导言：双系统",
        0,
        0,
        "系统一运行得快且自动。",
    );
    let sb_ch0_unused = sample_source_block(
        "book_alpha",
        book_hash,
        "src_01234567_0_1_0_bbbb222222",
        "ch_0",
        0,
        "第一章",
        "导言：双系统",
        1,
        0,
        "这段原文没有被任何卡片引用。",
    );
    let sb_ch1_used = sample_source_block(
        "book_alpha",
        book_hash,
        "src_01234567_1_0_0_cccc333333",
        "ch_1",
        1,
        "第二章",
        "",
        0,
        0,
        "系统二负责费力的脑力活动。",
    );
    let source_blocks = vec![sb_ch0_used.clone(), sb_ch0_unused.clone(), sb_ch1_used.clone()];

    // Provide chapters out of reading order (ch_1 before ch_0) to verify deterministic sorting.
    let cards = vec![
        MobileCardInput {
            id: "card_2".to_string(),
            chapter_id: "ch_1".to_string(),
            sort_order: 0,
            title: "系统二的控制机制".to_string(),
            body: "系统二需要主动分配注意力。".to_string(),
            level: 5,
            topic_label: "认知心理学".to_string(),
            source_ids: vec![sb_ch1_used.id.clone()],
            citations: Some(vec![SummaryCitation {
                after: "主动分配注意力。".to_string(),
                source_ids: vec![sb_ch1_used.id.clone(), sb_ch1_used.id.clone()],
            }]),
        },
        MobileCardInput {
            id: "card_1".to_string(),
            chapter_id: "ch_0".to_string(),
            sort_order: 1,
            title: "系统一的直觉特征".to_string(),
            body: "系统一依赖直觉快速反应。".to_string(),
            level: 5,
            topic_label: "认知心理学".to_string(),
            source_ids: vec![sb_ch0_used.id.clone()],
            citations: Some(vec![SummaryCitation {
                after: "快速反应。".to_string(),
                source_ids: vec![sb_ch0_used.id.clone()],
            }]),
        },
    ];

    let snapshot =
        build_mobile_snapshot_from_records(&book, &source_blocks, &HashMap::new(), &cards)
            .expect("build valid MobileSnapshotV1");

    let json_val = serde_json::to_value(&snapshot).expect("serialize snapshot");
    let top_obj = json_val.as_object().expect("snapshot root object");
    let mut top_keys: Vec<&str> = top_obj.keys().map(String::as_str).collect();
    top_keys.sort();
    assert_eq!(
        top_keys,
        vec!["book", "chapters", "directory", "sources", "version"]
    );
    assert_eq!(json_val["version"], 1);
    assert_eq!(json_val["book"]["key"], "book_alpha");
    assert_eq!(json_val["book"]["hash"], book_hash);
    assert_eq!(json_val["book"]["title"], "思考，快与慢");
    assert_eq!(json_val["book"]["format"], "EPUB");

    // Directory preserves reading order of all indexed chapters.
    let dir_arr = json_val["directory"].as_array().expect("directory array");
    assert_eq!(dir_arr.len(), 2);
    assert_eq!(dir_arr[0]["id"], "ch_0");
    assert_eq!(dir_arr[0]["title"], "导言：双系统");
    assert_eq!(dir_arr[0]["chapterIndex"], 0);
    assert_eq!(dir_arr[1]["id"], "ch_1");
    assert_eq!(dir_arr[1]["title"], "第二章");
    assert_eq!(dir_arr[1]["chapterIndex"], 1);

    // Chapters sorted in reading order: ch_0 first, ch_1 second.
    let ch_arr = json_val["chapters"].as_array().expect("chapters array");
    assert_eq!(ch_arr.len(), 2);
    assert_eq!(ch_arr[0]["id"], "ch_0");
    assert_eq!(ch_arr[1]["id"], "ch_1");

    // Duplicate sourceId in citation is deduplicated.
    assert_eq!(
        ch_arr[1]["items"][0]["citations"][0]["sourceIds"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Unused source block MUST be filtered out!
    let src_arr = json_val["sources"].as_array().expect("sources array");
    assert_eq!(src_arr.len(), 2);
    assert_eq!(src_arr[0]["id"], sb_ch0_used.id);
    assert_eq!(src_arr[1]["id"], sb_ch1_used.id);
    assert!(src_arr[0].get("logicalChapterTitle").is_some());
    assert!(src_arr[1].get("logicalChapterTitle").is_none());

    // Strict citation error checks:
    // (a) non-unique `after` anchor in body
    let bad_dup_after = vec![MobileCardInput {
        id: "bad_1".into(),
        chapter_id: "ch_0".into(),
        sort_order: 0,
        title: "重复锚点".into(),
        body: "测试句子。测试句子。".into(),
        level: 5,
        topic_label: "主题".into(),
        source_ids: vec![sb_ch0_used.id.clone()],
        citations: Some(vec![SummaryCitation {
            after: "测试句子。".into(),
            source_ids: vec![sb_ch0_used.id.clone()],
        }]),
    }];
    assert!(build_mobile_snapshot_from_records(&book, &source_blocks, &HashMap::new(), &bad_dup_after).is_err());

    // (b) citation referencing sourceId outside card.source_ids
    let bad_src_ref = vec![MobileCardInput {
        id: "bad_2".into(),
        chapter_id: "ch_0".into(),
        sort_order: 0,
        title: "越界引用".into(),
        body: "唯一一句。".into(),
        level: 5,
        topic_label: "主题".into(),
        source_ids: vec![sb_ch0_used.id.clone()],
        citations: Some(vec![SummaryCitation {
            after: "唯一一句。".into(),
            source_ids: vec![sb_ch1_used.id.clone()],
        }]),
    }];
    assert!(build_mobile_snapshot_from_records(&book, &source_blocks, &HashMap::new(), &bad_src_ref).is_err());

    // (c) two citations ending at the same offset
    let bad_same_end = vec![MobileCardInput {
        id: "bad_3".into(),
        chapter_id: "ch_0".into(),
        sort_order: 0,
        title: "同尾锚点".into(),
        body: "第一部分内容结束。".into(),
        level: 5,
        topic_label: "主题".into(),
        source_ids: vec![sb_ch0_used.id.clone()],
        citations: Some(vec![
            SummaryCitation {
                after: "内容结束。".into(),
                source_ids: vec![sb_ch0_used.id.clone()],
            },
            SummaryCitation {
                after: "结束。".into(),
                source_ids: vec![sb_ch0_used.id.clone()],
            },
        ]),
    }];
    assert!(build_mobile_snapshot_from_records(&book, &source_blocks, &HashMap::new(), &bad_same_end).is_err());

    // (d) explicit empty citations list
    let bad_empty_cit = vec![MobileCardInput {
        id: "bad_4".into(),
        chapter_id: "ch_0".into(),
        sort_order: 0,
        title: "空引用".into(),
        body: "正文。".into(),
        level: 5,
        topic_label: "主题".into(),
        source_ids: vec![sb_ch0_used.id.clone()],
        citations: Some(vec![]),
    }];
    assert!(build_mobile_snapshot_from_records(&book, &source_blocks, &HashMap::new(), &bad_empty_cit).is_err());
}

#[test]
fn library_manifest_v2_validation_contract() {
    let md5 = "0123456789abcdef0123456789abcdef";
    let epub_rev = sha256_hex(b"epub");
    let cards_rev = sha256_hex(b"cards");
    let valid = LibraryManifestV2 {
        version: 2,
        books: vec![LibraryManifestEntry {
            id: md5.to_string(),
            title: "测试书籍".to_string(),
            bytes: 1024,
            epub_revision: epub_rev.clone(),
            cards_revision: cards_rev.clone(),
            epub_file: format!("book-{md5}-{epub_rev}.epub"),
            cards_file: format!("cards-{md5}-{cards_rev}.json"),
            cards: 3,
            chapters: 1,
        }],
    };
    validate_manifest_v2(&valid).expect("valid manifest v2");

    // Verify exact JSON field names match Android APK `protocol.js`
    let val = serde_json::to_value(&valid).unwrap();
    assert_eq!(val["version"], 2);
    assert_eq!(val["books"][0]["epubRevision"], epub_rev);
    assert_eq!(val["books"][0]["cardsRevision"], cards_rev);
    assert_eq!(val["books"][0]["epubFile"], format!("book-{md5}-{epub_rev}.epub"));
    assert_eq!(val["books"][0]["cardsFile"], format!("cards-{md5}-{cards_rev}.json"));

    // Reject oversized bytes (> 150 MB)
    let mut oversized = valid.clone();
    oversized.books[0].bytes = (MAX_EPUB_BYTES as u64) + 1;
    assert!(validate_manifest_v2(&oversized).is_err());

    // Reject tampered filename
    let mut bad_file = valid.clone();
    bad_file.books[0].epub_file = "evil.epub".to_string();
    assert!(validate_manifest_v2(&bad_file).is_err());
}

#[test]
fn scan_sync_book_skips_warning_for_unsummarized_book_but_warns_on_stale_cards() {
    let (_dir, db) = open_test_db("scan_unsummarized");
    let books_dir = db.data_dir.join("books");
    std::fs::create_dir_all(&books_dir).unwrap();
    let epub_bytes = b"PK\x03\x04mock-epub-unsummarized-book".to_vec();
    let book_md5 = md5_hex(&epub_bytes);
    let epub_rel = "books/unsummarized.epub";
    std::fs::write(db.data_dir.join(epub_rel), &epub_bytes).unwrap();

    let book = MobileBookInput {
        id: "book_unsummarized".to_string(),
        file_hash: book_md5.clone(),
        title: "尚未总结的新书".to_string(),
        epub_path: epub_rel.to_string(),
        reading_progress: 0.0,
        summary_anchor: None,
        updated_at: "2026-12-01T00:00:00Z".to_string(),
    };

    // Unsummarized book (no cards yet) is normal: sync EPUB + empty snapshot with NO warning.
    let scanned_empty = scan_sync_book(&db.data_dir, &book, &[], &HashMap::new(), &[])
        .expect("unsummarized book should scan cleanly");
    assert!(
        scanned_empty.warning.is_none(),
        "unsummarized book should not produce a sync warning: {:?}",
        scanned_empty.warning
    );
    assert_eq!(scanned_empty.entry.id, book_md5);
    assert_eq!(scanned_empty.entry.cards, 0);
    assert_eq!(scanned_empty.entry.chapters, 0);
    assert!(scanned_empty.snapshot.chapters.is_empty());
    assert!(scanned_empty.snapshot.sources.is_empty());

    // Book with stale/missing source_block reference MUST still emit a warning.
    let stale_cards = vec![MobileCardInput {
        id: "stale_card_1".to_string(),
        chapter_id: "ch_0".to_string(),
        sort_order: 0,
        title: "失效卡片".to_string(),
        body: "正文内容。".to_string(),
        level: 5,
        topic_label: "主题".to_string(),
        source_ids: vec!["missing_src_id".to_string()],
        citations: None,
    }];
    let scanned_stale = scan_sync_book(&db.data_dir, &book, &[], &HashMap::new(), &stale_cards)
        .expect("stale card reference should fall back with warning");
    assert!(
        scanned_stale
            .warning
            .as_deref()
            .is_some_and(|w| w.contains("请重新生成总结")),
        "expected stale reference warning, got {:?}",
        scanned_stale.warning
    );
    assert_eq!(scanned_stale.entry.cards, 0);
}

#[tokio::test]
async fn mobile_sync_with_unsummarized_book_finishes_synced_without_warnings() {
    let (_dir, db) = open_test_db("mobile_sync_unsummarized");
    let sync = SyncBridgeState::new();

    let books_dir = db.data_dir.join("books");
    std::fs::create_dir_all(&books_dir).unwrap();
    let epub_bytes = b"PK\x03\x04mock-epub-unsummarized-sync".to_vec();
    let book_md5 = md5_hex(&epub_bytes);
    let book_sha256 = sha256_hex(&epub_bytes);
    let epub_rel = "books/book_unsummarized.epub";
    std::fs::write(db.data_dir.join(epub_rel), &epub_bytes).unwrap();

    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, reading_progress, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 0.0, ?5, ?5)",
            params!["book_unsummarized", &book_md5, "未总结测试书", epub_rel, &now],
        )
        .unwrap();
    }

    #[derive(Default)]
    struct DavStore {
        files: HashMap<String, Vec<u8>>,
        dirs: Vec<String>,
    }

    let store = Arc::new(Mutex::new(DavStore::default()));
    let store_ref = Arc::clone(&store);
    let (base_origin, server_handle) = start_mock_server(move |req| {
        let mut s = store_ref.lock().unwrap();
        match req.method.as_str() {
            "PROPFIND" => MockResponse::new(207, "Multi-Status", b"<D:multistatus/>".to_vec()),
            "MKCOL" => {
                if s.dirs.contains(&req.path) {
                    MockResponse::new(405, "Method Not Allowed", Vec::new())
                } else {
                    s.dirs.push(req.path.clone());
                    MockResponse::new(201, "Created", Vec::new())
                }
            }
            "PUT" => {
                s.files.insert(req.path.clone(), req.body);
                MockResponse::new(201, "Created", Vec::new())
            }
            "MOVE" => {
                let dest = req.headers.get("destination").cloned().unwrap_or_default();
                let dest_path = Url::parse(&dest)
                    .map(|u| u.path().to_string())
                    .unwrap_or(dest);
                if let Some(data) = s.files.remove(&req.path) {
                    s.files.insert(dest_path, data);
                    MockResponse::new(201, "Created", Vec::new())
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            "GET" => {
                if let Some(data) = s.files.get(&req.path).cloned() {
                    MockResponse::new(200, "OK", data)
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            _ => MockResponse::new(405, "Method Not Allowed", Vec::new()),
        }
    })
    .await;

    let dav_base = format!("{base_origin}/dav/");
    let client =
        WebDavClient::new_with_base(&dav_base, "alice@example.com", "secret-pw", true).unwrap();
    let status = run_mobile_sync_with_client(
        &db,
        &sync,
        &client,
        "unsummarized-scope-1",
        "secret-pw",
        None,
        |_| {},
    )
    .await
    .expect("sync with unsummarized book should succeed");

    assert_eq!(status.phase, "synced");
    assert!(status.warnings.is_empty());
    assert_eq!(status.books, 1);
    assert_eq!(status.uploaded, 1);
    assert_eq!(status.cards, 0);

    let encoded_folder = encode_path_segment(REMOTE_FOLDER);
    {
        let s = store.lock().unwrap();
        let epub_path = format!("/dav/{encoded_folder}/book-{book_md5}-{book_sha256}.epub");
        let manifest_path = format!("/dav/{encoded_folder}/library-v2.json");
        assert_eq!(s.files.get(&epub_path), Some(&epub_bytes));
        let manifest: LibraryManifestV2 =
            serde_json::from_slice(s.files.get(&manifest_path).expect("manifest uploaded"))
                .unwrap();
        assert_eq!(manifest.books.len(), 1);
        assert_eq!(manifest.books[0].cards, 0);
        let cards_path = format!("/dav/{encoded_folder}/{}", manifest.books[0].cards_file);
        assert!(s.files.contains_key(&cards_path));
    }

    server_handle.abort();
}

// =============================================================================
// 3. WebDAV Path Containment, Traversal Rejection & Mock Server Sync Tests
// =============================================================================

#[test]
fn webdav_origin_and_path_traversal_rejection() {
    // Production mode only accepts official HTTPS Nutstore URL.
    assert!(validate_base_url("https://dav.jianguoyun.com/dav/", false).is_ok());
    assert!(validate_base_url("http://dav.jianguoyun.com/dav/", false).is_err());
    assert!(validate_base_url("https://evil.example.com/dav/", false).is_err());
    assert!(validate_base_url("https://dav.jianguoyun.com/other/", false).is_err());
    assert!(validate_base_url("https://user:pass@dav.jianguoyun.com/dav/", false).is_err());
    assert!(validate_base_url("http://127.0.0.1:8080/dav/", false).is_err());
    // Loopback mock allowed only when explicitly enabled.
    assert!(validate_base_url("http://127.0.0.1:8080/dav/", true).is_ok());
    assert!(validate_base_url("http://evil.com/dav/", true).is_err());

    let base = Url::parse("https://dav.jianguoyun.com/dav/").unwrap();
    let encoded_folder = encode_path_segment(REMOTE_FOLDER);

    let ok_url = validate_remote_path(&base, "library-v2.json").expect("valid root file");
    assert_eq!(
        ok_url.path(),
        format!("/dav/{encoded_folder}/library-v2.json")
    );
    let ok_prog =
        validate_remote_path(&base, "progress/progress-dev-1.json").expect("valid progress file");
    assert_eq!(
        ok_prog.path(),
        format!("/dav/{encoded_folder}/progress/progress-dev-1.json")
    );

    // Reject all traversal / escape vectors!
    for bad in [
        "../secret.txt",
        "progress/../../etc/passwd",
        "/leading-slash.json",
        "back\\slash.json",
        "%2e%2e/escape.json",
        "progress/%2e%2e/%2e%2e/escape.json",
        "foo%2fbar.json",
        "foo?query=1",
        "foo#frag",
        ".",
        "..",
        "a//b",
        "https://evil.com/x",
    ] {
        assert!(
            validate_remote_path(&base, bad).is_err(),
            "expected path `{bad}` to be rejected"
        );
    }

    assert!(is_valid_progress_filename("progress-android-123.json"));
    assert!(!is_valid_progress_filename("progress-../evil.json"));
    assert!(!is_valid_progress_filename("library-v2.json"));

    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/progress/</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/progress/progress-phone-1.json</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/progress/not-progress.json</D:href></D:response>
      </D:multistatus>"#;
    assert_eq!(
        parse_progress_files_from_propfind_xml(xml),
        vec!["progress-phone-1.json".to_string()]
    );
}

#[tokio::test]
async fn webdav_mock_server_mkcol_put_move_fallback_and_full_mobile_sync() {
    let (_dir, db) = open_test_db("mobile_sync");
    let sync = SyncBridgeState::new();

    // Create a mock EPUB file inside data_dir/books/
    let books_dir = db.data_dir.join("books");
    std::fs::create_dir_all(&books_dir).unwrap();
    let epub_bytes = b"PK\x03\x04mock-epub-content-for-folio-sync-test".to_vec();
    let book_md5 = md5_hex(&epub_bytes);
    let book_sha256 = sha256_hex(&epub_bytes);
    let epub_rel = "books/book_1.epub";
    std::fs::write(db.data_dir.join(epub_rel), &epub_bytes).unwrap();

    // Seed SQLite with book, chapter, source_blocks, and committed summary_items
    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, reading_progress, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params!["book_1", &book_md5, "深度阅读法", epub_rel, 0.10_f64, &now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES ('ch_0', 'book_1', 0, 'ch0.xhtml', '第一章', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_blocks (id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index, occurrence, xpath, text_quote, text_hash)
             VALUES ('src_1', 'book_1', ?1, 'ch_0', 0, '第一章', '第一章 核心原则', 'ch0.xhtml', 0, 0, 0, '/html/body/p[1]', '阅读需要主动提问。', 'abc1234567')",
            params![&book_md5],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO summary_items (book_id, chapter_id, item_id, task_id, sort_order, level, topic_label,
                title, body, parent_item_id, source_ids_json, related_ids_json, citations_json, updated_at)
             VALUES ('book_1', 'ch_0', 'card_1', 'task_1', 0, 5, '阅读方法', '主动提问原则',
                '主动提问能加深理解。', NULL, '[\"src_1\"]', '[]', '[{\"after\":\"加深理解。\",\"sourceIds\":[\"src_1\"]}]', ?1)",
            params![&now],
        )
        .unwrap();
    }

    // Shared mock WebDAV filesystem state
    #[derive(Default)]
    struct DavStore {
        files: HashMap<String, Vec<u8>>,
        dirs: Vec<String>,
        ops: Vec<(String, String)>,
        simulate_move_409_for: Option<String>,
    }

    let store = Arc::new(Mutex::new(DavStore::default()));
    let encoded_folder = encode_path_segment(REMOTE_FOLDER);

    // Pre-populate a newer peer progress file from Android phone!
    let peer_ts = Utc::now().timestamp_millis() + 60_000; // within +300s clock skew window, newer than desktop
    let peer_progress = ProgressDocument {
        version: 1,
        positions: BTreeMap::from([
            (
                format!("{book_md5}:cards"),
                ProgressPosition {
                    version: 1,
                    book_hash: book_md5.clone(),
                    kind: "cards".to_string(),
                    event_id: "android-evt-1".to_string(),
                    updated_at: peer_ts,
                    offset: 0.72,
                    chapter_id: Some("ch_0".to_string()),
                    anchor: Some("card_1".to_string()),
                    chapter_index: None,
                    text: None,
                    block_index: None,
                },
            ),
            (
                format!("{book_md5}:original"),
                ProgressPosition {
                    version: 1,
                    book_hash: book_md5.clone(),
                    kind: "original".to_string(),
                    event_id: "android-evt-2".to_string(),
                    updated_at: peer_ts,
                    offset: 0.64,
                    chapter_id: None,
                    anchor: None,
                    chapter_index: Some(0),
                    text: Some("阅读需要主动提问。".to_string()),
                    block_index: Some(0),
                },
            ),
        ]),
    };
    {
        let mut s = store.lock().unwrap();
        s.files.insert(
            format!("/dav/{encoded_folder}/progress/progress-android-1.json"),
            serde_json::to_vec(&peer_progress).unwrap(),
        );
    }

    let expected_auth = format!("Basic {}", STANDARD.encode(b"alice@example.com:app-secret-pw"));
    let store_ref = Arc::clone(&store);
    let encoded_folder_clone = encoded_folder.clone();

    let (base_origin, server_handle) = start_mock_server(move |req| {
        if req.headers.get("authorization").map(String::as_str) != Some(expected_auth.as_str()) {
            return MockResponse::new(401, "Unauthorized", b"denied".to_vec());
        }
        let mut s = store_ref.lock().unwrap();
        s.ops.push((req.method.clone(), req.path.clone()));

        match req.method.as_str() {
            "PROPFIND" => {
                if req.path.ends_with("/progress/") {
                    let mut responses = String::new();
                    for path in s.files.keys() {
                        if path.contains("/progress/") {
                            responses.push_str(&format!("<D:response><D:href>{path}</D:href></D:response>"));
                        }
                    }
                    let xml = format!(
                        r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">{responses}</D:multistatus>"#
                    );
                    MockResponse::new(207, "Multi-Status", xml.into_bytes())
                } else {
                    MockResponse::new(207, "Multi-Status", b"<D:multistatus/>".to_vec())
                }
            }
            "MKCOL" => {
                if s.dirs.contains(&req.path) {
                    MockResponse::new(405, "Method Not Allowed", Vec::new())
                } else {
                    s.dirs.push(req.path.clone());
                    MockResponse::new(201, "Created", Vec::new())
                }
            }
            "PUT" => {
                s.files.insert(req.path.clone(), req.body);
                MockResponse::new(201, "Created", Vec::new())
            }
            "MOVE" => {
                let dest = req.headers.get("destination").cloned().unwrap_or_default();
                let dest_path = Url::parse(&dest)
                    .map(|u| u.path().to_string())
                    .unwrap_or(dest);
                if s.simulate_move_409_for.as_deref() == Some(dest_path.as_str()) {
                    return MockResponse::new(409, "Conflict", Vec::new());
                }
                if let Some(data) = s.files.remove(&req.path) {
                    s.files.insert(dest_path, data);
                    MockResponse::new(201, "Created", Vec::new())
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            "GET" => {
                if let Some(data) = s.files.get(&req.path).cloned() {
                    MockResponse::new(200, "OK", data)
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            "DELETE" => {
                s.files.remove(&req.path);
                MockResponse::new(204, "No Content", Vec::new())
            }
            _ => MockResponse::new(405, "Method Not Allowed", Vec::new()),
        }
    })
    .await;

    let dav_base = format!("{base_origin}/dav/");

    // 1. Configure mobile sync -> encrypts password with DPAPI & verifies no plaintext in SQLite!
    let config_events: Arc<Mutex<Vec<MobileSyncStatus>>> = Arc::new(Mutex::new(Vec::new()));
    let ce = Arc::clone(&config_events);
    let cfg_status = configure_mobile_sync_with_endpoint(
        &db,
        &sync,
        "alice@example.com".to_string(),
        Some("app-secret-pw".to_string()),
        true,
        &dav_base,
        true,
        move |st| ce.lock().unwrap().push(st.clone()),
    )
    .await
    .expect("configure_mobile_sync_with_endpoint should connect");
    assert!(cfg_status.connected);
    assert!(cfg_status.available);

    let cfg_view = get_mobile_sync_config(&db).unwrap();
    assert_eq!(cfg_view.username, "alice@example.com");
    assert!(cfg_view.has_password);
    assert!(cfg_view.enabled);
    assert_eq!(cfg_view.remote_dir, "/AI阅读卡片");

    // Verify password is NEVER stored in plaintext in SQLite or secrets file!
    {
        let conn = db.conn.lock().unwrap();
        let all_settings: Vec<String> = conn
            .prepare("SELECT value_json FROM app_settings")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        for s in all_settings {
            assert!(!s.contains("app-secret-pw"), "plaintext password found in app_settings");
        }
    }
    let secret_file = db
        .data_dir
        .join("secrets")
        .join(format!("{MOBILE_WEBDAV_PASSWORD_SECRET}.dpapi"));
    let raw_secret_blob = std::fs::read_to_string(&secret_file).unwrap();
    assert!(raw_secret_blob.starts_with(DPAPI_PREFIX));
    assert!(!raw_secret_blob.contains("app-secret-pw"));

    // 2. Run full mobile sync against mock WebDAV server
    let client = WebDavClient::new_with_base(&dav_base, "alice@example.com", "app-secret-pw", true)
        .expect("build loopback WebDAV client");
    let sync_events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let se = Arc::clone(&sync_events);
    let final_status = run_mobile_sync_with_client(
        &db,
        &sync,
        &client,
        "test-scope-1",
        "app-secret-pw",
        None,
        move |st| se.lock().unwrap().push(st.phase.clone()),
    )
    .await
    .expect("mobile sync should succeed");

    assert_eq!(final_status.phase, "synced");
    assert!(final_status.connected);
    assert!(!final_status.busy);
    assert_eq!(final_status.books, 1);
    assert_eq!(final_status.uploaded, 1);
    assert_eq!(final_status.cards, 1);
    assert!(final_status.warnings.is_empty());

    let phases = sync_events.lock().unwrap().clone();
    assert_eq!(phases, vec!["starting", "syncing", "synced"]);

    // Verify upload order: temp PUT + MOVE for epub & cards BEFORE library-v2.json PUT!
    {
        let s = store.lock().unwrap();
        let epub_path = format!("/dav/{encoded_folder_clone}/book-{book_md5}-{book_sha256}.epub");
        let manifest_path = format!("/dav/{encoded_folder_clone}/library-v2.json");

        assert_eq!(s.files.get(&epub_path), Some(&epub_bytes));
        let manifest_bytes = s.files.get(&manifest_path).expect("library-v2.json uploaded");
        let manifest: LibraryManifestV2 =
            serde_json::from_slice(manifest_bytes).expect("parse library-v2.json");
        validate_manifest_v2(&manifest).expect("manifest v2 valid");
        assert_eq!(manifest.books.len(), 1);
        assert_eq!(manifest.books[0].id, book_md5);
        assert_eq!(manifest.books[0].cards, 1);

        let cards_path = format!("/dav/{encoded_folder_clone}/{}", manifest.books[0].cards_file);
        assert!(s.files.contains_key(&cards_path));

        // Ensure MOVE operations happened before library-v2.json PUT
        let last_move_idx = s
            .ops
            .iter()
            .rposition(|(m, _)| m == "MOVE")
            .expect("immutable MOVE must occur");
        let manifest_put_idx = s
            .ops
            .iter()
            .position(|(m, p)| m == "PUT" && p == &manifest_path)
            .expect("manifest PUT must occur");
        assert!(
            last_move_idx < manifest_put_idx,
            "library-v2.json must be published LAST after immutable MOVE commits"
        );

        // Peer progress file must remain untouched!
        assert!(s
            .files
            .contains_key(&format!("/dav/{encoded_folder_clone}/progress/progress-android-1.json")));
    }

    // Verify newer remote Android progress updated local SQLite books.reading_progress & summary_anchor!
    {
        let conn = db.conn.lock().unwrap();
        let (progress, anchor_json): (f64, Option<String>) = conn
            .query_row(
                "SELECT reading_progress, summary_anchor FROM books WHERE id = 'book_1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert!((progress - 0.64).abs() < 1e-6, "reading_progress should update to 0.64, got {progress}");
        let anchor: SummaryReadingAnchor =
            serde_json::from_str(&anchor_json.expect("summary_anchor updated")).unwrap();
        assert_eq!(anchor.chapter_id, "ch_0");
        assert_eq!(anchor.anchor_id, "card_1");
        assert!((anchor.offset_ratio - 0.72).abs() < 1e-6);
    }

    // 3. Test 409 fallback when immutable object already exists on server with identical bytes!
    let immutable_name = format!("book-{book_md5}-{book_sha256}.epub");
    let immutable_full_path = format!("/dav/{encoded_folder_clone}/{immutable_name}");
    {
        let mut s = store.lock().unwrap();
        s.simulate_move_409_for = Some(immutable_full_path);
    }
    client
        .upload(&immutable_name, &epub_bytes)
        .await
        .expect("409 fallback should succeed when existing remote object is byte-identical");

    // 4. Test wrong password returns auth failure without leaking password!
    let bad_client = WebDavClient::new_with_base(&dav_base, "alice@example.com", "wrong-pass-xyz", true)
        .unwrap();
    let err = bad_client.connect().await.unwrap_err();
    assert!(err.contains("授权失败"));
    assert!(!err.contains("wrong-pass-xyz"));

    server_handle.abort();
}

#[test]
fn progress_merge_picks_latest_and_ignores_invalid() {
    let md5 = "0123456789abcdef0123456789abcdef";
    let now_ms = Utc::now().timestamp_millis();

    let older = ProgressDocument {
        version: 1,
        positions: BTreeMap::from([(
            format!("{md5}:cards"),
            ProgressPosition {
                version: 1,
                book_hash: md5.into(),
                kind: "cards".into(),
                event_id: "desktop-1".into(),
                updated_at: now_ms - 5000,
                offset: 0.2,
                chapter_id: Some("ch_0".into()),
                anchor: Some("card_1".into()),
                chapter_index: None,
                text: None,
                block_index: None,
            },
        )]),
    };
    let newer = ProgressDocument {
        version: 1,
        positions: BTreeMap::from([
            (
                format!("{md5}:cards"),
                ProgressPosition {
                    version: 1,
                    book_hash: md5.into(),
                    kind: "cards".into(),
                    event_id: "phone-2".into(),
                    updated_at: now_ms - 1000,
                    offset: 0.8,
                    chapter_id: Some("ch_2".into()),
                    anchor: Some("card_9".into()),
                    chapter_index: None,
                    text: None,
                    block_index: None,
                },
            ),
            (
                "invalid:cards".into(),
                ProgressPosition {
                    version: 1,
                    book_hash: "not-a-md5".into(),
                    kind: "cards".into(),
                    event_id: "bad".into(),
                    updated_at: now_ms,
                    offset: 0.5,
                    chapter_id: Some("ch_0".into()),
                    anchor: Some("card_1".into()),
                    chapter_index: None,
                    text: None,
                    block_index: None,
                },
            ),
        ]),
    };

    let merged = merge_progress_documents(&[older, newer], now_ms);
    assert_eq!(merged.positions.len(), 1);
    let win = merged.positions.get(&format!("{md5}:cards")).unwrap();
    assert_eq!(win.event_id, "phone-2");
    assert_eq!(win.chapter_id.as_deref(), Some("ch_2"));
}

// =============================================================================
// 4. SiYuan Mock Server Tests (created, appended, duplicate, ambiguous, redaction, backfill)
// =============================================================================

#[test]
fn siyuan_url_validation_and_markdown_formatting() {
    assert_eq!(
        normalize_and_validate_server_url("").unwrap(),
        "http://127.0.0.1:6806"
    );
    assert_eq!(
        normalize_and_validate_server_url("127.0.0.1:6806/").unwrap(),
        "http://127.0.0.1:6806"
    );
    assert_eq!(
        normalize_and_validate_server_url("notes.example.com").unwrap(),
        "https://notes.example.com"
    );
    assert!(normalize_and_validate_server_url("file:///etc/passwd").is_err());
    assert!(normalize_and_validate_server_url("http://user:pass@127.0.0.1:6806").is_err());
    // Must never panic on non-ASCII UTF-8 input.
    let _ = normalize_and_validate_server_url("思源笔记本地地址");

    let extracted = extract_topic_and_title("核心观点 【认知偏差】", "", "这是一段正文。", "");
    assert_eq!(extracted.clean_title, "核心观点");
    assert_eq!(extracted.topic, "认知偏差");
    assert_eq!(extracted.full_markdown, "##### 核心观点\n\n这是一段正文。");

    let extracted_h6 = extract_topic_and_title_with_level(
        "顺应存量变化速度的决策准则",
        "存量",
        "准确把握存量的变化速度。",
        "",
        6,
    );
    assert_eq!(extracted_h6.clean_title, "顺应存量变化速度的决策准则");
    assert_eq!(extracted_h6.topic, "存量");
    assert_eq!(
        extracted_h6.full_markdown,
        "###### 顺应存量变化速度的决策准则\n\n准确把握存量的变化速度。"
    );
    assert_eq!(normalize_heading_level(Some(6)), 6);
    assert_eq!(normalize_heading_level(Some(5)), 5);
    assert_eq!(normalize_heading_level(None), 5);
    assert_eq!(normalize_heading_level(Some(3)), 5);

    // Contract deserialization accepts both explicit level and omitted legacy payload
    let parsed_h6: SendSiYuanCardInput = serde_json::from_value(json!({
        "bookId": "book_1",
        "title": "六级标题",
        "body": "正文",
        "topicLabel": "存量",
        "level": 6
    }))
    .expect("deserialize SendSiYuanCardInput with level");
    assert_eq!(parsed_h6.level, Some(6));
    let parsed_legacy: SendSiYuanCardInput = serde_json::from_value(json!({
        "bookId": "book_1",
        "title": "五级标题",
        "body": "正文",
        "topicLabel": "存量"
    }))
    .expect("deserialize SendSiYuanCardInput without level");
    assert_eq!(parsed_legacy.level, None);

    // Long single-paragraph body (>= 180 chars, first segment >= 100 chars, remainder >= 40 chars) splits conservatively.
    let long_sentence = "第一句是关于认知系统如何高效处理日常信息的详细阐述，这里需要包含足够多的汉字以确保字符数明确超过一百个字符以上的自动分段阈值，同时结合双系统理论分析直觉反应、启发式判断与认知负荷之间的内在联系，从而验证自动分段逻辑能够准确触发并保持原有标点与引号完整。";
    let second_sentence = "第二句继续深入讨论系统二在面对复杂决策、概率推理与理性反思时的耗能特征，以及注意力资源分配受限时人类为何更容易退回到默认直觉模式。";
    let formatted = format_summary_body(&format!("{long_sentence}{second_sentence}"));
    assert!(formatted.contains("\n\n"));
}

#[tokio::test]
async fn siyuan_mock_server_created_appended_duplicate_ambiguous_redaction_and_backfill() {
    let (_dir, db) = open_test_db("siyuan_mock");
    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('book_sy', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '思考，快与慢', 'books/sy.epub', ?1, ?1)",
            params![&now],
        )
        .unwrap();
    }

    let secret_token = "sy_secret_token_987654321";

    #[derive(Default)]
    struct SiYuanMockState {
        created_docs: Vec<(String, String, String)>, // (id, path, markdown)
        appended: Vec<(String, String)>,             // (parent_id, markdown)
        av_links: Vec<(String, String, String)>,     // (av_id, av_block_id, block_id)
        backfill_polls: usize,
        force_error_with_token: bool,
    }

    let state = Arc::new(Mutex::new(SiYuanMockState::default()));
    let state_ref = Arc::clone(&state);
    let expected_auth = format!("Token {secret_token}");
    let secret_clone = secret_token.to_string();

    let (server_url, server_handle) = start_mock_server(move |req| {
        if req.headers.get("authorization").map(String::as_str) != Some(expected_auth.as_str()) {
            return MockResponse::new(401, "Unauthorized", b"unauthorized".to_vec());
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        let mut s = state_ref.lock().unwrap();

        if s.force_error_with_token {
            return MockResponse::json(
                200,
                &json!({
                    "code": -1,
                    "msg": format!("Kernel rejected Authorization: Token {} while writing", secret_clone),
                    "data": null
                }),
            );
        }

        match req.path.as_str() {
            "/api/system/version" => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": "3.1.0" })),
            "/api/notebook/lsNotebooks" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "notebooks": [
                            { "id": "nb_reading", "name": "阅读笔记", "closed": false },
                            { "id": "nb_general", "name": "通识", "closed": false }
                        ]
                    }
                }),
            ),
            "/api/av/searchAttributeView" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "views": [{ "avID": "av_book_1", "avName": "《思考，快与慢》", "blockID": "blk_av_1" }]
                    }
                }),
            ),
            "/api/query/sql" => {
                let stmt = body.get("stmt").and_then(Value::as_str).unwrap_or("");
                if stmt.contains("WHERE type = 'av'") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "blk_av_1",
                                "box": "nb_reading",
                                "root_id": "doc_book_root",
                                "hpath": "/书库/《思考，快与慢》",
                                "content": "《思考，快与慢》 表格",
                                "markdown": "<div data-av-id=\"av_book_1\"></div>",
                                "updated": "20261128010000"
                            }]
                        }),
                    )
                } else if stmt.contains("WHERE type = 'd'") && stmt.contains("全新主题") {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                } else if stmt.contains("WHERE type = 'd'") && stmt.contains("单文档主题") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "doc_single",
                                "box": "nb_reading",
                                "hpath": "/单文档主题",
                                "content": "单文档主题",
                                "alias": "",
                                "updated": "20261128010000"
                            }]
                        }),
                    )
                } else if stmt.contains("WHERE type = 'd'") && stmt.contains("歧义主题") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [
                                {
                                    "id": "doc_amb_1",
                                    "box": "nb_reading",
                                    "hpath": "/A/歧义主题",
                                    "content": "歧义主题",
                                    "alias": "",
                                    "updated": "20261128020000"
                                },
                                {
                                    "id": "doc_amb_2",
                                    "box": "nb_general",
                                    "hpath": "/B/歧义主题",
                                    "content": "歧义主题",
                                    "alias": "",
                                    "updated": "20261128010000"
                                }
                            ]
                        }),
                    )
                } else if stmt.contains("WHERE id = 'doc_amb_2'") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "doc_amb_2",
                                "box": "nb_general",
                                "hpath": "/B/歧义主题",
                                "content": "歧义主题"
                            }]
                        }),
                    )
                } else if stmt.contains("root_id = 'doc_single'") && stmt.contains("已存在标题") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{ "id": "blk_dup_h5", "ial": "{: id=\"blk_dup_h5\"}" }]
                        }),
                    )
                } else if stmt.contains("content = '复制回填测试标题'") && stmt.contains("created <") {
                    // Baseline query before copy returns empty
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                } else if stmt.contains("content = '复制回填测试标题'") && stmt.contains("updated >=") {
                    s.backfill_polls += 1;
                    if s.backfill_polls >= 2 {
                        MockResponse::json(
                            200,
                            &json!({
                                "code": 0,
                                "msg": "",
                                "data": [{
                                    "id": "blk_pasted_h5",
                                    "hpath": "/测试文档",
                                    "ial": "{: id=\"blk_pasted_h5\"}",
                                    "created": "20991128000000",
                                    "updated": "20991128000000"
                                }]
                            }),
                        )
                    } else {
                        MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                    }
                } else {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                }
            }
            "/api/filetree/createDocWithMd" => {
                let path = body.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                let md = body.get("markdown").and_then(Value::as_str).unwrap_or("").to_string();
                let id = "doc_created_1".to_string();
                s.created_docs.push((id.clone(), path, md));
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": id }))
            }
            "/api/block/appendBlock" => {
                let parent = body.get("parentID").and_then(Value::as_str).unwrap_or("").to_string();
                let md = body.get("data").and_then(Value::as_str).unwrap_or("").to_string();
                s.appended.push((parent, md));
                MockResponse::json(
                    200,
                    &json!({
                        "code": 0,
                        "msg": "",
                        "data": [{
                            "doOperations": [{
                                "action": "insert",
                                "id": "blk_appended_h5",
                                "data": "<div data-node-id=\"blk_appended_h5\" data-type=\"NodeHeading\" data-subtype=\"h5\"></div>"
                            }]
                        }]
                    }),
                )
            }
            "/api/block/getChildBlocks" => {
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                if id == "doc_created_1" {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{ "id": "blk_created_h5", "type": "h", "subtype": "h5", "content": "新卡片标题" }]
                        }),
                    )
                } else if id == "doc_single" {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [
                                { "id": "blk_dup_h5", "type": "h", "subtype": "h5", "content": "已存在标题" },
                                { "id": "blk_dup_p", "type": "p", "content": "这是一段具有辨识度的重复卡片正文内容，用于校验去重逻辑。" }
                            ]
                        }),
                    )
                } else {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                }
            }
            "/api/attr/getBlockAttrs" => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": {} })),
            "/api/av/addAttributeViewBlocks" => {
                let av_id = body.get("avID").and_then(Value::as_str).unwrap_or("").to_string();
                let av_blk = body.get("blockID").and_then(Value::as_str).unwrap_or("").to_string();
                let blk = body
                    .get("srcs")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|v| v.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                s.av_links.push((av_id, av_blk, blk));
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
            }
            _ => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null })),
        }
    })
    .await;

    // 1. Configure & verify DPAPI storage (zero plaintext in SQLite or secrets file)
    let status = configure_siyuan(&db, server_url.clone(), secret_token.to_string(), true)
        .await
        .expect("configure_siyuan");
    assert!(status.connected);
    assert!(status.has_token);
    assert!(status.auto_backfill_on_copy);
    assert_eq!(status.server_url, server_url);

    let probed = get_siyuan_status(&db).await.expect("siyuan_status");
    assert!(probed.connected);
    assert!(probed.has_token);

    let token_blob = std::fs::read_to_string(
        db.data_dir
            .join("secrets")
            .join(format!("{SIYUAN_TOKEN_SECRET_NAME}.dpapi")),
    )
    .unwrap();
    assert!(token_blob.starts_with(DPAPI_PREFIX));
    assert!(!token_blob.contains(secret_token));

    // 2. Test `created` + auto book database linking + `siyuan_bindings` persistence
    let res_created = send_card_to_siyuan(
        &db,
        "book_sy",
        "新卡片标题",
        "这是一段新卡片的正文内容。",
        "全新主题",
        Some(5),
        None,
        false,
    )
    .await
    .expect("send created");
    assert_eq!(res_created.status, "created");
    assert_eq!(res_created.doc_id.as_deref(), Some("doc_created_1"));
    assert_eq!(res_created.block_id.as_deref(), Some("blk_created_h5"));
    assert_eq!(res_created.database_linked, Some(true));
    assert!(res_created.candidates.is_none());

    // Confirm H5 heading markdown format and persisted siyuan_bindings row
    {
        let s = state.lock().unwrap();
        assert_eq!(s.created_docs.len(), 1);
        assert!(s.created_docs[0].2.starts_with("##### 新卡片标题\n\n"));
        assert!(s
            .av_links
            .iter()
            .any(|(av, av_b, b)| av == "av_book_1" && av_b == "blk_av_1" && b == "blk_created_h5"));
    }
    {
        let conn = db.conn.lock().unwrap();
        let binding_json: String = conn
            .query_row(
                "SELECT binding_json FROM siyuan_bindings WHERE book_id = 'book_sy'",
                [],
                |row| row.get(0),
            )
            .expect("siyuan_bindings row persisted");
        assert!(binding_json.contains("av_book_1"));
    }

    // 3. Test `appended`
    let res_appended = send_card_to_siyuan(
        &db,
        "book_sy",
        "追加标题",
        "追加一段新内容到已有文档。",
        "单文档主题",
        Some(5),
        None,
        false,
    )
    .await
    .expect("send appended");
    assert_eq!(res_appended.status, "appended");
    assert_eq!(res_appended.doc_id.as_deref(), Some("doc_single"));
    assert!(res_appended.block_id.is_some());
    assert_eq!(res_appended.database_linked, Some(true));

    // 4. Test `duplicate` (matching H5 title + distinctive body snippet -> no extra appendBlock)
    let appended_before = state.lock().unwrap().appended.len();
    let res_dup = send_card_to_siyuan(
        &db,
        "book_sy",
        "已存在标题",
        "这是一段具有辨识度的重复卡片正文内容，用于校验去重逻辑。",
        "单文档主题",
        Some(5),
        None,
        false,
    )
    .await
    .expect("send duplicate");
    assert_eq!(res_dup.status, "duplicate");
    assert_eq!(res_dup.doc_id.as_deref(), Some("doc_single"));
    assert!(res_dup.block_id.is_some());
    assert_eq!(state.lock().unwrap().appended.len(), appended_before);

    // 5. Test `ambiguous` -> returns candidates, then explicit `target_doc_id` remembers choice!
    let res_amb = send_card_to_siyuan(
        &db,
        "book_sy",
        "多候选标题",
        "测试多候选文档。",
        "歧义主题",
        None,
        None,
        false,
    )
    .await
    .expect("send ambiguous");
    assert_eq!(res_amb.status, "ambiguous");
    assert!(res_amb.block_id.is_none());
    let cands = res_amb.candidates.expect("candidates must be populated");
    assert_eq!(cands.len(), 2);
    assert_eq!(cands[0].id, "doc_amb_1");
    assert_eq!(cands[1].id, "doc_amb_2");

    // Pick second candidate explicitly -> appends & persists topicMemory!
    let res_chosen = send_card_to_siyuan(
        &db,
        "book_sy",
        "多候选标题",
        "测试多候选文档。",
        "歧义主题",
        None,
        Some("doc_amb_2"),
        false,
    )
    .await
    .expect("send with explicit target_doc_id");
    assert_eq!(res_chosen.status, "appended");
    assert_eq!(res_chosen.doc_id.as_deref(), Some("doc_amb_2"));

    // Subsequent send with same topic auto-resolves remembered `doc_amb_2` without ambiguity!
    let res_remembered = send_card_to_siyuan(
        &db,
        "book_sy",
        "另一条多候选标题",
        "记忆后的自动路由。",
        "歧义主题",
        None,
        None,
        false,
    )
    .await
    .expect("send using topic memory");
    assert_eq!(res_remembered.status, "appended");
    assert_eq!(res_remembered.doc_id.as_deref(), Some("doc_amb_2"));

    // 6. Test copy-triggered auto-backfill polling & event emission
    let backfill_mgr = Arc::new(BackfillManager::new());
    let events: Arc<Mutex<Vec<SiYuanBackfillEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_clone = Arc::clone(&events);
    let done_count = Arc::new(AtomicUsize::new(0));
    let dc = Arc::clone(&done_count);

    let started = backfill_mgr.start_watch_with_callback(
        SiYuanConnection {
            server_url: server_url.clone(),
            token: secret_token.to_string(),
        },
        "book_sy".to_string(),
        "思考，快与慢".to_string(),
        None,
        "复制回填测试标题".to_string(),
        "这是一段复制后粘贴到思源的正文内容。".to_string(),
        "单文档主题".to_string(),
        Duration::from_millis(25),
        Duration::from_secs(3),
        Arc::new(move |ev| {
            ev_clone.lock().unwrap().push(ev);
            dc.fetch_add(1, Ordering::SeqCst);
        }),
    );
    assert!(started);

    for _ in 0..40 {
        if done_count.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let backfill_events = events.lock().unwrap().clone();
    assert_eq!(backfill_events.len(), 1, "expected matched backfill event");
    assert_eq!(backfill_events[0].status, "matched");
    assert_eq!(backfill_events[0].book_id, "book_sy");
    assert_eq!(
        backfill_events[0].block_id.as_deref(),
        Some("blk_pasted_h5")
    );
    assert!(state
        .lock()
        .unwrap()
        .av_links
        .iter()
        .any(|(_, _, b)| b == "blk_pasted_h5"));

    // 7. Test token redaction in SiYuan error strings
    state.lock().unwrap().force_error_with_token = true;
    let err = send_card_to_siyuan(
        &db,
        "book_sy",
        "错误测试",
        "正文",
        "全新主题",
        None,
        None,
        true,
    )
    .await
    .unwrap_err();
    assert!(
        !err.contains(secret_token),
        "SiYuan error string leaked secret token: {err}"
    );
    assert!(err.contains("[REDACTED]"));

    backfill_mgr.cancel_all();
    server_handle.abort();
}

#[test]
fn siyuan_block_uri_validates_block_id() {
    assert_eq!(
        build_siyuan_block_uri(" 20261128145000-1qywyrl ").unwrap(),
        "siyuan://blocks/20261128145000-1qywyrl"
    );
    assert!(build_siyuan_block_uri("").is_err());
    assert!(build_siyuan_block_uri("20261128145000-1qywyrl?focus=1").is_err());
    assert!(build_siyuan_block_uri("../escape").is_err());
    assert!(build_siyuan_block_uri("http://127.0.0.1:6806").is_err());
}

// =============================================================================
// 5. Folio Mobile Extension Protocol, State LWW Merge, Anti-Echo & Auto-Sync Tests
// =============================================================================

#[tokio::test]
async fn webdav_state_and_desktop_chats_validation_404_and_size_guardrails() {
    assert!(is_valid_device_id("android-phone_01"));
    assert!(!is_valid_device_id("ab")); // too short (< 4)
    assert!(!is_valid_device_id("../evil"));

    assert!(is_valid_state_filename("state-android-phone_01.json"));
    assert!(!is_valid_state_filename("state-ab.json"));
    assert!(!is_valid_state_filename("state-../escape.json"));
    assert!(!is_valid_state_filename("progress-android-1.json"));

    let md5 = "0123456789abcdef0123456789abcdef";
    let sha = sha256_hex(b"chats");
    let valid_chats_name = format!("desktop-chats-{md5}-{sha}.json");
    assert!(is_valid_desktop_chats_filename(&valid_chats_name));
    assert!(!is_valid_desktop_chats_filename("desktop-chats-short-hash.json"));
    assert!(!is_valid_desktop_chats_filename(&format!(
        "desktop-chats-{}-{sha}.json",
        md5.to_ascii_uppercase()
    )));

    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/state-phone_01.json</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/state-phone_01.json</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/invalid.json</D:href></D:response>
      </D:multistatus>"#;
    assert_eq!(
        parse_state_files_from_propfind_xml(xml),
        vec!["state-phone_01.json".to_string()]
    );

    // Mock server returning 404 on /state/ PROPFIND and folio-ext-v1.json GET
    let (base_origin, server_handle) = start_mock_server(|req| {
        if req.method == "PROPFIND" && req.path.ends_with("/state/") {
            MockResponse::new(404, "Not Found", Vec::new())
        } else if req.method == "GET" && req.path.ends_with("/folio-ext-v1.json") {
            MockResponse::new(404, "Not Found", Vec::new())
        } else {
            MockResponse::new(207, "Multi-Status", b"<D:multistatus/>".to_vec())
        }
    })
    .await;

    let dav_base = format!("{base_origin}/dav/");
    let client =
        WebDavClient::new_with_base(&dav_base, "alice@example.com", "secret-pw", true).unwrap();

    // 404 on /state/ must silently initialize as empty list without failing!
    assert_eq!(client.state_files().await.expect("404 state_files"), Vec::<String>::new());
    assert!(client
        .download_ext_manifest_json()
        .await
        .expect("404 ext manifest")
        .is_none());

    // Enforce 4 MB guardrail for state-*.json and 8 MB guardrail for desktop-chats-*.json
    let oversized_state = vec![b'a'; MAX_STATE_DOC_BYTES + 1];
    assert!(client
        .upload_state_json("state-phone_01.json", &oversized_state)
        .await
        .is_err());

    let oversized_chats = vec![b'a'; MAX_DESKTOP_CHATS_BYTES + 1];
    assert!(client
        .upload_desktop_chats(&valid_chats_name, &oversized_chats)
        .await
        .is_err());

    server_handle.abort();
}

#[test]
fn state_merge_protocol_validates_and_resolves_highlights_meta_and_siyuan_lww() {
    let md5 = "0123456789abcdef0123456789abcdef";
    let now_ms = 1_800_000_000_000_i64;

    // Validation boundary checks
    let valid_hl = SharedHighlightRecord {
        id: "hl_1".into(),
        book_hash: md5.into(),
        chapter_id: "ch_0".into(),
        cfi_range: "epubcfi(/6/2!/4/2/1:0,/4/2/1:10)".into(),
        source_id: Some("src_1".into()),
        quote: "测试引文".into(),
        color: "amber".into(),
        created_at: "2026-11-28T00:00:00Z".into(),
        updated_at: now_ms + 299_000,
        deleted: None,
    };
    assert!(is_valid_highlight_record(&valid_hl, now_ms));

    let mut future_hl = valid_hl.clone();
    future_hl.updated_at = now_ms + 300_000; // >= nowMs + 300_000 rejected
    assert!(!is_valid_highlight_record(&future_hl, now_ms));

    let mut zero_hl = valid_hl.clone();
    zero_hl.updated_at = 0;
    assert!(!is_valid_highlight_record(&zero_hl, now_ms));

    let mut bad_color = valid_hl.clone();
    bad_color.color = "purple".into();
    assert!(!is_valid_highlight_record(&bad_color, now_ms));

    let mut bad_hash = valid_hl.clone();
    bad_hash.book_hash = md5.to_ascii_uppercase();
    assert!(!is_valid_highlight_record(&bad_hash, now_ms));

    let bad_meta = SharedBookMetaRecord {
        book_hash: "not-md5".into(),
        group_name: "精读".into(),
        completed: true,
        updated_at: now_ms,
        event_id: "ev_1".into(),
    };
    assert!(!is_valid_book_meta_record(&bad_meta, now_ms));

    let bad_sy = SharedSiYuanBindingRecord {
        book_hash: md5.into(),
        binding: Some(SharedSiYuanBindingPayload {
            av_id: "".into(),
            av_block_id: "blk_1".into(),
            av_name: "《测试》".into(),
            box_id: "nb_1".into(),
            hpath: "/测试".into(),
            root_id: None,
        }),
        topic_memory: BTreeMap::new(),
        updated_at: now_ms,
        event_id: "ev_sy".into(),
    };
    assert!(!is_valid_siyuan_binding_record(&bad_sy, now_ms));

    // Merge test across two devices (testing both orders for commutativity!)
    let mut doc_a = MobileDeviceStateDocV1::empty("desktop-aaaa");
    doc_a.highlights.insert(
        "hl_color".into(),
        SharedHighlightRecord {
            id: "hl_color".into(),
            book_hash: md5.into(),
            chapter_id: "ch_0".into(),
            cfi_range: "cfi_1".into(),
            source_id: None,
            quote: "句子一".into(),
            color: "amber".into(),
            created_at: "2026-11-28T00:00:00Z".into(),
            updated_at: now_ms - 5_000,
            deleted: None,
        },
    );
    doc_a.highlights.insert(
        "hl_tie".into(),
        SharedHighlightRecord {
            id: "hl_tie".into(),
            book_hash: md5.into(),
            chapter_id: "ch_0".into(),
            cfi_range: "cfi_2".into(),
            source_id: None,
            quote: "同时间戳待删".into(),
            color: "sage".into(),
            created_at: "2026-11-28T00:00:00Z".into(),
            updated_at: now_ms - 1_000,
            deleted: Some(false),
        },
    );
    doc_a.book_meta.insert(
        md5.into(),
        SharedBookMetaRecord {
            book_hash: md5.into(),
            group_name: "旧分组".into(),
            completed: false,
            updated_at: now_ms - 2_000,
            event_id: "ev-a".into(),
        },
    );
    doc_a.siyuan_bindings.insert(
        md5.into(),
        SharedSiYuanBindingRecord {
            book_hash: md5.into(),
            binding: Some(SharedSiYuanBindingPayload {
                av_id: "av_old".into(),
                av_block_id: "blk_old".into(),
                av_name: "《测试书》".into(),
                box_id: "nb_1".into(),
                hpath: "/《测试书》".into(),
                root_id: Some("doc_old".into()),
            }),
            topic_memory: BTreeMap::from([
                ("共享主题".into(), "doc_old_shared".into()),
                ("桌面独有".into(), "doc_desk_only".into()),
            ]),
            updated_at: now_ms - 3_000,
            event_id: "sy-a".into(),
        },
    );

    let mut doc_b = MobileDeviceStateDocV1::empty("android-bbbb");
    doc_b.highlights.insert(
        "hl_color".into(),
        SharedHighlightRecord {
            id: "hl_color".into(),
            book_hash: md5.into(),
            chapter_id: "ch_0".into(),
            cfi_range: "cfi_1".into(),
            source_id: None,
            quote: "句子一".into(),
            color: "sky".into(),
            created_at: "2026-11-28T00:00:00Z".into(),
            updated_at: now_ms - 1_000,
            deleted: None,
        },
    );
    doc_b.highlights.insert(
        "hl_tie".into(),
        SharedHighlightRecord {
            id: "hl_tie".into(),
            book_hash: md5.into(),
            chapter_id: "ch_0".into(),
            cfi_range: "cfi_2".into(),
            source_id: None,
            quote: "同时间戳待删".into(),
            color: "sage".into(),
            created_at: "2026-11-28T00:00:00Z".into(),
            updated_at: now_ms - 1_000,
            deleted: Some(true), // Same timestamp -> deleted: true MUST win!
        },
    );
    // Same timestamp for bookMeta -> eventId "ev-z" >= "ev-a" MUST win!
    doc_b.book_meta.insert(
        md5.into(),
        SharedBookMetaRecord {
            book_hash: md5.into(),
            group_name: "精读".into(),
            completed: true,
            updated_at: now_ms - 2_000,
            event_id: "ev-z".into(),
        },
    );
    doc_b.siyuan_bindings.insert(
        md5.into(),
        SharedSiYuanBindingRecord {
            book_hash: md5.into(),
            binding: None, // Newer doc has no binding -> older valid binding MUST be preserved!
            topic_memory: BTreeMap::from([
                ("共享主题".into(), "doc_new_shared".into()), // Newer timestamp wins conflict
                ("手机独有".into(), "doc_phone_only".into()),
            ]),
            updated_at: now_ms - 1_000,
            event_id: "sy-b".into(),
        },
    );

    for docs in [vec![doc_a.clone(), doc_b.clone()], vec![doc_b, doc_a]] {
        let merged = merge_state_documents(&docs, now_ms);
        assert_eq!(merged.highlights.get("hl_color").unwrap().color, "sky");
        assert_eq!(merged.highlights.get("hl_tie").unwrap().deleted, Some(true));

        let win_meta = merged.book_meta.get(md5).unwrap();
        assert_eq!(win_meta.group_name, "精读");
        assert!(win_meta.completed);
        assert_eq!(win_meta.event_id, "ev-z");

        let win_sy = merged.siyuan_bindings.get(md5).unwrap();
        assert_eq!(win_sy.binding.as_ref().unwrap().av_id, "av_old");
        assert_eq!(
            win_sy.topic_memory.get("共享主题").map(String::as_str),
            Some("doc_new_shared")
        );
        assert_eq!(
            win_sy.topic_memory.get("桌面独有").map(String::as_str),
            Some("doc_desk_only")
        );
        assert_eq!(
            win_sy.topic_memory.get("手机独有").map(String::as_str),
            Some("doc_phone_only")
        );
    }
}

#[tokio::test]
async fn full_sync_exports_desktop_chats_folio_ext_merges_state_and_enforces_anti_echo() {
    let (_dir, db) = open_test_db("mobile_ext_state");
    let sync = SyncBridgeState::new();

    let books_dir = db.data_dir.join("books");
    std::fs::create_dir_all(&books_dir).unwrap();
    let epub_bytes = b"PK\x03\x04mock-epub-ext-state-sync-test".to_vec();
    let book_md5 = md5_hex(&epub_bytes);
    let epub_rel = "books/book_ext.epub";
    std::fs::write(db.data_dir.join(epub_rel), &epub_bytes).unwrap();

    let older_iso = (Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, author, group_name, completed, epub_path, reading_progress, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
            params![
                "book_ext",
                &book_md5,
                "思考，快与慢",
                "丹尼尔·卡尼曼",
                "认知",
                0_i64,
                epub_rel,
                0.20_f64,
                &older_iso
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
             VALUES ('ch_0', 'book_ext', 0, 'ch0.xhtml', '第一章', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_blocks (id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                logical_chapter_title, spine_href, block_index, sentence_index, occurrence, xpath, text_quote, text_hash)
             VALUES ('src_ext_1', 'book_ext', ?1, 'ch_0', 0, '第一章', '第一章 双系统', 'ch0.xhtml', 0, 0, 0, '/html/body/p[1]', '系统一直觉而迅速。', 'hash123456')",
            params![&book_md5],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO summary_items (book_id, chapter_id, item_id, task_id, sort_order, level, topic_label,
                title, body, parent_item_id, source_ids_json, related_ids_json, citations_json, updated_at)
             VALUES ('book_ext', 'ch_0', 'card_ext_1', 'task_ext_1', 0, 5, '双系统', '直觉系统特征',
                '系统一自动运行。', NULL, '[\"src_ext_1\"]', '[]', '[{\"after\":\"自动运行。\",\"sourceIds\":[\"src_ext_1\"]}]', ?1)",
            params![&older_iso],
        )
        .unwrap();
        // Desktop AI chat sessions & messages (card + book scopes)
        conn.execute(
            "INSERT INTO chat_sessions (id, book_id, scope, title, chapter_id, card_item_id, selection_quote,
                provider, model_id, reasoning_effort, external_session_id, context_json, created_at, updated_at)
             VALUES
               ('chat_card_1', 'book_ext', 'card', '单卡追问', 'ch_0', 'card_ext_1', NULL, 'antigravity', 'gemini-3-pro', 'high', NULL, '{}', ?1, ?1),
               ('chat_book_1', 'book_ext', 'book', '全书对话', NULL, NULL, NULL, 'codex', 'gpt-5.4', 'high', NULL, '{}', ?1, ?1)",
            params![&older_iso],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, source_ids_json, external_sources_json, created_at)
             VALUES
               ('msg_1', 'chat_card_1', 'user', '为什么系统一容易误判？', '[]', '[]', ?1),
               ('msg_2', 'chat_card_1', 'assistant', '因为启发式替代了统计计算。', '[\"src_ext_1\"]', '[{\"title\":\"参考\",\"url\":\"https://example.com\"}]', ?1),
               ('msg_3', 'chat_book_1', 'user', '全书主线是什么？', '[]', '[]', ?1)",
            params![&older_iso],
        )
        .unwrap();
        // Two local desktop highlights: one stays alive, one will be tombstoned by phone!
        conn.execute(
            "INSERT INTO highlights (id, book_id, chapter_id, cfi_range, source_id, quote, color, created_at)
             VALUES
               ('hl_desk_keep', 'book_ext', 'ch_0', 'epubcfi(/6/2!/4/2/1:0,/4/2/1:5)', 'src_ext_1', '桌面保留高亮', 'amber', ?1),
               ('hl_desk_del',  'book_ext', 'ch_0', 'epubcfi(/6/2!/4/2/1:6,/4/2/1:9)', NULL, '将被手机删除', 'sky', ?1)",
            params![&older_iso],
        )
        .unwrap();
        // Local desktop SiYuan binding & topic memory
        conn.execute(
            "INSERT INTO siyuan_bindings (book_id, binding_json, updated_at)
             VALUES ('book_ext', ?1, ?2)",
            params![
                json!({
                    "avID": "av_desk_1",
                    "avBlockID": "blk_desk_1",
                    "avName": "《思考，快与慢》",
                    "box": "nb_reading",
                    "hpath": "/《思考，快与慢》",
                    "topicMemory": { "双系统": "doc_desk_dual" }
                })
                .to_string(),
                &older_iso
            ],
        )
        .unwrap();
    }

    #[derive(Default)]
    struct ExtDavStore {
        files: HashMap<String, Vec<u8>>,
        dirs: Vec<String>,
        ops: Vec<(String, String)>,
    }

    let store = Arc::new(Mutex::new(ExtDavStore::default()));
    let encoded_folder = encode_path_segment(REMOTE_FOLDER);

    // Pre-populate peer Android state document (newer than desktop's 10-minute-old records)
    let peer_ts = Utc::now().timestamp_millis() + 30_000;
    let mut phone_state = MobileDeviceStateDocV1::empty("android-phone-01");
    phone_state.highlights.insert(
        "hl_phone_new".into(),
        SharedHighlightRecord {
            id: "hl_phone_new".into(),
            book_hash: book_md5.clone(),
            chapter_id: "ch_0".into(),
            cfi_range: "epubcfi(/6/2!/4/4/1:0,/4/4/1:8)".into(),
            source_id: None,
            quote: "手机新增高亮".into(),
            color: "sage".into(),
            created_at: Utc::now().to_rfc3339(),
            updated_at: peer_ts,
            deleted: None,
        },
    );
    phone_state.highlights.insert(
        "hl_desk_del".into(),
        SharedHighlightRecord {
            id: "hl_desk_del".into(),
            book_hash: book_md5.clone(),
            chapter_id: "ch_0".into(),
            cfi_range: "epubcfi(/6/2!/4/2/1:6,/4/2/1:9)".into(),
            source_id: None,
            quote: "将被手机删除".into(),
            color: "sky".into(),
            created_at: older_iso.clone(),
            updated_at: peer_ts,
            deleted: Some(true),
        },
    );
    phone_state.book_meta.insert(
        book_md5.clone(),
        SharedBookMetaRecord {
            book_hash: book_md5.clone(),
            group_name: "精读".into(),
            completed: true,
            updated_at: peer_ts,
            event_id: "phone-meta-1".into(),
        },
    );
    phone_state.siyuan_bindings.insert(
        book_md5.clone(),
        SharedSiYuanBindingRecord {
            book_hash: book_md5.clone(),
            binding: Some(SharedSiYuanBindingPayload {
                av_id: "av_phone_2".into(),
                av_block_id: "blk_phone_2".into(),
                av_name: "《思考，快与慢》".into(),
                box_id: "nb_reading".into(),
                hpath: "/《思考，快与慢》".into(),
                root_id: Some("doc_phone_root".into()),
            }),
            topic_memory: BTreeMap::from([("锚定效应".into(), "doc_phone_anchor".into())]),
            updated_at: peer_ts,
            event_id: "phone-sy-1".into(),
        },
    );
    let phone_state_path = format!("/dav/{encoded_folder}/state/state-android-phone-01.json");
    {
        let mut s = store.lock().unwrap();
        s.files.insert(
            phone_state_path.clone(),
            serde_json::to_vec(&phone_state).unwrap(),
        );
    }

    let store_ref = Arc::clone(&store);
    let (base_origin, server_handle) = start_mock_server(move |req| {
        let mut s = store_ref.lock().unwrap();
        s.ops.push((req.method.clone(), req.path.clone()));
        match req.method.as_str() {
            "PROPFIND" => {
                if req.path.ends_with("/progress/") || req.path.ends_with("/state/") {
                    let sub = if req.path.ends_with("/state/") {
                        "/state/"
                    } else {
                        "/progress/"
                    };
                    let mut responses = String::new();
                    for path in s.files.keys() {
                        if path.contains(sub) {
                            responses
                                .push_str(&format!("<D:response><D:href>{path}</D:href></D:response>"));
                        }
                    }
                    let xml = format!(
                        r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">{responses}</D:multistatus>"#
                    );
                    MockResponse::new(207, "Multi-Status", xml.into_bytes())
                } else {
                    MockResponse::new(207, "Multi-Status", b"<D:multistatus/>".to_vec())
                }
            }
            "MKCOL" => {
                if s.dirs.contains(&req.path) {
                    MockResponse::new(405, "Method Not Allowed", Vec::new())
                } else {
                    s.dirs.push(req.path.clone());
                    MockResponse::new(201, "Created", Vec::new())
                }
            }
            "PUT" => {
                s.files.insert(req.path.clone(), req.body);
                MockResponse::new(201, "Created", Vec::new())
            }
            "MOVE" => {
                let dest = req.headers.get("destination").cloned().unwrap_or_default();
                let dest_path = Url::parse(&dest)
                    .map(|u| u.path().to_string())
                    .unwrap_or(dest);
                if let Some(data) = s.files.remove(&req.path) {
                    s.files.insert(dest_path, data);
                    MockResponse::new(201, "Created", Vec::new())
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            "GET" => {
                if let Some(data) = s.files.get(&req.path).cloned() {
                    MockResponse::new(200, "OK", data)
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            _ => MockResponse::new(405, "Method Not Allowed", Vec::new()),
        }
    })
    .await;

    let dav_base = format!("{base_origin}/dav/");
    let client =
        WebDavClient::new_with_base(&dav_base, "alice@example.com", "secret-pw", true).unwrap();

    // Sync Round 1
    let st1 = run_mobile_sync_with_client(
        &db,
        &sync,
        &client,
        "ext-scope-1",
        "secret-pw",
        None,
        |_| {},
    )
    .await
    .expect("round 1 sync");
    assert_eq!(st1.phase, "synced");

    // 1. Verify folio-ext-v1.json & desktop-chats-*.json schema and upload ordering!
    let (ext_manifest, chats_file_path) = {
        let s = store.lock().unwrap();
        let ext_path = format!("/dav/{encoded_folder}/folio-ext-v1.json");
        let ext_bytes = s.files.get(&ext_path).expect("folio-ext-v1.json uploaded");
        let ext_json: Value = serde_json::from_slice(ext_bytes).unwrap();
        assert_eq!(ext_json["version"], 1);
        assert!(ext_json["updatedAt"].as_i64().unwrap_or(0) > 0);
        let ext_manifest: FolioMobileExtManifestV1 = serde_json::from_slice(ext_bytes).unwrap();
        validate_ext_manifest_v1(&ext_manifest).expect("folio-ext-v1 valid");
        assert_eq!(ext_manifest.books.len(), 1);
        let b0 = &ext_manifest.books[0];
        assert_eq!(b0.id, book_md5);
        assert_eq!(b0.author, "丹尼尔·卡尼曼");
        assert_eq!(b0.group_name, "精读"); // post-merge remote value!
        assert!(b0.completed); // post-merge remote value!
        assert_eq!(b0.chat_count, 2);
        let chats_file = b0.desktop_chats_file.clone().expect("desktopChatsFile set");
        assert!(is_valid_desktop_chats_filename(&chats_file));

        let chats_path = format!("/dav/{encoded_folder}/{chats_file}");
        let chats_bytes = s.files.get(&chats_path).expect("desktop-chats uploaded");
        let chats_snap: DesktopChatsSnapshotV1 = serde_json::from_slice(chats_bytes).unwrap();
        assert_eq!(chats_snap.version, 1);
        assert_eq!(chats_snap.book_hash, book_md5);
        assert_eq!(chats_snap.sessions.len(), 2);
        let card_sess = chats_snap
            .sessions
            .iter()
            .find(|cs| cs.id == "chat_card_1")
            .expect("card session exported");
        assert_eq!(card_sess.scope, "card");
        assert_eq!(card_sess.messages.len(), 2);
        assert_eq!(card_sess.messages[1].source_ids, vec!["src_ext_1".to_string()]);
        assert_eq!(card_sess.messages[1].external_sources.len(), 1);

        // Verify desktop-chats MOVE occurred strictly before library-v2.json and folio-ext-v1.json PUT!
        let last_move = s.ops.iter().rposition(|(m, _)| m == "MOVE").unwrap();
        let lib_put = s
            .ops
            .iter()
            .position(|(m, p)| m == "PUT" && p.ends_with("/library-v2.json"))
            .unwrap();
        let ext_put = s
            .ops
            .iter()
            .position(|(m, p)| m == "PUT" && p == &ext_path)
            .unwrap();
        assert!(last_move < lib_put, "immutable MOVE must precede library-v2.json PUT");
        assert!(last_move < ext_put, "desktop-chats MOVE must precede folio-ext-v1.json PUT");

        // Verify MKCOL /state/ happened before PUT /state/state-<desktopId>.json
        let state_mkcol = s
            .ops
            .iter()
            .position(|(m, p)| m == "MKCOL" && p.ends_with("/state/"))
            .expect("MKCOL state/ must occur");
        let state_put = s
            .ops
            .iter()
            .position(|(m, p)| m == "PUT" && p.contains("/state/state-"))
            .expect("PUT state-<deviceId>.json must occur");
        assert!(state_mkcol < state_put);

        (ext_manifest, chats_path)
    };
    assert_eq!(ext_manifest.books[0].chat_count, 2);
    assert!(!chats_file_path.is_empty());

    // 2. Verify SQLite received merged remote highlights, bookMeta, and siyuanBindings!
    {
        let conn = db.conn.lock().unwrap();
        let (group_name, completed): (String, i64) = conn
            .query_row(
                "SELECT group_name, completed FROM books WHERE id = 'book_ext'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(group_name, "精读");
        assert_eq!(completed, 1);

        let mut hl_stmt = conn
            .prepare("SELECT id, color, quote FROM highlights WHERE book_id = 'book_ext' ORDER BY id ASC")
            .unwrap();
        let hls: Vec<(String, String, String)> = hl_stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            hls,
            vec![
                ("hl_desk_keep".to_string(), "amber".to_string(), "桌面保留高亮".to_string()),
                ("hl_phone_new".to_string(), "sage".to_string(), "手机新增高亮".to_string()),
            ]
        );
    }
    let sy_state = load_book_siyuan_state(&db, "book_ext").unwrap();
    assert_eq!(sy_state.binding.as_ref().unwrap().av_id, "av_phone_2");
    assert_eq!(
        sy_state.topic_memory.get("双系统").map(String::as_str),
        Some("doc_desk_dual")
    );
    assert_eq!(
        sy_state.topic_memory.get("锚定效应").map(String::as_str),
        Some("doc_phone_anchor")
    );

    // 3. Sync Round 2: STRICT ANTI-ECHO verification!
    // Desktop must NOT echo remote hl_phone_new, hl_desk_del, remote bookMeta, or phone's 锚定效应 topic!
    run_mobile_sync_with_client(
        &db,
        &sync,
        &client,
        "ext-scope-1",
        "secret-pw",
        None,
        |_| {},
    )
    .await
    .expect("round 2 sync");

    let desktop_state_doc: MobileDeviceStateDocV1 = {
        let s = store.lock().unwrap();
        let (_, bytes) = s
            .files
            .iter()
            .find(|(p, _)| p.contains("/state/state-") && *p != &phone_state_path)
            .expect("desktop own state file uploaded");
        serde_json::from_slice(bytes).unwrap()
    };
    assert!(desktop_state_doc.highlights.contains_key("hl_desk_keep"));
    assert!(
        !desktop_state_doc.highlights.contains_key("hl_phone_new"),
        "Anti-Echo violated: desktop echoed unmodified remote highlight"
    );
    assert!(
        !desktop_state_doc.highlights.contains_key("hl_desk_del"),
        "Anti-Echo violated: desktop echoed remotely deleted highlight"
    );
    assert!(
        !desktop_state_doc.book_meta.contains_key(&book_md5),
        "Anti-Echo violated: desktop echoed unmodified remote bookMeta"
    );
    let own_sy = desktop_state_doc
        .siyuan_bindings
        .get(&book_md5)
        .expect("desktop own siyuan record kept");
    assert_eq!(
        own_sy.topic_memory.get("双系统").map(String::as_str),
        Some("doc_desk_dual")
    );
    assert!(
        !own_sy.topic_memory.contains_key("锚定效应"),
        "Anti-Echo violated: desktop echoed remote SiYuan topicMemory key"
    );

    // 4. Sync Round 3: Delete remote highlight locally on desktop -> desktop MUST emit a tombstone!
    {
        let conn = db.conn.lock().unwrap();
        conn.execute("DELETE FROM highlights WHERE id = 'hl_phone_new'", [])
            .unwrap();
    }
    run_mobile_sync_with_client(
        &db,
        &sync,
        &client,
        "ext-scope-1",
        "secret-pw",
        None,
        |_| {},
    )
    .await
    .expect("round 3 tombstone sync");

    let desktop_state_after_del: MobileDeviceStateDocV1 = {
        let s = store.lock().unwrap();
        let (_, bytes) = s
            .files
            .iter()
            .find(|(p, _)| p.contains("/state/state-") && *p != &phone_state_path)
            .expect("desktop own state file");
        serde_json::from_slice(bytes).unwrap()
    };
    let tombstone = desktop_state_after_del
        .highlights
        .get("hl_phone_new")
        .expect("desktop local delete must emit tombstone");
    assert_eq!(tombstone.deleted, Some(true));
    assert!(tombstone.updated_at > peer_ts);

    server_handle.abort();
}

#[tokio::test]
async fn auto_sync_scheduler_handles_startup_debounce_immediate_periodic_and_auth_pause() {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let auth_paused = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let log: Arc<Mutex<Vec<AutoSyncReason>>> = Arc::new(Mutex::new(Vec::new()));
    let next_outcome: Arc<Mutex<AutoSyncOutcome>> = Arc::new(Mutex::new(AutoSyncOutcome::RanOk));

    let log_ref = Arc::clone(&log);
    let outcome_ref = Arc::clone(&next_outcome);
    let auth_ref = Arc::clone(&auth_paused);

    let timings = AutoSyncTimings {
        startup_delay: Duration::from_millis(25),
        debounce_delay: Duration::from_millis(55),
        periodic_interval: Duration::from_millis(110),
        busy_retry_delay: Duration::from_millis(30),
    };

    let handle = tokio::spawn(async move {
        run_auto_sync_loop(rx, auth_ref, timings, move |reason| {
            let l = Arc::clone(&log_ref);
            let o = Arc::clone(&outcome_ref);
            async move {
                l.lock().unwrap().push(reason);
                *o.lock().unwrap()
            }
        })
        .await;
    });

    // 1. Wait for startup sync
    tokio::time::sleep(Duration::from_millis(55)).await;
    assert!(
        log.lock().unwrap().contains(&AutoSyncReason::Startup),
        "expected startup sync to fire"
    );

    // 2. Burst of 4 rapid DebouncedChange signals must coalesce into a single Debounced run
    let count_before_debounce = log.lock().unwrap().len();
    for _ in 0..4 {
        tx.send(AutoSyncSignal::DebouncedChange).unwrap();
        tokio::time::sleep(Duration::from_millis(12)).await;
    }
    tokio::time::sleep(Duration::from_millis(85)).await;
    let debounced_runs = log.lock().unwrap()[count_before_debounce..]
        .iter()
        .filter(|r| **r == AutoSyncReason::Debounced)
        .count();
    assert_eq!(debounced_runs, 1, "rapid local edits must coalesce into 1 debounced sync");

    // 3. Immediate signal (summary completion) fires right away
    let imm_before = log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| **r == AutoSyncReason::Immediate)
        .count();
    tx.send(AutoSyncSignal::Immediate).unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    let imm_after = log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| **r == AutoSyncReason::Immediate)
        .count();
    assert_eq!(imm_after, imm_before + 1);

    // 4. Simulate 401/403 AuthError -> pauses periodic & debounced syncs automatically!
    *next_outcome.lock().unwrap() = AutoSyncOutcome::AuthError;
    tx.send(AutoSyncSignal::Immediate).unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        auth_paused.load(Ordering::SeqCst),
        "AuthError must flip auth_paused = true"
    );

    let count_when_paused = log.lock().unwrap().len();
    tx.send(AutoSyncSignal::DebouncedChange).unwrap();
    tokio::time::sleep(Duration::from_millis(240)).await;
    assert_eq!(
        log.lock().unwrap().len(),
        count_when_paused,
        "no periodic or debounced syncs may execute while auth_paused is true"
    );

    // 5. Reconfigure succeeds -> ResumeFromAuthPause resumes periodic syncs!
    *next_outcome.lock().unwrap() = AutoSyncOutcome::RanOk;
    tx.send(AutoSyncSignal::ResumeFromAuthPause).unwrap();
    tokio::time::sleep(Duration::from_millis(180)).await;
    assert!(!auth_paused.load(Ordering::SeqCst));
    assert!(
        log.lock().unwrap().len() > count_when_paused,
        "periodic sync must resume after ResumeFromAuthPause"
    );

    tx.send(AutoSyncSignal::Shutdown).unwrap();
    let _ = handle.await;

    // 6. Verify SyncBridgeState auth circuit-breaker integrates with configure_mobile_sync_with_endpoint
    let (_dir, db) = open_test_db("auth_breaker_cfg");
    let sync = SyncBridgeState::new();
    let expected_auth = format!("Basic {}", STANDARD.encode(b"alice@example.com:good-pw"));
    let (base_origin, server_handle) = start_mock_server(move |req| {
        if req.headers.get("authorization").map(String::as_str) != Some(expected_auth.as_str()) {
            return MockResponse::new(401, "Unauthorized", b"denied".to_vec());
        }
        if req.method == "MKCOL" {
            MockResponse::new(201, "Created", Vec::new())
        } else {
            MockResponse::new(207, "Multi-Status", b"<D:multistatus/>".to_vec())
        }
    })
    .await;
    let dav_base = format!("{base_origin}/dav/");

    let err = configure_mobile_sync_with_endpoint(
        &db,
        &sync,
        "alice@example.com".into(),
        Some("bad-pw".into()),
        true,
        &dav_base,
        true,
        |_| {},
    )
    .await
    .unwrap_err();
    assert!(err.contains("授权失败"));
    assert!(sync.is_auto_sync_auth_paused());

    configure_mobile_sync_with_endpoint(
        &db,
        &sync,
        "alice@example.com".into(),
        Some("good-pw".into()),
        true,
        &dav_base,
        true,
        |_| {},
    )
    .await
    .expect("reconfigure with valid password");
    assert!(!sync.is_auto_sync_auth_paused());

    server_handle.abort();
}

#[test]
fn siyuan_book_display_name_and_id_format() {
    assert_eq!(
        format_book_display_name("大问题：简明哲学导论（第10版）"),
        "《大问题：简明哲学导论（第10版）》"
    );
    assert_eq!(format_book_display_name("《大脑简史》.epub"), "《大脑简史》");
    assert_eq!(format_book_display_name("   "), "《未命名书籍》");

    let id = generate_siyuan_id();
    let (ts, suffix) = id.split_once('-').expect("SiYuan ID must contain hyphen");
    assert_eq!(ts.len(), 14);
    assert!(ts.bytes().all(|b| b.is_ascii_digit()));
    assert_eq!(suffix.len(), 7);
    assert!(suffix
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'z').contains(&b)));
}

#[tokio::test]
async fn siyuan_auto_creates_book_database_reuses_existing_doc_recovers_stale_and_backfills() {
    let (_dir, db) = open_test_db("siyuan_auto_db");
    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('book_phil', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '大问题：简明哲学导论（第10版）', 'books/phil.epub', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('book_crisis', 'cccccccccccccccccccccccccccccccc', '八次危机', 'books/crisis.epub', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('book_stale', 'dddddddddddddddddddddddddddddddd', '逻辑学导论', 'books/logic.epub', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO siyuan_bindings (book_id, binding_json, updated_at)
             VALUES ('book_stale', ?1, ?2)",
            params![
                json!({
                    "avID": "av_deleted_old",
                    "avBlockID": "blk_deleted_old",
                    "avName": "《逻辑学导论》",
                    "box": "nb_general",
                    "hpath": "/《逻辑学导论》",
                    "rootId": "doc_deleted_old"
                })
                .to_string(),
                &now
            ],
        )
        .unwrap();
    }

    let secret_token = "sy_auto_db_token_123";
    let expected_auth = format!("Token {secret_token}");

    #[derive(Default)]
    struct AutoDbMockState {
        created_docs: Vec<(String, String, String)>, // (notebook, path, doc_id)
        inserted_av_blocks: Vec<(String, String, String, String)>, // (endpoint, parent_id, av_id, av_block_id)
        rendered_avs: Vec<(String, bool)>,
        set_attrs: Vec<(String, Value)>,
        renamed_avs: Vec<(String, String)>,
        av_links: Vec<(String, String, String)>, // (av_id, av_block_id, block_id)
        backfill_polls: usize,
        next_doc_seq: usize,
        next_av_blk_seq: usize,
    }

    let state = Arc::new(Mutex::new(AutoDbMockState::default()));
    let state_ref = Arc::clone(&state);

    let (server_url, server_handle) = start_mock_server(move |req| {
        if req.headers.get("authorization").map(String::as_str) != Some(expected_auth.as_str()) {
            return MockResponse::new(401, "Unauthorized", b"unauthorized".to_vec());
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        let mut s = state_ref.lock().unwrap();

        match req.path.as_str() {
            "/api/system/version" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": "3.8.11" }))
            }
            "/api/notebook/lsNotebooks" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "notebooks": [
                            { "id": "nb_phil", "name": "哲学", "closed": false },
                            { "id": "nb_general", "name": "通识", "closed": false }
                        ]
                    }
                }),
            ),
            "/api/av/searchAttributeView" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": { "views": [] } }))
            }
            "/api/query/sql" => {
                let stmt = body.get("stmt").and_then(Value::as_str).unwrap_or("");
                if stmt.contains("WHERE type = 'av'") {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                } else if stmt.contains("WHERE type = 'd'") && stmt.contains("《八次危机》") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "doc_existing_crisis",
                                "box": "nb_general",
                                "hpath": "/《八次危机》",
                                "content": "《八次危机》",
                                "updated": "20261008101748"
                            }]
                        }),
                    )
                } else if stmt.contains("WHERE type = 'd'") && stmt.contains("歧义哲学") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [
                                {
                                    "id": "doc_amb_p1",
                                    "box": "nb_phil",
                                    "hpath": "/A/歧义哲学",
                                    "content": "歧义哲学",
                                    "alias": "",
                                    "updated": "20261128020000"
                                },
                                {
                                    "id": "doc_amb_p2",
                                    "box": "nb_general",
                                    "hpath": "/B/歧义哲学",
                                    "content": "歧义哲学",
                                    "alias": "",
                                    "updated": "20261128010000"
                                }
                            ]
                        }),
                    )
                } else if stmt.contains("content = '复制自动建库标题'") && stmt.contains("created <") {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                } else if stmt.contains("content = '复制自动建库标题'") && stmt.contains("updated >=")
                {
                    s.backfill_polls += 1;
                    if s.backfill_polls >= 2 {
                        MockResponse::json(
                            200,
                            &json!({
                                "code": 0,
                                "msg": "",
                                "data": [{
                                    "id": "blk_pasted_backfill_h5",
                                    "box": "nb_phil",
                                    "root_id": "doc_pasted_note",
                                    "hpath": "/自由意志",
                                    "ial": "{: id=\"blk_pasted_backfill_h5\"}",
                                    "created": "20991128000000",
                                    "updated": "20991128000000"
                                }]
                            }),
                        )
                    } else {
                        MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                    }
                } else {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                }
            }
            "/api/filetree/createDocWithMd" => {
                let nb = body
                    .get("notebook")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let path = body
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                s.next_doc_seq += 1;
                let id = format!("doc_created_{}", s.next_doc_seq);
                s.created_docs.push((nb, path, id.clone()));
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": id }))
            }
            "/api/block/prependBlock" | "/api/block/appendBlock" => {
                let parent = body
                    .get("parentID")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let data = body.get("data").and_then(Value::as_str).unwrap_or("");
                if data.contains("NodeAttributeView") {
                    s.next_av_blk_seq += 1;
                    let av_blk = format!("blk_av_new_{}", s.next_av_blk_seq);
                    let marker = "data-av-id=\"";
                    let av_id = data
                        .find(marker)
                        .and_then(|start| {
                            let rest = &data[start + marker.len()..];
                            rest.find('"').map(|end| rest[..end].to_string())
                        })
                        .unwrap_or_default();
                    s.inserted_av_blocks
                        .push((req.path.clone(), parent, av_id, av_blk.clone()));
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "doOperations": [{
                                    "action": "insert",
                                    "id": av_blk,
                                    "data": data
                                }]
                            }]
                        }),
                    )
                } else {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "doOperations": [{
                                    "action": "insert",
                                    "id": "blk_appended_note_h5",
                                    "data": "<div data-node-id=\"blk_appended_note_h5\" data-type=\"NodeHeading\" data-subtype=\"h5\"></div>"
                                }]
                            }]
                        }),
                    )
                }
            }
            "/api/block/getChildBlocks" => {
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                if id == "doc_existing_crisis" {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{ "id": "blk_empty_p", "type": "p", "content": "" }]
                        }),
                    )
                } else {
                    // Simulate SiYuan returning camelCase `subType` and `#`-prefixed markdown content!
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": format!("blk_h5_{id}"),
                                "type": "h",
                                "subType": "h5",
                                "content": "##### 哲学反思中的明确表达"
                            }]
                        }),
                    )
                }
            }
            "/api/av/renderAttributeView" => {
                let av_id = body
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let create_if_not_exist = body
                    .get("createIfNotExist")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                s.rendered_avs.push((av_id, create_if_not_exist));
                MockResponse::json(
                    200,
                    &json!({ "code": 0, "msg": "", "data": { "viewID": "view_table_1" } }),
                )
            }
            "/api/attr/setBlockAttrs" => {
                let id = body
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let attrs = body.get("attrs").cloned().unwrap_or(Value::Null);
                s.set_attrs.push((id, attrs));
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
            }
            "/api/transactions" => {
                if let Some(op) = body
                    .get("transactions")
                    .and_then(Value::as_array)
                    .and_then(|t| t.first())
                    .and_then(|t| t.get("doOperations"))
                    .and_then(Value::as_array)
                    .and_then(|ops| ops.first())
                {
                    if op.get("action").and_then(Value::as_str) == Some("setAttrViewName") {
                        let id = op
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let name = op
                            .get("data")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        s.renamed_avs.push((id, name));
                    }
                }
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
            }
            "/api/attr/getBlockAttrs" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": {} }))
            }
            "/api/av/addAttributeViewBlocks" => {
                let av_id = body
                    .get("avID")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let av_blk = body
                    .get("blockID")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if av_id == "av_deleted_old" {
                    return MockResponse::json(
                        200,
                        &json!({ "code": -1, "msg": "attribute view not found", "data": null }),
                    );
                }
                let blk = body
                    .get("srcs")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|v| v.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                s.av_links.push((av_id, av_blk, blk));
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
            }
            _ => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null })),
        }
    })
    .await;

    configure_siyuan(&db, server_url.clone(), secret_token.to_string(), true)
        .await
        .expect("configure_siyuan");

    // 1. Ambiguous topic MUST NOT auto-create a book database before user picks a doc.
    let res_amb = send_card_to_siyuan(
        &db,
        "book_phil",
        "歧义测试",
        "正文内容。",
        "歧义哲学",
        None,
        None,
        false,
    )
    .await
    .expect("ambiguous send");
    assert_eq!(res_amb.status, "ambiguous");
    assert!(
        state.lock().unwrap().inserted_av_blocks.is_empty(),
        "ambiguous send must not create a book database"
    );

    // 2. First real send for a book without a database auto-creates 《大问题：简明哲学导论（第10版）》 DB and links the heading!
    let res_first = send_card_to_siyuan(
        &db,
        "book_phil",
        "哲学反思中的明确表达",
        "哲学首先是反思，明确表达是哲学的首要步骤。",
        "做哲学",
        None,
        None,
        false,
    )
    .await
    .expect("first send auto-creates book database");
    assert_eq!(res_first.status, "created");
    assert_eq!(res_first.database_linked, Some(true));
    let first_heading_id = res_first
        .block_id
        .clone()
        .expect("heading block ID resolved despite subType camelCase and # prefix");

    let created_av_id = {
        let s = state.lock().unwrap();
        assert!(
            s.created_docs
                .iter()
                .any(|(nb, path, _)| nb == "nb_general" && path == "/做哲学"),
            "topic doc created in 通识"
        );
        assert!(
            s.created_docs.iter().any(|(nb, path, _)| {
                nb == "nb_general" && path == "/《大问题：简明哲学导论（第10版）》"
            }),
            "book doc created in 通识"
        );
        assert_eq!(s.inserted_av_blocks.len(), 1);
        assert_eq!(s.inserted_av_blocks[0].0, "/api/block/prependBlock");
        let av_id = s.inserted_av_blocks[0].2.clone();
        let av_blk = s.inserted_av_blocks[0].3.clone();
        assert!(s.rendered_avs.iter().any(|(id, create)| id == &av_id && *create));
        assert!(s
            .set_attrs
            .iter()
            .any(|(id, attrs)| id == &av_blk && attrs["custom-sy-av-view"] == "view_table_1"));
        assert!(s
            .renamed_avs
            .iter()
            .any(|(id, name)| id == &av_id && name == "《大问题：简明哲学导论（第10版）》"));
        assert!(s
            .av_links
            .iter()
            .any(|(aid, ablk, bid)| aid == &av_id && ablk == &av_blk && bid == &first_heading_id));
        av_id
    };

    // Confirm binding persisted to SQLite.
    {
        let conn = db.conn.lock().unwrap();
        let binding_json: String = conn
            .query_row(
                "SELECT binding_json FROM siyuan_bindings WHERE book_id = 'book_phil'",
                [],
                |row| row.get(0),
            )
            .expect("persisted binding for book_phil");
        assert!(binding_json.contains(&created_av_id));
        assert!(binding_json.contains("《大问题：简明哲学导论（第10版）》"));
    }

    // 3. Second send for the same book reuses persisted binding and does NOT create a second database!
    let av_count_before = state.lock().unwrap().inserted_av_blocks.len();
    let res_second = send_card_to_siyuan(
        &db,
        "book_phil",
        "哲学反思中的明确表达",
        "第二条笔记。",
        "哲学方法",
        None,
        None,
        false,
    )
    .await
    .expect("second send reuses persisted binding");
    assert_eq!(res_second.database_linked, Some(true));
    assert_eq!(
        state.lock().unwrap().inserted_av_blocks.len(),
        av_count_before,
        "second send must reuse persisted book database binding"
    );

    // 4. Book with existing empty 《八次危机》 document reuses it without creating a duplicate book doc!
    let res_crisis = send_card_to_siyuan(
        &db,
        "book_crisis",
        "哲学反思中的明确表达",
        "危机传导机制。",
        "宏观危机",
        None,
        None,
        false,
    )
    .await
    .expect("reuse existing empty book doc");
    assert_eq!(res_crisis.database_linked, Some(true));
    {
        let s = state.lock().unwrap();
        assert!(
            !s.created_docs.iter().any(|(_, path, _)| path == "/《八次危机》"),
            "must reuse existing 《八次危机》 doc instead of creating a new one"
        );
        assert!(
            s.inserted_av_blocks
                .iter()
                .any(|(_, parent, _, _)| parent == "doc_existing_crisis"),
            "must insert AV block into existing 《八次危机》 doc"
        );
    }

    // 5. Book with stale/deleted saved binding recovers by recreating database and linking heading!
    let res_stale = send_card_to_siyuan(
        &db,
        "book_stale",
        "哲学反思中的明确表达",
        "有效论证的定义。",
        "形式逻辑",
        None,
        None,
        false,
    )
    .await
    .expect("stale binding recovery");
    assert_eq!(res_stale.database_linked, Some(true));
    {
        let conn = db.conn.lock().unwrap();
        let binding_json: String = conn
            .query_row(
                "SELECT binding_json FROM siyuan_bindings WHERE book_id = 'book_stale'",
                [],
                |row| row.get(0),
            )
            .expect("updated binding for book_stale");
        assert!(!binding_json.contains("av_deleted_old"));
        assert!(binding_json.contains("《逻辑学导论》"));
    }

    // 6. Copy auto-backfill with NO existing database keeps watching and auto-creates DB when pasted!
    let backfill_mgr = Arc::new(BackfillManager::new());
    let events: Arc<Mutex<Vec<SiYuanBackfillEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let saved_bindings: Arc<Mutex<Vec<SiYuanBookBinding>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_clone = Arc::clone(&events);
    let sb_clone = Arc::clone(&saved_bindings);
    let done_count = Arc::new(AtomicUsize::new(0));
    let dc = Arc::clone(&done_count);

    let started = backfill_mgr.start_watch_with_hooks(
        SiYuanConnection {
            server_url: server_url.clone(),
            token: secret_token.to_string(),
        },
        "book_backfill_new".to_string(),
        "形而上学导论".to_string(),
        None,
        "复制自动建库标题".to_string(),
        "这是一段粘贴到思源后自动建库的正文内容。".to_string(),
        "自由意志".to_string(),
        Duration::from_millis(25),
        Duration::from_secs(3),
        Arc::new(move |ev| {
            ev_clone.lock().unwrap().push(ev);
            dc.fetch_add(1, Ordering::SeqCst);
        }),
        None,
        Some(Arc::new(move |b: &SiYuanBookBinding| {
            sb_clone.lock().unwrap().push(b.clone());
        })),
    );
    assert!(started);

    for _ in 0..40 {
        if done_count.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    let backfill_events = events.lock().unwrap().clone();
    assert_eq!(backfill_events.len(), 1, "expected backfill matched event");
    assert_eq!(backfill_events[0].status, "matched");
    assert!(backfill_events[0].message.contains("已自动创建并关联"));
    assert_eq!(
        backfill_events[0].block_id.as_deref(),
        Some("blk_pasted_backfill_h5")
    );
    let saved = saved_bindings.lock().unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].av_name, "《形而上学导论》");
    assert!(state
        .lock()
        .unwrap()
        .av_links
        .iter()
        .any(|(av_id, _, blk_id)| av_id == &saved[0].av_id && blk_id == "blk_pasted_backfill_h5"));

    backfill_mgr.cancel_all();
    server_handle.abort();
}

#[test]
fn siyuan_backfill_start_watch_from_sync_thread_without_tokio_runtime() {
    assert!(
        tokio::runtime::Handle::try_current().is_err(),
        "regression guard: this test MUST run outside a Tokio runtime"
    );

    let av_links: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let av_links_srv = Arc::clone(&av_links);
    let saw_h6_query = Arc::new(AtomicUsize::new(0));
    let saw_h6_srv = Arc::clone(&saw_h6_query);

    let (server_url, server_handle) = tauri::async_runtime::block_on(start_mock_server(
        move |req| {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
            match req.path.as_str() {
                "/api/query/sql" => {
                    let stmt = body.get("stmt").and_then(Value::as_str).unwrap_or("");
                    if stmt.contains("WHERE type = 'av'") {
                        MockResponse::json(
                            200,
                            &json!({
                                "code": 0,
                                "msg": "",
                                "data": [{
                                    "id": "blk_av_sync",
                                    "box": "nb_sync",
                                    "root_id": "doc_book_sync",
                                    "hpath": "/《非异步线程回归测试》",
                                    "content": "《非异步线程回归测试》 表格",
                                    "markdown": "<div data-type=\"NodeAttributeView\" data-av-id=\"av_sync_1\"></div>",
                                    "updated": "20261130000000"
                                }]
                            }),
                        )
                    } else if stmt.contains("subtype IN ('h5', 'h6')")
                        && stmt.contains("content = '六级子要点标题'")
                        && stmt.contains("updated >=")
                    {
                        saw_h6_srv.fetch_add(1, Ordering::SeqCst);
                        MockResponse::json(
                            200,
                            &json!({
                                "code": 0,
                                "msg": "",
                                "data": [{
                                    "id": "blk_pasted_h6",
                                    "box": "nb_sync",
                                    "root_id": "doc_pasted_h6",
                                    "hpath": "/目标笔记",
                                    "ial": "{: id=\"blk_pasted_h6\"}",
                                    "created": "20991130000000",
                                    "updated": "20991130000000"
                                }]
                            }),
                        )
                    } else {
                        MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                    }
                }
                "/api/av/searchAttributeView" => MockResponse::json(
                    200,
                    &json!({
                        "code": 0,
                        "msg": "",
                        "data": {
                            "views": [{ "avID": "av_sync_1", "avName": "《非异步线程回归测试》" }]
                        }
                    }),
                ),
                "/api/attr/getBlockAttrs" => {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": {} }))
                }
                "/api/av/addAttributeViewBlocks" => {
                    let av_id = body
                        .get("avID")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let blk_id = body
                        .get("srcs")
                        .and_then(Value::as_array)
                        .and_then(|arr| arr.first())
                        .and_then(|s| s.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    av_links_srv.lock().unwrap().push((av_id, blk_id));
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
                }
                _ => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null })),
            }
        },
    ));

    let backfill_mgr = Arc::new(BackfillManager::new());
    let events: Arc<Mutex<Vec<SiYuanBackfillEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_clone = Arc::clone(&events);
    let done_count = Arc::new(AtomicUsize::new(0));
    let dc = Arc::clone(&done_count);

    // Must not panic even when invoked directly from a non-Tokio thread.
    let started = backfill_mgr.start_watch_with_callback(
        SiYuanConnection {
            server_url,
            token: "sync_thread_secret_token".to_string(),
        },
        "book_sync_thread".to_string(),
        "非异步线程回归测试".to_string(),
        None,
        "六级子要点标题".to_string(),
        "这是一段从非 Tokio 线程触发复制监听的正文内容。".to_string(),
        "测试主题".to_string(),
        Duration::from_millis(25),
        Duration::from_secs(3),
        Arc::new(move |ev| {
            ev_clone.lock().unwrap().push(ev);
            dc.fetch_add(1, Ordering::SeqCst);
        }),
    );
    assert!(started);

    for _ in 0..80 {
        if done_count.load(Ordering::SeqCst) > 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    let got = events.lock().unwrap().clone();
    assert_eq!(got.len(), 1, "expected matched backfill event on sync caller");
    assert_eq!(got[0].status, "matched");
    assert_eq!(got[0].block_id.as_deref(), Some("blk_pasted_h6"));
    assert!(saw_h6_query.load(Ordering::SeqCst) >= 1);
    assert!(av_links
        .lock()
        .unwrap()
        .iter()
        .any(|(av, blk)| av == "av_sync_1" && blk == "blk_pasted_h6"));

    // Allow `finish_job` immediately after `emit` to clear the active slot.
    for _ in 0..20 {
        if backfill_mgr.active_count() == 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(backfill_mgr.active_count(), 0);

    backfill_mgr.cancel_all();
    server_handle.abort();
}

#[test]
fn siyuan_backfill_tiered_backoff_and_defaults() {
    assert_eq!(DEFAULT_BACKFILL_TIMEOUT, Duration::from_secs(600));
    assert_eq!(DEFAULT_BACKFILL_POLL_INTERVAL, Duration::from_secs(2));
    assert_eq!(DEFAULT_CLIPBOARD_CHANGE_GRACE, Duration::from_secs(6));

    let base = DEFAULT_BACKFILL_POLL_INTERVAL;
    assert_eq!(
        compute_backfill_poll_interval(base, Duration::from_secs(0), false),
        Duration::from_secs(2)
    );
    assert_eq!(
        compute_backfill_poll_interval(base, Duration::from_secs(29), false),
        Duration::from_secs(2)
    );
    assert_eq!(
        compute_backfill_poll_interval(base, Duration::from_secs(30), false),
        Duration::from_secs(5)
    );
    assert_eq!(
        compute_backfill_poll_interval(base, Duration::from_secs(119), false),
        Duration::from_secs(5)
    );
    assert_eq!(
        compute_backfill_poll_interval(base, Duration::from_secs(120), false),
        Duration::from_secs(10)
    );
    // During clipboard-change grace window, always revert to fast polling for final checks.
    assert_eq!(
        compute_backfill_poll_interval(base, Duration::from_secs(300), true),
        Duration::from_secs(2)
    );
    // Sub-second intervals used in tests remain untouched.
    assert_eq!(
        compute_backfill_poll_interval(Duration::from_millis(25), Duration::from_secs(300), false),
        Duration::from_millis(25)
    );
}

#[tokio::test]
async fn siyuan_av_name_requires_req_id_and_auto_heals_unnamed_database() {
    let av_live_name: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let tx_req_ids: Arc<Mutex<Vec<i64>>> = Arc::new(Mutex::new(Vec::new()));
    let link_saw_name: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let name_srv = Arc::clone(&av_live_name);
    let req_ids_srv = Arc::clone(&tx_req_ids);
    let link_name_srv = Arc::clone(&link_saw_name);

    let (server_url, server_handle) = start_mock_server(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        match req.path.as_str() {
            "/api/query/sql" => {
                let stmt = body.get("stmt").and_then(Value::as_str).unwrap_or("");
                if stmt.contains("WHERE type = 'av'") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "blk_av_unnamed",
                                "box": "nb_sys",
                                "root_id": "doc_sys_book",
                                "hpath": "/《系统之美》",
                                "content": "表格 主键 单选",
                                "markdown": "<div data-type=\"NodeAttributeView\" data-av-id=\"av_unnamed_1\"></div>",
                                "updated": "20261130003315"
                            }]
                        }),
                    )
                } else if stmt.contains("content = '系统构成三要素'") && stmt.contains("updated >=") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "blk_pasted_sys",
                                "box": "nb_sys",
                                "root_id": "doc_sys_note",
                                "hpath": "/系统",
                                "ial": "{: id=\"blk_pasted_sys\"}",
                                "created": "20991130003423",
                                "updated": "20991130003423"
                            }]
                        }),
                    )
                } else {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                }
            }
            "/api/av/searchAttributeView" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "results": [{ "avID": "av_unnamed_1", "avName": "" }]
                    }
                }),
            ),
            "/api/av/getAttributeView" => {
                let current_name = name_srv.lock().unwrap().clone();
                MockResponse::json(
                    200,
                    &json!({
                        "code": 0,
                        "msg": "",
                        "data": {
                            "av": { "id": "av_unnamed_1", "name": current_name }
                        }
                    }),
                )
            }
            "/api/transactions" => {
                // Mirror SiYuan 3.8.11 `decodePerformTransactions`: numeric `reqId` is required!
                let Some(req_id) = body.get("reqId").and_then(Value::as_i64) else {
                    return MockResponse::json(
                        200,
                        &json!({ "code": -1, "msg": "Field [reqId] must be a Number", "data": null }),
                    );
                };
                req_ids_srv.lock().unwrap().push(req_id);
                if let Some(op) = body
                    .get("transactions")
                    .and_then(Value::as_array)
                    .and_then(|t| t.first())
                    .and_then(|t| t.get("doOperations"))
                    .and_then(Value::as_array)
                    .and_then(|ops| ops.first())
                {
                    if op.get("action").and_then(Value::as_str) == Some("setAttrViewName") {
                        if let Some(new_name) = op.get("data").and_then(Value::as_str) {
                            *name_srv.lock().unwrap() = new_name.to_string();
                        }
                    }
                }
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
            }
            "/api/attr/getBlockAttrs" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": {} }))
            }
            "/api/av/addAttributeViewBlocks" => {
                // Capture what AV name SiYuan sees on disk at the moment of binding!
                *link_name_srv.lock().unwrap() = Some(name_srv.lock().unwrap().clone());
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
            }
            _ => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null })),
        }
    })
    .await;

    let backfill_mgr = Arc::new(BackfillManager::new());
    let events: Arc<Mutex<Vec<SiYuanBackfillEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_clone = Arc::clone(&events);
    let done_count = Arc::new(AtomicUsize::new(0));
    let dc = Arc::clone(&done_count);

    let started = backfill_mgr.start_watch_with_callback(
        SiYuanConnection {
            server_url,
            token: "test_token_av_name".to_string(),
        },
        "book_sys".to_string(),
        "系统之美".to_string(),
        None,
        "系统构成三要素".to_string(),
        "系统由要素、连接和功能或目标三种要件构成。".to_string(),
        "系统".to_string(),
        Duration::from_millis(20),
        Duration::from_secs(3),
        Arc::new(move |ev| {
            ev_clone.lock().unwrap().push(ev);
            dc.fetch_add(1, Ordering::SeqCst);
        }),
    );
    assert!(started);

    for _ in 0..80 {
        if done_count.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let got = events.lock().unwrap().clone();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].status, "matched");
    assert_eq!(
        *av_live_name.lock().unwrap(),
        "《系统之美》",
        "unnamed book database must be auto-healed via setAttrViewName"
    );
    assert_eq!(
        link_saw_name.lock().unwrap().as_deref(),
        Some("《系统之美》"),
        "database name must already be saved BEFORE addAttributeViewBlocks runs"
    );
    assert!(
        !tx_req_ids.lock().unwrap().is_empty(),
        "setAttrViewName must send numeric reqId"
    );

    backfill_mgr.cancel_all();
    server_handle.abort();
}

#[tokio::test]
async fn siyuan_backfill_cancels_after_clipboard_change_grace_and_catches_last_second_paste() {
    let clipboard_seq = Arc::new(AtomicUsize::new(100));
    let paste_ready = Arc::new(AtomicUsize::new(0));
    let paste_ready_srv = Arc::clone(&paste_ready);

    let (server_url, server_handle) = start_mock_server(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        match req.path.as_str() {
            "/api/query/sql" => {
                let stmt = body.get("stmt").and_then(Value::as_str).unwrap_or("");
                if stmt.contains("WHERE type = 'av'") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "blk_av_clip",
                                "box": "nb_clip",
                                "root_id": "doc_clip",
                                "hpath": "/《剪贴板测试》",
                                "content": "《剪贴板测试》 表格",
                                "markdown": "<div data-type=\"NodeAttributeView\" data-av-id=\"av_clip_1\"></div>",
                                "updated": "20261130000000"
                            }]
                        }),
                    )
                } else if stmt.contains("content = '宽限期补查标题'")
                    && stmt.contains("updated >=")
                    && paste_ready_srv.load(Ordering::SeqCst) > 0
                {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "blk_pasted_in_grace",
                                "box": "nb_clip",
                                "root_id": "doc_note_clip",
                                "hpath": "/笔记",
                                "ial": "{: id=\"blk_pasted_in_grace\"}",
                                "created": "20991130000000",
                                "updated": "20991130000000"
                            }]
                        }),
                    )
                } else {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                }
            }
            "/api/av/searchAttributeView" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "results": [{ "avID": "av_clip_1", "avName": "《剪贴板测试》" }]
                    }
                }),
            ),
            "/api/av/getAttributeView" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": { "av": { "id": "av_clip_1", "name": "《剪贴板测试》" } }
                }),
            ),
            "/api/attr/getBlockAttrs" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": {} }))
            }
            "/api/av/addAttributeViewBlocks" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
            }
            _ => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null })),
        }
    })
    .await;

    let backfill_mgr = Arc::new(BackfillManager::new());

    // Case 1: Clipboard changes and nothing is pasted -> cancels quietly after grace window,
    // well before the 60s timeout.
    let events_1: Arc<Mutex<Vec<SiYuanBackfillEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev1 = Arc::clone(&events_1);
    let seq_reader_1 = Arc::clone(&clipboard_seq);
    assert!(backfill_mgr.start_watch_with_options(
        SiYuanConnection {
            server_url: server_url.clone(),
            token: "tok_clip".to_string(),
        },
        "book_clip".to_string(),
        "剪贴板测试".to_string(),
        None,
        "永远不会粘贴的标题".to_string(),
        "复制后用户又复制了别的东西，没有粘贴进思源。".to_string(),
        "主题".to_string(),
        Duration::from_millis(20),
        Duration::from_secs(60),
        Arc::new(move |ev| ev1.lock().unwrap().push(ev)),
        None,
        None,
        Some(Arc::new(move || Some(seq_reader_1.load(Ordering::SeqCst) as u32))),
        Duration::from_millis(90),
    ));

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(backfill_mgr.active_count(), 1, "still active before clipboard changes");
    clipboard_seq.store(101, Ordering::SeqCst);

    for _ in 0..40 {
        if backfill_mgr.active_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(
        backfill_mgr.active_count(),
        0,
        "watcher must cancel quietly once clipboard-change grace elapses"
    );
    assert!(
        events_1.lock().unwrap().is_empty(),
        "clipboard-change cancellation must be silent without error toast"
    );

    // Case 2: Clipboard changes right before SiYuan indexes the paste -> still catches it
    // during the grace window!
    let events_2: Arc<Mutex<Vec<SiYuanBackfillEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = Arc::clone(&events_2);
    let seq_reader_2 = Arc::clone(&clipboard_seq);
    assert!(backfill_mgr.start_watch_with_options(
        SiYuanConnection {
            server_url,
            token: "tok_clip".to_string(),
        },
        "book_clip".to_string(),
        "剪贴板测试".to_string(),
        None,
        "宽限期补查标题".to_string(),
        "刚刚粘贴完就复制了新内容，应在宽限期内补查命中。".to_string(),
        "主题".to_string(),
        Duration::from_millis(20),
        Duration::from_secs(60),
        Arc::new(move |ev| ev2.lock().unwrap().push(ev)),
        None,
        None,
        Some(Arc::new(move || Some(seq_reader_2.load(Ordering::SeqCst) as u32))),
        Duration::from_millis(300),
    ));

    tokio::time::sleep(Duration::from_millis(40)).await;
    clipboard_seq.store(102, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(40)).await;
    paste_ready.store(1, Ordering::SeqCst);

    for _ in 0..40 {
        if !events_2.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let got2 = events_2.lock().unwrap().clone();
    assert_eq!(got2.len(), 1, "paste arriving during grace window must match");
    assert_eq!(got2[0].status, "matched");
    assert_eq!(got2[0].block_id.as_deref(), Some("blk_pasted_in_grace"));

    backfill_mgr.cancel_all();
    server_handle.abort();
}

#[tokio::test]
async fn siyuan_image_upload_inline_replacement_copy_fallback_and_snippet_skip() {
    use crate::epub::tests::build_illustrated_epub_bytes;
    use crate::sync::siyuan::{
        configure_siyuan, extract_distinctive_body_snippet, prepare_card_markdown_for_copy,
        send_card_to_siyuan, strip_folio_epub_images_for_plain_copy,
    };

    // 1. Distinctive body snippet skips standalone image lines and inline image syntax
    let body_with_figs = [
        "![图 1 存量流量图](folio-epub://OEBPS/images/fig1.png)",
        "",
        "在存量—流量图中，存量用方框表示，流量用带箭头水管表示。",
        "",
        "![图 2 云朵边界](folio-epub://OEBPS/images/fig2.png)",
        "",
        "云朵图案概略代表流量的来源与去处。",
    ]
    .join("\n");
    assert_eq!(
        extract_distinctive_body_snippet(&body_with_figs),
        "在存量—流量图中，存量用方框表示，流量用带箭头水"
    );
    assert!(!strip_folio_epub_images_for_plain_copy(&body_with_figs).contains("folio-epub://"));

    // 2. Seed DB with illustrated EPUB stored under data_dir
    let (_dir, db) = open_test_db("siyuan_figures");
    let epub_dir = db.data_dir.join("books");
    std::fs::create_dir_all(&epub_dir).unwrap();
    std::fs::write(epub_dir.join("sys.epub"), build_illustrated_epub_bytes()).unwrap();
    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('book_fig_sy', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '系统之美', 'books/sys.epub', ?1, ?1)",
            params![&now],
        )
        .unwrap();
    }

    #[derive(Default)]
    struct UploadMockState {
        uploaded_filenames: Vec<String>,
        created_markdown: Option<String>,
        offline: bool,
    }
    let mock_state = Arc::new(Mutex::new(UploadMockState::default()));
    let st_ref = Arc::clone(&mock_state);
    let token = "sy_fig_token_456";
    let expected_auth = format!("Token {token}");

    let (server_url, server_handle) = start_mock_server(move |req| {
        if req.headers.get("authorization").map(String::as_str) != Some(expected_auth.as_str()) {
            return MockResponse::new(401, "Unauthorized", b"unauthorized".to_vec());
        }
        let mut s = st_ref.lock().unwrap();
        if s.offline {
            return MockResponse::new(503, "Service Unavailable", b"offline".to_vec());
        }
        if req.path == "/api/asset/upload" {
            let ct = req.headers.get("content-type").cloned().unwrap_or_default();
            assert!(
                ct.starts_with("multipart/form-data; boundary="),
                "expected multipart/form-data header, got {ct}"
            );
            let raw_str = String::from_utf8_lossy(&req.body);
            assert!(raw_str.contains("name=\"assetsDirPath\""));
            assert!(raw_str.contains("/assets/"));
            assert!(raw_str.contains("name=\"file[]\"; filename=\""));
            let fname = raw_str
                .split("filename=\"")
                .nth(1)
                .and_then(|rest| rest.split('"').next())
                .unwrap_or("unknown.png")
                .to_string();
            s.uploaded_filenames.push(fname.clone());
            return MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "errFiles": [],
                        "succMap": { fname.clone(): format!("assets/sy-{fname}") }
                    }
                }),
            );
        }

        let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        match req.path.as_str() {
            "/api/system/version" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": "3.1.0" }))
            }
            "/api/notebook/lsNotebooks" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": { "notebooks": [{ "id": "nb_1", "name": "通识", "closed": false }] }
                }),
            ),
            "/api/av/searchAttributeView" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": { "views": [] } }))
            }
            "/api/query/sql" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
            }
            "/api/filetree/createDocWithMd" => {
                let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                if !path.contains('《') {
                    s.created_markdown = body
                        .get("markdown")
                        .and_then(Value::as_str)
                        .map(String::from);
                }
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": "20261130120000-docfig1" }))
            }
            "/api/block/getChildBlocks" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": [{ "id": "20261130120000-h5fig01", "type": "h", "subType": "h5", "content": "存量流量图示" }]
                }),
            ),
            "/api/block/prependBlock" | "/api/block/appendBlock" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": [{ "doOperations": [{ "action": "insert", "id": "20261130120000-avb0001", "data": "<div></div>" }] }]
                }),
            ),
            "/api/av/renderAttributeView" => MockResponse::json(
                200,
                &json!({ "code": 0, "msg": "", "data": { "viewID": "20261130120000-vw00001" } }),
            ),
            _ => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null })),
        }
    })
    .await;

    let cfg = configure_siyuan(&db, server_url, token.to_string(), false)
        .await
        .expect("configure siyuan");
    assert!(cfg.connected);

    // 3. send_card_to_siyuan uploads deduplicated images and preserves inline paragraph interleaving
    let send_body = format!("{body_with_figs}\n\n![同图复引](folio-epub://OEBPS/images/fig1.png)");
    let send_res = send_card_to_siyuan(
        &db,
        "book_fig_sy",
        "存量流量图示",
        &send_body,
        "系统思考",
        Some(5),
        None,
        false,
    )
    .await
    .expect("send card with figures");
    assert_eq!(send_res.status, "created");

    {
        let s = mock_state.lock().unwrap();
        assert_eq!(s.uploaded_filenames, vec!["fig1.png", "fig2.png"]);
        let md = s.created_markdown.as_deref().unwrap_or("");
        assert!(!md.contains("folio-epub://"));
        assert!(md.contains("![图 1 存量流量图](assets/sy-fig1.png)"));
        assert!(md.contains("![图 2 云朵边界](assets/sy-fig2.png)"));
        assert!(md.contains("![同图复引](assets/sy-fig1.png)"));
        assert!(md.find("assets/sy-fig1.png").unwrap() < md.find("存量用方框表示").unwrap());
        assert!(md.find("存量用方框表示").unwrap() < md.find("assets/sy-fig2.png").unwrap());
        assert!(md.find("assets/sy-fig2.png").unwrap() < md.find("云朵图案").unwrap());
    }

    // 4. prepare_card_markdown_for_copy uploads when online
    let prepared_online = prepare_card_markdown_for_copy(
        &db,
        "book_fig_sy",
        "存量流量图示",
        &body_with_figs,
        5,
    )
    .await
    .expect("prepare card markdown online");
    assert_eq!(prepared_online.uploaded_assets, 2);
    assert!(prepared_online.markdown.contains("![图 1 存量流量图](assets/sy-fig1.png)"));
    assert!(prepared_online.markdown.contains("![图 2 云朵边界](assets/sy-fig2.png)"));
    assert!(!prepared_online.markdown.contains("folio-epub://"));

    // 5. prepare_card_markdown_for_copy degrades cleanly when SiYuan is unreachable
    mock_state.lock().unwrap().offline = true;
    let prepared_offline = prepare_card_markdown_for_copy(
        &db,
        "book_fig_sy",
        "存量流量图示",
        &body_with_figs,
        5,
    )
    .await
    .expect("prepare card markdown offline fallback");
    assert_eq!(prepared_offline.uploaded_assets, 0);
    assert!(!prepared_offline.markdown.contains("folio-epub://"));
    assert!(prepared_offline.markdown.contains("存量用方框表示"));
    assert!(prepared_offline.markdown.contains("云朵图案概略代表"));

    server_handle.abort();
}

#[tokio::test]
async fn siyuan_send_h6_card_created_appended_duplicate_and_figures() {
    use crate::epub::tests::build_illustrated_epub_bytes;

    let (_dir, db) = open_test_db("siyuan_h6_send");
    let epub_dir = db.data_dir.join("books");
    std::fs::create_dir_all(&epub_dir).unwrap();
    std::fs::write(epub_dir.join("sys.epub"), build_illustrated_epub_bytes()).unwrap();
    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, file_hash, title, epub_path, created_at, updated_at)
             VALUES ('book_h6', 'cccccccccccccccccccccccccccccccc', '系统之美', 'books/sys.epub', ?1, ?1)",
            params![&now],
        )
        .unwrap();
    }

    #[derive(Default)]
    struct H6MockState {
        created_docs: Vec<(String, String)>, // (path, markdown)
        appended: Vec<(String, String)>,     // (parent_id, markdown)
        av_links: Vec<(String, String)>,     // (av_id, block_id)
        saw_dup_h5_h6_query: usize,
        saw_resolve_h6_sql: usize,
    }

    let state = Arc::new(Mutex::new(H6MockState::default()));
    let state_ref = Arc::clone(&state);
    let token = "sy_h6_secret_token";
    let expected_auth = format!("Token {token}");

    let (server_url, server_handle) = start_mock_server(move |req| {
        if req.headers.get("authorization").map(String::as_str) != Some(expected_auth.as_str()) {
            return MockResponse::new(401, "Unauthorized", b"unauthorized".to_vec());
        }
        let mut s = state_ref.lock().unwrap();
        if req.path == "/api/asset/upload" {
            return MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "errFiles": [],
                        "succMap": { "fig1.png": "assets/sy-h6-fig1.png" }
                    }
                }),
            );
        }

        let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        match req.path.as_str() {
            "/api/system/version" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": "3.1.0" }))
            }
            "/api/notebook/lsNotebooks" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": { "notebooks": [{ "id": "nb_1", "name": "通识", "closed": false }] }
                }),
            ),
            "/api/av/searchAttributeView" => MockResponse::json(
                200,
                &json!({
                    "code": 0,
                    "msg": "",
                    "data": {
                        "views": [{ "avID": "av_sys_1", "avName": "《系统之美》", "blockID": "blk_av_sys" }]
                    }
                }),
            ),
            "/api/query/sql" => {
                let stmt = body.get("stmt").and_then(Value::as_str).unwrap_or("");
                if stmt.contains("WHERE type = 'av'") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "blk_av_sys",
                                "box": "nb_1",
                                "root_id": "doc_book_sys",
                                "hpath": "/《系统之美》",
                                "content": "《系统之美》 表格",
                                "markdown": "<div data-av-id=\"av_sys_1\"></div>",
                                "updated": "20261201010000"
                            }]
                        }),
                    )
                } else if stmt.contains("WHERE type = 'd'") && stmt.contains("存量") {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{
                                "id": "doc_stock",
                                "box": "nb_1",
                                "hpath": "/存量",
                                "content": "存量",
                                "alias": "",
                                "updated": "20261201010000"
                            }]
                        }),
                    )
                } else if stmt.contains("root_id = 'doc_stock'")
                    && stmt.contains("subtype IN ('h5', 'h6')")
                {
                    s.saw_dup_h5_h6_query += 1;
                    if stmt.contains("已存在的六级子要点") {
                        MockResponse::json(
                            200,
                            &json!({
                                "code": 0,
                                "msg": "",
                                "data": [{ "id": "blk_dup_h6", "ial": "{: id=\"blk_dup_h6\"}" }]
                            }),
                        )
                    } else {
                        MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                    }
                } else if stmt.contains("root_id = 'doc_new_h6_sql'")
                    && stmt.contains("subtype = 'h6'")
                {
                    s.saw_resolve_h6_sql += 1;
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [{ "id": "blk_created_h6_sql" }]
                        }),
                    )
                } else {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                }
            }
            "/api/filetree/createDocWithMd" => {
                let path = body
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let md = body
                    .get("markdown")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                s.created_docs.push((path.clone(), md));
                let id = if path.contains("新建插图主题") {
                    "doc_new_h6_sql"
                } else {
                    "doc_new_h6"
                };
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": id }))
            }
            "/api/block/appendBlock" => {
                let parent = body
                    .get("parentID")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let md = body
                    .get("data")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                s.appended.push((parent, md));
                MockResponse::json(
                    200,
                    &json!({
                        "code": 0,
                        "msg": "",
                        "data": [{
                            "doOperations": [{
                                "action": "insert",
                                "id": "blk_appended_h6",
                                "data": "<div data-node-id=\"blk_appended_h6\" data-subtype=\"h6\"></div>"
                            }]
                        }]
                    }),
                )
            }
            "/api/block/getChildBlocks" => {
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                if id == "doc_new_h6" {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [
                                { "id": "blk_created_h5_other", "type": "h", "subType": "h5", "content": "其他五级标题" },
                                { "id": "blk_created_h6", "type": "h", "subType": "h6", "content": "###### 顺应存量变化速度的决策准则" }
                            ]
                        }),
                    )
                } else if id == "doc_stock" {
                    MockResponse::json(
                        200,
                        &json!({
                            "code": 0,
                            "msg": "",
                            "data": [
                                { "id": "blk_dup_h6", "type": "h", "subType": "h6", "content": "已存在的六级子要点" },
                                { "id": "blk_dup_h6_p", "type": "p", "content": "准确把握存量的变化速度，要求决策者不违背客观规律强求速成。" }
                            ]
                        }),
                    )
                } else {
                    MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": [] }))
                }
            }
            "/api/attr/getBlockAttrs" => {
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": {} }))
            }
            "/api/av/addAttributeViewBlocks" => {
                let av_id = body
                    .get("avID")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let blk = body
                    .get("srcs")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|v| v.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                s.av_links.push((av_id, blk));
                MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null }))
            }
            _ => MockResponse::json(200, &json!({ "code": 0, "msg": "", "data": null })),
        }
    })
    .await;

    configure_siyuan(&db, server_url, token.to_string(), false)
        .await
        .expect("configure siyuan");

    // 1. Append H6 card to existing topic doc `存量`
    let res_append = send_card_to_siyuan(
        &db,
        "book_h6",
        "顺应存量变化速度的决策准则",
        "准确把握存量的变化速度，要求决策者不违背客观规律强求速成。",
        "存量",
        Some(6),
        None,
        false,
    )
    .await
    .expect("append h6 card");
    assert_eq!(res_append.status, "appended");
    assert_eq!(res_append.block_id.as_deref(), Some("blk_appended_h6"));
    assert_eq!(res_append.database_linked, Some(true));

    // 2. Duplicate detection matches existing H6 card inside `存量`
    let appended_before = state.lock().unwrap().appended.len();
    let res_dup = send_card_to_siyuan(
        &db,
        "book_h6",
        "已存在的六级子要点",
        "准确把握存量的变化速度，要求决策者不违背客观规律强求速成。",
        "存量",
        Some(6),
        None,
        false,
    )
    .await
    .expect("duplicate h6 card");
    assert_eq!(res_dup.status, "duplicate");
    assert_eq!(res_dup.block_id.as_deref(), Some("blk_dup_h6"));
    assert_eq!(state.lock().unwrap().appended.len(), appended_before);

    // 3. Create new topic doc with H6 card (resolved via getChildBlocks subType = h6)
    let res_created = send_card_to_siyuan(
        &db,
        "book_h6",
        "顺应存量变化速度的决策准则",
        "准确把握存量的变化速度，不强求速成。",
        "全新存量主题",
        Some(6),
        None,
        false,
    )
    .await
    .expect("create h6 doc");
    assert_eq!(res_created.status, "created");
    assert_eq!(res_created.block_id.as_deref(), Some("blk_created_h6"));
    assert_eq!(res_created.database_linked, Some(true));

    // 4. Create new topic doc with H6 card containing EPUB figure (resolved via SQL subtype = 'h6')
    let fig_body =
        "![存量图](folio-epub://OEBPS/images/fig1.png)\n\n借助系统既有内在动量顺势实现目标。";
    let res_fig = send_card_to_siyuan(
        &db,
        "book_h6",
        "带图六级子要点",
        fig_body,
        "新建插图主题",
        Some(6),
        None,
        false,
    )
    .await
    .expect("create h6 doc with figure");
    assert_eq!(res_fig.status, "created");
    assert_eq!(res_fig.block_id.as_deref(), Some("blk_created_h6_sql"));
    assert_eq!(res_fig.database_linked, Some(true));

    // 5. Append H6 card containing EPUB figure to existing doc `存量`
    let res_fig_append = send_card_to_siyuan(
        &db,
        "book_h6",
        "追加带图六级子要点",
        fig_body,
        "存量",
        Some(6),
        None,
        false,
    )
    .await
    .expect("append h6 doc with figure");
    assert_eq!(res_fig_append.status, "appended");
    assert_eq!(res_fig_append.block_id.as_deref(), Some("blk_appended_h6"));
    assert_eq!(res_fig_append.database_linked, Some(true));

    {
        let s = state.lock().unwrap();
        assert_eq!(s.appended.len(), 2);
        assert!(
            s.appended[0].1.starts_with("###### 顺应存量变化速度的决策准则\n\n"),
            "appended markdown must use H6 heading, got: {}",
            s.appended[0].1
        );
        assert!(
            s.appended[1].1.starts_with("###### 追加带图六级子要点\n\n"),
            "appended figure markdown must keep H6 heading, got: {}",
            s.appended[1].1
        );
        assert!(s.appended[1].1.contains("![存量图](assets/sy-h6-fig1.png)"));
        assert_eq!(s.created_docs.len(), 2);
        assert!(
            s.created_docs[0].1.starts_with("###### 顺应存量变化速度的决策准则\n\n"),
            "created markdown must use H6 heading, got: {}",
            s.created_docs[0].1
        );
        assert!(
            s.created_docs[1].1.starts_with("###### 带图六级子要点\n\n"),
            "created figure markdown must keep H6 heading, got: {}",
            s.created_docs[1].1
        );
        assert!(s.created_docs[1].1.contains("![存量图](assets/sy-h6-fig1.png)"));
        assert!(s.saw_dup_h5_h6_query >= 2);
        assert_eq!(s.saw_resolve_h6_sql, 1);
        assert!(s.av_links.iter().any(|(_, b)| b == "blk_appended_h6"));
        assert!(s.av_links.iter().any(|(_, b)| b == "blk_created_h6"));
        assert!(s.av_links.iter().any(|(_, b)| b == "blk_created_h6_sql"));
    }

    server_handle.abort();
}

// =============================================================================
// 11. Universal S3 (Qiniu Kodo) Signing, Traffic Optimization & Multi-Book Sync
// =============================================================================

#[test]
fn s3_sigv4_matches_aws_official_vector_and_validates_inputs() {
    use crate::sync::s3::{
        aws_uri_encode, is_folio_immutable_object_filename, normalize_etag,
        parse_s3_list_objects_v2_xml, sign_s3_v4, validate_s3_bucket, validate_s3_endpoint,
        validate_s3_prefix, validate_s3_region,
    };

    // Official AWS S3 SigV4 GET Object test vector:
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
    let dt = chrono::DateTime::parse_from_rfc3339("2013-05-24T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let sig = sign_s3_v4(
        "GET",
        "/test.txt",
        &[],
        "examplebucket.s3.amazonaws.com",
        &[("Range", "bytes=0-9")],
        b"",
        "AKIAIOSFODNN7EXAMPLE",
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "us-east-1",
        dt,
    );
    assert_eq!(
        sig.payload_sha256,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sig.authorization,
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );

    // RFC 3986 Chinese & space encoding (uppercase hex, %20 for space)
    assert_eq!(aws_uri_encode("AI阅读 卡片/test", true), "AI%E9%98%85%E8%AF%BB%20%E5%8D%A1%E7%89%87%2Ftest");
    assert_eq!(aws_uri_encode("AI阅读 卡片/test", false), "AI%E9%98%85%E8%AF%BB%20%E5%8D%A1%E7%89%87/test");

    // ETag normalization
    assert_eq!(normalize_etag("abc123").as_deref(), Some("\"abc123\""));
    assert_eq!(normalize_etag(" \"abc123\" ").as_deref(), Some("\"abc123\""));
    assert_eq!(normalize_etag("W/\"weak\"").as_deref(), Some("W/\"weak\""));
    assert_eq!(normalize_etag("   "), None);

    // Input validators
    assert!(validate_s3_endpoint("https://s3.cn-east-1.qiniucs.com/", true).is_ok());
    assert!(validate_s3_endpoint("http://127.0.0.1:9000", true).is_ok());
    assert!(validate_s3_endpoint("http://s3.cn-east-1.qiniucs.com", true).is_err());
    assert!(validate_s3_endpoint("https://cloudcode-pa.googleapis.com", true).is_err());
    assert_eq!(validate_s3_region(" CN-EAST-1 ").unwrap(), "cn-east-1");
    assert!(validate_s3_region("cn_east_1").is_err());
    assert_eq!(validate_s3_bucket("folio-books-01").unwrap(), "folio-books-01");
    assert!(validate_s3_bucket("../bad").is_err());
    assert_eq!(validate_s3_prefix("  ").unwrap(), "folio-sync");
    assert_eq!(validate_s3_prefix("/my/folio/").unwrap(), "my/folio");
    assert!(validate_s3_prefix("a/../b").is_err());

    // Orphan GC filename guardrail
    let md5_part = "0123456789abcdef0123456789abcdef";
    let sha_part = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert!(is_folio_immutable_object_filename(&format!("book-{md5_part}-{sha_part}.epub")));
    assert!(is_folio_immutable_object_filename(&format!("cards-{md5_part}-{sha_part}.json")));
    assert!(is_folio_immutable_object_filename(&format!("desktop-chats-{md5_part}-{sha_part}.json")));
    assert!(!is_folio_immutable_object_filename("library-v2.json"));
    assert!(!is_folio_immutable_object_filename("folio-ext-v1.json"));
    assert!(!is_folio_immutable_object_filename("progress-phone.json"));
    assert!(!is_folio_immutable_object_filename("user-notes.txt"));

    // ListObjectsV2 XML parser with pagination & ETag
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
    <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      <IsTruncated>true</IsTruncated>
      <NextContinuationToken>tok-page-2</NextContinuationToken>
      <Contents>
        <Key>folio-sync/progress/progress-phone-01.json</Key>
        <ETag>&quot;etag-1&quot;</ETag>
        <Size>512</Size>
      </Contents>
      <Contents>
        <Key>folio-sync/progress/nested/ignored.json</Key>
        <ETag>&quot;etag-nested&quot;</ETag>
        <Size>128</Size>
      </Contents>
    </ListBucketResult>"#;
    let page = parse_s3_list_objects_v2_xml(xml, "folio-sync/progress/");
    assert!(page.is_truncated);
    assert_eq!(page.next_continuation_token.as_deref(), Some("tok-page-2"));
    assert_eq!(page.objects.len(), 1);
    assert_eq!(page.objects[0].name, "progress-phone-01.json");
    assert_eq!(page.objects[0].etag.as_deref(), Some("\"etag-1\""));
    assert_eq!(page.objects[0].size, Some(512));
}

#[tokio::test]
async fn s3_full_sync_optimizes_etags_head_skip_orphan_gc_and_two_book_concurrency() {
    use crate::sync::mobile::{
        compute_s3_account_scope, configure_mobile_sync_s3, run_mobile_sync_with_s3_client,
        MobileSyncConfigureInput, MOBILE_S3_SECRET_KEY_SECRET,
    };
    use crate::sync::s3::S3Client;

    let (_dir, db) = open_test_db("s3_full_sync");
    let sync = SyncBridgeState::new();

    // Seed two books in desktop SQLite: Book A (read on desktop) and Book B (read on phone)
    let epub_a = b"PK\x03\x04epub-book-a-content-for-s3-test";
    let epub_b = b"PK\x03\x04epub-book-b-content-for-s3-test";
    let hash_a = md5_hex(epub_a);
    let hash_b = md5_hex(epub_b);
    let epub_a_path = db.data_dir.join("book-a.epub");
    let epub_b_path = db.data_dir.join("book-b.epub");
    std::fs::write(&epub_a_path, epub_a).unwrap();
    std::fs::write(&epub_b_path, epub_b).unwrap();

    let now_rfc = Utc::now().to_rfc3339();
    let now_ms = Utc::now().timestamp_millis();
    {
        let conn = db.conn.lock().unwrap();
        for (id, hash, title, path, progress) in [
            ("book-a", &hash_a, "思考快与慢", &epub_a_path, 0.42f64),
            ("book-b", &hash_b, "穷查理宝典", &epub_b_path, 0.10f64),
        ] {
            conn.execute(
                "INSERT INTO books (id, file_hash, title, author, publisher, language, epub_path,
                    group_name, completed, last_view, reading_progress, created_at, updated_at)
                 VALUES (?1, ?2, ?3, '作者', '', 'zh', ?4, '', 0, 'summary', ?5, ?6, ?6)",
                params![id, hash, title, path.to_string_lossy().to_string(), progress, now_rfc],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chapters (id, book_id, spine_index, spine_href, title, depth, from_toc, block_count)
                 VALUES (?1, ?2, 0, 'ch1.xhtml', '第一章', 0, 1, 1)",
                params![format!("{id}-ch1"), id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO source_blocks (id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index, occurrence, xpath, text_quote, text_hash)
                 VALUES (?1, ?2, ?3, ?4, 0, '第一章', '第一章', 'ch1.xhtml', 0, 0, 0, '/p[1]', '测试原文', 'th1')",
                params![format!("{id}-src1"), id, hash, format!("{id}-ch1")],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO summary_items (book_id, chapter_id, item_id, task_id, sort_order, level,
                    topic_label, title, body, parent_item_id, source_ids_json, related_ids_json, citations_json, updated_at)
                 VALUES (?1, ?2, ?3, '', 0, 5, '主题', '卡片标题', '初始卡片内容', NULL, ?4, '[]', '[]', ?5)",
                params![
                    id,
                    format!("{id}-ch1"),
                    format!("{id}-card1"),
                    format!("[\"{id}-src1\"]"),
                    now_rfc
                ],
            )
            .unwrap();
        }
    }

    // In-memory S3 mock server supporting SigV4 header presence, ListObjectsV2, HEAD, GET+If-None-Match, PUT, DELETE
    #[derive(Default)]
    struct MockS3State {
        objects: HashMap<String, (Vec<u8>, String)>,
        get_counts: HashMap<String, usize>,
        put_counts: HashMap<String, usize>,
        head_counts: HashMap<String, usize>,
        deleted_keys: Vec<String>,
        expected_ak: String,
    }

    let s3_state = Arc::new(Mutex::new(MockS3State {
        expected_ak: "QINIU-AK-TEST".to_string(),
        ..Default::default()
    }));

    // Pre-seed phone progress & state for Book B + an unrelated user file that GC must preserve
    let phone_progress = ProgressDocument {
        version: 1,
        positions: BTreeMap::from([(
            format!("{hash_b}:original"),
            ProgressPosition {
                version: 1,
                book_hash: hash_b.clone(),
                kind: "original".to_string(),
                event_id: "phone-prog-b-1".to_string(),
                updated_at: now_ms + 1_000,
                offset: 0.77,
                chapter_id: None,
                anchor: None,
                chapter_index: Some(0),
                text: Some(String::new()),
                block_index: Some(0),
            },
        )]),
    };
    let phone_state = MobileDeviceStateDocV1 {
        version: 1,
        device_id: "mobile-phone-01".to_string(),
        highlights: BTreeMap::from([(
            "hl-phone-b".to_string(),
            SharedHighlightRecord {
                id: "hl-phone-b".to_string(),
                book_hash: hash_b.clone(),
                chapter_id: "book-b-ch1".to_string(),
                cfi_range: "epubcfi(/6/2!/4/2/1:0,/4/2/1:4)".to_string(),
                source_id: Some("book-b-src1".to_string()),
                quote: "手机在另一本书上的划线".to_string(),
                color: "sage".to_string(),
                created_at: now_rfc.clone(),
                updated_at: now_ms + 1_000,
                deleted: None,
            },
        )]),
        book_meta: BTreeMap::new(),
        siyuan_bindings: BTreeMap::new(),
    };
    {
        let mut st = s3_state.lock().unwrap();
        let pp_bytes = serde_json::to_vec(&phone_progress).unwrap();
        let ps_bytes = serde_json::to_vec(&phone_state).unwrap();
        st.objects.insert(
            "folio-sync/progress/progress-mobile-phone-01.json".to_string(),
            (pp_bytes, "\"etag-phone-prog-1\"".to_string()),
        );
        st.objects.insert(
            "folio-sync/state/state-mobile-phone-01.json".to_string(),
            (ps_bytes, "\"etag-phone-state-1\"".to_string()),
        );
        st.objects.insert(
            "folio-sync/keep-unrelated-user-note.txt".to_string(),
            (b"keep".to_vec(), "\"etag-keep\"".to_string()),
        );
    }

    let state_for_srv = Arc::clone(&s3_state);
    let (origin, server_handle) = start_mock_server(move |req| {
        let mut st = state_for_srv.lock().unwrap();
        let auth = req.headers.get("authorization").cloned().unwrap_or_default();
        if !auth.starts_with(&format!("AWS4-HMAC-SHA256 Credential={}/", st.expected_ak)) {
            return MockResponse::new(403, "Forbidden", b"AccessDenied".to_vec());
        }
        let (path_only, query_str) = match req.path.split_once('?') {
            Some((p, q)) => (p, q),
            None => (req.path.as_str(), ""),
        };
        let Some(after_bucket) = path_only.strip_prefix("/my-qiniu-bucket") else {
            return MockResponse::new(404, "Not Found", b"NoSuchBucket".to_vec());
        };
        let key = after_bucket.trim_start_matches('/').to_string();

        match req.method.as_str() {
            "GET" if query_str.contains("list-type=2") => {
                let mut prefix = String::new();
                for pair in query_str.split('&') {
                    if let Some((k, v)) = pair.split_once('=') {
                        if k == "prefix" {
                            prefix = crate::sync::webdav::percent_decode_utf8(v).unwrap_or_default();
                        }
                    }
                }
                let mut xml = String::from("<ListBucketResult><IsTruncated>false</IsTruncated>");
                for (k, (bytes, etag)) in &st.objects {
                    if k.starts_with(&prefix) {
                        let rest = &k[prefix.len()..];
                        if !rest.contains('/') {
                            let esc_etag = etag.replace('"', "&quot;");
                            xml.push_str(&format!(
                                "<Contents><Key>{k}</Key><ETag>{esc_etag}</ETag><Size>{}</Size></Contents>",
                                bytes.len()
                            ));
                        }
                    }
                }
                xml.push_str("</ListBucketResult>");
                MockResponse::new(200, "OK", xml.into_bytes())
            }
            "HEAD" => {
                *st.head_counts.entry(key.clone()).or_insert(0) += 1;
                if let Some((bytes, etag)) = st.objects.get(&key) {
                    MockResponse {
                        status: 200,
                        reason: "OK",
                        headers: vec![
                            ("ETag".to_string(), etag.clone()),
                            ("Content-Length".to_string(), bytes.len().to_string()),
                        ],
                        body: Vec::new(),
                    }
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            "GET" => {
                *st.get_counts.entry(key.clone()).or_insert(0) += 1;
                if let Some((bytes, etag)) = st.objects.get(&key) {
                    if req.headers.get("if-none-match").map(String::as_str) == Some(etag.as_str()) {
                        return MockResponse {
                            status: 304,
                            reason: "Not Modified",
                            headers: vec![("ETag".to_string(), etag.clone())],
                            body: Vec::new(),
                        };
                    }
                    MockResponse {
                        status: 200,
                        reason: "OK",
                        headers: vec![
                            ("ETag".to_string(), etag.clone()),
                            ("Content-Type".to_string(), "application/json".to_string()),
                        ],
                        body: bytes.clone(),
                    }
                } else {
                    MockResponse::new(404, "Not Found", Vec::new())
                }
            }
            "PUT" => {
                *st.put_counts.entry(key.clone()).or_insert(0) += 1;
                let etag = format!("\"{}\"", md5_hex(&req.body));
                st.objects.insert(key, (req.body, etag.clone()));
                MockResponse {
                    status: 200,
                    reason: "OK",
                    headers: vec![("ETag".to_string(), etag)],
                    body: Vec::new(),
                }
            }
            "DELETE" => {
                st.deleted_keys.push(key.clone());
                st.objects.remove(&key);
                MockResponse::new(204, "No Content", Vec::new())
            }
            _ => MockResponse::new(405, "Method Not Allowed", Vec::new()),
        }
    })
    .await;

    // 1. Configure S3 via DPAPI and verify secret is never persisted in plaintext SQLite
    let sk_secret = "QINIU-SUPER-SECRET-KEY-999";
    let cfg_res = configure_mobile_sync_s3(
        &db,
        &sync,
        MobileSyncConfigureInput {
            provider: "s3".into(),
            username: String::new(),
            password: None,
            enabled: true,
            s3_endpoint: origin.clone(),
            s3_region: "cn-east-1".into(),
            s3_bucket: "my-qiniu-bucket".into(),
            s3_prefix: "folio-sync".into(),
            s3_access_key_id: "QINIU-AK-TEST".into(),
            s3_secret_access_key: Some(sk_secret.into()),
        },
        |_| {},
    )
    .await
    .expect("S3 configure should connect");
    assert!(cfg_res.connected);
    assert!(has_dpapi_secret(&db.data_dir, MOBILE_S3_SECRET_KEY_SECRET));
    let view = get_mobile_sync_config(&db).unwrap();
    assert_eq!(view.provider, "s3");
    assert!(view.has_s3_secret_key);
    assert_eq!(view.s3_bucket, "my-qiniu-bucket");
    {
        let conn = db.conn.lock().unwrap();
        let raw_cfg: String = conn
            .query_row(
                "SELECT value_json FROM app_settings WHERE key = 'mobile_sync_config'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!raw_cfg.contains(sk_secret), "S3 secret key must never appear in SQLite");
    }

    // 2. Round 1 sync: uploads both books, merges Book B progress & highlight from phone without disturbing Book A
    let client = S3Client::new(
        &origin,
        "cn-east-1",
        "my-qiniu-bucket",
        "folio-sync",
        "QINIU-AK-TEST",
        sk_secret,
    )
    .unwrap();
    let scope = compute_s3_account_scope(
        &origin,
        "cn-east-1",
        "my-qiniu-bucket",
        "folio-sync",
        "QINIU-AK-TEST",
    );
    let st1 = run_mobile_sync_with_s3_client(&db, &sync, &client, &scope, sk_secret, None, |_| {})
        .await
        .expect("S3 round 1 sync");
    assert_eq!(st1.phase, "synced");
    assert_eq!(st1.books, 2);

    // Verify Book A kept desktop progress (0.42) while Book B adopted phone progress (0.77) & phone highlight!
    {
        let conn = db.conn.lock().unwrap();
        let prog_a: f64 = conn
            .query_row("SELECT reading_progress FROM books WHERE id = 'book-a'", [], |r| r.get(0))
            .unwrap();
        let prog_b: f64 = conn
            .query_row("SELECT reading_progress FROM books WHERE id = 'book-b'", [], |r| r.get(0))
            .unwrap();
        let hl_count_b: i64 = conn
            .query_row("SELECT COUNT(*) FROM highlights WHERE id = 'hl-phone-b'", [], |r| r.get(0))
            .unwrap();
        assert!((prog_a - 0.42).abs() < 1e-6);
        assert!((prog_b - 0.77).abs() < 1e-6);
        assert_eq!(hl_count_b, 1);
    }

    // Record old cards file for Book A before round 2
    let old_cards_a_key: String = {
        let st = s3_state.lock().unwrap();
        st.objects
            .keys()
            .find(|k| k.starts_with(&format!("folio-sync/cards-{hash_a}-")))
            .cloned()
            .expect("cards file for book A uploaded")
    };

    // 3. Round 2 idle sync: ETag unchanged -> ZERO GET requests for phone progress/state AND zero GET for own progress!
    let gets_before_idle: usize = s3_state.lock().unwrap().get_counts.values().sum();
    let puts_before_idle: usize = s3_state.lock().unwrap().put_counts.values().sum();
    let st2 = run_mobile_sync_with_s3_client(&db, &sync, &client, &scope, sk_secret, None, |_| {})
        .await
        .expect("S3 round 2 idle sync");
    assert_eq!(st2.phase, "synced");
    let gets_after_idle: usize = s3_state.lock().unwrap().get_counts.values().sum();
    let puts_after_idle: usize = s3_state.lock().unwrap().put_counts.values().sum();
    assert_eq!(
        gets_after_idle, gets_before_idle,
        "Idle sync must skip downloading unchanged peer progress/state files via ETag"
    );
    assert_eq!(puts_after_idle, puts_before_idle, "Idle sync must upload zero files");

    // 4. Round 3: Edit Book A card -> uploads new cards snapshot and GC automatically deletes old orphan cards file
    //    while preserving unrelated files!
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "UPDATE summary_items SET body = '更新后的卡片正文 v2' WHERE item_id = 'book-a-card1'",
            [],
        )
        .unwrap();
    }
    let st3 = run_mobile_sync_with_s3_client(&db, &sync, &client, &scope, sk_secret, None, |_| {})
        .await
        .expect("S3 round 3 card edit & orphan GC");
    assert_eq!(st3.phase, "synced");
    {
        let st = s3_state.lock().unwrap();
        assert!(
            !st.objects.contains_key(&old_cards_a_key),
            "Orphaned old cards snapshot must be deleted by GC: {old_cards_a_key}"
        );
        assert!(
            st.objects.contains_key("folio-sync/keep-unrelated-user-note.txt"),
            "Unrelated non-Folio files must NEVER be deleted by GC"
        );
        assert!(st.objects.contains_key("folio-sync/library-v2.json"));
        assert!(st.objects.contains_key("folio-sync/folio-ext-v1.json"));
    }

    // 5. Round 4: Clear persisted `objects` cache (simulating interrupted sync or fresh DB state)
    //    -> HEAD detects existing immutable objects on S3 and avoids re-uploading EPUBs!
    {
        let conn = db.conn.lock().unwrap();
        let raw_state: String = conn
            .query_row(
                "SELECT value_json FROM app_settings WHERE key = 'mobile_sync_state'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let mut parsed: serde_json::Value = serde_json::from_str(&raw_state).unwrap();
        parsed["objects"] = json!({});
        conn.execute(
            "UPDATE app_settings SET value_json = ?1 WHERE key = 'mobile_sync_state'",
            params![serde_json::to_string(&parsed).unwrap()],
        )
        .unwrap();
    }
    let epub_puts_before: usize = s3_state
        .lock()
        .unwrap()
        .put_counts
        .iter()
        .filter(|(k, _)| k.ends_with(".epub"))
        .map(|(_, v)| *v)
        .sum();
    let st4 = run_mobile_sync_with_s3_client(&db, &sync, &client, &scope, sk_secret, None, |_| {})
        .await
        .expect("S3 round 4 HEAD existence skip");
    assert_eq!(st4.phase, "synced");
    let epub_puts_after: usize = s3_state
        .lock()
        .unwrap()
        .put_counts
        .iter()
        .filter(|(k, _)| k.ends_with(".epub"))
        .map(|(_, v)| *v)
        .sum();
    assert_eq!(
        epub_puts_after, epub_puts_before,
        "HEAD existence check must skip re-uploading already-present immutable EPUBs"
    );

    server_handle.abort();
}

#[tokio::test]
async fn auto_sync_window_focus_respects_cooldown_and_fires_after_expiry() {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let auth_paused = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let log: Arc<Mutex<Vec<AutoSyncReason>>> = Arc::new(Mutex::new(Vec::new()));
    let log_ref = Arc::clone(&log);

    let timings = AutoSyncTimings {
        startup_delay: Duration::from_millis(20),
        debounce_delay: Duration::from_millis(60),
        periodic_interval: Duration::from_secs(60),
        busy_retry_delay: Duration::from_millis(20),
    };

    let handle = tokio::spawn(async move {
        run_auto_sync_loop(rx, auth_paused, timings, move |reason| {
            let l = Arc::clone(&log_ref);
            async move {
                l.lock().unwrap().push(reason);
                AutoSyncOutcome::RanOk
            }
        })
        .await;
    });

    // Wait for startup sync to finish
    tokio::time::sleep(Duration::from_millis(45)).await;
    // Focus immediately inside 60ms cooldown -> must be suppressed
    tx.send(AutoSyncSignal::WindowFocus).unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let focus_count_in_cooldown = log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| **r == AutoSyncReason::WindowFocus)
        .count();
    assert_eq!(focus_count_in_cooldown, 0);

    // Wait past cooldown, then focus -> must trigger WindowFocus sync
    tokio::time::sleep(Duration::from_millis(65)).await;
    tx.send(AutoSyncSignal::WindowFocus).unwrap();
    tokio::time::sleep(Duration::from_millis(25)).await;
    let focus_count_after = log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| **r == AutoSyncReason::WindowFocus)
        .count();
    assert_eq!(focus_count_after, 1);

    tx.send(AutoSyncSignal::Shutdown).unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(1), handle).await;
}
