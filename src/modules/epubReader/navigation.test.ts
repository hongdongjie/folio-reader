import { describe, expect, it, vi } from "vitest";
import type { Chapter } from "@/contracts/domain";
import type { FoliateBook } from "foliate-js/view.js";
import {
  findSectionIndexByHref,
  getLinearSectionNavInfo,
  matchChapterForRelocate,
  normalizeTocLabel,
  resolveAdjacentEpubChapterTarget,
  resolveChapterNavTarget,
  resolveEpubChapterNavigationDelta,
  resolveEpubNavTarget,
} from "./navigation";
import {
  FOLIO_SCROLL_NAV_ATTR,
  mountInFlowScrollNav,
  syncInFlowScrollNav,
} from "./scrollNavDom";

function makeMockBook(
  sectionIds: Array<string | { id: string; linear?: string }>,
  toc: FoliateBook["toc"] = [],
): FoliateBook {
  const sections = sectionIds.map((entry) =>
    typeof entry === "string" ? { id: entry } : entry,
  );
  return {
    sections,
    toc,
    resolveHref(href: string) {
      const [rawPath] = href.split("#");
      const decoded = decodeURI(rawPath);
      const index = sections.findIndex((s) => s.id === decoded);
      if (index < 0) return null;
      return { index };
    },
  };
}

function makeChapter(overrides: Partial<Chapter> & Pick<Chapter, "id" | "spineIndex" | "spineHref" | "title">): Chapter {
  return {
    bookId: "book-1",
    depth: 0,
    fromToc: true,
    blockCount: 10,
    summarized: false,
    ...overrides,
  };
}

describe("EPUB TOC & scroll navigation resolution", () => {
  it("normalizes CJK ideographic spaces (U+3000) and NBSP", () => {
    expect(normalizeTocLabel("序言\u3000这就是你所需要的")).toBe("序言 这就是你所需要的");
    expect(normalizeTocLabel("第6章\u00a0第五课\u3000富人的投资")).toBe("第6章 第五课 富人的投资");
  });

  it("resolves OPF-relative spineHref against OEBPS-prefixed foliate-js sections and preserves fragment anchors", () => {
    // Mirrors the real EPUB structure of 《富爸爸穷爸爸》 where OPF is in OEBPS/content.opf
    const book = makeMockBook(
      [
        "OEBPS/cover1.html",
        "OEBPS/text00000.html",
        "OEBPS/text00001.html",
        "OEBPS/text00002.html",
        "OEBPS/text00003.html",
        "OEBPS/text00004.html",
        "OEBPS/text00005.html",
        "OEBPS/text00010.html",
      ],
      [
        { label: "版权页", href: "OEBPS/text00001.html" },
        { label: "目录", href: "OEBPS/text00002.html" },
        { label: "序言\u3000这就是你所需要的", href: "OEBPS/text00003.html" },
        {
          label: "第一部分\u3000课程",
          href: "OEBPS/text00005.html",
          subitems: [
            { label: "第1章\u3000富爸爸，穷爸爸", href: "OEBPS/text00005.html#ch1-back" },
          ],
        },
        { label: "第6章\u3000第五课\u3000富人的投资", href: "OEBPS/text00010.html" },
      ],
    );

    const chapters: Chapter[] = [
      makeChapter({ id: "ch-copy", spineIndex: 2, spineHref: "text00001.html", title: "版权页" }),
      makeChapter({ id: "ch-toc", spineIndex: 3, spineHref: "text00002.html", title: "目录" }),
      makeChapter({ id: "ch-preface", spineIndex: 4, spineHref: "text00003.html", title: "序言 这就是你所需要的" }),
      makeChapter({ id: "ch-part1", spineIndex: 6, spineHref: "text00005.html", title: "第一部分 课程" }),
      makeChapter({ id: "ch-1", spineIndex: 6, spineHref: "text00005.html", title: "第1章 富爸爸，穷爸爸", depth: 1 }),
      makeChapter({ id: "ch-6", spineIndex: 7, spineHref: "text00010.html", title: "第6章 第五课 富人的投资", depth: 1 }),
    ];

    // Raw OPF-relative href previously returned null in foliate-js
    expect(book.resolveHref?.("text00010.html")).toBeNull();

    // Now resolves to full ZIP-root href and preserves #ch1-back fragment
    expect(resolveChapterNavTarget(book, chapters[5], chapters)).toBe("OEBPS/text00010.html");
    expect(resolveChapterNavTarget(book, chapters[3], chapters)).toBe("OEBPS/text00005.html");
    expect(resolveChapterNavTarget(book, chapters[4], chapters)).toBe("OEBPS/text00005.html#ch1-back");

    // External navigation (Citation Peek / FindBar) also resolves OPF-relative spineHref
    expect(resolveEpubNavTarget(book, { spineHref: "text00010.html" })).toBe(7);
    expect(resolveEpubNavTarget(book, { spineHref: "text00005.html#ch1-back" })).toBe(
      "OEBPS/text00005.html#ch1-back",
    );
    expect(resolveEpubNavTarget(book, { cfi: "epubcfi(/6/10!/4)", spineHref: "text00010.html" })).toBe(
      "epubcfi(/6/10!/4)",
    );
  });

  it("handles EPUB 3 where foliate-js includes nav.xhtml in sections while Rust skipped it", () => {
    const book = makeMockBook(
      [
        { id: "OEBPS/nav.xhtml" },
        { id: "OEBPS/text/ch1.xhtml" },
        { id: "OEBPS/text/ch2.xhtml" },
      ],
      [
        { label: "第一章 债务周期", href: "OEBPS/text/ch1.xhtml#sec1" },
        { label: "第一节 去杠杆机制", href: "OEBPS/text/ch1.xhtml#sec2" },
        { label: "第二章 政策工具", href: "OEBPS/text/ch2.xhtml" },
      ],
    );

    const chapters: Chapter[] = [
      makeChapter({ id: "c1", spineIndex: 0, spineHref: "text/ch1.xhtml", title: "第一章 债务周期" }),
      makeChapter({ id: "c1s1", spineIndex: 0, spineHref: "text/ch1.xhtml", title: "第一节 去杠杆机制" }),
      makeChapter({ id: "c2", spineIndex: 1, spineHref: "text/ch2.xhtml", title: "第二章 政策工具" }),
    ];

    expect(findSectionIndexByHref(book, "text/ch2.xhtml")).toBe(2);
    expect(resolveChapterNavTarget(book, chapters[1], chapters)).toBe("OEBPS/text/ch1.xhtml#sec2");
    expect(resolveChapterNavTarget(book, chapters[2], chapters)).toBe("OEBPS/text/ch2.xhtml");
  });

  it("matches relocate events using detail.section.current and unicode-space tocItem labels", () => {
    const book = makeMockBook([
      "OEBPS/cover1.html",
      "OEBPS/text00003.html",
      "OEBPS/text00005.html",
      "OEBPS/text00010.html",
    ]);
    const chapters: Chapter[] = [
      makeChapter({ id: "ch-preface", spineIndex: 1, spineHref: "text00003.html", title: "序言 这就是你所需要的" }),
      makeChapter({ id: "ch-part1", spineIndex: 2, spineHref: "text00005.html", title: "第一部分 课程" }),
      makeChapter({ id: "ch-1", spineIndex: 2, spineHref: "text00005.html", title: "第1章 富爸爸，穷爸爸" }),
      makeChapter({ id: "ch-6", spineIndex: 3, spineHref: "text00010.html", title: "第6章 第五课 富人的投资" }),
    ];

    // foliate-js emits `section: { current, total }` rather than top-level `index`
    const matchedPreface = matchChapterForRelocate(
      chapters,
      {
        section: { current: 1, total: 4 },
        tocItem: { label: "序言\u3000这就是你所需要的", href: "OEBPS/text00003.html" },
      },
      book,
    );
    expect(matchedPreface?.id).toBe("ch-preface");

    // Fragment-level tocItem inside shared spine document picks the exact chapter
    const matchedCh1 = matchChapterForRelocate(
      chapters,
      {
        section: { current: 2, total: 4 },
        tocItem: { label: "第1章\u3000富爸爸，穷爸爸", href: "OEBPS/text00005.html#ch1-back" },
      },
      book,
    );
    expect(matchedCh1?.id).toBe("ch-1");

    // Relocate without tocItem still resolves by section.current -> section.id
    const matchedCh6 = matchChapterForRelocate(
      chapters,
      { section: { current: 3, total: 4 } },
      book,
    );
    expect(matchedCh6?.id).toBe("ch-6");
  });

  it("computes scroll-mode prev/next linear section navigation while skipping non-linear sections", () => {
    const book = makeMockBook([
      { id: "OEBPS/cover.xhtml", linear: "no" },
      { id: "OEBPS/ch1.xhtml" },
      { id: "OEBPS/footnote.xhtml", linear: "no" },
      { id: "OEBPS/ch2.xhtml" },
      { id: "OEBPS/ch3.xhtml" },
    ]);
    const chapters: Chapter[] = [
      makeChapter({ id: "c1", spineIndex: 0, spineHref: "ch1.xhtml", title: "第一章" }),
      makeChapter({ id: "c2", spineIndex: 1, spineHref: "ch2.xhtml", title: "第二章" }),
      makeChapter({ id: "c3", spineIndex: 2, spineHref: "ch3.xhtml", title: "第三章" }),
    ];

    const atFirst = getLinearSectionNavInfo(book, 1, chapters);
    expect(atFirst.prevSectionIndex).toBeNull();
    expect(atFirst.nextSectionIndex).toBe(3);
    expect(atFirst.currentOrdinal).toBe(1);
    expect(atFirst.totalLinearSections).toBe(3);
    expect(atFirst.nextTitle).toBe("第二章");

    const atMiddle = getLinearSectionNavInfo(book, 3, chapters);
    expect(atMiddle.prevSectionIndex).toBe(1);
    expect(atMiddle.nextSectionIndex).toBe(4);
    expect(atMiddle.currentOrdinal).toBe(2);
    expect(atMiddle.prevTitle).toBe("第一章");
    expect(atMiddle.nextTitle).toBe("第三章");

    const atLast = getLinearSectionNavInfo(book, 4, chapters);
    expect(atLast.prevSectionIndex).toBe(3);
    expect(atLast.nextSectionIndex).toBeNull();
    expect(atLast.currentOrdinal).toBe(3);
  });

  it("mounts in-flow scroll nav as sibling of body on documentElement, updates titles, and dispatches step clicks", () => {
    class MockEl {
      tagName: string;
      namespaceURI: string | null;
      attrs = new Map<string, string>();
      children: MockEl[] = [];
      parentNode: MockEl | null = null;
      listeners = new Map<string, Array<(e: Event) => void>>();
      textContent = "";
      disabled = false;
      title = "";

      constructor(tag: string, ns: string | null = "http://www.w3.org/1999/xhtml") {
        this.tagName = tag;
        this.namespaceURI = ns;
      }
      setAttribute(name: string, val: string) {
        this.attrs.set(name, val);
      }
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null;
      }
      appendChild(child: MockEl) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      removeChild(child: MockEl) {
        this.children = this.children.filter((c) => c !== child);
        child.parentNode = null;
        return child;
      }
      remove() {
        this.parentNode?.removeChild(this);
      }
      addEventListener(type: string, fn: (e: Event) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (e: Event) => void) {
        const list = this.listeners.get(type) ?? [];
        this.listeners.set(
          type,
          list.filter((x) => x !== fn),
        );
      }
      dispatch(type: string) {
        const ev = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as Event;
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
      querySelector(selector: string): MockEl | null {
        const matchAttr = selector.match(/^([a-z]+)?\[([^=\]]+)="([^"]+)"\]$/i);
        const walk = (node: MockEl): MockEl | null => {
          for (const child of node.children) {
            if (matchAttr) {
              const [, tag, attr, val] = matchAttr;
              if ((!tag || child.tagName === tag) && child.getAttribute(attr) === val) {
                return child;
              }
            }
            const nested = walk(child);
            if (nested) return nested;
          }
          return null;
        };
        return walk(this);
      }
    }

    const htmlEl = new MockEl("html");
    const bodyEl = new MockEl("body");
    htmlEl.appendChild(bodyEl);
    const mockDoc = {
      documentElement: htmlEl,
      body: bodyEl,
      createElement: (tag: string) => new MockEl(tag, null),
      createElementNS: (ns: string, tag: string) => new MockEl(tag, ns),
    } as unknown as Document;

    const onStep = vi.fn();
    const cleanup = mountInFlowScrollNav(
      mockDoc,
      {
        currentSectionIndex: 1,
        prevSectionIndex: null,
        nextSectionIndex: 2,
        currentOrdinal: 1,
        totalLinearSections: 5,
        prevTitle: null,
        nextTitle: "第二章",
      },
      onStep,
    );

    // Mounted on <html> after <body>, NEVER inside <body>
    expect(bodyEl.children).toHaveLength(0);
    expect(htmlEl.children).toHaveLength(2);
    const navEl = htmlEl.querySelector(`[${FOLIO_SCROLL_NAV_ATTR}="true"]`);
    expect(navEl).not.toBeNull();

    const prevBtn = navEl!.querySelector('button[data-folio-nav-dir="prev"]')!;
    const nextBtn = navEl!.querySelector('button[data-folio-nav-dir="next"]')!;
    const metaEl = navEl!.querySelector('[data-folio-nav-meta="true"]')!;
    expect(prevBtn.disabled).toBe(true);
    expect(prevBtn.title).toBe("上一页 (A)");
    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.title).toBe("下一页：第二章 (D)");
    expect(prevBtn.children.some((c) => c.tagName === "kbd" && c.textContent === "A")).toBe(true);
    expect(nextBtn.children.some((c) => c.tagName === "kbd" && c.textContent === "D")).toBe(true);
    expect(metaEl.textContent).toBe("第 1 / 5 节");

    prevBtn.dispatch("click");
    nextBtn.dispatch("click");
    expect(onStep).toHaveBeenCalledTimes(1);
    expect(onStep).toHaveBeenCalledWith(1);

    syncInFlowScrollNav(mockDoc, {
      currentSectionIndex: 2,
      prevSectionIndex: 1,
      nextSectionIndex: 3,
      currentOrdinal: 2,
      totalLinearSections: 5,
      prevTitle: "第一章",
      nextTitle: "第三章",
    });
    expect(prevBtn.disabled).toBe(false);
    expect(prevBtn.title).toBe("上一页：第一章 (A)");
    expect(nextBtn.title).toBe("下一页：第三章 (D)");
    expect(metaEl.textContent).toBe("第 2 / 5 节");

    cleanup();
    expect(htmlEl.children).toHaveLength(1);
  });

  it("handles plain A/D keys for EPUB chapter switching while yielding to inputs, overlays, modifiers, repeat, and scroll keys", () => {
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
        targetTag?: string;
        isContentEditable?: boolean;
        role?: string;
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
      target: {
        tagName: opts?.targetTag ?? "BODY",
        isContentEditable: Boolean(opts?.isContentEditable),
        getAttribute: (name: string) => (name === "role" ? opts?.role ?? null : null),
      },
      preventDefault: vi.fn(),
    });

    const active = { enabled: true, blockedByOverlay: false };

    // Plain A / D (including CapsLock uppercase without Shift)
    expect(resolveEpubChapterNavigationDelta(makeKey("a", { code: "KeyA" }), active)).toBe(-1);
    expect(resolveEpubChapterNavigationDelta(makeKey("A", { code: "KeyA" }), active)).toBe(-1);
    expect(resolveEpubChapterNavigationDelta(makeKey("d", { code: "KeyD" }), active)).toBe(1);
    expect(resolveEpubChapterNavigationDelta(makeKey("D", { code: "KeyD" }), active)).toBe(1);

    // Windows IME fallback when key="Process" with physical KeyA/KeyD on non-editable targets
    expect(resolveEpubChapterNavigationDelta(makeKey("Process", { code: "KeyA" }), active)).toBe(-1);
    expect(resolveEpubChapterNavigationDelta(makeKey("Process", { code: "KeyD" }), active)).toBe(1);
    expect(resolveEpubChapterNavigationDelta(makeKey("Process", { code: "KeyW" }), active)).toBe(0);

    // Suppress auto-repeat, active IME composition, and already-handled events
    expect(resolveEpubChapterNavigationDelta(makeKey("d", { repeat: true }), active)).toBe(0);
    expect(resolveEpubChapterNavigationDelta(makeKey("a", { repeat: true }), active)).toBe(0);
    expect(
      resolveEpubChapterNavigationDelta(makeKey("a", { code: "KeyA", isComposing: true }), active),
    ).toBe(0);
    expect(
      resolveEpubChapterNavigationDelta(
        makeKey("Process", { code: "KeyD", isComposing: true }),
        active,
      ),
    ).toBe(0);
    expect(
      resolveEpubChapterNavigationDelta(makeKey("d", { defaultPrevented: true }), active),
    ).toBe(0);

    // Preserve scrolling, arrows, page keys, Tab, Space, and unrelated letters
    for (const untouched of [
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "PageUp",
      "PageDown",
      " ",
      "Enter",
      "Tab",
      "w",
      "s",
      "j",
      "k",
    ]) {
      expect(resolveEpubChapterNavigationDelta(makeKey(untouched), active)).toBe(0);
    }

    // Ignore modified key combinations (e.g. Ctrl+A select-all, Shift+D, Alt+A, Cmd+D)
    expect(resolveEpubChapterNavigationDelta(makeKey("a", { ctrlKey: true }), active)).toBe(0);
    expect(resolveEpubChapterNavigationDelta(makeKey("d", { ctrlKey: true }), active)).toBe(0);
    expect(resolveEpubChapterNavigationDelta(makeKey("d", { metaKey: true }), active)).toBe(0);
    expect(resolveEpubChapterNavigationDelta(makeKey("a", { altKey: true }), active)).toBe(0);
    expect(resolveEpubChapterNavigationDelta(makeKey("D", { shiftKey: true }), active)).toBe(0);

    // Yield in editable controls (AI chat textarea, search input, typography select, textbox)
    expect(resolveEpubChapterNavigationDelta(makeKey("a", { targetTag: "TEXTAREA" }), active)).toBe(
      0,
    );
    expect(resolveEpubChapterNavigationDelta(makeKey("d", { targetTag: "INPUT" }), active)).toBe(0);
    expect(resolveEpubChapterNavigationDelta(makeKey("d", { targetTag: "SELECT" }), active)).toBe(0);
    expect(
      resolveEpubChapterNavigationDelta(
        makeKey("Process", { code: "KeyD", targetTag: "TEXTAREA" }),
        active,
      ),
    ).toBe(0);
    expect(
      resolveEpubChapterNavigationDelta(
        makeKey("d", { targetTag: "DIV", isContentEditable: true }),
        active,
      ),
    ).toBe(0);
    expect(
      resolveEpubChapterNavigationDelta(
        makeKey("a", { targetTag: "DIV", role: "textbox" }),
        active,
      ),
    ).toBe(0);

    // Yield when disabled or blocked by overlays
    expect(
      resolveEpubChapterNavigationDelta(makeKey("d"), { enabled: false, blockedByOverlay: false }),
    ).toBe(0);
    expect(
      resolveEpubChapterNavigationDelta(makeKey("a"), { enabled: true, blockedByOverlay: true }),
    ).toBe(0);
  });

  it("resolves adjacent EPUB chapter targets for both multi-section and single-section fragment EPUBs", () => {
    const multiBook = makeMockBook([
      { id: "OEBPS/cover.xhtml", linear: "no" },
      { id: "OEBPS/ch1.xhtml" },
      { id: "OEBPS/footnote.xhtml", linear: "no" },
      { id: "OEBPS/ch2.xhtml" },
      { id: "OEBPS/ch3.xhtml" },
    ]);
    const multiChapters: Chapter[] = [
      makeChapter({ id: "c1", spineIndex: 0, spineHref: "ch1.xhtml", title: "第一章" }),
      makeChapter({ id: "c2", spineIndex: 1, spineHref: "ch2.xhtml", title: "第二章" }),
      makeChapter({ id: "c3", spineIndex: 2, spineHref: "ch3.xhtml", title: "第三章" }),
    ];

    // Skips non-linear sections and returns null at boundaries
    expect(resolveAdjacentEpubChapterTarget(multiBook, 1, multiChapters, "c1", -1)).toBeNull();
    expect(resolveAdjacentEpubChapterTarget(multiBook, 1, multiChapters, "c1", 1)).toEqual({
      target: 3,
      title: "第二章",
    });
    expect(resolveAdjacentEpubChapterTarget(multiBook, 3, multiChapters, "c2", -1)).toEqual({
      target: 1,
      title: "第一章",
    });
    expect(resolveAdjacentEpubChapterTarget(multiBook, 4, multiChapters, "c3", 1)).toBeNull();

    // Resolves current section from currentChapterId when currentSectionIndex is null
    expect(resolveAdjacentEpubChapterTarget(multiBook, null, multiChapters, "c2", 1)).toEqual({
      target: 4,
      title: "第三章",
    });

    // Single-section EPUB with multiple #fragment TOC chapters falls back to chapter list
    const singleBook = makeMockBook(
      [{ id: "OEBPS/all.xhtml" }],
      [
        { label: "第一章", href: "OEBPS/all.xhtml#ch1" },
        { label: "第二章", href: "OEBPS/all.xhtml#ch2" },
        { label: "第三章", href: "OEBPS/all.xhtml#ch3" },
      ],
    );
    const singleChapters: Chapter[] = [
      makeChapter({ id: "s1", spineIndex: 0, spineHref: "all.xhtml", title: "第一章" }),
      makeChapter({ id: "s2", spineIndex: 0, spineHref: "all.xhtml", title: "第二章" }),
      makeChapter({ id: "s3", spineIndex: 0, spineHref: "all.xhtml", title: "第三章" }),
    ];

    expect(resolveAdjacentEpubChapterTarget(singleBook, 0, singleChapters, "s1", -1)).toBeNull();
    expect(resolveAdjacentEpubChapterTarget(singleBook, 0, singleChapters, "s1", 1)).toEqual({
      target: "OEBPS/all.xhtml#ch2",
      title: "第二章",
      chapterId: "s2",
    });
    expect(resolveAdjacentEpubChapterTarget(singleBook, 0, singleChapters, "s2", -1)).toEqual({
      target: "OEBPS/all.xhtml#ch1",
      title: "第一章",
      chapterId: "s1",
    });
    expect(resolveAdjacentEpubChapterTarget(singleBook, 0, singleChapters, "s3", 1)).toBeNull();
  });
});
