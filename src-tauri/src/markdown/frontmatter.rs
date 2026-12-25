//! Lightweight YAML Frontmatter extractor for Markdown documents.

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MarkdownFrontmatter {
    pub title: String,
    pub author: String,
    pub publisher: String,
    pub language: String,
    pub cover: Option<String>,
    pub group_name: Option<String>,
}

/// Strip UTF-8 BOM, normalize line endings to `\n`, and split an optional leading
/// YAML frontmatter block (`--- ... ---` or `--- ... ...`) from the Markdown body.
pub fn split_frontmatter(raw: &str) -> (MarkdownFrontmatter, String) {
    let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let normalized = cleaned.replace("\r\n", "\n").replace('\r', "\n");

    let mut lines = normalized.split('\n');
    let Some(first) = lines.next() else {
        return (MarkdownFrontmatter::default(), String::new());
    };
    if first.trim() != "---" {
        return (MarkdownFrontmatter::default(), normalized);
    }

    let mut yaml_lines: Vec<&str> = Vec::new();
    let mut closing_found = false;
    let mut rest_lines: Vec<&str> = Vec::new();
    for line in lines {
        if !closing_found {
            let trimmed = line.trim();
            if trimmed == "---" || trimmed == "..." {
                closing_found = true;
            } else {
                yaml_lines.push(line);
            }
        } else {
            rest_lines.push(line);
        }
    }

    if !closing_found {
        // Unclosed leading `---` is probably a thematic break, not frontmatter.
        return (MarkdownFrontmatter::default(), normalized);
    }

    let fm = parse_simple_yaml(&yaml_lines);
    (fm, rest_lines.join("\n"))
}

fn parse_simple_yaml(lines: &[&str]) -> MarkdownFrontmatter {
    let mut fm = MarkdownFrontmatter::default();
    let mut authors: Vec<String> = Vec::new();
    let mut current_list_key: Option<String> = None;

    for &line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        // YAML list item continuation (e.g. `  - Alice`)
        if let Some(item_raw) = trimmed.strip_prefix("- ") {
            if let Some(ref key) = current_list_key {
                let val = unquote_yaml_scalar(item_raw);
                if !val.is_empty() {
                    match key.as_str() {
                        "author" | "authors" | "creator" => authors.push(val),
                        "tags" | "tag" | "category" | "categories" | "group" => {
                            if fm.group_name.is_none() {
                                fm.group_name = Some(val);
                            }
                        }
                        _ => {}
                    }
                }
            }
            continue;
        }

        let Some((raw_key, raw_val)) = line.split_once(':') else {
            current_list_key = None;
            continue;
        };
        // Ignore indented nested keys for simplicity
        if raw_key.starts_with(' ') || raw_key.starts_with('\t') {
            continue;
        }

        let key = raw_key.trim().to_ascii_lowercase();
        let val_trimmed = raw_val.trim();

        if val_trimmed.is_empty() {
            current_list_key = Some(key);
            continue;
        }

        current_list_key = None;

        // Inline YAML array syntax `[a, b]`
        if val_trimmed.starts_with('[') && val_trimmed.ends_with(']') {
            let inner = &val_trimmed[1..val_trimmed.len() - 1];
            let items: Vec<String> = inner
                .split(',')
                .map(unquote_yaml_scalar)
                .filter(|s| !s.is_empty())
                .collect();
            match key.as_str() {
                "author" | "authors" | "creator" => authors.extend(items),
                "tags" | "tag" | "category" | "categories" | "group" => {
                    if fm.group_name.is_none() {
                        fm.group_name = items.into_iter().next();
                    }
                }
                _ => {}
            }
            continue;
        }

        let scalar = unquote_yaml_scalar(val_trimmed);
        if scalar.is_empty() {
            continue;
        }

        match key.as_str() {
            "title" => {
                if fm.title.is_empty() {
                    fm.title = scalar;
                }
            }
            "author" | "authors" | "creator" => authors.push(scalar),
            "publisher" | "source" => {
                if fm.publisher.is_empty() {
                    fm.publisher = scalar;
                }
            }
            "language" | "lang" => {
                if fm.language.is_empty() {
                    fm.language = scalar;
                }
            }
            "cover" | "cover_image" | "cover-image" => {
                if fm.cover.is_none() {
                    fm.cover = Some(scalar);
                }
            }
            "group" | "category" => {
                if fm.group_name.is_none() {
                    fm.group_name = Some(scalar);
                }
            }
            _ => {}
        }
    }

    if !authors.is_empty() {
        let mut dedup: Vec<String> = Vec::new();
        for a in authors {
            if !dedup.iter().any(|existing| existing == &a) {
                dedup.push(a);
            }
        }
        fm.author = dedup.join(" / ");
    }

    fm
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 {
        if (trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
        {
            let inner = &trimmed[1..trimmed.len() - 1];
            if trimmed.starts_with('"') {
                return inner
                    .replace("\\\"", "\"")
                    .replace("\\n", " ")
                    .replace("\\\\", "\\")
                    .trim()
                    .to_string();
            }
            return inner.replace("''", "'").trim().to_string();
        }
    }
    // Strip trailing inline comment preceded by whitespace
    let without_comment = match trimmed.find(" #") {
        Some(idx) => &trimmed[..idx],
        None => trimmed,
    };
    without_comment.trim().to_string()
}
