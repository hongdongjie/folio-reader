use crate::contracts::{Chapter, SourceBlock};
use crate::epub::dom::{HtmlDoc, NodeKind};
use crate::epub::opf::has_token;
use crate::epub::toc::TocLink;
use crate::epub::zip_safe::{normalize_zip_path, split_href_fragment};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const BLOCK_TAGS: &[&str] = &[
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p",
    "li",
    "blockquote",
    "figcaption",
    "td",
    "th",
];

const EXCLUDED_TAGS: &[&str] = &["nav", "script", "style", "noscript", "svg"];

const EXCLUDED_EPUB_TYPES: &[&str] = &["footnote", "endnote", "noteref", "pagebreak"];

const TITLE_ABBREVIATIONS: &[&str] = &[
    "mr.", "mrs.", "ms.", "dr.", "prof.", "st.", "vs.", "e.g.", "i.e.", "fig.", "no.", "vol.",
    "ch.", "p.", "pp.",
];

const LOWERCASE_CONT_ABBREVIATIONS: &[&str] = &[
    "sr.", "jr.", "etc.", "inc.", "ltd.", "u.s.", "u.k.", "a.m.", "p.m.",
];

pub fn compute_sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

/// Normalize whitespace and NBSP identically to Koodo `normalizeSourceText`.
pub fn normalize_source_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ws = true;
    for ch in text.chars() {
        if ch == '\u{00a0}' || ch.is_whitespace() {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Split normalized text into Chinese + English sentences, handling abbreviations,
/// decimals, ellipses, and trailing closing quotes/brackets.
pub fn segment_sentences(text: &str) -> Vec<String> {
    let normalized = normalize_source_text(text);
    if normalized.is_empty() {
        return Vec::new();
    }

    let chars: Vec<char> = normalized.chars().collect();
    let len = chars.len();
    let mut sentences = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;

    while i < len {
        let ch = chars[i];

        // Skip paired LaTeX math spans (`$$...$$` or `$...$`) so internal `.`, `!`, `?`
        // (e.g. `$n!$`, `$a.b$`, `$\ldots$`) never split a formula across sentences.
        if ch == '$' && (i == 0 || chars[i - 1] != '\\') {
            if let Some(math_end) = find_math_span_end(&chars, i) {
                i = math_end;
                continue;
            }
        }

        let is_cjk_end = matches!(ch, '。' | '！' | '？');
        let is_ascii_end = matches!(ch, '.' | '!' | '?');

        if is_cjk_end || is_ascii_end {
            // Do not split decimal/version numbers like 3.14 or v2.0
            if ch == '.'
                && i > 0
                && i + 1 < len
                && chars[i - 1].is_ascii_digit()
                && chars[i + 1].is_ascii_digit()
            {
                i += 1;
                continue;
            }

            // Consume consecutive terminal punctuation (e.g. `！？`, `...`, `?!`)
            let mut end = i + 1;
            while end < len && matches!(chars[end], '.' | '!' | '?' | '。' | '！' | '？') {
                end += 1;
            }

            // Consume immediately following closing quotes/brackets
            while end < len && is_closing_punct(chars[end]) {
                end += 1;
            }

            // For ASCII `.` (single dot), check domain/abbreviation exceptions
            if ch == '.' && end == i + 1 {
                // Mid-token dot like `example.com` or `U.S.A.`
                if end < len && !chars[end].is_whitespace() && !is_cjk_char(chars[end]) {
                    i = end;
                    continue;
                }
                // Known abbreviation before a continuing word
                if let Some(next_non_ws) = chars[end..].iter().find(|c| !c.is_whitespace()) {
                    if ends_with_title_abbreviation(&chars[start..end])
                        && next_non_ws.is_alphanumeric()
                    {
                        i = end;
                        continue;
                    }
                    if ends_with_cont_abbreviation(&chars[start..end])
                        && (next_non_ws.is_ascii_lowercase() || next_non_ws.is_ascii_digit())
                    {
                        i = end;
                        continue;
                    }
                }
            }

            // For ASCII `!` or `?` followed immediately by an ASCII alphanumeric (rare code/URL), skip
            if (ch == '!' || ch == '?')
                && end < len
                && chars[end].is_ascii_alphanumeric()
                && !is_cjk_char(chars[end])
            {
                i = end;
                continue;
            }

            let piece: String = chars[start..end].iter().collect();
            let trimmed = normalize_source_text(&piece);
            if !trimmed.is_empty() {
                sentences.push(trimmed);
            }
            start = end;
            while start < len && chars[start].is_whitespace() {
                start += 1;
            }
            i = start;
            continue;
        }

        i += 1;
    }

    if start < len {
        let tail: String = chars[start..len].iter().collect();
        let trimmed = normalize_source_text(&tail);
        if !trimmed.is_empty() {
            sentences.push(trimmed);
        }
    }

    sentences
}

fn is_closing_punct(ch: char) -> bool {
    matches!(
        ch,
        '"' | '\'' | '”' | '’' | '》' | '〉' | '】' | '）' | ')' | ']' | '』' | '」'
    )
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F | 0xFF00..=0xFFEF
    )
}

fn last_token_lower(slice: &[char]) -> String {
    let mut token_start = slice.len();
    while token_start > 0 && !slice[token_start - 1].is_whitespace() {
        token_start -= 1;
    }
    slice[token_start..]
        .iter()
        .collect::<String>()
        .to_ascii_lowercase()
}

fn ends_with_title_abbreviation(slice: &[char]) -> bool {
    let token = last_token_lower(slice);
    TITLE_ABBREVIATIONS.contains(&token.as_str())
}

fn ends_with_cont_abbreviation(slice: &[char]) -> bool {
    let token = last_token_lower(slice);
    LOWERCASE_CONT_ABBREVIATIONS.contains(&token.as_str())
}

fn find_math_span_end(chars: &[char], start: usize) -> Option<usize> {
    let len = chars.len();
    if start >= len || chars[start] != '$' {
        return None;
    }

    // Display math: `$$ ... $$`
    if start + 1 < len && chars[start + 1] == '$' {
        let mut j = start + 2;
        while j + 1 < len {
            if chars[j] == '\\' {
                j += 2;
                continue;
            }
            if chars[j] == '$' && chars[j + 1] == '$' {
                if j > start + 2 {
                    return Some(j + 2);
                }
                return None;
            }
            j += 1;
        }
        return None;
    }

    // Inline math: `$...$` (opening `$` must not be followed by whitespace; closing `$` not preceded by whitespace)
    if start + 1 >= len || chars[start + 1].is_whitespace() {
        return None;
    }
    let mut j = start + 1;
    while j < len {
        if chars[j] == '\\' {
            j += 2;
            continue;
        }
        if chars[j] == '$' {
            if j > start + 1 && !chars[j - 1].is_whitespace() {
                // Reject currency-like pairs such as `$50 and $60` if next char is a digit
                if j + 1 < len && chars[j + 1].is_ascii_digit() {
                    return None;
                }
                return Some(j + 1);
            }
            return None;
        }
        j += 1;
    }
    None
}

fn is_block_tag(tag: &str) -> bool {
    BLOCK_TAGS.contains(&tag)
}

fn is_folio_code_block(doc: &HtmlDoc, node_id: usize) -> bool {
    doc.element(node_id)
        .map(|el| el.local_name == "pre")
        .unwrap_or(false)
        && doc
            .get_attr(node_id, "data-folio-block")
            .map(|v| v.trim().eq_ignore_ascii_case("code"))
            .unwrap_or(false)
}

fn is_indexed_block(doc: &HtmlDoc, node_id: usize) -> bool {
    let Some(el) = doc.element(node_id) else {
        return false;
    };
    is_block_tag(&el.local_name) || is_folio_code_block(doc, node_id)
}

fn is_heading_tag(tag: &str) -> bool {
    matches!(tag, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
}

fn is_node_self_excluded(doc: &HtmlDoc, node_id: usize) -> bool {
    let Some(el) = doc.element(node_id) else {
        return false;
    };
    if EXCLUDED_TAGS.contains(&el.local_name.as_str()) {
        return true;
    }
    if doc.has_attr(node_id, "hidden") {
        return true;
    }
    if doc
        .get_attr(node_id, "aria-hidden")
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        return true;
    }
    let role = doc.get_attr(node_id, "role").unwrap_or("").trim();
    if role.eq_ignore_ascii_case("doc-footnote") || role.eq_ignore_ascii_case("doc-endnote") {
        return true;
    }
    let epub_type = doc
        .get_attr(node_id, "epub:type")
        .or_else(|| doc.get_attr(node_id, "type"))
        .unwrap_or("");
    for excluded in EXCLUDED_EPUB_TYPES {
        if has_token(epub_type, excluded) {
            return true;
        }
    }
    false
}

fn is_excluded(doc: &HtmlDoc, node_id: usize) -> bool {
    let mut current = Some(node_id);
    while let Some(cid) = current {
        if is_node_self_excluded(doc, cid) {
            return true;
        }
        current = doc.nodes[cid].parent;
    }
    false
}

fn has_descendant_block(doc: &HtmlDoc, node_id: usize) -> bool {
    for &child in &doc.nodes[node_id].children {
        if is_indexed_block(doc, child) {
            return true;
        }
        if has_descendant_block(doc, child) {
            return true;
        }
    }
    false
}

/// Collect visible text inside a block element, excluding nested block elements and
/// excluded inline/footnote/hidden descendants (mirrors Koodo `cleanBlockElement`).
fn collect_cleaned_block_text(doc: &HtmlDoc, block_node_id: usize) -> String {
    let mut out = String::new();
    for &child in &doc.nodes[block_node_id].children {
        collect_cleaned_rec(doc, child, &mut out);
    }
    out
}

fn collect_cleaned_rec(doc: &HtmlDoc, node_id: usize, out: &mut String) {
    match &doc.nodes[node_id].kind {
        NodeKind::Text(t) => out.push_str(t),
        NodeKind::Element(el) => {
            if is_indexed_block(doc, node_id) || is_node_self_excluded(doc, node_id) {
                return;
            }
            if el.local_name == "br" {
                out.push('\n');
                return;
            }
            if el.local_name == "math" {
                if let Some(alt) = doc.get_attr(node_id, "alttext").map(str::trim).filter(|s| !s.is_empty()) {
                    let is_block = doc
                        .get_attr(node_id, "display")
                        .map(|d| d.trim().eq_ignore_ascii_case("block"))
                        .unwrap_or(false);
                    if is_block {
                        out.push_str("$$");
                        out.push_str(alt);
                        out.push_str("$$");
                    } else {
                        out.push('$');
                        out.push_str(alt);
                        out.push('$');
                    }
                    return;
                }
            }
            for &child in &doc.nodes[node_id].children {
                collect_cleaned_rec(doc, child, out);
            }
        }
        NodeKind::Document => {}
    }
}

/// Select block elements in document pre-order matching Koodo `selectChapterElements`.
pub fn select_chapter_elements(doc: &HtmlDoc) -> Vec<usize> {
    let mut out = Vec::new();
    select_elements_rec(doc, doc.root, &mut out);
    out
}

fn select_elements_rec(doc: &HtmlDoc, node_id: usize, out: &mut Vec<usize>) {
    if doc.element(node_id).is_some() {
        if is_node_self_excluded(doc, node_id) {
            return;
        }
        if is_indexed_block(doc, node_id) && !is_excluded(doc, node_id) {
            if !has_descendant_block(doc, node_id) {
                out.push(node_id);
            } else {
                let direct_text = normalize_source_text(&collect_cleaned_block_text(doc, node_id));
                if !direct_text.is_empty() {
                    out.push(node_id);
                }
            }
        }
    }
    for &child in &doc.nodes[node_id].children {
        select_elements_rec(doc, child, out);
    }
}

const CODE_BLOCK_CHUNK_MAX_CHARS: usize = 1000;

/// Split a fenced/indented code block into line-preserving chunks instead of sentence-splitting on `.`.
fn segment_code_block(raw: &str) -> Vec<String> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim_matches('\n');
    if trimmed.trim().is_empty() {
        return Vec::new();
    }
    if trimmed.chars().count() <= CODE_BLOCK_CHUNK_MAX_CHARS {
        return vec![trimmed.to_string()];
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_chars = 0usize;

    for line in trimmed.split('\n') {
        let line_chars = line.chars().count();
        if !cur.is_empty() && cur_chars + 1 + line_chars > CODE_BLOCK_CHUNK_MAX_CHARS {
            chunks.push(std::mem::take(&mut cur));
            cur_chars = 0;
        }
        if !cur.is_empty() {
            cur.push('\n');
            cur_chars += 1;
        }
        cur.push_str(line);
        cur_chars += line_chars;
    }

    if !cur.trim().is_empty() {
        chunks.push(cur);
    }
    chunks
}

pub struct SpineDocIndexed {
    pub spine_index: usize,
    pub spine_href: String,
    pub normalized_zip_path: String,
    pub doc: HtmlDoc,
    pub candidate_nodes: Vec<usize>,
    pub blocks: Vec<SourceBlock>,
}

/// Build canonical sentence-level `SourceBlock`s for a single spine XHTML document.
pub fn index_spine_document(
    content: &str,
    spine_href: &str,
    normalized_zip_path: &str,
    spine_index: usize,
    book_id: &str,
    book_hash: &str,
) -> SpineDocIndexed {
    let doc = HtmlDoc::parse(content);
    let candidates = select_chapter_elements(&doc);

    let chapter_title = candidates
        .iter()
        .find(|&&nid| {
            doc.element(nid)
                .map(|el| is_heading_tag(&el.local_name))
                .unwrap_or(false)
        })
        .map(|&nid| normalize_source_text(&collect_cleaned_block_text(&doc, nid)))
        .unwrap_or_default();

    let hash_prefix: String = book_hash.chars().take(8).collect();
    let mut quote_occurrences: HashMap<String, i64> = HashMap::new();
    let mut blocks = Vec::new();

    for (block_index, &node_id) in candidates.iter().enumerate() {
        let cleaned = collect_cleaned_block_text(&doc, node_id);
        let sentences = if is_folio_code_block(&doc, node_id) {
            segment_code_block(&cleaned)
        } else {
            segment_sentences(&cleaned)
        };
        if sentences.is_empty() {
            continue;
        }
        let xpath = doc.element_xpath(node_id);
        for (sentence_index, text_quote) in sentences.into_iter().enumerate() {
            let text_hash = compute_sha256_hex(&text_quote);
            let occurrence = *quote_occurrences.get(&text_quote).unwrap_or(&0);
            quote_occurrences.insert(text_quote.clone(), occurrence + 1);
            let id = format!(
                "src_{}_{}_{}_{}_{}",
                hash_prefix,
                spine_index,
                block_index,
                sentence_index,
                &text_hash[..10]
            );
            blocks.push(SourceBlock {
                id,
                book_id: book_id.to_string(),
                book_hash: book_hash.to_string(),
                chapter_id: format!("spine_{spine_index}"),
                chapter_index: spine_index as i64,
                chapter_title: chapter_title.clone(),
                logical_chapter_title: chapter_title.clone(),
                spine_href: spine_href.to_string(),
                block_index: block_index as i64,
                sentence_index: sentence_index as i64,
                occurrence,
                xpath: xpath.clone(),
                text_quote,
                text_hash,
                cfi_start: None,
                cfi_end: None,
            });
        }
    }

    SpineDocIndexed {
        spine_index,
        spine_href: spine_href.to_string(),
        normalized_zip_path: normalized_zip_path.to_string(),
        doc,
        candidate_nodes: candidates,
        blocks,
    }
}

struct ChapterBoundary {
    id: String,
    title: String,
    depth: i64,
    from_toc: bool,
}

const FALLBACK_SPLIT_MAX_NON_EMPTY_SPINES: usize = 3;
const FALLBACK_SPLIT_MIN_BLOCKS_PER_SPINE: usize = 250;
const FALLBACK_HEADING_MAX_CHARS: usize = 80;
const FALLBACK_PARA_HEADING_MAX_CHARS: usize = 48;

fn is_cjk_numeral(ch: char) -> bool {
    matches!(
        ch,
        '零' | '〇' | '一' | '二' | '两' | '三' | '四' | '五' | '六' | '七' | '八' | '九'
            | '十' | '百' | '千' | '万' | '0'..='9'
    )
}

fn is_heading_separator(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ':' | '：' | '·' | '-' | '—' | '–' | '.' | '、' | '　' | '(' | '（' | '[' | '【'
        )
}

/// Detect standalone chapter heading paragraphs such as `第一章 ...`, `第3回`, `Chapter 1 ...`, `Part II`.
fn looks_like_standalone_chapter_heading(text: &str) -> bool {
    let trimmed = text.trim();
    let char_count = trimmed.chars().count();
    if char_count < 2 || char_count > FALLBACK_PARA_HEADING_MAX_CHARS {
        return false;
    }
    if matches!(trimmed.chars().last(), Some('。' | '！' | '？' | '!' | '?' | ';' | '；')) {
        return false;
    }

    // Chinese: `第[零一二...0-9]+[章回部编卷篇讲]`
    if let Some(rest) = trimmed.strip_prefix('第') {
        let mut chars = rest.chars().peekable();
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        let mut saw_num = false;
        while chars.peek().is_some_and(|&c| is_cjk_numeral(c)) {
            saw_num = true;
            chars.next();
        }
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        if saw_num {
            if let Some(unit) = chars.next() {
                if matches!(unit, '章' | '回' | '部' | '编' | '卷' | '篇' | '讲') {
                    return match chars.peek() {
                        None => true,
                        Some(&next) => is_heading_separator(next) || (unit == '部' && next == '分'),
                    };
                }
            }
        }
    }

    // English: `Chapter <N>` / `Part <N|Roman>`
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["chapter ", "chapter\t", "part ", "part\t"] {
        if let Some(after) = lower.strip_prefix(prefix) {
            let token_end = after
                .find(|c: char| is_heading_separator(c))
                .unwrap_or(after.len());
            let token = &after[..token_end];
            let valid_num = !token.is_empty()
                && (token.chars().all(|c| c.is_ascii_digit())
                    || token
                        .chars()
                        .all(|c| matches!(c, 'i' | 'v' | 'x' | 'l' | 'c' | 'd' | 'm')));
            if valid_num {
                return true;
            }
        }
    }

    false
}

/// Fallback chapter detection strictly for TOC-less books jammed into 1-3 oversized HTML files.
fn detect_fallback_heading_boundaries(
    spine_docs: &[SpineDocIndexed],
    all_blocks: &[SourceBlock],
) -> HashMap<usize, ChapterBoundary> {
    let mut out = HashMap::new();
    let non_empty_spines = spine_docs.iter().filter(|sd| !sd.blocks.is_empty()).count();
    if non_empty_spines == 0 || non_empty_spines > FALLBACK_SPLIT_MAX_NON_EMPTY_SPINES {
        return out;
    }

    for sd in spine_docs {
        if sd.blocks.len() < FALLBACK_SPLIT_MIN_BLOCKS_PER_SPINE {
            continue;
        }

        let mut h1_hits: Vec<(usize, String)> = Vec::new();
        let mut h2_hits: Vec<(usize, String)> = Vec::new();
        let mut h3_hits: Vec<(usize, String)> = Vec::new();
        let mut para_hits: Vec<(usize, String)> = Vec::new();

        for (block_index, &node_id) in sd.candidate_nodes.iter().enumerate() {
            let Some(el) = sd.doc.element(node_id) else {
                continue;
            };
            let title = normalize_source_text(&collect_cleaned_block_text(&sd.doc, node_id));
            let char_len = title.chars().count();
            if char_len == 0 || char_len > FALLBACK_HEADING_MAX_CHARS {
                continue;
            }
            match el.local_name.as_str() {
                "h1" => h1_hits.push((block_index, title)),
                "h2" => h2_hits.push((block_index, title)),
                "h3" => h3_hits.push((block_index, title)),
                "p" if looks_like_standalone_chapter_heading(&title) => {
                    para_hits.push((block_index, title));
                }
                _ => {}
            }
        }

        let chosen = [h1_hits, h2_hits, h3_hits, para_hits]
            .into_iter()
            .find(|hits| hits.len() >= 2 && hits.len().saturating_mul(8) <= sd.blocks.len());

        let Some(hits) = chosen else {
            continue;
        };

        let spine_idx = sd.spine_index as i64;
        for (block_index, title) in hits {
            let start = all_blocks.partition_point(|b| {
                (b.chapter_index, b.block_index) < (spine_idx, block_index as i64)
            });
            if start < all_blocks.len() && all_blocks[start].chapter_index == spine_idx {
                out.insert(
                    start,
                    ChapterBoundary {
                        id: format!("auto_{}", all_blocks[start].id),
                        title,
                        depth: 0,
                        from_toc: false,
                    },
                );
            }
        }
    }

    out
}

/// Align `SourceBlock`s across all spine documents with NAV/NCX TOC entries and build
/// logical `Chapter` rows in reading order (mirrors Koodo `extractEpubSourceBlocks`).
pub fn assign_logical_chapters(
    book_id: &str,
    spine_docs: Vec<SpineDocIndexed>,
    toc_links: &[TocLink],
) -> (Vec<Chapter>, Vec<SourceBlock>) {
    let mut all_blocks: Vec<SourceBlock> = Vec::new();
    for sd in &spine_docs {
        all_blocks.extend(sd.blocks.iter().cloned());
    }

    let mut boundaries: HashMap<usize, ChapterBoundary> = HashMap::new();

    for sd in &spine_docs {
        let ranks = sd.doc.pre_order_ranks();
        let spine_idx = sd.spine_index as i64;
        for link in toc_links {
            if link.href.is_empty() || link.title.is_empty() {
                continue;
            }
            let Ok(link_zip_path) = normalize_zip_path(&link.base_dir, &link.href) else {
                continue;
            };
            if !link_zip_path.eq_ignore_ascii_case(&sd.normalized_zip_path) {
                continue;
            }
            let (_, fragment) = split_href_fragment(&link.href);
            let block_index_opt = match fragment {
                Some(ref frag) => match sd.doc.find_by_id(frag) {
                    Some(target_id) => {
                        let target_rank = ranks[target_id];
                        sd.candidate_nodes.iter().position(|&el_id| {
                            el_id == target_id
                                || sd.doc.is_ancestor(target_id, el_id)
                                || sd.doc.is_ancestor(el_id, target_id)
                                || ranks[el_id] > target_rank
                        })
                    }
                    // Allow pure-image / empty spine title pages whose fragment anchor was dropped
                    // to still forward-resolve to the next text-bearing spine document.
                    None if sd.blocks.is_empty() => None,
                    None => continue,
                },
                None => Some(0),
            };

            // Resolve to the first SourceBlock at/after the target position in reading order.
            // If the TOC points to an image-only chapter title page (0 text blocks, e.g.
            // `<h1><img/></h1>`) or an anchor past the last text block in this spine doc,
            // carry the boundary forward to the first text block of the next spine doc.
            let start = match block_index_opt {
                Some(block_index) => all_blocks.partition_point(|b| {
                    (b.chapter_index, b.block_index) < (spine_idx, block_index as i64)
                }),
                None => all_blocks.partition_point(|b| b.chapter_index <= spine_idx),
            };
            if start >= all_blocks.len() {
                continue;
            }
            let chapter_id = format!("toc_{}", all_blocks[start].id);
            boundaries.insert(
                start,
                ChapterBoundary {
                    id: chapter_id,
                    title: link.title.clone(),
                    depth: link.depth,
                    from_toc: true,
                },
            );
        }
    }

    if boundaries.is_empty() {
        boundaries = detect_fallback_heading_boundaries(&spine_docs, &all_blocks);
    }

    let mut current: Option<(String, String, i64, bool)> = None;
    let mut chapter_order: Vec<String> = Vec::new();
    let mut chapter_map: HashMap<String, Chapter> = HashMap::new();

    for (idx, block) in all_blocks.iter_mut().enumerate() {
        if let Some(boundary) = boundaries.get(&idx) {
            current = Some((
                boundary.id.clone(),
                boundary.title.clone(),
                boundary.depth,
                boundary.from_toc,
            ));
        }

        let (logical_id, logical_title, depth, from_toc) = match &current {
            Some((id, title, depth, from_toc)) => (id.clone(), title.clone(), *depth, *from_toc),
            None => (
                format!("spine_{}", block.chapter_index),
                block.chapter_title.clone(),
                0,
                false,
            ),
        };

        block.chapter_id = logical_id.clone();
        block.logical_chapter_title = logical_title.clone();

        if let Some(ch) = chapter_map.get_mut(&logical_id) {
            ch.block_count += 1;
        } else {
            let display_title = if !logical_title.is_empty() {
                logical_title
            } else if !block.chapter_title.is_empty() {
                block.chapter_title.clone()
            } else {
                format!("第 {} 节", block.chapter_index + 1)
            };
            chapter_order.push(logical_id.clone());
            chapter_map.insert(
                logical_id.clone(),
                Chapter {
                    id: logical_id,
                    book_id: book_id.to_string(),
                    spine_index: block.chapter_index,
                    spine_href: block.spine_href.clone(),
                    title: display_title,
                    depth,
                    from_toc,
                    block_count: 1,
                    summarized: false,
                },
            );
        }
    }

    let chapters = chapter_order
        .into_iter()
        .filter_map(|id| chapter_map.remove(&id))
        .collect();

    (chapters, all_blocks)
}
