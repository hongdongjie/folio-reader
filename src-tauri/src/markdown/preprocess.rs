//! Markdown preprocessing for Obsidian/SiYuan WikiLink images and LaTeX display math delimiters.
//!
//! Operates strictly outside fenced code blocks and inline code spans so code snippets are never mutated.

/// Preprocess raw Markdown body (already stripped of frontmatter and normalized to `\n`):
/// - Converts Obsidian/SiYuan WikiLink images `![[file.png]]` or `![[file.png|caption]]` into
///   standard Markdown image links `![caption](<wikilink:file.png>)` so the asset loader can search
///   common attachment folders (`images/`, `assets/`, `attachments/`, `<stem>.assets/`).
/// - Normalizes `\[ ... \]` display math and `\( ... \)` inline math delimiters into `$$...$$` / `$...$`
///   so `pulldown-cmark` `ENABLE_MATH` parses them consistently.
pub fn preprocess_markdown(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 64);
    let mut in_fence: Option<(char, usize)> = None;
    let mut in_bracket_display_math = false;

    for (line_idx, line) in input.split('\n').enumerate() {
        if line_idx > 0 {
            out.push('\n');
        }

        if let Some((fch, flen)) = in_fence {
            out.push_str(line);
            if is_closing_fence(line, fch, flen) {
                in_fence = None;
            }
            continue;
        }

        if let Some(fence) = detect_opening_fence(line) {
            in_fence = Some(fence);
            out.push_str(line);
            continue;
        }

        let trimmed = line.trim();
        if !in_bracket_display_math && trimmed == r"\[" {
            in_bracket_display_math = true;
            // Preserve leading indentation (e.g. inside blockquotes or lists)
            let prefix = &line[..line.len() - line.trim_start().len()];
            out.push_str(prefix);
            out.push_str("$$");
            continue;
        }
        if in_bracket_display_math {
            if trimmed == r"\]" {
                in_bracket_display_math = false;
                let prefix = &line[..line.len() - line.trim_start().len()];
                out.push_str(prefix);
                out.push_str("$$");
            } else {
                out.push_str(line);
            }
            continue;
        }

        out.push_str(&transform_inline_line(line));
    }

    out
}

fn detect_opening_fence(line: &str) -> Option<(char, usize)> {
    let trimmed = line.trim_start_matches([' ', '\t']);
    // Respect blockquote prefix? Only top-level or lightly indented fences up to 3 spaces
    let leading_spaces = line.len() - trimmed.len();
    if leading_spaces > 3 {
        return None;
    }
    let first = trimmed.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let count = trimmed.chars().take_while(|&c| c == first).count();
    if count < 3 {
        return None;
    }
    let rest = &trimmed[count..];
    // Backtick info string cannot contain backticks per CommonMark
    if first == '`' && rest.contains('`') {
        return None;
    }
    Some((first, count))
}

fn is_closing_fence(line: &str, ch: char, min_len: usize) -> bool {
    let trimmed = line.trim();
    trimmed.len() >= min_len && trimmed.chars().all(|c| c == ch)
}

fn transform_inline_line(line: &str) -> String {
    if !line.contains("![[") && !line.contains(r"\(") && !line.contains(r"\[") {
        return line.to_string();
    }

    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + 16);
    let mut i = 0usize;

    while i < len {
        // Skip inline code spans verbatim
        if bytes[i] == b'`' {
            let tick_start = i;
            while i < len && bytes[i] == b'`' {
                i += 1;
            }
            let tick_len = i - tick_start;
            let ticks = &line[tick_start..i];
            if let Some(close_rel) = find_matching_backticks(&line[i..], tick_len) {
                let end = i + close_rel + tick_len;
                out.push_str(&line[tick_start..end]);
                i = end;
                continue;
            } else {
                out.push_str(ticks);
                continue;
            }
        }

        // Convert `![[target]]` or `![[target|alias]]`
        if i + 3 <= len && &bytes[i..i + 3] == b"![[" {
            if let Some(close_rel) = line[i + 3..].find("]]") {
                let inner = &line[i + 3..i + 3 + close_rel];
                if !inner.contains('\n') && !inner.trim().is_empty() {
                    if let Some(converted) = convert_wikilink_image(inner) {
                        out.push_str(&converted);
                        i = i + 3 + close_rel + 2;
                        continue;
                    }
                }
            }
        }

        // Convert single-line `\[ ... \]` display math -> `$$ ... $$`
        if i + 2 <= len && &bytes[i..i + 2] == br"\[" {
            if let Some(close_rel) = line[i + 2..].find(r"\]") {
                let tex = line[i + 2..i + 2 + close_rel].trim();
                if !tex.is_empty() {
                    out.push_str("$$");
                    out.push_str(tex);
                    out.push_str("$$");
                    i = i + 2 + close_rel + 2;
                    continue;
                }
            }
        }

        // Convert inline `\( ... \)` math -> `$...$`
        if i + 2 <= len && &bytes[i..i + 2] == br"\(" {
            if let Some(close_rel) = line[i + 2..].find(r"\)") {
                let tex = line[i + 2..i + 2 + close_rel].trim();
                if !tex.is_empty() {
                    out.push('$');
                    out.push_str(tex);
                    out.push('$');
                    i = i + 2 + close_rel + 2;
                    continue;
                }
            }
        }

        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn find_matching_backticks(s: &str, tick_len: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let start = i;
            while i < bytes.len() && bytes[i] == b'`' {
                i += 1;
            }
            if i - start == tick_len {
                return Some(start);
            }
        } else {
            i += 1;
        }
    }
    None
}

fn convert_wikilink_image(inner: &str) -> Option<String> {
    let (raw_target, raw_alias) = match inner.split_once('|') {
        Some((t, a)) => (t.trim(), Some(a.trim())),
        None => (inner.trim(), None),
    };
    if raw_target.is_empty() {
        return None;
    }

    // Only treat image extensions as WikiLink images (leave note transclusions alone)
    let lower = raw_target.to_ascii_lowercase();
    let is_image = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"]
        .iter()
        .any(|ext| lower.ends_with(ext));
    if !is_image {
        return None;
    }

    // Obsidian often uses `![[img.png|500]]` or `![[img.png|500x300]]` for sizing; omit pure size as alt
    let alt = match raw_alias {
        Some(a) if !a.is_empty() && !looks_like_size_hint(a) => a.replace(']', r"\]"),
        _ => String::new(),
    };

    Some(format!("![{alt}](<wikilink:{raw_target}>)"))
}

fn looks_like_size_hint(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return false;
    }
    if t.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    if let Some((w, h)) = t.split_once('x').or_else(|| t.split_once('X')) {
        return !w.is_empty()
            && !h.is_empty()
            && w.chars().all(|c| c.is_ascii_digit())
            && h.chars().all(|c| c.is_ascii_digit());
    }
    false
}
