import type { MobileSnapshotSource } from "../../../shared/contracts";

export const DEFAULT_MOBILE_CITATION_PEEK_RADIUS = 25;

export interface MobileGroupedParagraph {
  key: string;
  blocks: MobileSnapshotSource[];
}

export interface MobileSourceOrderEntry {
  chapterKey: string;
  orderIndex: number;
}

export type MobileSourceOrderMap = Readonly<Record<string, MobileSourceOrderEntry>>;

export interface MobileHighlightRun {
  highlighted: boolean;
  blocks: MobileSnapshotSource[];
}

/**
 * Builds canonical reading-order positions per `(chapterIndex, spineHref)` from snapshot sources,
 * matching `peekCitation` chapter grouping and sorting.
 */
export function buildMobileSourceOrderMap(
  sources: MobileSnapshotSource[] | null | undefined,
): MobileSourceOrderMap {
  if (!sources || sources.length === 0) return {};
  const byChapter = new Map<string, MobileSnapshotSource[]>();
  for (const s of sources) {
    const key = `${s.chapterIndex}:${s.spineHref}`;
    const arr = byChapter.get(key);
    if (arr) arr.push(s);
    else byChapter.set(key, [s]);
  }
  const out: Record<string, MobileSourceOrderEntry> = {};
  for (const [chapterKey, list] of byChapter.entries()) {
    list.sort(
      (a, b) =>
        a.blockIndex - b.blockIndex ||
        a.sentenceIndex - b.sentenceIndex ||
        a.occurrence - b.occurrence,
    );
    list.forEach((s, idx) => {
      out[s.id] = { chapterKey, orderIndex: idx };
    });
  }
  return out;
}

export function splitMobileHighlightRuns(
  blocks: MobileSnapshotSource[],
  targetIds: ReadonlySet<string>,
): MobileHighlightRun[] {
  const runs: MobileHighlightRun[] = [];
  for (const blk of blocks) {
    const highlighted = targetIds.has(blk.id);
    const last = runs[runs.length - 1];
    if (last && last.highlighted === highlighted) {
      last.blocks.push(blk);
    } else {
      runs.push({ highlighted, blocks: [blk] });
    }
  }
  return runs;
}

export function groupMobileBlocksByParagraph(
  blocks: MobileSnapshotSource[],
): MobileGroupedParagraph[] {
  const groups: MobileGroupedParagraph[] = [];
  for (const blk of blocks) {
    const key = `${blk.chapterIndex}:${blk.blockIndex}`;
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.blocks.push(blk);
    } else {
      groups.push({ key, blocks: [blk] });
    }
  }
  return groups;
}

export function centerElementInMobileScrollContainer(
  container: HTMLElement | null,
  target: HTMLElement | null,
): void {
  if (!container || !target) return;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const targetOffsetTop = targetRect.top - containerRect.top + container.scrollTop;
  const centeredScrollTop = targetOffsetTop - (container.clientHeight - targetRect.height) / 2;
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTop = Math.max(0, Math.min(maxScrollTop, centeredScrollTop));
}

export function centerHighlightedSpanInMobileScrollContainer(
  container: HTMLElement | null,
  targets: HTMLElement[],
): void {
  if (!container || targets.length === 0) return;
  if (targets.length === 1) {
    centerElementInMobileScrollContainer(container, targets[0]);
    return;
  }
  const containerRect = container.getBoundingClientRect();
  let minTop = Infinity;
  let maxBottom = -Infinity;
  for (const el of targets) {
    const r = el.getBoundingClientRect();
    if (r.top < minTop) minTop = r.top;
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }
  if (!Number.isFinite(minTop) || !Number.isFinite(maxBottom)) return;
  const spanOffsetTop = minTop - containerRect.top + container.scrollTop;
  const spanHeight = Math.max(0, maxBottom - minTop);
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const desiredScrollTop =
    spanHeight <= container.clientHeight * 0.78
      ? spanOffsetTop - (container.clientHeight - spanHeight) / 2
      : spanOffsetTop - container.clientHeight * 0.18;
  container.scrollTop = Math.max(0, Math.min(maxScrollTop, desiredScrollTop));
}
