import type { Chapter, SummaryItem, SummaryReadingAnchor } from "@/contracts/domain";
import { isEditableTarget, type KeyboardEventLike } from "@/components/shortcuts";

export interface SummaryChapterGroup {
  chapterId: string;
  chapterTitle: string;
  chapterIndex: number;
  items: SummaryItem[];
}

export interface SummaryCardEntry {
  cardKey: string;
  item: SummaryItem;
  chapterId: string;
  chapterTitle: string;
  chapterIndex: number;
  globalIndex: number;
  globalTotal: number;
  chapterItemIndex: number;
  chapterItemTotal: number;
  parentItem: SummaryItem | null;
}

export function makeSummaryCardKey(chapterId: string, itemId: string): string {
  return `${chapterId}\u001f${itemId}`;
}

export function makeNoteDomId(chapterId: string, itemId: string): string {
  return `note-${encodeURIComponent(chapterId)}--${encodeURIComponent(itemId)}`;
}

export function makeCardDomId(chapterId: string, itemId: string): string {
  return `card-${encodeURIComponent(chapterId)}--${encodeURIComponent(itemId)}`;
}

/**
 * Flatten summarized chapter groups into a continuous whole-book card deck.
 * Each SummaryItem (level 5 or level 6) becomes an independent card.
 * For level-6 cards, resolves the parent level-5 card via parentItemId within the same chapter,
 * falling back to the nearest preceding level-5 item in the same chapter.
 */
export function buildCardDeck(chapterGroups: SummaryChapterGroup[]): SummaryCardEntry[] {
  let globalTotal = 0;

  for (const group of chapterGroups) {
    globalTotal += group.items.length;
  }

  if (globalTotal === 0) return [];

  const entries: SummaryCardEntry[] = [];
  let globalIndex = 0;

  for (const group of chapterGroups) {
    const chapterById = new Map<string, SummaryItem>();
    for (const item of group.items) {
      chapterById.set(item.id, item);
    }

    let lastLevel5: SummaryItem | null = null;
    const chapterItemTotal = group.items.length;

    for (let chapterItemIndex = 0; chapterItemIndex < chapterItemTotal; chapterItemIndex += 1) {
      const item = group.items[chapterItemIndex];
      let parentItem: SummaryItem | null = null;

      if (item.level === 5) {
        lastLevel5 = item;
      } else {
        const explicitParent = item.parentItemId ? chapterById.get(item.parentItemId) ?? null : null;
        parentItem = explicitParent ?? lastLevel5;
      }

      entries.push({
        cardKey: makeSummaryCardKey(group.chapterId, item.id),
        item,
        chapterId: group.chapterId,
        chapterTitle: group.chapterTitle,
        chapterIndex: group.chapterIndex,
        globalIndex,
        globalTotal,
        chapterItemIndex,
        chapterItemTotal,
        parentItem,
      });
      globalIndex += 1;
    }
  }

  return entries;
}

export function findCardIndexByItemId(
  deck: SummaryCardEntry[],
  itemId: string | null | undefined,
  chapterId?: string | null,
): number {
  if (!itemId) return -1;
  if (chapterId) {
    return deck.findIndex(
      (entry) => entry.chapterId === chapterId && entry.item.id === itemId,
    );
  }
  return deck.findIndex((entry) => entry.item.id === itemId);
}

export function findFirstCardIndexForChapter(
  deck: SummaryCardEntry[],
  chapterId: string | null | undefined,
): number {
  if (!chapterId) return -1;
  return deck.findIndex((entry) => entry.chapterId === chapterId);
}

/**
 * Resolves the first summary card belonging to `chapterId`, or — when a heading-only
 * parent chapter completed with 0 direct cards — the first card inside its descendant
 * chapters (`depth > parent.depth` before the next sibling/ancestor).
 */
export function findFirstCardForChapterOrDescendant(
  deck: SummaryCardEntry[],
  chapters: readonly Pick<Chapter, "id" | "depth">[],
  chapterId: string | null | undefined,
): { cardIndex: number; chapterId: string } | null {
  if (!chapterId) return null;
  const directIdx = findFirstCardIndexForChapter(deck, chapterId);
  if (directIdx >= 0) {
    return { cardIndex: directIdx, chapterId };
  }

  const startIdx = chapters.findIndex((ch) => ch.id === chapterId);
  if (startIdx < 0) return null;
  const baseDepth = chapters[startIdx].depth;

  for (let i = startIdx + 1; i < chapters.length; i += 1) {
    const candidate = chapters[i];
    if (candidate.depth <= baseDepth) {
      break;
    }
    const childIdx = findFirstCardIndexForChapter(deck, candidate.id);
    if (childIdx >= 0) {
      return { cardIndex: childIdx, chapterId: candidate.id };
    }
  }

  return null;
}

export function resolveInitialCardIndex(
  deck: SummaryCardEntry[],
  anchor: SummaryReadingAnchor | null | undefined,
): number {
  if (deck.length === 0) return 0;
  if (!anchor) return 0;

  if (anchor.chapterId && anchor.anchorId) {
    const exact = findCardIndexByItemId(deck, anchor.anchorId, anchor.chapterId);
    if (exact >= 0) return exact;
  }

  if (anchor.chapterId) {
    const byChapter = findFirstCardIndexForChapter(deck, anchor.chapterId);
    if (byChapter >= 0) return byChapter;
  }

  if (!anchor.chapterId && anchor.anchorId) {
    const byItem = findCardIndexByItemId(deck, anchor.anchorId);
    if (byItem >= 0) return byItem;
  }

  return 0;
}

/**
 * Scoped keyboard navigation strictly for single-card reading mode:
 * - Only responds to plain ArrowLeft / PageUp / A (-1) and ArrowRight / PageDown / D (+1).
 * - Leaves ArrowUp, ArrowDown, Space, and all modified keys untouched for scrolling / OS actions.
 * - Yields when disabled, when a blocking overlay is open, during IME composition, or when focus is in an editable element.
 */
export function resolveCardNavigationDelta(
  event: KeyboardEventLike,
  ctx: { enabled: boolean; blockedByOverlay: boolean },
): -1 | 0 | 1 {
  if (!ctx.enabled || ctx.blockedByOverlay) return 0;
  if (event.defaultPrevented || event.isComposing) return 0;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return 0;
  if (isEditableTarget(event.target)) return 0;

  if (event.key === "ArrowLeft" || event.key === "PageUp") return -1;
  if (event.key === "ArrowRight" || event.key === "PageDown") return 1;

  const lowerKey = event.key.toLowerCase();
  if (lowerKey === "a") return -1;
  if (lowerKey === "d") return 1;

  // Fallback for Windows IMEs (e.g. Microsoft Pinyin / Sogou) that may emit key="Process"
  // with physical key code on non-editable elements when no composition is active.
  if (event.key === "Process") {
    if (event.code === "KeyA") return -1;
    if (event.code === "KeyD") return 1;
  }

  return 0;
}
