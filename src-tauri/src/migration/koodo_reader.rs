use crate::contracts::{ExternalSource, SourceBlock, SummaryCitation, SummaryReadingAnchor};
use crate::migration::detect::{resolve_ai_reader_workspace, scan_leveldb_json_map};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// RAII cleanup guard ensuring isolated temporary copies of Koodo `books.db` are always removed.
struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create(prefix: &str) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建只读迁移临时目录失败: {e}"))?;
        Ok(Self { path: dir })
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[derive(Debug, Clone)]
pub struct KoodoBookRow {
    pub key: String,
    pub name: String,
    pub author: String,
    pub md5: String,
    pub cover: String,
    pub format: String,
    pub publisher: String,
    pub path: String,
}

#[derive(Debug, Clone)]
pub struct KoodoSummaryItemRaw {
    pub id: String,
    pub title: String,
    pub body: String,
    pub level: u8,
    pub topic_label: String,
    pub parent_item_id: Option<String>,
    pub source_ids: Vec<String>,
    pub related_item_ids: Vec<String>,
    pub citations: Vec<SummaryCitation>,
}

#[derive(Debug, Clone)]
pub struct KoodoCommittedChapter {
    pub chapter_id: String,
    pub task_id: String,
    pub updated_at: String,
    pub items: Vec<KoodoSummaryItemRaw>,
}

#[derive(Debug, Clone)]
pub struct KoodoChatMessageRaw {
    pub id: String,
    pub role: String,
    pub content: String,
    pub source_ids: Vec<String>,
    pub external_sources: Vec<ExternalSource>,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct KoodoCardChatRaw {
    pub id: String,
    pub scope: String,
    pub title: String,
    pub chapter_id: Option<String>,
    pub card_item_id: Option<String>,
    pub provider: String,
    pub model_id: String,
    pub reasoning_effort: String,
    pub external_session_id: Option<String>,
    pub context_json: String,
    pub created_at: String,
    pub updated_at: String,
    pub messages: Vec<KoodoChatMessageRaw>,
}

#[derive(Debug, Clone)]
pub struct KoodoTocEntryRaw {
    pub title: String,
    pub depth: i64,
    pub chapter_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct KoodoBookAiData {
    pub book_hash: String,
    pub indexed_at: Option<String>,
    pub updated_at: String,
    pub source_blocks: Vec<SourceBlock>,
    pub toc_entries: Vec<KoodoTocEntryRaw>,
    pub committed_chapters: Vec<KoodoCommittedChapter>,
    pub card_chats: Vec<KoodoCardChatRaw>,
    pub siyuan_binding: Option<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct KoodoAuxiliaryMeta {
    pub deleted_keys: HashSet<String>,
    pub progress_by_key: HashMap<String, KoodoReadingProgress>,
    pub siyuan_bindings_by_key: HashMap<String, Value>,
    pub last_view_by_key: HashMap<String, String>,
}

#[derive(Debug, Clone, Default)]
pub struct KoodoReadingProgress {
    pub percentage: f64,
    pub epub_cfi: Option<String>,
    pub summary_anchor: Option<SummaryReadingAnchor>,
}

/// Read Koodo `config/config.json` and optional auxiliary files strictly read-only.
/// Only inspects Chromium LevelDB under `%APPDATA%` when `scan_appdata_leveldb` is true
/// (i.e. auto-detected library rather than an explicit custom path).
pub fn read_koodo_auxiliary_meta(
    library: &Path,
    scan_appdata_leveldb: bool,
) -> KoodoAuxiliaryMeta {
    let mut meta = KoodoAuxiliaryMeta::default();

    let config_path = library.join("config").join("config.json");
    if let Ok(raw) = std::fs::read_to_string(&config_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            // deletedBooks
            if let Some(deleted_val) = val.get("deletedBooks") {
                match deleted_val {
                    Value::String(s) => {
                        if let Ok(arr) = serde_json::from_str::<Vec<String>>(s) {
                            meta.deleted_keys.extend(arr);
                        }
                    }
                    Value::Array(arr) => {
                        for item in arr {
                            if let Some(k) = item.as_str() {
                                meta.deleted_keys.insert(k.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }

            // recordLocation (JSON string or object keyed by bookKey)
            if let Some(rec_val) = val.get("recordLocation") {
                let parsed_obj = match rec_val {
                    Value::String(s) => serde_json::from_str::<Value>(s).ok(),
                    Value::Object(_) => Some(rec_val.clone()),
                    _ => None,
                };
                if let Some(Value::Object(map)) = parsed_obj {
                    for (book_key, loc) in map {
                        let pct = loc
                            .get("percentage")
                            .and_then(|v| {
                                v.as_f64()
                                    .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
                            })
                            .unwrap_or(0.0);
                        let normalized_pct = if pct > 1.0 && pct <= 100.0 {
                            (pct / 100.0).clamp(0.0, 1.0)
                        } else if pct.is_finite() {
                            pct.clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        let cfi = loc
                            .get("cfi")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        meta.progress_by_key.insert(
                            book_key,
                            KoodoReadingProgress {
                                percentage: normalized_pct,
                                epub_cfi: cfi,
                                summary_anchor: None,
                            },
                        );
                    }
                }
            }

            // Optional SiYuan bindings embedded in config.json
            if let Some(bindings_val) = val.get("ai-reader-siyuan-book-bindings-v1") {
                let parsed = match bindings_val {
                    Value::String(s) => serde_json::from_str::<Value>(s).ok(),
                    Value::Object(_) => Some(bindings_val.clone()),
                    _ => None,
                };
                if let Some(Value::Object(map)) = parsed {
                    for (book_key, binding) in map {
                        if is_valid_siyuan_binding(&binding) {
                            meta.siyuan_bindings_by_key.insert(book_key, binding);
                        }
                    }
                }
            }
        }
    }

    // Optional reading-view-memory.json in config/
    let view_mem_path = library.join("config").join("reading-view-memory.json");
    if let Ok(raw) = std::fs::read_to_string(&view_mem_path) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
            for (k, v) in map {
                let view_str = v
                    .as_str()
                    .or_else(|| v.get("view").and_then(|x| x.as_str()));
                if let Some(vs) = view_str {
                    let mapped = match vs {
                        "summary" => "summary",
                        "reader" | "epub" => "epub",
                        _ => continue,
                    };
                    meta.last_view_by_key.insert(k, mapped.to_string());
                }
            }
        }
    }

    // Check adjacent profile Local Storage/leveldb if library lives under <profile>/uploads/data
    if let Some(profile_dir) = library.parent().and_then(|p| p.parent()) {
        let local_leveldb = profile_dir.join("Local Storage").join("leveldb");
        if local_leveldb.is_dir() {
            let found = scan_leveldb_json_map(&local_leveldb, "ai-reader-siyuan-book-bindings-v1");
            for (book_key, binding) in found {
                if is_valid_siyuan_binding(&binding) {
                    meta.siyuan_bindings_by_key
                        .entry(book_key)
                        .or_insert(binding);
                }
            }
        }
    }

    // Optional read-only Chromium LevelDB lookup for SiYuan bindings if auto-detected
    if scan_appdata_leveldb {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let appdata_path = PathBuf::from(appdata);
            for profile_name in ["Koodo AI Reader", "koodo-reader"] {
                let leveldb_dir = appdata_path
                    .join(profile_name)
                    .join("Local Storage")
                    .join("leveldb");
                if leveldb_dir.is_dir() {
                    let found =
                        scan_leveldb_json_map(&leveldb_dir, "ai-reader-siyuan-book-bindings-v1");
                    for (book_key, binding) in found {
                        if is_valid_siyuan_binding(&binding) {
                            meta.siyuan_bindings_by_key
                                .entry(book_key)
                                .or_insert(binding);
                        }
                    }
                }
            }
        }
    }

    meta
}

fn is_valid_siyuan_binding(val: &Value) -> bool {
    val.get("avID")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        && val
            .get("avBlockID")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
}

/// Strictly read-only inspection of Koodo `config/books.db`.
/// ALWAYS copies `books.db` (+ optional `-wal` / `-shm`) into a unique isolated temp directory
/// BEFORE opening SQLite with `SQLITE_OPEN_READ_ONLY`, and always cleans up the temp copy afterwards.
pub fn read_koodo_epub_books_readonly(
    library: &Path,
    deleted_keys: &HashSet<String>,
) -> Result<Vec<KoodoBookRow>, String> {
    let source_db = library.join("config").join("books.db");
    if !source_db.is_file() {
        return Err(format!(
            "未找到 Koodo 书库数据库: {}",
            source_db.display()
        ));
    }

    let mut last_error: Option<String> = None;

    for _attempt in 0..2 {
        let guard = TempDirGuard::create("folio-koodo-migrate")?;
        let copy_db = guard.path.join("books.db");

        // Copy main DB and WAL/SHM sidecars if present; never touch original files
        if let Err(e) = std::fs::copy(&source_db, &copy_db) {
            last_error = Some(format!("复制 Koodo books.db 临时副本失败: {e}"));
            continue;
        }
        for suffix in ["-wal", "-shm"] {
            let src_sidecar = PathBuf::from(format!("{}{suffix}", source_db.display()));
            if src_sidecar.is_file() {
                let dst_sidecar = PathBuf::from(format!("{}{suffix}", copy_db.display()));
                let _ = std::fs::copy(&src_sidecar, &dst_sidecar);
            }
        }

        let read_res = (|| -> Result<Vec<KoodoBookRow>, String> {
            let conn = Connection::open_with_flags(
                &copy_db,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| format!("只读打开 Koodo books.db 副本失败: {e}"))?;

            // Discover available columns dynamically for cross-version resilience
            let mut col_set: HashSet<String> = HashSet::new();
            {
                let mut pragma = conn
                    .prepare("PRAGMA table_info(books)")
                    .map_err(|e| format!("读取 Koodo books 表结构失败: {e}"))?;
                let cols = pragma
                    .query_map([], |row| row.get::<_, String>(1))
                    .map_err(|e| format!("查询 Koodo books 列信息失败: {e}"))?;
                for c in cols.flatten() {
                    col_set.insert(c.to_ascii_lowercase());
                }
            }
            if !col_set.contains("key") {
                return Err("Koodo books.db 缺少 books 表或 key 列".into());
            }

            let col_expr = |name: &str| -> String {
                if col_set.contains(name) {
                    format!("COALESCE(CAST(\"{name}\" AS TEXT), '')")
                } else {
                    "''".to_string()
                }
            };

            let sql = format!(
                "SELECT {}, {}, {}, {}, {}, {}, {}, {} FROM books",
                col_expr("key"),
                col_expr("name"),
                col_expr("author"),
                col_expr("md5"),
                col_expr("cover"),
                col_expr("format"),
                col_expr("publisher"),
                col_expr("path"),
            );

            let mut stmt = conn
                .prepare(&sql)
                .map_err(|e| format!("查询 Koodo 书籍列表失败: {e}"))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(KoodoBookRow {
                        key: row.get(0)?,
                        name: row.get(1)?,
                        author: row.get(2)?,
                        md5: row.get(3)?,
                        cover: row.get(4)?,
                        format: row.get(5)?,
                        publisher: row.get(6)?,
                        path: row.get(7)?,
                    })
                })
                .map_err(|e| format!("读取 Koodo 书籍记录失败: {e}"))?;

            let mut books = Vec::new();
            for row_res in rows {
                let row = row_res.map_err(|e| format!("解析 Koodo 书籍记录失败: {e}"))?;
                if row.key.trim().is_empty() {
                    continue;
                }
                if deleted_keys.contains(&row.key) {
                    continue;
                }
                if !row.format.trim().eq_ignore_ascii_case("EPUB") {
                    continue;
                }
                books.push(row);
            }
            Ok(books)
        })();

        // TempDirGuard drops here, deleting the entire isolated copy directory
        drop(guard);

        match read_res {
            Ok(books) => return Ok(books),
            Err(e) => last_error = Some(e),
        }
    }

    Err(last_error.unwrap_or_else(|| "无法只读解析 Koodo books.db".to_string()))
}

/// Locate the EPUB file on disk for a Koodo book (read-only).
pub fn locate_koodo_epub_path(library: &Path, book: &KoodoBookRow) -> Option<PathBuf> {
    let standard = library.join("book").join(format!("{}.epub", book.key));
    if standard.is_file() {
        return Some(standard);
    }
    let standard_no_ext = library.join("book").join(&book.key);
    if standard_no_ext.is_file() {
        return Some(standard_no_ext);
    }
    if !book.path.trim().is_empty() {
        let p = PathBuf::from(book.path.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Locate an existing cover file in Koodo's `cover/` directory if present.
pub fn locate_koodo_cover_file(library: &Path, book_key: &str) -> Option<PathBuf> {
    let cover_dir = library.join("cover");
    for ext in ["jpg", "jpeg", "png", "webp", "gif"] {
        let candidate = cover_dir.join(format!("{book_key}.{ext}"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Read Koodo `config/ai-reader/<book-workspace>` data strictly read-only.
pub fn read_koodo_book_ai_data(
    library: &Path,
    book: &KoodoBookRow,
    folio_book_id: &str,
) -> Option<KoodoBookAiData> {
    let workspace = resolve_ai_reader_workspace(library, &book.key);
    if !workspace.is_dir() {
        return None;
    }

    let state_file = workspace.join("state.json");
    let state_val: Value = std::fs::read_to_string(&state_file)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or(Value::Null);

    let book_hash = state_val
        .get("bookHash")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| book.md5.clone());

    let indexed_at = state_val
        .get("indexedAt")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);

    let updated_at = state_val
        .get("updatedAt")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());

    // Read source.jsonl first, falling back to state.json.sourceBlocks (same as storage.ts)
    let source_file = workspace.join("source.jsonl");
    let mut source_blocks: Vec<SourceBlock> = Vec::new();
    if source_file.is_file() {
        if let Ok(raw_lines) = std::fs::read_to_string(&source_file) {
            for line in raw_lines.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                    if let Some(sb) = parse_koodo_source_block(&v, folio_book_id, &book_hash) {
                        source_blocks.push(sb);
                    }
                }
            }
        }
    }
    if source_blocks.is_empty() {
        if let Some(arr) = state_val.get("sourceBlocks").and_then(|v| v.as_array()) {
            for v in arr {
                if let Some(sb) = parse_koodo_source_block(v, folio_book_id, &book_hash) {
                    source_blocks.push(sb);
                }
            }
        }
    }

    let mut toc_entries = Vec::new();
    if let Some(arr) = state_val.get("summaryToc").and_then(|v| v.as_array()) {
        for entry in arr {
            let title = entry
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let depth = entry.get("depth").and_then(|v| v.as_i64()).unwrap_or(0);
            let chapter_id = entry
                .get("chapterId")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            if !title.is_empty() {
                toc_entries.push(KoodoTocEntryRaw {
                    title,
                    depth,
                    chapter_id,
                });
            }
        }
    }

    let committed_chapters =
        extract_committed_chapters(&state_val, &book_hash, &updated_at);

    let mut card_chats = read_card_chats(&workspace, &source_blocks);

    // Also migrate legacy whole-book chat messages from state.json if present
    if let Some(arr) = state_val.get("chatMessages").and_then(|v| v.as_array()) {
        let msgs: Vec<KoodoChatMessageRaw> = arr
            .iter()
            .enumerate()
            .filter_map(|(idx, v)| parse_koodo_chat_message(v, idx, &updated_at))
            .collect();
        if !msgs.is_empty() {
            let provider = if state_val
                .get("agyChatSessionId")
                .and_then(|v| v.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false)
            {
                "antigravity"
            } else {
                "codex"
            };
            let ext_id = if provider == "antigravity" {
                state_val
                    .get("agyChatSessionId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            } else {
                state_val
                    .get("chatThreadId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            };
            let model_id = state_val
                .pointer("/codex/modelId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let reasoning_effort = state_val
                .pointer("/codex/reasoningEffort")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let created_at = msgs
                .first()
                .map(|m| m.created_at.clone())
                .unwrap_or_else(|| updated_at.clone());
            card_chats.push(KoodoCardChatRaw {
                id: format!("chat_koodo_book_{}", crate::migration::detect::book_key_hash(&book.key)),
                scope: "book".to_string(),
                title: format!("{} · 全书对话", book.name),
                chapter_id: None,
                card_item_id: None,
                provider: provider.to_string(),
                model_id,
                reasoning_effort,
                external_session_id: ext_id,
                context_json: "{}".to_string(),
                created_at,
                updated_at: updated_at.clone(),
                messages: msgs,
            });
        }
    }

    // Optional workspace-local siyuan-binding.json or state.siyuanBinding
    let siyuan_binding = state_val
        .get("siyuanBinding")
        .filter(|v| is_valid_siyuan_binding(v))
        .cloned()
        .or_else(|| {
            let f = workspace.join("siyuan-binding.json");
            std::fs::read_to_string(&f)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .filter(|v| is_valid_siyuan_binding(v))
        });

    Some(KoodoBookAiData {
        book_hash,
        indexed_at,
        updated_at,
        source_blocks,
        toc_entries,
        committed_chapters,
        card_chats,
        siyuan_binding,
    })
}

fn parse_koodo_source_block(
    v: &Value,
    folio_book_id: &str,
    fallback_hash: &str,
) -> Option<SourceBlock> {
    let id = v.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let chapter_index = v.get("chapterIndex").and_then(|x| x.as_i64()).unwrap_or(0);
    let chapter_id = v
        .get("logicalChapterId")
        .and_then(|x| x.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("spine_{chapter_index}"));
    let chapter_title = v
        .get("chapterTitle")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let logical_chapter_title = v
        .get("logicalChapterTitle")
        .and_then(|x| x.as_str())
        .unwrap_or(&chapter_title)
        .to_string();
    let text_quote = v
        .get("textQuote")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let text_hash = v
        .get("textHash")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| crate::epub::compute_sha256_hex(&text_quote));
    let book_hash = v
        .get("bookHash")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_hash)
        .to_string();

    Some(SourceBlock {
        id,
        book_id: folio_book_id.to_string(),
        book_hash,
        chapter_id,
        chapter_index,
        chapter_title,
        logical_chapter_title,
        spine_href: v
            .get("spineHref")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        block_index: v.get("blockIndex").and_then(|x| x.as_i64()).unwrap_or(0),
        sentence_index: v.get("sentenceIndex").and_then(|x| x.as_i64()).unwrap_or(0),
        occurrence: v.get("occurrence").and_then(|x| x.as_i64()).unwrap_or(0),
        xpath: v
            .get("xpath")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        text_quote,
        text_hash,
        cfi_start: v
            .get("cfiStart")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        cfi_end: v
            .get("cfiEnd")
            .and_then(|x| x.as_str())
            .map(str::to_string),
    })
}

/// Extract committed chapter summaries matching Koodo `mobileExport.ts` commit semantics:
/// latest ready non-bookMerge batch for each chapter wins; empty ready commit clears stale items.
fn extract_committed_chapters(
    state_val: &Value,
    book_hash: &str,
    fallback_updated_at: &str,
) -> Vec<KoodoCommittedChapter> {
    let mut chapter_order: Vec<String> = Vec::new();
    let mut committed: HashMap<String, KoodoCommittedChapter> = HashMap::new();
    let mut has_committed_task_chapter = false;

    if let Some(tasks) = state_val.get("summaryTasks").and_then(|v| v.as_array()) {
        for task in tasks {
            let status = task.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if status == "outdated" {
                continue;
            }
            let task_hash = task.get("bookHash").and_then(|v| v.as_str()).unwrap_or("");
            if !book_hash.is_empty() && !task_hash.is_empty() && task_hash != book_hash {
                continue;
            }
            let task_id = task
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("task_migrated")
                .to_string();
            let task_updated = task
                .get("updatedAt")
                .or_else(|| task.get("createdAt"))
                .and_then(|v| v.as_str())
                .unwrap_or(fallback_updated_at)
                .to_string();

            let Some(chapter_ids) = task.get("chapterIds").and_then(|v| v.as_array()) else {
                continue;
            };
            let Some(batches) = task.get("batches").and_then(|v| v.as_array()) else {
                continue;
            };

            for ch_val in chapter_ids {
                let Some(chapter_id) = ch_val.as_str() else {
                    continue;
                };
                let matching: Vec<&Value> = batches
                    .iter()
                    .filter(|b| {
                        b.get("chapterId").and_then(|v| v.as_str()) == Some(chapter_id)
                            && b.get("kind").and_then(|v| v.as_str()) != Some("bookMerge")
                    })
                    .collect();
                let Some(final_batch) = matching.last() else {
                    continue;
                };
                if final_batch.get("status").and_then(|v| v.as_str()) != Some("ready") {
                    continue;
                }
                has_committed_task_chapter = true;
                let items: Vec<KoodoSummaryItemRaw> = final_batch
                    .get("items")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(parse_koodo_summary_item).collect())
                    .unwrap_or_default();

                if items.is_empty() {
                    committed.remove(chapter_id);
                    continue;
                }
                if !chapter_order.iter().any(|c| c == chapter_id) {
                    chapter_order.push(chapter_id.to_string());
                }
                committed.insert(
                    chapter_id.to_string(),
                    KoodoCommittedChapter {
                        chapter_id: chapter_id.to_string(),
                        task_id: task_id.clone(),
                        updated_at: task_updated.clone(),
                        items,
                    },
                );
            }
        }
    }

    if committed.is_empty() && !has_committed_task_chapter {
        if let Some(summary) = state_val.get("summary") {
            if summary.get("status").and_then(|v| v.as_str()) == Some("ready") {
                let items: Vec<KoodoSummaryItemRaw> = summary
                    .get("items")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(parse_koodo_summary_item).collect())
                    .unwrap_or_default();
                if !items.is_empty() {
                    let gen_at = summary
                        .get("generatedAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or(fallback_updated_at)
                        .to_string();
                    chapter_order.push("summary".to_string());
                    committed.insert(
                        "summary".to_string(),
                        KoodoCommittedChapter {
                            chapter_id: "summary".to_string(),
                            task_id: "task_koodo_legacy_summary".to_string(),
                            updated_at: gen_at,
                            items,
                        },
                    );
                }
            }
        }
    }

    chapter_order
        .into_iter()
        .filter_map(|cid| committed.remove(&cid))
        .collect()
}

fn parse_koodo_summary_item(v: &Value) -> Option<KoodoSummaryItemRaw> {
    let id = v.get("id")?.as_str()?.trim().to_string();
    let title = v.get("title")?.as_str()?.trim().to_string();
    let body = v.get("body")?.as_str()?.to_string();
    if id.is_empty() || title.is_empty() || body.trim().is_empty() {
        return None;
    }
    let level = match v.get("level").and_then(|x| x.as_u64()) {
        Some(6) => 6,
        _ => 5,
    };
    let topic_label = v
        .get("topicLabel")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let parent_item_id = v
        .get("parentItemId")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let source_ids = v
        .get("sourceIds")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let related_item_ids = v
        .get("relatedItemIds")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let citations: Vec<SummaryCitation> = v
        .get("citations")
        .and_then(|x| serde_json::from_value(x.clone()).ok())
        .unwrap_or_default();

    Some(KoodoSummaryItemRaw {
        id,
        title,
        body,
        level,
        topic_label,
        parent_item_id,
        source_ids,
        related_item_ids,
        citations,
    })
}

fn read_card_chats(workspace: &Path, source_blocks: &[SourceBlock]) -> Vec<KoodoCardChatRaw> {
    let chats_root = workspace.join("card-chats");
    if !chats_root.is_dir() {
        return Vec::new();
    }

    let source_to_chapter: HashMap<&str, &str> = source_blocks
        .iter()
        .map(|sb| (sb.id.as_str(), sb.chapter_id.as_str()))
        .collect();

    let Ok(entries) = std::fs::read_dir(&chats_root) else {
        return Vec::new();
    };

    let mut sessions = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(dir_name) = dir.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !dir_name.to_ascii_lowercase().starts_with("chat_") {
            continue;
        }
        let conv_file = dir.join("conversation.json");
        let Ok(conv_raw) = std::fs::read_to_string(&conv_file) else {
            continue;
        };
        let Ok(conv_val) = serde_json::from_str::<Value>(&conv_raw) else {
            continue;
        };
        let context_val = conv_val.get("context").cloned().or_else(|| {
            let ctx_file = dir.join("context.json");
            std::fs::read_to_string(&ctx_file)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        });

        let id = conv_val
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(dir_name)
            .to_string();
        let created_at = conv_val
            .get("createdAt")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
        let updated_at = conv_val
            .get("updatedAt")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| created_at.clone());

        let provider = match conv_val.get("provider").and_then(|v| v.as_str()) {
            Some("antigravity") => "antigravity".to_string(),
            _ => "codex".to_string(),
        };
        let external_session_id = if provider == "antigravity" {
            conv_val
                .get("agySessionId")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        } else {
            conv_val
                .get("threadId")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        };
        let model_id = conv_val
            .pointer("/preference/modelId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let reasoning_effort = conv_val
            .pointer("/preference/reasoningEffort")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let item_val = context_val.as_ref().and_then(|c| c.get("item"));
        let card_item_id = item_val
            .and_then(|i| i.get("id"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let title = item_val
            .and_then(|i| i.get("title"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("卡片对话")
            .to_string();
        let chapter_id = item_val
            .and_then(|i| i.get("sourceIds"))
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.iter().filter_map(|s| s.as_str()).next())
            .and_then(|src_id| source_to_chapter.get(src_id).copied())
            .map(str::to_string);

        let messages: Vec<KoodoChatMessageRaw> = conv_val
            .get("messages")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .filter_map(|(idx, m)| parse_koodo_chat_message(m, idx, &updated_at))
                    .collect()
            })
            .unwrap_or_default();

        let context_json = context_val
            .as_ref()
            .and_then(|c| serde_json::to_string(c).ok())
            .unwrap_or_else(|| "{}".to_string());

        sessions.push(KoodoCardChatRaw {
            id,
            scope: "card".to_string(),
            title,
            chapter_id,
            card_item_id,
            provider,
            model_id,
            reasoning_effort,
            external_session_id,
            context_json,
            created_at,
            updated_at,
            messages,
        });
    }

    sessions.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    sessions
}

fn parse_koodo_chat_message(
    v: &Value,
    idx: usize,
    fallback_ts: &str,
) -> Option<KoodoChatMessageRaw> {
    let role_raw = v.get("role")?.as_str()?;
    let role = match role_raw {
        "user" => "user",
        "assistant" => "assistant",
        _ => return None,
    };
    let content = v.get("content")?.as_str()?.to_string();
    let id = v
        .get("id")
        .and_then(|x| x.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("msg_koodo_{idx}_{}", &crate::epub::compute_sha256_hex(&content)[..10]));
    let source_ids = v
        .get("sourceIds")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let external_sources: Vec<ExternalSource> = v
        .get("externalSources")
        .and_then(|x| serde_json::from_value(x.clone()).ok())
        .unwrap_or_default();
    let created_at = v
        .get("createdAt")
        .and_then(|x| x.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback_ts)
        .to_string();

    Some(KoodoChatMessageRaw {
        id,
        role: role.to_string(),
        content,
        source_ids,
        external_sources,
        created_at,
    })
}
