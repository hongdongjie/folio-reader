import { describe, expect, it, vi } from "vitest";
import type { SummaryItem } from "@/contracts/domain";
import {
  buildCardDeck,
  findCardIndexByItemId,
  findFirstCardForChapterOrDescendant,
  findFirstCardIndexForChapter,
  makeCardDomId,
  makeNoteDomId,
  resolveCardNavigationDelta,
  resolveInitialCardIndex,
  type SummaryChapterGroup,
} from "./cardDeck";

function makeItem(partial: Partial<SummaryItem> & { id: string; chapterId: string }): SummaryItem {
  return {
    bookId: "book-1",
    taskId: "task-1",
    sortOrder: 0,
    level: 5,
    topicLabel: "主题",
    title: `标题 ${partial.id}`,
    body: `正文 ${partial.id}`,
    parentItemId: null,
    sourceIds: [],
    relatedItemIds: [],
    citations: [],
    chatCount: 0,
    ...partial,
  };
}

describe("summary single-card deck helpers", () => {
  const groups: SummaryChapterGroup[] = [
    {
      chapterId: "ch-1",
      chapterTitle: "第一章",
      chapterIndex: 1,
      items: [
        makeItem({ id: "n1", chapterId: "ch-1", sortOrder: 0, level: 5, title: "母卡一" }),
        makeItem({
          id: "n2",
          chapterId: "ch-1",
          sortOrder: 1,
          level: 6,
          parentItemId: "n1",
          title: "显式子卡",
        }),
        makeItem({
          id: "n3",
          chapterId: "ch-1",
          sortOrder: 2,
          level: 6,
          parentItemId: null,
          title: "回退归属子卡",
        }),
      ],
    },
    {
      chapterId: "ch-2",
      chapterTitle: "第二章",
      chapterIndex: 2,
      items: [
        makeItem({ id: "n4", chapterId: "ch-2", sortOrder: 0, level: 5, title: "第二章首卡" }),
      ],
    },
  ];

  it("flattens whole-book chapters continuously and resolves level-6 parent cards", () => {
    const deck = buildCardDeck(groups);
    expect(deck).toHaveLength(4);

    expect(deck[0]).toMatchObject({
      chapterId: "ch-1",
      globalIndex: 0,
      globalTotal: 4,
      chapterItemIndex: 0,
      chapterItemTotal: 3,
      parentItem: null,
    });

    // Explicit parentItemId
    expect(deck[1].parentItem?.id).toBe("n1");
    expect(deck[1].globalIndex).toBe(1);

    // Fallback to nearest preceding level-5 item in same chapter
    expect(deck[2].parentItem?.id).toBe("n1");
    expect(deck[2].chapterItemIndex).toBe(2);

    // Cross-chapter continuous indexing
    expect(deck[3]).toMatchObject({
      chapterId: "ch-2",
      chapterIndex: 2,
      globalIndex: 3,
      globalTotal: 4,
      chapterItemIndex: 0,
      chapterItemTotal: 1,
      parentItem: null,
    });
  });

  it("resolves initial card index from exact anchorId, falling back to chapterId or 0", () => {
    const deck = buildCardDeck(groups);

    expect(
      resolveInitialCardIndex(deck, {
        bookHash: "h",
        chapterId: "ch-1",
        anchorId: "n3",
        offsetRatio: 0.5,
      }),
    ).toBe(2);

    expect(
      resolveInitialCardIndex(deck, {
        bookHash: "h",
        chapterId: "ch-2",
        anchorId: "missing-id",
        offsetRatio: 0.8,
      }),
    ).toBe(3);

    expect(resolveInitialCardIndex(deck, null)).toBe(0);
    expect(findCardIndexByItemId(deck, "n2")).toBe(1);
    expect(findFirstCardIndexForChapter(deck, "ch-2")).toBe(3);
    expect(findFirstCardIndexForChapter(deck, "ch-missing")).toBe(-1);
  });

  it("falls back from a heading-only parent chapter to its first summarized descendant without crossing siblings", () => {
    const deck = buildCardDeck(groups);
    const chapters = [
      { id: "front", depth: 0 },
      { id: "part-1", depth: 0 },
      { id: "intro", depth: 1 },
      { id: "ch-1", depth: 2 },
      { id: "part-2", depth: 0 },
      { id: "ch-2", depth: 1 },
    ];

    expect(findFirstCardForChapterOrDescendant(deck, chapters, "ch-1")).toEqual({
      cardIndex: 0,
      chapterId: "ch-1",
    });
    expect(findFirstCardForChapterOrDescendant(deck, chapters, "part-1")).toEqual({
      cardIndex: 0,
      chapterId: "ch-1",
    });
    expect(findFirstCardForChapterOrDescendant(deck, chapters, "intro")).toEqual({
      cardIndex: 0,
      chapterId: "ch-1",
    });
    expect(findFirstCardForChapterOrDescendant(deck, chapters, "part-2")).toEqual({
      cardIndex: 3,
      chapterId: "ch-2",
    });
    // Standalone front matter without descendants must not jump into part-1
    expect(findFirstCardForChapterOrDescendant(deck, chapters, "front")).toBeNull();
  });

  it("isolates cards sharing the same item.id across different chapters", () => {
    const collidingGroups: SummaryChapterGroup[] = [
      {
        chapterId: "ch-33",
        chapterTitle: "33 因果报应",
        chapterIndex: 33,
        items: [
          makeItem({
            id: "batch_0:b0_1",
            chapterId: "ch-33",
            sortOrder: 0,
            level: 5,
            title: "33节母卡",
          }),
          makeItem({
            id: "batch_0:b0_1_1",
            chapterId: "ch-33",
            sortOrder: 1,
            level: 6,
            parentItemId: "batch_0:b0_1",
            title: "33节子卡",
          }),
          makeItem({
            id: "batch_0:b0_only_33",
            chapterId: "ch-33",
            sortOrder: 2,
            level: 5,
            title: "仅33节存在",
          }),
        ],
      },
      {
        chapterId: "ch-36",
        chapterTitle: "36 渴求的速度",
        chapterIndex: 36,
        items: [
          makeItem({
            id: "batch_0:b0_1",
            chapterId: "ch-36",
            sortOrder: 0,
            level: 5,
            title: "36节母卡",
          }),
          makeItem({
            id: "batch_0:b0_1_1",
            chapterId: "ch-36",
            sortOrder: 1,
            level: 6,
            parentItemId: "batch_0:b0_1",
            title: "36节子卡",
          }),
        ],
      },
    ];

    const deck = buildCardDeck(collidingGroups);
    expect(deck).toHaveLength(5);

    // Level-6 parent resolution stays strictly within the same chapter
    expect(deck[1].parentItem?.chapterId).toBe("ch-33");
    expect(deck[1].parentItem?.title).toBe("33节母卡");
    expect(deck[4].parentItem?.chapterId).toBe("ch-36");
    expect(deck[4].parentItem?.title).toBe("36节母卡");

    // Composite card keys and DOM IDs never collide across chapters
    expect(deck[0].cardKey).not.toBe(deck[3].cardKey);
    expect(makeNoteDomId("ch-33", "batch_0:b0_1")).not.toBe(makeNoteDomId("ch-36", "batch_0:b0_1"));
    expect(makeCardDomId("ch-33", "batch_0:b0_1")).not.toBe(makeCardDomId("ch-36", "batch_0:b0_1"));

    // Chapter-scoped lookup targets ch-36 instead of snapping back to ch-33
    expect(findCardIndexByItemId(deck, "batch_0:b0_1", "ch-33")).toBe(0);
    expect(findCardIndexByItemId(deck, "batch_0:b0_1", "ch-36")).toBe(3);
    expect(findCardIndexByItemId(deck, "batch_0:b0_only_33", "ch-36")).toBe(-1);

    // Anchor restoration honors chapterId before anchorId and never jumps across chapters
    expect(
      resolveInitialCardIndex(deck, {
        bookHash: "h",
        chapterId: "ch-36",
        anchorId: "batch_0:b0_1",
        offsetRatio: 0.7,
      }),
    ).toBe(3);
    expect(
      resolveInitialCardIndex(deck, {
        bookHash: "h",
        chapterId: "ch-36",
        anchorId: "batch_0:b0_only_33",
        offsetRatio: 0.7,
      }),
    ).toBe(3);
  });

  it("handles plain ArrowLeft/ArrowRight/PageUp/PageDown and A/D in card mode while yielding to inputs/overlays/IME/scroll keys", () => {
    const makeKey = (
      key: string,
      opts?: {
        code?: string;
        ctrlKey?: boolean;
        metaKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        isComposing?: boolean;
        defaultPrevented?: boolean;
        targetTag?: string;
        isContentEditable?: boolean;
      },
    ) => ({
      key,
      code: opts?.code,
      ctrlKey: Boolean(opts?.ctrlKey),
      metaKey: Boolean(opts?.metaKey),
      altKey: Boolean(opts?.altKey),
      shiftKey: Boolean(opts?.shiftKey),
      isComposing: Boolean(opts?.isComposing),
      defaultPrevented: Boolean(opts?.defaultPrevented),
      target: opts?.targetTag
        ? { tagName: opts.targetTag, isContentEditable: Boolean(opts.isContentEditable) }
        : { tagName: "DIV" },
      preventDefault: vi.fn(),
    });

    const active = { enabled: true, blockedByOverlay: false };

    expect(resolveCardNavigationDelta(makeKey("ArrowLeft"), active)).toBe(-1);
    expect(resolveCardNavigationDelta(makeKey("PageUp"), active)).toBe(-1);
    expect(resolveCardNavigationDelta(makeKey("a", { code: "KeyA" }), active)).toBe(-1);
    expect(resolveCardNavigationDelta(makeKey("A", { code: "KeyA" }), active)).toBe(-1);
    expect(resolveCardNavigationDelta(makeKey("ArrowRight"), active)).toBe(1);
    expect(resolveCardNavigationDelta(makeKey("PageDown"), active)).toBe(1);
    expect(resolveCardNavigationDelta(makeKey("d", { code: "KeyD" }), active)).toBe(1);
    expect(resolveCardNavigationDelta(makeKey("D", { code: "KeyD" }), active)).toBe(1);

    // Fallback when Windows IME emits Process + KeyA/KeyD on non-editable targets
    expect(resolveCardNavigationDelta(makeKey("Process", { code: "KeyA" }), active)).toBe(-1);
    expect(resolveCardNavigationDelta(makeKey("Process", { code: "KeyD" }), active)).toBe(1);
    expect(resolveCardNavigationDelta(makeKey("Process", { code: "KeyW" }), active)).toBe(0);

    // Yield during active IME composition or already-handled events
    expect(
      resolveCardNavigationDelta(makeKey("a", { code: "KeyA", isComposing: true }), active),
    ).toBe(0);
    expect(
      resolveCardNavigationDelta(makeKey("Process", { code: "KeyD", isComposing: true }), active),
    ).toBe(0);
    expect(
      resolveCardNavigationDelta(makeKey("d", { code: "KeyD", defaultPrevented: true }), active),
    ).toBe(0);

    // Preserve vertical scroll, space, and unrelated letter keys
    for (const scrollKey of ["ArrowUp", "ArrowDown", " ", "Enter", "j", "k", "w", "s"]) {
      expect(resolveCardNavigationDelta(makeKey(scrollKey), active)).toBe(0);
    }

    // Ignore modified key combinations (e.g. Ctrl+A select-all, Shift+A, Alt+D, Cmd+D)
    expect(resolveCardNavigationDelta(makeKey("ArrowRight", { ctrlKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("ArrowLeft", { altKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("ArrowRight", { shiftKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("a", { ctrlKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("A", { shiftKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("d", { ctrlKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("d", { metaKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("d", { altKey: true }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("D", { shiftKey: true }), active)).toBe(0);

    // Yield in editable controls (e.g. AI textarea, search box, settings input, select)
    expect(resolveCardNavigationDelta(makeKey("ArrowRight", { targetTag: "TEXTAREA" }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("ArrowLeft", { targetTag: "INPUT" }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("a", { targetTag: "TEXTAREA" }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("d", { targetTag: "INPUT" }), active)).toBe(0);
    expect(resolveCardNavigationDelta(makeKey("d", { targetTag: "SELECT" }), active)).toBe(0);
    expect(
      resolveCardNavigationDelta(makeKey("Process", { code: "KeyA", targetTag: "TEXTAREA" }), active),
    ).toBe(0);
    expect(
      resolveCardNavigationDelta(
        makeKey("ArrowRight", { targetTag: "DIV", isContentEditable: true }),
        active,
      ),
    ).toBe(0);
    expect(
      resolveCardNavigationDelta(
        makeKey("d", { targetTag: "DIV", isContentEditable: true }),
        active,
      ),
    ).toBe(0);

    // Yield when disabled or when a blocking overlay is open
    expect(
      resolveCardNavigationDelta(makeKey("ArrowRight"), { enabled: false, blockedByOverlay: false }),
    ).toBe(0);
    expect(
      resolveCardNavigationDelta(makeKey("d"), { enabled: false, blockedByOverlay: false }),
    ).toBe(0);
    expect(
      resolveCardNavigationDelta(makeKey("ArrowRight"), { enabled: true, blockedByOverlay: true }),
    ).toBe(0);
    expect(
      resolveCardNavigationDelta(makeKey("a"), { enabled: true, blockedByOverlay: true }),
    ).toBe(0);
  });
});
