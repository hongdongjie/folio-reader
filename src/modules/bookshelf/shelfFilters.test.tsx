import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Book } from "@/contracts/domain";
import { BookCover } from "./BookCover";
import { BookContextMenu, ShelfGroupBar } from "./index";
import {
  DEFAULT_GROUP_ID,
  DEFAULT_GROUP_LABEL,
  DONE_GROUP_ID,
  collectActiveGroups,
  collectAllCustomGroups,
  countDefaultBooks,
  countDoneBooks,
  filterShelfBooks,
  getDisplayGroupName,
  isBookDone,
  resolveImportGroupName,
} from "./shelfFilters";

function makeBook(overrides: Partial<Book> & { id: string; title: string }): Book {
  return {
    fileHash: `hash_${overrides.id}`,
    author: "测试作者",
    publisher: "",
    language: "zh-CN",
    coverPath: null,
    epubPath: `books/${overrides.id}.epub`,
    groupName: "",
    completed: false,
    lastView: "auto",
    readingProgress: 0.25,
    epubCfi: null,
    summaryAnchor: null,
    indexedAt: null,
    createdAt: "2026-11-28T00:00:00Z",
    updatedAt: "2026-11-28T00:00:00Z",
    lastOpenedAt: null,
    totalChapters: 4,
    summarizedChapters: 0,
    cardCount: 0,
    ...overrides,
  };
}

describe("bookshelf default/custom/done group filtering and menu contracts", () => {
  const sampleBooks: Book[] = [
    makeBook({ id: "b0", title: "系统之美", groupName: "", summarizedChapters: 2, completed: false }),
    makeBook({ id: "b1", title: "债务危机", groupName: "精读", summarizedChapters: 3, completed: false }),
    makeBook({ id: "b2", title: "芯片战争", groupName: "精读", summarizedChapters: 1, completed: true }),
    makeBook({ id: "b3", title: "三体", groupName: "小说", summarizedChapters: 0, completed: false }),
    makeBook({ id: "b4", title: "旧完结书", groupName: "Done", summarizedChapters: 0, completed: false }),
    makeBook({ id: "b5", title: "默认标签书", groupName: "默认", summarizedChapters: 0, completed: false }),
  ];

  it("shows only ungrouped active books in 默认, excluding books in other groups and done books", () => {
    expect(isBookDone(sampleBooks[0])).toBe(false);
    expect(isBookDone(sampleBooks[1])).toBe(false);
    expect(isBookDone(sampleBooks[2])).toBe(true);
    expect(isBookDone(sampleBooks[4])).toBe(true);

    expect(countDoneBooks(sampleBooks)).toBe(2);
    expect(countDefaultBooks(sampleBooks)).toBe(2);
    expect(collectActiveGroups(sampleBooks)).toEqual(["精读", "小说"]);
    expect(collectAllCustomGroups(sampleBooks)).toEqual(["精读", "小说"]);
    expect(getDisplayGroupName(sampleBooks[4])).toBe("");
    expect(getDisplayGroupName(sampleBooks[5])).toBe("");

    const defaultActive = filterShelfBooks(sampleBooks, {
      filter: "all",
      activeGroup: DEFAULT_GROUP_ID,
      query: "",
    });
    expect(defaultActive.map((b) => b.id)).toEqual(["b0", "b5"]);

    const defaultSummarized = filterShelfBooks(sampleBooks, {
      filter: "summarized",
      activeGroup: DEFAULT_GROUP_ID,
      query: "",
    });
    expect(defaultSummarized.map((b) => b.id)).toEqual(["b0"]);

    const intensiveActive = filterShelfBooks(sampleBooks, {
      filter: "all",
      activeGroup: "精读",
      query: "",
    });
    expect(intensiveActive.map((b) => b.id)).toEqual(["b1"]);

    const doneBooks = filterShelfBooks(sampleBooks, {
      filter: "all",
      activeGroup: DONE_GROUP_ID,
      query: "",
    });
    expect(doneBooks.map((b) => b.id)).toEqual(["b2", "b4"]);

    const doneSummarized = filterShelfBooks(sampleBooks, {
      filter: "summarized",
      activeGroup: DONE_GROUP_ID,
      query: "",
    });
    expect(doneSummarized.map((b) => b.id)).toEqual(["b2"]);

    const doneReading = filterShelfBooks(sampleBooks, {
      filter: "reading",
      activeGroup: DONE_GROUP_ID,
      query: "",
    });
    expect(doneReading.map((b) => b.id)).toEqual(["b4"]);
  });

  it("removes a book from 默认 once assigned to another group and restores it when moved back", () => {
    const movedToGemini = sampleBooks.map((b) =>
      b.id === "b0" ? { ...b, groupName: "gemini" } : b,
    );
    expect(collectActiveGroups(movedToGemini)).toEqual(["gemini", "精读", "小说"]);
    expect(
      filterShelfBooks(movedToGemini, {
        filter: "all",
        activeGroup: DEFAULT_GROUP_ID,
        query: "",
      }).map((b) => b.id),
    ).toEqual(["b5"]);
    expect(
      filterShelfBooks(movedToGemini, {
        filter: "all",
        activeGroup: "gemini",
        query: "",
      }).map((b) => b.id),
    ).toEqual(["b0"]);

    const movedBack = movedToGemini.map((b) =>
      b.id === "b0" ? { ...b, groupName: "" } : b,
    );
    expect(collectActiveGroups(movedBack)).toEqual(["精读", "小说"]);
    expect(
      filterShelfBooks(movedBack, {
        filter: "all",
        activeGroup: DEFAULT_GROUP_ID,
        query: "",
      }).map((b) => b.id),
    ).toEqual(["b0", "b5"]);
  });

  it("drops a custom group from active pills once all its books are marked completed and restores it when unmarked", () => {
    const allIntensiveDone = sampleBooks.map((b) =>
      b.id === "b1" ? { ...b, completed: true } : b,
    );
    expect(collectActiveGroups(allIntensiveDone)).toEqual(["小说"]);
    expect(collectAllCustomGroups(allIntensiveDone)).toEqual(["精读", "小说"]);
    expect(
      filterShelfBooks(allIntensiveDone, {
        filter: "all",
        activeGroup: DEFAULT_GROUP_ID,
        query: "",
      }).map((b) => b.id),
    ).toEqual(["b0", "b5"]);

    const restored = allIntensiveDone.map((b) =>
      b.id === "b1" ? { ...b, completed: false } : b,
    );
    expect(collectActiveGroups(restored)).toEqual(["精读", "小说"]);
    expect(
      filterShelfBooks(restored, {
        filter: "all",
        activeGroup: "精读",
        query: "",
      }).map((b) => b.id),
    ).toEqual(["b1"]);
  });

  it("never assigns newly imported books into 默认 or done", () => {
    expect(resolveImportGroupName(DEFAULT_GROUP_ID)).toBeUndefined();
    expect(resolveImportGroupName(DEFAULT_GROUP_LABEL)).toBeUndefined();
    expect(resolveImportGroupName(DONE_GROUP_ID)).toBeUndefined();
    expect(resolveImportGroupName("done")).toBeUndefined();
    expect(resolveImportGroupName("Done")).toBeUndefined();
    expect(resolveImportGroupName("精读")).toBe("精读");
  });

  it("renders ShelfGroupBar with 默认 and done tab, and toggles BookContextMenu label by completion state", () => {
    const barHtml = renderToStaticMarkup(
      <ShelfGroupBar
        activeGroup={DONE_GROUP_ID}
        activeGroups={["精读", "小说"]}
        doneCount={2}
        filteredCount={2}
        onSelectGroup={() => {}}
      />,
    );
    expect(barHtml).toContain(`>${DEFAULT_GROUP_LABEL}<`);
    expect(barHtml).not.toContain("全部分组");
    expect(barHtml).toContain("精读");
    expect(barHtml).toContain("小说");
    expect(barHtml).toContain("group-pill-done active");
    expect(barHtml).toContain(">done<");
    expect(barHtml).toContain('class="group-pill-count folio-tabular">2<');

    const activeMenuHtml = renderToStaticMarkup(
      <BookContextMenu
        book={sampleBooks[1]}
        x={10}
        y={20}
        onReadEpub={() => {}}
        onGenerateSummary={() => {}}
        onToggleDone={() => {}}
        onEditGroup={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(activeMenuHtml).toContain("标记为完结");
    expect(activeMenuHtml).not.toContain("取消完结");

    const doneMenuHtml = renderToStaticMarkup(
      <BookContextMenu
        book={sampleBooks[2]}
        x={10}
        y={20}
        onReadEpub={() => {}}
        onGenerateSummary={() => {}}
        onToggleDone={() => {}}
        onEditGroup={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(doneMenuHtml).toContain("取消完结");
    expect(doneMenuHtml).not.toContain("标记为完结");

    const mdCoverHtml = renderToStaticMarkup(
      <BookCover book={makeBook({ id: "md1", title: "论文精读", sourceFormat: "markdown" })} />,
    );
    expect(mdCoverHtml).toContain('class="book-format-badge"');
    expect(mdCoverHtml).toContain(">MD<");

    const epubCoverHtml = renderToStaticMarkup(
      <BookCover book={makeBook({ id: "ep1", title: "普通电子书", sourceFormat: "epub" })} />,
    );
    expect(epubCoverHtml).not.toContain('class="book-format-badge"');
  });
});
