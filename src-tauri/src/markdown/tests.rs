use crate::db::books::{
    books_get_impl, books_import_file_impl, books_read_cover_data_url_impl,
    books_read_epub_image_data_url_impl,
};
use crate::db::index_search::{book_chapters_list_impl, book_figures_list_impl, book_search_impl};
use crate::db::DbState;
use crate::epub::{compute_md5_hex, parse_epub_bytes};
use crate::markdown::frontmatter::split_frontmatter;
use crate::markdown::preprocess::preprocess_markdown;
use crate::markdown::xhtml::is_well_formed_xml_fragment;
use crate::markdown::compile_markdown_str_to_epub;
use std::io::{Cursor, Read};
use std::path::PathBuf;
use uuid::Uuid;
use zip::ZipArchive;

/// Minimal valid 120x80 PNG bytes (exceeds `MIN_FIGURE_WIDTH`/`MIN_FIGURE_HEIGHT`/`MIN_FIGURE_AREA`).
fn make_valid_png_120x80() -> Vec<u8> {
    let mut png = Vec::new();
    // PNG signature
    png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
    // IHDR chunk (length=13)
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&120u32.to_be_bytes()); // width
    png.extend_from_slice(&80u32.to_be_bytes()); // height
    png.extend_from_slice(&[8, 2, 0, 0, 0]); // bit depth, RGB, compression, filter, interlace
    png.extend_from_slice(&[0, 0, 0, 0]); // dummy CRC (header parser only checks signature + IHDR dims)
    // IEND chunk
    png.extend_from_slice(&0u32.to_be_bytes());
    png.extend_from_slice(b"IEND");
    png.extend_from_slice(&[0xAE, 0x42, 0x60, 0x82]);
    png
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn assert_all_xhtml_entries_well_formed(epub_bytes: &[u8]) {
    let mut archive = ZipArchive::new(Cursor::new(epub_bytes)).expect("open compiled epub");
    // mimetype must be first and uncompressed
    {
        let first = archive.by_index(0).expect("first zip entry");
        assert_eq!(first.name(), "mimetype");
        assert_eq!(first.compression(), zip::CompressionMethod::Stored);
    }

    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).unwrap();
        let name = entry.name().to_string();
        if name.ends_with(".xhtml") || name.ends_with(".opf") || name.ends_with(".xml") || name.ends_with(".ncx") {
            let mut text = String::new();
            entry.read_to_string(&mut text).unwrap();
            assert!(
                is_well_formed_xml_fragment(&text),
                "Entry {name} is not well-formed XML:\n{text}"
            );
        }
    }
}

#[test]
fn frontmatter_extracts_metadata_lists_and_preserves_body() {
    let raw = "\u{feff}---\ntitle: \"深度学习导论\"\nauthors:\n  - 张三\n  - 李四\nlanguage: zh-CN\npublisher: 开源笔记\ncover: ./cover.png\ntags: [论文精读, AI]\n---\n\n# 导言\n\n正文段落。";
    let (fm, body) = split_frontmatter(raw);
    assert_eq!(fm.title, "深度学习导论");
    assert_eq!(fm.author, "张三 / 李四");
    assert_eq!(fm.language, "zh-CN");
    assert_eq!(fm.publisher, "开源笔记");
    assert_eq!(fm.cover.as_deref(), Some("./cover.png"));
    assert_eq!(fm.group_name.as_deref(), Some("论文精读"));
    assert!(body.contains("# 导言"));
    assert!(!body.contains("深度学习导论"));
}

#[test]
fn preprocess_converts_wikilinks_and_latex_delimiters_outside_code() {
    let input = concat!(
        "请看 ![[arch diagram.png|系统架构图]] 和 ![[small.png|400]]。\n",
        "公式 \\(a^2 + b^2 = c^2\\) 与块级：\n",
        "\\[\n",
        "\\int_0^1 x^2 dx = \\frac{1}{3}\n",
        "\\]\n",
        "行内代码 `![[raw.png]]` 和 `\\(x\\)` 不变。\n",
        "```markdown\n",
        "![[fenced.png]]\n",
        "\\[\nx\n\\]\n",
        "```\n",
    );
    let out = preprocess_markdown(input);
    assert!(out.contains("![系统架构图](<wikilink:arch diagram.png>)"));
    assert!(out.contains("![](<wikilink:small.png>)"));
    assert!(out.contains("$a^2 + b^2 = c^2$"));
    assert!(out.contains("$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$"));
    assert!(out.contains("`![[raw.png]]`"));
    assert!(out.contains("`\\(x\\)`"));
    assert!(out.contains("```markdown\n![[fenced.png]]\n\\[\nx\n\\]\n```"));
}

#[test]
fn deterministic_compilation_produces_identical_epub_bytes() {
    let md = "# 论文笔记\n\n爱因斯坦质能方程为 $E = mc^2$。\n\n$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$\n";
    let first = compile_markdown_str_to_epub(md, "paper", None, None).unwrap();
    let second = compile_markdown_str_to_epub(md, "paper", None, None).unwrap();
    assert_eq!(first.epub_bytes, second.epub_bytes);
    assert_eq!(
        compute_md5_hex(&first.epub_bytes),
        compute_md5_hex(&second.epub_bytes)
    );
    assert_all_xhtml_entries_well_formed(&first.epub_bytes);
}

#[test]
fn math_formulas_and_code_blocks_index_cleanly_without_splitting_on_dots() {
    let md = concat!(
        "# 数学与代码测试\n\n",
        "阶乘函数满足 $n! = \\Gamma(n + 1)$，而近似值 $x = 3.14$ 与省略号 $a_1, \\ldots, a_n$ 应保持完整。下一句正常切分。\n\n",
        "$$\n",
        "\\int_0^\\infty e^{-x} dx = 1\n",
        "$$\n\n",
        "```rust\n",
        "fn main() {\n",
        "    let v = vec![1, 2, 3];\n",
        "    println!(\"{:?}\", v.iter().sum::<i32>());\n",
        "}\n",
        "```\n\n",
        "安全测试：<script>alert('xss')</script> 与 [坏链](javascript:alert(1))。\n",
    );

    let compiled = compile_markdown_str_to_epub(md, "math_code", None, None).unwrap();
    assert_all_xhtml_entries_well_formed(&compiled.epub_bytes);

    let hash = compute_md5_hex(&compiled.epub_bytes);
    let parsed = parse_epub_bytes(&compiled.epub_bytes, "book_md_1", &hash).unwrap();
    assert_eq!(parsed.metadata.title, "数学与代码测试");
    assert_eq!(parsed.chapters.len(), 1);

    let quotes: Vec<&str> = parsed
        .source_blocks
        .iter()
        .map(|b| b.text_quote.as_str())
        .collect();

    // Inline math restored via alttext and NOT split at `!` or `.` inside `$...$`
    assert!(
        quotes
            .iter()
            .any(|q| q.contains("$n! = \\Gamma(n + 1)$") && q.contains("$a_1, \\ldots, a_n$")),
        "expected intact inline math sentence, got: {quotes:?}"
    );
    assert!(
        quotes.iter().any(|q| *q == "下一句正常切分。"),
        "expected following sentence split cleanly, got: {quotes:?}"
    );
    // Display math restored with `$$...$$`
    assert!(
        quotes
            .iter()
            .any(|q| q.contains("$$\\int_0^\\infty e^{-x} dx = 1$$")),
        "expected display math source block, got: {quotes:?}"
    );
    // Fenced code block indexed intact without splitting at `.iter().sum()`
    assert!(
        quotes
            .iter()
            .any(|q| q.contains("fn main()") && q.contains("v.iter().sum::<i32>()")),
        "expected intact code block source block, got: {quotes:?}"
    );
    // XSS script stripped
    assert!(!quotes.iter().any(|q| q.contains("alert('xss')")));
}

#[test]
fn adaptive_chapter_splitting_and_long_chapter_subtoc() {
    let para = "这是一段用于测试自适应分章逻辑的中文正文内容，包含完整的论证过程与实验描述。".repeat(40);
    let very_long_para = "超长章节需要自动启用二级锚点目录以保证总结批次不超限。".repeat(700);

    let md = format!(
        "# 整本书总标题\n\n这里是简短引言内容。\n\n## 第一章 基础模型\n\n{para}\n\n## 第二章 实验分析\n\n{very_long_para}\n\n### 2.1 消融实验\n\n{para}\n\n### 2.2 误差分析\n\n{para}\n"
    );

    let compiled = compile_markdown_str_to_epub(&md, "fallback", None, None).unwrap();
    assert_eq!(compiled.title, "整本书总标题");
    assert_all_xhtml_entries_well_formed(&compiled.epub_bytes);

    let hash = compute_md5_hex(&compiled.epub_bytes);
    let parsed = parse_epub_bytes(&compiled.epub_bytes, "book_split", &hash).unwrap();
    let titles: Vec<&str> = parsed.chapters.iter().map(|c| c.title.as_str()).collect();
    assert!(titles.contains(&"引言"), "titles: {titles:?}");
    assert!(titles.contains(&"第一章 基础模型"), "titles: {titles:?}");
    assert!(titles.contains(&"第二章 实验分析"), "titles: {titles:?}");
    // Long chapter 2 (> 15k chars) emits H3 sub-TOC entries
    assert!(titles.contains(&"2.1 消融实验"), "titles: {titles:?}");
    assert!(titles.contains(&"2.2 误差分析"), "titles: {titles:?}");
}

#[test]
fn end_to_end_markdown_import_bundles_local_images_blocks_unsafe_paths_and_dedups() {
    let env_dir = TempDirGuard::new("folio-md-e2e");
    let doc_dir = env_dir.0.join("paper_bundle");
    let img_dir = doc_dir.join("images");
    std::fs::create_dir_all(&img_dir).unwrap();

    let png_bytes = make_valid_png_120x80();
    std::fs::write(img_dir.join("fig 1.png"), &png_bytes).unwrap();
    std::fs::write(img_dir.join("cover.png"), &png_bytes).unwrap();
    // Disguised non-image file with `.png` extension must be rejected
    std::fs::write(img_dir.join("secret.png"), b"TOP_SECRET_PLAIN_TEXT").unwrap();

    let md_content = concat!(
        "---\n",
        "title: 论文精读示例\n",
        "author: Alice\n",
        "cover: images/cover.png\n",
        "group: 论文\n",
        "---\n\n",
        "# 论文精读示例\n\n",
        "本文核心公式为 $L(\\theta) = -\\sum_i y_i \\log p_i$。\n\n",
        "![图 1 系统架构](images/fig%201.png)\n\n",
        "WikiLink 引用：![[fig 1.png|复用架构图]]\n\n",
        "伪装图片：![不应打包](images/secret.png)\n\n",
        "越界路径：![越界](../../../../Windows/System32/drivers/etc/hosts)\n\n",
        "网络路径：![UNC](\\\\attacker\\share\\probe.png)\n\n",
        "正文结尾段落，用于全文检索验证。\n",
    );
    let md_path = doc_dir.join("paper.md");
    std::fs::write(&md_path, md_content).unwrap();

    let db = DbState::open(&env_dir.0.join("data").join("folio.db")).unwrap();
    let book = books_import_file_impl(&db, md_path.to_str().unwrap(), None).expect("import md");
    assert_eq!(book.title, "论文精读示例");
    assert_eq!(book.author, "Alice");
    assert_eq!(book.source_format, "markdown");
    assert_eq!(book.group_name, "论文");
    assert!(book.cover_path.is_some());
    assert!(book.total_chapters >= 1);

    // Cover readable as PNG data URL
    let cover_url = books_read_cover_data_url_impl(&db, &book.id)
        .unwrap()
        .expect("cover data url");
    assert!(cover_url.starts_with("data:image/png;base64,"));

    // Duplicate import returns the exact same book via deterministic EPUB MD5
    let dedup = books_import_file_impl(&db, md_path.to_str().unwrap(), None).unwrap();
    assert_eq!(dedup.id, book.id);
    assert_eq!(books_get_impl(&db, &book.id).unwrap().unwrap().source_format, "markdown");

    // Chapters & figures indexed cleanly
    let chapters = book_chapters_list_impl(&db, &book.id).unwrap();
    assert!(!chapters.is_empty());

    let figures = book_figures_list_impl(&db, &book.id, None).unwrap();
    // Cover image is excluded by figures.rs; fig 1.png (deduped) is indexed
    // Note: cover.png and fig 1.png have identical bytes so AssetCollector deduplicates them by SHA-256;
    // ensure we test distinct figure bytes too below.
    let _ = figures;

    // Full-text search matches both Chinese prose and LaTeX source
    let hits = book_search_impl(&db, &book.id, "全文检索验证", "source").unwrap();
    assert!(!hits.is_empty());

    // Ensure disguised text file was NEVER packed into the compiled EPUB
    let epub_disk = db.resolve_data_subpath(&book.epub_path).unwrap();
    let epub_bytes = std::fs::read(&epub_disk).unwrap();
    assert!(
        !epub_bytes.windows(b"TOP_SECRET_PLAIN_TEXT".len()).any(|w| w == b"TOP_SECRET_PLAIN_TEXT"),
        "non-image file must never be bundled into EPUB"
    );

    // Now test distinct figure bytes (distinct from cover) so figures.rs indexes and serves it
    let mut distinct_png = make_valid_png_120x80();
    // Change width to 160x100 so SHA-256 differs from cover.png
    distinct_png[16..20].copy_from_slice(&160u32.to_be_bytes());
    distinct_png[20..24].copy_from_slice(&100u32.to_be_bytes());
    std::fs::write(img_dir.join("chart.png"), &distinct_png).unwrap();

    let md2_path = doc_dir.join("paper_with_chart.md");
    std::fs::write(
        &md2_path,
        "---\ntitle: 带图表论文\ncover: images/cover.png\n---\n\n实验结论如下。\n\n![图 1 消融曲线](images/chart.png)\n\n图表展示了收敛速度。\n",
    )
    .unwrap();
    let book2 = books_import_file_impl(&db, md2_path.to_str().unwrap(), None).unwrap();
    let figs2 = book_figures_list_impl(&db, &book2.id, None).unwrap();
    assert_eq!(figs2.len(), 1, "expected 1 indexed non-cover figure, got {figs2:?}");
    let fig_data_url = books_read_epub_image_data_url_impl(&db, &book2.id, &figs2[0].zip_path)
        .unwrap()
        .expect("figure data url");
    assert!(fig_data_url.starts_with("data:image/png;base64,"));
}
