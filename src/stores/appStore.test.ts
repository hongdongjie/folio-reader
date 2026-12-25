import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./appStore";

describe("useAppStore contracts", () => {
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
  });

  it("tracks toastMessage and toastAction together and clears action when dismissed", () => {
    const store = useAppStore.getState();
    const onClick = () => {};
    store.showToast("已新建思源笔记《通识》", { label: "跳转思源", onClick });
    expect(useAppStore.getState().toastMessage).toBe("已新建思源笔记《通识》");
    expect(useAppStore.getState().toastAction?.label).toBe("跳转思源");

    store.showToast("普通提醒");
    expect(useAppStore.getState().toastMessage).toBe("普通提醒");
    expect(useAppStore.getState().toastAction).toBeNull();

    store.showToast("带操作提醒", { label: "跳转思源", onClick });
    store.showToast(null);
    expect(useAppStore.getState().toastMessage).toBeNull();
    expect(useAppStore.getState().toastAction).toBeNull();
  });

  it("opens unsummarized books to dispatch, summarized books to summary, and respects lastView='epub'", () => {
    const store = useAppStore.getState();
    store.openBookTab("b1", "芯片战争", "auto", false);
    store.openBookTab("b2", "债务危机", "auto", true);
    store.openBookTab("b3", "三体", "epub", false);

    const tabs = useAppStore.getState().tabs;
    expect(tabs.find((t) => t.bookId === "b1")?.screen).toBe("dispatch");
    expect(tabs.find((t) => t.bookId === "b2")?.screen).toBe("summary");
    expect(tabs.find((t) => t.bookId === "b3")?.screen).toBe("epub");
  });

  it("dismisses overlays strictly in layered Esc order: find -> peek -> typo -> settings -> aiPanel", () => {
    useAppStore.setState({
      findBarOpen: true,
      peekCitation: { bookId: "b2", sourceId: "src_1" },
      typoPopoverOpen: true,
      settingsOpen: true,
      aiPanelOpen: true,
    });

    expect(useAppStore.getState().dismissTopOverlay()).toBe(true);
    expect(useAppStore.getState().findBarOpen).toBe(false);
    expect(useAppStore.getState().peekCitation).not.toBeNull();

    expect(useAppStore.getState().dismissTopOverlay()).toBe(true);
    expect(useAppStore.getState().peekCitation).toBeNull();
    expect(useAppStore.getState().typoPopoverOpen).toBe(true);

    expect(useAppStore.getState().dismissTopOverlay()).toBe(true);
    expect(useAppStore.getState().typoPopoverOpen).toBe(false);
    expect(useAppStore.getState().settingsOpen).toBe(true);

    expect(useAppStore.getState().dismissTopOverlay()).toBe(true);
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().aiPanelOpen).toBe(true);

    expect(useAppStore.getState().dismissTopOverlay()).toBe(true);
    expect(useAppStore.getState().aiPanelOpen).toBe(false);

    expect(useAppStore.getState().dismissTopOverlay()).toBe(false);
  });

  it("preserves single-source peek state and deduplicates multi-source contiguous peek spans", () => {
    const store = useAppStore.getState();
    store.openCitationPeek("b1", "src_1");
    expect(useAppStore.getState().peekCitation).toEqual({ bookId: "b1", sourceId: "src_1" });

    store.openCitationPeek("b1", "src_6", ["src_6", "src_7", "src_7", "src_8"]);
    expect(useAppStore.getState().peekCitation).toEqual({
      bookId: "b1",
      sourceId: "src_6",
      sourceIds: ["src_6", "src_7", "src_8"],
    });
  });
});
