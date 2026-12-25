import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MobileSnapshotSource, MobileSnapshotV1 } from "../shared/contracts";
import {
  BACK_PRIORITY,
  dispatchBackAction,
  registerBackHandler,
} from "../web/src/components/backStack";
import {
  DEFAULT_MOBILE_CITATION_PEEK_RADIUS,
  centerElementInMobileScrollContainer,
} from "../web/src/components/citationPeek";
import {
  buildMobileCardDeck,
  findAdjacentChapterCardIndex,
  findFirstMobileCardIndexForChapter,
  findMobileCardIndexByItemId,
  formatMobileChapterBreadcrumb,
  resolveInitialMobileCardIndex,
} from "../web/src/components/cardDeck";
import {
  buildAssistantAnchoredText,
  buildCitationAnchoredText,
  MarkdownWithCitations,
  splitTextWithCitationGlue,
} from "../web/src/components/MarkdownCitations";
import { getThemeAppearance, resolveMobileTheme } from "../web/src/components/theme";
import {
  MOBILE_DEFAULT_GROUP_ID,
  MOBILE_DONE_GROUP_ID,
  collectMobileActiveGroups,
  countMobileDefaultBooks,
  filterMobileShelfBooks,
  getMobileDisplayGroupName,
} from "../web/src/components/shelfFilters";
import { selectSurroundingSources } from "../web/src/core";

describe("Folio Mobile UI QA regressions", () => {
  it("converts 0-based directory chapterIndex to 1-based display indices and preserves level-6 parent links", () => {
    const snapshot: MobileSnapshotV1 = {
      version: 1,
      book: {
        key: "b1",
        hash: "11111111111111111111111111111111",
        title: "三体",
        format: "EPUB",
      },
      directory: [
        { id: "ch_1", title: "第 1 章 · 科学边界", chapterIndex: 0 },
        { id: "ch_2", title: "第 2 章 · 三体问题", chapterIndex: 1 },
      ],
      chapters: [
        {
          id: "ch_1",
          title: "第 1 章 · 科学边界",
          items: [
            {
              id: "item_1",
              title: "母卡",
              body: "母卡正文。",
              level: 5,
              topicLabel: "科学哲学",
              sourceIds: ["src_1"],
              citations: [],
            },
            {
              id: "item_1_sub",
              title: "子要点",
              body: "子要点正文。",
              level: 6,
              topicLabel: "科学哲学",
              sourceIds: ["src_1"],
              citations: [],
            },
          ],
        },
        {
          id: "ch_2",
          title: "第 2 章 · 三体问题",
          items: [
            {
              id: "item_2",
              title: "混沌系统",
              body: "三体混沌。",
              level: 5,
              topicLabel: "复杂系统",
              sourceIds: ["src_2"],
              citations: [],
            },
          ],
        },
      ],
      sources: [],
    };

    const deck = buildMobileCardDeck(snapshot);
    expect(deck).toHaveLength(3);
    expect(deck[0].chapterIndex).toBe(1);
    expect(deck[1].chapterIndex).toBe(1);
    expect(deck[1].parentItem?.id).toBe("item_1");
    expect(deck[2].chapterIndex).toBe(2);
    expect(findFirstMobileCardIndexForChapter(deck, "ch_2")).toBe(2);
    expect(findMobileCardIndexByItemId(deck, "item_1_sub", "ch_1")).toBe(1);
    expect(
      resolveInitialMobileCardIndex(deck, {
        version: 1,
        bookHash: snapshot.book.hash,
        kind: "cards",
        eventId: "e1",
        updatedAt: Date.now(),
        offset: 0.5,
        chapterId: "ch_2",
        anchor: "item_2",
      }),
    ).toBe(2);
  });

  it("maps Savor theme preferences (system/sugar/light/dark) and native appearance colors", () => {
    expect(resolveMobileTheme("system", false)).toBe("sugar");
    expect(resolveMobileTheme("system", true)).toBe("dark");
    expect(resolveMobileTheme("sugar", true)).toBe("sugar");
    expect(resolveMobileTheme("light", true)).toBe("light");
    expect(resolveMobileTheme("dark", false)).toBe("dark");

    expect(getThemeAppearance("sugar")).toMatchObject({ dark: false, bgHex: "#F0ECE5" });
    expect(getThemeAppearance("light")).toMatchObject({ dark: false, bgHex: "#F5F5F3" });
    expect(getThemeAppearance("dark")).toMatchObject({ dark: true, bgHex: "#151412" });
  });

  it("glues CJK trailing punctuation to inline citations and parses AI #book-source-* links", () => {
    const body = "历史规律可能在临界点骤然失效。";
    const anchored = buildCitationAnchoredText(body, [
      { after: "骤然失效。", sourceIds: ["src_ch1_b2_s0"] },
    ]);
    const segments = splitTextWithCitationGlue(anchored.anchoredText, anchored.anchors);
    const glue = segments.find((s) => s.type === "glue");
    expect(glue).toBeDefined();
    if (glue && glue.type === "glue") {
      expect(glue.leadChar).toBe("效");
      expect(glue.trailingPunct).toBe("。");
      expect(glue.badges[0].sourceId).toBe("src_ch1_b2_s0");
    }

    const ai = buildAssistantAnchoredText(
      "详见 [射手原文](#book-source-src_ch1_b1_s1) 与 [农场主](#book-source-src_ch1_b2_s0)。",
      ["src_ch1_b1_s1", "src_ch1_b2_s0"],
    );
    expect(ai.anchors).toHaveLength(2);
    expect(ai.anchors[0].badges[0]).toMatchObject({ sourceId: "src_ch1_b1_s1", label: "射手原文" });
    expect(ai.anchors[1].badges[0]).toMatchObject({ sourceId: "src_ch1_b2_s0", label: "农场主" });
    expect(ai.uncitedBadges).toHaveLength(0);
  });

  it("dismisses overlays via backStack in strict priority order before yielding false at root", () => {
    const dismissed: string[] = [];
    const uScreen = registerBackHandler(BACK_PRIORITY.SCREEN, () => {
      dismissed.push("screen");
      uScreen();
      return true;
    });
    const uSheet = registerBackHandler(BACK_PRIORITY.SHEET, () => {
      dismissed.push("sheet");
      uSheet();
      return true;
    });
    const uNested = registerBackHandler(BACK_PRIORITY.NESTED_SHEET, () => {
      dismissed.push("nested");
      uNested();
      return true;
    });
    const uModal = registerBackHandler(BACK_PRIORITY.MODAL, () => {
      dismissed.push("modal");
      uModal();
      return true;
    });

    expect(dispatchBackAction()).toBe(true);
    expect(dispatchBackAction()).toBe(true);
    expect(dispatchBackAction()).toBe(true);
    expect(dispatchBackAction()).toBe(true);
    expect(dispatchBackAction()).toBe(false);
    expect(dismissed).toEqual(["modal", "nested", "sheet", "screen"]);
  });

  it("expands citation peek context window with complete paragraphs and centers highlight in viewport", () => {
    expect(DEFAULT_MOBILE_CITATION_PEEK_RADIUS).toBeGreaterThanOrEqual(20);

    // 30 sentences grouped into 10 paragraphs (3 sentences per paragraph)
    const chapterSources: MobileSnapshotSource[] = Array.from({ length: 30 }, (_, idx) => ({
      id: `src_${idx}`,
      bookHash: "11111111111111111111111111111111",
      spineHref: "ch1.xhtml",
      chapterIndex: 0,
      chapterTitle: "乡土本色",
      blockIndex: Math.floor(idx / 3),
      sentenceIndex: idx,
      occurrence: 0,
      xpath: `/html/body/p[${Math.floor(idx / 3) + 1}]`,
      textQuote: `第 ${idx + 1} 句原文内容。`,
    }));

    // Near chapter start (sentence #4 -> idx 3) with radius 6 should keep >= 13 sentences
    // and extend the trailing edge to finish its paragraph cleanly.
    const nearStart = selectSurroundingSources(chapterSources, 3, 6);
    expect(nearStart[0].id).toBe("src_0");
    expect(nearStart.length).toBeGreaterThanOrEqual(13);
    const lastIncluded = nearStart[nearStart.length - 1];
    const nextOutside = chapterSources[nearStart.length];
    expect(nextOutside?.blockIndex).not.toBe(lastIncluded.blockIndex);

    // Mid-chapter (idx 15) with radius 4 completes both leading and trailing paragraphs.
    const mid = selectSurroundingSources(chapterSources, 15, 4);
    expect(mid.some((s) => s.id === "src_15")).toBe(true);
    expect(mid[0].sentenceIndex % 3).toBe(0);
    expect(mid[mid.length - 1].sentenceIndex % 3).toBe(2);

    // Scroll centering helper places highlighted target vertically in the middle.
    const container = {
      scrollTop: 0,
      clientHeight: 500,
      scrollHeight: 1600,
      getBoundingClientRect: () => ({ top: 80, height: 500 }),
    } as unknown as HTMLElement;
    const mark = {
      getBoundingClientRect: () => ({ top: 700, height: 40 }),
    } as unknown as HTMLElement;
    centerElementInMobileScrollContainer(container, mark);
    // offset = 620, centered = 620 - (500 - 40)/2 = 390
    expect(container.scrollTop).toBe(390);
  });

  it("renders interleaved folio-epub:// figures between paragraphs and blocks external images on mobile", () => {
    const body = [
      "第一段说明存量与流量。",
      "",
      "![图 1 存量流量](folio-epub://OEBPS/images/fig1.png)",
      "",
      "第二段说明系统边界。",
      "",
      "![图 2 系统边界](folio-epub://OEBPS/images/fig2.png)",
      "",
      "![拦截外链](https://evil.example.com/pixel.png)",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownWithCitations, {
        body,
        bookHash: "11111111111111111111111111111111",
        citations: [{ after: "说明存量与流量。", sourceIds: ["src_1"] }],
        onCiteClick: () => {},
      }),
    );

    const p1 = html.indexOf("第一段说明存量");
    const f1 = html.indexOf('data-epub-figure="OEBPS/images/fig1.png"');
    const p2 = html.indexOf("第二段说明系统边界");
    const f2 = html.indexOf('data-epub-figure="OEBPS/images/fig2.png"');
    expect(p1).toBeGreaterThan(-1);
    expect(f1).toBeGreaterThan(p1);
    expect(p2).toBeGreaterThan(f1);
    expect(f2).toBeGreaterThan(p2);
    expect(html).not.toContain("evil.example.com");
  });

  it("shows only ungrouped active books in mobile 默认 tab and excludes books assigned to other groups", () => {
    const books = [
      { id: "b0", title: "三体", author: "刘慈欣", groupName: "", completed: false },
      { id: "b1", title: "思考，快与慢", author: "卡尼曼", groupName: "gemini", completed: false },
      { id: "b2", title: "默认测试", author: "作者", groupName: "默认", completed: false },
      { id: "b3", title: "原则", author: "达利欧", groupName: "gemini", completed: true },
    ];

    expect(collectMobileActiveGroups(books)).toEqual(["gemini"]);
    expect(countMobileDefaultBooks(books)).toBe(2);
    expect(getMobileDisplayGroupName(books[2])).toBe("");
    expect(
      filterMobileShelfBooks(books, { activeGroup: MOBILE_DEFAULT_GROUP_ID, query: "" }).map((b) => b.id),
    ).toEqual(["b0", "b2"]);
    expect(
      filterMobileShelfBooks(books, { activeGroup: "gemini", query: "" }).map((b) => b.id),
    ).toEqual(["b1"]);
    expect(
      filterMobileShelfBooks(books, { activeGroup: MOBILE_DONE_GROUP_ID, query: "" }).map((b) => b.id),
    ).toEqual(["b3"]);
  });

  it("renders nested/composite Markdown lists and restores list markers in mobile CSS", async () => {
    const body = [
      "- 外层条目",
      "  - 子级 **加粗**",
      "",
      "  补充段落",
      "",
      "2. 第二步",
      "3. 第三步",
      "",
      "- [x] 完成",
      "- [ ] 待办",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownWithCitations, {
        body,
        onCiteClick: () => {},
      }),
    );

    expect(html).toContain("<ul><li>子级 <strong>加粗</strong></li></ul>");
    expect(html).toContain("<p>补充段落</p>");
    expect(html).toContain('<ol start="2"><li>第二步</li><li>第三步</li></ol>');
    expect(html).toContain('<ul class="folio-task-list">');
    expect(html).not.toContain("- 子级");

    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const mobileCss = readFileSync(
      new URL("../web/src/styles/mobile.css", import.meta.url),
      "utf8",
    );

    expect(mobileCss).toMatch(/\.m-note-body\s+ul\s*\{[^}]*list-style-type:\s*disc/);
    expect(mobileCss).toMatch(/\.m-note-body\s+ol\s*\{[^}]*list-style-type:\s*decimal/);
    expect(mobileCss).toMatch(/\.m-ai-msg\.assistant\s+ul\s*\{[^}]*list-style-type:\s*disc/);
    expect(mobileCss).toMatch(/\.m-ai-msg\.assistant\s+ol\s*\{[^}]*list-style-type:\s*decimal/);
  });

  it("renders the bookshelf sync status dot only for error/warning phases", async () => {
    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const bookshelfSource = readFileSync(
      new URL("../web/src/screens/BookshelfScreen.tsx", import.meta.url),
      "utf8",
    );

    // The dot must be gated behind a helper that only allows error / warning.
    expect(bookshelfSource).toMatch(
      /function shouldRenderSyncStatusDot\(phase: MobileSyncStatusState\["phase"\]\): boolean \{\s*return phase === "error" \|\| phase === "warning";\s*\}/,
    );
    expect(bookshelfSource).toMatch(
      /\{shouldRenderSyncStatusDot\(syncStatus\.phase\) && \(\s*<span className=\{`m-status-dot \$\{syncStatus\.phase\}`\} aria-hidden="true" \/>\s*\)\}/,
    );

    // The dot must never be rendered unconditionally inside the sync button.
    const syncButtonBlock = bookshelfSource.slice(
      bookshelfSource.indexOf('aria-label={syncStatus.connected ? "立即同步书架"'),
      bookshelfSource.indexOf('aria-label="打开设置"'),
    );
    const dotLineIdx = syncButtonBlock
      .split("\n")
      .findIndex((line) => line.includes("m-status-dot"));
    expect(dotLineIdx).toBeGreaterThan(0);
    const previousNonEmptyLine = syncButtonBlock
      .split("\n")
      .slice(0, dotLineIdx)
      .filter((line) => line.trim().length > 0)
      .pop();
    expect(previousNonEmptyLine).toContain("shouldRenderSyncStatusDot(syncStatus.phase) && (");
    expect(syncButtonBlock).toContain("shouldRenderSyncStatusDot(syncStatus.phase)");

    // The 60s relative-time tick must only run once a sync timestamp exists.
    expect(bookshelfSource).toMatch(
      /useEffect\(\(\) => \{\s*if \(!syncStatus\.lastSyncAt\) return;\s*const timer = setInterval\(\(\) => \{\s*setRelativeTick\(\(tick\) => tick \+ 1\);\s*\}, 60_000\);\s*return \(\) => clearInterval\(timer\);\s*\}, \[syncStatus\.lastSyncAt\]\);/,
    );
  });

  it("keeps the summary card borderless and swaps the nav bar for floating HUDs", async () => {
    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const mobileCss = readFileSync(
      new URL("../web/src/styles/mobile.css", import.meta.url),
      "utf8",
    );
    const cardSource = readFileSync(
      new URL("../web/src/screens/SummaryCardScreen.tsx", import.meta.url),
      "utf8",
    );

    const blockOf = (selector: string): string => {
      const start = mobileCss.indexOf(selector);
      expect(start, `missing CSS rule ${selector}`).toBeGreaterThan(-1);
      const end = mobileCss.indexOf("}", start);
      return mobileCss.slice(start, end + 1);
    };

    // Full-bleed canvas: no outer grey frame, no card outline.
    expect(blockOf('.m-screen[data-screen="summary-card"]')).toMatch(
      /background:\s*var\(--savor-canvas\)/,
    );
    expect(blockOf('.m-screen[data-screen="summary-card"]')).toMatch(/padding:\s*0/);
    expect(blockOf(".m-card-stage")).toMatch(/background:\s*var\(--savor-canvas\)/);
    expect(blockOf(".m-card-stage")).toMatch(/padding:\s*0/);

    const surface = blockOf(".m-card-surface");
    expect(surface).not.toMatch(/border:/);
    expect(surface).not.toMatch(/border-radius:/);
    expect(surface).not.toMatch(/box-shadow:/);
    expect(mobileCss).not.toContain(".m-card-surface.level-6 {");

    // Floating frosted-glass HUDs with slide/fade transitions.
    const hudTop = blockOf(".m-summary-hud-top");
    expect(hudTop).toMatch(/position:\s*absolute/);
    expect(hudTop).toMatch(/top:\s*0/);
    expect(hudTop).toMatch(/z-index:\s*25/);
    expect(hudTop).toMatch(/padding-top:\s*var\(--safe-top\)/);
    expect(hudTop).toMatch(/backdrop-filter:\s*blur\(12px\)/);
    expect(hudTop).toMatch(/transition:\s*transform/);
    expect(blockOf(".m-summary-hud-top.hidden-hud")).toMatch(
      /transform:\s*translateY\(-105%\)/,
    );
    expect(blockOf(".m-summary-hud-top.hidden-hud")).toMatch(/pointer-events:\s*none/);

    const hudBottom = blockOf(".m-summary-hud-bottom");
    expect(hudBottom).toMatch(/position:\s*absolute/);
    expect(hudBottom).toMatch(/bottom:\s*0/);
    expect(hudBottom).toMatch(/z-index:\s*25/);
    expect(hudBottom).toMatch(/var\(--safe-bottom\)/);
    expect(hudBottom).toMatch(/backdrop-filter:\s*blur\(12px\)/);
    expect(blockOf(".m-summary-hud-bottom.hidden-hud")).toMatch(
      /transform:\s*translateY\(105%\)/,
    );
    expect(blockOf(".m-summary-hud-bottom.hidden-hud")).toMatch(/pointer-events:\s*none/);

    // Legacy nav bar rules and buttons are gone.
    expect(mobileCss).not.toContain(".m-card-nav-btn");
    expect(mobileCss).not.toContain(".m-card-nav-row");
    expect(mobileCss).not.toContain(".m-card-footer");
    expect(cardSource).not.toContain("上一张");
    expect(cardSource).not.toContain("下一张");
    expect(cardSource).not.toContain("m-card-nav-btn");
    expect(cardSource).toContain('className={`m-summary-hud-top ${topHudVisible ? "" : "hidden-hud"}`}');
    expect(cardSource).toContain(
      'className={`m-summary-hud-bottom ${hudVisible ? "" : "hidden-hud"}`}',
    );
    expect(cardSource).toContain("const [hudVisible, setHudVisible] = useState(false)");
    expect(cardSource).toContain('aria-label="全书单卡阅读进度"');
    expect(cardSource).toContain('aria-label="全书单卡进度滑块"');
    expect(cardSource).toContain('className="m-summary-tool-bar"');
  });

  it("deduplicates chapter breadcrumb prefixes, jumps adjacent chapters, and keeps toast single-item at top", async () => {
    expect(formatMobileChapterBreadcrumb(1, "第 1 章 · 科学边界")).toBe("第 1 章 · 科学边界");
    expect(formatMobileChapterBreadcrumb(10, "拖延怪圈")).toBe("第 10 章 · 拖延怪圈");
    expect(formatMobileChapterBreadcrumb(3, "Chapter 3 Systems")).toBe("Chapter 3 Systems");
    expect(formatMobileChapterBreadcrumb(2, "")).toBe("第 2 章");

    const snapshot: MobileSnapshotV1 = {
      version: 1,
      book: {
        key: "b-nav",
        hash: "11111111111111111111111111111111",
        title: "测试书",
        format: "EPUB",
      },
      chapters: [
        {
          id: "ch1",
          title: "第一章",
          items: [
            { id: "c1", title: "卡一", body: "a", level: 5, topicLabel: "", sourceIds: [] },
            { id: "c2", title: "卡二", body: "b", level: 5, topicLabel: "", sourceIds: [] },
          ],
        },
        {
          id: "ch2",
          title: "第二章",
          items: [
            { id: "c3", title: "卡三", body: "c", level: 5, topicLabel: "", sourceIds: [] },
          ],
        },
      ],
      sources: [],
    };
    const deck = buildMobileCardDeck(snapshot);
    expect(findAdjacentChapterCardIndex(deck, 0, -1)).toBe(-1);
    expect(findAdjacentChapterCardIndex(deck, 1, -1)).toBe(0);
    expect(findAdjacentChapterCardIndex(deck, 0, 1)).toBe(2);
    expect(findAdjacentChapterCardIndex(deck, 2, -1)).toBe(0);
    expect(findAdjacentChapterCardIndex(deck, 2, 1)).toBe(-1);

    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const toastSource = readFileSync(
      new URL("../web/src/components/toast.tsx", import.meta.url),
      "utf8",
    );
    const mobileCss = readFileSync(
      new URL("../web/src/styles/mobile.css", import.meta.url),
      "utf8",
    );
    expect(toastSource).toContain("toasts = [{ id, message, action: options?.action }]");
    expect(mobileCss).toMatch(/\.m-toast-host\s*\{[^}]*top:\s*calc\(12px \+ var\(--safe-top\)\)/);
    expect(mobileCss).toMatch(/\.m-note-body\s*\{[^}]*text-align:\s*justify/);
  });

  it("uses WeRead-aligned horizontal reading gutters across summary cards and EPUB reader", async () => {
    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const tokensCss = readFileSync(
      new URL("../web/src/styles/tokens.css", import.meta.url),
      "utf8",
    );
    const mobileCss = readFileSync(
      new URL("../web/src/styles/mobile.css", import.meta.url),
      "utf8",
    );
    const epubSource = readFileSync(
      new URL("../web/src/screens/EpubReaderScreen.tsx", import.meta.url),
      "utf8",
    );

    expect(tokensCss).toMatch(/--m-reader-gutter-x:\s*clamp\(26px,\s*7\.1vw,\s*32px\)/);
    expect(mobileCss).toMatch(
      /\.m-card-header\s*\{[^}]*padding:\s*calc\(14px \+ var\(--safe-top\)\)\s+var\(--m-reader-gutter-x\)\s+8px/,
    );
    expect(mobileCss).toMatch(
      /\.m-card-content\s*\{[^}]*padding:\s*16px\s+var\(--m-reader-gutter-x\)\s+56px/,
    );
    expect(mobileCss).toMatch(
      /\.m-card-minimal-footer\s*\{[^}]*padding:\s*0\s+var\(--m-reader-gutter-x\)\s+calc\(4px \+ var\(--safe-bottom\)\)/,
    );
    expect(mobileCss).toMatch(
      /\.m-epub-fallback\s*\{[^}]*padding:\s*calc\(64px \+ var\(--safe-top\)\)\s+var\(--m-reader-gutter-x\)\s+calc\(120px \+ var\(--safe-bottom\)\)/,
    );
    expect(epubSource).toContain('renderer.setAttribute("gap", isScrolled ? "6.6%" : "7.1%")');
  });
});
