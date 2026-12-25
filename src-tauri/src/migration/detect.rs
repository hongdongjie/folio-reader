use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Normalize a user-supplied custom path into the Koodo library root containing `config/books.db` or `config/ai-reader`.
pub fn normalize_library_candidate(path: &Path) -> Option<PathBuf> {
    if !path.is_dir() {
        return None;
    }
    if is_koodo_library_root(path) {
        return Some(path.to_path_buf());
    }
    let uploads_data = path.join("uploads").join("data");
    if is_koodo_library_root(&uploads_data) {
        return Some(uploads_data);
    }
    // User may have selected the `config` subfolder directly
    if path.join("books.db").is_file() || path.join("ai-reader").is_dir() {
        if let Some(parent) = path.parent() {
            if is_koodo_library_root(parent) {
                return Some(parent.to_path_buf());
            }
        }
    }
    None
}

pub fn is_koodo_library_root(path: &Path) -> bool {
    path.join("config").join("ai-reader").is_dir() || path.join("config").join("books.db").is_file()
}

/// Detect Koodo AI Reader data library strictly read-only, matching `koodo-reader/scripts/mobile-cards/library.cjs`.
pub fn detect_koodo_library() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    let appdata_path = PathBuf::from(appdata);
    detect_koodo_library_from_appdata(&appdata_path)
}

pub fn detect_koodo_library_from_appdata(appdata_path: &Path) -> Option<PathBuf> {
    let profiles = [
        appdata_path.join("Koodo AI Reader"),
        appdata_path.join("koodo-reader"),
    ];

    let mut candidates: Vec<PathBuf> = profiles
        .iter()
        .map(|p| p.join("uploads").join("data"))
        .collect();

    // Read-only scan of Chromium Local Storage/leveldb for custom storageLocation paths.
    // Never logs or exports raw LevelDB contents.
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut custom_discovered: Vec<PathBuf> = Vec::new();
    for profile in &profiles {
        let leveldb_dir = profile.join("Local Storage").join("leveldb");
        if !leveldb_dir.is_dir() {
            continue;
        }
        for found in scan_leveldb_for_custom_libraries(&leveldb_dir) {
            if seen.insert(found.clone()) {
                custom_discovered.push(found);
            }
        }
    }

    // Prioritize custom discovered paths over default profiles (same unshift order as library.cjs)
    for path in custom_discovered.into_iter().rev() {
        candidates.insert(0, path);
    }

    if let Some(found) = candidates
        .iter()
        .find(|c| c.join("config").join("ai-reader").is_dir())
    {
        return Some(found.clone());
    }
    candidates
        .into_iter()
        .find(|c| c.join("config").join("books.db").is_file())
}

/// Read-only scan of `*.ldb` / `*.log` files under Chromium `Local Storage/leveldb`
/// to discover custom Koodo storage directories.
pub fn scan_leveldb_for_custom_libraries(leveldb_dir: &Path) -> Vec<PathBuf> {
    let mut discovered = Vec::new();
    let Ok(entries) = std::fs::read_dir(leveldb_dir) else {
        return discovered;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "ldb" && ext != "log" {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };

        let texts = [
            String::from_utf8_lossy(&bytes).into_owned(),
            decode_utf16le_lossy(&bytes),
            if bytes.len() > 1 {
                decode_utf16le_lossy(&bytes[1..])
            } else {
                String::new()
            },
        ];

        for text in &texts {
            for candidate_str in extract_windows_path_candidates(text) {
                let chars: Vec<char> = candidate_str.chars().collect();
                let mut end = chars.len();
                while end > 3 {
                    let slice: String = chars[..end].iter().collect();
                    let p = PathBuf::from(&slice);
                    if p.join("config").join("ai-reader").is_dir()
                        || p.join("config").join("books.db").is_file()
                    {
                        discovered.push(p);
                        break;
                    }
                    end -= 1;
                }
            }
        }
    }

    discovered
}

fn decode_utf16le_lossy(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

/// Extract Windows path-like substrings matching `[A-Za-z]:[\\/][\p{L}\p{N}\\/. _()\-]{1,240}`.
fn extract_windows_path_candidates(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let mut results = Vec::new();
    let mut i = 0;

    while i + 2 < len {
        if chars[i].is_ascii_alphabetic()
            && chars[i + 1] == ':'
            && (chars[i + 2] == '\\' || chars[i + 2] == '/')
        {
            let mut j = i + 3;
            let max_end = (i + 243).min(len);
            while j < max_end && is_valid_path_char(chars[j]) {
                j += 1;
            }
            if j > i + 3 {
                let s: String = chars[i..j].iter().collect();
                results.push(s);
            }
            i = j;
        } else {
            i += 1;
        }
    }
    results
}

fn is_valid_path_char(ch: char) -> bool {
    ch.is_alphanumeric()
        || matches!(ch, '\\' | '/' | '.' | ' ' | '_' | '(' | ')' | '-')
}

/// Best-effort read-only extraction of JSON object values for specific localStorage keys
/// (such as `ai-reader-siyuan-book-bindings-v1`) from Koodo Chromium LevelDB files.
pub fn scan_leveldb_json_map(leveldb_dir: &Path, key_name: &str) -> HashMap<String, Value> {
    let mut merged = HashMap::new();
    let Ok(entries) = std::fs::read_dir(leveldb_dir) else {
        return merged;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "ldb" && ext != "log" {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let utf8 = String::from_utf8_lossy(&bytes);
        let mut search_from = 0usize;
        while let Some(rel_idx) = utf8[search_from..].find(key_name) {
            let abs_idx = search_from + rel_idx + key_name.len();
            search_from = abs_idx;
            let tail = &utf8[abs_idx..];
            // Chromium leveldb stores value shortly after key; locate first '{' within 64 bytes
            let window_len = tail.len().min(64);
            let Some(brace_rel) = tail[..window_len].find('{') else {
                continue;
            };
            let json_start = &tail[brace_rel..];
            if let Some(json_str) = extract_balanced_json_object(json_start, 256 * 1024) {
                if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(json_str) {
                    for (k, v) in map {
                        merged.insert(k, v);
                    }
                }
            }
        }
    }

    merged
}

fn extract_balanced_json_object(input: &str, max_bytes: usize) -> Option<&str> {
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;

    for (idx, ch) in input.char_indices() {
        if idx > max_bytes {
            return None;
        }
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&input[..=idx]);
                }
            }
            _ => {}
        }
    }
    None
}

/// Exact port of JS `encodeURIComponent(bookKey).replace(/%/g, "_").slice(0, 180)`.
pub fn legacy_book_directory(book_key: &str) -> String {
    let encoded = js_encode_uri_component(book_key).replace('%', "_");
    encoded.chars().take(180).collect()
}

/// Exact port of `bookKeyHash` from `koodo-reader/src/utils/aiReader/storage.ts` & `library.cjs`.
pub fn book_key_hash(book_key: &str) -> String {
    let mut h1: u32 = 0x811c_9dc5;
    let mut h2: u32 = 0x0100_0193;
    for (i, ch) in book_key.encode_utf16().enumerate() {
        let c = ch as u32;
        h1 = (h1 ^ c).wrapping_mul(0x0100_0193);
        h2 = (h2 ^ ((c << 5) ^ ((i as u32).wrapping_add(1)))).wrapping_mul(0x85eb_ca6b);
    }
    format!("{h1:08x}{h2:08x}")
}

pub fn hashed_book_directory(book_key: &str) -> String {
    let prefix: String = legacy_book_directory(book_key).chars().take(140).collect();
    format!("{prefix}__{}", book_key_hash(book_key))
}

fn js_encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if is_unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn read_workspace_owner(workspace: &Path) -> Option<String> {
    let marker = workspace.join(".ai-reader-workspace");
    if marker.is_file() {
        if let Ok(text) = std::fs::read_to_string(&marker) {
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    let state_file = workspace.join("state.json");
    if state_file.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&state_file) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(bk) = val.get("bookKey").and_then(|v| v.as_str()) {
                    if !bk.is_empty() {
                        return Some(bk.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Resolve the exact Koodo `config/ai-reader/<book-dir>` workspace read-only.
pub fn resolve_ai_reader_workspace(library: &Path, book_key: &str) -> PathBuf {
    let ai_root = library.join("config").join("ai-reader");
    let legacy_dir = ai_root.join(legacy_book_directory(book_key));
    let owner = if legacy_dir.exists() {
        read_workspace_owner(&legacy_dir)
    } else {
        None
    };

    if owner.as_deref() == Some(book_key) {
        return legacy_dir;
    }
    if owner.is_some() && owner.as_deref() != Some(book_key) {
        return ai_root.join(hashed_book_directory(book_key));
    }
    if js_encode_uri_component(book_key).len() > 180 {
        return ai_root.join(hashed_book_directory(book_key));
    }
    legacy_dir
}
