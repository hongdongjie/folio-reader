//! Markdown AST chapter splitter & strictly well-formed EPUB 3 XHTML serializer.
//!
//! Features:
//! - Adaptive chapter splitting based on heading hierarchy and document length
//! - Sub-section TOC anchors (`#sec-N`) for very long chapters (> 15,000 chars)
//! - GFM tables, strikethrough, task lists, footnotes (`epub:type="footnote"`), and callouts
//! - Fenced/indented code blocks tagged with `data-folio-block="code"` for clean sentence-preserving indexing
//! - Inline & display LaTeX math compiled to EPUB 3 MathML with `alttext` source preservation and safe fallback
//! - Strict XML escaping and HTML sanitization so `foliate-js` never encounters XML parsing errors

use crate::epub::dom::{HtmlDoc, NodeKind};
use crate::markdown::assets::{AssetCollector, ResolvedImageRef};
use latex2mathml::{latex_to_mathml, DisplayStyle};
use pulldown_cmark::{
    Alignment, BlockQuoteKind, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd,
};
use quick_xml::Reader;
use std::collections::{BTreeMap, HashMap};

const SHORT_DOC_CHAR_THRESHOLD: usize = 5_000;
const LONG_CHAPTER_SUBTOC_CHARS: usize = 15_000;

#[derive(Debug, Clone)]
pub struct CompiledTocSubEntry {
    pub title: String,
    pub fragment_id: String,
}

#[derive(Debug, Clone)]
pub struct CompiledChapter {
    pub index: usize,
    pub file_name: String, // e.g. `ch_001.xhtml`
    pub opf_href: String,  // e.g. `text/ch_001.xhtml`
    pub title: String,
    pub xhtml: String,
    pub sub_entries: Vec<CompiledTocSubEntry>,
}

#[derive(Debug, Clone)]
pub struct CompiledDocumentBody {
    pub inferred_title: Option<String>,
    pub chapters: Vec<CompiledChapter>,
}

struct TopLevelBlock<'a> {
    events: Vec<Event<'a>>,
    heading: Option<(u8, String)>,
    char_count: usize,
}

/// Parse Markdown body, adaptively split into logical EPUB spine chapters, and serialize each
/// chapter into strictly well-formed EPUB 3 XHTML.
pub fn compile_markdown_to_chapters(
    markdown: &str,
    fallback_doc_title: &str,
    language: &str,
    assets: &mut AssetCollector,
) -> CompiledDocumentBody {
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_FOOTNOTES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    opts.insert(Options::ENABLE_MATH);
    opts.insert(Options::ENABLE_GFM);

    let all_events: Vec<Event<'_>> = Parser::new_ext(markdown, opts).collect();
    let (blocks, footnotes) = partition_top_level_blocks(all_events);

    if blocks.is_empty() {
        let empty_xhtml = wrap_xhtml_document(
            fallback_doc_title,
            language,
            &format!("<p>{}</p>", escape_xml_text(fallback_doc_title)),
        );
        return CompiledDocumentBody {
            inferred_title: None,
            chapters: vec![CompiledChapter {
                index: 0,
                file_name: "ch_001.xhtml".into(),
                opf_href: "text/ch_001.xhtml".into(),
                title: fallback_doc_title.to_string(),
                xhtml: empty_xhtml,
                sub_entries: Vec::new(),
            }],
        };
    }

    let (inferred_title, split_level, strip_leading_h1_from_split) =
        decide_chapter_split(&blocks);

    let chapter_groups = group_blocks_into_chapters(
        blocks,
        split_level,
        strip_leading_h1_from_split,
        inferred_title.as_deref().unwrap_or(fallback_doc_title),
    );

    let sub_toc_level = split_level.map(|lvl| (lvl + 1).min(6));
    let mut chapters = Vec::with_capacity(chapter_groups.len());

    for (idx, group) in chapter_groups.into_iter().enumerate() {
        let file_name = format!("ch_{:03}.xhtml", idx + 1);
        let opf_href = format!("text/{file_name}");
        let chapter_chars: usize = group.blocks.iter().map(|b| b.char_count).sum();
        let enable_sub_toc = chapter_chars > LONG_CHAPTER_SUBTOC_CHARS;

        let mut renderer = ChapterXhtmlRenderer::new(
            assets,
            if enable_sub_toc { sub_toc_level } else { None },
        );

        for block in &group.blocks {
            renderer.render_block(&block.events);
        }

        // Append only footnotes referenced inside this chapter
        renderer.render_referenced_footnotes(&footnotes);

        let (body_html, sub_entries) = renderer.finish();
        let xhtml = wrap_xhtml_document(&group.title, language, &body_html);

        chapters.push(CompiledChapter {
            index: idx,
            file_name,
            opf_href,
            title: group.title,
            xhtml,
            sub_entries,
        });
    }

    CompiledDocumentBody {
        inferred_title,
        chapters,
    }
}

fn heading_level_num(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

/// Partition flat `pulldown-cmark` event stream into top-level blocks and footnote definitions.
fn partition_top_level_blocks<'a>(
    events: Vec<Event<'a>>,
) -> (Vec<TopLevelBlock<'a>>, BTreeMap<String, Vec<Event<'a>>>) {
    let mut blocks: Vec<TopLevelBlock<'a>> = Vec::new();
    let mut footnotes: BTreeMap<String, Vec<Event<'a>>> = BTreeMap::new();

    let mut depth = 0usize;
    let mut cur_events: Vec<Event<'a>> = Vec::new();
    let mut active_footnote: Option<String> = None;

    for ev in events {
        match &ev {
            Event::Start(Tag::FootnoteDefinition(label)) if depth == 0 => {
                active_footnote = Some(label.to_string());
                depth = 1;
                cur_events.clear();
                continue;
            }
            Event::Start(_) => {
                depth += 1;
                cur_events.push(ev);
            }
            Event::End(TagEnd::FootnoteDefinition) if depth == 1 && active_footnote.is_some() => {
                depth = 0;
                if let Some(label) = active_footnote.take() {
                    footnotes.insert(label, std::mem::take(&mut cur_events));
                }
            }
            Event::End(_) => {
                depth = depth.saturating_sub(1);
                cur_events.push(ev);
                if depth == 0 && active_footnote.is_none() {
                    let block_events = std::mem::take(&mut cur_events);
                    blocks.push(make_top_level_block(block_events));
                }
            }
            _ => {
                if depth == 0 && active_footnote.is_none() {
                    blocks.push(make_top_level_block(vec![ev]));
                } else {
                    cur_events.push(ev);
                }
            }
        }
    }

    if !cur_events.is_empty() {
        if let Some(label) = active_footnote {
            footnotes.insert(label, cur_events);
        } else {
            blocks.push(make_top_level_block(cur_events));
        }
    }

    (blocks, footnotes)
}

fn make_top_level_block<'a>(events: Vec<Event<'a>>) -> TopLevelBlock<'a> {
    let mut heading: Option<(u8, String)> = None;
    let mut char_count = 0usize;

    if let Some(Event::Start(Tag::Heading { level, .. })) = events.first() {
        let text = collect_plain_text(&events);
        heading = Some((heading_level_num(*level), text));
    }

    for ev in &events {
        match ev {
            Event::Text(t)
            | Event::Code(t)
            | Event::InlineMath(t)
            | Event::DisplayMath(t) => {
                char_count += t.chars().count();
            }
            _ => {}
        }
    }

    TopLevelBlock {
        events,
        heading,
        char_count,
    }
}

fn collect_plain_text(events: &[Event<'_>]) -> String {
    let mut out = String::new();
    for ev in events {
        match ev {
            Event::Text(t) | Event::Code(t) => out.push_str(t),
            Event::InlineMath(m) => {
                out.push('$');
                out.push_str(m);
                out.push('$');
            }
            Event::DisplayMath(m) => {
                out.push_str("$$");
                out.push_str(m);
                out.push_str("$$");
            }
            Event::SoftBreak | Event::HardBreak => out.push(' '),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Decide:
/// - optional inferred document title (when document starts with a single top-level H1)
/// - optional heading level to split Spine chapters on (`None` => single chapter)
/// - whether the leading H1 acts as a document title rather than a split sibling
fn decide_chapter_split(blocks: &[TopLevelBlock<'_>]) -> (Option<String>, Option<u8>, bool) {
    let mut counts = [0usize; 7];
    let mut first_h1_idx: Option<usize> = None;
    let mut first_h1_title: Option<String> = None;
    let mut total_chars = 0usize;

    for (idx, b) in blocks.iter().enumerate() {
        total_chars += b.char_count;
        if let Some((lvl, ref title)) = b.heading {
            if (1..=6).contains(&lvl) {
                counts[lvl as usize] += 1;
                if lvl == 1 && first_h1_idx.is_none() && !title.trim().is_empty() {
                    first_h1_idx = Some(idx);
                    first_h1_title = Some(title.trim().to_string());
                }
            }
        }
    }

    // Infer title if there is a single H1 near the start of the document
    let inferred_title = if counts[1] == 1 {
        let chars_before_h1: usize = blocks[..first_h1_idx.unwrap_or(0)]
            .iter()
            .map(|b| b.char_count)
            .sum();
        if chars_before_h1 <= 300 {
            first_h1_title
        } else {
            None
        }
    } else {
        None
    };

    // Keep short documents in a single cohesive chapter
    if total_chars < SHORT_DOC_CHAR_THRESHOLD {
        return (inferred_title, None, false);
    }

    // Multiple H1s -> split by H1
    if counts[1] >= 2 {
        return (inferred_title, Some(1), false);
    }

    // Single leading H1 as doc title + multiple H2s -> split by H2
    if counts[1] == 1 && counts[2] >= 2 {
        return (inferred_title, Some(2), true);
    }

    // Otherwise pick the highest heading level that appears at least twice
    for lvl in 2..=4u8 {
        if counts[lvl as usize] >= 2 {
            return (inferred_title, Some(lvl), false);
        }
    }

    (inferred_title, None, false)
}

struct ChapterGroup<'a> {
    title: String,
    blocks: Vec<TopLevelBlock<'a>>,
}

fn group_blocks_into_chapters<'a>(
    blocks: Vec<TopLevelBlock<'a>>,
    split_level: Option<u8>,
    has_doc_title_h1: bool,
    doc_title: &str,
) -> Vec<ChapterGroup<'a>> {
    let Some(target_lvl) = split_level else {
        return vec![ChapterGroup {
            title: doc_title.to_string(),
            blocks,
        }];
    };

    let mut groups: Vec<ChapterGroup<'a>> = Vec::new();
    let mut preamble: Vec<TopLevelBlock<'a>> = Vec::new();
    let mut current: Option<ChapterGroup<'a>> = None;

    for block in blocks {
        let is_split_heading = block
            .heading
            .as_ref()
            .is_some_and(|(lvl, _)| *lvl == target_lvl);

        if is_split_heading {
            if let Some(finished) = current.take() {
                groups.push(finished);
            }
            let heading_title = block
                .heading
                .as_ref()
                .map(|(_, t)| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| format!("第 {} 节", groups.len() + 1));
            current = Some(ChapterGroup {
                title: heading_title,
                blocks: vec![block],
            });
        } else if let Some(ref mut cur) = current {
            cur.blocks.push(block);
        } else {
            preamble.push(block);
        }
    }

    if let Some(finished) = current {
        groups.push(finished);
    }

    if !preamble.is_empty() {
        let preamble_has_body = preamble.iter().any(|b| {
            let is_doc_h1 = has_doc_title_h1 && b.heading.as_ref().is_some_and(|(l, _)| *l == 1);
            !is_doc_h1 && (b.char_count > 0 || block_contains_image(&b.events))
        });

        if groups.is_empty() {
            groups.push(ChapterGroup {
                title: doc_title.to_string(),
                blocks: preamble,
            });
        } else if preamble_has_body {
            let preamble_title = preamble
                .iter()
                .find_map(|b| b.heading.as_ref().map(|(_, t)| t.trim().to_string()))
                .filter(|t| !t.is_empty() && t != doc_title)
                .unwrap_or_else(|| "引言".to_string());
            groups.insert(
                0,
                ChapterGroup {
                    title: preamble_title,
                    blocks: preamble,
                },
            );
        } else {
            // Only the doc H1 title before first H2: prepend it onto the first chapter so it renders cleanly
            let first = &mut groups[0];
            preamble.append(&mut first.blocks);
            first.blocks = preamble;
        }
    }

    if groups.is_empty() {
        groups.push(ChapterGroup {
            title: doc_title.to_string(),
            blocks: Vec::new(),
        });
    }

    groups
}

fn block_contains_image(events: &[Event<'_>]) -> bool {
    events
        .iter()
        .any(|ev| matches!(ev, Event::Start(Tag::Image { .. })))
}

struct ChapterXhtmlRenderer<'a> {
    assets: &'a mut AssetCollector,
    sub_toc_level: Option<u8>,
    out: String,
    pub sub_entries: Vec<CompiledTocSubEntry>,
    next_sec_id: usize,
    table_alignments: Vec<Alignment>,
    in_table_head: bool,
    table_col_idx: usize,
    referenced_footnotes: Vec<String>,
    footnote_numbers: HashMap<String, usize>,
    suppressed_html_tag: Option<String>,
    open_inline_html_tags: Vec<String>,
}

impl<'a> ChapterXhtmlRenderer<'a> {
    fn new(assets: &'a mut AssetCollector, sub_toc_level: Option<u8>) -> Self {
        Self {
            assets,
            sub_toc_level,
            out: String::with_capacity(4096),
            sub_entries: Vec::new(),
            next_sec_id: 1,
            table_alignments: Vec::new(),
            in_table_head: false,
            table_col_idx: 0,
            referenced_footnotes: Vec::new(),
            footnote_numbers: HashMap::new(),
            suppressed_html_tag: None,
            open_inline_html_tags: Vec::new(),
        }
    }

    fn flush_open_inline_html(&mut self) {
        self.suppressed_html_tag = None;
        while let Some(tag) = self.open_inline_html_tags.pop() {
            self.out.push_str("</");
            self.out.push_str(&tag);
            self.out.push('>');
        }
    }

    fn finish(mut self) -> (String, Vec<CompiledTocSubEntry>) {
        self.flush_open_inline_html();
        (self.out, self.sub_entries)
    }

    fn finish_body(mut self) -> String {
        self.flush_open_inline_html();
        self.out
    }

    fn render_block(&mut self, events: &[Event<'_>]) {
        // Fast-path standalone figure paragraph: `<p><img .../></p>` -> `<figure>...</figure>`
        if let Some((dest, alt_text)) = extract_standalone_image_paragraph(events) {
            self.render_standalone_figure(&dest, &alt_text);
            return;
        }
        self.render_event_slice(events);
    }

    fn render_standalone_figure(&mut self, dest: &str, alt: &str) {
        match self.assets.resolve_image(dest) {
            ResolvedImageRef::Bundled { chapter_href } => {
                let clean_alt = alt.trim();
                self.out.push_str("<figure class=\"folio-figure\"><img src=\"");
                self.out.push_str(&escape_xml_attr(&chapter_href));
                self.out.push_str("\" alt=\"");
                self.out.push_str(&escape_xml_attr(clean_alt));
                self.out.push_str("\"/>");
                if is_meaningful_caption(clean_alt) {
                    self.out.push_str("<figcaption>");
                    self.out.push_str(&escape_xml_text(clean_alt));
                    self.out.push_str("</figcaption>");
                }
                self.out.push_str("</figure>\n");
            }
            ResolvedImageRef::External { url } => {
                let label = if alt.trim().is_empty() {
                    format!("[外部图片: {url}]")
                } else {
                    format!("[外部图片: {}]", alt.trim())
                };
                self.out.push_str("<p class=\"folio-img-placeholder\">");
                self.out.push_str(&escape_xml_text(&label));
                self.out.push_str("</p>\n");
            }
            ResolvedImageRef::Missing => {
                let label = if alt.trim().is_empty() {
                    "[本地图片未找到]".to_string()
                } else {
                    format!("[图片未找到: {}]", alt.trim())
                };
                self.out.push_str("<p class=\"folio-img-placeholder\">");
                self.out.push_str(&escape_xml_text(&label));
                self.out.push_str("</p>\n");
            }
        }
    }

    fn render_event_slice(&mut self, events: &[Event<'_>]) {
        let mut i = 0usize;
        while i < events.len() {
            // While inside a suppressed inline HTML element (e.g. `<script>...</script>`),
            // drop all events until the matching closing InlineHtml tag.
            if self.suppressed_html_tag.is_some() {
                if let Event::InlineHtml(raw_html) | Event::Html(raw_html) = &events[i] {
                    self.handle_inline_html(raw_html);
                }
                i += 1;
                continue;
            }

            match &events[i] {
                Event::Start(Tag::Heading { level, .. }) => {
                    let lvl = heading_level_num(*level);
                    let end_idx = find_matching_end(events, i);
                    let inner = &events[i + 1..end_idx];
                    let plain = collect_plain_text(inner);

                    let id_attr = if self.sub_toc_level == Some(lvl) && !plain.trim().is_empty() {
                        let frag = format!("sec-{}", self.next_sec_id);
                        self.next_sec_id += 1;
                        self.sub_entries.push(CompiledTocSubEntry {
                            title: plain.trim().to_string(),
                            fragment_id: frag.clone(),
                        });
                        format!(" id=\"{frag}\"")
                    } else {
                        String::new()
                    };

                    self.out.push_str(&format!("<h{lvl}{id_attr}>"));
                    self.render_event_slice(inner);
                    self.flush_open_inline_html();
                    self.out.push_str(&format!("</h{lvl}>\n"));
                    i = end_idx + 1;
                    continue;
                }
                Event::Start(Tag::Paragraph) => {
                    let end_idx = find_matching_end(events, i);
                    let inner = &events[i + 1..end_idx];
                    // If paragraph contains only a single DisplayMath event, emit clean block math container
                    if inner.len() == 1 {
                        if let Event::DisplayMath(tex) = &inner[0] {
                            self.render_display_math(tex);
                            i = end_idx + 1;
                            continue;
                        }
                    }
                    self.out.push_str("<p>");
                    self.render_event_slice(inner);
                    self.flush_open_inline_html();
                    self.out.push_str("</p>\n");
                    i = end_idx + 1;
                    continue;
                }
                Event::Start(Tag::CodeBlock(kind)) => {
                    let end_idx = find_matching_end(events, i);
                    let mut code_text = String::new();
                    for ev in &events[i + 1..end_idx] {
                        if let Event::Text(t) = ev {
                            code_text.push_str(t);
                        }
                    }
                    let lang = match kind {
                        CodeBlockKind::Fenced(info) => info
                            .split_whitespace()
                            .next()
                            .unwrap_or("")
                            .chars()
                            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+' | '#'))
                            .collect::<String>(),
                        CodeBlockKind::Indented => String::new(),
                    };
                    self.out
                        .push_str("<pre data-folio-block=\"code\" class=\"folio-code-block\"><code");
                    if !lang.is_empty() {
                        self.out.push_str(" class=\"language-");
                        self.out.push_str(&escape_xml_attr(&lang));
                        self.out.push('"');
                    }
                    self.out.push('>');
                    self.out.push_str(&escape_xml_text(&code_text));
                    self.out.push_str("</code></pre>\n");
                    i = end_idx + 1;
                    continue;
                }
                Event::Start(Tag::BlockQuote(kind)) => {
                    let end_idx = find_matching_end(events, i);
                    let inner = &events[i + 1..end_idx];
                    if let Some(bq_kind) = kind {
                        let (cls, label) = callout_meta(*bq_kind);
                        self.out
                            .push_str(&format!("<blockquote class=\"folio-callout {cls}\">"));
                        self.out.push_str(&format!(
                            "<p class=\"folio-callout-title\">{}</p>\n",
                            escape_xml_text(label)
                        ));
                    } else {
                        self.out.push_str("<blockquote>\n");
                    }
                    self.render_event_slice(inner);
                    self.out.push_str("</blockquote>\n");
                    i = end_idx + 1;
                    continue;
                }
                Event::Start(Tag::List(start_num)) => {
                    if let Some(start) = start_num {
                        if *start != 1 {
                            self.out.push_str(&format!("<ol start=\"{start}\">\n"));
                        } else {
                            self.out.push_str("<ol>\n");
                        }
                    } else {
                        self.out.push_str("<ul>\n");
                    }
                }
                Event::End(TagEnd::List(ordered)) => {
                    if *ordered {
                        self.out.push_str("</ol>\n");
                    } else {
                        self.out.push_str("</ul>\n");
                    }
                }
                Event::Start(Tag::Item) => self.out.push_str("<li>"),
                Event::End(TagEnd::Item) => {
                    self.flush_open_inline_html();
                    self.out.push_str("</li>\n");
                }
                Event::TaskListMarker(checked) => {
                    self.out.push_str(if *checked { "☑ " } else { "☐ " });
                }
                Event::Start(Tag::Table(alignments)) => {
                    self.table_alignments = alignments.clone();
                    self.out.push_str("<table class=\"folio-table\">\n");
                }
                Event::End(TagEnd::Table) => {
                    self.out.push_str("</tbody>\n</table>\n");
                    self.table_alignments.clear();
                }
                Event::Start(Tag::TableHead) => {
                    self.in_table_head = true;
                    self.table_col_idx = 0;
                    self.out.push_str("<thead>\n<tr>");
                }
                Event::End(TagEnd::TableHead) => {
                    self.in_table_head = false;
                    self.out.push_str("</tr>\n</thead>\n<tbody>\n");
                }
                Event::Start(Tag::TableRow) => {
                    self.table_col_idx = 0;
                    self.out.push_str("<tr>");
                }
                Event::End(TagEnd::TableRow) => {
                    self.out.push_str("</tr>\n");
                }
                Event::Start(Tag::TableCell) => {
                    let tag = if self.in_table_head { "th" } else { "td" };
                    let align = self
                        .table_alignments
                        .get(self.table_col_idx)
                        .copied()
                        .unwrap_or(Alignment::None);
                    self.table_col_idx += 1;
                    match align {
                        Alignment::Left => self.out.push_str(&format!("<{tag} style=\"text-align:left\">")),
                        Alignment::Center => self.out.push_str(&format!("<{tag} style=\"text-align:center\">")),
                        Alignment::Right => self.out.push_str(&format!("<{tag} style=\"text-align:right\">")),
                        Alignment::None => self.out.push_str(&format!("<{tag}>")),
                    }
                }
                Event::End(TagEnd::TableCell) => {
                    self.flush_open_inline_html();
                    let tag = if self.in_table_head { "th" } else { "td" };
                    self.out.push_str(&format!("</{tag}>"));
                }
                Event::Start(Tag::Emphasis) => self.out.push_str("<em>"),
                Event::End(TagEnd::Emphasis) => self.out.push_str("</em>"),
                Event::Start(Tag::Strong) => self.out.push_str("<strong>"),
                Event::End(TagEnd::Strong) => self.out.push_str("</strong>"),
                Event::Start(Tag::Strikethrough) => self.out.push_str("<del>"),
                Event::End(TagEnd::Strikethrough) => self.out.push_str("</del>"),
                Event::Start(Tag::Superscript) => self.out.push_str("<sup>"),
                Event::End(TagEnd::Superscript) => self.out.push_str("</sup>"),
                Event::Start(Tag::Subscript) => self.out.push_str("<sub>"),
                Event::End(TagEnd::Subscript) => self.out.push_str("</sub>"),
                Event::Start(Tag::Link { dest_url, title, .. }) => {
                    let end_idx = find_matching_end(events, i);
                    let inner = &events[i + 1..end_idx];
                    if is_safe_link_href(dest_url) {
                        self.out.push_str("<a href=\"");
                        self.out.push_str(&escape_xml_attr(dest_url));
                        self.out.push('"');
                        if !title.is_empty() {
                            self.out.push_str(" title=\"");
                            self.out.push_str(&escape_xml_attr(title));
                            self.out.push('"');
                        }
                        self.out.push('>');
                        self.render_event_slice(inner);
                        self.out.push_str("</a>");
                    } else {
                        self.render_event_slice(inner);
                    }
                    i = end_idx + 1;
                    continue;
                }
                Event::Start(Tag::Image { dest_url, .. }) => {
                    let end_idx = find_matching_end(events, i);
                    let alt = collect_plain_text(&events[i + 1..end_idx]);
                    match self.assets.resolve_image(dest_url) {
                        ResolvedImageRef::Bundled { chapter_href } => {
                            self.out.push_str("<img src=\"");
                            self.out.push_str(&escape_xml_attr(&chapter_href));
                            self.out.push_str("\" alt=\"");
                            self.out.push_str(&escape_xml_attr(alt.trim()));
                            self.out.push_str("\"/>");
                        }
                        ResolvedImageRef::External { url } => {
                            let label = if alt.trim().is_empty() {
                                format!("[外部图片: {url}]")
                            } else {
                                format!("[外部图片: {}]", alt.trim())
                            };
                            self.out.push_str(&escape_xml_text(&label));
                        }
                        ResolvedImageRef::Missing => {
                            let label = if alt.trim().is_empty() {
                                "[图片未找到]".to_string()
                            } else {
                                format!("[图片未找到: {}]", alt.trim())
                            };
                            self.out.push_str(&escape_xml_text(&label));
                        }
                    }
                    i = end_idx + 1;
                    continue;
                }
                Event::Text(text) => {
                    self.out.push_str(&escape_xml_text(text));
                }
                Event::Code(code) => {
                    self.out.push_str("<code>");
                    self.out.push_str(&escape_xml_text(code));
                    self.out.push_str("</code>");
                }
                Event::InlineMath(tex) => {
                    self.render_inline_math(tex);
                }
                Event::DisplayMath(tex) => {
                    self.render_display_math(tex);
                }
                Event::FootnoteReference(label) => {
                    let key = label.to_string();
                    let num = if let Some(&existing) = self.footnote_numbers.get(&key) {
                        existing
                    } else {
                        let next = self.referenced_footnotes.len() + 1;
                        self.referenced_footnotes.push(key.clone());
                        self.footnote_numbers.insert(key, next);
                        next
                    };
                    self.out.push_str(&format!(
                        "<a epub:type=\"noteref\" role=\"doc-noteref\" href=\"#fn-{num}\" id=\"fnref-{num}\" class=\"folio-noteref\">[{num}]</a>"
                    ));
                }
                Event::SoftBreak => self.out.push('\n'),
                Event::HardBreak => self.out.push_str("<br/>"),
                Event::Rule => self.out.push_str("<hr/>\n"),
                Event::Html(raw_html) => {
                    self.render_sanitized_html(raw_html);
                }
                Event::InlineHtml(raw_html) => {
                    self.handle_inline_html(raw_html);
                }
                _ => {}
            }
            i += 1;
        }
    }

    fn render_inline_math(&mut self, tex: &str) {
        let trimmed = tex.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Some(mathml) = compile_latex_to_safe_mathml(trimmed, DisplayStyle::Inline) {
            self.out.push_str(&mathml);
        } else {
            self.out.push_str("<span class=\"folio-math-fallback\"><code>$");
            self.out.push_str(&escape_xml_text(trimmed));
            self.out.push_str("$</code></span>");
        }
    }

    fn render_display_math(&mut self, tex: &str) {
        let trimmed = tex.trim();
        if trimmed.is_empty() {
            return;
        }
        self.out.push_str("<p class=\"folio-math-block\">");
        if let Some(mathml) = compile_latex_to_safe_mathml(trimmed, DisplayStyle::Block) {
            self.out.push_str(&mathml);
        } else {
            self.out.push_str("<span class=\"folio-math-fallback\"><code>$$");
            self.out.push_str(&escape_xml_text(trimmed));
            self.out.push_str("$$</code></span>");
        }
        self.out.push_str("</p>\n");
    }

    fn render_referenced_footnotes(&mut self, defs: &BTreeMap<String, Vec<Event<'_>>>) {
        if self.referenced_footnotes.is_empty() {
            return;
        }
        let ordered = self.referenced_footnotes.clone();
        let mut rendered_any = false;
        let mut section_html = String::from("<section epub:type=\"footnotes\" class=\"folio-footnotes\"><hr/>\n");
        for (idx, key) in ordered.iter().enumerate() {
            let Some(fn_events) = defs.get(key) else {
                continue;
            };
            rendered_any = true;
            let num = idx + 1;
            let mut sub = ChapterXhtmlRenderer::new(self.assets, None);
            sub.render_event_slice(fn_events);
            let inner = sub.finish_body();
            section_html.push_str(&format!(
                "<aside epub:type=\"footnote\" role=\"doc-footnote\" id=\"fn-{num}\" class=\"folio-footnote\"><p class=\"folio-footnote-num\">[{num}]</p>{inner}</aside>\n"
            ));
        }
        section_html.push_str("</section>\n");
        if rendered_any {
            self.out.push_str(&section_html);
        }
    }

    /// Handle a single `pulldown-cmark` `Event::InlineHtml` token (which may be a standalone
    /// opening tag like `<sup>`, closing tag `</sup>`, void tag `<br>`/`<img ...>`, or dangerous
    /// `<script>`/`<style>` whose inner text events must be suppressed until its closing tag).
    fn handle_inline_html(&mut self, raw_html: &str) {
        let trimmed = raw_html.trim();
        if trimmed.is_empty() || (trimmed.starts_with("<!--") && trimmed.ends_with("-->")) {
            return;
        }

        // Closing tag: `</tag>`
        if let Some(after_slash) = trimmed.strip_prefix("</") {
            let tag = after_slash
                .trim_end_matches('>')
                .trim()
                .to_ascii_lowercase();
            if let Some(ref suppressed) = self.suppressed_html_tag {
                if suppressed == &tag {
                    self.suppressed_html_tag = None;
                }
                return;
            }
            if let Some(pos) = self.open_inline_html_tags.iter().rposition(|t| t == &tag) {
                while self.open_inline_html_tags.len() > pos {
                    if let Some(closing) = self.open_inline_html_tags.pop() {
                        self.out.push_str("</");
                        self.out.push_str(&closing);
                        self.out.push('>');
                    }
                }
            }
            return;
        }

        if self.suppressed_html_tag.is_some() {
            return;
        }

        // Single opening / void / self-closing tag `<tag ...>`
        if trimmed.starts_with('<') && trimmed.ends_with('>') && !trimmed[1..trimmed.len() - 1].contains('<') {
            let inner = trimmed[1..trimmed.len() - 1].trim();
            let self_closing = inner.ends_with('/');
            let tag_name: String = inner
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == ':' || *c == '-')
                .collect::<String>()
                .to_ascii_lowercase();

            if matches!(
                tag_name.as_str(),
                "script" | "style" | "iframe" | "object" | "embed"
            ) {
                if !self_closing {
                    self.suppressed_html_tag = Some(tag_name);
                }
                return;
            }
            if matches!(tag_name.as_str(), "br" | "hr" | "img") {
                self.render_sanitized_html(trimmed);
                return;
            }
            if matches!(
                tag_name.as_str(),
                "sup" | "sub" | "mark" | "kbd" | "u" | "s" | "del" | "strong" | "b" | "em" | "i" | "span" | "code"
            ) {
                if !self_closing {
                    self.out.push('<');
                    self.out.push_str(&tag_name);
                    self.out.push('>');
                    self.open_inline_html_tags.push(tag_name);
                }
                return;
            }
            return;
        }

        // Fallback for multi-tag raw HTML fragments
        self.render_sanitized_html(trimmed);
    }

    /// Safely convert embedded raw HTML snippets (common in MinerU/Typora/Obsidian Markdown,
    /// especially `<img src="...">`, `<br>`, `<sup>`, `<sub>`, `<table>`) into strictly
    /// well-formed XHTML while stripping dangerous tags/attributes.
    fn render_sanitized_html(&mut self, raw_html: &str) {
        let trimmed = raw_html.trim();
        if trimmed.is_empty() {
            return;
        }
        // Ignore pure HTML comments
        if trimmed.starts_with("<!--") && trimmed.ends_with("-->") {
            return;
        }

        let doc = HtmlDoc::parse(trimmed);
        let mut rendered = String::new();
        for &child in &doc.nodes[doc.root].children {
            self.serialize_sanitized_dom(&doc, child, &mut rendered);
        }
        self.out.push_str(&rendered);
    }

    fn serialize_sanitized_dom(&mut self, doc: &HtmlDoc, node_id: usize, out: &mut String) {
        match &doc.nodes[node_id].kind {
            NodeKind::Document => {
                for &child in &doc.nodes[node_id].children {
                    self.serialize_sanitized_dom(doc, child, out);
                }
            }
            NodeKind::Text(t) => {
                out.push_str(&escape_xml_text(t));
            }
            NodeKind::Element(el) => {
                let tag = el.local_name.as_str();
                if matches!(
                    tag,
                    "script" | "style" | "iframe" | "object" | "embed" | "form" | "input" | "button"
                ) {
                    return;
                }
                if tag == "img" {
                    let src = doc.get_attr(node_id, "src").unwrap_or("").trim();
                    let alt = doc.get_attr(node_id, "alt").unwrap_or("").trim();
                    if !src.is_empty() {
                        match self.assets.resolve_image(src) {
                            ResolvedImageRef::Bundled { chapter_href } => {
                                out.push_str("<img src=\"");
                                out.push_str(&escape_xml_attr(&chapter_href));
                                out.push_str("\" alt=\"");
                                out.push_str(&escape_xml_attr(alt));
                                out.push_str("\"/>");
                            }
                            ResolvedImageRef::External { url } => {
                                let label = if alt.is_empty() {
                                    format!("[外部图片: {url}]")
                                } else {
                                    format!("[外部图片: {alt}]")
                                };
                                out.push_str(&escape_xml_text(&label));
                            }
                            ResolvedImageRef::Missing => {
                                let label = if alt.is_empty() {
                                    "[图片未找到]".to_string()
                                } else {
                                    format!("[图片未找到: {alt}]")
                                };
                                out.push_str(&escape_xml_text(&label));
                            }
                        }
                    }
                    return;
                }
                if tag == "br" {
                    out.push_str("<br/>");
                    return;
                }
                if tag == "hr" {
                    out.push_str("<hr/>");
                    return;
                }

                let allowed = matches!(
                    tag,
                    "p" | "div"
                        | "span"
                        | "strong"
                        | "b"
                        | "em"
                        | "i"
                        | "u"
                        | "s"
                        | "del"
                        | "mark"
                        | "sup"
                        | "sub"
                        | "kbd"
                        | "code"
                        | "pre"
                        | "blockquote"
                        | "ul"
                        | "ol"
                        | "li"
                        | "table"
                        | "thead"
                        | "tbody"
                        | "tfoot"
                        | "tr"
                        | "th"
                        | "td"
                        | "figure"
                        | "figcaption"
                        | "details"
                        | "summary"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "a"
                );

                if !allowed {
                    for &child in &doc.nodes[node_id].children {
                        self.serialize_sanitized_dom(doc, child, out);
                    }
                    return;
                }

                out.push('<');
                out.push_str(tag);
                if tag == "a" {
                    if let Some(href) = doc.get_attr(node_id, "href") {
                        if is_safe_link_href(href) {
                            out.push_str(" href=\"");
                            out.push_str(&escape_xml_attr(href));
                            out.push('"');
                        }
                    }
                }
                if matches!(tag, "td" | "th") {
                    for attr_name in ["colspan", "rowspan"] {
                        if let Some(v) = doc.get_attr(node_id, attr_name) {
                            if v.chars().all(|c| c.is_ascii_digit()) && !v.is_empty() {
                                out.push(' ');
                                out.push_str(attr_name);
                                out.push_str("=\"");
                                out.push_str(v);
                                out.push('"');
                            }
                        }
                    }
                }
                out.push('>');
                for &child in &doc.nodes[node_id].children {
                    self.serialize_sanitized_dom(doc, child, out);
                }
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
        }
    }
}

fn find_matching_end(events: &[Event<'_>], start_idx: usize) -> usize {
    let mut depth = 0usize;
    for (idx, ev) in events.iter().enumerate().skip(start_idx) {
        match ev {
            Event::Start(_) => depth += 1,
            Event::End(_) => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return idx;
                }
            }
            _ => {}
        }
    }
    events.len().saturating_sub(1)
}

fn extract_standalone_image_paragraph(events: &[Event<'_>]) -> Option<(String, String)> {
    if !matches!(events.first(), Some(Event::Start(Tag::Paragraph)))
        || !matches!(events.last(), Some(Event::End(TagEnd::Paragraph)))
    {
        return None;
    }
    let inner = &events[1..events.len() - 1];
    let mut img_dest: Option<String> = None;
    let mut alt = String::new();
    let mut i = 0usize;
    while i < inner.len() {
        match &inner[i] {
            Event::Start(Tag::Image { dest_url, .. }) => {
                if img_dest.is_some() {
                    return None;
                }
                let end_idx = find_matching_end(inner, i);
                img_dest = Some(dest_url.to_string());
                alt = collect_plain_text(&inner[i + 1..end_idx]);
                i = end_idx + 1;
                continue;
            }
            Event::Text(t) if t.trim().is_empty() => {}
            Event::SoftBreak => {}
            _ => return None,
        }
        i += 1;
    }
    img_dest.map(|d| (d, alt))
}

fn is_meaningful_caption(alt: &str) -> bool {
    let trimmed = alt.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "image" | "img" | "picture" | "pic" | "photo" | "figure" | "fig" | "插图" | "图片"
    ) {
        return false;
    }
    if [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
    {
        return false;
    }
    true
}

fn callout_meta(kind: BlockQuoteKind) -> (&'static str, &'static str) {
    match kind {
        BlockQuoteKind::Note => ("folio-callout-note", "说明"),
        BlockQuoteKind::Tip => ("folio-callout-tip", "提示"),
        BlockQuoteKind::Important => ("folio-callout-important", "重要"),
        BlockQuoteKind::Warning => ("folio-callout-warning", "注意"),
        BlockQuoteKind::Caution => ("folio-callout-caution", "警告"),
    }
}

fn is_safe_link_href(href: &str) -> bool {
    let trimmed = href.trim().to_ascii_lowercase();
    trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with('#')
}

/// Compile LaTeX formula into strictly well-formed EPUB 3 MathML with `alttext` set to the
/// original LaTeX source (so `SourceBlock` indexing extracts clean `$...$` / `$$...$$`).
pub fn compile_latex_to_safe_mathml(latex: &str, display: DisplayStyle) -> Option<String> {
    let raw = latex_to_mathml(latex, display).ok()?;
    let trimmed = raw.trim();
    if !trimmed.starts_with("<math") || !trimmed.ends_with("</math>") {
        return None;
    }

    // Inject `alttext="..."` onto the opening `<math ...>` tag
    let open_end = trimmed.find('>')?;
    let mut with_alt = String::with_capacity(trimmed.len() + latex.len() + 16);
    with_alt.push_str(&trimmed[..open_end]);
    with_alt.push_str(" alttext=\"");
    with_alt.push_str(&escape_xml_attr(latex));
    with_alt.push('"');
    with_alt.push_str(&trimmed[open_end..]);

    // Convert any HTML named entities (unsafe in strict XML without DTD) into numeric entities
    let xml_safe = sanitize_xml_named_entities(&with_alt);

    // Strictly verify well-formed XML via quick-xml
    if !is_well_formed_xml_fragment(&xml_safe) {
        return None;
    }

    Some(xml_safe)
}

fn sanitize_xml_named_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    while i < len {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i + 1..].find(';') {
                let entity = &input[i + 1..i + 1 + semi_rel];
                if !entity.is_empty()
                    && entity.len() <= 24
                    && !entity.contains(['&', '<', '>', ' ', '\n'])
                {
                    if matches!(entity, "amp" | "lt" | "gt" | "quot" | "apos")
                        || entity.starts_with('#')
                    {
                        out.push_str(&input[i..=i + 1 + semi_rel]);
                        i = i + 1 + semi_rel + 1;
                        continue;
                    }
                    if let Some(resolved) = crate::epub::dom::resolve_html_entity(entity) {
                        out.push_str(&escape_xml_text(resolved));
                        i = i + 1 + semi_rel + 1;
                        continue;
                    }
                }
            }
            out.push_str("&amp;");
            i += 1;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn is_well_formed_xml_fragment(xml: &str) -> bool {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().check_end_names = true;
    loop {
        match reader.read_event() {
            Ok(quick_xml::events::Event::Eof) => return true,
            Ok(_) => {}
            Err(_) => return false,
        }
    }
}

pub fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\0' => {}
            _ => out.push(ch),
        }
    }
    out
}

pub fn escape_xml_attr(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\0' => {}
            _ => out.push(ch),
        }
    }
    out
}

fn wrap_xhtml_document(title: &str, language: &str, body_html: &str) -> String {
    let lang = if language.trim().is_empty() {
        "zh-CN"
    } else {
        language.trim()
    };
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="{lang}" lang="{lang}">
<head>
  <meta charset="utf-8"/>
  <title>{title}</title>
  <link rel="stylesheet" type="text/css" href="../styles/folio-md.css"/>
</head>
<body>
{body_html}</body>
</html>
"#,
        lang = escape_xml_attr(lang),
        title = escape_xml_text(title),
        body_html = body_html
    )
}
