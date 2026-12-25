use std::io::{Read, Seek};
use zip::ZipArchive;

/// Decode percent-encoded UTF-8 sequences (e.g. `%20`, `%E7%AC%AC`).
pub fn percent_decode_str(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Return parent directory inside a ZIP archive (no trailing slash).
pub fn zip_dirname(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    match normalized.rfind('/') {
        Some(idx) => normalized[..idx].to_string(),
        None => String::new(),
    }
}

/// Split an href into `(path_without_fragment_or_query, optional_decoded_fragment)`.
pub fn split_href_fragment(href: &str) -> (&str, Option<String>) {
    let (before_frag, frag) = match href.split_once('#') {
        Some((path, f)) => {
            let decoded = percent_decode_str(f);
            let opt = if decoded.is_empty() {
                None
            } else {
                Some(decoded)
            };
            (path, opt)
        }
        None => (href, None),
    };
    let clean_path = before_frag.split('?').next().unwrap_or(before_frag);
    (clean_path, frag)
}

/// Safely validate a standalone ZIP entry name, rejecting path traversal or absolute paths.
pub fn validate_zip_entry_name(entry_name: &str) -> Result<String, String> {
    if entry_name.is_empty() || entry_name.contains('\0') {
        return Err("非法 ZIP 路径：路径为空或包含空字节".into());
    }
    let replaced = entry_name.replace('\\', "/");
    if replaced.starts_with('/') || has_windows_drive_prefix(&replaced) {
        return Err(format!("非法 ZIP 绝对路径: {entry_name}"));
    }
    let mut stack: Vec<&str> = Vec::new();
    for part in replaced.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(format!("检测到非法 ZIP 路径穿越: {entry_name}"));
        }
        stack.push(part);
    }
    if stack.is_empty() {
        return Err(format!("非法 ZIP 路径: {entry_name}"));
    }
    Ok(stack.join("/"))
}

/// Normalize and resolve `href` relative to `base_dir` inside a ZIP archive.
/// Rejects path traversal (`..` escaping root), absolute paths, drive letters, and URL schemes.
pub fn normalize_zip_path(base_dir: &str, href: &str) -> Result<String, String> {
    let (raw_path, _) = split_href_fragment(href);
    let decoded = percent_decode_str(raw_path).trim().to_string();
    if decoded.is_empty() {
        return Err("ZIP 引用路径为空".into());
    }
    if decoded.contains('\0') {
        return Err("ZIP 引用路径包含非法空字节".into());
    }
    let normalized_href = decoded.replace('\\', "/");
    if normalized_href.starts_with('/')
        || has_windows_drive_prefix(&normalized_href)
        || has_uri_scheme(&normalized_href)
    {
        return Err(format!("拒绝不安全的绝对或外部 EPUB 路径: {href}"));
    }

    let mut stack: Vec<String> = Vec::new();
    if !base_dir.is_empty() {
        let base_norm = base_dir.replace('\\', "/");
        if base_norm.starts_with('/') || has_windows_drive_prefix(&base_norm) {
            return Err(format!("非法基础目录: {base_dir}"));
        }
        for part in base_norm.split('/') {
            if part.is_empty() || part == "." {
                continue;
            }
            if part == ".." {
                if stack.pop().is_none() {
                    return Err(format!("基础目录路径穿越: {base_dir}"));
                }
            } else {
                stack.push(part.to_string());
            }
        }
    }

    for part in normalized_href.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            if stack.pop().is_none() {
                return Err(format!("检测到 EPUB ZIP 路径穿越: {href}"));
            }
        } else {
            stack.push(part.to_string());
        }
    }

    if stack.is_empty() {
        return Err(format!("无法解析 EPUB 内部路径: {href}"));
    }
    Ok(stack.join("/"))
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn has_uri_scheme(s: &str) -> bool {
    if let Some((scheme, _)) = s.split_once(':') {
        !scheme.is_empty()
            && !scheme.contains('/')
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    } else {
        false
    }
}

/// Read an entry from a `ZipArchive` with path-traversal protection and byte-size cap.
pub fn read_zip_entry_bytes<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    target_path: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let normalized = validate_zip_entry_name(target_path)?;

    let matched_index = find_entry_index(archive, &normalized)?;
    let entry_idx =
        matched_index.ok_or_else(|| format!("EPUB 中缺少指定文件: {normalized}"))?;

    let file = archive
        .by_index(entry_idx)
        .map_err(|e| format!("读取 EPUB 内部文件失败 ({normalized}): {e}"))?;

    // Double-check entry's own name has no path traversal
    validate_zip_entry_name(file.name())?;

    let mut buf = Vec::new();
    let limit = (max_bytes as u64).saturating_add(1);
    file.take(limit)
        .read_to_end(&mut buf)
        .map_err(|e| format!("解压 EPUB 内部文件失败 ({normalized}): {e}"))?;

    if buf.len() > max_bytes {
        return Err(format!("EPUB 内部文件超出安全大小限制: {normalized}"));
    }
    Ok(buf)
}

/// Read a UTF-8 text entry from a `ZipArchive` (strips optional UTF-8 BOM).
pub fn read_zip_entry_string<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    target_path: &str,
    max_bytes: usize,
) -> Result<String, String> {
    let bytes = read_zip_entry_bytes(archive, target_path, max_bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.strip_prefix('\u{feff}').unwrap_or(&text).to_string())
}

fn find_entry_index<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    normalized_target: &str,
) -> Result<Option<usize>, String> {
    let target_lower = normalized_target.to_ascii_lowercase();
    let mut ci_match: Option<usize> = None;

    for idx in 0..archive.len() {
        let name = {
            let entry = archive
                .by_index_raw(idx)
                .map_err(|e| format!("遍历 EPUB ZIP 索引失败: {e}"))?;
            entry.name().to_string()
        };
        let Ok(clean) = validate_zip_entry_name(&name) else {
            continue;
        };
        if clean == normalized_target {
            return Ok(Some(idx));
        }
        if ci_match.is_none() && clean.to_ascii_lowercase() == target_lower {
            ci_match = Some(idx);
        }
    }
    Ok(ci_match)
}
