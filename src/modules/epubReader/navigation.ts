import type { Chapter } from "@/contracts/domain";
import { isEditableTarget, type KeyboardEventLike } from "@/components/shortcuts";
import type {
  FoliateBook,
  FoliateRelocateDetail,
  FoliateTocItem,
} from "foliate-js/view.js";

export interface FlatTocItem {
  label: string;
  normalizedLabel: string;
  href: string;
  path: string;
  fragment: string | null;
}

export interface LinearSectionNavInfo {
  currentSectionIndex: number | null;
  prevSectionIndex: number | null;
  nextSectionIndex: number | null;
  currentOrdinal: number;
  totalLinearSections: number;
  prevTitle: string | null;
  nextTitle: string | null;
}

/**
 * Normalize whitespace (including CJK ideographic space U+3000 and NBSP U+00A0)
 * so Rust-indexed chapter titles match foliate-js NCX/NAV labels reliably.
 */
export function normalizeTocLabel(label: string | null | undefined): string {
  if (!label) return "";
  return label.replace(/[\s\u00a0\u3000]+/g, " ").trim();
}

function safeDecode(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    try {
      return decodeURI(input);
    } catch {
      return input;
    }
  }
}

export function splitHref(href: string): { path: string; fragment: string | null } {
  const hashIdx = href.indexOf("#");
  const rawBeforeHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const rawFragment = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";
  const queryIdx = rawBeforeHash.indexOf("?");
  const rawPath = queryIdx >= 0 ? rawBeforeHash.slice(0, queryIdx) : rawBeforeHash;
  const decodedFragment = rawFragment ? safeDecode(rawFragment) : "";
  return {
    path: safeDecode(rawPath).trim(),
    fragment: decodedFragment || null,
  };
}

export function normalizeHrefPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const stack: string[] = [];
  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

/**
 * Score how well an EPUB section ID (full ZIP path, e.g. `OEBPS/text00010.html`)
 * matches a candidate href path (which may be OPF-relative like `text00010.html`).
 */
export function scoreHrefPathMatch(sectionId: string, candidatePath: string): number {
  const sec = normalizeHrefPath(splitHref(sectionId).path);
  const cand = normalizeHrefPath(splitHref(candidatePath).path);
  if (!sec || !cand) return 0;

  if (sec === cand) return 4;
  const secLower = sec.toLowerCase();
  const candLower = cand.toLowerCase();
  if (secLower === candLower) return 3;
  if (sec.endsWith(`/${cand}`)) return 2;
  if (secLower.endsWith(`/${candLower}`)) return 1;
  return 0;
}

export function flattenToc(toc: FoliateTocItem[] | undefined): FlatTocItem[] {
  if (!toc || toc.length === 0) return [];
  const out: FlatTocItem[] = [];
  const walk = (items: FoliateTocItem[]) => {
    for (const item of items) {
      const href = item.href?.trim() ?? "";
      const { path, fragment } = splitHref(href);
      out.push({
        label: item.label ?? "",
        normalizedLabel: normalizeTocLabel(item.label),
        href,
        path: normalizeHrefPath(path),
        fragment,
      });
      if (item.subitems && item.subitems.length > 0) {
        walk(item.subitems);
      }
    }
  };
  walk(toc);
  return out;
}

function getLinearSectionIndices(book: FoliateBook | undefined): number[] {
  const sections = book?.sections ?? [];
  const indices: number[] = [];
  for (let i = 0; i < sections.length; i++) {
    if (sections[i]?.linear !== "no") {
      indices.push(i);
    }
  }
  return indices;
}

function canResolveHref(book: FoliateBook, href: string): boolean {
  if (!href) return false;
  try {
    const resolved = book.resolveHref?.(href);
    return (
      resolved != null &&
      typeof resolved.index === "number" &&
      resolved.index >= 0 &&
      resolved.index < book.sections.length
    );
  } catch {
    return false;
  }
}

export function findSectionIndexByHref(
  book: FoliateBook | undefined,
  rawHref: string | null | undefined,
  preferredLinearIndex?: number,
): number | null {
  if (!book || !book.sections?.length || !rawHref) return null;

  try {
    const direct = book.resolveHref?.(rawHref);
    if (
      direct != null &&
      typeof direct.index === "number" &&
      direct.index >= 0 &&
      direct.index < book.sections.length
    ) {
      return direct.index;
    }
  } catch {
    // fallback to path matching
  }

  let bestScore = 0;
  const matchedIndices: number[] = [];
  for (let i = 0; i < book.sections.length; i++) {
    const secId = book.sections[i]?.id ?? "";
    const score = scoreHrefPathMatch(secId, rawHref);
    if (score > bestScore) {
      bestScore = score;
      matchedIndices.length = 0;
      matchedIndices.push(i);
    } else if (score > 0 && score === bestScore) {
      matchedIndices.push(i);
    }
  }

  if (matchedIndices.length === 0) return null;
  if (matchedIndices.length === 1 || typeof preferredLinearIndex !== "number") {
    return matchedIndices[0];
  }

  // Disambiguate duplicate relative filenames using expected linear reading position
  const linearIndices = getLinearSectionIndices(book);
  const preferredSection =
    linearIndices[preferredLinearIndex] ??
    Math.max(0, Math.min(book.sections.length - 1, preferredLinearIndex));

  let closest = matchedIndices[0];
  let minDist = Math.abs(closest - preferredSection);
  for (let i = 1; i < matchedIndices.length; i++) {
    const dist = Math.abs(matchedIndices[i] - preferredSection);
    if (dist < minDist) {
      minDist = dist;
      closest = matchedIndices[i];
    }
  }
  return closest;
}

/**
 * Resolve a Folio DB `Chapter` into a target guaranteed to work with `foliate-view.goTo()`.
 * Preserves `#fragment` anchors when matched against `book.toc`, and falls back to the
 * resolved numeric section index so OPF-relative `spineHref` paths never fail.
 */
export function resolveChapterNavTarget(
  book: FoliateBook | undefined,
  chapter: Chapter,
  chapters: Chapter[],
): string | number | null {
  if (!book || !book.sections?.length) return null;

  const sectionIndex = findSectionIndexByHref(book, chapter.spineHref, chapter.spineIndex);
  const targetNormTitle = normalizeTocLabel(chapter.title);
  const targetNormHref = normalizeHrefPath(splitHref(chapter.spineHref).path).toLowerCase();

  const occurrenceOrdinal = (() => {
    let count = 0;
    for (const ch of chapters) {
      if (ch.id === chapter.id) return count;
      if (
        normalizeTocLabel(ch.title) === targetNormTitle &&
        normalizeHrefPath(splitHref(ch.spineHref).path).toLowerCase() === targetNormHref
      ) {
        count++;
      }
    }
    return 0;
  })();

  const flatToc = flattenToc(book.toc);

  // 1. Prefer exact TOC match (same section + same normalized title) to preserve `#fragment` anchors
  if (targetNormTitle && flatToc.length > 0 && sectionIndex !== null) {
    const tocMatches = flatToc.filter((item) => {
      if (!item.href || item.normalizedLabel !== targetNormTitle) return false;
      const itemSecIdx = findSectionIndexByHref(book, item.href);
      return itemSecIdx === sectionIndex;
    });
    const picked = tocMatches[occurrenceOrdinal] ?? tocMatches[0];
    if (picked && canResolveHref(book, picked.href)) {
      return picked.href;
    }
  }

  // 2. Fall back to the matched section index directly (always resolves cleanly in foliate-js)
  if (sectionIndex !== null) {
    return sectionIndex;
  }

  // 3. Fall back to title-only match in `book.toc` if `spineHref` did not match any section
  if (targetNormTitle && flatToc.length > 0) {
    const titleMatches = flatToc.filter(
      (item) => item.href && item.normalizedLabel === targetNormTitle,
    );
    const picked = titleMatches[occurrenceOrdinal] ?? titleMatches[0];
    if (picked && canResolveHref(book, picked.href)) {
      return picked.href;
    }
  }

  // 4. Last-resort fallback: map linear spine index
  const linearIndices = getLinearSectionIndices(book);
  if (chapter.spineIndex >= 0 && chapter.spineIndex < linearIndices.length) {
    return linearIndices[chapter.spineIndex];
  }
  if (chapter.spineIndex >= 0 && chapter.spineIndex < book.sections.length) {
    return chapter.spineIndex;
  }
  return null;
}

/**
 * Resolve an external EPUB navigation request (Citation Peek "展开完整原文" / FindBar hit)
 * into a target `foliate-view.goTo()` can reliably navigate to.
 */
export function resolveEpubNavTarget(
  book: FoliateBook | undefined,
  target: { cfi?: string | null; spineHref?: string | null },
): string | number | null {
  if (target.cfi && target.cfi.trim()) {
    return target.cfi.trim();
  }
  if (!book || !book.sections?.length || !target.spineHref) {
    return null;
  }

  if (canResolveHref(book, target.spineHref)) {
    return target.spineHref;
  }

  const sectionIndex = findSectionIndexByHref(book, target.spineHref);
  if (sectionIndex === null) return null;

  const { fragment } = splitHref(target.spineHref);
  const sectionId = book.sections[sectionIndex]?.id;
  if (fragment && sectionId) {
    const combined = `${sectionId}#${fragment}`;
    if (canResolveHref(book, combined)) {
      return combined;
    }
  }
  return sectionIndex;
}

export function getRelocateSectionIndex(detail: FoliateRelocateDetail): number | null {
  if (typeof detail.section?.current === "number") {
    return detail.section.current;
  }
  if (typeof detail.index === "number") {
    return detail.index;
  }
  return null;
}

/**
 * Match a `foliate-view` relocate event back to the corresponding Folio DB `Chapter`
 * so the left TOC active item and subbar chapter label stay synchronized.
 */
export function matchChapterForRelocate(
  chapters: Chapter[],
  detail: FoliateRelocateDetail,
  book: FoliateBook | undefined,
): Chapter | null {
  if (chapters.length === 0) return null;

  const sectionIndex = getRelocateSectionIndex(detail);
  const sectionId =
    sectionIndex !== null && book?.sections?.[sectionIndex]
      ? book.sections[sectionIndex].id
      : null;
  const tocLabel = normalizeTocLabel(detail.tocItem?.label);
  const tocHref = detail.tocItem?.href ?? null;

  if (tocLabel) {
    const exactMatch = chapters.find((ch) => {
      if (normalizeTocLabel(ch.title) !== tocLabel) return false;
      if (sectionId && scoreHrefPathMatch(sectionId, ch.spineHref) > 0) return true;
      if (tocHref && scoreHrefPathMatch(tocHref, ch.spineHref) > 0) return true;
      return false;
    });
    if (exactMatch) return exactMatch;

    const labelMatch = chapters.find((ch) => normalizeTocLabel(ch.title) === tocLabel);
    if (labelMatch) return labelMatch;
  }

  if (sectionId) {
    let bestChapter: Chapter | null = null;
    let bestScore = 0;
    for (const ch of chapters) {
      const score = scoreHrefPathMatch(sectionId, ch.spineHref);
      if (score > bestScore) {
        bestScore = score;
        bestChapter = ch;
      }
    }
    if (bestChapter) return bestChapter;
  }

  if (sectionIndex !== null) {
    return chapters.find((ch) => ch.spineIndex === sectionIndex) ?? null;
  }

  return null;
}

function findTitleForSection(
  sectionIndex: number | null,
  book: FoliateBook | undefined,
  chapters: Chapter[],
  flatToc: FlatTocItem[],
): string | null {
  if (sectionIndex === null || !book?.sections?.[sectionIndex]) return null;
  const secId = book.sections[sectionIndex].id;

  let bestChapter: Chapter | null = null;
  let bestScore = 0;
  for (const ch of chapters) {
    const score = scoreHrefPathMatch(secId, ch.spineHref);
    if (score > bestScore) {
      bestScore = score;
      bestChapter = ch;
    }
  }
  if (bestChapter?.title) return bestChapter.title;

  for (const item of flatToc) {
    if (item.href && scoreHrefPathMatch(secId, item.href) > 0 && item.normalizedLabel) {
      return item.normalizedLabel;
    }
  }
  return null;
}

/**
 * Compute prev/next linear section indices and titles for scroll-mode bottom navigation.
 */
export function getLinearSectionNavInfo(
  book: FoliateBook | undefined,
  currentSectionIndex: number | null,
  chapters: Chapter[],
): LinearSectionNavInfo {
  const linearIndices = getLinearSectionIndices(book);
  if (linearIndices.length === 0 || currentSectionIndex === null) {
    return {
      currentSectionIndex,
      prevSectionIndex: null,
      nextSectionIndex: null,
      currentOrdinal: 0,
      totalLinearSections: linearIndices.length,
      prevTitle: null,
      nextTitle: null,
    };
  }

  let prevSectionIndex: number | null = null;
  let nextSectionIndex: number | null = null;
  let currentOrdinal = 0;

  for (let i = 0; i < linearIndices.length; i++) {
    const secIdx = linearIndices[i];
    if (secIdx < currentSectionIndex) {
      prevSectionIndex = secIdx;
    } else if (secIdx === currentSectionIndex) {
      currentOrdinal = i + 1;
    } else {
      nextSectionIndex = secIdx;
      break;
    }
  }

  const flatToc = flattenToc(book?.toc);
  return {
    currentSectionIndex,
    prevSectionIndex,
    nextSectionIndex,
    currentOrdinal,
    totalLinearSections: linearIndices.length,
    prevTitle: findTitleForSection(prevSectionIndex, book, chapters, flatToc),
    nextTitle: findTitleForSection(nextSectionIndex, book, chapters, flatToc),
  };
}

export interface AdjacentEpubChapterTarget {
  target: string | number;
  title: string | null;
  chapterId?: string;
}

/**
 * Scoped keyboard shortcut for switching chapters / linear sections in the EPUB original-text reader:
 * - Responds strictly to plain `A` (-1, previous chapter/section) and `D` (+1, next chapter/section).
 * - Leaves Arrow keys, PageUp/PageDown, Space, and modified key combinations (e.g. Ctrl+A) untouched
 *   for scrolling, selection, and OS actions.
 * - Handles Windows IMEs that emit `key="Process"` with `code="KeyA" | "KeyD"` on non-editable targets
 *   when no composition is active.
 * - Yields when disabled, blocked by an overlay, during IME composition, on key auto-repeat,
 *   when already prevented, or when focus is inside an editable control.
 */
export function resolveEpubChapterNavigationDelta(
  event: KeyboardEventLike,
  ctx: { enabled: boolean; blockedByOverlay: boolean },
): -1 | 0 | 1 {
  if (!ctx.enabled || ctx.blockedByOverlay) return 0;
  if (event.defaultPrevented || event.isComposing || event.repeat) return 0;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return 0;
  if (isEditableTarget(event.target)) return 0;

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

/**
 * Resolve the previous (-1) or next (+1) chapter / linear section target in an EPUB book.
 *
 * - For normal multi-section EPUBs (`totalLinearSections > 1`), steps through linear spine
 *   sections (consistent with the in-flow scroll navigation controls) so no readable section
 *   is skipped even when omitted from TOC, and multi-section chapters stay contiguous.
 * - For single-section EPUBs (`totalLinearSections <= 1`) that still expose multiple TOC
 *   chapters via `#fragment` anchors, falls back to stepping through `chapters`.
 */
export function resolveAdjacentEpubChapterTarget(
  book: FoliateBook | undefined,
  currentSectionIndex: number | null,
  chapters: Chapter[],
  currentChapterId: string | null,
  dir: -1 | 1,
): AdjacentEpubChapterTarget | null {
  if (!book || !book.sections?.length) return null;

  let effectiveSectionIndex = currentSectionIndex;
  if (effectiveSectionIndex === null && currentChapterId) {
    const curChap = chapters.find((c) => c.id === currentChapterId);
    if (curChap) {
      effectiveSectionIndex = findSectionIndexByHref(book, curChap.spineHref, curChap.spineIndex);
    }
  }

  const navInfo = getLinearSectionNavInfo(book, effectiveSectionIndex, chapters);
  if (navInfo.totalLinearSections > 1) {
    const targetSectionIdx = dir < 0 ? navInfo.prevSectionIndex : navInfo.nextSectionIndex;
    if (targetSectionIdx === null) return null;
    return {
      target: targetSectionIdx,
      title: dir < 0 ? navInfo.prevTitle : navInfo.nextTitle,
    };
  }

  // Fallback for single-section EPUBs whose chapters live as #fragment anchors in one document
  if (chapters.length > 1) {
    const curIdx = chapters.findIndex((c) => c.id === currentChapterId);
    const resolvedCur = curIdx >= 0 ? curIdx : 0;
    const nextIdx = resolvedCur + dir;
    if (nextIdx < 0 || nextIdx >= chapters.length) return null;
    const nextChapter = chapters[nextIdx];
    const target = resolveChapterNavTarget(book, nextChapter, chapters);
    if (target === null) return null;
    return {
      target,
      title: nextChapter.title,
      chapterId: nextChapter.id,
    };
  }

  return null;
}
