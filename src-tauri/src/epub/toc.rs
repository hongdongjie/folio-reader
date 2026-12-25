use crate::epub::dom::{HtmlDoc, NodeKind};
use crate::epub::indexer::normalize_source_text;
use crate::epub::opf::has_token;
use crate::epub::zip_safe::zip_dirname;

#[derive(Debug, Clone)]
pub struct TocLink {
    pub href: String,
    pub title: String,
    pub base_dir: String,
    pub depth: i64,
}

/// Parse EPUB 3 Navigation Document (`nav.xhtml`) TOC links with nesting depth.
pub fn parse_nav_toc(nav_html: &str, nav_path: &str) -> Vec<TocLink> {
    let doc = HtmlDoc::parse(nav_html);
    let base_dir = zip_dirname(nav_path);

    let mut toc_nav: Option<usize> = None;
    let mut fallback_nav: Option<usize> = None;

    for (idx, node) in doc.nodes.iter().enumerate() {
        if let NodeKind::Element(el) = &node.kind {
            if el.local_name == "nav" {
                let epub_type = doc.get_attr(idx, "epub:type").unwrap_or("");
                let role = doc.get_attr(idx, "role").unwrap_or("");
                if has_token(epub_type, "toc") || role.eq_ignore_ascii_case("doc-toc") {
                    toc_nav = Some(idx);
                    break;
                }
                if fallback_nav.is_none() && contains_ol(&doc, idx) {
                    fallback_nav = Some(idx);
                }
            }
        }
    }

    let Some(nav_id) = toc_nav.or(fallback_nav) else {
        return Vec::new();
    };

    let mut links = Vec::new();
    collect_nav_li(&doc, nav_id, 0, &base_dir, &mut links);
    links
}

fn contains_ol(doc: &HtmlDoc, node_id: usize) -> bool {
    for &child in &doc.nodes[node_id].children {
        if let Some(el) = doc.element(child) {
            if el.local_name == "ol" || el.local_name == "ul" {
                return true;
            }
        }
        if contains_ol(doc, child) {
            return true;
        }
    }
    false
}

fn collect_nav_li(
    doc: &HtmlDoc,
    node_id: usize,
    li_depth: i64,
    base_dir: &str,
    out: &mut Vec<TocLink>,
) {
    for &child in &doc.nodes[node_id].children {
        if let Some(el) = doc.element(child) {
            if el.local_name == "li" {
                // Direct child <a> or <span> matching Koodo sourceIndex.ts
                if let Some(&label_id) = doc.nodes[child].children.iter().find(|&&cid| {
                    matches!(
                        doc.element(cid).map(|e| e.local_name.as_str()),
                        Some("a") | Some("span")
                    )
                }) {
                    let href = doc.get_attr(label_id, "href").unwrap_or("").trim().to_string();
                    let title = normalize_source_text(&doc.collect_text(label_id));
                    if !title.is_empty() {
                        out.push(TocLink {
                            href,
                            title,
                            base_dir: base_dir.to_string(),
                            depth: li_depth,
                        });
                    }
                }
                collect_nav_li(doc, child, li_depth + 1, base_dir, out);
                continue;
            }
        }
        collect_nav_li(doc, child, li_depth, base_dir, out);
    }
}

/// Parse EPUB 2 NCX (`toc.ncx`) navigation points with nesting depth.
pub fn parse_ncx_toc(ncx_xml: &str, ncx_path: &str) -> Vec<TocLink> {
    let doc = HtmlDoc::parse(ncx_xml);
    let base_dir = zip_dirname(ncx_path);
    let mut links = Vec::new();
    collect_nav_points(&doc, doc.root, 0, &base_dir, &mut links);
    links
}

fn collect_nav_points(
    doc: &HtmlDoc,
    node_id: usize,
    depth: i64,
    base_dir: &str,
    out: &mut Vec<TocLink>,
) {
    for &child in &doc.nodes[node_id].children {
        if let Some(el) = doc.element(child) {
            if el.local_name == "navpoint" {
                let mut label_text = String::new();
                let mut content_src = String::new();
                for &sub in &doc.nodes[child].children {
                    if let Some(sub_el) = doc.element(sub) {
                        if sub_el.local_name == "navlabel" && label_text.is_empty() {
                            label_text = normalize_source_text(&doc.collect_text(sub));
                        } else if sub_el.local_name == "content" && content_src.is_empty() {
                            content_src = doc.get_attr(sub, "src").unwrap_or("").trim().to_string();
                        }
                    }
                }
                if !content_src.is_empty() {
                    out.push(TocLink {
                        href: content_src,
                        title: label_text,
                        base_dir: base_dir.to_string(),
                        depth,
                    });
                }
                collect_nav_points(doc, child, depth + 1, base_dir, out);
                continue;
            }
        }
        collect_nav_points(doc, child, depth, base_dir, out);
    }
}
