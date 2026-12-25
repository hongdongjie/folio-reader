import { describe, expect, it } from "vitest";
import {
  buildFolioEpubHref,
  extractFigureZipPathsFromBody,
  extractSourceBlockPositions,
  hasFolioEpubImages,
  insertFigureAfterParagraph,
  parseBodyParagraphBlocks,
  parseFolioEpubHref,
  removeFigureFromBody,
  stripFolioEpubImagesForPlainCopy,
} from "./epubFigures";

describe("epubFigures helpers", () => {
  it("encodes and decodes folio-epub:// URLs safely including spaces, parentheses, and CJK", () => {
    const raw = "OEBPS/images/图 1 (存量-流量).png";
    const href = buildFolioEpubHref(raw);
    expect(href).toMatch(/^folio-epub:\/\/OEBPS\/images\//);
    expect(href).not.toContain(" ");
    expect(href).not.toContain("(");
    expect(parseFolioEpubHref(href)).toBe(raw);
    expect(parseFolioEpubHref(`${href}?v=1#top`)).toBe(raw);

    // Reject traversal & non-folio schemes
    expect(parseFolioEpubHref("folio-epub://OEBPS/../secret.png")).toBeNull();
    expect(parseFolioEpubHref("https://example.com/a.png")).toBeNull();
    expect(parseFolioEpubHref("javascript:alert(1)")).toBeNull();
  });

  it("interleaves figures right under the chosen prose paragraphs while preserving citation anchors", () => {
    const original = "第一段解释存量与流量的图示符号。\n\n第二段说明云朵图案代表系统边界外的来源与去处。";
    const withFig1 = insertFigureAfterParagraph(
      original,
      0,
      { zipPath: "OEBPS/images/fig1.png", caption: "图 1 存量与水龙头", alt: "" },
    );
    const withBoth = insertFigureAfterParagraph(
      withFig1,
      1,
      { zipPath: "OEBPS/images/fig2.png", caption: "图 2 云朵边界示意", alt: "" },
    );

    const blocks = parseBodyParagraphBlocks(withBoth);
    expect(blocks.map((b) => (b.isFigure ? b.figureZipPath : b.proseIndex))).toEqual([
      0,
      "OEBPS/images/fig1.png",
      1,
      "OEBPS/images/fig2.png",
    ]);

    // Existing prose stays verbatim so citations[].after keeps matching uniquely
    expect(withBoth).toContain("第一段解释存量与流量的图示符号。");
    expect(withBoth).toContain("第二段说明云朵图案代表系统边界外的来源与去处。");
    expect(hasFolioEpubImages(withBoth)).toBe(true);
    expect(extractFigureZipPathsFromBody(withBoth)).toEqual([
      "OEBPS/images/fig1.png",
      "OEBPS/images/fig2.png",
    ]);

    // Removing fig1 leaves fig2 and both prose paragraphs intact
    const afterRemove = removeFigureFromBody(withBoth, "OEBPS/images/fig1.png");
    expect(afterRemove).not.toContain("fig1.png");
    expect(afterRemove).toContain("fig2.png");
    expect(afterRemove).toContain("第一段解释存量与流量的图示符号。");
    expect(afterRemove).toContain("第二段说明云朵图案代表系统边界外的来源与去处。");

    // Plain copy strips all folio-epub:// image blocks cleanly
    const plain = stripFolioEpubImagesForPlainCopy(withBoth);
    expect(plain).toBe(original);
  });

  it("extracts spineIndex and blockIndex from canonical SourceBlock IDs", () => {
    const positions = extractSourceBlockPositions([
      "src_a1b2c3d4_2_14_0_0123456789",
      "src_a1b2c3d4_2_15_1_abcdef1234",
      "invalid_id",
    ]);
    expect(positions).toEqual([
      { spineIndex: 2, blockIndex: 14 },
      { spineIndex: 2, blockIndex: 15 },
    ]);
  });
});
