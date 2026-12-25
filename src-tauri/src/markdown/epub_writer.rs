//! Deterministic EPUB 3 ZIP writer for compiled Markdown documents.
//!
//! Guarantees byte-identical output for identical inputs (fixed ZIP timestamps, deterministic entry
//! ordering, content-derived `dc:identifier`) so Folio's MD5 deduplication and WebDAV mobile sync
//! remain 100% consistent across re-imports.

use crate::markdown::assets::BundledImage;
use crate::markdown::xhtml::{escape_xml_attr, escape_xml_text, CompiledChapter};
use std::io::{Cursor, Write};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipWriter};

const DETERMINISTIC_MODIFIED_ISO: &str = "2026-01-01T00:00:00Z";

const FOLIO_MD_STYLESHEET: &str = r#"body {
  margin: 0;
  padding: 0;
  line-height: 1.85;
}
h1, h2, h3, h4, h5, h6 {
  font-weight: 700;
  line-height: 1.35;
  margin-top: 1.4em;
  margin-bottom: 0.6em;
  page-break-after: avoid;
}
h1 { font-size: 1.55em; }
h2 { font-size: 1.32em; }
h3 { font-size: 1.15em; }
p {
  margin: 0.75em 0;
}
blockquote {
  margin: 1em 0;
  padding: 0.45em 1em;
  border-left: 3px solid #c9c2b8;
  background: rgba(55, 53, 47, 0.035);
  border-radius: 0 6px 6px 0;
}
blockquote.folio-callout {
  border-left-width: 3.5px;
  padding: 0.65em 1em;
}
blockquote.folio-callout-note { border-left-color: #4b79a1; }
blockquote.folio-callout-tip { border-left-color: #5e8253; }
blockquote.folio-callout-important { border-left-color: #7b5ea7; }
blockquote.folio-callout-warning { border-left-color: #b7791f; }
blockquote.folio-callout-caution { border-left-color: #c53030; }
.folio-callout-title {
  margin: 0 0 0.35em 0;
  font-weight: 700;
  font-size: 0.92em;
}
pre.folio-code-block {
  margin: 1em 0;
  padding: 0.85em 1em;
  border-radius: 6px;
  background: rgba(55, 53, 47, 0.05);
  border: 1px solid rgba(55, 53, 47, 0.1);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: "JetBrains Mono", "Cascadia Code", Consolas, monospace;
  font-size: 0.86em;
  line-height: 1.55;
  text-align: left;
}
code {
  font-family: "JetBrains Mono", "Cascadia Code", Consolas, monospace;
  font-size: 0.88em;
  padding: 0.1em 0.32em;
  border-radius: 4px;
  background: rgba(55, 53, 47, 0.06);
}
pre code {
  padding: 0;
  background: transparent;
  font-size: inherit;
}
table.folio-table {
  width: 100%;
  border-collapse: collapse;
  margin: 1.1em 0;
  font-size: 0.92em;
  line-height: 1.5;
}
table.folio-table th,
table.folio-table td {
  border: 1px solid rgba(55, 53, 47, 0.16);
  padding: 0.45em 0.65em;
  text-align: left;
}
table.folio-table th {
  background: rgba(55, 53, 47, 0.05);
  font-weight: 600;
}
figure.folio-figure {
  margin: 1.2em 0;
  text-align: center;
}
figure.folio-figure img {
  max-width: 100%;
  height: auto;
  border-radius: 4px;
}
figure.folio-figure figcaption {
  margin-top: 0.4em;
  font-size: 0.86em;
  color: #78746c;
  text-align: center;
}
.folio-math-block {
  margin: 1em 0;
  text-align: center;
  overflow-x: auto;
}
.folio-math-fallback {
  font-family: "JetBrains Mono", Consolas, monospace;
  font-size: 0.9em;
}
.folio-img-placeholder {
  font-size: 0.88em;
  color: #8b867d;
  font-style: italic;
}
hr {
  border: none;
  border-top: 1px solid rgba(55, 53, 47, 0.14);
  margin: 1.4em 0;
}
.folio-noteref {
  font-size: 0.78em;
  vertical-align: super;
  text-decoration: none;
}
.folio-footnotes {
  margin-top: 2em;
  font-size: 0.88em;
  color: #6b675f;
}
.folio-footnote-num {
  font-weight: 600;
  margin-bottom: 0.2em;
}
"#;

pub struct EpubPackageInput<'a> {
    pub identifier: &'a str,
    pub title: &'a str,
    pub author: &'a str,
    pub publisher: &'a str,
    pub language: &'a str,
    pub chapters: &'a [CompiledChapter],
    pub images: &'a [&'a BundledImage],
    pub cover_href: Option<&'a str>,
}

pub fn build_deterministic_epub(input: &EpubPackageInput<'_>) -> Result<Vec<u8>, String> {
    let fixed_dt = DateTime::from_date_and_time(2026, 1, 1, 0, 0, 0)
        .map_err(|e| format!("构造固定 ZIP 时间戳失败: {e}"))?;
    let stored_opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .last_modified_time(fixed_dt);
    let deflate_opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .last_modified_time(fixed_dt);

    let cursor = Cursor::new(Vec::<u8>::new());
    let mut zip = ZipWriter::new(cursor);

    // 1. `mimetype` MUST be first and stored uncompressed per EPUB OCF specification
    zip.start_file("mimetype", stored_opts)
        .map_err(|e| format!("写入 EPUB mimetype 失败: {e}"))?;
    zip.write_all(b"application/epub+zip")
        .map_err(|e| format!("写入 EPUB mimetype 内容失败: {e}"))?;

    // 2. `META-INF/container.xml`
    let container_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
"#;
    write_deflated(&mut zip, "META-INF/container.xml", container_xml.as_bytes(), deflate_opts)?;

    // 3. `OEBPS/content.opf`
    let opf_xml = render_opf(input);
    write_deflated(&mut zip, "OEBPS/content.opf", opf_xml.as_bytes(), deflate_opts)?;

    // 4. `OEBPS/nav.xhtml`
    let nav_xhtml = render_nav_xhtml(input);
    write_deflated(&mut zip, "OEBPS/nav.xhtml", nav_xhtml.as_bytes(), deflate_opts)?;

    // 5. `OEBPS/toc.ncx` (EPUB 2 compatibility)
    let ncx_xml = render_toc_ncx(input);
    write_deflated(&mut zip, "OEBPS/toc.ncx", ncx_xml.as_bytes(), deflate_opts)?;

    // 6. `OEBPS/styles/folio-md.css`
    write_deflated(
        &mut zip,
        "OEBPS/styles/folio-md.css",
        FOLIO_MD_STYLESHEET.as_bytes(),
        deflate_opts,
    )?;

    // 7. Spine XHTML chapters
    for ch in input.chapters {
        let zip_path = format!("OEBPS/{}", ch.opf_href);
        write_deflated(&mut zip, &zip_path, ch.xhtml.as_bytes(), deflate_opts)?;
    }

    // 8. Bundled images (already deterministically sorted by BTreeMap)
    for img in input.images {
        let zip_path = format!("OEBPS/{}", img.opf_href);
        // Images are usually already compressed (PNG/JPEG/WebP), store SVG deflated and binaries stored
        let opts = if img.mime_type.contains("svg") {
            deflate_opts
        } else {
            stored_opts
        };
        write_deflated(&mut zip, &zip_path, &img.bytes, opts)?;
    }

    let finished = zip
        .finish()
        .map_err(|e| format!("封装 Markdown EPUB 压缩包失败: {e}"))?;
    Ok(finished.into_inner())
}

fn write_deflated(
    zip: &mut ZipWriter<Cursor<Vec<u8>>>,
    path: &str,
    data: &[u8],
    opts: SimpleFileOptions,
) -> Result<(), String> {
    zip.start_file(path, opts)
        .map_err(|e| format!("创建 EPUB 条目失败 ({path}): {e}"))?;
    zip.write_all(data)
        .map_err(|e| format!("写入 EPUB 条目失败 ({path}): {e}"))?;
    Ok(())
}

fn render_opf(input: &EpubPackageInput<'_>) -> String {
    let lang = if input.language.trim().is_empty() {
        "zh-CN"
    } else {
        input.language.trim()
    };

    let mut manifest_items = String::new();
    manifest_items.push_str(
        "    <item id=\"nav\" href=\"nav.xhtml\" media-type=\"application/xhtml+xml\" properties=\"nav\"/>\n",
    );
    manifest_items.push_str(
        "    <item id=\"ncx\" href=\"toc.ncx\" media-type=\"application/x-dtbncx+xml\"/>\n",
    );
    manifest_items.push_str(
        "    <item id=\"style-md\" href=\"styles/folio-md.css\" media-type=\"text/css\"/>\n",
    );

    let mut spine_refs = String::new();
    for ch in input.chapters {
        let item_id = format!("ch_{:03}", ch.index + 1);
        manifest_items.push_str(&format!(
            "    <item id=\"{item_id}\" href=\"{}\" media-type=\"application/xhtml+xml\"/>\n",
            escape_xml_attr(&ch.opf_href)
        ));
        spine_refs.push_str(&format!("    <itemref idref=\"{item_id}\"/>\n"));
    }

    let mut cover_meta = String::new();
    for img in input.images {
        let is_cover = input.cover_href.is_some_and(|c| c == img.opf_href) || img.is_cover;
        let props = if is_cover {
            cover_meta = format!("    <meta name=\"cover\" content=\"{}\"/>\n", escape_xml_attr(&img.id));
            " properties=\"cover-image\""
        } else {
            ""
        };
        manifest_items.push_str(&format!(
            "    <item id=\"{}\" href=\"{}\" media-type=\"{}\"{props}/>\n",
            escape_xml_attr(&img.id),
            escape_xml_attr(&img.opf_href),
            escape_xml_attr(&img.mime_type),
        ));
    }

    let creator_xml = if input.author.trim().is_empty() {
        String::new()
    } else {
        format!(
            "    <dc:creator>{}</dc:creator>\n",
            escape_xml_text(input.author.trim())
        )
    };
    let publisher_xml = if input.publisher.trim().is_empty() {
        String::new()
    } else {
        format!(
            "    <dc:publisher>{}</dc:publisher>\n",
            escape_xml_text(input.publisher.trim())
        )
    };

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="{lang}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">{identifier}</dc:identifier>
    <dc:title>{title}</dc:title>
{creator_xml}{publisher_xml}    <dc:language>{lang}</dc:language>
    <meta property="dcterms:modified">{modified}</meta>
    <meta name="folio:source-format" content="markdown"/>
{cover_meta}  </metadata>
  <manifest>
{manifest_items}  </manifest>
  <spine toc="ncx">
{spine_refs}  </spine>
</package>
"#,
        lang = escape_xml_attr(lang),
        identifier = escape_xml_text(input.identifier),
        title = escape_xml_text(input.title),
        creator_xml = creator_xml,
        publisher_xml = publisher_xml,
        modified = DETERMINISTIC_MODIFIED_ISO,
        cover_meta = cover_meta,
        manifest_items = manifest_items,
        spine_refs = spine_refs,
    )
}

fn render_nav_xhtml(input: &EpubPackageInput<'_>) -> String {
    let lang = if input.language.trim().is_empty() {
        "zh-CN"
    } else {
        input.language.trim()
    };

    let mut items = String::new();
    for ch in input.chapters {
        items.push_str(&format!(
            "      <li><a href=\"{}\">{}</a>",
            escape_xml_attr(&ch.opf_href),
            escape_xml_text(&ch.title),
        ));
        if !ch.sub_entries.is_empty() {
            items.push_str("\n        <ol>\n");
            for sub in &ch.sub_entries {
                items.push_str(&format!(
                    "          <li><a href=\"{}#{}\">{}</a></li>\n",
                    escape_xml_attr(&ch.opf_href),
                    escape_xml_attr(&sub.fragment_id),
                    escape_xml_text(&sub.title),
                ));
            }
            items.push_str("        </ol>\n      ");
        }
        items.push_str("</li>\n");
    }

    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="{lang}" lang="{lang}">
<head>
  <meta charset="utf-8"/>
  <title>{title}</title>
</head>
<body>
  <nav epub:type="toc" id="toc" role="doc-toc">
    <h1>目录</h1>
    <ol>
{items}    </ol>
  </nav>
</body>
</html>
"#,
        lang = escape_xml_attr(lang),
        title = escape_xml_text(input.title),
        items = items,
    )
}

fn render_toc_ncx(input: &EpubPackageInput<'_>) -> String {
    let mut nav_points = String::new();
    let mut play_order = 1usize;

    for ch in input.chapters {
        let np_id = format!("navPoint-{play_order}");
        nav_points.push_str(&format!(
            "    <navPoint id=\"{np_id}\" playOrder=\"{play_order}\">\n      <navLabel><text>{}</text></navLabel>\n      <content src=\"{}\"/>\n",
            escape_xml_text(&ch.title),
            escape_xml_attr(&ch.opf_href),
        ));
        play_order += 1;
        for sub in &ch.sub_entries {
            let sub_id = format!("navPoint-{play_order}");
            nav_points.push_str(&format!(
                "      <navPoint id=\"{sub_id}\" playOrder=\"{play_order}\">\n        <navLabel><text>{}</text></navLabel>\n        <content src=\"{}#{}\"/>\n      </navPoint>\n",
                escape_xml_text(&sub.title),
                escape_xml_attr(&ch.opf_href),
                escape_xml_attr(&sub.fragment_id),
            ));
            play_order += 1;
        }
        nav_points.push_str("    </navPoint>\n");
    }

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="{identifier}"/>
  </head>
  <docTitle><text>{title}</text></docTitle>
  <navMap>
{nav_points}  </navMap>
</ncx>
"#,
        identifier = escape_xml_attr(input.identifier),
        title = escape_xml_text(input.title),
        nav_points = nav_points,
    )
}
