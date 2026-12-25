import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App, { BookTabItem, FolioToast, resolveSummaryTitleShellProps } from "@/App";
import { useAppStore } from "@/stores/appStore";
import {
  clearAllSummaryNotices,
  DEFAULT_TYPOGRAPHY,
  dismissSummaryNotice,
  dismissSummaryNoticesForBook,
  dismissToast,
  notifyToast,
  pauseSummaryNotice,
  pauseToastDismiss,
  pushSummaryNotice,
  resumeSummaryNotice,
  resumeToastDismiss,
  useFolioBus,
} from "@/components/folioUiBus";
import { SummaryNoticeStack } from "@/components/SummaryNoticeStack";
import { DispatchStatusBanner, deriveInitialLiveProgress } from "@/modules/dispatch";
import {
  FIND_INPUT_DATA_ATTR,
  handleGlobalKeyDown,
  resolveCitationPeekCloseShortcut,
  resolveCitationToggleShortcut,
} from "@/components/shortcuts";
import { NoteFlowItem } from "@/modules/summary/NoteFlowItem";
import { SingleCardView, resolveSummaryCardWidth } from "@/modules/summary/SingleCardView";
import { buildCardDeck } from "@/modules/summary/cardDeck";
import { SummaryModule, SummarySubbar } from "@/modules/summary";
import { SettingsModal, SummaryTitleColorRow } from "@/modules/settings";
import { EpubReaderModule } from "@/modules/epubReader";
import {
  SUMMARY_TITLE_COLOR_PRESETS,
  normalizeSummaryTitleColor,
  resolveSummaryTitleColorCss,
} from "@/lib/summaryTitleColor";
import {
  CitationPeekDrawer,
  DEFAULT_CITATION_PEEK_RADIUS,
  centerElementInScrollContainer,
  resolveCitationPeekLayout,
  resolveCitationPeekTypography,
} from "@/modules/epubReader/CitationPeekDrawer";
import type { SummaryItem, SummaryTask } from "@/contracts/domain";

describe("Savor UI defaults, frameless note rendering, and strict 2-shortcut contract", () => {
  beforeEach(() => {
    useAppStore.setState({
      theme: "sugar",
      summaryViewMode: "flow",
      showSummaryTitle: true,
      summaryTitlePosition: "below",
      summaryTitleColor: "default",
      showTopicLabel: false,
      tabs: [],
      activeTab: "shelf",
      showCitations: true,
      tocOpen: false,
      aiPanelOpen: false,
      activeChatSessionId: null,
      peekCitation: null,
      typoPopoverOpen: false,
      findBarOpen: false,
      settingsOpen: false,
      settingsTab: "general",
      toastMessage: null,
      toastAction: null,
    });
    useFolioBus.setState({
      typography: DEFAULT_TYPOGRAPHY,
      typographyLoaded: false,
      summaryNotices: [],
      dispatchStateByBook: {},
      dismissedTaskAlertIds: {},
    });
    clearAllSummaryNotices();
  });

  it("defaults title position to 'below', shows title, defaults view mode to 'flow', hides topicLabel by default, renders Savor chrome with zero dark mode, and toggles cleanly", async () => {
    const initialHtml = renderToStaticMarkup(<App />);
    expect(initialHtml).toContain('data-theme="sugar"');
    expect(initialHtml).toContain('data-show-title="true"');
    expect(initialHtml).toContain('data-title-pos="below"');
    expect(initialHtml).toContain('data-title-color="default"');
    expect(initialHtml).toContain('data-show-topic="false"');
    expect(initialHtml).toContain('<span class="brand-pill">Folio</span>');
    expect(initialHtml).toContain("糖");
    expect(initialHtml).toContain("浅白");
    expect(initialHtml).not.toContain("深色");
    expect(initialHtml).not.toContain("dark");

    await useFolioBus.getState().patchTypography({
      summaryViewMode: "card",
      showSummaryTitle: false,
      summaryTitlePosition: "above",
      showTopicLabel: true,
      theme: "light",
    });

    expect(useAppStore.getState().summaryViewMode).toBe("card");
    expect(useAppStore.getState().showSummaryTitle).toBe(false);
    expect(useAppStore.getState().summaryTitlePosition).toBe("above");
    expect(useAppStore.getState().showTopicLabel).toBe(true);
    expect(useAppStore.getState().theme).toBe("light");
    expect(useFolioBus.getState().typography.summaryViewMode).toBe("card");
    expect(useFolioBus.getState().typography.showSummaryTitle).toBe(false);
    expect(useFolioBus.getState().typography.summaryTitlePosition).toBe("above");
    expect(useFolioBus.getState().typography.showTopicLabel).toBe(true);
    expect(useFolioBus.getState().typography.theme).toBe("light");

    await useFolioBus.getState().patchTypography({
      summaryViewMode: "flow",
      showSummaryTitle: true,
      summaryTitlePosition: "below",
      summaryTitleColor: "default",
      showTopicLabel: false,
      theme: "sugar",
    });
    expect(useAppStore.getState().summaryViewMode).toBe("flow");
    expect(useAppStore.getState().showSummaryTitle).toBe(true);
    expect(useAppStore.getState().summaryTitlePosition).toBe("below");
    expect(useAppStore.getState().showTopicLabel).toBe(false);
    expect(useAppStore.getState().theme).toBe("sugar");
  });

  it("renders frameless NoteFlowItem with topic-chip, glued citation, and no chat count badge", () => {
    const item: SummaryItem = {
      id: "note-1",
      bookId: "b1",
      chapterId: "ch1",
      taskId: "t1",
      sortOrder: 0,
      level: 5,
      topicLabel: "宏观机制",
      title: "去杠杆需要通缩与通胀平衡",
      body: "常规降息在零利率下限处失效。",
      parentItemId: null,
      sourceIds: ["src_1"],
      relatedItemIds: [],
      citations: [{ after: "零利率下限处失效。", sourceIds: ["src_1"] }],
      chatCount: 3,
    };

    const html = renderToStaticMarkup(
      <NoteFlowItem
        item={item}
        hasSubordinate={false}
        isChatActive={false}
        isFindFlashed={false}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );

    expect(html).toContain('class="note-flow-item"');
    expect(html).toContain('<span class="topic-chip">宏观机制</span>');
    expect(html).toContain("cite-glue");
    expect(html).not.toContain("chat-count");
  });

  it("Ctrl+F yields inside normal form inputs, re-focuses find input, and opens otherwise", () => {
    const openFindBar = vi.fn();
    const dismissTopOverlay = vi.fn(() => false);
    const makeKeyEvent = (overrides: {
      key: string;
      ctrlKey?: boolean;
      metaKey?: boolean;
      target?: {
        tagName?: string;
        isContentEditable?: boolean;
        getAttribute?: (name: string) => string | null;
      } | null;
    }) => ({
      key: overrides.key,
      ctrlKey: Boolean(overrides.ctrlKey),
      metaKey: Boolean(overrides.metaKey),
      target: overrides.target ?? null,
      preventDefault: vi.fn(),
    });

    // Yield in regular <input>, <textarea>, <select>
    for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
      const ev = makeKeyEvent({ key: "f", ctrlKey: true, target: { tagName } });
      expect(handleGlobalKeyDown(ev, { openFindBar, dismissTopOverlay })).toBe(false);
      expect(ev.preventDefault).not.toHaveBeenCalled();
    }
    expect(openFindBar).not.toHaveBeenCalled();

    // Re-focus when target IS the FindBar input
    const findEv = makeKeyEvent({
      key: "f",
      ctrlKey: true,
      target: {
        tagName: "INPUT",
        getAttribute: (name) => (name === FIND_INPUT_DATA_ATTR ? "true" : null),
      },
    });
    expect(handleGlobalKeyDown(findEv, { openFindBar, dismissTopOverlay })).toBe(true);
    expect(findEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(openFindBar).toHaveBeenCalledTimes(1);

    // Open when focused on regular page body
    const bodyEv = makeKeyEvent({ key: "F", ctrlKey: true, target: { tagName: "DIV" } });
    expect(handleGlobalKeyDown(bodyEv, { openFindBar, dismissTopOverlay })).toBe(true);
    expect(bodyEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(openFindBar).toHaveBeenCalledTimes(2);
  });

  it("strictly handles ONLY Ctrl+F and layered Esc, ignoring all other shortcuts", () => {
    useAppStore.setState({
      findBarOpen: true,
      peekCitation: { bookId: "b1", sourceId: "src_1" },
      typoPopoverOpen: true,
      settingsOpen: true,
      aiPanelOpen: true,
    });

    const openFindBar = vi.fn();
    const dismissTopOverlay = () => useAppStore.getState().dismissTopOverlay();

    // Unrelated shortcuts must be ignored
    for (const key of ["k", "p", "w", "/", "j", "ArrowRight", "Tab"]) {
      const ev = {
        key,
        ctrlKey: key.length === 1 && key !== "/",
        metaKey: false,
        target: { tagName: "DIV" },
        preventDefault: vi.fn(),
      };
      expect(handleGlobalKeyDown(ev, { openFindBar, dismissTopOverlay })).toBe(false);
      expect(ev.preventDefault).not.toHaveBeenCalled();
    }

    // Layered Esc dismissal: find -> peek -> typo -> settings -> aiPanel
    for (let i = 0; i < 5; i++) {
      const escEv = {
        key: "Escape",
        ctrlKey: false,
        metaKey: false,
        target: { tagName: "DIV" },
        preventDefault: vi.fn(),
      };
      expect(handleGlobalKeyDown(escEv, { openFindBar, dismissTopOverlay })).toBe(true);
      expect(escEv.preventDefault).toHaveBeenCalledTimes(1);
    }

    // 6th Esc has nothing left to dismiss
    const extraEsc = {
      key: "Escape",
      ctrlKey: false,
      metaKey: false,
      target: { tagName: "DIV" },
      preventDefault: vi.fn(),
    };
    expect(handleGlobalKeyDown(extraEsc, { openFindBar, dismissTopOverlay })).toBe(false);
    expect(extraEsc.preventDefault).not.toHaveBeenCalled();
  });

  it("renders scroll-mode bottom prev/next navigation with A/D hints and updates epubLayout cleanly", async () => {
    const scrollHtml = renderToStaticMarkup(<EpubReaderModule bookId="book-threebody" />);
    expect(scrollHtml).toContain('class="epub-scroll-nav"');
    expect(scrollHtml).toContain("上一页");
    expect(scrollHtml).toContain("下一页");
    expect(scrollHtml).toContain(">A</kbd>");
    expect(scrollHtml).toContain(">D</kbd>");
    expect(scrollHtml).toContain('title="上一页 (A)"');
    expect(scrollHtml).toContain('(D)"');
    expect(scrollHtml).toContain('<button type="button" class="active">滚动</button>');

    await useFolioBus.getState().patchTypography({ epubLayout: "paginated-single" });
    expect(useFolioBus.getState().typography.epubLayout).toBe("paginated-single");

    await useFolioBus.getState().patchTypography({ epubLayout: "scroll" });
    expect(useFolioBus.getState().typography.epubLayout).toBe("scroll");
  });

  it("renders SingleCardView with parent breadcrumb when titles are on, hides title/parent when off, and hides subbar title-position switch when titles are off", () => {
    const parentItem: SummaryItem = {
      id: "note-parent",
      bookId: "b1",
      chapterId: "ch1",
      taskId: "t1",
      sortOrder: 0,
      level: 5,
      topicLabel: "宏观机制",
      title: "母卡主论点",
      body: "母卡正文内容。",
      parentItemId: null,
      sourceIds: ["src_1"],
      relatedItemIds: [],
      citations: [],
      chatCount: 1,
    };
    const childItem: SummaryItem = {
      id: "note-child",
      bookId: "b1",
      chapterId: "ch1",
      taskId: "t1",
      sortOrder: 1,
      level: 6,
      topicLabel: "宏观机制",
      title: "子卡补充说明",
      body: "子卡详细阐述。",
      parentItemId: "note-parent",
      sourceIds: ["src_2"],
      relatedItemIds: [],
      citations: [],
      chatCount: 2,
    };

    const deck = buildCardDeck([
      {
        chapterId: "ch1",
        chapterTitle: "第 1 章 · 核心机制",
        chapterIndex: 1,
        items: [parentItem, childItem],
      },
    ]);

    const firstCardHtml = renderToStaticMarkup(
      <SingleCardView
        entry={deck[0]}
        showSummaryTitle={true}
        showTopicLabel={false}
        isChatActive={false}
        isFindFlashed={false}
        onPrev={() => {}}
        onNext={() => {}}
        onJumpToItem={() => {}}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );
    expect(firstCardHtml).toContain('disabled="" title="上一张 (A / ← / PageUp)"');
    expect(firstCardHtml).not.toContain('disabled="" title="下一张 (D / → / PageDown)"');
    expect(firstCardHtml).toContain(">A / ←</kbd>");
    expect(firstCardHtml).toContain(">D / →</kbd>");
    expect(firstCardHtml).toContain('class="summary-card-scroll-fade "');
    expect(firstCardHtml).not.toContain("chat-count");

    const childWithTitleHtml = renderToStaticMarkup(
      <SingleCardView
        entry={deck[1]}
        showSummaryTitle={true}
        showTopicLabel={false}
        isChatActive={false}
        isFindFlashed={false}
        transitionDirection="next"
        chapterChanged={true}
        onPrev={() => {}}
        onNext={() => {}}
        onJumpToItem={() => {}}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );
    expect(childWithTitleHtml).toContain('class="summary-card-surface level-6"');
    expect(childWithTitleHtml).toContain('data-transition-dir="next"');
    expect(childWithTitleHtml).toContain("chapter-shifted");
    expect(childWithTitleHtml).toContain("母卡主论点");
    expect(childWithTitleHtml).toContain("子卡补充说明");
    expect(childWithTitleHtml).toContain("本章第 2 / 2 张");
    expect(childWithTitleHtml).toContain('disabled="" title="下一张 (D / → / PageDown)"');

    const childWithoutTitleHtml = renderToStaticMarkup(
      <SingleCardView
        entry={deck[1]}
        showSummaryTitle={false}
        showTopicLabel={false}
        isChatActive={false}
        isFindFlashed={false}
        onPrev={() => {}}
        onNext={() => {}}
        onJumpToItem={() => {}}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );
    expect(childWithoutTitleHtml).not.toContain("母卡主论点");
    expect(childWithoutTitleHtml).not.toContain("子卡补充说明");
    expect(childWithoutTitleHtml).toContain("子要点");
    expect(childWithoutTitleHtml).toContain("子卡详细阐述。");

    const defaultSummaryHtml = renderToStaticMarkup(<SummaryModule bookId="preview-debt" />);
    expect(defaultSummaryHtml).toContain("文档流");
    expect(defaultSummaryHtml).toContain("单卡");
    expect(defaultSummaryHtml).toContain("标题在下");

    const subbarCardWithTitleHtml = renderToStaticMarkup(
      <SummarySubbar
        tocOpen={false}
        chapterTitle="第 1 章 · 核心机制"
        progressText="2 / 10"
        progressTitle="第 2 张 / 共 10 张（20%）"
        summaryViewMode="card"
        showSummaryTitle={true}
        summaryTitlePosition="below"
        showCitations={true}
        aiPanelOpen={false}
        onToggleToc={() => {}}
        onViewModeChange={() => {}}
        onTitlePosChange={() => {}}
        onToggleCitations={() => {}}
        onOpenDispatch={() => {}}
        onOpenEpub={() => {}}
        onToggleAiPanel={() => {}}
      />,
    );
    expect(subbarCardWithTitleHtml).toContain("2 / 10");
    expect(subbarCardWithTitleHtml).toContain('<button type="button" class="active">单卡</button>');
    expect(subbarCardWithTitleHtml).toContain("标题在下");

    const subbarHiddenTitleHtml = renderToStaticMarkup(
      <SummarySubbar
        tocOpen={false}
        chapterTitle="第 1 章 · 核心机制"
        progressText="2 / 10"
        progressTitle="第 2 张 / 共 10 张（20%）"
        summaryViewMode="card"
        showSummaryTitle={false}
        summaryTitlePosition="below"
        showCitations={true}
        aiPanelOpen={false}
        onToggleToc={() => {}}
        onViewModeChange={() => {}}
        onTitlePosChange={() => {}}
        onToggleCitations={() => {}}
        onOpenDispatch={() => {}}
        onOpenEpub={() => {}}
        onToggleAiPanel={() => {}}
      />,
    );
    expect(subbarHiddenTitleHtml).toContain("单卡");
    expect(subbarHiddenTitleHtml).not.toContain("标题在下");
  });

  it("keeps full body ink contrast when title is above and omits horizontal divider between title and body", async () => {
    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const savorCss = readFileSync(new URL("./savor.css", import.meta.url), "utf8");

    const flowAboveBody = savorCss.match(
      /\.folio-shell\[data-title-pos="above"\]\s+\.note-body\s*\{([^}]*)\}/,
    );
    expect(flowAboveBody?.[1]).toBeDefined();
    expect(flowAboveBody?.[1]).not.toMatch(/\bcolor\s*:/);

    const cardAboveBody = savorCss.match(
      /\.folio-shell\[data-title-pos="above"\]\s+\.summary-card-body-wrap\s+\.note-body\s*\{([^}]*)\}/,
    );
    expect(cardAboveBody?.[1]).toBeDefined();
    expect(cardAboveBody?.[1]).not.toMatch(/\bcolor\s*:/);

    const cardAboveMeta = savorCss.match(
      /\.folio-shell\[data-title-pos="above"\]\s+\.summary-card-body-wrap\s+\.summary-card-meta\s*\{([^}]*)\}/,
    );
    expect(cardAboveMeta?.[1]).toBeDefined();
    expect(cardAboveMeta?.[1]).not.toMatch(/\bborder-bottom\s*:/);

    const cardBelowMeta = savorCss.match(
      /\.folio-shell\[data-title-pos="below"\]\s+\.summary-card-body-wrap\s+\.summary-card-meta\s*\{([^}]*)\}/,
    );
    expect(cardBelowMeta?.[1]).toBeDefined();
    expect(cardBelowMeta?.[1]).not.toMatch(/\bborder-top\s*:/);

    // Fixed & enlarged single-card frame keeps consistent height and aligned wider footer
    const cardSurface = savorCss.match(/\.summary-card-surface\s*\{([^}]*)\}/);
    expect(cardSurface?.[1]).toBeDefined();
    expect(cardSurface?.[1]).toContain("max-width: var(--summary-card-width");
    expect(cardSurface?.[1]).toMatch(/\bheight\s*:\s*clamp\(/);
    expect(cardSurface?.[1]).toContain("max-height: 100%");
    expect(cardSurface?.[1]).not.toMatch(/\bmin-height\s*:/);

    const cardFooter = savorCss.match(/\.summary-card-footer\s*\{([^}]*)\}/);
    expect(cardFooter?.[1]).toBeDefined();
    expect(cardFooter?.[1]).toContain("max-width: var(--summary-card-width");

    const cardBodyWrap = savorCss.match(/\.summary-card-body-wrap\s*\{([^}]*)\}/);
    expect(cardBodyWrap?.[1]).toBeDefined();
    expect(cardBodyWrap?.[1]).toContain("max-width: calc(var(--summary-page-width");
    expect(cardBodyWrap?.[1]).toContain("margin: 0 auto");
    expect(cardBodyWrap?.[1]).toContain("gap: calc(var(--summary-font-size");

    // Atomic note titles (both H5 and H6) match --summary-font-size when positioned above body
    const cardAboveH5 = savorCss.match(
      /\.folio-shell\[data-title-pos="above"\]\s+\.summary-card-title\s*\{([^}]*)\}/,
    );
    expect(cardAboveH5?.[1]).toMatch(/font-size:\s*var\(--summary-font-size/);

    const cardAboveH6 = savorCss.match(
      /\.folio-shell\[data-title-pos="above"\]\s+\.summary-card-surface\.level-6\s+\.summary-card-title\s*\{([^}]*)\}/,
    );
    expect(cardAboveH6?.[1]).toMatch(/font-size:\s*var\(--summary-font-size/);

    const flowAboveH5 = savorCss.match(
      /\.folio-shell\[data-title-pos="above"\]\s+\.note-title\s*\{([^}]*)\}/,
    );
    expect(flowAboveH5?.[1]).toMatch(/font-size:\s*var\(--summary-font-size/);

    const flowAboveH6 = savorCss.match(
      /\.folio-shell\[data-title-pos="above"\]\s+\.note-flow-item\.level-6\s+\.note-title\s*\{([^}]*)\}/,
    );
    expect(flowAboveH6?.[1]).toMatch(/font-size:\s*var\(--summary-font-size/);
  });

  it("widens single-card reading frame for SiYuan-style horizontal breathing room while coordinating CitationPeekDrawer margin", () => {
    expect(resolveSummaryCardWidth(610)).toBe(930);
    expect(resolveSummaryCardWidth(680)).toBe(1000);
    expect(resolveSummaryCardWidth(480)).toBe(800);
    expect(resolveSummaryCardWidth(840)).toBe(1160);
    expect(resolveSummaryCardWidth(undefined)).toBe(930);

    // Wide desktop (1920px) still floats Citation Peek cleanly beside an enlarged 1000px card
    expect(
      resolveCitationPeekLayout({
        workspaceWidth: 1920,
        tocOpen: false,
        cardMaxWidth: resolveSummaryCardWidth(680),
        allowFloating: true,
      }),
    ).toEqual({ mode: "floating-right", width: 430 });

    // 1600px and 1440px fall back to docked-right instead of overlapping the enlarged 1000px card
    expect(
      resolveCitationPeekLayout({
        workspaceWidth: 1600,
        tocOpen: false,
        cardMaxWidth: resolveSummaryCardWidth(680),
        allowFloating: true,
      }).mode,
    ).toBe("docked-right");

    expect(
      resolveCitationPeekLayout({
        workspaceWidth: 1440,
        tocOpen: false,
        cardMaxWidth: resolveSummaryCardWidth(680),
        allowFloating: true,
      }).mode,
    ).toBe("docked-right");

    // SummaryModule exposes --summary-card-width derived from typography.pageWidth (default 610 -> 930)
    const cardSummaryHtml = renderToStaticMarkup(<SummaryModule bookId="preview-debt" />);
    expect(cardSummaryHtml).toContain("--summary-page-width:610px");
    expect(cardSummaryHtml).toContain("--summary-card-width:930px");
  });

  it("supports SiYuan green presets and custom hex colors for atomic note titles in Settings and App shell", async () => {
    const presetIds = SUMMARY_TITLE_COLOR_PRESETS.map((p) => p.id);
    expect(presetIds).toContain("default");
    expect(presetIds).toContain("seagreen");
    expect(presetIds).toContain("olive");
    expect(presetIds).toContain("siyuan");
    expect(resolveSummaryTitleColorCss("default")).toBeNull();
    expect(resolveSummaryTitleColorCss("seagreen")).toEqual({
      primary: "#2e8b57",
      level6: "#2e8b57",
    });
    expect(resolveSummaryTitleColorCss("olive")).toEqual({
      primary: "#6b8e23",
      level6: "#6b8e23",
    });
    expect(resolveSummaryTitleColorCss("siyuan")).toEqual({
      primary: "#2e8b57",
      level6: "#6b8e23",
    });
    expect(normalizeSummaryTitleColor(" #2E8B57 ")).toBe("#2e8b57");
    expect(normalizeSummaryTitleColor("invalid-color")).toBe("default");

    await useFolioBus.getState().patchTypography({ summaryTitleColor: "siyuan" });
    expect(useAppStore.getState().summaryTitleColor).toBe("siyuan");
    expect(useFolioBus.getState().typography.summaryTitleColor).toBe("siyuan");
    expect(resolveSummaryTitleShellProps("siyuan")).toEqual({
      dataTitleColor: "custom",
      style: {
        "--summary-title-color": "#2e8b57",
        "--summary-title-color-l6": "#6b8e23",
      },
    });

    const settingsHtml = renderToStaticMarkup(<SettingsModal />);
    expect(settingsHtml).toContain("原子笔记标题颜色");
    expect(settingsHtml).toContain('aria-label="思源森绿"');
    expect(settingsHtml).toContain('aria-label="思源橄榄绿"');
    expect(settingsHtml).toContain('aria-label="思源分级绿"');
    expect(settingsHtml).toContain('aria-label="自定义标题颜色"');

    const siyuanRowHtml = renderToStaticMarkup(
      <SummaryTitleColorRow
        showSummaryTitle={true}
        summaryTitleColor="siyuan"
        onSelect={() => {}}
      />,
    );
    expect(siyuanRowHtml).toContain("H5 森绿");
    expect(siyuanRowHtml).toContain("H6 橄榄绿");
    expect(siyuanRowHtml).toContain("title-color-swatch-split active");

    await useFolioBus.getState().patchTypography({ summaryTitleColor: "#1E7A56" as `#${string}` });
    expect(useAppStore.getState().summaryTitleColor).toBe("#1e7a56");
    expect(resolveSummaryTitleShellProps(useAppStore.getState().summaryTitleColor)).toEqual({
      dataTitleColor: "custom",
      style: {
        "--summary-title-color": "#1e7a56",
        "--summary-title-color-l6": "#1e7a56",
      },
    });
    const customRowHtml = renderToStaticMarkup(
      <SummaryTitleColorRow
        showSummaryTitle={true}
        summaryTitleColor="#1e7a56"
        onSelect={() => {}}
      />,
    );
    expect(customRowHtml).toContain("自定义 (#1E7A56)");
    expect(customRowHtml).toContain("title-color-custom active");

    const disabledRowHtml = renderToStaticMarkup(
      <SummaryTitleColorRow
        showSummaryTitle={false}
        summaryTitleColor="seagreen"
        onSelect={() => {}}
      />,
    );
    expect(disabledRowHtml).toContain("已保留当前偏好，重新开启标题后生效");
    expect(disabledRowHtml).toContain('disabled=""');

    await useFolioBus.getState().patchTypography({ summaryTitleColor: "default" });
    expect(useAppStore.getState().summaryTitleColor).toBe("default");
    expect(resolveSummaryTitleShellProps("default")).toEqual({ dataTitleColor: "default" });

    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const savorCss = readFileSync(new URL("./savor.css", import.meta.url), "utf8");
    expect(savorCss).toContain('.folio-shell[data-title-color="custom"][data-title-pos="above"] .summary-card-title');
    expect(savorCss).toContain("var(--summary-title-color-l6, var(--summary-title-color))");
  });

  it("renders actionable SiYuan jump toast and supports hover pause/resume auto-dismiss", () => {
    vi.useFakeTimers();
    try {
      const action = { label: "跳转思源", onClick: () => {} };
      notifyToast("已追加至思源笔记《通识》", { action });

      expect(useAppStore.getState().toastMessage).toBe("已追加至思源笔记《通识》");
      expect(useAppStore.getState().toastAction?.label).toBe("跳转思源");

      const actionToastHtml = renderToStaticMarkup(
        <FolioToast
          message={useAppStore.getState().toastMessage}
          action={useAppStore.getState().toastAction}
        />,
      );
      expect(actionToastHtml).toContain('class="folio-toast has-action"');
      expect(actionToastHtml).toContain('class="folio-toast-text"');
      expect(actionToastHtml).toContain("已追加至思源笔记《通识》");
      expect(actionToastHtml).toContain('class="folio-toast-action"');
      expect(actionToastHtml).toContain("跳转思源");

      // Hover pauses auto-dismiss past default 5200ms
      vi.advanceTimersByTime(3000);
      pauseToastDismiss();
      vi.advanceTimersByTime(10000);
      expect(useAppStore.getState().toastMessage).toBe("已追加至思源笔记《通识》");

      // Leaving resumes countdown and dismisses cleanly
      resumeToastDismiss();
      vi.advanceTimersByTime(2300);
      expect(useAppStore.getState().toastMessage).toBeNull();
      expect(useAppStore.getState().toastAction).toBeNull();

      // Plain toast without action renders without action button
      notifyToast("普通状态提示");
      const plainToastHtml = renderToStaticMarkup(
        <FolioToast
          message={useAppStore.getState().toastMessage}
          action={useAppStore.getState().toastAction}
        />,
      );
      expect(plainToastHtml).toContain('class="folio-toast"');
      expect(plainToastHtml).not.toContain("folio-toast-action");

      dismissToast();
      expect(useAppStore.getState().toastMessage).toBeNull();
    } finally {
      dismissToast();
      vi.useRealTimers();
    }
  });

  it("persists failed/partial summary notices until dismissed, auto-dismisses completed notices with hover pause, and caps stack at 3", () => {
    vi.useFakeTimers();
    try {
      const failId = pushSummaryNotice({
        bookId: "b1",
        bookTitle: "债务危机",
        taskId: "t1",
        tone: "failed",
        title: "总结任务失败",
        detail: "Antigravity 响应超时",
        scopeLabel: "Antigravity",
      });
      const partialId = pushSummaryNotice({
        bookId: "b2",
        bookTitle: "芯片战争",
        taskId: "t2",
        tone: "partial",
        title: "部分批次完成",
        detail: "batch_1: 缺少 citations 字段",
        scopeLabel: "Codex",
      });
      const doneId = pushSummaryNotice({
        bookId: "b3",
        bookTitle: "三体",
        taskId: "t3",
        tone: "completed",
        title: "总结已完成",
        detail: "已校验入库 2 个批次",
        scopeLabel: "网页 ZIP",
      });

      expect(useFolioBus.getState().summaryNotices).toHaveLength(3);

      const html = renderToStaticMarkup(
        <SummaryNoticeStack
          notices={useFolioBus.getState().summaryNotices}
          onOpen={() => {}}
          onDismiss={() => {}}
        />,
      );
      expect(html).toContain('class="summary-notice-stack"');
      expect(html).toContain('class="summary-notice-card tone-failed"');
      expect(html).toContain('class="summary-notice-card tone-partial"');
      expect(html).toContain('class="summary-notice-card tone-completed"');
      expect(html).toContain("《债务危机》");
      expect(html).toContain("Antigravity 响应超时");
      expect(html).toContain("查看原因");
      expect(html).toContain("查看详情");
      expect(html).toContain("查看总结");

      // Hover pauses auto-dismiss on completed notice
      vi.advanceTimersByTime(5000);
      pauseSummaryNotice(doneId);
      vi.advanceTimersByTime(20000);
      expect(useFolioBus.getState().summaryNotices.some((n) => n.id === doneId)).toBe(true);

      // Resuming dismisses completed notice while failed & partial stay persistent
      resumeSummaryNotice(doneId);
      vi.advanceTimersByTime(4000);
      expect(useFolioBus.getState().summaryNotices.some((n) => n.id === doneId)).toBe(false);
      expect(useFolioBus.getState().summaryNotices.some((n) => n.id === failId)).toBe(true);
      expect(useFolioBus.getState().summaryNotices.some((n) => n.id === partialId)).toBe(true);

      // Long elapsed time never auto-dismisses persistent failure alerts
      vi.advanceTimersByTime(60000);
      expect(useFolioBus.getState().summaryNotices).toHaveLength(2);

      // Deduplicate by (bookId, taskId) and enforce cap of 3
      pushSummaryNotice({
        bookId: "b1",
        bookTitle: "债务危机",
        taskId: "t1",
        tone: "failed",
        title: "总结任务失败",
        detail: "更新后的错误原因",
        scopeLabel: "Antigravity",
      });
      expect(useFolioBus.getState().summaryNotices).toHaveLength(2);
      expect(useFolioBus.getState().summaryNotices[0]?.detail).toBe("更新后的错误原因");

      pushSummaryNotice({
        bookId: "b4",
        bookTitle: "原则",
        taskId: "t4",
        tone: "failed",
        title: "总结任务失败",
        detail: "err 4",
        scopeLabel: "Codex",
      });
      pushSummaryNotice({
        bookId: "b5",
        bookTitle: "思考快与慢",
        taskId: "t5",
        tone: "failed",
        title: "总结任务失败",
        detail: "err 5",
        scopeLabel: "Codex",
      });
      expect(useFolioBus.getState().summaryNotices).toHaveLength(3);

      dismissSummaryNoticesForBook("b5");
      expect(useFolioBus.getState().summaryNotices).toHaveLength(2);

      dismissSummaryNotice(partialId);
      clearAllSummaryNotices();
      expect(useFolioBus.getState().summaryNotices).toHaveLength(0);
    } finally {
      clearAllSummaryNotices();
      vi.useRealTimers();
    }
  });

  it("recovers failed/partial/interrupted task diagnostics on dispatch revisit and renders error details with retry actions", () => {
    const failedTask: SummaryTask = {
      id: "task_fail_1",
      bookId: "b1",
      bookHash: "hash1",
      channel: "antigravity",
      modelId: "gemini-3.1-pro",
      reasoningEffort: "high",
      promptHash: "ph",
      chapterIds: ["ch1", "ch2"],
      batches: [
        {
          id: "batch_0",
          chapterId: "ch1",
          kind: "extract",
          sourceIds: ["s1"],
          inputBatchIds: [],
          status: "pending",
          items: [],
        },
      ],
      status: "failed",
      error: "batch_0: citations[0].after 未唯一命中正文\n请检查 JSON 引用",
      workspacePath: null,
      createdAt: "2026-11-28T08:00:00Z",
      updatedAt: "2026-11-28T08:05:00Z",
    };

    const recoveredFail = deriveInitialLiveProgress([failedTask], null, {});
    expect(recoveredFail?.phase).toBe("failed");
    expect(recoveredFail?.error).toContain("citations[0].after");
    expect(recoveredFail?.fromHistory).toBe(true);

    // Dismissed task id suppresses stale banner
    expect(deriveInitialLiveProgress([failedTask], null, { task_fail_1: true })).toBeNull();

    const failBannerHtml = renderToStaticMarkup(
      <DispatchStatusBanner
        progress={recoveredFail!}
        hasSummarizedChapters={false}
        onStop={() => {}}
        onRetry={() => {}}
        onViewSummary={() => {}}
        onCopyError={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(failBannerHtml).toContain('class="live-progress error"');
    expect(failBannerHtml).toContain('class="live-progress-detail"');
    expect(failBannerHtml).toContain("citations[0].after 未唯一命中正文");
    expect(failBannerHtml).toContain("重试未完成章节");
    expect(failBannerHtml).toContain("复制报错");
    expect(failBannerHtml).not.toContain(">停止<");

    // Partial task with some completed chapters offers both view summary and retry
    const partialTask: SummaryTask = {
      ...failedTask,
      id: "task_partial_1",
      status: "pending",
      batches: [
        { ...failedTask.batches[0], status: "ready" },
        { ...failedTask.batches[0], id: "batch_1", chapterId: "ch2", status: "pending" },
      ],
      error: "batch_1: 缺少 sourceIds",
    };
    const recoveredPartial = deriveInitialLiveProgress([partialTask], null, {});
    expect(recoveredPartial?.phase).toBe("partial");
    const partialHtml = renderToStaticMarkup(
      <DispatchStatusBanner
        progress={recoveredPartial!}
        hasSummarizedChapters={true}
        onStop={() => {}}
        onRetry={() => {}}
        onViewSummary={() => {}}
        onCopyError={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(partialHtml).toContain('class="live-progress warn"');
    expect(partialHtml).toContain("查看已入库总结");
    expect(partialHtml).toContain("重试未完成章节");
    expect(partialHtml).toContain("batch_1: 缺少 sourceIds");

    // Interrupted task reconciled after unexpected exit also surfaces its message
    const interruptedTask: SummaryTask = {
      ...failedTask,
      id: "task_int_1",
      status: "interrupted",
      error: "上次总结任务因应用退出而中断，请重新发起生成",
    };
    const recoveredInterrupted = deriveInitialLiveProgress([interruptedTask], null, {});
    expect(recoveredInterrupted?.phase).toBe("interrupted");
    expect(recoveredInterrupted?.error).toContain("应用退出而中断");

    // Interrupted task with incrementally saved batches surfaces progress & view-summary CTA even without error text
    const interruptedPartialTask: SummaryTask = {
      ...failedTask,
      id: "task_int_partial",
      status: "interrupted",
      batches: [
        { ...failedTask.batches[0], status: "ready" },
        { ...failedTask.batches[0], id: "batch_1", chapterId: "ch2", status: "pending" },
      ],
      error: null,
    };
    const recoveredIntPartial = deriveInitialLiveProgress([interruptedPartialTask], null, {});
    expect(recoveredIntPartial?.phase).toBe("interrupted");
    expect(recoveredIntPartial?.importedCount).toBe(1);
    expect(recoveredIntPartial?.remaining).toBe(1);
    expect(recoveredIntPartial?.progressText).toContain("已入库 1/2 批");

    const intPartialHtml = renderToStaticMarkup(
      <DispatchStatusBanner
        progress={recoveredIntPartial!}
        hasSummarizedChapters={true}
        onStop={() => {}}
        onRetry={() => {}}
        onViewSummary={() => {}}
        onCopyError={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(intPartialHtml).toContain("已入库 1/2 批");
    expect(intPartialHtml).toContain("查看已入库总结");
    expect(intPartialHtml).toContain("重试未完成章节");
  });

  it("renders status dots on open book tabs and summary subbar when dispatch is running or has unread failure", () => {
    const failedTabHtml = renderToStaticMarkup(
      <BookTabItem
        bookId="b1"
        title="债务危机"
        screen="summary"
        isActive={false}
        statusDot="failed"
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(failedTabHtml).toContain('class="tab-status-dot failed"');
    expect(failedTabHtml).toContain("总结任务失败，点击查看原因");

    const runningTabHtml = renderToStaticMarkup(
      <BookTabItem
        bookId="b2"
        title="芯片战争"
        screen="dispatch"
        isActive={true}
        statusDot="running"
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(runningTabHtml).toContain('class="tab-status-dot running"');

    const subbarHtml = renderToStaticMarkup(
      <SummarySubbar
        tocOpen={false}
        chapterTitle="第 1 章"
        progressText="10%"
        progressTitle="阅读进度 10%"
        summaryViewMode="flow"
        showSummaryTitle={true}
        summaryTitlePosition="below"
        showCitations={true}
        aiPanelOpen={false}
        dispatchStatus="failed"
        onToggleToc={() => {}}
        onViewModeChange={() => {}}
        onTitlePosChange={() => {}}
        onToggleCitations={() => {}}
        onOpenDispatch={() => {}}
        onOpenEpub={() => {}}
        onToggleAiPanel={() => {}}
      />,
    );
    expect(subbarHtml).toContain('class="inline-status-dot failed"');
    expect(subbarHtml).toContain('title="切换显示行内引用角标 (Tab)"');
    expect(subbarHtml).toContain('aria-keyshortcuts="Tab"');
  });

  it("handles plain Tab to toggle summary citations while suppressing repeat and yielding to inputs/modifiers/overlays/IME", () => {
    const makeKey = (
      key: string,
      opts?: {
        code?: string;
        repeat?: boolean;
        ctrlKey?: boolean;
        metaKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        isComposing?: boolean;
        defaultPrevented?: boolean;
        target?: {
          tagName?: string;
          isContentEditable?: boolean;
          getAttribute?: (name: string) => string | null;
          closest?: (selector: string) => unknown;
        } | null;
      },
    ) => ({
      key,
      code: opts?.code,
      repeat: Boolean(opts?.repeat),
      ctrlKey: Boolean(opts?.ctrlKey),
      metaKey: Boolean(opts?.metaKey),
      altKey: Boolean(opts?.altKey),
      shiftKey: Boolean(opts?.shiftKey),
      isComposing: Boolean(opts?.isComposing),
      defaultPrevented: Boolean(opts?.defaultPrevented),
      target: opts?.target ?? { tagName: "DIV" },
      preventDefault: vi.fn(),
    });

    const active = { enabled: true, blockedByOverlay: false };

    // Plain Tab toggles citations (including when focus is on non-editable controls like switch/button)
    expect(resolveCitationToggleShortcut(makeKey("Tab", { code: "Tab" }), active)).toBe("toggle");
    expect(
      resolveCitationToggleShortcut(
        makeKey("Tab", { code: "Tab", target: { tagName: "BUTTON" } }),
        active,
      ),
    ).toBe("toggle");
    // Windows IME non-composing fallback on non-editable targets
    expect(resolveCitationToggleShortcut(makeKey("Process", { code: "Tab" }), active)).toBe(
      "toggle",
    );

    // Key hold repeat suppresses re-toggle while still allowing caller to preventDefault
    expect(resolveCitationToggleShortcut(makeKey("Tab", { repeat: true }), active)).toBe(
      "suppress",
    );

    // Yield on active IME composition or already handled events
    expect(resolveCitationToggleShortcut(makeKey("Tab", { isComposing: true }), active)).toBeNull();
    expect(
      resolveCitationToggleShortcut(
        makeKey("Process", { code: "Tab", isComposing: true }),
        active,
      ),
    ).toBeNull();
    expect(
      resolveCitationToggleShortcut(makeKey("Tab", { defaultPrevented: true }), active),
    ).toBeNull();

    // Yield on modified Tab combinations (Shift+Tab, Ctrl+Tab, Alt+Tab, Meta+Tab)
    expect(resolveCitationToggleShortcut(makeKey("Tab", { shiftKey: true }), active)).toBeNull();
    expect(resolveCitationToggleShortcut(makeKey("Tab", { ctrlKey: true }), active)).toBeNull();
    expect(resolveCitationToggleShortcut(makeKey("Tab", { altKey: true }), active)).toBeNull();
    expect(resolveCitationToggleShortcut(makeKey("Tab", { metaKey: true }), active)).toBeNull();

    // Yield inside editable controls
    expect(
      resolveCitationToggleShortcut(makeKey("Tab", { target: { tagName: "INPUT" } }), active),
    ).toBeNull();
    expect(
      resolveCitationToggleShortcut(makeKey("Tab", { target: { tagName: "TEXTAREA" } }), active),
    ).toBeNull();
    expect(
      resolveCitationToggleShortcut(makeKey("Tab", { target: { tagName: "SELECT" } }), active),
    ).toBeNull();
    expect(
      resolveCitationToggleShortcut(
        makeKey("Tab", { target: { tagName: "DIV", isContentEditable: true } }),
        active,
      ),
    ).toBeNull();
    expect(
      resolveCitationToggleShortcut(
        makeKey("Tab", {
          target: {
            tagName: "DIV",
            getAttribute: (name) => (name === "role" ? "textbox" : null),
          },
        }),
        active,
      ),
    ).toBeNull();
    expect(
      resolveCitationToggleShortcut(
        makeKey("Tab", {
          target: {
            tagName: "SPAN",
            closest: (sel) => (sel === '[role="textbox"]' ? {} : null),
          },
        }),
        active,
      ),
    ).toBeNull();

    // Yield when disabled, when blocked by overlay, or on unrelated keys
    expect(
      resolveCitationToggleShortcut(makeKey("Tab"), { enabled: false, blockedByOverlay: false }),
    ).toBeNull();
    expect(
      resolveCitationToggleShortcut(makeKey("Tab"), { enabled: true, blockedByOverlay: true }),
    ).toBeNull();
    for (const otherKey of ["Enter", " ", "Escape", "a", "d", "ArrowRight"]) {
      expect(resolveCitationToggleShortcut(makeKey(otherKey), active)).toBeNull();
    }
  });

  it("renders non-obscuring right-docked CitationPeekDrawer with adjustable font size and centers target highlight in scroll viewport", async () => {
    expect(DEFAULT_CITATION_PEEK_RADIUS).toBeGreaterThanOrEqual(20);

    expect(
      resolveCitationPeekTypography({
        citationFontSize: 16,
        lineHeight: 1.85,
        fontFamily: "serif",
      }),
    ).toEqual({
      fontSize: 16,
      lineHeight: 1.85,
      fontFamily: "var(--folio-font-serif)",
    });

    expect(
      resolveCitationPeekTypography({
        citationFontSize: 28,
        lineHeight: 2.0,
        fontFamily: "sans",
      }),
    ).toEqual({
      fontSize: 24,
      lineHeight: 2,
      fontFamily: "var(--folio-font-sans)",
    });

    await useFolioBus.getState().patchTypography({ citationFontSize: 15 });
    expect(useFolioBus.getState().typography.citationFontSize).toBe(15);
    expect(resolveCitationPeekTypography(useFolioBus.getState().typography).fontSize).toBe(15);

    const html = renderToStaticMarkup(
      <CitationPeekDrawer bookId="preview-debt" sourceId="src_preview_1" />,
    );
    expect(html).not.toContain('class="peek-backdrop"');
    expect(html).toContain('class="peek-panel docked-right"');
    expect(html).toContain('aria-label="原文定位字号"');
    expect(html).toContain('title="关闭 (Esc / Tab)"');
    expect(html).toContain("font-size:16px");

    const floatingHtml = renderToStaticMarkup(
      <CitationPeekDrawer
        bookId="preview-debt"
        sourceId="src_preview_1"
        workspaceWidth={1920}
        cardMaxWidth={610}
        allowFloating
      />,
    );
    expect(floatingHtml).toContain('class="peek-panel floating-right"');

    const overlayHtml = renderToStaticMarkup(
      <CitationPeekDrawer bookId="preview-debt" sourceId="src_preview_1" overlayRight />,
    );
    expect(overlayHtml).toContain('class="peek-panel overlay-right"');

    // Wide screen keeps centered card stationary by floating peek inside empty right margin
    const wideLayout = resolveCitationPeekLayout({
      workspaceWidth: 1920,
      tocOpen: false,
      cardMaxWidth: 610,
      allowFloating: true,
    });
    expect(wideLayout.mode).toBe("floating-right");
    expect(wideLayout.width).toBe(620);

    // Medium wide screen (e.g. 1440px) floats cleanly within available right margin
    const mediumLayout = resolveCitationPeekLayout({
      workspaceWidth: 1440,
      tocOpen: false,
      cardMaxWidth: 610,
      allowFloating: true,
    });
    expect(mediumLayout.mode).toBe("floating-right");
    expect(mediumLayout.width).toBeGreaterThanOrEqual(340);
    expect(mediumLayout.width).toBeLessThanOrEqual(410);

    // Narrow window / small screen falls back to docked side-by-side so card is never overlapped
    expect(
      resolveCitationPeekLayout({
        workspaceWidth: 1180,
        tocOpen: false,
        cardMaxWidth: 610,
        allowFloating: true,
      }).mode,
    ).toBe("docked-right");

    // Dragging wider than right margin promotes to docked layout instead of overlapping card
    expect(
      resolveCitationPeekLayout({
        workspaceWidth: 1440,
        tocOpen: false,
        cardMaxWidth: 610,
        allowFloating: true,
        customWidth: 520,
      }),
    ).toEqual({ mode: "docked-right", width: 520 });

    // AI panel open uses overlay-right regardless of workspace width
    expect(
      resolveCitationPeekLayout({
        workspaceWidth: 1920,
        aiPanelOpen: true,
        allowFloating: true,
      }).mode,
    ).toBe("overlay-right");

    const mockContainer = {
      scrollTop: 0,
      clientHeight: 600,
      scrollHeight: 1800,
      getBoundingClientRect: () => ({ top: 100, height: 600 }),
    } as unknown as HTMLElement;
    const mockTarget = {
      getBoundingClientRect: () => ({ top: 820, height: 60 }),
    } as unknown as HTMLElement;

    centerElementInScrollContainer(mockContainer, mockTarget);
    // offsetInContainer = 720, centered = 720 - (600 - 60)/2 = 450
    expect(mockContainer.scrollTop).toBe(450);

    // Near start of chapter clamps cleanly to 0
    const mockTopTarget = {
      getBoundingClientRect: () => ({ top: 140, height: 40 }),
    } as unknown as HTMLElement;
    mockContainer.scrollTop = 0;
    centerElementInScrollContainer(mockContainer, mockTopTarget);
    expect(mockContainer.scrollTop).toBe(0);
  });

  it("closes right-side CitationPeekDrawer with plain Tab while suppressing repeat and yielding to higher overlays or inputs", () => {
    const makeKey = (
      key: string,
      overrides: Partial<{
        code: string;
        repeat: boolean;
        ctrlKey: boolean;
        metaKey: boolean;
        altKey: boolean;
        shiftKey: boolean;
        isComposing: boolean;
        defaultPrevented: boolean;
        target: { tagName?: string; isContentEditable?: boolean } | null;
      }> = {},
    ) => ({
      key,
      code: overrides.code,
      repeat: overrides.repeat ?? false,
      ctrlKey: overrides.ctrlKey ?? false,
      metaKey: overrides.metaKey ?? false,
      altKey: overrides.altKey ?? false,
      shiftKey: overrides.shiftKey ?? false,
      isComposing: overrides.isComposing ?? false,
      defaultPrevented: overrides.defaultPrevented ?? false,
      target: overrides.target ?? { tagName: "DIV" },
      preventDefault: vi.fn(),
    });

    const openCtx = { peekOpen: true, blockedByHigherOverlay: false };
    expect(resolveCitationPeekCloseShortcut(makeKey("Tab", { code: "Tab" }), openCtx)).toBe(
      "close",
    );
    expect(resolveCitationPeekCloseShortcut(makeKey("Process", { code: "Tab" }), openCtx)).toBe(
      "close",
    );
    expect(resolveCitationPeekCloseShortcut(makeKey("Tab", { repeat: true }), openCtx)).toBe(
      "suppress",
    );

    // Yields when peek is closed, blocked by FindBar/Settings, modified, IME, or inside inputs
    expect(
      resolveCitationPeekCloseShortcut(makeKey("Tab"), {
        peekOpen: false,
        blockedByHigherOverlay: false,
      }),
    ).toBeNull();
    expect(
      resolveCitationPeekCloseShortcut(makeKey("Tab"), {
        peekOpen: true,
        blockedByHigherOverlay: true,
      }),
    ).toBeNull();
    expect(resolveCitationPeekCloseShortcut(makeKey("Tab", { shiftKey: true }), openCtx)).toBeNull();
    expect(resolveCitationPeekCloseShortcut(makeKey("Tab", { ctrlKey: true }), openCtx)).toBeNull();
    expect(
      resolveCitationPeekCloseShortcut(makeKey("Tab", { isComposing: true }), openCtx),
    ).toBeNull();
    expect(
      resolveCitationPeekCloseShortcut(makeKey("Tab", { target: { tagName: "INPUT" } }), openCtx),
    ).toBeNull();
    expect(
      resolveCitationPeekCloseShortcut(
        makeKey("Tab", { target: { tagName: "TEXTAREA" } }),
        openCtx,
      ),
    ).toBeNull();
    expect(resolveCitationPeekCloseShortcut(makeKey("Escape"), openCtx)).toBeNull();
  });

  it("renders one-click regenerate action and regenerating status in NoteFlowItem and SingleCardView", () => {
    const item: SummaryItem = {
      id: "note-regen-1",
      bookId: "b1",
      chapterId: "ch1",
      taskId: "t1",
      sortOrder: 0,
      level: 5,
      topicLabel: "宏观机制",
      title: "待重写原子笔记",
      body: "旧版正文内容。",
      parentItemId: null,
      sourceIds: ["src_1"],
      relatedItemIds: [],
      citations: [{ after: "旧版正文内容。", sourceIds: ["src_1"] }],
    };

    const flowIdleHtml = renderToStaticMarkup(
      <NoteFlowItem
        item={item}
        hasSubordinate={false}
        isChatActive={false}
        isFindFlashed={false}
        isRegenerating={false}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onRegenerate={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );
    expect(flowIdleHtml).toContain('aria-label="一键重新生成笔记"');
    expect(flowIdleHtml).not.toContain("正在重新生成…");

    const flowBusyHtml = renderToStaticMarkup(
      <NoteFlowItem
        item={item}
        hasSubordinate={false}
        isChatActive={false}
        isFindFlashed={false}
        isRegenerating={true}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onRegenerate={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );
    expect(flowBusyHtml).toContain("regenerating");
    expect(flowBusyHtml).toContain('aria-label="取消重新生成笔记"');
    expect(flowBusyHtml).toContain("正在重新生成…");
    expect(flowBusyHtml).toContain("folio-spin");

    const deck = buildCardDeck([
      {
        chapterId: "ch1",
        chapterTitle: "第一章",
        chapterIndex: 1,
        items: [item],
      },
    ]);
    const cardBusyHtml = renderToStaticMarkup(
      <SingleCardView
        entry={deck[0]}
        showSummaryTitle={true}
        showTopicLabel={false}
        isChatActive={false}
        isFindFlashed={false}
        isRegenerating={true}
        onPrev={() => {}}
        onNext={() => {}}
        onJumpToItem={() => {}}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onRegenerate={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );
    expect(cardBusyHtml).toContain("summary-card-surface regenerating");
    expect(cardBusyHtml).toContain('aria-label="取消重新生成笔记"');
    expect(cardBusyHtml).toContain("正在结合原文重新生成本条笔记…");

    const cardErrHtml = renderToStaticMarkup(
      <SingleCardView
        entry={deck[0]}
        showSummaryTitle={true}
        showTopicLabel={false}
        isChatActive={false}
        isFindFlashed={false}
        isRegenerating={false}
        regenerateError="Antigravity 响应超时"
        onPrev={() => {}}
        onNext={() => {}}
        onJumpToItem={() => {}}
        onCopy={() => {}}
        onSendSiYuan={() => {}}
        onRegenerate={() => {}}
        onDismissRegenerateError={() => {}}
        onAskAi={() => {}}
        onCiteClick={() => {}}
      />,
    );
    expect(cardErrHtml).toContain("note-regen-error");
    expect(cardErrHtml).toContain("重新生成失败：Antigravity 响应超时");
    expect(cardErrHtml).toContain("重试");
  });

  it("restores list markers and indentation against Tailwind Preflight for notes and AI chat", async () => {
    const fsModuleId = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const savorCss = readFileSync(new URL("./savor.css", import.meta.url), "utf8");

    expect(savorCss).toMatch(/\.note-body\s+ul\s*\{[^}]*list-style-type:\s*disc/);
    expect(savorCss).toMatch(/\.note-body\s+ol\s*\{[^}]*list-style-type:\s*decimal/);
    expect(savorCss).toMatch(/\.msg\.assistant\s+ul\s*\{[^}]*list-style-type:\s*disc/);
    expect(savorCss).toMatch(/\.msg\.assistant\s+ol\s*\{[^}]*list-style-type:\s*decimal/);
    expect(savorCss).toMatch(/\.msg\.assistant\s+ul,\s*\.msg\.assistant\s+ol\s*\{[^}]*padding-left:/);
  });
});
