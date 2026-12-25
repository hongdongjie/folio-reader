import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SourceBlock } from "@/contracts/domain";
import {
  WIDE_TABLE_CARD_COLUMN_THRESHOLD,
  groupPeekSegments,
  parseTableXPath,
  splitHighlightRuns,
  type PeekTableSegment,
} from "./peekTable";
import {
  PeekTableBlock,
  PeekTableLightbox,
  centerElementHorizontallyInScrollContainer,
} from "./PeekTableView";

function makeBlock(overrides: Partial<SourceBlock> & { id: string; xpath: string; textQuote: string }): SourceBlock {
  return {
    bookId: "b1",
    bookHash: "h1",
    chapterId: "ch1",
    chapterIndex: 0,
    chapterTitle: "第 3 章",
    logicalChapterTitle: "第 3 章 · 公开获取全文台账",
    spineHref: "text/ch_003.xhtml",
    blockIndex: 0,
    sentenceIndex: 0,
    occurrence: 0,
    textHash: `th_${overrides.id}`,
    ...overrides,
  };
}

describe("CitationPeek structured table parsing, grouping, and adaptive rendering", () => {
  it("parses standard thead/tbody/tfoot, direct tr, nested cell paragraphs, and innermost layout tables", () => {
    expect(parseTableXPath("/html[1]/body[1]/p[3]")).toBeNull();
    expect(parseTableXPath("/html[1]/body[1]/pre[1]")).toBeNull();

    expect(parseTableXPath("/html[1]/body[1]/table[1]/thead[1]/tr[1]/th[4]")).toEqual({
      tableXPath: "/html[1]/body[1]/table[1]",
      section: "thead",
      sectionIndex: 1,
      rowXPath: "/html[1]/body[1]/table[1]/thead[1]/tr[1]",
      rowIndex: 1,
      cellTag: "th",
      cellIndex: 4,
      cellXPath: "/html[1]/body[1]/table[1]/thead[1]/tr[1]/th[4]",
    });

    expect(parseTableXPath("/html[1]/body[1]/table[1]/tbody[2]/tr[7]/td[3]/p[2]")).toEqual({
      tableXPath: "/html[1]/body[1]/table[1]",
      section: "tbody",
      sectionIndex: 2,
      rowXPath: "/html[1]/body[1]/table[1]/tbody[2]/tr[7]",
      rowIndex: 7,
      cellTag: "td",
      cellIndex: 3,
      cellXPath: "/html[1]/body[1]/table[1]/tbody[2]/tr[7]/td[3]",
    });

    expect(parseTableXPath("/html/body/table[2]/tr[1]/th[2]")).toEqual({
      tableXPath: "/html/body/table[2]",
      section: "direct",
      sectionIndex: 1,
      rowXPath: "/html/body/table[2]/tr[1]",
      rowIndex: 1,
      cellTag: "th",
      cellIndex: 2,
      cellXPath: "/html/body/table[2]/tr[1]/th[2]",
    });

    // Nested table picks the innermost data table
    expect(
      parseTableXPath("/html[1]/body[1]/table[1]/tbody[1]/tr[1]/td[1]/table[1]/tbody[1]/tr[2]/td[3]"),
    ).toEqual({
      tableXPath: "/html[1]/body[1]/table[1]/tbody[1]/tr[1]/td[1]/table[1]",
      section: "tbody",
      sectionIndex: 1,
      rowXPath: "/html[1]/body[1]/table[1]/tbody[1]/tr[1]/td[1]/table[1]/tbody[1]/tr[2]",
      rowIndex: 2,
      cellTag: "td",
      cellIndex: 3,
      cellXPath: "/html[1]/body[1]/table[1]/tbody[1]/tr[1]/td[1]/table[1]/tbody[1]/tr[2]/td[3]",
    });
  });

  it("reconstructs a 9-column wide table with omitted rows, defaults to record cards, and renders both modes + lightbox", () => {
    expect(WIDE_TABLE_CARD_COLUMN_THRESHOLD).toBe(5);

    const headerTitles = [
      "序号",
      "脉络",
      "本地 PDF 文件与相对路径",
      "作者与年份",
      "期刊与 DOI",
      "合法 OA 来源",
      "页数",
      "大小 (KB)",
      "全文精读核心定量要点",
    ];

    const blocks: SourceBlock[] = [
      makeBlock({
        id: "p_intro",
        blockIndex: 0,
        xpath: "/html[1]/body[1]/p[1]",
        textQuote: "下表汇总了已下载的公开获取全文台账。",
      }),
      ...headerTitles.map((title, idx) =>
        makeBlock({
          id: `th_${idx + 1}`,
          blockIndex: idx + 1,
          xpath: `/html[1]/body[1]/table[1]/thead[1]/tr[1]/th[${idx + 1}]`,
          textQuote: title,
        }),
      ),
      // Simulate backend prepending thead for row 8 (tbody/tr[8]), omitting rows 1..7,
      // with empty cell at col 6 (td[6] omitted)
      makeBlock({
        id: "r8_c1",
        blockIndex: 80,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[1]",
        textQuote: "8",
      }),
      makeBlock({
        id: "r8_c2",
        blockIndex: 81,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[2]",
        textQuote: "脉络一",
      }),
      makeBlock({
        id: "r8_c3",
        blockIndex: 82,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[3]",
        textQuote: "Bang_2017_ExpectationCriterion.pdf",
      }),
      makeBlock({
        id: "r8_c4",
        blockIndex: 83,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[4]",
        textQuote: "Bang & Rahnev (2017)",
      }),
      makeBlock({
        id: "r8_c5",
        blockIndex: 84,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[5]",
        textQuote: "Sci.Rep.10.1038/s41598-017-16885-2",
      }),
      // td[6] intentionally omitted to test empty cell gap
      makeBlock({
        id: "r8_c7",
        blockIndex: 86,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[7]",
        textQuote: "12",
      }),
      makeBlock({
        id: "r8_c8",
        blockIndex: 87,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[8]",
        textQuote: "2,465",
      }),
      makeBlock({
        id: "r8_c9_s0",
        blockIndex: 88,
        sentenceIndex: 0,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[9]",
        textQuote: "$N = 30$，480 试次序列 Gabor 辨别。",
      }),
      makeBlock({
        id: "r8_c9_s1",
        blockIndex: 88,
        sentenceIndex: 1,
        xpath: "/html[1]/body[1]/table[1]/tbody[1]/tr[8]/td[9]",
        textQuote: "后置线索标准偏移显著大于前置。",
      }),
      makeBlock({
        id: "p_after",
        blockIndex: 89,
        xpath: "/html[1]/body[1]/p[2]",
        textQuote: "以上为文献索引摘要。",
      }),
    ];

    const segments = groupPeekSegments(blocks, "r8_c4");
    expect(segments).toHaveLength(3);
    expect(segments[0].kind).toBe("paragraph");
    expect(segments[1].kind).toBe("table");
    expect(segments[2].kind).toBe("paragraph");

    const table = segments[1] as PeekTableSegment;
    expect(table.columnCount).toBe(9);
    expect(table.hasRealHeaders).toBe(true);
    expect(table.defaultMode).toBe("cards");
    expect(table.containsTarget).toBe(true);
    expect(table.headers).toEqual(headerTitles);
    expect(table.bodyRows).toHaveLength(1);
    expect(table.bodyRows[0].omittedRowsBefore).toBe(7);
    expect(table.bodyRows[0].displayRowNumber).toBe(8);
    expect(table.bodyRows[0].containsTarget).toBe(true);
    expect(table.bodyRows[0].cells[5]).toBeNull(); // td[6] empty gap preserved
    expect(table.bodyRows[0].cells[3]?.containsTarget).toBe(true);
    expect(table.bodyRows[0].cells[8]?.paragraphs[0]).toHaveLength(2);
    expect(table.columnWidthTiers[0]).toBe("narrow");
    expect(table.columnWidthTiers[8]).toBe("wide");
    expect(table.afterFigureKeys).toContain("0:88");

    const highlightRef = { current: null as HTMLElement | null };
    const plainQuote = (q: string) => q;

    const cardsHtml = renderToStaticMarkup(
      <PeekTableBlock
        table={table}
        targetBlockId="r8_c4"
        highlightRef={highlightRef}
        viewMode="cards"
        onChangeViewMode={() => {}}
        onExpand={() => {}}
        renderQuote={plainQuote}
      />,
    );
    expect(cardsHtml).toContain("表格 · 9 列");
    expect(cardsHtml).toContain("已省略前 7 行");
    expect(cardsHtml).toContain("第 8 行");
    expect(cardsHtml).toContain("命中引用");
    expect(cardsHtml).toContain("peek-record-card is-hit-card");
    expect(cardsHtml).toContain("peek-record-row is-hit-field");
    expect(cardsHtml).toContain('<mark class="cite-highlight">Bang &amp; Rahnev (2017)</mark>');
    expect(cardsHtml).toContain("peek-cell-empty");
    expect(cardsHtml).toContain('aria-label="放大查看表格"');

    const tableHtml = renderToStaticMarkup(
      <PeekTableBlock
        table={table}
        targetBlockId="r8_c4"
        highlightRef={highlightRef}
        viewMode="table"
        onChangeViewMode={() => {}}
        onExpand={() => {}}
        renderQuote={plainQuote}
      />,
    );
    expect(tableHtml).toContain('class="peek-table is-wide"');
    expect(tableHtml).toContain("<thead>");
    expect(tableHtml).toContain("peek-table-omitted-row");
    expect(tableHtml).toMatch(/colspan="9"/i);
    expect(tableHtml).toContain('class="is-hit-row"');
    expect(tableHtml).toContain("is-hit-cell");
    expect(tableHtml).toContain('<mark class="cite-highlight">Bang &amp; Rahnev (2017)</mark>');

    const lightboxHtml = renderToStaticMarkup(
      <PeekTableLightbox
        table={table}
        chapterTitle="二、公开获取全文 (OA) 下载台账"
        targetBlockId="r8_c4"
        fontSize={16}
        fontFamily="var(--folio-font-serif)"
        renderQuote={plainQuote}
        onOpenFullEpub={() => {}}
        onClose={() => {}}
      />,
    );
    expect(lightboxHtml).toContain("peek-table-lightbox-mask");
    expect(lightboxHtml).toContain("原文表格 · 二、公开获取全文 (OA) 下载台账");
    expect(lightboxHtml).toContain("9 列 · 1 行");
    expect(lightboxHtml).toContain("展开完整原文");
    expect(lightboxHtml).toContain('<mark class="cite-highlight">Bang &amp; Rahnev (2017)</mark>');
  });

  it("defaults <= 4 column tables, headerless row-header tables, and header-targeted wide tables to table view", () => {
    // 1. Narrow 3-column table with direct all-<th> header row
    const narrowBlocks: SourceBlock[] = [
      makeBlock({ id: "n_h1", blockIndex: 1, xpath: "/html[1]/body[1]/table[1]/tr[1]/th[1]", textQuote: "变量" }),
      makeBlock({ id: "n_h2", blockIndex: 2, xpath: "/html[1]/body[1]/table[1]/tr[1]/th[2]", textQuote: "前置线索" }),
      makeBlock({ id: "n_h3", blockIndex: 3, xpath: "/html[1]/body[1]/table[1]/tr[1]/th[3]", textQuote: "后置线索" }),
      makeBlock({ id: "n_b1", blockIndex: 4, xpath: "/html[1]/body[1]/table[1]/tr[2]/td[1]/p[1]", textQuote: "标准偏移" }),
      makeBlock({ id: "n_b1_p2", blockIndex: 5, xpath: "/html[1]/body[1]/table[1]/tr[2]/td[1]/p[2]", textQuote: "(Δc)" }),
      makeBlock({ id: "n_b2", blockIndex: 6, xpath: "/html[1]/body[1]/table[1]/tr[2]/td[2]", textQuote: "0.46" }),
      makeBlock({ id: "n_b3", blockIndex: 7, xpath: "/html[1]/body[1]/table[1]/tr[2]/td[3]", textQuote: "0.82" }),
    ];
    const [narrowSeg] = groupPeekSegments(narrowBlocks, "n_b3");
    expect(narrowSeg.kind).toBe("table");
    const narrowTable = narrowSeg as PeekTableSegment;
    expect(narrowTable.columnCount).toBe(3);
    expect(narrowTable.hasRealHeaders).toBe(true);
    expect(narrowTable.defaultMode).toBe("table");
    // Multi-paragraph cell grouped into a single cell with 2 paragraphs
    expect(narrowTable.bodyRows[0].cells[0]?.paragraphs).toHaveLength(2);

    // 2. Mixed <th> + <td> row-header table without column headers preserves order & empty gaps
    const rowHeaderBlocks: SourceBlock[] = [
      makeBlock({ id: "rh1_h", blockIndex: 1, xpath: "/html[1]/body[1]/table[1]/tr[1]/th[1]", textQuote: "均值" }),
      makeBlock({ id: "rh1_d1", blockIndex: 2, xpath: "/html[1]/body[1]/table[1]/tr[1]/td[1]", textQuote: "10" }),
      makeBlock({ id: "rh1_d3", blockIndex: 3, xpath: "/html[1]/body[1]/table[1]/tr[1]/td[3]", textQuote: "30" }),
    ];
    const [rhSeg] = groupPeekSegments(rowHeaderBlocks, "rh1_d3");
    const rhTable = rhSeg as PeekTableSegment;
    expect(rhTable.hasRealHeaders).toBe(false);
    expect(rhTable.defaultMode).toBe("table");
    expect(rhTable.columnCount).toBe(4);
    expect(rhTable.bodyRows[0].cells[0]?.cellTag).toBe("th");
    expect(rhTable.bodyRows[0].cells[1]?.cellTag).toBe("td");
    expect(rhTable.bodyRows[0].cells[2]).toBeNull();
    expect(rhTable.bodyRows[0].cells[3]?.containsTarget).toBe(true);

    // 3. Wide 5-column table where the target citation is inside <thead> defaults to table view
    const headerTargetBlocks: SourceBlock[] = [
      ...[1, 2, 3, 4, 5].map((c) =>
        makeBlock({
          id: `wh_${c}`,
          blockIndex: c,
          xpath: `/html[1]/body[1]/table[1]/thead[1]/tr[1]/th[${c}]`,
          textQuote: `列${c}`,
        }),
      ),
      ...[1, 2, 3, 4, 5].map((c) =>
        makeBlock({
          id: `wb_${c}`,
          blockIndex: 10 + c,
          xpath: `/html[1]/body[1]/table[1]/tbody[1]/tr[1]/td[${c}]`,
          textQuote: `值${c}`,
        }),
      ),
    ];
    const [whSeg] = groupPeekSegments(headerTargetBlocks, "wh_3");
    const whTable = whSeg as PeekTableSegment;
    expect(whTable.columnCount).toBe(5);
    expect(whTable.defaultMode).toBe("table");
  });

  it("horizontally centers target cell inside overflowing table scroll container", () => {
    const scroller = {
      scrollLeft: 0,
      clientWidth: 420,
      scrollWidth: 1200,
      getBoundingClientRect: () => ({ left: 50, width: 420 }),
    } as unknown as HTMLElement;
    const mark = {
      getBoundingClientRect: () => ({ left: 650, width: 120 }),
    } as unknown as HTMLElement;

    centerElementHorizontallyInScrollContainer(scroller, mark);
    // targetOffsetLeft = 600, centered = 600 - (420 - 120)/2 = 450
    expect(scroller.scrollLeft).toBe(450);

    // Near left edge clamps to 0
    scroller.scrollLeft = 100;
    const leftMark = {
      getBoundingClientRect: () => ({ left: 20, width: 80 }),
    } as unknown as HTMLElement;
    centerElementHorizontallyInScrollContainer(scroller, leftMark);
    expect(scroller.scrollLeft).toBe(0);
  });

  it("merges consecutive highlighted sentences into one seamless mark run and highlights multi-cell table spans", () => {
    const paraBlocks: SourceBlock[] = [
      makeBlock({ id: "s0", blockIndex: 1, sentenceIndex: 0, xpath: "/html[1]/body[1]/p[1]", textQuote: "前句。" }),
      makeBlock({ id: "s1", blockIndex: 1, sentenceIndex: 1, xpath: "/html[1]/body[1]/p[1]", textQuote: "命中一。" }),
      makeBlock({ id: "s2", blockIndex: 1, sentenceIndex: 2, xpath: "/html[1]/body[1]/p[1]", textQuote: "命中二。" }),
      makeBlock({ id: "s3", blockIndex: 1, sentenceIndex: 3, xpath: "/html[1]/body[1]/p[1]", textQuote: "后句。" }),
    ];
    const runs = splitHighlightRuns(paraBlocks, new Set(["s1", "s2"]));
    expect(runs).toHaveLength(3);
    expect(runs[0].highlighted).toBe(false);
    expect(runs[1].highlighted).toBe(true);
    expect(runs[1].blocks.map((b) => b.id)).toEqual(["s1", "s2"]);
    expect(runs[2].highlighted).toBe(false);

    const tblBlocks: SourceBlock[] = [
      makeBlock({ id: "t_h1", blockIndex: 1, xpath: "/html[1]/body[1]/table[1]/tr[1]/th[1]", textQuote: "指标" }),
      makeBlock({ id: "t_h2", blockIndex: 2, xpath: "/html[1]/body[1]/table[1]/tr[1]/th[2]", textQuote: "结论" }),
      makeBlock({ id: "t_r1_c1", blockIndex: 3, xpath: "/html[1]/body[1]/table[1]/tr[2]/td[1]", textQuote: "敏感度" }),
      makeBlock({ id: "t_r1_c2a", blockIndex: 4, sentenceIndex: 0, xpath: "/html[1]/body[1]/table[1]/tr[2]/td[2]", textQuote: "第一句。" }),
      makeBlock({ id: "t_r1_c2b", blockIndex: 4, sentenceIndex: 1, xpath: "/html[1]/body[1]/table[1]/tr[2]/td[2]", textQuote: "第二句。" }),
    ];
    const targetIds = new Set(["t_r1_c1", "t_r1_c2a", "t_r1_c2b"]);
    const [seg] = groupPeekSegments(tblBlocks, targetIds);
    expect(seg.kind).toBe("table");
    const tbl = seg as PeekTableSegment;
    expect(tbl.bodyRows[0].cells[0]?.containsTarget).toBe(true);
    expect(tbl.bodyRows[0].cells[1]?.containsTarget).toBe(true);

    const html = renderToStaticMarkup(
      <PeekTableBlock
        table={tbl}
        targetBlockIds={targetIds}
        highlightRef={{ current: null }}
        viewMode="table"
        onChangeViewMode={() => {}}
        onExpand={() => {}}
        renderQuote={(q) => q}
      />,
    );
    expect(html).toContain('<mark class="cite-highlight">敏感度</mark>');
    expect(html).toContain('<mark class="cite-highlight">第一句。第二句。</mark>');
  });
});
