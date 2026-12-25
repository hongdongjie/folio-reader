import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  buildAssistantAnchoredText,
  groupContiguousSourceIds,
  MarkdownWithCitations,
  splitBodyWithCitations,
  splitTextWithCitationGlue,
  type SourceOrderMap,
} from "./citations";
import { centerHighlightedSpanInScrollContainer } from "@/modules/epubReader/CitationPeekDrawer";

describe("inline citation anchoring and cite-glue punctuation rules", () => {
  it("glues preceding character, citation badge, and trailing Chinese period (。) when after includes 。", () => {
    const body = "当利率逼近零下限时，常规降息失效。政策必须转向货币化以对冲通缩；否则债务率攀升，市场承压。";
    const { segments } = splitBodyWithCitations(body, [
      { after: "常规降息失效。", sourceIds: ["src_1"] },
      { after: "对冲通缩；", sourceIds: ["src_2"] },
      { after: "债务率攀升，", sourceIds: ["src_3"] },
    ]);

    const glueSegments = segments.filter((s) => s.type === "glue");
    expect(glueSegments).toHaveLength(3);
    expect(glueSegments[0]).toEqual({
      type: "glue",
      leadChar: "效",
      badges: [{ num: 1, sourceId: "src_1" }],
      trailingPunct: "。",
    });
    expect(glueSegments[1]).toEqual({
      type: "glue",
      leadChar: "缩",
      badges: [{ num: 2, sourceId: "src_2" }],
      trailingPunct: "；",
    });
    expect(glueSegments[2]).toEqual({
      type: "glue",
      leadChar: "升",
      badges: [{ num: 3, sourceId: "src_3" }],
      trailingPunct: "，",
    });
  });

  it("glues trailing Chinese/English punctuation when after ends before punctuation", () => {
    const body = "经济转入去杠杆阶段。See also debt deflation.";
    const { segments } = splitBodyWithCitations(body, [
      { after: "去杠杆阶段", sourceIds: ["src_zh"] },
      { after: "debt deflation", sourceIds: ["src_en"] },
    ]);

    const glues = segments.filter((s) => s.type === "glue");
    expect(glues).toHaveLength(2);
    expect(glues[0]).toMatchObject({
      leadChar: "段",
      badges: [{ num: 1, sourceId: "src_zh" }],
      trailingPunct: "。",
    });
    expect(glues[1]).toMatchObject({
      leadChar: "n",
      badges: [{ num: 2, sourceId: "src_en" }],
      trailingPunct: ".",
    });
  });

  it("renders span.cite-glue with white-space:nowrap so 。 never orphans at line start", () => {
    const html = renderToStaticMarkup(
      <MarkdownWithCitations
        body="经济转入去杠杆阶段。政策工具包含四类；核心在于平衡，避免通缩螺旋。"
        citations={[
          { after: "经济转入去杠杆阶段。", sourceIds: ["src_a"] },
          { after: "包含四类；", sourceIds: ["src_b"] },
          { after: "核心在于平衡，", sourceIds: ["src_c"] },
        ]}
        onCiteClick={() => {}}
      />,
    );

    expect(html).toContain(
      '<span class="cite-glue" style="white-space:nowrap">段<button type="button" class="cite-btn folio-tabular" data-source-id="src_a" title="查看原文引用 [1]" aria-label="查看原文引用 1">1</button>。</span>',
    );
    expect(html).toContain(
      '<span class="cite-glue" style="white-space:nowrap">类<button type="button" class="cite-btn folio-tabular" data-source-id="src_b" title="查看原文引用 [2]" aria-label="查看原文引用 2">2</button>；</span>',
    );
    expect(html).toContain(
      '<span class="cite-glue" style="white-space:nowrap">衡<button type="button" class="cite-btn folio-tabular" data-source-id="src_c" title="查看原文引用 [3]" aria-label="查看原文引用 3">3</button>，</span>',
    );
  });

  it("reuses badge numbers for identical sourceIds and handles multi-source citations", () => {
    const body = "第一句成立。第二句补充。";
    const { segments } = splitBodyWithCitations(body, [
      { after: "第一句成立。", sourceIds: ["src_1", "src_2"] },
      { after: "第二句补充。", sourceIds: ["src_1"] },
    ]);

    const glues = segments.filter((s) => s.type === "glue");
    expect(glues[0]).toMatchObject({
      leadChar: "立",
      badges: [
        { num: 1, sourceId: "src_1" },
        { num: 2, sourceId: "src_2" },
      ],
      trailingPunct: "。",
    });
    expect(glues[1]).toMatchObject({
      leadChar: "充",
      badges: [{ num: 1, sourceId: "src_1" }],
      trailingPunct: "。",
    });
  });

  it("glues AI assistant [1] citations with trailing Chinese punctuation", () => {
    const content = "2008 年政策端迅速启动资产购买，对冲了通缩缺口[1]；而 1930 年代长期紧缩使债务率恶化[2]。";
    const { anchoredText, anchors, uncitedBadges } = buildAssistantAnchoredText(content, [
      "src_2008",
      "src_1930",
    ]);
    expect(uncitedBadges).toHaveLength(0);
    const segments = splitTextWithCitationGlue(anchoredText, anchors);
    const glues = segments.filter((s) => s.type === "glue");
    expect(glues).toEqual([
      {
        type: "glue",
        leadChar: "口",
        badges: [{ num: 1, sourceId: "src_2008" }],
        trailingPunct: "；",
      },
      {
        type: "glue",
        leadChar: "化",
        badges: [{ num: 2, sourceId: "src_1930" }],
        trailingPunct: "。",
      },
    ]);
  });

  it("strips unsafe javascript: links when rendering Markdown", () => {
    const html = renderToStaticMarkup(
      <MarkdownWithCitations
        body="请点击 [危险链接](javascript:alert(1)) 以及 **安全重点**。"
        citations={[]}
        onCiteClick={() => {}}
      />,
    );
    expect(html).not.toContain("javascript:");
    expect(html).toContain("<strong>安全重点</strong>");
  });

  it("renders interleaved folio-epub:// figures between paragraphs and blocks external images", () => {
    const body = [
      "存量用方框表示，流量用带箭头水管表示。",
      "",
      "![图 1 存量与流量](folio-epub://OEBPS/images/fig1.png)",
      "",
      "云朵图案概略代表流量的来源与去处。",
      "",
      "![图 2 云朵边界](folio-epub://OEBPS/images/fig2.png)",
      "",
      "![外部图不应加载](https://evil.example.com/track.png)",
    ].join("\n");

    const html = renderToStaticMarkup(
      <MarkdownWithCitations
        body={body}
        bookId="book_sys"
        citations={[
          { after: "带箭头水管表示。", sourceIds: ["src_1"] },
          { after: "来源与去处。", sourceIds: ["src_2"] },
        ]}
        onCiteClick={() => {}}
      />,
    );

    const p1Idx = html.indexOf("存量用方框表示");
    const fig1Idx = html.indexOf('data-epub-zip-path="OEBPS/images/fig1.png"');
    const p2Idx = html.indexOf("云朵图案概略代表");
    const fig2Idx = html.indexOf('data-epub-zip-path="OEBPS/images/fig2.png"');
    expect(p1Idx).toBeGreaterThan(-1);
    expect(fig1Idx).toBeGreaterThan(p1Idx);
    expect(p2Idx).toBeGreaterThan(fig1Idx);
    expect(fig2Idx).toBeGreaterThan(p2Idx);
    expect(html).toContain('data-source-id="src_1"');
    expect(html).toContain('data-source-id="src_2"');
    expect(html).not.toContain("evil.example.com");
  });

  it("renders inline and display LaTeX math with KaTeX while preserving cite-glue punctuation and currency", () => {
    const body = [
      "爱因斯坦质能方程为 $E = mc^2$，预算约 $50 美元。",
      "",
      "$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$",
      "",
      "| 变量 | 含义 |",
      "| :--- | :--- |",
      "| $a_1$ | 首项 |",
    ].join("\n");

    const html = renderToStaticMarkup(
      <MarkdownWithCitations
        body={body}
        citations={[{ after: "质能方程为 $E = mc^2$，", sourceIds: ["src_math"] }]}
        onCiteClick={() => {}}
      />,
    );

    expect(html).toContain('class="folio-math-inline"');
    expect(html).toContain('class="folio-math-display"');
    expect(html).toContain("katex");
    // Formula immediately preceding citation badge stays glued with badge and trailing comma
    expect(html).toContain('class="cite-glue"');
    expect(html).toContain('data-source-id="src_math"');
    expect(html).toContain("，</span>");
    // Unpaired currency `$50` remains untouched plain text
    expect(html).toContain("$50 美元");
    // GFM table with subscript math inside cell renders cleanly without mangling `_` to `<em>`
    expect(html).toContain('class="folio-md-table"');
    expect(html).not.toContain("<em>1</em>");
  });

  it("renders nested lists, loose multi-paragraph items, ordered start numbers, blockquotes, and task lists", () => {
    const body = [
      "信息流通过信号影响决策：",
      "",
      "- 学生通过非正式渠道选课。",
      "  - 口碑信息",
      "  - **历史给分**",
      "- 政府参考污染数据。",
      "",
      "  补充说明段落。",
      "",
      "  > 引用说明",
      "",
      "3. 第三步执行",
      "4. 第四步复盘",
      "",
      "- [x] 已完成核查",
      "- [ ] 待补充案例",
    ].join("\n");

    const html = renderToStaticMarkup(
      <MarkdownWithCitations
        body={body}
        citations={[{ after: "非正式渠道选课。", sourceIds: ["src_li"] }]}
        onCiteClick={() => {}}
      />,
    );

    // Nested unordered list renders as real nested <ul><li> instead of raw markdown text
    expect(html).toContain("<ul><li>口碑信息</li><li><strong>历史给分</strong></li></ul>");
    expect(html).not.toContain("- 口碑信息");
    // Multi-paragraph item and nested blockquote preserve block structure
    expect(html).toContain("<p>补充说明段落。</p>");
    expect(html).toContain("<blockquote><p>引用说明</p></blockquote>");
    // Inline citation inside list item stays glued to trailing period
    expect(html).toContain('data-source-id="src_li"');
    expect(html).toContain("。</span>");
    // Ordered list preserves non-1 starting number
    expect(html).toContain('<ol start="3"><li>第三步执行</li><li>第四步复盘</li></ol>');
    // Task list renders read-only checkboxes with dedicated classes
    expect(html).toContain('<ul class="folio-task-list">');
    expect(html).toContain(
      '<li class="folio-task-item"><input type="checkbox" class="folio-task-checkbox" readOnly="" disabled="" tabindex="-1" aria-label="已完成" checked=""/>已完成核查</li>',
    );
    expect(html).toContain(
      '<li class="folio-task-item"><input type="checkbox" class="folio-task-checkbox" readOnly="" disabled="" tabindex="-1" aria-label="未完成"/>待补充案例</li>',
    );
  });

  it("merges contiguous same-paragraph and cross-paragraph citations into a single link while keeping gaps separate", () => {
    const sourceOrder: SourceOrderMap = {
      s1: { chapterId: "ch1", orderIndex: 0 },
      s2: { chapterId: "ch1", orderIndex: 1 },
      s3: { chapterId: "ch1", orderIndex: 2 },
      s4: { chapterId: "ch1", orderIndex: 3 },
      s5: { chapterId: "ch1", orderIndex: 4 },
      s6: { chapterId: "ch1", orderIndex: 5 },
      s7: { chapterId: "ch1", orderIndex: 6 },
      s8: { chapterId: "ch1", orderIndex: 7 },
      s9: { chapterId: "ch1", orderIndex: 8 },
      s10: { chapterId: "ch1", orderIndex: 9 },
      s20: { chapterId: "ch1", orderIndex: 19 },
      s21: { chapterId: "ch1", orderIndex: 20 },
      other_ch: { chapterId: "ch2", orderIndex: 10 },
    };

    // Out-of-order contiguous span + separate contiguous span + different chapter never merges across chapters
    expect(groupContiguousSourceIds(["s3", "s1", "s2", "s21", "s20", "other_ch"], sourceOrder)).toEqual([
      ["s1", "s2", "s3"],
      ["s20", "s21"],
      ["other_ch"],
    ]);

    const body =
      "第一段浓缩了前五句连续原文。第二段浓缩了后五句连续原文。第三段跨两处原文并复用了前五句。";
    const { segments } = splitBodyWithCitations(
      body,
      [
        { after: "前五句连续原文。", sourceIds: ["s1", "s2", "s3", "s4", "s5"] },
        { after: "后五句连续原文。", sourceIds: ["s6", "s7", "s8", "s9", "s10"] },
        { after: "并复用了前五句。", sourceIds: ["s5", "s1", "s2", "s3", "s4", "s20", "s21"] },
      ],
      sourceOrder,
    );

    const glues = segments.filter((s) => s.type === "glue");
    expect(glues).toHaveLength(3);
    expect(glues[0].badges).toEqual([
      { num: 1, sourceId: "s1", sourceIds: ["s1", "s2", "s3", "s4", "s5"] },
    ]);
    expect(glues[1].badges).toEqual([
      { num: 2, sourceId: "s6", sourceIds: ["s6", "s7", "s8", "s9", "s10"] },
    ]);
    expect(glues[2].badges).toEqual([
      { num: 1, sourceId: "s1", sourceIds: ["s1", "s2", "s3", "s4", "s5"] },
      { num: 3, sourceId: "s20", sourceIds: ["s20", "s21"] },
    ]);

    const html = renderToStaticMarkup(
      <MarkdownWithCitations
        body="从而将地方素材转化为打动全球观众的故事。"
        citations={[
          { after: "打动全球观众的故事。", sourceIds: ["s6", "s7", "s8", "s9", "s10"] },
        ]}
        sourceOrder={sourceOrder}
        onCiteClick={() => {}}
      />,
    );

    expect(html).toContain(
      '<span class="cite-glue" style="white-space:nowrap">事<button type="button" class="cite-btn folio-tabular" data-source-id="s6" data-source-ids="s6,s7,s8,s9,s10" title="查看原文引用 [1]（连续 5 句）" aria-label="查看原文引用 1，共 5 句连续原文">1</button>。</span>',
    );
  });

  it("merges same-block canonical sourceIds even without sourceOrder while never guessing across paragraphs", () => {
    const sameBlock = [
      "src_a1b2c3d4_0_5_2_3333333333",
      "src_a1b2c3d4_0_5_0_1111111111",
      "src_a1b2c3d4_0_5_1_2222222222",
    ];
    expect(groupContiguousSourceIds(sameBlock)).toEqual([
      [
        "src_a1b2c3d4_0_5_0_1111111111",
        "src_a1b2c3d4_0_5_1_2222222222",
        "src_a1b2c3d4_0_5_2_3333333333",
      ],
    ]);

    const crossBlockWithoutOrder = [
      "src_a1b2c3d4_0_5_0_1111111111",
      "src_a1b2c3d4_0_6_0_2222222222",
    ];
    expect(groupContiguousSourceIds(crossBlockWithoutOrder)).toEqual([
      ["src_a1b2c3d4_0_5_0_1111111111"],
      ["src_a1b2c3d4_0_6_0_2222222222"],
    ]);
  });

  it("merges adjacent contiguous AI assistant citations [1, 2, 3] and [4][5] into single links", () => {
    const sourceOrder: SourceOrderMap = {
      a1: { chapterId: "ch1", orderIndex: 10 },
      a2: { chapterId: "ch1", orderIndex: 11 },
      a3: { chapterId: "ch1", orderIndex: 12 },
      b1: { chapterId: "ch1", orderIndex: 30 },
      b2: { chapterId: "ch1", orderIndex: 31 },
    };
    const { anchoredText, anchors, uncitedBadges } = buildAssistantAnchoredText(
      "第一处结论[1, 2, 3]；第二处结论[4][5]。",
      ["a1", "a2", "a3", "b1", "b2"],
      sourceOrder,
    );
    expect(uncitedBadges).toHaveLength(0);
    const glues = splitTextWithCitationGlue(anchoredText, anchors).filter((s) => s.type === "glue");
    expect(glues).toHaveLength(2);
    expect(glues[0].badges).toEqual([{ num: 1, sourceId: "a1", sourceIds: ["a1", "a2", "a3"] }]);
    expect(glues[1].badges).toEqual([{ num: 2, sourceId: "b1", sourceIds: ["b1", "b2"] }]);
  });

  it("centers compact multi-paragraph highlight spans and aligns tall spans to the upper reading zone", () => {
    const container = {
      scrollTop: 100,
      clientHeight: 500,
      scrollHeight: 2000,
      getBoundingClientRect: () => ({ top: 50 }),
    } as unknown as HTMLElement;

    // Compact 2-paragraph span (total height 160px <= 500 * 0.78 = 390px) -> centered
    const p1 = { getBoundingClientRect: () => ({ top: 450, bottom: 520 }) } as unknown as HTMLElement;
    const p2 = { getBoundingClientRect: () => ({ top: 540, bottom: 610 }) } as unknown as HTMLElement;
    centerHighlightedSpanInScrollContainer(container, [p1, p2]);
    // spanOffsetTop = (450 - 50) + 100 = 500, spanHeight = 160 -> 500 - (500 - 160)/2 = 330
    expect(container.scrollTop).toBe(330);

    // Tall 5-paragraph span (total height 600px > 390px) -> top aligned at 18% from viewport top
    container.scrollTop = 100;
    const tallStart = { getBoundingClientRect: () => ({ top: 450, bottom: 600 }) } as unknown as HTMLElement;
    const tallEnd = { getBoundingClientRect: () => ({ top: 900, bottom: 1050 }) } as unknown as HTMLElement;
    centerHighlightedSpanInScrollContainer(container, [tallStart, tallEnd]);
    // spanOffsetTop = 500 -> 500 - 500 * 0.18 = 410
    expect(container.scrollTop).toBe(410);
  });
});
