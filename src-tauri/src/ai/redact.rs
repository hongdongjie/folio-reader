use std::path::{Component, Path, PathBuf};

/// Redacts tokens, API keys, passwords, and authorization headers from log/error strings.
pub fn redact_secrets(input: &str) -> String {
    let mut out = input.to_string();

    // Redact Bearer tokens
    out = redact_after_prefix(&out, "Bearer ", true);
    out = redact_after_prefix(&out, "bearer ", true);

    // Redact key=value / key: value secret patterns (case-insensitive keys)
    for key in [
        "authorization",
        "api_key",
        "apikey",
        "access_token",
        "refresh_token",
        "id_token",
        "password",
        "passwd",
        "secret",
        "token",
    ] {
        out = redact_kv(&out, key);
    }

    // Redact well-known key prefixes
    for prefix in ["sk-", "AIza", "ghp_", "gho_", "xoxb-", "xoxp-"] {
        out = redact_prefixed_token(&out, prefix);
    }

    out
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '+' | '/' | '=')
}

fn redact_after_prefix(input: &str, prefix: &str, keep_prefix: bool) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        result.push_str(&rest[..idx]);
        if keep_prefix {
            result.push_str(prefix);
        }
        let after = &rest[idx + prefix.len()..];
        let tok_len = after
            .char_indices()
            .take_while(|&(_, c)| is_token_char(c))
            .last()
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(0);
        if tok_len > 0 {
            result.push_str("[REDACTED]");
            rest = &after[tok_len..];
        } else {
            rest = after;
        }
    }
    result.push_str(rest);
    result
}

fn redact_prefixed_token(input: &str, prefix: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        // Ensure prefix starts at a word boundary
        let prev_is_word = idx > 0
            && rest[..idx]
                .chars()
                .next_back()
                .map(|c| c.is_ascii_alphanumeric() || c == '_')
                .unwrap_or(false);
        if prev_is_word {
            result.push_str(&rest[..idx + prefix.len()]);
            rest = &rest[idx + prefix.len()..];
            continue;
        }
        let after = &rest[idx + prefix.len()..];
        let tok_len = after
            .char_indices()
            .take_while(|&(_, c)| is_token_char(c))
            .last()
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(0);
        if tok_len >= 8 {
            result.push_str(&rest[..idx]);
            result.push_str("[REDACTED]");
            rest = &after[tok_len..];
        } else {
            result.push_str(&rest[..idx + prefix.len()]);
            rest = after;
        }
    }
    result.push_str(rest);
    result
}

fn redact_kv(input: &str, key: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let mut result = String::with_capacity(input.len());
    let mut pos = 0usize;

    while pos < input.len() {
        let Some(rel) = lower[pos..].find(key) else {
            result.push_str(&input[pos..]);
            break;
        };
        let match_start = pos + rel;
        let match_end = match_start + key.len();

        // Check boundary before key
        let boundary_ok = match_start == 0
            || !bytes[match_start - 1].is_ascii_alphanumeric() && bytes[match_start - 1] != b'_';
        if !boundary_ok {
            result.push_str(&input[pos..match_end]);
            pos = match_end;
            continue;
        }

        // Look ahead for optional quote + separator (`=` or `:`)
        let mut cursor = match_end;
        while cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'' || bytes[cursor] == b' ') {
            cursor += 1;
        }
        if cursor >= bytes.len() || (bytes[cursor] != b'=' && bytes[cursor] != b':') {
            result.push_str(&input[pos..match_end]);
            pos = match_end;
            continue;
        }
        cursor += 1;
        while cursor < bytes.len() && bytes[cursor] == b' ' {
            cursor += 1;
        }
        let quote = if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
            let q = bytes[cursor];
            cursor += 1;
            Some(q)
        } else {
            None
        };

        let val_start = cursor;
        while cursor < bytes.len() {
            let b = bytes[cursor];
            if let Some(q) = quote {
                if b == q {
                    break;
                }
            } else if b.is_ascii_whitespace() || matches!(b, b',' | b';' | b'&' | b'}' | b']' | b')') {
                break;
            }
            cursor += 1;
        }

        if cursor > val_start {
            result.push_str(&input[pos..val_start]);
            result.push_str("[REDACTED]");
            pos = cursor;
        } else {
            result.push_str(&input[pos..match_end]);
            pos = match_end;
        }
    }

    result
}

/// Validates a summary task identifier (`task_<alnum_>`).
pub fn validate_task_id(task_id: &str) -> Result<(), String> {
    if task_id.len() <= 5 || !task_id.starts_with("task_") {
        return Err("无效的总结任务 ID".into());
    }
    if !task_id[5..]
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err("无效的总结任务 ID".into());
    }
    Ok(())
}

/// Validates a summary batch identifier (`batch_<digits>`).
pub fn validate_batch_id(batch_id: &str) -> Result<(), String> {
    if batch_id.len() <= 6 || !batch_id.starts_with("batch_") {
        return Err("无效的批次 ID".into());
    }
    if !batch_id[6..].chars().all(|c| c.is_ascii_digit()) {
        return Err("无效的批次 ID".into());
    }
    Ok(())
}

/// Validates a chat session identifier (`chat_<alnum_>`).
pub fn validate_session_id(session_id: &str) -> Result<(), String> {
    if session_id.len() <= 5 || !session_id.starts_with("chat_") {
        return Err("无效的对话会话 ID".into());
    }
    if !session_id[5..]
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err("无效的对话会话 ID".into());
    }
    Ok(())
}

/// Strips Windows `\\?\` verbatim prefix from canonical paths for consistent comparison & JSON serialization.
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{stripped}"));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path.to_path_buf()
}

pub fn canonicalize_clean(path: &Path) -> Result<PathBuf, String> {
    let real = std::fs::canonicalize(path).map_err(|e| format!("无法规范化路径: {e}"))?;
    Ok(strip_verbatim_prefix(&real))
}

/// Lexical path normalization without filesystem access (resolves `.` and refuses `..` escape).
pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Checks if `target` is lexically contained within `root` (case-insensitive on Windows).
pub fn is_path_inside(root: &Path, target: &Path) -> bool {
    let root_norm = normalize_lexical(&strip_verbatim_prefix(root));
    let target_norm = normalize_lexical(&strip_verbatim_prefix(target));

    #[cfg(windows)]
    {
        let r_comps: Vec<String> = root_norm
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        let t_comps: Vec<String> = target_norm
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        t_comps.len() >= r_comps.len() && t_comps[..r_comps.len()] == r_comps[..]
    }

    #[cfg(not(windows))]
    {
        target_norm.starts_with(&root_norm)
    }
}

/// Computes relative path of `target` inside `root`, returning None if outside.
pub fn relative_inside(root: &Path, target: &Path) -> Option<PathBuf> {
    if !is_path_inside(root, target) {
        return None;
    }
    let root_norm = normalize_lexical(&strip_verbatim_prefix(root));
    let target_norm = normalize_lexical(&strip_verbatim_prefix(target));
    let root_count = root_norm.components().count();
    let mut rel = PathBuf::new();
    for comp in target_norm.components().skip(root_count) {
        rel.push(comp.as_os_str());
    }
    Some(rel)
}

fn is_regular_non_symlink_file(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => meta.file_type().is_file() && !meta.file_type().is_symlink(),
        Err(_) => false,
    }
}

/// Validates a general AI Reader workspace directory (must exist and contain `.ai-reader-workspace` sentinel file).
pub fn validate_workspace_dir(cwd: &Path) -> Result<PathBuf, String> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("无效的 AI 阅读器工作目录".into());
    }
    let real = canonicalize_clean(cwd)?;
    let sentinel = real.join(".ai-reader-workspace");
    if !is_regular_non_symlink_file(&sentinel) {
        return Err("工作目录缺少 .ai-reader-workspace 标记文件".into());
    }
    Ok(real)
}

/// Validates a manual summary task workspace directory:
/// - directory basename matches `task_<alnum_>` both before and after canonicalization
/// - contains regular non-symlink `.ai-reader-workspace` AND `MANIFEST.json`
pub fn validate_manual_task_workspace(cwd: &Path) -> Result<PathBuf, String> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("无效的总结任务工作目录".into());
    }
    let base_name = cwd
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "无效的总结任务工作目录名称".to_string())?;
    validate_task_id(base_name)?;

    let real = canonicalize_clean(cwd)?;
    let real_name = real
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "无效的规范化任务工作目录名称".to_string())?;
    validate_task_id(real_name)?;

    if !is_regular_non_symlink_file(&real.join(".ai-reader-workspace"))
        || !is_regular_non_symlink_file(&real.join("MANIFEST.json"))
    {
        return Err("任务目录缺少 .ai-reader-workspace 或 MANIFEST.json 校验文件".into());
    }

    Ok(real)
}

/// Resolves a candidate tool path within a validated workspace `cwd` relative to `base`,
/// preventing `..` traversal, Windows ADS, symlink/junction escapes, and writes to symlinks/directories.
/// Returns `(logical_relative, real_relative)` relative to `cwd`.
pub fn resolve_contained_path(
    cwd: &Path,
    base: &Path,
    raw_value: &str,
    writable: bool,
) -> Result<(PathBuf, PathBuf), String> {
    if raw_value.trim().is_empty() || raw_value.contains('\0') {
        return Err("非法工具路径".into());
    }

    #[cfg(windows)]
    let normalized_str = {
        let s = raw_value.trim();
        let bytes = s.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            &s[1..]
        } else {
            s
        }
    };
    #[cfg(not(windows))]
    let normalized_str = raw_value.trim();

    // Reject explicit parent segments
    if normalized_str
        .split(['/', '\\'])
        .any(|seg| seg == "..")
    {
        return Err("禁止路径穿越（..）".into());
    }

    // Reject Windows Alternate Data Streams (colon outside drive prefix)
    #[cfg(windows)]
    {
        let rest = if normalized_str.len() >= 2
            && normalized_str.as_bytes()[0].is_ascii_alphabetic()
            && normalized_str.as_bytes()[1] == b':'
        {
            &normalized_str[2..]
        } else {
            normalized_str
        };
        if rest.contains(':') {
            return Err("路径包含非法冒号字符".into());
        }
    }

    let candidate = Path::new(normalized_str);
    let absolute = if candidate.is_absolute() {
        normalize_lexical(candidate)
    } else {
        normalize_lexical(&base.join(candidate))
    };

    let logical_rel = relative_inside(cwd, &absolute)
        .ok_or_else(|| "目标路径超出任务工作区范围".to_string())?;

    // Check symlink metadata & resolve deepest existing ancestor
    let mut existing = absolute.clone();
    let mut stat = std::fs::symlink_metadata(&existing).ok();

    if writable {
        if let Some(ref meta) = stat {
            if !meta.file_type().is_file() || meta.file_type().is_symlink() {
                return Err("目标结果文件无效（非普通文件）".into());
            }
        }
    }

    while stat.is_none() && existing != cwd {
        if let Some(parent) = existing.parent() {
            existing = parent.to_path_buf();
            stat = std::fs::symlink_metadata(&existing).ok();
        } else {
            break;
        }
    }

    if existing != absolute {
        if let Some(ref meta) = stat {
            if !meta.file_type().is_dir() && !existing.is_dir() {
                return Err("父级路径不是有效目录".into());
            }
        } else {
            return Err("工作区父目录不存在".into());
        }
    }

    let real_existing = canonicalize_clean(&existing)?;
    let tail = relative_inside(&existing, &absolute).unwrap_or_default();
    let real_target = normalize_lexical(&real_existing.join(tail));

    let real_cwd = canonicalize_clean(cwd)?;
    let real_rel = relative_inside(&real_cwd, &real_target)
        .ok_or_else(|| "真实规范路径超出任务工作区范围".to_string())?;

    Ok((logical_rel, real_rel))
}

/// Atomically writes bytes to `target` using a temp file in the same directory and rename.
pub fn atomic_write_bytes(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("folio"),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = target
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);

    if let Err(e) = std::fs::write(&tmp_path, bytes) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("写入临时文件失败: {e}"));
    }

    // On Windows std::fs::rename fails if target exists; remove target first only after tmp write succeeded,
    // or fall back to replace.
    #[cfg(windows)]
    {
        if target.exists() {
            let _ = std::fs::remove_file(target);
        }
    }
    if let Err(e) = std::fs::rename(&tmp_path, target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("替换目标文件失败: {e}"));
    }
    Ok(())
}

pub fn atomic_write_str(target: &Path, content: &str) -> Result<(), String> {
    atomic_write_bytes(target, content.as_bytes())
}
