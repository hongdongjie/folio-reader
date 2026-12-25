import type { MobileBookRecord } from "@shared/contracts";

export const MOBILE_DEFAULT_GROUP_ID = "__default__";
export const MOBILE_DEFAULT_GROUP_LABEL = "默认";
export const MOBILE_DONE_GROUP_ID = "__done__";

export function isMobileDoneGroupName(groupName: string | null | undefined): boolean {
  const norm = (groupName ?? "").trim().toLowerCase();
  return norm === "done" || norm === "已完结";
}

export function isMobileDefaultGroupName(groupName: string | null | undefined): boolean {
  return (groupName ?? "").trim() === MOBILE_DEFAULT_GROUP_LABEL;
}

export function isMobileBookDone(book: Pick<MobileBookRecord, "completed" | "groupName">): boolean {
  return Boolean(book.completed) || isMobileDoneGroupName(book.groupName);
}

export function getMobileDisplayGroupName(book: Pick<MobileBookRecord, "groupName">): string {
  const trimmed = (book.groupName ?? "").trim();
  return isMobileDoneGroupName(trimmed) || isMobileDefaultGroupName(trimmed) ? "" : trimmed;
}

export function collectMobileActiveGroups(
  books: readonly Pick<MobileBookRecord, "completed" | "groupName">[],
): string[] {
  const set = new Set<string>();
  for (const book of books) {
    if (isMobileBookDone(book)) continue;
    const g = getMobileDisplayGroupName(book);
    if (g) set.add(g);
  }
  return Array.from(set);
}

export function collectMobileAllCustomGroups(
  books: readonly Pick<MobileBookRecord, "groupName">[],
): string[] {
  const set = new Set<string>();
  for (const book of books) {
    const g = getMobileDisplayGroupName(book);
    if (g) set.add(g);
  }
  return Array.from(set);
}

export function countMobileDefaultBooks(
  books: readonly Pick<MobileBookRecord, "completed" | "groupName">[],
): number {
  let count = 0;
  for (const book of books) {
    if (!isMobileBookDone(book) && getMobileDisplayGroupName(book) === "") count += 1;
  }
  return count;
}

export function filterMobileShelfBooks<
  T extends Pick<MobileBookRecord, "title" | "author" | "groupName" | "completed">,
>(books: readonly T[], options: { activeGroup: string; query: string }): T[] {
  const { activeGroup, query } = options;
  const q = query.trim().toLowerCase();

  return books.filter((book) => {
    const done = isMobileBookDone(book);
    if (activeGroup === MOBILE_DEFAULT_GROUP_ID) {
      if (done || getMobileDisplayGroupName(book) !== "") return false;
    } else if (activeGroup === MOBILE_DONE_GROUP_ID) {
      if (!done) return false;
    } else if (done || getMobileDisplayGroupName(book) !== activeGroup) {
      return false;
    }

    if (q) {
      const hay = `${book.title} ${book.author} ${book.groupName}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
