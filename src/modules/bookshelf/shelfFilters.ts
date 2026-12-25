import type { Book } from "@/contracts/domain";

export type ShelfFilter = "all" | "summarized" | "reading";

export const DEFAULT_GROUP_ID = "__default__";
export const DEFAULT_GROUP_LABEL = "默认";
export const DONE_GROUP_ID = "__done__";
export const DONE_GROUP_LABEL = "done";

export function isDoneGroupName(groupName: string | null | undefined): boolean {
  return (groupName ?? "").trim().toLowerCase() === DONE_GROUP_LABEL;
}

export function isDefaultGroupName(groupName: string | null | undefined): boolean {
  return (groupName ?? "").trim() === DEFAULT_GROUP_LABEL;
}

export function isBookDone(book: Pick<Book, "completed" | "groupName">): boolean {
  return Boolean(book.completed) || isDoneGroupName(book.groupName);
}

/**
 * Returns the user's non-reserved display group name for a book.
 * Legacy books stored with groupName="done" or reserved "默认" return "".
 */
export function getDisplayGroupName(book: Pick<Book, "groupName">): string {
  const trimmed = (book.groupName ?? "").trim();
  return isDoneGroupName(trimmed) || isDefaultGroupName(trimmed) ? "" : trimmed;
}

/**
 * Custom group names that currently contain at least one active (non-done) book.
 */
export function collectActiveGroups(books: readonly Book[]): string[] {
  const set = new Set<string>();
  for (const book of books) {
    if (isBookDone(book)) continue;
    const g = getDisplayGroupName(book);
    if (g) set.add(g);
  }
  return Array.from(set);
}

/**
 * All custom group names across the library (excluding the reserved "done" group),
 * used as quick-pick suggestions inside the group editor modal.
 */
export function collectAllCustomGroups(books: readonly Book[]): string[] {
  const set = new Set<string>();
  for (const book of books) {
    const g = getDisplayGroupName(book);
    if (g) set.add(g);
  }
  return Array.from(set);
}

export function countDoneBooks(books: readonly Book[]): number {
  let count = 0;
  for (const book of books) {
    if (isBookDone(book)) count += 1;
  }
  return count;
}

export function countDefaultBooks(books: readonly Book[]): number {
  let count = 0;
  for (const book of books) {
    if (!isBookDone(book) && getDisplayGroupName(book) === "") count += 1;
  }
  return count;
}

export function filterShelfBooks(
  books: readonly Book[],
  options: {
    filter: ShelfFilter;
    activeGroup: string;
    query: string;
  },
): Book[] {
  const { filter, activeGroup, query } = options;
  const q = query.trim().toLowerCase();

  return books.filter((book) => {
    const done = isBookDone(book);
    if (activeGroup === DEFAULT_GROUP_ID) {
      if (done || getDisplayGroupName(book) !== "") return false;
    } else if (activeGroup === DONE_GROUP_ID) {
      if (!done) return false;
    } else {
      if (done || getDisplayGroupName(book) !== activeGroup) return false;
    }

    if (filter === "summarized" && book.summarizedChapters <= 0) return false;
    if (filter === "reading" && book.summarizedChapters > 0) return false;

    if (q) {
      const hay = `${book.title} ${book.author} ${book.groupName ?? ""} ${done ? "done 完结 已完结" : ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function resolveImportGroupName(activeGroup: string): string | undefined {
  if (
    activeGroup === DEFAULT_GROUP_ID ||
    activeGroup === DONE_GROUP_ID ||
    isDoneGroupName(activeGroup) ||
    isDefaultGroupName(activeGroup)
  ) {
    return undefined;
  }
  return activeGroup;
}
