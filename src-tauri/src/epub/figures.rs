use crate::contracts::{BookFigure, SourceBlock};
use crate::epub::dom::{HtmlDoc, NodeKind};
use crate::epub::indexer::{compute_sha256_hex, normalize_source_text, SpineDocIndexed};
use crate::epub::opf::{has_token, infer_image_ext_and_mime, OpfPackage};
use crate::epub::zip_safe::{
    normalize_zip_path, percent_decode_str, read_zip_entry_bytes, validate_zip_entry_name,
    zip_dirname,
};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek};
use zip::ZipArchive;

pub const FOLIO_EPUB_SCHEME: &str = "folio-epub://";
pub const MAX_FIGURE_BYTES: usize = 15 * 1024 * 1024;

const FIGURE_EXCLUDED_TAGS: &[&str] = &["nav", "script", "style", "noscript"];
const FIGURE_EXCLUDED_EPUB_TYPES: &[&str] = &["footnote", "endnote", "noteref", "pagebreak"];

const MIN_FIGURE_WIDTH: u32 = 90;
const MIN_FIGURE_HEIGHT: u32 = 60;
const MIN_FIGURE_AREA: u64 = 10_000;
const MAX_ASPECT_RATIO: u32 = 12;
const INLINE_ICON_MAX_DIM: u32 = 180;
const INLINE_PARAGRAPH_MIN_CHARS: usize = 25;
const MAX_REPEATED_SPINES: usize = 3;
const MIN_UNKNOWN_DIM_BYTES: usize = 1024;
const MAX_CAPTION_CHARS: usize = 140;

#[derive(Debug, Clone)]
pub struct RawSpineFigure {
    pub spine_index: usize,
    pub after_block_index: i64,
    pub zip_path: String,
    pub mime_type: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub alt: String,
    pub caption: String,
}

/// Encode a normalized EPUB internal `zip_path` into a Markdown-safe `folio-epub://...` URL.
/// Keeps `/` path separators intact and percent-encodes every non-unreserved byte per segment so
/// spaces, parentheses, brackets, `#`, `?`, `%`, and non-ASCII characters never break Markdown links.
pub fn encode_folio_epub_url(zip_path: &str) -> String {
    let clean = zip_path.replace('\\', "/");
    let encoded = clean
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/");
    format!("{FOLIO_EPUB_SCHEME}{encoded}")
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for &b in segment.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Decode and validate a `folio-epub://...` URL back into a safe normalized ZIP entry path.
pub fn decode_folio_epub_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix(FOLIO_EPUB_SCHEME)
        .ok_or_else(|| format!("不是合法的 {FOLIO_EPUB_SCHEME} 图片链接: {url}"))?;
    let path_only = rest.split(['#', '?']).next().unwrap_or(rest);
    let decoded = percent_decode_str(path_only);
    validate_zip_entry_name(&decoded)
}

/// Strip `folio-epub://...` Markdown image URLs from card body text for FTS5 indexing and search
/// snippets, while preserving human-readable alt/caption text.
pub fn strip_folio_epub_urls_for_search(body: &str) -> String {
    if !body.contains(FOLIO_EPUB_SCHEME) {
        return body.to_string();
    }
    let bytes = body.as_bytes();
    let mut out = String::with_capacity(body.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            if let Some((alt, end_idx)) = parse_folio_epub_image_at(body, i) {
                let trimmed_alt = alt.trim();
                if !trimmed_alt.is_empty() {
                    out.push_str(trimmed_alt);
                }
                i = end_idx;
                continue;
            }
        }
        let ch = body[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_folio_epub_image_at(text: &str, start: usize) -> Option<(&str, usize)> {
    let rest = &text[start..];
    if !rest.starts_with("![") {
        return None;
    }
    let after_bang = &rest[2..];
    let close_bracket = find_unescaped_char(after_bang, ']')?;
    let alt = &after_bang[..close_bracket];
    let after_bracket = &after_bang[close_bracket + 1..];
    if !after_bracket.starts_with('(') {
        return None;
    }
    let after_paren = &after_bracket[1..];
    let close_paren = find_unescaped_char(after_paren, ')')?;
    let dest = after_paren[..close_paren].trim();
    if !dest.starts_with(FOLIO_EPUB_SCHEME) {
        return None;
    }
    let consumed = 2 + close_bracket + 1 + 1 + close_paren + 1;
    Some((alt, start + consumed))
}

fn find_unescaped_char(s: &str, target: char) -> Option<usize> {
    let mut escaped = false;
    for (idx, ch) in s.char_indices() {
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
        if ch == target {
            return Some(idx);
        }
    }
    None
}

/// Zero-dependency image header dimension parser for PNG, JPEG, GIF, WebP, and SVG.
pub fn parse_image_dimensions(bytes: &[u8], mime_type: &str) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }

    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }

    if bytes.len() >= 25 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return parse_webp_dimensions(bytes);
    }

    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return parse_jpeg_dimensions(bytes);
    }

    if mime_type.to_ascii_lowercase().contains("svg") {
        return parse_svg_dimensions(bytes);
    }

    None
}

fn parse_webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let chunk = &bytes[12..16];
    match chunk {
        b"VP8 " => {
            if bytes.len() >= 30 && bytes[23] == 0x9d && bytes[24] == 0x01 && bytes[25] == 0x2a {
                let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff) as u32;
                let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            None
        }
        b"VP8L" => {
            if bytes.len() >= 25 && bytes[20] == 0x2f {
                let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
                let w = (bits & 0x3fff) + 1;
                let h = ((bits >> 14) & 0x3fff) + 1;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            None
        }
        b"VP8X" => {
            if bytes.len() >= 30 {
                let w = 1
                    + (bytes[24] as u32
                        | ((bytes[25] as u32) << 8)
                        | ((bytes[26] as u32) << 16));
                let h = 1
                    + (bytes[27] as u32
                        | ((bytes[28] as u32) << 8)
                        | ((bytes[29] as u32) << 16));
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            None
        }
        _ => None,
    }
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 1 < bytes.len() {
        while i < bytes.len() && bytes[i] != 0xFF {
            i += 1;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;

        // Standalone markers without length field
        if marker == 0x01 || (0xD0..=0xD9).contains(&marker) {
            if marker == 0xD9 {
                break;
            }
            continue;
        }

        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }

        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && seg_len >= 7 {
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        }

        if marker == 0xDA {
            // Start of Scan: image data follows, no more SOF markers
            break;
        }

        i += seg_len;
    }
    None
}

fn parse_svg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let prefix_len = bytes.len().min(4096);
    let text = String::from_utf8_lossy(&bytes[..prefix_len]);
    let doc = HtmlDoc::parse(&text);
    for (idx, node) in doc.nodes.iter().enumerate() {
        let NodeKind::Element(el) = &node.kind else {
            continue;
        };
        if el.local_name != "svg" {
            continue;
        }
        if let (Some(w_raw), Some(h_raw)) = (doc.get_attr(idx, "width"), doc.get_attr(idx, "height"))
        {
            if let (Some(w), Some(h)) = (parse_svg_length(w_raw), parse_svg_length(h_raw)) {
                return Some((w, h));
            }
        }
        if let Some(vb) = doc.get_attr(idx, "viewbox") {
            let nums: Vec<f64> = vb
                .split(|c: char| c.is_whitespace() || c == ',')
                .filter(|s| !s.is_empty())
                .filter_map(|s| s.parse::<f64>().ok())
                .collect();
            if nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0 {
                return Some((nums[2].round() as u32, nums[3].round() as u32));
            }
        }
        break;
    }
    None
}

fn parse_svg_length(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.ends_with('%') {
        return None;
    }
    let num_part: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let val = num_part.parse::<f64>().ok()?;
    if val.is_finite() && val >= 1.0 {
        Some(val.round() as u32)
    } else {
        None
    }
}

fn is_figure_node_excluded(doc: &HtmlDoc, node_id: usize) -> bool {
    let Some(el) = doc.element(node_id) else {
        return false;
    };
    if FIGURE_EXCLUDED_TAGS.contains(&el.local_name.as_str()) {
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
    for excluded in FIGURE_EXCLUDED_EPUB_TYPES {
        if has_token(epub_type, excluded) {
            return true;
        }
    }
    false
}

fn collect_image_nodes(doc: &HtmlDoc, node_id: usize, out: &mut Vec<usize>) {
    if is_figure_node_excluded(doc, node_id) {
        return;
    }
    if let Some(el) = doc.element(node_id) {
        if el.local_name == "img" || el.local_name == "image" {
            out.push(node_id);
        }
    }
    for &child in &doc.nodes[node_id].children {
        collect_image_nodes(doc, child, out);
    }
}

fn extract_image_href<'a>(doc: &'a HtmlDoc, node_id: usize) -> Option<&'a str> {
    let el = doc.element(node_id)?;
    let raw = if el.local_name == "img" {
        doc.get_attr(node_id, "src")
    } else {
        doc.get_attr(node_id, "href")
            .or_else(|| doc.get_attr(node_id, "xlink:href"))
    }?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn clean_alt_text(raw: &str) -> String {
    let norm = normalize_source_text(raw);
    if norm.is_empty() {
        return String::new();
    }
    let lower = norm.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "image"
            | "img"
            | "picture"
            | "pic"
            | "photo"
            | "figure"
            | "fig"
            | "graphic"
            | "cover"
            | "illustration"
            | "插图"
            | "图片"
    ) {
        return String::new();
    }
    if lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".png")
        || lower.ends_with(".gif")
        || lower.ends_with(".webp")
        || lower.ends_with(".svg")
    {
        return String::new();
    }
    // Reject bare generated IDs such as `001`, `img_01`, `p012`, `fig-003`
    if lower.chars().all(|c| c.is_ascii_digit() || matches!(c, '_' | '-' | '.')) {
        return String::new();
    }
    if lower.len() <= 16
        && (lower.starts_with("img")
            || lower.starts_with("image")
            || lower.starts_with("pic")
            || lower.starts_with("p0"))
        && lower
            .chars()
            .skip_while(|c| c.is_ascii_alphabetic())
            .all(|c| c.is_ascii_digit() || matches!(c, '_' | '-' | '.'))
    {
        return String::new();
    }
    truncate_chars(&norm, MAX_CAPTION_CHARS)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

fn find_ancestor_tag(doc: &HtmlDoc, node_id: usize, tag: &str) -> Option<usize> {
    let mut cur = doc.nodes.get(node_id).and_then(|n| n.parent);
    while let Some(pid) = cur {
        if let Some(el) = doc.element(pid) {
            if el.local_name == tag {
                return Some(pid);
            }
        }
        cur = doc.nodes.get(pid).and_then(|n| n.parent);
    }
    None
}

fn find_descendant_tag(doc: &HtmlDoc, node_id: usize, tag: &str) -> Option<usize> {
    for &child in &doc.nodes[node_id].children {
        if let Some(el) = doc.element(child) {
            if el.local_name == tag {
                return Some(child);
            }
        }
        if let Some(found) = find_descendant_tag(doc, child, tag) {
            return Some(found);
        }
    }
    None
}

fn looks_like_caption_class(class_attr: &str) -> bool {
    let lower = class_attr.to_ascii_lowercase();
    [
        "caption", "figcaption", "fig-desc", "figdesc", "img-desc", "pic-desc", "tuzhu", "tu-zhu",
        "legend", "pic-title", "img-title", "fig-title", "pictext", "pic-text",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn looks_like_caption_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_CAPTION_CHARS {
        return false;
    }
    if trimmed.starts_with("附图")
        || trimmed.starts_with("插图")
        || trimmed.starts_with("图表")
        || trimmed.starts_with("示意图")
    {
        return true;
    }
    if let Some(rest) = trimmed.strip_prefix('图').or_else(|| trimmed.strip_prefix('表')) {
        let rest_trim = rest.trim_start();
        if let Some(first) = rest_trim.chars().next() {
            if first.is_ascii_digit()
                || matches!(
                    first,
                    '一' | '二' | '三' | '四' | '五' | '六' | '七' | '八' | '九' | '十' | '：' | ':' | '-'
                )
            {
                return true;
            }
        }
    }
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["fig.", "fig ", "figure ", "table ", "chart ", "diagram ", "exhibit "] {
        if lower.starts_with(prefix) {
            return true;
        }
    }
    false
}

fn extract_caption_for_image(
    sd: &SpineDocIndexed,
    img_node: usize,
    text_blocks: &[(i64, usize, usize, String)], // (block_index, node_id, rank, normalized_text)
    img_rank: usize,
) -> String {
    // 1. Explicit <figure><figcaption>...</figcaption></figure>
    if let Some(figure_node) = find_ancestor_tag(&sd.doc, img_node, "figure") {
        if let Some(cap_node) = find_descendant_tag(&sd.doc, figure_node, "figcaption") {
            let text = normalize_source_text(&sd.doc.collect_text(cap_node));
            if !text.is_empty() {
                return truncate_chars(&text, MAX_CAPTION_CHARS);
            }
        }
    }

    // 2. Immediately following text block (most common in EPUBs)
    if let Some((_, next_node, _, next_text)) =
        text_blocks.iter().find(|(_, _, rank, _)| *rank > img_rank)
    {
        if !next_text.is_empty() && next_text.chars().count() <= MAX_CAPTION_CHARS {
            let is_figcaption = sd
                .doc
                .element(*next_node)
                .map(|el| el.local_name == "figcaption")
                .unwrap_or(false);
            let has_cap_class = sd
                .doc
                .get_attr(*next_node, "class")
                .map(looks_like_caption_class)
                .unwrap_or(false);
            if is_figcaption || has_cap_class || looks_like_caption_text(next_text) {
                return truncate_chars(next_text, MAX_CAPTION_CHARS);
            }
        }
    }

    // 3. Immediately preceding text block (less common: caption placed above a table/chart)
    if let Some((_, prev_node, _, prev_text)) = text_blocks
        .iter()
        .rev()
        .find(|(_, _, rank, _)| *rank < img_rank)
    {
        if !prev_text.is_empty() && prev_text.chars().count() <= MAX_CAPTION_CHARS {
            let is_figcaption = sd
                .doc
                .element(*prev_node)
                .map(|el| el.local_name == "figcaption")
                .unwrap_or(false);
            let has_cap_class = sd
                .doc
                .get_attr(*prev_node, "class")
                .map(looks_like_caption_class)
                .unwrap_or(false);
            if is_figcaption || has_cap_class || looks_like_caption_text(prev_text) {
                return truncate_chars(prev_text, MAX_CAPTION_CHARS);
            }
        }
    }

    String::new()
}

/// Extract candidate figures from a single spine XHTML document without altering `SourceBlock.id`.
pub fn extract_spine_figures<R: Read + Seek>(
    sd: &SpineDocIndexed,
    archive: &mut ZipArchive<R>,
    pkg: &OpfPackage,
    opf_dir: &str,
    cover_zip_path: Option<&str>,
    image_meta_cache: &mut HashMap<String, Option<(String, Option<(u32, u32)>, usize)>>,
) -> Vec<RawSpineFigure> {
    // Skip spine documents with zero text blocks (typically cover/title/decorative divider pages)
    if sd.blocks.is_empty() {
        return Vec::new();
    }

    let mut image_nodes = Vec::new();
    collect_image_nodes(&sd.doc, sd.doc.root, &mut image_nodes);
    if image_nodes.is_empty() {
        return Vec::new();
    }

    let ranks = sd.doc.pre_order_ranks();
    let spine_dir = zip_dirname(&sd.normalized_zip_path);

    // Map manifest media types by lowercase normalized zip path for accurate MIME inference
    let mut manifest_mime: HashMap<String, String> = HashMap::new();
    for item in pkg.manifest.values() {
        if let Ok(zp) = normalize_zip_path(opf_dir, &item.href) {
            manifest_mime.insert(zp.to_ascii_lowercase(), item.media_type.clone());
        }
    }

    // Build ordered list of text-bearing block indices in this spine (those that actually produced SourceBlocks)
    let mut text_by_block: HashMap<i64, String> = HashMap::new();
    for b in &sd.blocks {
        let entry = text_by_block.entry(b.block_index).or_default();
        if !entry.is_empty() {
            entry.push(' ');
        }
        entry.push_str(&b.text_quote);
    }

    let mut text_blocks: Vec<(i64, usize, usize, String)> = Vec::new();
    for (block_idx, &node_id) in sd.candidate_nodes.iter().enumerate() {
        let b_idx = block_idx as i64;
        if let Some(joined) = text_by_block.remove(&b_idx) {
            text_blocks.push((b_idx, node_id, ranks[node_id], joined));
        }
    }

    let mut out: Vec<RawSpineFigure> = Vec::new();
    let mut seen_in_gap: HashSet<(i64, String)> = HashSet::new();

    for img_node in image_nodes {
        let Some(href) = extract_image_href(&sd.doc, img_node) else {
            continue;
        };
        let Ok(zip_path) = normalize_zip_path(&spine_dir, href) else {
            continue;
        };
        let zip_low = zip_path.to_ascii_lowercase();
        if cover_zip_path.is_some_and(|c| c.eq_ignore_ascii_case(&zip_path)) {
            continue;
        }

        // Load and cache image MIME + dimensions + byte length from ZIP archive
        let meta = if let Some(cached) = image_meta_cache.get(&zip_low) {
            cached.clone()
        } else {
            let loaded = match read_zip_entry_bytes(archive, &zip_path, MAX_FIGURE_BYTES) {
                Ok(bytes) if !bytes.is_empty() => {
                    let mt_hint = manifest_mime.get(&zip_low).map(String::as_str).unwrap_or("");
                    let (_, mime) = infer_image_ext_and_mime(mt_hint, &zip_path, &bytes);
                    if mime.starts_with("image/") {
                        let dims = parse_image_dimensions(&bytes, mime);
                        Some((mime.to_string(), dims, bytes.len()))
                    } else {
                        None
                    }
                }
                _ => None,
            };
            image_meta_cache.insert(zip_low.clone(), loaded.clone());
            loaded
        };

        let Some((mime_type, dims, byte_len)) = meta else {
            continue;
        };

        // Size & shape noise filters
        if let Some((w, h)) = dims {
            if w < MIN_FIGURE_WIDTH
                || h < MIN_FIGURE_HEIGHT
                || (w as u64).saturating_mul(h as u64) < MIN_FIGURE_AREA
            {
                continue;
            }
            if w > h.saturating_mul(MAX_ASPECT_RATIO) || h > w.saturating_mul(MAX_ASPECT_RATIO) {
                continue;
            }
        } else if byte_len < MIN_UNKNOWN_DIM_BYTES {
            continue;
        }

        // Skip small inline icons embedded inside long text paragraphs
        if let Some((w, h)) = dims {
            if w < INLINE_ICON_MAX_DIM && h < INLINE_ICON_MAX_DIM {
                let inside_long_para = text_blocks.iter().any(|(_, node_id, _, text)| {
                    sd.doc.is_ancestor(*node_id, img_node)
                        && text.chars().count() >= INLINE_PARAGRAPH_MIN_CHARS
                });
                if inside_long_para {
                    continue;
                }
            }
        }

        let img_rank = ranks[img_node];
        // Anchor to the latest text-bearing block whose opening tag precedes or contains this image
        let after_block_index = text_blocks
            .iter()
            .rev()
            .find(|(_, _, rank, _)| *rank <= img_rank)
            .map(|(b_idx, _, _, _)| *b_idx)
            .unwrap_or(-1);

        if !seen_in_gap.insert((after_block_index, zip_low)) {
            continue;
        }

        let raw_alt = sd
            .doc
            .get_attr(img_node, "alt")
            .or_else(|| sd.doc.get_attr(img_node, "title"))
            .unwrap_or("");
        let alt = clean_alt_text(raw_alt);
        let caption = extract_caption_for_image(sd, img_node, &text_blocks, img_rank);

        out.push(RawSpineFigure {
            spine_index: sd.spine_index,
            after_block_index,
            zip_path,
            mime_type,
            width: dims.map(|(w, _)| w),
            height: dims.map(|(_, h)| h),
            alt,
            caption,
        });
    }

    out
}

/// Filter cross-spine repeated decorative assets and bind each surviving figure to its logical
/// `chapter_id` matching `all_blocks`.
pub fn finalize_book_figures(
    book_id: &str,
    book_hash: &str,
    raw_figures: Vec<RawSpineFigure>,
    all_blocks: &[SourceBlock],
) -> Vec<BookFigure> {
    if raw_figures.is_empty() || all_blocks.is_empty() {
        return Vec::new();
    }

    // Drop images repeated across >= 3 distinct spines (publisher logos, chapter dividers, ornaments)
    let mut spines_by_zip: HashMap<String, HashSet<usize>> = HashMap::new();
    for fig in &raw_figures {
        spines_by_zip
            .entry(fig.zip_path.to_ascii_lowercase())
            .or_default()
            .insert(fig.spine_index);
    }

    // Build sorted (spine_index, block_index, chapter_id) lookup from all_blocks
    let mut block_chapters: Vec<(i64, i64, &str)> = Vec::new();
    for b in all_blocks {
        if block_chapters
            .last()
            .is_some_and(|&(s, blk, _)| s == b.chapter_index && blk == b.block_index)
        {
            continue;
        }
        block_chapters.push((b.chapter_index, b.block_index, b.chapter_id.as_str()));
    }

    let hash_prefix: String = book_hash.chars().take(8).collect();
    let mut order_in_spine: HashMap<usize, usize> = HashMap::new();
    let mut order_in_gap: HashMap<(String, i64, i64), i64> = HashMap::new();
    let mut out = Vec::new();

    for fig in raw_figures {
        let zip_low = fig.zip_path.to_ascii_lowercase();
        if spines_by_zip
            .get(&zip_low)
            .map(|s| s.len() >= MAX_REPEATED_SPINES)
            .unwrap_or(false)
        {
            continue;
        }

        let spine_i64 = fig.spine_index as i64;
        let chapter_id = resolve_chapter_id_for_figure(&block_chapters, spine_i64, fig.after_block_index);
        let Some(chapter_id) = chapter_id else {
            continue;
        };

        let seq_in_spine = {
            let entry = order_in_spine.entry(fig.spine_index).or_insert(0);
            let cur = *entry;
            *entry += 1;
            cur
        };
        let gap_order = {
            let entry = order_in_gap
                .entry((chapter_id.clone(), spine_i64, fig.after_block_index))
                .or_insert(0);
            let cur = *entry;
            *entry += 1;
            cur
        };

        let path_hash = compute_sha256_hex(&fig.zip_path);
        let id = format!(
            "fig_{}_{}_{}_{}",
            hash_prefix,
            fig.spine_index,
            seq_in_spine,
            &path_hash[..10]
        );

        out.push(BookFigure {
            id,
            book_id: book_id.to_string(),
            chapter_id,
            spine_index: spine_i64,
            after_block_index: fig.after_block_index,
            order_in_gap: gap_order,
            zip_path: fig.zip_path,
            mime_type: fig.mime_type,
            width: fig.width,
            height: fig.height,
            alt: fig.alt,
            caption: fig.caption,
        });
    }

    out
}

fn resolve_chapter_id_for_figure(
    block_chapters: &[(i64, i64, &str)],
    spine_index: i64,
    after_block_index: i64,
) -> Option<String> {
    // Find slice of blocks belonging to `spine_index`
    let start = block_chapters.partition_point(|&(s, _, _)| s < spine_index);
    let end = block_chapters.partition_point(|&(s, _, _)| s <= spine_index);
    if start >= end {
        return None;
    }
    let slice = &block_chapters[start..end];
    if after_block_index < 0 {
        return Some(slice[0].2.to_string());
    }
    // Last block in this spine with block_index <= after_block_index
    let pos = slice.partition_point(|&(_, blk, _)| blk <= after_block_index);
    if pos > 0 {
        Some(slice[pos - 1].2.to_string())
    } else {
        Some(slice[0].2.to_string())
    }
}

/// Align already-parsed `BookFigure`s to an existing database's `(chapter_index, block_index, chapter_id)` map
/// so legacy / Koodo-migrated books never drift in `chapter_id`.
pub fn align_figures_to_chapter_map(
    figures: Vec<BookFigure>,
    db_block_chapters: &[(i64, i64, String)],
) -> Vec<BookFigure> {
    if db_block_chapters.is_empty() {
        return figures;
    }
    let refs: Vec<(i64, i64, &str)> = db_block_chapters
        .iter()
        .map(|(s, b, c)| (*s, *b, c.as_str()))
        .collect();
    let mut order_in_gap: HashMap<(String, i64, i64), i64> = HashMap::new();
    let mut out = Vec::with_capacity(figures.len());
    for mut fig in figures {
        if let Some(cid) = resolve_chapter_id_for_figure(&refs, fig.spine_index, fig.after_block_index) {
            fig.chapter_id = cid;
        }
        let gap_order = {
            let entry = order_in_gap
                .entry((fig.chapter_id.clone(), fig.spine_index, fig.after_block_index))
                .or_insert(0);
            let cur = *entry;
            *entry += 1;
            cur
        };
        fig.order_in_gap = gap_order;
        out.push(fig);
    }
    out
}
