//! Secure local & base64 image resolver and deduplicator for Markdown -> EPUB 3 compilation.

use crate::epub::figures::MAX_FIGURE_BYTES;
use crate::epub::opf::infer_image_ext_and_mime;
use crate::epub::zip_safe::percent_decode_str;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};

const MAX_IMAGES_PER_BOOK: usize = 500;
const MAX_TOTAL_IMAGE_BYTES: usize = 100 * 1024 * 1024;
const MAX_PARENT_TRAVERSAL_DEPTH: usize = 2;

#[derive(Debug, Clone)]
pub struct BundledImage {
    pub id: String,
    /// Path inside EPUB `OEBPS/`, e.g. `images/img_<hash16>.png`
    pub opf_href: String,
    /// Relative href from `OEBPS/text/ch_001.xhtml`, e.g. `../images/img_<hash16>.png`
    pub chapter_href: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
    pub is_cover: bool,
}

#[derive(Debug, Clone)]
pub enum ResolvedImageRef {
    Bundled { chapter_href: String },
    External { url: String },
    Missing,
}

pub struct AssetCollector {
    source_dir: Option<PathBuf>,
    source_stem: Option<String>,
    by_hash: HashMap<String, String>, // sha256 -> opf_href
    by_href: BTreeMap<String, BundledImage>,
    total_bytes: usize,
    pub cover_href: Option<String>,
    pub warnings: Vec<String>,
}

impl AssetCollector {
    pub fn new(source_dir: Option<PathBuf>, source_stem: Option<String>) -> Self {
        Self {
            source_dir,
            source_stem,
            by_hash: HashMap::new(),
            by_href: BTreeMap::new(),
            total_bytes: 0,
            cover_href: None,
            warnings: Vec::new(),
        }
    }

    pub fn bundled_images(&self) -> Vec<&BundledImage> {
        self.by_href.values().collect()
    }

    /// Resolve a Markdown cover image path (from Frontmatter `cover:`).
    pub fn resolve_cover(&mut self, raw_ref: &str) {
        let trimmed = raw_ref.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Some((bytes, hint_name, mime_hint)) = self.load_image_bytes(trimmed) {
            if let Some(opf_href) = self.register_image(bytes, &hint_name, &mime_hint, true) {
                self.cover_href = Some(opf_href);
            }
        }
    }

    /// Resolve a Markdown image destination (`![alt](dest)` or `<img src="dest">`).
    pub fn resolve_image(&mut self, raw_dest: &str) -> ResolvedImageRef {
        let trimmed = raw_dest.trim();
        if trimmed.is_empty() {
            return ResolvedImageRef::Missing;
        }

        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            return ResolvedImageRef::External {
                url: trimmed.to_string(),
            };
        }

        if let Some((bytes, hint_name, mime_hint)) = self.load_image_bytes(trimmed) {
            if let Some(opf_href) = self.register_image(bytes, &hint_name, &mime_hint, false) {
                if let Some(img) = self.by_href.get(&opf_href) {
                    return ResolvedImageRef::Bundled {
                        chapter_href: img.chapter_href.clone(),
                    };
                }
            }
        }

        ResolvedImageRef::Missing
    }

    fn load_image_bytes(&mut self, raw_dest: &str) -> Option<(Vec<u8>, String, String)> {
        if let Some(data_res) = try_decode_data_uri(raw_dest) {
            return match data_res {
                Ok(v) => Some(v),
                Err(msg) => {
                    self.warnings.push(msg);
                    None
                }
            };
        }

        let (is_wikilink, cleaned_raw) = match raw_dest.strip_prefix("wikilink:") {
            Some(rest) => (true, rest.trim()),
            None => (false, raw_dest),
        };

        let Some(ref base_dir) = self.source_dir else {
            return None;
        };

        let resolved_path = if is_wikilink {
            self.resolve_wikilink_path(base_dir, cleaned_raw)
        } else {
            resolve_local_image_path(base_dir, cleaned_raw)
        };

        let Some(abs_path) = resolved_path else {
            self.warnings.push(format!("找不到本地图片: {cleaned_raw}"));
            return None;
        };

        let metadata = match std::fs::metadata(&abs_path) {
            Ok(m) if m.is_file() => m,
            _ => {
                self.warnings.push(format!("无法访问本地图片: {cleaned_raw}"));
                return None;
            }
        };
        if metadata.len() == 0 || metadata.len() > MAX_FIGURE_BYTES as u64 {
            self.warnings
                .push(format!("图片体积超限或为空，已跳过: {cleaned_raw}"));
            return None;
        }

        let bytes = match std::fs::read(&abs_path) {
            Ok(b) if !b.is_empty() && b.len() <= MAX_FIGURE_BYTES => b,
            _ => {
                self.warnings.push(format!("读取本地图片失败: {cleaned_raw}"));
                return None;
            }
        };

        let file_name = abs_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("image")
            .to_string();

        // Strictly verify file is an actual image (magic bytes or SVG header / known image ext)
        let (_, mime) = infer_image_ext_and_mime("", &file_name, &bytes);
        if !is_verified_image_bytes(&bytes, mime) {
            self.warnings
                .push(format!("跳过非图片资源: {cleaned_raw}"));
            return None;
        }

        Some((bytes, file_name, mime.to_string()))
    }

    fn resolve_wikilink_path(&self, base_dir: &Path, raw_target: &str) -> Option<PathBuf> {
        if let Some(direct) = resolve_local_image_path(base_dir, raw_target) {
            return Some(direct);
        }
        let mut search_dirs: Vec<PathBuf> = vec![
            base_dir.join("images"),
            base_dir.join("assets"),
            base_dir.join("attachments"),
            base_dir.join("img"),
            base_dir.join("media"),
        ];
        if let Some(ref stem) = self.source_stem {
            search_dirs.push(base_dir.join(format!("{stem}.assets")));
        }
        for dir in search_dirs {
            if let Some(found) = resolve_local_image_path(&dir, raw_target) {
                return Some(found);
            }
        }
        None
    }

    fn register_image(
        &mut self,
        bytes: Vec<u8>,
        hint_name: &str,
        mime_hint: &str,
        is_cover: bool,
    ) -> Option<String> {
        let (ext, mime) = infer_image_ext_and_mime(mime_hint, hint_name, &bytes);
        if !mime.starts_with("image/") {
            return None;
        }

        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let hash = hex::encode(hasher.finalize());

        if let Some(existing_href) = self.by_hash.get(&hash).cloned() {
            if is_cover {
                if let Some(img) = self.by_href.get_mut(&existing_href) {
                    img.is_cover = true;
                }
            }
            return Some(existing_href);
        }

        if self.by_href.len() >= MAX_IMAGES_PER_BOOK {
            self.warnings
                .push("图片数量超过单文档上限（500 张），已跳过多余图片".into());
            return None;
        }
        if self.total_bytes.saturating_add(bytes.len()) > MAX_TOTAL_IMAGE_BYTES {
            self.warnings
                .push("内嵌图片总体积超过上限（100 MB），已跳过后续图片".into());
            return None;
        }

        let hash16 = &hash[..16];
        let file_name = if is_cover {
            format!("cover_{hash16}.{ext}")
        } else {
            format!("img_{hash16}.{ext}")
        };
        let opf_href = format!("images/{file_name}");
        let chapter_href = format!("../images/{file_name}");
        let id = format!("img_{hash16}");

        self.total_bytes += bytes.len();
        self.by_hash.insert(hash, opf_href.clone());
        self.by_href.insert(
            opf_href.clone(),
            BundledImage {
                id,
                opf_href: opf_href.clone(),
                chapter_href,
                mime_type: mime.to_string(),
                bytes,
                is_cover,
            },
        );

        Some(opf_href)
    }
}

fn try_decode_data_uri(raw: &str) -> Option<Result<(Vec<u8>, String, String), String>> {
    let rest = raw.strip_prefix("data:").or_else(|| raw.strip_prefix("DATA:"))?;
    let (meta, payload) = match rest.split_once(',') {
        Some(pair) => pair,
        None => return Some(Err("无效的 data URI 图片".into())),
    };
    let meta_lower = meta.to_ascii_lowercase();
    if !meta_lower.starts_with("image/") || !meta_lower.contains(";base64") {
        return Some(Err("仅支持 base64 编码的 image/* data URI".into()));
    }
    let mime = meta_lower
        .split(';')
        .next()
        .unwrap_or("image/png")
        .trim()
        .to_string();
    let cleaned_payload: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    // Pre-check approximate decoded size before allocating
    if cleaned_payload.len() > MAX_FIGURE_BYTES * 4 / 3 + 16 {
        return Some(Err("内嵌 Base64 图片超出大小限制".into()));
    }
    let decoded = match base64::engine::general_purpose::STANDARD.decode(&cleaned_payload) {
        Ok(b) if !b.is_empty() && b.len() <= MAX_FIGURE_BYTES => b,
        _ => return Some(Err("解码 Base64 图片失败".into())),
    };
    if !is_verified_image_bytes(&decoded, &mime) {
        return Some(Err("内嵌 Base64 数据不是有效图片".into()));
    }
    Some(Ok((decoded, "embedded".to_string(), mime)))
}

fn resolve_local_image_path(base_dir: &Path, raw_ref: &str) -> Option<PathBuf> {
    let trimmed = raw_ref.trim().trim_matches(|c| c == '<' || c == '>');
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }

    // Block UNC / network paths (`\\server\share` or `//server/share`) to prevent outbound SMB probes.
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return None;
    }

    // Handle `file://` URI only if pointing to local file under allowed depth of base_dir
    if trimmed.to_ascii_lowercase().starts_with("file://") {
        let parsed = url::Url::parse(trimmed).ok()?;
        let file_path = parsed.to_file_path().ok()?;
        return verify_within_safe_root(base_dir, &file_path);
    }

    // Strip query string / fragment and decode percent-encoding
    let without_frag = trimmed.split(['#', '?']).next().unwrap_or(trimmed).trim();
    if without_frag.is_empty() {
        return None;
    }
    let decoded = percent_decode_str(without_frag);
    let normalized_sep = decoded.replace('\\', "/");

    // Reject arbitrary URI schemes (e.g., `javascript:`, `ftp:`) while permitting Windows drive paths
    if has_non_drive_scheme(&normalized_sep) {
        return None;
    }

    let raw_path = Path::new(&normalized_sep);
    if raw_path.is_absolute() {
        // Only allow absolute paths that sit inside the Markdown file's safe ancestor scope
        return verify_within_safe_root(base_dir, raw_path);
    }

    // Reject excessive upward traversal (`../../../...`)
    let mut parent_steps = 0usize;
    for comp in raw_path.components() {
        if matches!(comp, Component::ParentDir) {
            parent_steps += 1;
            if parent_steps > MAX_PARENT_TRAVERSAL_DEPTH {
                return None;
            }
        }
    }

    let joined = base_dir.join(raw_path);
    if joined.is_file() {
        return verify_within_safe_root(base_dir, &joined);
    }

    // Fallback: try raw undecoded path (in case filename literally contains `%20`)
    if without_frag != decoded {
        let raw_fallback = base_dir.join(without_frag.replace('\\', "/"));
        if raw_fallback.is_file() {
            return verify_within_safe_root(base_dir, &raw_fallback);
        }
    }

    None
}

fn verify_within_safe_root(base_dir: &Path, candidate: &Path) -> Option<PathBuf> {
    let canon_base = std::fs::canonicalize(base_dir).ok()?;
    let canon_cand = std::fs::canonicalize(candidate).ok()?;
    if !canon_cand.is_file() {
        return None;
    }

    // Determine safe root: at most MAX_PARENT_TRAVERSAL_DEPTH ancestors above base_dir,
    // never escalating to filesystem root (e.g. `C:\` or `/`).
    let mut allowed_root = canon_base.clone();
    for _ in 0..MAX_PARENT_TRAVERSAL_DEPTH {
        if let Some(parent) = allowed_root.parent() {
            if parent.parent().is_some() {
                allowed_root = parent.to_path_buf();
            } else {
                break;
            }
        } else {
            break;
        }
    }

    if canon_cand.starts_with(&allowed_root) {
        Some(canon_cand)
    } else {
        None
    }
}

fn has_non_drive_scheme(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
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

/// Confirm file bytes match real image magic headers (PNG, JPEG, GIF, WebP, BMP, AVIF, or SVG XML)
/// so malicious Markdown can never exfiltrate plaintext files disguised with `.png` extensions.
fn is_verified_image_bytes(bytes: &[u8], inferred_mime: &str) -> bool {
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return true;
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return true;
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return true;
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return true;
    }
    if bytes.len() >= 2 && &bytes[0..2] == b"BM" && inferred_mime.starts_with("image/") {
        return true;
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if matches!(brand, b"avif" | b"avis" | b"mif1" | b"heic" | b"heix") {
            return true;
        }
    }
    if inferred_mime.eq_ignore_ascii_case("image/svg+xml") {
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]).to_ascii_lowercase();
        return head.contains("<svg");
    }
    false
}
