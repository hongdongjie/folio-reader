//! Markdown document ingestion & deterministic EPUB 3 compilation pipeline.
//!
//! Converts a single `.md` / `.markdown` file (together with its referenced local & Base64 images,
//! YAML frontmatter, GFM tables, fenced code blocks, and LaTeX math formulas) into a standard,
//! self-contained EPUB 3 archive so Folio's entire reading, AI summary, citation peek, SiYuan
//! export, and Android WebDAV sync pipelines work identically without protocol breakage.

pub mod assets;
pub mod epub_writer;
pub mod frontmatter;
pub mod preprocess;
pub mod xhtml;

use crate::markdown::assets::AssetCollector;
use crate::markdown::epub_writer::{build_deterministic_epub, EpubPackageInput};
use crate::markdown::frontmatter::split_frontmatter;
use crate::markdown::preprocess::preprocess_markdown;
use crate::markdown::xhtml::compile_markdown_to_chapters;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const MAX_MARKDOWN_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct CompiledMarkdownEpub {
    pub epub_bytes: Vec<u8>,
    pub title: String,
    pub group_name_hint: Option<String>,
    pub warnings: Vec<String>,
}

/// Check whether a file path has a supported Markdown extension (`.md` or `.markdown`).
pub fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
        .unwrap_or(false)
}

/// Read a single local `.md` / `.markdown` file and compile it into a deterministic EPUB 3 archive.
pub fn compile_markdown_file_to_epub(file_path: &Path) -> Result<CompiledMarkdownEpub, String> {
    if !file_path.is_file() {
        return Err(format!(
            "找不到要导入的 Markdown 文件: {}",
            file_path.display()
        ));
    }

    let meta = std::fs::metadata(file_path)
        .map_err(|e| format!("无法读取 Markdown 文件元数据: {e}"))?;
    if meta.len() == 0 {
        return Err("Markdown 文件为空".into());
    }
    if meta.len() > MAX_MARKDOWN_BYTES as u64 {
        return Err("Markdown 文件体积超过上限（32 MB）".into());
    }

    let raw_bytes = std::fs::read(file_path)
        .map_err(|e| format!("读取 Markdown 文件失败 ({}): {e}", file_path.display()))?;
    let raw_text = decode_markdown_bytes(&raw_bytes)?;
    if raw_text.trim().is_empty() {
        return Err("Markdown 文件内容为空".into());
    }

    let fallback_title = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("未命名文档");
    let source_dir = file_path.parent().map(Path::to_path_buf);
    let source_stem = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_string);

    compile_markdown_str_to_epub(&raw_text, fallback_title, source_dir, source_stem)
}

/// Compile raw Markdown text (with optional source directory for relative image resolution)
/// into a deterministic EPUB 3 archive.
pub fn compile_markdown_str_to_epub(
    raw_markdown: &str,
    fallback_title: &str,
    source_dir: Option<PathBuf>,
    source_stem: Option<String>,
) -> Result<CompiledMarkdownEpub, String> {
    let (fm, body_raw) = split_frontmatter(raw_markdown);
    if body_raw.trim().is_empty() {
        return Err("Markdown 文档正文为空".into());
    }

    let preprocessed = preprocess_markdown(&body_raw);
    let mut assets = AssetCollector::new(source_dir, source_stem);
    if let Some(ref cover) = fm.cover {
        assets.resolve_cover(cover);
    }

    let language = if fm.language.trim().is_empty() {
        detect_document_language(&preprocessed).to_string()
    } else {
        fm.language.trim().to_string()
    };

    let compiled_body = compile_markdown_to_chapters(
        &preprocessed,
        fallback_title,
        &language,
        &mut assets,
    );

    let title = if !fm.title.trim().is_empty() {
        fm.title.trim().to_string()
    } else if let Some(inferred) = compiled_body.inferred_title.filter(|t| !t.trim().is_empty()) {
        inferred
    } else if !fallback_title.trim().is_empty() {
        fallback_title.trim().to_string()
    } else {
        "未命名文档".to_string()
    };

    let images = assets.bundled_images();
    let identifier = compute_deterministic_book_identifier(&title, &preprocessed, &images);

    let epub_bytes = build_deterministic_epub(&EpubPackageInput {
        identifier: &identifier,
        title: &title,
        author: &fm.author,
        publisher: &fm.publisher,
        language: &language,
        chapters: &compiled_body.chapters,
        images: &images,
        cover_href: assets.cover_href.as_deref(),
    })?;

    Ok(CompiledMarkdownEpub {
        epub_bytes,
        title,
        group_name_hint: fm.group_name,
        warnings: assets.warnings,
    })
}

fn decode_markdown_bytes(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0xFF, 0xFE]) && bytes.len() >= 2 {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16(&u16s).map_err(|_| "无法解码 UTF-16LE Markdown 文件".into());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len() >= 2 {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16(&u16s).map_err(|_| "无法解码 UTF-16BE Markdown 文件".into());
    }
    Ok(String::from_utf8_lossy(bytes).into_owned())
}

fn detect_document_language(text: &str) -> &'static str {
    let mut cjk = 0usize;
    let mut latin = 0usize;
    for ch in text.chars().take(4000) {
        if matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF) {
            cjk += 1;
        } else if ch.is_ascii_alphabetic() {
            latin += 1;
        }
    }
    if cjk >= 16 || (cjk > 0 && cjk * 5 >= latin) {
        "zh-CN"
    } else if latin > 0 {
        "en"
    } else {
        "zh-CN"
    }
}

fn compute_deterministic_book_identifier(
    title: &str,
    body: &str,
    images: &[&assets::BundledImage],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"folio-md-v1:");
    hasher.update(title.as_bytes());
    hasher.update(b"\0");
    hasher.update(body.as_bytes());
    for img in images {
        hasher.update(b"\0img:");
        hasher.update(img.opf_href.as_bytes());
        hasher.update(&img.bytes);
    }
    let hex_digest = hex::encode(hasher.finalize());
    format!("urn:folio:md:{}", &hex_digest[..32])
}

#[cfg(test)]
mod tests;
