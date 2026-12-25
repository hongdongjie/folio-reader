use crate::ai::validator::{compact_summary_citations, SummaryValidationResult};
use crate::contracts::{BookFigure, SourceBlock, SummaryBatch, SummaryBatchItem, SummaryCitation};
use crate::epub::{decode_folio_epub_url, encode_folio_epub_url, FOLIO_EPUB_SCHEME};
use std::collections::{BTreeMap, HashMap, HashSet};

const TRAILING_PUNCT_CHARS: &[char] = &[
    '。', '；', '，', '！', '？', '：', '、', '”', '’', '）', '】', '》', '」', '』', '.', ',',
    ';', ':', '!', '?', ')', '"', '\'',
];

const SENTENCE_END_PUNCT_CHARS: &[char] = &[
    '。', '！', '？', '；', '”', '’', '）', '】', '》', '」', '』', '.', '!', '?', ';', ')', '"',
    '\'',
];

fn is_trailing_punct(ch: char) -> bool {
    TRAILING_PUNCT_CHARS.contains(&ch)
}

fn is_sentence_end_punct(ch: char) -> bool {
    SENTENCE_END_PUNCT_CHARS.contains(&ch)
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF
            | 0x3400..=0x4DBF
            | 0x3000..=0x303F
            | 0xFF00..=0xFFEF
            | 0x20000..=0x2A6DF
    )
}

/// Formats a compact citation badge like `[s1]`, `[s2-s5]`, or `[s1,s3-s5,s9]` from 1-based indices.
pub fn format_source_indices_compact(indices: &[usize]) -> String {
    let mut unique: Vec<usize> = Vec::new();
    for &idx in indices {
        if idx > 0 && !unique.contains(&idx) {
            unique.push(idx);
        }
    }
    if unique.is_empty() {
        return String::new();
    }
    unique.sort_unstable();

    let mut parts: Vec<String> = Vec::new();
    let mut start = unique[0];
    let mut prev = unique[0];
    for &idx in &unique[1..] {
        if idx == prev + 1 {
            prev = idx;
        } else {
            if prev > start + 1 {
                parts.push(format!("s{start}-s{prev}"));
            } else if prev == start + 1 {
                parts.push(format!("s{start},s{prev}"));
            } else {
                parts.push(format!("s{start}"));
            }
            start = idx;
            prev = idx;
        }
    }
    if prev > start + 1 {
        parts.push(format!("s{start}-s{prev}"));
    } else if prev == start + 1 {
        parts.push(format!("s{start},s{prev}"));
    } else {
        parts.push(format!("s{start}"));
    }

    format!("[{}]", parts.join(","))
}

/// Selects figures belonging to `sources`'s block span in deterministic reading order.
pub fn select_figures_for_sources<'a>(
    sources: &[&SourceBlock],
    all_figures: &'a [BookFigure],
    full_chapter_sources: Option<&[SourceBlock]>,
) -> Vec<&'a BookFigure> {
    if sources.is_empty() || all_figures.is_empty() {
        return Vec::new();
    }

    let chapter_ids: HashSet<&str> = sources.iter().map(|s| s.chapter_id.as_str()).collect();
    let mut spine_ranges: HashMap<(String, i64), (i64, i64)> = HashMap::new();
    for sb in sources {
        spine_ranges
            .entry((sb.chapter_id.clone(), sb.chapter_index))
            .and_modify(|(min_b, max_b)| {
                if sb.block_index < *min_b {
                    *min_b = sb.block_index;
                }
                if sb.block_index > *max_b {
                    *max_b = sb.block_index;
                }
            })
            .or_insert((sb.block_index, sb.block_index));
    }

    let mut first_block_by_chapter_spine: HashMap<(String, i64), i64> = HashMap::new();
    if let Some(full) = full_chapter_sources {
        for sb in full {
            if !chapter_ids.contains(sb.chapter_id.as_str()) {
                continue;
            }
            first_block_by_chapter_spine
                .entry((sb.chapter_id.clone(), sb.chapter_index))
                .and_modify(|min_b| {
                    if sb.block_index < *min_b {
                        *min_b = sb.block_index;
                    }
                })
                .or_insert(sb.block_index);
        }
    }

    let mut selected: Vec<&'a BookFigure> = all_figures
        .iter()
        .filter(|fig| {
            if !chapter_ids.contains(fig.chapter_id.as_str()) {
                return false;
            }
            let key = (fig.chapter_id.clone(), fig.spine_index);
            let Some(&(min_b, max_b)) = spine_ranges.get(&key) else {
                return false;
            };
            if fig.after_block_index < 0 {
                match first_block_by_chapter_spine.get(&key) {
                    Some(&first_b) => min_b <= first_b,
                    None => min_b <= 1,
                }
            } else {
                fig.after_block_index >= min_b && fig.after_block_index <= max_b
            }
        })
        .collect();

    selected.sort_by(|a, b| {
        (a.spine_index, a.after_block_index, a.order_in_gap, a.id.as_str()).cmp(&(
            b.spine_index,
            b.after_block_index,
            b.order_in_gap,
            b.id.as_str(),
        ))
    });
    selected
}

/// Deterministic figure selection for a summary batch (`extract` vs `chapterMerge`).
/// Used identically during workspace/ZIP export and result import validation so `img1..imgM`
/// numbering is guaranteed to match 1:1.
pub fn select_figures_for_batch<'a>(
    batch: &SummaryBatch,
    batch_sources: &[&SourceBlock],
    all_sources: &[SourceBlock],
    all_figures: &'a [BookFigure],
) -> Vec<&'a BookFigure> {
    if all_figures.is_empty() {
        return Vec::new();
    }
    if batch.kind == "chapterMerge" {
        let mut selected: Vec<&'a BookFigure> = all_figures
            .iter()
            .filter(|fig| fig.chapter_id == batch.chapter_id)
            .collect();
        selected.sort_by(|a, b| {
            (a.spine_index, a.after_block_index, a.order_in_gap, a.id.as_str()).cmp(&(
                b.spine_index,
                b.after_block_index,
                b.order_in_gap,
                b.id.as_str(),
            ))
        });
        selected
    } else {
        select_figures_for_sources(batch_sources, all_figures, Some(all_sources))
    }
}

/// Renders ordered sentence-level `SourceBlock`s as paragraph-preserved minimal numbered text
/// (`[s1] ... [s2] ...`) for AI consumption (~85% fewer tokens than raw 16-field JSONL).
pub fn format_source_blocks_as_text(
    sources: &[&SourceBlock],
    chapter_title: Option<&str>,
) -> String {
    format_source_blocks_as_text_with_figures(sources, &[], chapter_title, None)
}

fn format_figure_marker_line(
    num: usize,
    fig: &BookFigure,
    exported_files: Option<&HashMap<usize, String>>,
) -> String {
    let cap = fig.caption.trim();
    let alt = fig.alt.trim();
    let mut parts: Vec<String> = Vec::new();
    if !cap.is_empty() {
        parts.push(format!("图注：{cap}"));
    }
    if !alt.is_empty() && alt != cap {
        parts.push(format!("说明：{alt}"));
    }
    if parts.is_empty() {
        parts.push("无文字图注".to_string());
    }
    if let Some(files) = exported_files {
        if let Some(fname) = files.get(&num) {
            parts.push(format!("文件：./images/{fname}"));
        }
    }
    format!("[img{num}] 原书插图（{}）", parts.join("；"))
}

/// Renders `SourceBlock`s with inline `[imgK]` EPUB figure anchors positioned in reading order.
/// When `exported_files` is `Some`, includes `./images/<filename>` hints for exported figures.
pub fn format_source_blocks_as_text_with_figures(
    sources: &[&SourceBlock],
    figures: &[&BookFigure],
    chapter_title: Option<&str>,
    exported_files: Option<&HashMap<usize, String>>,
) -> String {
    if sources.is_empty() {
        return String::new();
    }

    let mut out = String::new();
    let ch_label = chapter_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let img_suffix = if figures.is_empty() {
        String::new()
    } else {
        format!(" | 合法原书插图编号：img1..img{}", figures.len())
    };
    if !ch_label.is_empty() {
        out.push_str(&format!(
            "<!-- 章节：{} | 合法来源编号：s1..s{}{} -->\n\n",
            ch_label.replace("-->", "-- >"),
            sources.len(),
            img_suffix
        ));
    } else {
        out.push_str(&format!(
            "<!-- 合法来源编号：s1..s{}{} -->\n\n",
            sources.len(),
            img_suffix
        ));
    }

    // Group sentences into natural paragraphs in order
    let mut paragraphs: Vec<((i64, i64), Vec<(usize, &SourceBlock)>)> = Vec::new();
    for (idx, sb) in sources.iter().enumerate() {
        let key = (sb.chapter_index, sb.block_index);
        if paragraphs.last().is_some_and(|(k, _)| *k == key) {
            paragraphs.last_mut().unwrap().1.push((idx + 1, *sb));
        } else {
            paragraphs.push((key, vec![(idx + 1, *sb)]));
        }
    }

    let mut emitted_fig = vec![false; figures.len()];
    let mut has_emitted_any = false;
    let push_block = |out: &mut String, has_any: &mut bool, text: &str| {
        if *has_any {
            out.push_str("\n\n");
        }
        out.push_str(text);
        *has_any = true;
    };

    for ((spine, blk), sents) in paragraphs {
        // Emit any un-emitted figures placed before this paragraph
        for (f_idx, fig) in figures.iter().enumerate() {
            if emitted_fig[f_idx] {
                continue;
            }
            if (fig.spine_index, fig.after_block_index) < (spine, blk) {
                let marker = format_figure_marker_line(f_idx + 1, fig, exported_files);
                push_block(&mut out, &mut has_emitted_any, &marker);
                emitted_fig[f_idx] = true;
            }
        }

        let para_text = sents
            .iter()
            .map(|(num, sb)| format!("[s{num}] {}", sb.text_quote.trim()))
            .collect::<Vec<_>>()
            .join(" ");
        push_block(&mut out, &mut has_emitted_any, &para_text);

        // Emit figures anchored directly after this paragraph
        for (f_idx, fig) in figures.iter().enumerate() {
            if emitted_fig[f_idx] {
                continue;
            }
            if fig.spine_index == spine && fig.after_block_index == blk {
                let marker = format_figure_marker_line(f_idx + 1, fig, exported_files);
                push_block(&mut out, &mut has_emitted_any, &marker);
                emitted_fig[f_idx] = true;
            }
        }
    }

    // Emit any trailing un-emitted figures (e.g. in chapterMerge after last cited block)
    for (f_idx, fig) in figures.iter().enumerate() {
        if !emitted_fig[f_idx] {
            let marker = format_figure_marker_line(f_idx + 1, fig, exported_files);
            push_block(&mut out, &mut has_emitted_any, &marker);
            emitted_fig[f_idx] = true;
        }
    }

    out.push('\n');
    out
}

/// Renders prior batch `SummaryBatchItem`s back into native Markdown with `[sN]` citations
/// for `chapterMerge` batches so merge input and output share the exact same lightweight format.
pub fn format_notes_as_markdown(
    notes: &[SummaryBatchItem],
    sources: &[&SourceBlock],
) -> String {
    format_notes_as_markdown_with_figures(notes, sources, &[])
}

/// Rewrites `folio-epub://...` image links in a Markdown body back to short `imgK` references
/// according to the provided `figures` slice.
fn rewrite_folio_epub_urls_to_img_refs(body: &str, figures: &[&BookFigure]) -> String {
    if figures.is_empty() || !body.contains(FOLIO_EPUB_SCHEME) {
        return body.to_string();
    }
    let zip_to_num: HashMap<String, usize> = figures
        .iter()
        .enumerate()
        .map(|(idx, f)| (f.zip_path.to_ascii_lowercase(), idx + 1))
        .collect();

    let mut out = String::with_capacity(body.len());
    let mut cursor = 0usize;
    let bytes = body.as_bytes();
    while cursor < body.len() {
        if bytes[cursor] == b'!' && cursor + 1 < body.len() && bytes[cursor + 1] == b'[' {
            if let Some((alt, dest, end_idx)) = try_scan_markdown_image_at(body, cursor) {
                if let Ok(zip_path) = decode_folio_epub_url(dest) {
                    if let Some(&num) = zip_to_num.get(&zip_path.to_ascii_lowercase()) {
                        out.push_str(&format!("![{alt}](img{num})"));
                        cursor = end_idx;
                        continue;
                    }
                }
            }
        }
        let ch = body[cursor..].chars().next().unwrap();
        out.push(ch);
        cursor += ch.len_utf8();
    }
    out
}

/// Renders prior batch `SummaryBatchItem`s back into native Markdown with `[sN]` citations and
/// `imgK` figure references (symmetrically reversing `folio-epub://...` storage URLs).
pub fn format_notes_as_markdown_with_figures(
    notes: &[SummaryBatchItem],
    sources: &[&SourceBlock],
    figures: &[&BookFigure],
) -> String {
    if notes.is_empty() {
        return String::new();
    }

    let sid_to_num: HashMap<&str, usize> = sources
        .iter()
        .enumerate()
        .map(|(idx, sb)| (sb.id.as_str(), idx + 1))
        .collect();

    let mut blocks: Vec<String> = Vec::with_capacity(notes.len());
    for item in notes {
        let heading = if item.level == 6 {
            format!("###### {}", item.title.trim())
        } else {
            format!("##### {}【{}】", item.title.trim(), item.topic_label.trim())
        };

        let mut insertions: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        let mut fallback_nums: Vec<usize> = Vec::new();
        for cit in &item.citations {
            let nums: Vec<usize> = cit
                .source_ids
                .iter()
                .filter_map(|sid| sid_to_num.get(sid.as_str()).copied())
                .collect();
            if nums.is_empty() {
                continue;
            }
            if let Some(start) = item.body.find(&cit.after) {
                let end = start + cit.after.len();
                let entry = insertions.entry(end).or_default();
                for n in nums {
                    if !entry.contains(&n) {
                        entry.push(n);
                    }
                }
            } else {
                for n in nums {
                    if !fallback_nums.contains(&n) {
                        fallback_nums.push(n);
                    }
                }
            }
        }

        let mut rendered_body = item.body.clone();
        for (pos, nums) in insertions.into_iter().rev() {
            if pos <= rendered_body.len() && rendered_body.is_char_boundary(pos) {
                let badge = format_source_indices_compact(&nums);
                rendered_body.insert_str(pos, &badge);
            }
        }
        if !fallback_nums.is_empty() {
            let badge = format_source_indices_compact(&fallback_nums);
            rendered_body.push_str(&badge);
        }

        let with_img_refs = rewrite_folio_epub_urls_to_img_refs(&rendered_body, figures);
        blocks.push(format!("{heading}\n\n{}", with_img_refs.trim()));
    }

    format!("{}\n", blocks.join("\n\n"))
}

/// Extracts all unique `zip_path`s referenced via `folio-epub://...` inside a Markdown body.
pub fn extract_folio_epub_zip_paths(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    if !body.contains(FOLIO_EPUB_SCHEME) {
        return out;
    }
    let bytes = body.as_bytes();
    let mut cursor = 0usize;
    while cursor < body.len() {
        if bytes[cursor] == b'!' && cursor + 1 < body.len() && bytes[cursor + 1] == b'[' {
            if let Some((_, dest, end_idx)) = try_scan_markdown_image_at(body, cursor) {
                if let Ok(zp) = decode_folio_epub_url(dest) {
                    if !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&zp)) {
                        out.push(zp);
                    }
                }
                cursor = end_idx;
                continue;
            }
        }
        let ch = body[cursor..].chars().next().unwrap();
        cursor += ch.len_utf8();
    }
    out
}

/// Strips a single outermost Markdown code fence (e.g. ```markdown ... ```) if the entire
/// document is wrapped in one.
fn strip_outer_markdown_fence(input: &str) -> &str {
    let trimmed = input.trim();
    let Some(first_nl) = trimmed.find('\n') else {
        return trimmed;
    };
    let first_line = trimmed[..first_nl].trim();
    let fence_char = if first_line.starts_with("```") {
        '`'
    } else if first_line.starts_with("~~~") {
        '~'
    } else {
        return trimmed;
    };
    let fence_len = first_line
        .chars()
        .take_while(|&c| c == fence_char)
        .count();
    if fence_len < 3 {
        return trimmed;
    }
    let after_fence = first_line[fence_len..].trim();
    if after_fence.chars().any(|c| c == fence_char) {
        return trimmed;
    }

    let rest = &trimmed[first_nl + 1..];
    let Some(last_nl) = rest.rfind('\n') else {
        // Only two lines: opening fence + closing fence
        let closing = rest.trim();
        if closing.len() >= fence_len && closing.chars().all(|c| c == fence_char) {
            return "";
        }
        return trimmed;
    };
    let last_line = rest[last_nl + 1..].trim();
    if last_line.len() < fence_len || !last_line.chars().all(|c| c == fence_char) {
        return trimmed;
    }

    let inner = &rest[..last_nl];
    // Ensure the outer fence wasn't already closed earlier in the document
    let mut nested_open = false;
    for line in inner.lines() {
        let t = line.trim();
        if t.len() >= fence_len && t.chars().take_while(|&c| c == fence_char).count() >= fence_len {
            let tail = t.trim_start_matches(fence_char).trim();
            if !nested_open && tail.is_empty() {
                return trimmed;
            }
            nested_open = !nested_open;
        }
    }
    if nested_open {
        return trimmed;
    }
    inner.trim()
}

fn is_html_comment_only(line: &str) -> bool {
    let t = line.trim();
    t.starts_with("<!--") && t.ends_with("-->") && t.len() >= 7
}

fn fence_marker(line: &str) -> Option<(char, usize)> {
    let leading_spaces = line.chars().take_while(|&c| c == ' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    let ch = rest.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let count = rest.chars().take_while(|&c| c == ch).count();
    if count >= 3 {
        Some((ch, count))
    } else {
        None
    }
}

fn parse_markdown_heading_line(line: &str) -> Option<(usize, &str)> {
    let trimmed = line.trim_start_matches(' ');
    if line.len() - trimmed.len() > 3 || !trimmed.starts_with('#') {
        return None;
    }
    let hashes = trimmed.chars().take_while(|&c| c == '#').count();
    let after = &trimmed[hashes..];
    if after.is_empty() || !after.starts_with([' ', '\t']) {
        return None;
    }
    let text = after.trim().trim_end_matches('#').trim();
    Some((hashes, text))
}

fn split_title_and_topic(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if !trimmed.ends_with('】') {
        return None;
    }
    let close_idx = trimmed.len() - '】'.len_utf8();
    let open_idx = trimmed[..close_idx].rfind('【')?;
    let title = trimmed[..open_idx].trim();
    let topic = trimmed[open_idx + '【'.len_utf8()..close_idx].trim();
    if title.is_empty() || topic.is_empty() {
        return None;
    }
    Some((title.to_string(), topic.to_string()))
}

fn strip_optional_topic_suffix(raw: &str) -> String {
    if let Some((title, _)) = split_title_and_topic(raw) {
        title
    } else {
        raw.trim().to_string()
    }
}

fn looks_like_source_citation_bracket(inner: &str) -> bool {
    let t = inner.trim();
    let mut chars = t.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !matches!(first, 's' | 'S') {
        return false;
    }
    let Some(second) = chars.next() else {
        return false;
    };
    if !second.is_ascii_digit() {
        return false;
    }
    // Distinguish `[s1,s2-s4]` from prose like `[s100px]` or `[s1 explanation]`
    t.chars().all(|c| {
        c.is_ascii_digit()
            || matches!(
                c,
                's' | 'S' | ',' | '，' | '、' | '-' | '–' | '—' | '~' | ' ' | '\t'
            )
    })
}

fn parse_source_citation_spec(inner: &str, max_source: usize) -> Result<Vec<usize>, String> {
    let trimmed = inner.trim();
    let mut out: Vec<usize> = Vec::new();
    for raw_part in trimmed.split([',', '，', '、']) {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err(format!("引用角标 [{trimmed}] 包含空编号项"));
        }
        let range_split: Vec<&str> = part.split(['-', '–', '—', '~']).collect();
        if range_split.len() == 1 {
            let num = parse_single_source_num(range_split[0], trimmed, max_source)?;
            if !out.contains(&num) {
                out.push(num);
            }
        } else if range_split.len() == 2 {
            let start = parse_single_source_num(range_split[0], trimmed, max_source)?;
            let end = parse_single_source_num(range_split[1], trimmed, max_source)?;
            if end < start {
                return Err(format!("引用角标 [{trimmed}] 的范围顺序倒置（s{start}-s{end}）"));
            }
            if end - start > 500 {
                return Err(format!("引用角标 [{trimmed}] 的范围过大（s{start}-s{end}）"));
            }
            for n in start..=end {
                if !out.contains(&n) {
                    out.push(n);
                }
            }
        } else {
            return Err(format!("引用角标 [{trimmed}] 格式无效"));
        }
    }
    if out.is_empty() {
        return Err(format!("引用角标 [{trimmed}] 未解析到有效编号"));
    }
    Ok(out)
}

fn parse_single_source_num(token: &str, full_spec: &str, max_source: usize) -> Result<usize, String> {
    let t = token.trim();
    let digits = t
        .strip_prefix('s')
        .or_else(|| t.strip_prefix('S'))
        .unwrap_or(t)
        .trim();
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("引用角标 [{full_spec}] 包含非法编号「{t}」"));
    }
    let num: usize = digits
        .parse()
        .map_err(|_| format!("引用角标 [{full_spec}] 编号溢出"))?;
    if num == 0 || num > max_source {
        return Err(format!(
            "引用角标 [{full_spec}] 中的 s{num} 超出合法范围（本批仅支持 s1..s{max_source}）"
        ));
    }
    Ok(num)
}

/// Scans an optional `[s...]` bracket at byte offset `start` of `line`.
/// Returns `Ok(Some((end_byte, nums)))` if a source citation bracket starts here,
/// `Ok(None)` if it is ordinary text, or `Err(msg)` if it is a malformed/out-of-range citation.
fn try_scan_citation_at(
    line: &str,
    start: usize,
    max_source: usize,
) -> Result<Option<(usize, Vec<usize>)>, String> {
    if !line[start..].starts_with('[') {
        return Ok(None);
    }
    let after_open = start + 1;
    let Some(rel_close) = line[after_open..].find(']') else {
        return Ok(None);
    };
    let inner = &line[after_open..after_open + rel_close];
    if inner.contains('[') || inner.contains('\n') {
        return Ok(None);
    }
    if !looks_like_source_citation_bracket(inner) {
        return Ok(None);
    }
    let nums = parse_source_citation_spec(inner, max_source)?;
    Ok(Some((after_open + rel_close + 1, nums)))
}

fn trim_trailing_inline_spaces(buf: &mut String, line_start: usize) {
    while buf.len() > line_start && buf.ends_with([' ', '\t']) {
        buf.pop();
    }
}

struct ExtractedBody {
    body: String,
    anchors: Vec<(usize, Vec<usize>)>,
}

/// Scans a Markdown image `![alt](dest)` starting at `start` (where `text[start..]` begins with `![`).
/// Returns `Some((alt, dest_trimmed, end_byte))` on match.
fn try_scan_markdown_image_at(text: &str, start: usize) -> Option<(&str, &str, usize)> {
    let rest = &text[start..];
    if !rest.starts_with("![") {
        return None;
    }
    let after_bang = &rest[2..];
    let mut escaped = false;
    let mut close_bracket = None;
    for (idx, ch) in after_bang.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '\n' {
            return None;
        }
        if ch == ']' {
            close_bracket = Some(idx);
            break;
        }
    }
    let cb = close_bracket?;
    let alt = &after_bang[..cb];
    let after_bracket = &after_bang[cb + 1..];
    if !after_bracket.starts_with('(') {
        return None;
    }
    let after_paren = &after_bracket[1..];
    let mut esc2 = false;
    let mut close_paren = None;
    let mut paren_depth = 0usize;
    for (idx, ch) in after_paren.char_indices() {
        if esc2 {
            esc2 = false;
            continue;
        }
        if ch == '\\' {
            esc2 = true;
            continue;
        }
        if ch == '\n' {
            return None;
        }
        if ch == '(' {
            paren_depth += 1;
        } else if ch == ')' {
            if paren_depth == 0 {
                close_paren = Some(idx);
                break;
            }
            paren_depth -= 1;
        }
    }
    let cp = close_paren?;
    let raw_dest = after_paren[..cp].trim();
    let dest = raw_dest
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(raw_dest)
        .trim();
    let consumed = 2 + cb + 1 + 1 + cp + 1;
    Some((alt, dest, start + consumed))
}

fn parse_img_ref_number(dest: &str) -> Option<usize> {
    let trimmed = dest.trim();
    let lower = trimmed.to_ascii_lowercase();
    // Accept `img1`, `./images/img1`, `images/img1`, `./images/img1.png`, `images/img1.jpg`
    let after_dir = lower
        .strip_prefix("./images/")
        .or_else(|| lower.strip_prefix("images/"))
        .unwrap_or(&lower);
    let stem = match after_dir.split_once('.') {
        Some((s, ext))
            if !ext.is_empty() && ext.chars().all(|c| c.is_ascii_alphanumeric()) =>
        {
            s
        }
        None => after_dir,
        _ => return None,
    };
    let digits = stem.strip_prefix("img")?;
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()
}

fn resolve_markdown_image_figure<'a>(
    dest: &str,
    figures: &[&'a BookFigure],
    title: &str,
) -> Result<&'a BookFigure, String> {
    if figures.is_empty() {
        return Err(format!(
            "笔记块「{title}」包含图片链接「{dest}」，但本批原文没有可引用的原书插图"
        ));
    }
    if let Some(num) = parse_img_ref_number(dest) {
        if num == 0 || num > figures.len() {
            return Err(format!(
                "笔记块「{title}」引用了越界图片编号「{dest}」（本批仅支持 img1..img{}）",
                figures.len()
            ));
        }
        return Ok(figures[num - 1]);
    }
    if dest.starts_with(FOLIO_EPUB_SCHEME) {
        if let Ok(zp) = decode_folio_epub_url(dest) {
            if let Some(&fig) = figures
                .iter()
                .find(|f| f.zip_path.eq_ignore_ascii_case(&zp))
            {
                return Ok(fig);
            }
        }
    }
    Err(format!(
        "笔记块「{title}」包含非法图片链接「{dest}」，仅允许引用本批原书插图（img1..img{}）",
        figures.len()
    ))
}

fn sanitize_image_alt(raw_alt: &str, fig: &BookFigure) -> String {
    let cleaned = raw_alt.trim().replace('\n', " ").replace('\r', " ");
    let chosen = if !cleaned.is_empty() {
        cleaned
    } else if !fig.caption.trim().is_empty() {
        fig.caption.trim().to_string()
    } else {
        fig.alt.trim().to_string()
    };
    chosen.replace(']', "\\]")
}

fn is_standalone_image_line(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with("![") {
        return false;
    }
    let Some((_, _, end_idx)) = try_scan_markdown_image_at(trimmed, 0) else {
        return false;
    };
    let tail = trimmed[end_idx..].trim();
    if tail.is_empty() {
        return true;
    }
    // Also treat `![caption](img1) [s2]` as a standalone image line
    tail.starts_with('[') && tail.ends_with(']')
}

fn extract_body_and_citations(
    raw_body: &str,
    title: &str,
    max_source: usize,
    figures: &[&BookFigure],
) -> Result<ExtractedBody, String> {
    let trimmed_body = raw_body.trim();
    if trimmed_body.is_empty() {
        return Err(format!("笔记块「{title}」的正文不能为空"));
    }

    let mut clean = String::with_capacity(trimmed_body.len());
    let mut anchors_map: BTreeMap<usize, Vec<usize>> = BTreeMap::new();

    let mut in_fence: Option<(char, usize)> = None;
    let mut prev_was_standalone_image = false;
    let mut prev_was_blank = true;
    let lines: Vec<&str> = trimmed_body.lines().collect();

    for (line_idx, line) in lines.iter().enumerate() {
        let standalone_img = in_fence.is_none() && is_standalone_image_line(line);
        let is_blank = line.trim().is_empty();

        if line_idx > 0 {
            // Ensure standalone image lines are always visually & syntactically separated as their own paragraph
            if (standalone_img && !prev_was_blank) || (prev_was_standalone_image && !is_blank) {
                clean.push_str("\n\n");
            } else {
                clean.push('\n');
            }
        }
        let line_start_in_clean = clean.len();

        if let Some((f_ch, f_len)) = in_fence {
            clean.push_str(line);
            if let Some((c, l)) = fence_marker(line) {
                if c == f_ch && l >= f_len && line.trim().chars().all(|x| x == f_ch) {
                    in_fence = None;
                }
            }
            prev_was_standalone_image = false;
            prev_was_blank = false;
            continue;
        }
        if let Some((f_ch, f_len)) = fence_marker(line) {
            in_fence = Some((f_ch, f_len));
            clean.push_str(line);
            prev_was_standalone_image = false;
            prev_was_blank = false;
            continue;
        }

        let bytes = line.as_bytes();
        let mut cursor = 0usize;
        let mut inline_code_ticks: usize = 0;

        while cursor < line.len() {
            // Track inline code spans (`...`) so citation-like tokens inside code are left untouched
            if bytes[cursor] == b'`' {
                let tick_start = cursor;
                while cursor < line.len() && bytes[cursor] == b'`' {
                    cursor += 1;
                }
                let tick_len = cursor - tick_start;
                clean.push_str(&line[tick_start..cursor]);
                if inline_code_ticks == 0 {
                    inline_code_ticks = tick_len;
                } else if inline_code_ticks == tick_len {
                    inline_code_ticks = 0;
                }
                continue;
            }

            // Validate and canonicalize Markdown images `![alt](imgN)` before checking `[sN]` citations
            if inline_code_ticks == 0
                && bytes[cursor] == b'!'
                && cursor + 1 < line.len()
                && bytes[cursor + 1] == b'['
            {
                if let Some((raw_alt, dest, end_idx)) = try_scan_markdown_image_at(line, cursor) {
                    let fig = resolve_markdown_image_figure(dest, figures, title)?;
                    let canonical_url = encode_folio_epub_url(&fig.zip_path);
                    let clean_alt = sanitize_image_alt(raw_alt, fig);
                    clean.push_str(&format!("![{clean_alt}]({canonical_url})"));
                    cursor = end_idx;
                    continue;
                }
            }

            if inline_code_ticks == 0 && bytes[cursor] == b'[' {
                if let Some((mut end_idx, mut group_nums)) =
                    try_scan_citation_at(line, cursor, max_source)?
                {
                    // Merge immediately adjacent citation brackets such as `[s1][s2]` or `[s1] [s2]`
                    loop {
                        let mut probe = end_idx;
                        while probe < line.len() && matches!(bytes[probe], b' ' | b'\t') {
                            probe += 1;
                        }
                        if probe < line.len() && bytes[probe] == b'[' {
                            if let Some((next_end, next_nums)) =
                                try_scan_citation_at(line, probe, max_source)?
                            {
                                for n in next_nums {
                                    if !group_nums.contains(&n) {
                                        group_nums.push(n);
                                    }
                                }
                                end_idx = next_end;
                                continue;
                            }
                        }
                        break;
                    }

                    // Remove any stray space right before the citation bracket on this line
                    trim_trailing_inline_spaces(&mut clean, line_start_in_clean);

                    // If citation appeared right before sentence punctuation (e.g. `结论[s1]。`),
                    // copy the trailing punctuation into clean body first so the anchor lands after it.
                    let prev_char = clean[line_start_in_clean..].chars().next_back();
                    let prev_is_end_punct = prev_char.map(is_sentence_end_punct).unwrap_or(false);
                    if !prev_is_end_punct {
                        while end_idx < line.len() {
                            let Some(next_ch) = line[end_idx..].chars().next() else {
                                break;
                            };
                            if is_trailing_punct(next_ch) {
                                clean.push(next_ch);
                                end_idx += next_ch.len_utf8();
                            } else {
                                break;
                            }
                        }
                    }

                    let anchor_pos = clean.len();
                    if clean[..anchor_pos].trim().is_empty() {
                        return Err(format!("笔记块「{title}」中存在缺少前文的孤立引用角标"));
                    }
                    let entry = anchors_map.entry(anchor_pos).or_default();
                    for n in group_nums {
                        if !entry.contains(&n) {
                            entry.push(n);
                        }
                    }

                    // Skip a single separator space after a CJK sentence ending + citation
                    // e.g. `第一句。[s1] 第二句。` -> `第一句。第二句。`
                    if end_idx < line.len() && bytes[end_idx] == b' ' {
                        let prev_ch = clean.chars().next_back();
                        let after_space_ch = line[end_idx + 1..].chars().next();
                        let is_cjk_join = prev_ch.map(is_cjk_char).unwrap_or(false)
                            || after_space_ch.map(is_cjk_char).unwrap_or(false);
                        if is_cjk_join && after_space_ch.is_some() {
                            end_idx += 1;
                        }
                    }

                    cursor = end_idx;
                    continue;
                }
            }

            let ch = line[cursor..].chars().next().unwrap();
            clean.push(ch);
            cursor += ch.len_utf8();
        }

        prev_was_standalone_image = standalone_img;
        prev_was_blank = is_blank;
    }

    // Trim trailing whitespace on the entire body while keeping anchor offsets clamped cleanly
    let trimmed_len = clean.trim_end().len();
    clean.truncate(trimmed_len);

    let mut anchors: Vec<(usize, Vec<usize>)> = Vec::new();
    for (pos, nums) in anchors_map {
        let clamped = pos.min(clean.len());
        if clamped == 0 {
            return Err(format!("笔记块「{title}」中存在无效引用位置"));
        }
        if let Some(last) = anchors.last_mut() {
            if last.0 == clamped {
                for n in nums {
                    if !last.1.contains(&n) {
                        last.1.push(n);
                    }
                }
                continue;
            }
        }
        anchors.push((clamped, nums));
    }

    if clean.trim().is_empty() {
        return Err(format!("笔记块「{title}」去除角标后正文为空"));
    }

    Ok(ExtractedBody {
        body: clean,
        anchors,
    })
}

/// Computes a short, readable, strictly unique `after` substring ending at `end_pos` in `body`.
fn derive_unique_after(body: &str, end_pos: usize) -> Option<String> {
    if end_pos == 0 || end_pos > body.len() || !body.is_char_boundary(end_pos) {
        return None;
    }

    let prefix = &body[..end_pos];
    let char_starts: Vec<usize> = prefix.char_indices().map(|(i, _)| i).collect();
    let total_chars = char_starts.len();
    if total_chars == 0 {
        return None;
    }

    let is_unique_at_end = |start_byte: usize| -> bool {
        let cand = &body[start_byte..end_pos];
        if cand.trim().is_empty() {
            return false;
        }
        match body.find(cand) {
            Some(first) if first == start_byte => {
                let next_byte = first
                    + body[first..]
                        .chars()
                        .next()
                        .map(|c| c.len_utf8())
                        .unwrap_or(1);
                next_byte > body.len() || !body[next_byte..].contains(cand)
            }
            _ => false,
        }
    };

    // Find start of current line to keep `after` on a single line whenever possible
    let line_start_byte = prefix.rfind('\n').map(|i| i + 1).unwrap_or(0);
    let line_start_char_idx = char_starts
        .iter()
        .position(|&b| b >= line_start_byte)
        .unwrap_or(0);
    let chars_on_line = total_chars.saturating_sub(line_start_char_idx);

    // Prefer a natural 8-char suffix on the current line first, then expand leftwards
    let preferred_min = chars_on_line.min(8).max(1);
    for len in preferred_min..=chars_on_line {
        let start_byte = char_starts[total_chars - len];
        if is_unique_at_end(start_byte) {
            return Some(body[start_byte..end_pos].to_string());
        }
    }

    // If the entire line tail is duplicated in this card, expand across previous lines
    for len in (chars_on_line + 1)..=total_chars {
        let start_byte = char_starts[total_chars - len];
        if is_unique_at_end(start_byte) {
            return Some(body[start_byte..end_pos].to_string());
        }
    }

    None
}

pub(crate) fn extract_bracketed_links(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = body;
    while let Some(open) = rest.find('【') {
        let after_open = &rest[open + '【'.len_utf8()..];
        let Some(close) = after_open.find('】') else {
            break;
        };
        let label = after_open[..close].trim();
        if !label.is_empty() && !label.contains('\n') {
            out.push(label.to_string());
        }
        rest = &after_open[close + '】'.len_utf8()..];
    }
    out
}

/// Parses and validates native atomic-notes Markdown (`result.md`) with `[sN]` source badges
/// into canonical `SummaryBatchItem`s compatible with all frozen Folio contracts.
pub fn parse_and_validate_markdown_summary(
    raw_md: &str,
    sources: &[&SourceBlock],
) -> SummaryValidationResult {
    parse_and_validate_markdown_summary_with_figures(raw_md, sources, &[])
}

/// Parses and validates native atomic-notes Markdown (`result.md`) with `[sN]` source badges and
/// optional `![alt](imgN)` EPUB figure links (rewritten to canonical `folio-epub://...` URLs).
pub fn parse_and_validate_markdown_summary_with_figures(
    raw_md: &str,
    sources: &[&SourceBlock],
    figures: &[&BookFigure],
) -> SummaryValidationResult {
    let normalized = raw_md
        .trim_start_matches('\u{FEFF}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let stripped = strip_outer_markdown_fence(&normalized);

    // Allow explicitly empty batches (e.g. copyright/part-title pages with no reusable knowledge)
    let has_non_comment_content = stripped
        .lines()
        .any(|l| !l.trim().is_empty() && !is_html_comment_only(l));
    if !has_non_comment_content {
        return SummaryValidationResult {
            ok: true,
            items: Vec::new(),
            error: None,
        };
    }

    if sources.is_empty() {
        return SummaryValidationResult {
            ok: false,
            items: Vec::new(),
            error: Some("当前批次没有可用的原文来源编号".into()),
        };
    }

    struct RawBlock {
        level: u8,
        raw_heading: String,
        body_lines: Vec<String>,
    }

    let mut raw_blocks: Vec<RawBlock> = Vec::new();
    let mut in_fence: Option<(char, usize)> = None;

    for (line_idx, line) in stripped.lines().enumerate() {
        let line_no = line_idx + 1;

        if let Some((f_ch, f_len)) = in_fence {
            if let Some(current) = raw_blocks.last_mut() {
                current.body_lines.push(line.to_string());
            } else {
                return SummaryValidationResult {
                    ok: false,
                    items: Vec::new(),
                    error: Some(format!("第 {line_no} 行位于首个 ##### 笔记标题之前，请删除多余前言")),
                };
            }
            if let Some((c, l)) = fence_marker(line) {
                if c == f_ch && l >= f_len && line.trim().chars().all(|x| x == f_ch) {
                    in_fence = None;
                }
            }
            continue;
        }

        if let Some((f_ch, f_len)) = fence_marker(line) {
            if let Some(current) = raw_blocks.last_mut() {
                in_fence = Some((f_ch, f_len));
                current.body_lines.push(line.to_string());
                continue;
            } else {
                return SummaryValidationResult {
                    ok: false,
                    items: Vec::new(),
                    error: Some(format!("第 {line_no} 行位于首个 ##### 笔记标题之前，请删除多余代码块")),
                };
            }
        }

        if let Some((hashes, heading_text)) = parse_markdown_heading_line(line) {
            match hashes {
                5 | 6 => {
                    raw_blocks.push(RawBlock {
                        level: hashes as u8,
                        raw_heading: heading_text.to_string(),
                        body_lines: Vec::new(),
                    });
                    continue;
                }
                _ => {
                    return SummaryValidationResult {
                        ok: false,
                        items: Vec::new(),
                        error: Some(format!(
                            "第 {line_no} 行使用了 {hashes} 级标题，原子笔记仅允许使用五级 ##### 和六级 ###### 标题"
                        )),
                    };
                }
            }
        }

        if let Some(current) = raw_blocks.last_mut() {
            current.body_lines.push(line.to_string());
        } else if !line.trim().is_empty() && !is_html_comment_only(line) {
            return SummaryValidationResult {
                ok: false,
                items: Vec::new(),
                error: Some(format!(
                    "第 {line_no} 行位于首个 ##### 笔记标题之前，请删除前言或解释文字"
                )),
            };
        }
    }

    if raw_blocks.is_empty() {
        return SummaryValidationResult {
            ok: false,
            items: Vec::new(),
            error: Some("未找到任何 ##### 原子笔记标题".into()),
        };
    }

    let max_source = sources.len();
    let mut items: Vec<SummaryBatchItem> = Vec::with_capacity(raw_blocks.len());
    let mut current_l5: Option<(String, String)> = None;

    for (idx, block) in raw_blocks.into_iter().enumerate() {
        let item_id = format!("item_{}", idx + 1);
        let (title, topic_label, parent_item_id) = if block.level == 5 {
            let Some((title, topic)) = split_title_and_topic(&block.raw_heading) else {
                return SummaryValidationResult {
                    ok: false,
                    items: Vec::new(),
                    error: Some(format!(
                        "五级笔记标题「{}」缺少末尾的【所属笔记】标注（应为：##### 标题【所属笔记】）",
                        block.raw_heading
                    )),
                };
            };
            current_l5 = Some((item_id.clone(), topic.clone()));
            (title, topic, None)
        } else {
            let Some((ref pid, ref parent_topic)) = current_l5 else {
                return SummaryValidationResult {
                    ok: false,
                    items: Vec::new(),
                    error: Some(format!(
                        "六级子标题「{}」必须出现在所属五级 ##### 笔记块之后",
                        block.raw_heading
                    )),
                };
            };
            let title = strip_optional_topic_suffix(&block.raw_heading);
            if title.is_empty() {
                return SummaryValidationResult {
                    ok: false,
                    items: Vec::new(),
                    error: Some("存在空的六级 ###### 子标题".into()),
                };
            }
            (title, parent_topic.clone(), Some(pid.clone()))
        };

        let raw_body = block.body_lines.join("\n");
        let extracted = match extract_body_and_citations(&raw_body, &title, max_source, figures) {
            Ok(v) => v,
            Err(err) => {
                return SummaryValidationResult {
                    ok: false,
                    items: Vec::new(),
                    error: Some(err),
                };
            }
        };

        if extracted.anchors.is_empty() {
            return SummaryValidationResult {
                ok: false,
                items: Vec::new(),
                error: Some(format!(
                    "笔记块「{title}」缺少来源角标（请在正文句末标注如 [s1] 或 [s2-s4]）"
                )),
            };
        }

        let mut citations: Vec<SummaryCitation> = Vec::with_capacity(extracted.anchors.len());
        let mut all_source_ids: Vec<String> = Vec::new();
        let mut seen_sids: HashSet<String> = HashSet::new();

        for (end_pos, nums) in extracted.anchors {
            let Some(after) = derive_unique_after(&extracted.body, end_pos) else {
                return SummaryValidationResult {
                    ok: false,
                    items: Vec::new(),
                    error: Some(format!(
                        "笔记块「{title}」存在无法唯一锚定的完全重复正文片段，请微调重复句措辞"
                    )),
                };
            };
            let mut cit_sids: Vec<String> = Vec::with_capacity(nums.len());
            for n in nums {
                let sid = sources[n - 1].id.clone();
                if !cit_sids.contains(&sid) {
                    cit_sids.push(sid.clone());
                }
                if seen_sids.insert(sid.clone()) {
                    all_source_ids.push(sid);
                }
            }
            citations.push(SummaryCitation {
                after,
                source_ids: cit_sids,
            });
        }

        let compacted = compact_summary_citations(&extracted.body, citations);
        if compacted.is_empty() || all_source_ids.is_empty() {
            return SummaryValidationResult {
                ok: false,
                items: Vec::new(),
                error: Some(format!("笔记块「{title}」未解析到有效来源引用")),
            };
        }

        items.push(SummaryBatchItem {
            id: item_id,
            level: block.level,
            topic_label,
            title,
            body: extracted.body,
            parent_item_id,
            source_ids: all_source_ids,
            related_item_ids: Vec::new(),
            citations: compacted,
        });
    }

    // Automatically link `【目标标题】` references in body text to level-5 items in this batch
    let l5_by_title: HashMap<String, String> = items
        .iter()
        .filter(|it| it.level == 5)
        .map(|it| (it.title.clone(), it.id.clone()))
        .collect();
    for item in &mut items {
        let mut related: Vec<String> = Vec::new();
        for link_title in extract_bracketed_links(&item.body) {
            if let Some(target_id) = l5_by_title.get(&link_title) {
                if target_id != &item.id && !related.contains(target_id) {
                    related.push(target_id.clone());
                }
            }
        }
        item.related_item_ids = related;
    }

    SummaryValidationResult {
        ok: true,
        items,
        error: None,
    }
}

/// Extracts a standalone Markdown atomic-notes payload from an AI chat reply when single-batch
/// fallback is triggered without a written `result.md` file.
pub fn extract_markdown_summary_reply(reply: &str) -> Option<String> {
    let normalized = reply
        .trim_start_matches('\u{FEFF}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let stripped = strip_outer_markdown_fence(&normalized);
    let lines: Vec<&str> = stripped.lines().collect();

    // First check for an embedded fenced block containing `##### ` or `<!-- EMPTY -->`
    let mut fence_start: Option<(usize, char, usize)> = None;
    for (idx, line) in lines.iter().enumerate() {
        if let Some((start_idx, f_ch, f_len)) = fence_start {
            if let Some((c, l)) = fence_marker(line) {
                if c == f_ch && l >= f_len && line.trim().chars().all(|x| x == f_ch) {
                    let block = lines[start_idx + 1..idx].join("\n");
                    let has_notes = block.lines().any(|l| {
                        parse_markdown_heading_line(l)
                            .map(|(h, _)| h == 5)
                            .unwrap_or(false)
                            || l.contains("<!-- EMPTY -->")
                    });
                    if has_notes {
                        return Some(block.trim().to_string());
                    }
                    fence_start = None;
                }
            }
        } else if let Some((f_ch, f_len)) = fence_marker(line) {
            fence_start = Some((idx, f_ch, f_len));
        }
    }

    if stripped.contains("<!-- EMPTY -->") {
        return Some("<!-- EMPTY -->".to_string());
    }
    let first_heading_idx = lines.iter().position(|line| {
        parse_markdown_heading_line(line)
            .map(|(h, _)| h == 5)
            .unwrap_or(false)
    })?;
    let candidate = lines[first_heading_idx..].join("\n").trim().to_string();
    if candidate.is_empty() {
        None
    } else {
        Some(candidate)
    }
}

fn extract_single_note_markdown_candidate(raw_reply: &str) -> Option<String> {
    let normalized = raw_reply
        .trim_start_matches('\u{FEFF}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let stripped = strip_outer_markdown_fence(&normalized);
    let lines: Vec<&str> = stripped.lines().collect();

    // Check for an embedded fenced block containing a ##### or ###### heading
    let mut fence_start: Option<(usize, char, usize)> = None;
    for (idx, line) in lines.iter().enumerate() {
        if let Some((start_idx, f_ch, f_len)) = fence_start {
            if let Some((c, l)) = fence_marker(line) {
                if c == f_ch && l >= f_len && line.trim().chars().all(|x| x == f_ch) {
                    let block = lines[start_idx + 1..idx].join("\n");
                    let has_note_heading = block.lines().any(|l| {
                        parse_markdown_heading_line(l)
                            .map(|(h, _)| h == 5 || h == 6)
                            .unwrap_or(false)
                    });
                    if has_note_heading {
                        return Some(block.trim().to_string());
                    }
                    fence_start = None;
                }
            }
        } else if let Some((f_ch, f_len)) = fence_marker(line) {
            fence_start = Some((idx, f_ch, f_len));
        }
    }

    let first_heading_idx = lines.iter().position(|line| {
        parse_markdown_heading_line(line)
            .map(|(h, _)| h == 5 || h == 6)
            .unwrap_or(false)
    })?;
    let candidate = lines[first_heading_idx..].join("\n").trim().to_string();
    if candidate.is_empty() {
        None
    } else {
        Some(candidate)
    }
}

/// Parses and strictly validates a single rewritten atomic note (either level-5 or level-6)
/// returned as plain Markdown with compact `[sN]` source badges.
pub fn parse_single_rewritten_markdown_note(
    raw_reply: &str,
    expected_level: u8,
    fallback_topic_label: &str,
    sources: &[&SourceBlock],
) -> Result<SummaryBatchItem, String> {
    parse_single_rewritten_markdown_note_with_figures(
        raw_reply,
        expected_level,
        fallback_topic_label,
        sources,
        &[],
    )
}

/// Parses and validates a single rewritten atomic note with optional `![alt](imgN)` EPUB figures.
pub fn parse_single_rewritten_markdown_note_with_figures(
    raw_reply: &str,
    expected_level: u8,
    fallback_topic_label: &str,
    sources: &[&SourceBlock],
    figures: &[&BookFigure],
) -> Result<SummaryBatchItem, String> {
    if sources.is_empty() {
        return Err("缺少可用的原文来源句子，无法校验重写结果".into());
    }
    let Some(candidate) = extract_single_note_markdown_candidate(raw_reply) else {
        return Err(if expected_level == 6 {
            "未检测到有效的六级 ###### 子笔记标题".into()
        } else {
            "未检测到有效的五级 ##### 原子笔记标题".into()
        });
    };

    struct RawBlock {
        level: u8,
        raw_heading: String,
        body_lines: Vec<String>,
    }

    let mut raw_blocks: Vec<RawBlock> = Vec::new();
    let mut in_fence: Option<(char, usize)> = None;

    for (line_idx, line) in candidate.lines().enumerate() {
        let line_no = line_idx + 1;
        if let Some((f_ch, f_len)) = in_fence {
            if let Some(current) = raw_blocks.last_mut() {
                current.body_lines.push(line.to_string());
            }
            if let Some((c, l)) = fence_marker(line) {
                if c == f_ch && l >= f_len && line.trim().chars().all(|x| x == f_ch) {
                    in_fence = None;
                }
            }
            continue;
        }
        if let Some((f_ch, f_len)) = fence_marker(line) {
            if let Some(current) = raw_blocks.last_mut() {
                in_fence = Some((f_ch, f_len));
                current.body_lines.push(line.to_string());
                continue;
            } else {
                return Err(format!("第 {line_no} 行位于笔记标题之前，请删除多余代码块"));
            }
        }
        if let Some((hashes, heading_text)) = parse_markdown_heading_line(line) {
            if hashes == 5 || hashes == 6 {
                raw_blocks.push(RawBlock {
                    level: hashes as u8,
                    raw_heading: heading_text.to_string(),
                    body_lines: Vec::new(),
                });
                continue;
            }
            return Err(format!(
                "第 {line_no} 行使用了 {hashes} 级标题，单条原子笔记仅允许使用目标级别标题"
            ));
        }
        if let Some(current) = raw_blocks.last_mut() {
            current.body_lines.push(line.to_string());
        } else if !line.trim().is_empty() && !is_html_comment_only(line) {
            return Err(format!("第 {line_no} 行存在多余前言，请直接从笔记标题开始输出"));
        }
    }

    if raw_blocks.is_empty() {
        return Err("未解析到任何原子笔记内容".into());
    }

    // If rewriting a level-6 subordinate note and the model echoed an empty parent `#####`
    // header line right before the single actual `######` note, drop that empty wrapper header.
    if expected_level == 6
        && raw_blocks.len() == 2
        && raw_blocks[0].level == 5
        && raw_blocks[0].body_lines.iter().all(|l| l.trim().is_empty())
        && raw_blocks[1].level == 6
    {
        raw_blocks.remove(0);
    }

    if raw_blocks.len() > 1 {
        return Err(format!(
            "单条重写必须只输出 1 条原子笔记（当前输出了 {} 条），请合并为单条",
            raw_blocks.len()
        ));
    }

    let block = raw_blocks.into_iter().next().unwrap();
    let fallback_topic = fallback_topic_label.trim();
    let (title, topic_label) = if expected_level == 6 {
        let title = strip_optional_topic_suffix(&block.raw_heading);
        if title.is_empty() {
            return Err("六级 ###### 子笔记标题不能为空".into());
        }
        let topic = if !fallback_topic.is_empty() {
            fallback_topic.to_string()
        } else {
            split_title_and_topic(&block.raw_heading)
                .map(|(_, t)| t)
                .unwrap_or_default()
        };
        (title, topic)
    } else {
        if block.level != 5 {
            return Err("当前重写对象为五级主笔记，必须以 ##### 标题【所属笔记】 开头".into());
        }
        if let Some((t, topic)) = split_title_and_topic(&block.raw_heading) {
            (t, topic)
        } else {
            let clean_title = block.raw_heading.trim().to_string();
            if clean_title.is_empty() {
                return Err("五级 ##### 原子笔记标题不能为空".into());
            }
            if !fallback_topic.is_empty() {
                (clean_title, fallback_topic.to_string())
            } else {
                return Err(format!(
                    "五级笔记标题「{}」缺少末尾的【所属笔记】标注（应为：##### 标题【所属笔记】）",
                    block.raw_heading
                ));
            }
        }
    };

    let raw_body = block.body_lines.join("\n");
    let extracted = extract_body_and_citations(&raw_body, &title, sources.len(), figures)?;
    if extracted.anchors.is_empty() {
        return Err(format!(
            "笔记「{title}」缺少来源角标（请在正文句末标点后标注如 [s1] 或 [s2-s4]）"
        ));
    }

    let mut citations: Vec<SummaryCitation> = Vec::with_capacity(extracted.anchors.len());
    let mut all_source_ids: Vec<String> = Vec::new();
    let mut seen_sids: HashSet<String> = HashSet::new();

    for (end_pos, nums) in extracted.anchors {
        let Some(after) = derive_unique_after(&extracted.body, end_pos) else {
            return Err(format!(
                "笔记「{title}」存在无法唯一锚定的重复正文片段，请微调重复句措辞"
            ));
        };
        let mut cit_sids: Vec<String> = Vec::with_capacity(nums.len());
        for n in nums {
            let sid = sources[n - 1].id.clone();
            if !cit_sids.contains(&sid) {
                cit_sids.push(sid.clone());
            }
            if seen_sids.insert(sid.clone()) {
                all_source_ids.push(sid);
            }
        }
        citations.push(SummaryCitation {
            after,
            source_ids: cit_sids,
        });
    }

    let compacted = compact_summary_citations(&extracted.body, citations);
    if compacted.is_empty() || all_source_ids.is_empty() {
        return Err(format!("笔记「{title}」未解析到有效来源引用"));
    }

    Ok(SummaryBatchItem {
        id: "rewritten_item".into(),
        level: expected_level,
        topic_label,
        title,
        body: extracted.body,
        parent_item_id: None,
        source_ids: all_source_ids,
        related_item_ids: Vec::new(),
        citations: compacted,
    })
}
