//! EPUB parsing, cover/metadata extraction, and canonical sentence-level `SourceBlock` indexing.
//! Owned by Phase 2 Swarm worker `storage-epub`.

pub mod dom;
pub mod figures;
pub mod indexer;
pub mod opf;
pub mod toc;
pub mod zip_safe;

use crate::contracts::{BookFigure, Chapter, SourceBlock};
use md5::{Digest as Md5Digest, Md5};
use std::collections::HashMap;
use std::io::Cursor;
use zip::ZipArchive;

pub use figures::{
    align_figures_to_chapter_map, decode_folio_epub_url, encode_folio_epub_url,
    parse_image_dimensions, strip_folio_epub_urls_for_search, FOLIO_EPUB_SCHEME, MAX_FIGURE_BYTES,
};
pub use indexer::{compute_sha256_hex, normalize_source_text, segment_sentences};
pub use opf::{infer_image_ext_and_mime, EpubMetadata};
pub use zip_safe::normalize_zip_path;

const MAX_XML_BYTES: usize = 16 * 1024 * 1024;
const MAX_COVER_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ExtractedCover {
    pub bytes: Vec<u8>,
    pub extension: String,
    pub mime_type: String,
}

#[derive(Debug, Clone)]
pub struct ParsedEpub {
    pub metadata: EpubMetadata,
    pub cover: Option<ExtractedCover>,
    pub chapters: Vec<Chapter>,
    pub source_blocks: Vec<SourceBlock>,
    pub figures: Vec<BookFigure>,
}

/// Compute lowercase hexadecimal MD5 digest of raw file bytes.
pub fn compute_md5_hex(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Parse an EPUB archive from memory:
/// - Validates ZIP entries safely (no zip-slip / path traversal)
/// - Parses `META-INF/container.xml`, OPF metadata, cover image, NAV/NCX TOC
/// - Indexes linear XHTML spine items into canonical sentence-level `SourceBlock`s
/// - Aligns logical `Chapter` records with TOC/spine order
pub fn parse_epub_bytes(
    epub_bytes: &[u8],
    book_id: &str,
    file_hash: &str,
) -> Result<ParsedEpub, String> {
    let cursor = Cursor::new(epub_bytes);
    let mut archive =
        ZipArchive::new(cursor).map_err(|e| format!("无法作为 ZIP 打开 EPUB 文件: {e}"))?;

    let container_xml =
        zip_safe::read_zip_entry_string(&mut archive, "META-INF/container.xml", MAX_XML_BYTES)
            .map_err(|_| "EPUB 缺少 META-INF/container.xml".to_string())?;

    let opf_raw_path = opf::parse_container_opf_path(&container_xml)?;
    let opf_path = zip_safe::normalize_zip_path("", &opf_raw_path)?;
    let opf_dir = zip_safe::zip_dirname(&opf_path);

    let opf_xml = zip_safe::read_zip_entry_string(&mut archive, &opf_path, MAX_XML_BYTES)?;
    let pkg = opf::parse_opf(&opf_xml)?;

    // Extract optional cover image
    let mut cover_zip_path_resolved: Option<String> = None;
    let cover = pkg.resolve_cover_item().and_then(|cover_item| {
        let cover_zip_path = zip_safe::normalize_zip_path(&opf_dir, &cover_item.href).ok()?;
        cover_zip_path_resolved = Some(cover_zip_path.clone());
        let bytes =
            zip_safe::read_zip_entry_bytes(&mut archive, &cover_zip_path, MAX_COVER_BYTES).ok()?;
        if bytes.is_empty() {
            return None;
        }
        let (ext, mime) =
            opf::infer_image_ext_and_mime(&cover_item.media_type, &cover_item.href, &bytes);
        Some(ExtractedCover {
            bytes,
            extension: ext.to_string(),
            mime_type: mime.to_string(),
        })
    });

    // Collect linear XHTML/HTML spine items (skipping EPUB 3 nav documents)
    let mut spine_docs = Vec::new();
    let mut raw_figures = Vec::new();
    let mut image_meta_cache = HashMap::new();
    let mut spine_index = 0usize;
    for itemref in &pkg.spine {
        if !itemref.linear {
            continue;
        }
        let Some(item) = pkg.manifest.get(&itemref.idref) else {
            continue;
        };
        if opf::has_token(&item.properties, "nav") {
            continue;
        }
        let mt_lower = item.media_type.to_ascii_lowercase();
        if !mt_lower.contains("xhtml") && !mt_lower.contains("html") {
            continue;
        }
        let Ok(zip_path) = zip_safe::normalize_zip_path(&opf_dir, &item.href) else {
            continue;
        };
        let Ok(html) = zip_safe::read_zip_entry_string(&mut archive, &zip_path, MAX_XML_BYTES)
        else {
            continue;
        };
        let indexed = indexer::index_spine_document(
            &html,
            &item.href,
            &zip_path,
            spine_index,
            book_id,
            file_hash,
        );
        let spine_figs = figures::extract_spine_figures(
            &indexed,
            &mut archive,
            &pkg,
            &opf_dir,
            cover_zip_path_resolved.as_deref(),
            &mut image_meta_cache,
        );
        raw_figures.extend(spine_figs);
        spine_docs.push(indexed);
        spine_index += 1;
    }

    if spine_docs.is_empty() {
        return Err("EPUB 不包含可读的线性 XHTML 正文章节".into());
    }

    // Parse NAV TOC first, falling back to EPUB 2 NCX
    let mut toc_links = Vec::new();
    if let Some(nav_item) = pkg.resolve_nav_item() {
        if let Ok(nav_path) = zip_safe::normalize_zip_path(&opf_dir, &nav_item.href) {
            if let Ok(nav_html) =
                zip_safe::read_zip_entry_string(&mut archive, &nav_path, MAX_XML_BYTES)
            {
                toc_links = toc::parse_nav_toc(&nav_html, &nav_path);
            }
        }
    }
    if toc_links.is_empty() {
        if let Some(ncx_item) = pkg.resolve_ncx_item() {
            if let Ok(ncx_path) = zip_safe::normalize_zip_path(&opf_dir, &ncx_item.href) {
                if let Ok(ncx_xml) =
                    zip_safe::read_zip_entry_string(&mut archive, &ncx_path, MAX_XML_BYTES)
                {
                    toc_links = toc::parse_ncx_toc(&ncx_xml, &ncx_path);
                }
            }
        }
    }

    let (chapters, source_blocks) =
        indexer::assign_logical_chapters(book_id, spine_docs, &toc_links);
    let figures = figures::finalize_book_figures(book_id, file_hash, raw_figures, &source_blocks);

    Ok(ParsedEpub {
        metadata: pkg.metadata,
        cover,
        chapters,
        source_blocks,
        figures,
    })
}

#[cfg(test)]
pub(crate) mod tests;
