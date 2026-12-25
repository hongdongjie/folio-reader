use crate::epub::{
    compute_md5_hex, normalize_zip_path, parse_epub_bytes, segment_sentences,
};
use std::io::{Cursor, Write};
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

/// Minimal valid 1x1 PNG image bytes for testing cover extraction.
pub(crate) const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D, 0xB0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E,
    0x44, 0xAE, 0x42, 0x60, 0x82,
];

pub(crate) fn build_zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default();
        for (name, content) in entries {
            writer.start_file(*name, opts).expect("start zip file");
            writer.write_all(content).expect("write zip entry");
        }
        writer.finish().expect("finish zip");
    }
    cursor.into_inner()
}

pub(crate) fn build_sample_epub_bytes(title: &str, author: &str, with_nav_toc: bool) -> Vec<u8> {
    let container = br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

    let opf = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata>
    <dc:title>{title}</dc:title>
    <dc:creator>{author}</dc:creator>
    <dc:publisher>中信出版集团</dc:publisher>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>"#
    );

    let nav = if with_nav_toc {
        r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch1.xhtml#sec1">第一章 债务周期</a></li>
      <li><a href="text/ch1.xhtml#sec2">第一节 去杠杆机制</a></li>
      <li><a href="text/ch2.xhtml">第二章 政策工具</a></li>
    </ol>
  </nav>
</body>
</html>"#
    } else {
        r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><nav><p>目录不应进入索引。</p></nav></body></html>"#
    };

    let ch1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <h1 id="sec1">第一章 债务周期</h1>
  <p>第一句。 第二句！<span hidden>隐藏内容。</span></p>
  <p epub:type="footnote">脚注不应进入索引。</p>
  <p role="doc-endnote">尾注也不应进入索引。</p>
  <script>console.log("ignore");</script>
  <section id="sec2">
    <h2>第一节 去杠杆机制</h2>
    <p>和谐去杠杆依赖通缩与通胀力量的平衡。印钞负责对冲名义增长塌方。</p>
    <ul><li>父项结论。<ul><li>子项说明。</li></ul></li></ul>
    <blockquote><p>引用正文。</p></blockquote>
  </section>
</body>
</html>"#;

    let ch2 = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h2>第二章 政策工具</h2>
  <p>A clear sentence. Another clear sentence? Value is 3.14 today. Dr. Ray explains it.</p>
  <p>重复句。</p>
  <p>重复句。</p>
</body>
</html>"#;

    build_zip_bytes(&[
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", container),
        ("OEBPS/content.opf", opf.as_bytes()),
        ("OEBPS/nav.xhtml", nav.as_bytes()),
        ("OEBPS/images/cover.png", TINY_PNG),
        ("OEBPS/text/ch1.xhtml", ch1.as_bytes()),
        ("OEBPS/text/ch2.xhtml", ch2.as_bytes()),
    ])
}

#[test]
fn test_normalize_zip_path_blocks_traversal_and_resolves_relative() {
    assert_eq!(
        normalize_zip_path("OEBPS/text", "../images/cover%201.png#frag").unwrap(),
        "OEBPS/images/cover 1.png"
    );
    assert_eq!(
        normalize_zip_path("OEBPS", "text/ch1.xhtml").unwrap(),
        "OEBPS/text/ch1.xhtml"
    );
    assert!(normalize_zip_path("OEBPS", "../../etc/passwd").is_err());
    assert!(normalize_zip_path("", "../secret.txt").is_err());
    assert!(normalize_zip_path("OEBPS", "/etc/passwd").is_err());
    assert!(normalize_zip_path("OEBPS", "C:\\Windows\\win.ini").is_err());
    assert!(normalize_zip_path("OEBPS", "http://example.com/a.xhtml").is_err());
}

#[test]
fn test_segment_sentences_cjk_and_english() {
    assert_eq!(
        segment_sentences("第一句。 第二句！"),
        vec!["第一句。", "第二句！"]
    );
    assert_eq!(
        segment_sentences("他说：“这是第一句。”然后继续走。"),
        vec!["他说：“这是第一句。”", "然后继续走。"]
    );
    assert_eq!(
        segment_sentences("A clear sentence. Another clear sentence?"),
        vec!["A clear sentence.", "Another clear sentence?"]
    );
    assert_eq!(
        segment_sentences("Price is 3.14 dollars. Dr. Smith checked e.g. 2 items."),
        vec!["Price is 3.14 dollars.", "Dr. Smith checked e.g. 2 items."]
    );
}

#[test]
fn test_parse_epub_extracts_metadata_cover_toc_and_canonical_source_blocks() {
    let bytes = build_sample_epub_bytes("债务危机", "瑞·达利欧", true);
    let md5 = compute_md5_hex(&bytes);
    let first = parse_epub_bytes(&bytes, "book_1", &md5).expect("parse epub");
    let second = parse_epub_bytes(&bytes, "book_1", &md5).expect("parse epub deterministically");

    assert_eq!(first.metadata.title, "债务危机");
    assert_eq!(first.metadata.author, "瑞·达利欧");
    assert_eq!(first.metadata.publisher, "中信出版集团");
    assert_eq!(first.metadata.language, "zh-CN");

    let cover = first.cover.as_ref().expect("cover extracted");
    assert_eq!(cover.extension, "png");
    assert_eq!(cover.mime_type, "image/png");
    assert_eq!(cover.bytes, TINY_PNG);

    // Three logical chapters aligned with NAV TOC fragments + second spine doc
    assert_eq!(first.chapters.len(), 3);
    assert_eq!(first.chapters[0].title, "第一章 债务周期");
    assert_eq!(first.chapters[1].title, "第一节 去杠杆机制");
    assert_eq!(first.chapters[2].title, "第二章 政策工具");
    assert!(first.chapters.iter().all(|c| c.from_toc));

    let quotes: Vec<&str> = first
        .source_blocks
        .iter()
        .map(|b| b.text_quote.as_str())
        .collect();
    assert!(!quotes.iter().any(|q| q.contains("脚注")));
    assert!(!quotes.iter().any(|q| q.contains("尾注")));
    assert!(!quotes.iter().any(|q| q.contains("隐藏内容")));
    assert!(!quotes.iter().any(|q| q.contains("console.log")));
    assert!(quotes.contains(&"父项结论。"));
    assert!(quotes.contains(&"子项说明。"));
    assert!(quotes.contains(&"引用正文。"));

    // Verify deterministic canonical ID format: src_<hash8>_<ch>_<blk>_<sent>_<text10>
    let expected_prefix = format!("src_{}_", &md5[..8]);
    assert!(first
        .source_blocks
        .iter()
        .all(|b| b.id.starts_with(&expected_prefix) && b.text_hash.len() == 64));
    assert_eq!(
        first.source_blocks.iter().map(|b| &b.id).collect::<Vec<_>>(),
        second
            .source_blocks
            .iter()
            .map(|b| &b.id)
            .collect::<Vec<_>>()
    );

    // Occurrence increments for duplicate sentences inside same spine doc
    let dupes: Vec<i64> = first
        .source_blocks
        .iter()
        .filter(|b| b.text_quote == "重复句。")
        .map(|b| b.occurrence)
        .collect();
    assert_eq!(dupes, vec![0, 1]);

    // XPath format starts with /html[1]/body[1]/
    assert!(first
        .source_blocks
        .iter()
        .all(|b| b.xpath.starts_with("/html[1]/body[1]/")));
}

#[test]
fn test_epub2_ncx_and_missing_toc_fallback() {
    let container = r#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
    let opf = r#"<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <metadata>
    <dc:title>EPUB2测试</dc:title>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-img" href="cover.png" media-type="image/png"/>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>"#;
    let ncx = r#"<?xml version="1.0"?>
<ncx>
  <navMap>
    <navPoint id="np1">
      <navLabel><text>NCX第一章</text></navLabel>
      <content src="ch1.xhtml"/>
      <navPoint id="np2">
        <navLabel><text>NCX第二节</text></navLabel>
        <content src="ch2.xhtml"/>
      </navPoint>
    </navPoint>
  </navMap>
</ncx>"#;
    let ch1 = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>一</h1><p>内容一。</p></body></html>"#;
    let ch2 = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>二</h2><p>内容二。</p></body></html>"#;

    let bytes = build_zip_bytes(&[
        ("META-INF/container.xml", container.as_bytes()),
        ("OEBPS/content.opf", opf.as_bytes()),
        ("OEBPS/toc.ncx", ncx.as_bytes()),
        ("OEBPS/cover.png", TINY_PNG),
        ("OEBPS/ch1.xhtml", ch1.as_bytes()),
        ("OEBPS/ch2.xhtml", ch2.as_bytes()),
    ]);
    let parsed = parse_epub_bytes(&bytes, "book_e2", &compute_md5_hex(&bytes)).expect("parse epub2");
    assert!(parsed.cover.is_some());
    assert_eq!(parsed.chapters.len(), 2);
    assert_eq!(parsed.chapters[0].title, "NCX第一章");
    assert_eq!(parsed.chapters[0].depth, 0);
    assert_eq!(parsed.chapters[1].title, "NCX第二节");
    assert_eq!(parsed.chapters[1].depth, 1);

    // Missing TOC fallback
    let no_toc_bytes = build_sample_epub_bytes("无目录", "作者", false);
    let no_toc =
        parse_epub_bytes(&no_toc_bytes, "book_notoc", &compute_md5_hex(&no_toc_bytes)).unwrap();
    assert_eq!(no_toc.chapters.len(), 2);
    assert!(!no_toc.chapters[0].from_toc);
    assert_eq!(no_toc.chapters[0].id, "spine_0");
    assert_eq!(no_toc.chapters[1].id, "spine_1");
}

#[test]
fn test_toc_image_only_title_pages_resolve_forward_to_following_body_spine() {
    let container = r#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
    let opf = r#"<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <metadata><dc:title>最好的告别测试</dc:title></metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="preface" href="Text/1_004.html" media-type="application/xhtml+xml"/>
    <item id="part_img" href="Text/part_img.html" media-type="application/xhtml+xml"/>
    <item id="ch1_img" href="Text/1_005.html" media-type="application/xhtml+xml"/>
    <item id="ch1_body" href="Text/1_006.html" media-type="application/xhtml+xml"/>
    <item id="ch2_img" href="Text/1_007.html" media-type="application/xhtml+xml"/>
    <item id="ch2_body" href="Text/1_008.html" media-type="application/xhtml+xml"/>
    <item id="back_img" href="Text/back.html" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="preface"/>
    <itemref idref="part_img"/>
    <itemref idref="ch1_img"/>
    <itemref idref="ch1_body"/>
    <itemref idref="ch2_img"/>
    <itemref idref="ch2_body"/>
    <itemref idref="back_img"/>
  </spine>
</package>"#;
    let ncx = r#"<?xml version="1.0"?>
<ncx>
  <navMap>
    <navPoint id="np1"><navLabel><text>总序</text></navLabel><content src="Text/1_004.html"/></navPoint>
    <navPoint id="np2"><navLabel><text>第一部分 纯图扉页</text></navLabel><content src="Text/part_img.html"/></navPoint>
    <navPoint id="np3"><navLabel><text>01 独立</text></navLabel><content src="Text/1_005.html"/></navPoint>
    <navPoint id="np4"><navLabel><text>02 崩溃</text></navLabel><content src="Text/1_007.html#img_anchor"/></navPoint>
    <navPoint id="np5"><navLabel><text>封底</text></navLabel><content src="Text/back.html"/></navPoint>
  </navMap>
</ncx>"#;

    let preface = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>总序</h1><p>总序正文第一句。总序正文第二句。</p></body></html>"#;
    let part_img = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><div><img src="part.jpg" alt="part"/></div></body></html>"#;
    let ch1_img = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h1 title="01 独立"><img src="ch1.jpg" alt="ch1"/><br/></h1></body></html>"#;
    let ch1_body = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>第一章第一句。第一章第二句。</p></body></html>"#;
    let ch2_img = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><div id="img_anchor"><img src="ch2.jpg" alt="ch2"/></div></body></html>"#;
    let ch2_body = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>第二章第一句。第二章第二句。</p></body></html>"#;
    let back_img = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><div><img src="back.jpg" alt="back"/></div></body></html>"#;

    let bytes = build_zip_bytes(&[
        ("META-INF/container.xml", container.as_bytes()),
        ("OEBPS/content.opf", opf.as_bytes()),
        ("OEBPS/toc.ncx", ncx.as_bytes()),
        ("OEBPS/Text/1_004.html", preface.as_bytes()),
        ("OEBPS/Text/part_img.html", part_img.as_bytes()),
        ("OEBPS/Text/1_005.html", ch1_img.as_bytes()),
        ("OEBPS/Text/1_006.html", ch1_body.as_bytes()),
        ("OEBPS/Text/1_007.html", ch2_img.as_bytes()),
        ("OEBPS/Text/1_008.html", ch2_body.as_bytes()),
        ("OEBPS/Text/back.html", back_img.as_bytes()),
    ]);

    let parsed = parse_epub_bytes(&bytes, "book_img_toc", &compute_md5_hex(&bytes))
        .expect("parse epub with image-only title pages");
    let titles: Vec<&str> = parsed.chapters.iter().map(|c| c.title.as_str()).collect();
    // Trailing image-only back cover is skipped; consecutive image part divider before ch1 yields to closer `01 独立`.
    assert_eq!(titles, vec!["总序", "01 独立", "02 崩溃"]);
    assert_eq!(parsed.chapters[0].block_count, 3); // heading + 2 sentences
    assert_eq!(parsed.chapters[1].spine_href, "Text/1_006.html");
    assert_eq!(parsed.chapters[1].block_count, 2);
    assert_eq!(parsed.chapters[2].spine_href, "Text/1_008.html");
    assert_eq!(parsed.chapters[2].block_count, 2);
    assert!(parsed.chapters.iter().all(|c| c.from_toc));
}

#[test]
fn test_giant_single_spine_without_toc_falls_back_to_heading_split() {
    let container = r#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
    let opf = r#"<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>单文件无目录大书</dc:title></metadata>
  <manifest>
    <item id="all" href="all.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="all"/>
  </spine>
</package>"#;

    let mut body = String::from(r#"<html xmlns="http://www.w3.org/1999/xhtml"><body>"#);
    for ch in 1..=3 {
        body.push_str(&format!("<p>第{ch}章 核心原理</p>"));
        for i in 1..=95 {
            body.push_str(&format!("<p>这是第{ch}章的第{i}句测试内容。</p>"));
        }
    }
    body.push_str("</body></html>");

    let bytes = build_zip_bytes(&[
        ("META-INF/container.xml", container.as_bytes()),
        ("OEBPS/content.opf", opf.as_bytes()),
        ("OEBPS/all.xhtml", body.as_bytes()),
    ]);

    let parsed = parse_epub_bytes(&bytes, "book_single_notoc", &compute_md5_hex(&bytes))
        .expect("parse giant single-file epub");
    let titles: Vec<&str> = parsed.chapters.iter().map(|c| c.title.as_str()).collect();
    assert_eq!(titles, vec!["第1章 核心原理", "第2章 核心原理", "第3章 核心原理"]);
    assert!(parsed.chapters.iter().all(|c| !c.from_toc && c.id.starts_with("auto_")));
    assert!(parsed.chapters.iter().all(|c| c.block_count == 96));
}

pub(crate) fn make_png_with_dimensions(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = TINY_PNG.to_vec();
    bytes[16..20].copy_from_slice(&width.to_be_bytes());
    bytes[20..24].copy_from_slice(&height.to_be_bytes());
    bytes
}

pub(crate) fn build_illustrated_epub_bytes() -> Vec<u8> {
    let container = br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

    let opf = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata>
    <dc:title>系统之美</dc:title>
    <dc:creator>德内拉·梅多斯</dc:creator>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="fig1" href="images/fig1.png" media-type="image/png"/>
    <item id="fig2" href="images/fig2.png" media-type="image/png"/>
    <item id="svgfig" href="images/svg_fig.png" media-type="image/png"/>
    <item id="tiny" href="images/tiny_icon.png" media-type="image/png"/>
    <item id="divider" href="images/divider.png" media-type="image/png"/>
    <item id="inline_icon" href="images/inline_icon.png" media-type="image/png"/>
    <item id="ornament" href="images/ornament.png" media-type="image/png"/>
    <item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="c3" href="text/ch3.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
    <itemref idref="c3"/>
  </spine>
</package>"#;

    let nav = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch1.xhtml">第一章 存量与流量</a></li>
      <li><a href="text/ch2.xhtml">第二章 反馈回路</a></li>
      <li><a href="text/ch3.xhtml">第三章 系统边界</a></li>
    </ol>
  </nav>
</body>
</html>"#;

    let ch1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
<body>
  <img src="../images/cover.png" alt="封面"/>
  <img src="../images/ornament.png" alt="章首装饰"/>
  <h1>第一章 存量与流量</h1>
  <p>在存量—流量图中，存量用方框表示，流量用流入或流出存量的带箭头水管表示。</p>
  <figure>
    <img src="../images/fig1.png" alt="stock-flow"/>
    <figcaption>图 1 存量与带水龙头的流量</figcaption>
  </figure>
  <img src="../images/tiny_icon.png" alt="小图标"/>
  <img src="../images/divider.png" alt="分割线"/>
  <p>这是一段超过二十五个字符的普通正文，里面嵌入了一个小装饰图标<img src="../images/inline_icon.png" alt="inline"/>继续说明流量的调节方式。</p>
  <div class="img-box"><img src="../images/fig2.png" alt="image002.png"/></div>
  <p class="caption">图 2 云朵图案代表系统的来源与去处</p>
  <svg viewBox="0 0 360 220"><image xlink:href="../images/svg_fig.png"/></svg>
</body>
</html>"#;

    let ch2 = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <img src="../images/ornament.png" alt="装饰"/>
  <h1>第二章 反馈回路</h1>
  <p>调节回路使系统趋向稳定目标。</p>
</body>
</html>"#;

    let ch3 = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <img src="../images/ornament.png" alt="装饰"/>
  <h1>第三章 系统边界</h1>
  <p>所有模型边界都是为了特定研究问题而划定的。</p>
</body>
</html>"#;

    let cover_png = make_png_with_dimensions(600, 900);
    let fig1_png = make_png_with_dimensions(480, 320);
    let fig2_png = make_png_with_dimensions(420, 260);
    let svg_fig_png = make_png_with_dimensions(360, 220);
    let tiny_png = make_png_with_dimensions(32, 32);
    let divider_png = make_png_with_dimensions(600, 8);
    let inline_png = make_png_with_dimensions(120, 120);
    let ornament_png = make_png_with_dimensions(200, 120);

    build_zip_bytes(&[
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", container),
        ("OEBPS/content.opf", opf.as_bytes()),
        ("OEBPS/nav.xhtml", nav.as_bytes()),
        ("OEBPS/images/cover.png", &cover_png),
        ("OEBPS/images/fig1.png", &fig1_png),
        ("OEBPS/images/fig2.png", &fig2_png),
        ("OEBPS/images/svg_fig.png", &svg_fig_png),
        ("OEBPS/images/tiny_icon.png", &tiny_png),
        ("OEBPS/images/divider.png", &divider_png),
        ("OEBPS/images/inline_icon.png", &inline_png),
        ("OEBPS/images/ornament.png", &ornament_png),
        ("OEBPS/text/ch1.xhtml", ch1.as_bytes()),
        ("OEBPS/text/ch2.xhtml", ch2.as_bytes()),
        ("OEBPS/text/ch3.xhtml", ch3.as_bytes()),
    ])
}

#[test]
fn test_figure_dimension_parsers_and_url_roundtrip() {
    use crate::epub::figures::{
        decode_folio_epub_url, encode_folio_epub_url, parse_image_dimensions,
        strip_folio_epub_urls_for_search,
    };

    // PNG
    let png = make_png_with_dimensions(640, 480);
    assert_eq!(parse_image_dimensions(&png, "image/png"), Some((640, 480)));

    // GIF89a
    let gif = [b'G', b'I', b'F', b'8', b'9', b'a', 0x40, 0x01, 0xC8, 0x00]; // 320x200
    assert_eq!(parse_image_dimensions(&gif, "image/gif"), Some((320, 200)));

    // JPEG SOF0 (400x300, 1 component -> seg_len = 11 = 0x000B)
    let jpeg = [
        0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x01, 0x2C, 0x01, 0x90, 0x01, 0x01, 0x11, 0x00,
    ];
    assert_eq!(parse_image_dimensions(&jpeg, "image/jpeg"), Some((400, 300)));

    // WebP VP8X (512x256 -> stored as dim-1 LE24)
    let mut webp = vec![0u8; 30];
    webp[0..4].copy_from_slice(b"RIFF");
    webp[8..12].copy_from_slice(b"WEBP");
    webp[12..16].copy_from_slice(b"VP8X");
    let w_m1: u32 = 511;
    let h_m1: u32 = 255;
    webp[24..27].copy_from_slice(&w_m1.to_le_bytes()[..3]);
    webp[27..30].copy_from_slice(&h_m1.to_le_bytes()[..3]);
    assert_eq!(parse_image_dimensions(&webp, "image/webp"), Some((512, 256)));

    // SVG viewBox
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450"></svg>"#;
    assert_eq!(
        parse_image_dimensions(svg, "image/svg+xml"),
        Some((800, 450))
    );

    // folio-epub:// URL roundtrip & safety
    let zip_path = "OEBPS/images/图 1 (存量-流量).png";
    let encoded = encode_folio_epub_url(zip_path);
    assert!(encoded.starts_with("folio-epub://OEBPS/images/"));
    assert!(!encoded.contains(' '));
    assert!(!encoded.contains('('));
    assert_eq!(decode_folio_epub_url(&encoded).unwrap(), zip_path);
    assert!(decode_folio_epub_url("folio-epub://OEBPS/../secret.png").is_err());
    assert!(decode_folio_epub_url("https://example.com/a.png").is_err());

    // Search stripping removes folio-epub:// URL while keeping readable alt caption
    let stripped = strip_folio_epub_urls_for_search(
        "第一段正文。\n\n![图 1 存量流量](folio-epub://OEBPS/images/fig1.png)\n\n第二段正文。",
    );
    assert!(!stripped.contains("folio-epub://"));
    assert!(stripped.contains("图 1 存量流量"));
    assert!(stripped.contains("第一段正文。"));
}

#[test]
fn test_epub_figure_extraction_filters_noise_and_preserves_source_block_id_invariance() {
    let bytes = build_illustrated_epub_bytes();
    let md5 = compute_md5_hex(&bytes);
    let parsed = parse_epub_bytes(&bytes, "book_sys", &md5).expect("parse illustrated epub");

    // Only the 3 real diagrams (fig1, fig2, svg_fig) survive; cover, tiny, divider, inline icon, and 3-spine ornament are filtered out.
    let zip_paths: Vec<&str> = parsed.figures.iter().map(|f| f.zip_path.as_str()).collect();
    assert_eq!(
        zip_paths,
        vec![
            "OEBPS/images/fig1.png",
            "OEBPS/images/fig2.png",
            "OEBPS/images/svg_fig.png"
        ]
    );
    assert_eq!(parsed.figures[0].caption, "图 1 存量与带水龙头的流量");
    assert_eq!(parsed.figures[1].caption, "图 2 云朵图案代表系统的来源与去处");
    assert_eq!(parsed.figures[1].alt, "", "placeholder filename alt should be stripped");
    assert_eq!(parsed.figures[0].width, Some(480));
    assert_eq!(parsed.figures[0].height, Some(320));
    assert_eq!(parsed.figures[0].chapter_id, parsed.chapters[0].id);
    assert!(parsed.figures[0].after_block_index >= 1);
    assert!(parsed.figures[1].after_block_index > parsed.figures[0].after_block_index);

    // Critical invariant: injecting <img> and <svg><image/></svg> MUST produce byte-for-byte identical SourceBlock.ids!
    let container = r#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#.as_bytes();
    let opf = r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0"><metadata><dc:title>不变性测试</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="f1" href="fig1.png" media-type="image/png"/></manifest><spine><itemref idref="c1"/></spine></package>"#.as_bytes();
    let xhtml_plain = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>标题</h1><p>第一段话。第二句。</p><p>第三段话。</p></body></html>"#.as_bytes();
    let xhtml_with_imgs = r#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><body><h1>标题</h1><p>第一段话。第二句。</p><figure><img src="fig1.png" alt="示意图"/></figure><p>第三段话。</p><svg><image xlink:href="fig1.png"/></svg></body></html>"#.as_bytes();
    let fig_png = make_png_with_dimensions(400, 300);

    let plain_zip = build_zip_bytes(&[
        ("META-INF/container.xml", container),
        ("OEBPS/content.opf", opf),
        ("OEBPS/ch1.xhtml", xhtml_plain),
        ("OEBPS/fig1.png", &fig_png),
    ]);
    let img_zip = build_zip_bytes(&[
        ("META-INF/container.xml", container),
        ("OEBPS/content.opf", opf),
        ("OEBPS/ch1.xhtml", xhtml_with_imgs),
        ("OEBPS/fig1.png", &fig_png),
    ]);
    // Pass identical book_hash to prove SourceBlock IDs depend purely on prose structure, never on injected images
    let fixed_hash = "0123456789abcdef0123456789abcdef";
    let parsed_plain = parse_epub_bytes(&plain_zip, "b_inv", fixed_hash).unwrap();
    let parsed_img = parse_epub_bytes(&img_zip, "b_inv", fixed_hash).unwrap();

    let plain_ids: Vec<&str> = parsed_plain.source_blocks.iter().map(|b| b.id.as_str()).collect();
    let img_ids: Vec<&str> = parsed_img.source_blocks.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(plain_ids, img_ids, "SourceBlock IDs must remain 100% unchanged when figures exist");
    assert_eq!(parsed_img.figures.len(), 2);
}
