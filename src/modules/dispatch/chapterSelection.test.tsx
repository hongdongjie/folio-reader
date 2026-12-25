import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Chapter } from "@/contracts/domain";
import { ChapterSelector } from "./ChapterSelector";
import {
  applyRangeSelection,
  applySelectionToIds,
  areIdListsEqual,
  buildChapterTree,
  buildDefaultCollapsedIds,
  getAuxiliaryChapterIds,
  getDefaultUnsummarizedChapterIds,
  getNodeSelectionStats,
  getVisibleTreeNodes,
  inferTitleHierarchyRank,
  invertSelection,
  isAuxiliaryChapter,
  isAuxiliaryChapterTitle,
  pushSelectionHistory,
  resolveRowActionIds,
  summarizeSelection,
} from "./chapterSelection";

function makeChapter(
  id: string,
  title: string,
  depth = 0,
  blockCount = 20,
  summarized = false,
  spineIndex = 0,
): Chapter {
  return {
    id,
    bookId: "book-1",
    spineIndex,
    spineHref: `${id}.xhtml`,
    title,
    depth,
    fromToc: true,
    blockCount,
    summarized,
  };
}

describe("chapterSelection tree building and hierarchy inference", () => {
  it("builds a normalized parent-child tree from native Chapter.depth even with skipped depths", () => {
    const chapters = [
      makeChapter("front", "扉页", 0, 2),
      makeChapter("p1", "第一部分 研究", 0, 5),
      makeChapter("c1", "第1章 思想的足迹", 2, 12), // skipped depth 1 -> normalized to level 1
      makeChapter("s1_1", "1.1 研究是什么？", 3, 30),
      makeChapter("s1_2", "1.2 为什么要写出来？", 3, 25),
      makeChapter("c2", "第2章 与读者建立联系", 2, 15),
    ];

    const tree = buildChapterTree(chapters);
    expect(tree.hasHierarchy).toBe(true);
    expect(tree.inferredFromTitles).toBe(false);
    expect(tree.rootIds).toEqual(["front", "p1"]);

    const p1 = tree.nodeMap.get("p1")!;
    const c1 = tree.nodeMap.get("c1")!;
    const s1_1 = tree.nodeMap.get("s1_1")!;

    expect(p1.level).toBe(0);
    expect(p1.childIds).toEqual(["c1", "c2"]);
    expect(p1.subtreeIds).toEqual(["p1", "c1", "s1_1", "s1_2", "c2"]);
    expect(p1.subtreeBlockCount).toBe(5 + 12 + 30 + 25 + 15);

    expect(c1.level).toBe(1);
    expect(c1.parentId).toBe("p1");
    expect(c1.subtreeIds).toEqual(["c1", "s1_1", "s1_2"]);

    expect(s1_1.level).toBe(2);
    expect(s1_1.parentId).toBe("c1");
    expect(s1_1.hasChildren).toBe(false);
  });

  it("infers hierarchy conservatively from Chinese/decimal chapter numbering when all depths are 0", () => {
    const chapters = [
      makeChapter("cover", "扉页", 0, 1),
      makeChapter("copyright", "版权页", 0, 3),
      makeChapter("p1", "第一部分 研究、研究人员、读者", 0, 4),
      makeChapter("c1", "第1章 思想的足迹", 0, 10),
      makeChapter("s1_1", "1.1 研究是什么？", 0, 22),
      makeChapter("s1_2", "1.2 为什么要写出来？", 0, 18),
      makeChapter("s1_2_1", "1.2.1 写是为了记忆", 0, 14),
      makeChapter("s1_2_2", "1.2.2 写是为了理解", 0, 16),
      makeChapter("c2", "第2章 与读者建立联系", 0, 12),
      makeChapter("s2_1", "2.1 与读者对话", 0, 20),
      makeChapter("appendix", "参考文献", 0, 50),
    ];

    expect(inferTitleHierarchyRank("第一部分 研究")).toBe(0);
    expect(inferTitleHierarchyRank("第1章 思想的足迹")).toBe(1);
    expect(inferTitleHierarchyRank("1.2 为什么要写出来？")).toBe(2);
    expect(inferTitleHierarchyRank("1.2.1 写是为了记忆")).toBe(3);
    expect(inferTitleHierarchyRank("参考文献")).toBeNull();

    const tree = buildChapterTree(chapters);
    expect(tree.hasHierarchy).toBe(true);
    expect(tree.inferredFromTitles).toBe(true);

    // Front matter and trailing back matter stay at root level, never absorbed by prior chapters.
    expect(tree.rootIds).toEqual(["cover", "copyright", "p1", "appendix"]);
    expect(tree.nodeMap.get("c1")?.parentId).toBe("p1");
    expect(tree.nodeMap.get("s1_2_1")?.parentId).toBe("s1_2");
    expect(tree.nodeMap.get("s1_2")?.subtreeIds).toEqual(["s1_2", "s1_2_1", "s1_2_2"]);
    expect(tree.nodeMap.get("c2")?.parentId).toBe("p1");
    expect(tree.nodeMap.get("appendix")?.parentId).toBeNull();
  });

  it("stays flat when chapters have uniform depth and no nested numbering", () => {
    const chapters = [
      makeChapter("a", "1. 债务周期的模板", 0, 100),
      makeChapter("b", "2. 典型通缩性债务周期", 0, 120),
      makeChapter("c", "3. 通胀性衰退与货币危机", 0, 110),
    ];

    const tree = buildChapterTree(chapters);
    expect(tree.hasHierarchy).toBe(false);
    expect(tree.rootIds).toEqual(["a", "b", "c"]);
  });

  it("collapses deeper branches by default for large hierarchical books (> 40 chapters)", () => {
    const chapters: Chapter[] = [];
    for (let p = 1; p <= 2; p += 1) {
      chapters.push(makeChapter(`p${p}`, `第${p}部分`, 0, 5));
      for (let c = 1; c <= 5; c += 1) {
        chapters.push(makeChapter(`p${p}c${c}`, `第${c}章`, 1, 10));
        for (let s = 1; s <= 4; s += 1) {
          chapters.push(makeChapter(`p${p}c${c}s${s}`, `${c}.${s} 小节`, 2, 20));
        }
      }
    }
    expect(chapters.length).toBe(52);

    const tree = buildChapterTree(chapters);
    const collapsed = buildDefaultCollapsedIds(tree);

    // Parts stay expanded; level-1 chapters are collapsed so 52 nodes condense to 12 skeleton rows.
    expect(collapsed.has("p1")).toBe(false);
    expect(collapsed.has("p1c1")).toBe(true);
    expect(collapsed.has("p2c5")).toBe(true);

    const visible = getVisibleTreeNodes(tree, collapsed, "tree");
    expect(visible.length).toBe(12);
  });
});

describe("chapterSelection tri-state, range selection, invert and history", () => {
  const chapters = [
    makeChapter("front", "扉页", 0, 2, false, 0),
    makeChapter("c1", "第1章", 0, 10, false, 1),
    makeChapter("s1_1", "1.1", 1, 20, true, 2),
    makeChapter("s1_2", "1.2", 1, 30, false, 3),
    makeChapter("c2", "第2章", 0, 15, false, 4),
    makeChapter("s2_1", "2.1", 1, 25, false, 5),
    makeChapter("s2_2", "2.2", 1, 35, false, 6),
  ];
  const tree = buildChapterTree(chapters);

  it("computes tri-state check stats and cascading click vs Alt+click targets", () => {
    const c1 = tree.nodeMap.get("c1")!;
    const collapsed = new Set<string>();

    expect(getNodeSelectionStats(c1, new Set(), "tree")).toEqual({
      state: "unchecked",
      selectedCount: 0,
      totalCount: 3,
    });
    expect(getNodeSelectionStats(c1, new Set(["s1_1"]), "tree")).toEqual({
      state: "indeterminate",
      selectedCount: 1,
      totalCount: 3,
    });
    expect(getNodeSelectionStats(c1, new Set(["c1", "s1_1", "s1_2"]), "tree")).toEqual({
      state: "checked",
      selectedCount: 3,
      totalCount: 3,
    });

    // Plain click on tree parent targets full subtree; Alt+click targets only itself.
    expect(resolveRowActionIds(c1, { viewMode: "tree", collapsedIds: collapsed, mode: "click" })).toEqual([
      "c1",
      "s1_1",
      "s1_2",
    ]);
    expect(
      resolveRowActionIds(c1, { viewMode: "tree", collapsedIds: collapsed, mode: "click", altKey: true }),
    ).toEqual(["c1"]);
  });

  it("applies Shift/drag range selection across collapsed subtrees and respects expanded rows", () => {
    // Case 1: c1 and c2 are collapsed -> selecting from c1 to c2 selects both full subtrees.
    const collapsed = new Set(["c1", "c2"]);
    const visibleCollapsed = getVisibleTreeNodes(tree, collapsed, "tree");
    expect(visibleCollapsed.map((n) => n.chapter.id)).toEqual(["front", "c1", "c2"]);

    const selectedBoth = applyRangeSelection({
      visibleNodes: visibleCollapsed,
      anchorId: "c1",
      targetId: "c2",
      targetChecked: true,
      baseSelected: new Set(),
      orderedChapters: chapters,
      viewMode: "tree",
      collapsedIds: collapsed,
    });
    expect(selectedBoth).toEqual(["c1", "s1_1", "s1_2", "c2", "s2_1", "s2_2"]);

    // Case 2: c1 is expanded, c2 is collapsed -> dragging from c1 down to s1_1 selects only c1 and s1_1.
    const partiallyCollapsed = new Set(["c2"]);
    const visiblePartial = getVisibleTreeNodes(tree, partiallyCollapsed, "tree");
    const selectedPartial = applyRangeSelection({
      visibleNodes: visiblePartial,
      anchorId: "c1",
      targetId: "s1_1",
      targetChecked: true,
      baseSelected: new Set(),
      orderedChapters: chapters,
      viewMode: "tree",
      collapsedIds: partiallyCollapsed,
    });
    expect(selectedPartial).toEqual(["c1", "s1_1"]);

    // Case 3: dynamic drag retracting back to c1 restores s1_1 from baseSelected.
    const retracted = applyRangeSelection({
      visibleNodes: visiblePartial,
      anchorId: "c1",
      targetId: "c1",
      targetChecked: true,
      baseSelected: new Set(["front"]),
      orderedChapters: chapters,
      viewMode: "tree",
      collapsedIds: partiallyCollapsed,
    });
    expect(retracted).toEqual(["front", "c1"]);
  });

  it("supports invert, summary stats, ordered normalization, and bounded undo history", () => {
    const initial = applySelectionToIds(new Set(), ["s1_2", "front"], true, chapters);
    // Preserves book order regardless of input order
    expect(initial).toEqual(["front", "s1_2"]);

    const inverted = invertSelection(new Set(initial), chapters);
    expect(inverted).toEqual(["c1", "s1_1", "c2", "s2_1", "s2_2"]);

    const stats = summarizeSelection(new Set(inverted), chapters);
    expect(stats).toEqual({
      selectedCount: 5,
      totalCount: 7,
      totalBlocks: 10 + 20 + 15 + 25 + 35,
      summarizedSelectedCount: 1,
    });

    let history: string[][] = [];
    for (let i = 0; i < 25; i += 1) {
      history = pushSelectionHistory(history, [`id-${i}`], 20);
    }
    expect(history).toHaveLength(20);
    expect(history[0]).toEqual(["id-5"]);
    expect(history[19]).toEqual(["id-24"]);
    expect(areIdListsEqual(["a", "b"], ["a", "b"])).toBe(true);
    expect(areIdListsEqual(["a", "b"], ["b", "a"])).toBe(false);
  });

  it("renders tree controls, indeterminate state, sentence counts, and quick actions cleanly", () => {
    const html = renderToStaticMarkup(
      <ChapterSelector
        bookId="book-1"
        chapters={chapters}
        selectedChapterIds={["s1_1"]}
        loading={false}
        onChangeSelection={() => {}}
        onSelectAllUnsummarized={() => {}}
        onReindexChapters={() => {}}
      />,
    );

    expect(html).toContain("目录树");
    expect(html).toContain("平铺");
    expect(html).toContain("反选");
    expect(html).toContain("清空");
    expect(html).toContain("重新解析目录");
    expect(html).toContain("约 20 句");
    expect(html).toContain('aria-checked="mixed"');
    expect(html).toContain("1/3");
  });
});

describe("chapterSelection default auxiliary front/back matter exclusion", () => {
  it("recognizes all screenshot front/back matter titles and common Chinese/English variants", () => {
    const auxiliaryTitles = [
      // Exact titles from user report
      "推荐语",
      "扉页",
      "版权页",
      "前言",
      "致谢",
      "目录",
      "术语表",
      "译后记",
      // Spaced & decorated Chinese variants
      "推 荐 语",
      "【扉页】",
      "（版权页）",
      "前　言",
      "· 致谢 ·",
      "目 录",
      "术 语 表",
      "译 后 记",
      // Common Chinese front/back matter siblings
      "封面",
      "封底",
      "书名页",
      "版权信息",
      "版权声明",
      "图书在版编目（CIP）数据",
      "出版说明",
      "内容简介",
      "作者简介",
      "译者简介",
      "各界赞誉",
      "各界对《芯片战争》的赞誉",
      "推荐序",
      "推荐序一：时间的玫瑰",
      "中文版序",
      "中文版自序",
      "第二版前言",
      "前言：致中国读者",
      "序言",
      "序一",
      "自序",
      "译者序",
      "鸣谢",
      "详细目录",
      "插图目录",
      "专业术语表",
      "英汉术语对照表",
      "中英术语对照",
      "缩略语表",
      "后记",
      "译者后记",
      "出版后记",
      "参考文献",
      "延伸阅读",
      "注释",
      "各章注释",
      "注释与参考文献",
      "索引",
      "主题索引",
      // English front/back matter
      "Cover",
      "Title Page",
      "Copyright",
      "Copyright © 2025",
      "Praise for This Book",
      "Preface",
      "Preface to the Second Edition",
      "Foreword",
      "Acknowledgments",
      "Acknowledgements",
      "Table of Contents",
      "Contents",
      "Glossary",
      "Glossary of Terms",
      "Translator's Postscript",
      "Afterword",
      "References",
      "Bibliography",
      "Endnotes",
      "Notes and References",
      "Index",
      "Subject Index",
      "About the Author",
    ];

    for (const title of auxiliaryTitles) {
      expect(isAuxiliaryChapterTitle(title), `expected auxiliary: ${title}`).toBe(true);
    }
  });

  it("keeps body chapters and substantive intro/outro/appendix chapters selected by default", () => {
    const bodyTitles = [
      "第1章 思想的足迹",
      "第1章 版权与知识产权",
      "第3章 目录结构与文件系统",
      "2.4 术语标准化",
      "1. 债务周期的模板",
      "Chapter 4: Copyright and Innovation",
      "Part I: Preface to Modern Macroeconomics",
      "引言",
      "引言：为什么写这本书",
      "绪论",
      "导论",
      "结语",
      "尾声",
      "附录 A：数学推导",
      "Introduction",
      "Prologue",
      "Epilogue",
      "Conclusion",
      "Appendix A",
      "Notes on Nursing",
      "Index of Economic Freedom",
      "Copyright Law in Practice",
      "Contents of the Mind",
      "序列模型与注意力机制",
      "后序遍历",
      "前言后语的修辞",
      "目录树的实现",
    ];

    for (const title of bodyTitles) {
      expect(isAuxiliaryChapterTitle(title), `expected body: ${title}`).toBe(false);
    }
  });

  it("excludes auxiliary front/back matter by default while preserving body chapters and never auto-selecting boilerplate", () => {
    const chapters = [
      makeChapter("praise", "推荐语", 0, 17, false, 0),
      makeChapter("title", "扉页", 0, 10, false, 1),
      makeChapter("copy", "版权页", 0, 39, false, 2),
      makeChapter("preface", "前言", 0, 118, false, 3),
      makeChapter("ack", "致谢", 0, 22, false, 4),
      makeChapter("toc", "目录", 0, 114, false, 5),
      makeChapter("ch1", "第1章 核心机制", 0, 210, false, 6),
      makeChapter("ch2", "第2章 实践框架", 0, 190, true, 7),
      makeChapter("ch3", "第3章 长期演化", 0, 240, false, 8),
      makeChapter("glossary", "术语表", 0, 509, false, 9),
      makeChapter("postscript", "译后记", 0, 47, false, 10),
    ];

    expect(getDefaultUnsummarizedChapterIds(chapters)).toEqual(["ch1", "ch3"]);

    // When all body chapters are already summarized, default selection stays empty instead of picking front matter.
    const allBodySummarized = chapters.map((ch) =>
      ch.id === "ch1" || ch.id === "ch3" ? { ...ch, summarized: true } : ch,
    );
    expect(getDefaultUnsummarizedChapterIds(allBodySummarized)).toEqual([]);
  });

  it("propagates auxiliary exclusion to nested sub-items while guarding malformed TOC containers", () => {
    const nestedAuxiliary = [
      makeChapter("preface", "前言", 0, 10, false, 0),
      makeChapter("preface_sub", "如何使用本书的练习", 1, 20, false, 1),
      makeChapter("ch1", "第1章 正文开始", 0, 120, false, 2),
      makeChapter("notes", "注释", 0, 5, false, 3),
      makeChapter("notes_ch1", "第1章", 1, 40, false, 4),
    ];
    expect(getDefaultUnsummarizedChapterIds(nestedAuxiliary)).toEqual(["ch1"]);

    // Malformed TOC: 目录 erroneously wraps all numbered body chapters -> keep body chapters selected.
    const malformedToc = [
      makeChapter("front", "扉页", 0, 2, false, 0),
      makeChapter("toc", "目录", 0, 12, false, 1),
      makeChapter("ch1", "第1章 起点", 1, 100, false, 2),
      makeChapter("ch2", "第2章 展开", 1, 110, false, 3),
    ];
    const aux = getAuxiliaryChapterIds(malformedToc);
    expect(aux.has("front")).toBe(true);
    expect(aux.has("toc")).toBe(true);
    expect(aux.has("ch1")).toBe(false);
    expect(aux.has("ch2")).toBe(false);
    expect(getDefaultUnsummarizedChapterIds(malformedToc)).toEqual(["ch1", "ch2"]);
  });

  it("falls back to spineHref stem only for non-TOC chapters with auto-generated titles", () => {
    const autoCover: Chapter = {
      ...makeChapter("s0", "第 1 节", 0, 3, false, 0),
      fromToc: false,
      spineHref: "OEBPS/Text/cover_01.xhtml",
    };
    const autoBody: Chapter = {
      ...makeChapter("s1", "第 2 节", 0, 80, false, 1),
      fromToc: false,
      spineHref: "OEBPS/Text/chapter01.xhtml",
    };
    const tocBodySharingFile: Chapter = {
      ...makeChapter("t1", "第1章 开端", 0, 80, false, 2),
      fromToc: true,
      spineHref: "OEBPS/Text/frontmatter.xhtml",
    };

    expect(isAuxiliaryChapter(autoCover)).toBe(true);
    expect(isAuxiliaryChapter(autoBody)).toBe(false);
    expect(isAuxiliaryChapter(tocBodySharingFile)).toBe(false);
  });
});
