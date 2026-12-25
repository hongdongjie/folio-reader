use crate::epub::dom::{local_name_of, resolve_html_entity, unescape_html_text};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use std::collections::HashMap;

#[derive(Debug, Clone, Default)]
pub struct EpubMetadata {
    pub title: String,
    pub author: String,
    pub publisher: String,
    pub language: String,
}

#[derive(Debug, Clone)]
pub struct ManifestItem {
    pub id: String,
    pub href: String,
    pub media_type: String,
    pub properties: String,
}

#[derive(Debug, Clone)]
pub struct SpineItemRef {
    pub idref: String,
    pub linear: bool,
}

#[derive(Debug, Clone)]
pub struct OpfPackage {
    pub metadata: EpubMetadata,
    pub manifest: HashMap<String, ManifestItem>,
    pub manifest_order: Vec<String>,
    pub spine: Vec<SpineItemRef>,
    pub spine_toc_id: Option<String>,
    pub meta_cover_id: Option<String>,
}

fn get_attr_value(start: &BytesStart<'_>, target_local_or_full: &str) -> Option<String> {
    let target = target_local_or_full.to_ascii_lowercase();
    for attr_res in start.attributes() {
        let Ok(attr) = attr_res else { continue };
        let full = String::from_utf8_lossy(attr.key.as_ref()).to_ascii_lowercase();
        let local = local_name_of(attr.key.as_ref());
        if full == target || local == target {
            let raw = String::from_utf8_lossy(attr.value.as_ref());
            return Some(unescape_html_text(&raw));
        }
    }
    None
}

/// Extract OPF `full-path` from `META-INF/container.xml`.
pub fn parse_container_opf_path(container_xml: &str) -> Result<String, String> {
    let mut reader = Reader::from_str(container_xml);
    reader.config_mut().check_end_names = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                if local_name_of(e.name().as_ref()) == "rootfile" {
                    if let Some(path) = get_attr_value(&e, "full-path") {
                        let trimmed = path.trim();
                        if !trimmed.is_empty() {
                            return Ok(trimmed.to_string());
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(e) => return Err(format!("解析 container.xml 失败: {e}")),
        }
    }
    Err("EPUB 缺少有效的 OPF rootfile 声明".into())
}

/// Parse OPF package metadata, manifest, and spine.
pub fn parse_opf(opf_xml: &str) -> Result<OpfPackage, String> {
    let mut reader = Reader::from_str(opf_xml);
    reader.config_mut().check_end_names = false;

    let mut metadata = EpubMetadata::default();
    let mut creators: Vec<String> = Vec::new();
    let mut manifest: HashMap<String, ManifestItem> = HashMap::new();
    let mut manifest_order: Vec<String> = Vec::new();
    let mut spine: Vec<SpineItemRef> = Vec::new();
    let mut spine_toc_id: Option<String> = None;
    let mut meta_cover_id: Option<String> = None;

    let mut in_metadata = false;
    let mut current_meta_tag: Option<String> = None;
    let mut current_text = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = local_name_of(e.name().as_ref());
                match local.as_str() {
                    "metadata" => in_metadata = true,
                    "title" | "creator" | "publisher" | "language" if in_metadata => {
                        current_meta_tag = Some(local);
                        current_text.clear();
                    }
                    "meta" if in_metadata => {
                        if let (Some(name), Some(content)) =
                            (get_attr_value(&e, "name"), get_attr_value(&e, "content"))
                        {
                            if name.eq_ignore_ascii_case("cover") && !content.trim().is_empty() {
                                meta_cover_id = Some(content.trim().to_string());
                            }
                        }
                    }
                    "item" => {
                        if let Some(item) = parse_manifest_item(&e) {
                            manifest_order.push(item.id.clone());
                            manifest.insert(item.id.clone(), item);
                        }
                    }
                    "spine" => {
                        if let Some(toc) = get_attr_value(&e, "toc") {
                            if !toc.trim().is_empty() {
                                spine_toc_id = Some(toc.trim().to_string());
                            }
                        }
                    }
                    "itemref" => {
                        if let Some(itemref) = parse_spine_itemref(&e) {
                            spine.push(itemref);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let local = local_name_of(e.name().as_ref());
                match local.as_str() {
                    "meta" if in_metadata => {
                        if let (Some(name), Some(content)) =
                            (get_attr_value(&e, "name"), get_attr_value(&e, "content"))
                        {
                            if name.eq_ignore_ascii_case("cover") && !content.trim().is_empty() {
                                meta_cover_id = Some(content.trim().to_string());
                            }
                        }
                    }
                    "item" => {
                        if let Some(item) = parse_manifest_item(&e) {
                            manifest_order.push(item.id.clone());
                            manifest.insert(item.id.clone(), item);
                        }
                    }
                    "spine" => {
                        if let Some(toc) = get_attr_value(&e, "toc") {
                            if !toc.trim().is_empty() {
                                spine_toc_id = Some(toc.trim().to_string());
                            }
                        }
                    }
                    "itemref" => {
                        if let Some(itemref) = parse_spine_itemref(&e) {
                            spine.push(itemref);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if current_meta_tag.is_some() {
                    let t = match e.unescape_with(resolve_html_entity) {
                        Ok(cow) => cow.into_owned(),
                        Err(_) => unescape_html_text(&String::from_utf8_lossy(e.as_ref())),
                    };
                    current_text.push_str(&t);
                }
            }
            Ok(Event::CData(e)) => {
                if current_meta_tag.is_some() {
                    current_text.push_str(&String::from_utf8_lossy(e.as_ref()));
                }
            }
            Ok(Event::End(e)) => {
                let local = local_name_of(e.name().as_ref());
                if local == "metadata" {
                    in_metadata = false;
                }
                if let Some(ref tag) = current_meta_tag {
                    if tag == &local {
                        let value = current_text.trim().to_string();
                        if !value.is_empty() {
                            match tag.as_str() {
                                "title" if metadata.title.is_empty() => metadata.title = value,
                                "creator" => creators.push(value),
                                "publisher" if metadata.publisher.is_empty() => {
                                    metadata.publisher = value;
                                }
                                "language" if metadata.language.is_empty() => {
                                    metadata.language = value;
                                }
                                _ => {}
                            }
                        }
                        current_meta_tag = None;
                        current_text.clear();
                    }
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(e) => return Err(format!("解析 OPF 文件失败: {e}")),
        }
    }

    metadata.author = creators.join(", ");
    if metadata.language.is_empty() {
        metadata.language = "zh-CN".to_string();
    }

    Ok(OpfPackage {
        metadata,
        manifest,
        manifest_order,
        spine,
        spine_toc_id,
        meta_cover_id,
    })
}

fn parse_manifest_item(e: &BytesStart<'_>) -> Option<ManifestItem> {
    let id = get_attr_value(e, "id")?.trim().to_string();
    let href = get_attr_value(e, "href")?.trim().to_string();
    if id.is_empty() || href.is_empty() {
        return None;
    }
    let media_type = get_attr_value(e, "media-type").unwrap_or_default();
    let properties = get_attr_value(e, "properties").unwrap_or_default();
    Some(ManifestItem {
        id,
        href,
        media_type,
        properties,
    })
}

fn parse_spine_itemref(e: &BytesStart<'_>) -> Option<SpineItemRef> {
    let idref = get_attr_value(e, "idref")?.trim().to_string();
    if idref.is_empty() {
        return None;
    }
    let linear = !get_attr_value(e, "linear")
        .map(|v| v.trim().eq_ignore_ascii_case("no"))
        .unwrap_or(false);
    Some(SpineItemRef { idref, linear })
}

impl OpfPackage {
    /// Locate the cover image manifest item using EPUB 3 `cover-image`, EPUB 2 `<meta name="cover">`, or fallback ID match.
    pub fn resolve_cover_item(&self) -> Option<&ManifestItem> {
        // 1. EPUB 3 properties="cover-image"
        for id in &self.manifest_order {
            if let Some(item) = self.manifest.get(id) {
                if has_token(&item.properties, "cover-image")
                    && item.media_type.to_ascii_lowercase().starts_with("image/")
                {
                    return Some(item);
                }
            }
        }
        // 2. EPUB 2 <meta name="cover" content="item-id" />
        if let Some(ref cover_id) = self.meta_cover_id {
            if let Some(item) = self.manifest.get(cover_id) {
                if item.media_type.to_ascii_lowercase().starts_with("image/")
                    || looks_like_image_href(&item.href)
                {
                    return Some(item);
                }
            }
        }
        // 3. Fallback: manifest item whose id or href mentions cover and is an image
        for id in &self.manifest_order {
            if let Some(item) = self.manifest.get(id) {
                let mt = item.media_type.to_ascii_lowercase();
                if mt.starts_with("image/") {
                    let id_low = item.id.to_ascii_lowercase();
                    let href_low = item.href.to_ascii_lowercase();
                    if id_low == "cover"
                        || id_low == "cover-image"
                        || id_low.contains("cover")
                        || href_low.contains("cover")
                    {
                        return Some(item);
                    }
                }
            }
        }
        None
    }

    pub fn resolve_nav_item(&self) -> Option<&ManifestItem> {
        for id in &self.manifest_order {
            if let Some(item) = self.manifest.get(id) {
                if has_token(&item.properties, "nav") {
                    return Some(item);
                }
            }
        }
        None
    }

    pub fn resolve_ncx_item(&self) -> Option<&ManifestItem> {
        if let Some(ref toc_id) = self.spine_toc_id {
            if let Some(item) = self.manifest.get(toc_id) {
                return Some(item);
            }
        }
        for id in &self.manifest_order {
            if let Some(item) = self.manifest.get(id) {
                if item
                    .media_type
                    .eq_ignore_ascii_case("application/x-dtbncx+xml")
                {
                    return Some(item);
                }
            }
        }
        None
    }
}

pub fn has_token(attr_value: &str, token: &str) -> bool {
    attr_value
        .split_whitespace()
        .any(|part| part.eq_ignore_ascii_case(token))
}

fn looks_like_image_href(href: &str) -> bool {
    let lower = href.to_ascii_lowercase();
    lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".png")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif")
        || lower.ends_with(".svg")
}

/// Infer standard file extension and MIME type for an extracted cover image.
pub fn infer_image_ext_and_mime(
    media_type: &str,
    href: &str,
    bytes: &[u8],
) -> (&'static str, &'static str) {
    // Check magic bytes first for reliability
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return ("png", "image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return ("jpg", "image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return ("webp", "image/webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return ("gif", "image/gif");
    }

    let mt = media_type.to_ascii_lowercase();
    if mt.contains("png") {
        return ("png", "image/png");
    }
    if mt.contains("webp") {
        return ("webp", "image/webp");
    }
    if mt.contains("gif") {
        return ("gif", "image/gif");
    }
    if mt.contains("svg") {
        return ("svg", "image/svg+xml");
    }
    if mt.contains("jpeg") || mt.contains("jpg") {
        return ("jpg", "image/jpeg");
    }

    let lower_href = href.to_ascii_lowercase();
    if lower_href.ends_with(".png") {
        ("png", "image/png")
    } else if lower_href.ends_with(".webp") {
        ("webp", "image/webp")
    } else if lower_href.ends_with(".gif") {
        ("gif", "image/gif")
    } else if lower_href.ends_with(".svg") {
        ("svg", "image/svg+xml")
    } else {
        ("jpg", "image/jpeg")
    }
}
