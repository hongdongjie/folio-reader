import type {
  MobileSnapshotItem,
  MobileSnapshotV1,
  ProgressPosition,
} from "@shared/contracts";

export interface MobileCardEntry {
  cardKey: string;
  item: MobileSnapshotItem;
  chapterId: string;
  chapterTitle: string;
  chapterIndex: number;
  globalIndex: number;
  globalTotal: number;
  chapterItemIndex: number;
  chapterItemTotal: number;
  parentItem: MobileSnapshotItem | null;
}

export function makeMobileCardKey(chapterId: string, itemId: string): string {
  return `${chapterId}\u001f${itemId}`;
}

export function buildMobileCardDeck(snapshot: MobileSnapshotV1 | null): MobileCardEntry[] {
  if (!snapshot || !snapshot.chapters || snapshot.chapters.length === 0) {
    return [];
  }

  let globalTotal = 0;
  for (const ch of snapshot.chapters) {
    globalTotal += ch.items?.length ?? 0;
  }
  if (globalTotal === 0) return [];

  const dirIndexMap = new Map<string, number>();
  for (const entry of snapshot.directory ?? []) {
    dirIndexMap.set(entry.id, entry.chapterIndex);
  }

  const deck: MobileCardEntry[] = [];
  let globalIndex = 0;

  snapshot.chapters.forEach((chapter, idx) => {
    const items = chapter.items ?? [];
    const rawDirIndex = dirIndexMap.get(chapter.id);
    // Protocol directory[].chapterIndex is 0-based spine_index; convert to 1-based for display
    const chapterIndex =
      typeof rawDirIndex === "number" && Number.isFinite(rawDirIndex)
        ? rawDirIndex + 1
        : idx + 1;
    const chapterItemTotal = items.length;
    let lastLevel5: MobileSnapshotItem | null = null;

    for (let chapterItemIndex = 0; chapterItemIndex < chapterItemTotal; chapterItemIndex += 1) {
      const item = items[chapterItemIndex];
      let parentItem: MobileSnapshotItem | null = null;
      if (item.level === 5) {
        lastLevel5 = item;
      } else {
        parentItem = lastLevel5;
      }

      deck.push({
        cardKey: makeMobileCardKey(chapter.id, item.id),
        item,
        chapterId: chapter.id,
        chapterTitle: chapter.title,
        chapterIndex,
        globalIndex,
        globalTotal,
        chapterItemIndex,
        chapterItemTotal,
        parentItem,
      });
      globalIndex += 1;
    }
  });

  return deck;
}

export function findMobileCardIndexByItemId(
  deck: readonly MobileCardEntry[],
  itemId: string | null | undefined,
  chapterId?: string | null,
): number {
  if (!itemId) return -1;
  if (chapterId) {
    const exact = deck.findIndex(
      (entry) => entry.chapterId === chapterId && entry.item.id === itemId,
    );
    if (exact >= 0) return exact;
  }
  return deck.findIndex((entry) => entry.item.id === itemId);
}

export function findFirstMobileCardIndexForChapter(
  deck: readonly MobileCardEntry[],
  chapterId: string | null | undefined,
): number {
  if (!chapterId) return -1;
  return deck.findIndex((entry) => entry.chapterId === chapterId);
}

const CHAPTER_PREFIX_PATTERN =
  /^(?:第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*[章节回部篇卷]|chapter\s+\d+|ch\.?\s*\d+)/i;

export function formatMobileChapterBreadcrumb(
  chapterIndex: number,
  chapterTitle: string | null | undefined,
): string {
  const trimmed = (chapterTitle ?? "").trim();
  if (!trimmed) return `第 ${chapterIndex} 章`;
  if (CHAPTER_PREFIX_PATTERN.test(trimmed)) return trimmed;
  return `第 ${chapterIndex} 章 · ${trimmed}`;
}

export function findAdjacentChapterCardIndex(
  deck: readonly MobileCardEntry[],
  currentIndex: number,
  direction: -1 | 1,
): number {
  if (deck.length === 0) return -1;
  const safe = Math.max(0, Math.min(deck.length - 1, currentIndex));
  const currentChapterId = deck[safe].chapterId;

  if (direction === 1) {
    for (let i = safe + 1; i < deck.length; i += 1) {
      if (deck[i].chapterId !== currentChapterId) return i;
    }
    return -1;
  }

  // direction === -1: jump to the first card of the previous chapter (or card 0 if in chapter 1 and not on card 0)
  let prevChapterEnd = -1;
  for (let i = safe - 1; i >= 0; i -= 1) {
    if (deck[i].chapterId !== currentChapterId) {
      prevChapterEnd = i;
      break;
    }
  }
  if (prevChapterEnd < 0) {
    return safe > 0 ? 0 : -1;
  }
  const prevChapterId = deck[prevChapterEnd].chapterId;
  let prevChapterStart = prevChapterEnd;
  while (prevChapterStart > 0 && deck[prevChapterStart - 1].chapterId === prevChapterId) {
    prevChapterStart -= 1;
  }
  return prevChapterStart;
}

export function resolveInitialMobileCardIndex(
  deck: readonly MobileCardEntry[],
  progress: ProgressPosition | null | undefined,
): number {
  if (deck.length === 0) return 0;
  if (!progress) return 0;

  if (progress.anchor) {
    const exact = findMobileCardIndexByItemId(deck, progress.anchor, progress.chapterId);
    if (exact >= 0) return exact;
  }

  if (progress.chapterId) {
    const byChapter = findFirstMobileCardIndexForChapter(deck, progress.chapterId);
    if (byChapter >= 0) return byChapter;
  }

  if (typeof progress.offset === "number" && Number.isFinite(progress.offset) && progress.offset > 0) {
    const idx = Math.round(progress.offset * (deck.length - 1));
    return Math.max(0, Math.min(deck.length - 1, idx));
  }

  return 0;
}
