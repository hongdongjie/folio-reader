import React, { useEffect, useState } from "react";
import { Copy, ImageOff, Sparkles, X } from "lucide-react";
import { notifyToast } from "@/components/folioUiBus";
import { copyTextToClipboard } from "@/lib/selectionExtract";
import { marked, type Token, type Tokens } from "marked";
import type { SummaryCitation } from "@/contracts/domain";
import type { SourceBlockOrder } from "@/contracts/ipc";
import { getCachedEpubImageUrl, loadEpubImageUrl, parseFolioEpubHref } from "@/lib/epubFigures";
import {
  extractMathPlaceholders,
  MATH_PLACEHOLDER_PREFIX,
  MATH_PLACEHOLDER_RE,
  renderKatexHtml,
  TRAILING_MATH_PLACEHOLDER_RE,
  type ExtractedMathFormula,
} from "@/lib/mathRender";
import type { LightboxImageInfo } from "./CardFigureTools";

export type SourceOrderMap = Readonly<Record<string, SourceBlockOrder>>;

export interface CitationBadge {
  num: number;
  sourceId: string;
  /** Present when this badge merges 2+ contiguous sourceIds in canonical reading order. */
  sourceIds?: string[];
}

export function getBadgeSourceIds(badge: CitationBadge): string[] {
  return badge.sourceIds && badge.sourceIds.length > 0 ? badge.sourceIds : [badge.sourceId];
}

const CANONICAL_SOURCE_ID_RE = /^src_([a-f0-9]{6,})_(\d+)_(\d+)_(\d+)_[a-f0-9]+$/i;

function parseCanonicalSourceId(id: string): {
  prefix: string;
  spineIndex: number;
  blockIndex: number;
  sentenceIndex: number;
} | null {
  const m = id.match(CANONICAL_SOURCE_ID_RE);
  if (!m) return null;
  return {
    prefix: m[1].toLowerCase(),
    spineIndex: Number(m[2]),
    blockIndex: Number(m[3]),
    sentenceIndex: Number(m[4]),
  };
}

/**
 * Groups `sourceIds` that represent consecutive sentences/paragraphs in the original book
 * (same chapter with adjacent `orderIndex` in `sourceOrder`, or consecutive sentences within
 * the exact same canonical EPUB block when `sourceOrder` is absent) into contiguous spans.
 */
export function groupContiguousSourceIds(
  rawSourceIds: string[],
  sourceOrder?: SourceOrderMap,
): string[][] {
  const uniqueIds: string[] = [];
  for (const raw of rawSourceIds) {
    const id = raw.trim();
    if (id && !uniqueIds.includes(id)) {
      uniqueIds.push(id);
    }
  }
  if (uniqueIds.length === 0) return [];
  if (uniqueIds.length === 1) return [[uniqueIds[0]]];

  interface BucketEntry {
    id: string;
    orderIndex: number;
    firstSeen: number;
  }

  interface Bucket {
    firstSeen: number;
    mergeable: boolean;
    entries: BucketEntry[];
  }

  const buckets = new Map<string, Bucket>();

  uniqueIds.forEach((id, idx) => {
    const ord = sourceOrder?.[id];
    let bucketKey: string;
    let orderIndex: number;
    let mergeable: boolean;

    if (ord && typeof ord.orderIndex === "number" && Number.isFinite(ord.orderIndex)) {
      bucketKey = `chapter:${ord.chapterId}`;
      orderIndex = ord.orderIndex;
      mergeable = true;
    } else {
      const parsed = parseCanonicalSourceId(id);
      if (parsed) {
        bucketKey = `block:${parsed.prefix}:${parsed.spineIndex}:${parsed.blockIndex}`;
        orderIndex = parsed.sentenceIndex;
        mergeable = true;
      } else {
        bucketKey = `raw:${idx}`;
        orderIndex = 0;
        mergeable = false;
      }
    }

    const existing = buckets.get(bucketKey);
    if (existing) {
      existing.entries.push({ id, orderIndex, firstSeen: idx });
    } else {
      buckets.set(bucketKey, {
        firstSeen: idx,
        mergeable,
        entries: [{ id, orderIndex, firstSeen: idx }],
      });
    }
  });

  const sortedBuckets = Array.from(buckets.values()).sort((a, b) => a.firstSeen - b.firstSeen);
  const groups: string[][] = [];

  for (const bucket of sortedBuckets) {
    if (!bucket.mergeable || bucket.entries.length <= 1) {
      for (const e of bucket.entries) {
        groups.push([e.id]);
      }
      continue;
    }

    bucket.entries.sort((a, b) => a.orderIndex - b.orderIndex || a.firstSeen - b.firstSeen);
    let currentRun: string[] = [bucket.entries[0].id];
    let prevOrder = bucket.entries[0].orderIndex;

    for (let i = 1; i < bucket.entries.length; i++) {
      const cur = bucket.entries[i];
      if (cur.orderIndex === prevOrder + 1) {
        currentRun.push(cur.id);
      } else {
        groups.push(currentRun);
        currentRun = [cur.id];
      }
      prevOrder = cur.orderIndex;
    }
    groups.push(currentRun);
  }

  return groups;
}

function makeCitationBadge(num: number, group: string[]): CitationBadge {
  return group.length > 1
    ? { num, sourceId: group[0], sourceIds: group }
    : { num, sourceId: group[0] };
}

function makeBadgeGroupKey(group: string[]): string {
  return group.join("\u001f");
}

export interface ResolvedAnchor {
  index: number;
  badges: CitationBadge[];
}

export type InlineSegment =
  | { type: "text"; text: string }
  | { type: "glue"; leadChar: string; badges: CitationBadge[]; trailingPunct: string };

/**
 * Chinese & English closing/sentence punctuation that must NEVER orphan
 * at the start of the next line after an inline citation badge.
 */
const LEADING_GLUE_PUNCT_RE = /^[。；，！？：、”’）】》」』.,;:!?)\]"']+/;
const TRAILING_PUNCT_IN_AFTER_RE = /[。；，！？：、”’）】》」』.,;:!?)\]"']+$/;
const MARKER_RE = /\uE000CITE:(\d+)\uE001/g;

export interface AnchoredBodyResult {
  anchoredText: string;
  anchors: ResolvedAnchor[];
  fallbackBadges: CitationBadge[];
}

/**
 * Splits body cleanly at `SummaryCitation.after` positions and inserts
 * internal citation anchor markers right before trailing sentence punctuation
 * so `splitTextWithCitationGlue` can wrap `<precedingChar><badge><trailingPunct>`
 * inside `<span class="cite-glue" style="white-space: nowrap">`.
 */
export function buildCitationAnchoredText(
  body: string,
  citations: SummaryCitation[],
  sourceOrder?: SourceOrderMap,
): AnchoredBodyResult {
  if (!citations || citations.length === 0) {
    return { anchoredText: body, anchors: [], fallbackBadges: [] };
  }

  const rawIdsByPos = new Map<number, string[]>();
  const fallbackRawIds: string[] = [];

  for (const cit of citations) {
    const cleanedIds = cit.sourceIds.map((rawId) => rawId.trim()).filter(Boolean);
    if (cleanedIds.length === 0) continue;

    const after = cit.after;
    const start = after ? body.indexOf(after) : -1;
    if (start < 0) {
      for (const sid of cleanedIds) {
        if (!fallbackRawIds.includes(sid)) {
          fallbackRawIds.push(sid);
        }
      }
      continue;
    }

    let insertPos = start + after.length;
    const trailingMatch = after.match(TRAILING_PUNCT_IN_AFTER_RE);
    if (trailingMatch && trailingMatch[0].length < after.length) {
      // Place badge just before trailing sentence punctuation so `<char>[1]。` glues together cleanly.
      const candidatePos = insertPos - trailingMatch[0].length;
      if (candidatePos > 0) {
        insertPos = candidatePos;
      }
    }

    const existing = rawIdsByPos.get(insertPos);
    if (existing) {
      for (const sid of cleanedIds) {
        if (!existing.includes(sid)) {
          existing.push(sid);
        }
      }
    } else {
      rawIdsByPos.set(insertPos, [...cleanedIds]);
    }
  }

  const numberByGroupKey = new Map<string, number>();
  let nextNum = 1;
  const toBadges = (rawIds: string[]): CitationBadge[] => {
    const groups = groupContiguousSourceIds(rawIds, sourceOrder);
    const out: CitationBadge[] = [];
    const seenKeys = new Set<string>();
    for (const group of groups) {
      const key = makeBadgeGroupKey(group);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      let num = numberByGroupKey.get(key);
      if (num === undefined) {
        num = nextNum++;
        numberByGroupKey.set(key, num);
      }
      out.push(makeCitationBadge(num, group));
    }
    return out;
  };

  const sortedPositions = Array.from(rawIdsByPos.keys()).sort((a, b) => a - b);
  const anchors: ResolvedAnchor[] = sortedPositions.map((pos, idx) => ({
    index: idx,
    badges: toBadges(rawIdsByPos.get(pos)!),
  }));
  const fallbackBadges = toBadges(fallbackRawIds);

  let anchoredText = body;
  for (let i = sortedPositions.length - 1; i >= 0; i--) {
    const pos = sortedPositions[i];
    const marker = `\uE000CITE:${i}\uE001`;
    anchoredText = anchoredText.slice(0, pos) + marker + anchoredText.slice(pos);
  }

  return { anchoredText, anchors, fallbackBadges };
}

function splitLastGrapheme(text: string): { head: string; tail: string } {
  if (!text) return { head: "", tail: "" };
  const trailingMath = text.match(TRAILING_MATH_PLACEHOLDER_RE);
  if (trailingMath) {
    const tail = trailingMath[0];
    return { head: text.slice(0, text.length - tail.length), tail };
  }
  const chars = Array.from(text);
  const last = chars[chars.length - 1];
  if (!last || /\s/.test(last)) {
    return { head: text, tail: "" };
  }
  return {
    head: chars.slice(0, -1).join(""),
    tail: last,
  };
}

/**
 * Splits a text run containing citation anchor markers into segments where
 * each citation badge is glued with its preceding character and immediately
 * trailing Chinese/English punctuation (`。`, `；`, `，`, `！`, `？`, `：`, `、`, `”`, `’`, `）`, `.`, `,`, `;`, etc.).
 */
export function splitTextWithCitationGlue(
  text: string,
  anchors: ResolvedAnchor[],
): InlineSegment[] {
  if (!text) return [];
  if (!text.includes("\uE000CITE:")) {
    return [{ type: "text", text }];
  }

  const segments: InlineSegment[] = [];
  let cursor = 0;
  MARKER_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = MARKER_RE.exec(text)) !== null) {
    const anchorIdx = Number(match[1]);
    const anchor = anchors[anchorIdx];
    const before = text.slice(cursor, match.index);
    cursor = match.index + match[0].length;

    if (!anchor) {
      if (before) segments.push({ type: "text", text: before });
      continue;
    }

    let leadChar = "";
    if (before.length > 0) {
      const { head, tail } = splitLastGrapheme(before);
      if (head) segments.push({ type: "text", text: head });
      leadChar = tail;
    } else if (segments.length > 0) {
      const prev = segments[segments.length - 1];
      if (prev.type === "text" && prev.text.length > 0) {
        const { head, tail } = splitLastGrapheme(prev.text);
        if (tail) {
          prev.text = head;
          if (!prev.text) segments.pop();
          leadChar = tail;
        }
      }
    }

    let trailingPunct = "";
    const rest = text.slice(cursor);
    const punctMatch = rest.match(LEADING_GLUE_PUNCT_RE);
    if (punctMatch) {
      trailingPunct = punctMatch[0];
      cursor += trailingPunct.length;
      MARKER_RE.lastIndex = cursor;
    }

    segments.push({
      type: "glue",
      leadChar,
      badges: anchor.badges,
      trailingPunct,
    });
  }

  if (cursor < text.length) {
    segments.push({ type: "text", text: text.slice(cursor) });
  }

  return segments;
}

/**
 * Convenience helper for direct plain-text citation splitting (useful for tests & plain snippets).
 */
export function splitBodyWithCitations(
  body: string,
  citations: SummaryCitation[],
  sourceOrder?: SourceOrderMap,
): { segments: InlineSegment[]; fallbackBadges: CitationBadge[] } {
  const { anchoredText, anchors, fallbackBadges } = buildCitationAnchoredText(
    body,
    citations,
    sourceOrder,
  );
  return {
    segments: splitTextWithCitationGlue(anchoredText, anchors),
    fallbackBadges,
  };
}

/**
 * Parses assistant chat messages containing `[1]`, `[2]`, `[1, 2]`, `[1][2]`, or `[src_...]` markers
 * against `sourceIds`, collapsing contiguous sources into a single link and gluing preceding character
 * + badge + trailing punctuation identically to summary cards.
 */
export function buildAssistantAnchoredText(
  content: string,
  sourceIds: string[],
  sourceOrder?: SourceOrderMap,
): { anchoredText: string; anchors: ResolvedAnchor[]; uncitedBadges: CitationBadge[] } {
  if (!sourceIds || sourceIds.length === 0) {
    return { anchoredText: content, anchors: [], uncitedBadges: [] };
  }

  const usedSourceIds = new Set<string>();
  const rawAnchorGroups: string[][][] = [];

  // Match one or more adjacent citation brackets: [1], [2], [1, 2], [1][2], [src_xxx]
  const singleCiteRe = /\[(\d+(?:\s*,\s*\d+)*|src_[a-zA-Z0-9_]+)\]/g;
  const adjacentCiteRe =
    /(?:\[(?:\d+(?:\s*,\s*\d+)*|src_[a-zA-Z0-9_]+)\])(?:\s*\[(?:\d+(?:\s*,\s*\d+)*|src_[a-zA-Z0-9_]+)\])*/g;

  const anchoredText = content.replace(adjacentCiteRe, (full) => {
    const matchedIds: string[] = [];
    singleCiteRe.lastIndex = 0;
    let part: RegExpExecArray | null;
    while ((part = singleCiteRe.exec(full)) !== null) {
      const inner = part[1];
      if (inner.startsWith("src_")) {
        const idx = sourceIds.indexOf(inner);
        if (idx >= 0 && !matchedIds.includes(inner)) {
          matchedIds.push(inner);
        }
      } else {
        const nums = inner
          .split(",")
          .map((n) => Number(n.trim()))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= sourceIds.length);
        for (const n of nums) {
          const sid = sourceIds[n - 1];
          if (!matchedIds.includes(sid)) {
            matchedIds.push(sid);
          }
        }
      }
    }

    if (matchedIds.length === 0) return full;
    for (const sid of matchedIds) {
      usedSourceIds.add(sid);
    }

    const groups = groupContiguousSourceIds(matchedIds, sourceOrder);
    const anchorIdx = rawAnchorGroups.length;
    rawAnchorGroups.push(groups);
    return `\uE000CITE:${anchorIdx}\uE001`;
  });

  const uncitedIds = sourceIds.filter((sid) => !usedSourceIds.has(sid));
  const uncitedGroups = groupContiguousSourceIds(uncitedIds, sourceOrder);

  const hasMergedGroup =
    rawAnchorGroups.some((groups) => groups.some((g) => g.length > 1)) ||
    uncitedGroups.some((g) => g.length > 1);

  const numberByKey = new Map<string, number>();
  let nextNum = 1;
  const resolveNum = (group: string[]): number => {
    if (!hasMergedGroup) {
      const idx = sourceIds.indexOf(group[0]);
      if (idx >= 0) return idx + 1;
    }
    const key = makeBadgeGroupKey(group);
    let num = numberByKey.get(key);
    if (num === undefined) {
      num = nextNum++;
      numberByKey.set(key, num);
    }
    return num;
  };

  const anchors: ResolvedAnchor[] = rawAnchorGroups.map((groups, idx) => ({
    index: idx,
    badges: groups.map((g) => makeCitationBadge(resolveNum(g), g)),
  }));

  const uncitedBadges: CitationBadge[] = uncitedGroups.map((g) =>
    makeCitationBadge(resolveNum(g), g),
  );

  return { anchoredText, anchors, uncitedBadges };
}

function isSafeHref(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:")
  );
}

/** Called with the live `[data-latex]` formula element when the user asks AI about a formula. */
export type AskFormulaHandler = (formulaEl: HTMLElement) => void;
/** Called with the live `figure.card-figure` element when the user asks AI about a figure. */
export type AskImageHandler = (figureEl: HTMLElement) => void;

export interface MathRenderContext {
  formulas: ExtractedMathFormula[];
  onAskFormula?: AskFormulaHandler;
}

/**
 * Hover-revealed `问 AI` + `复制 LaTeX` actions in the top-right corner of a display formula.
 * Marked `data-quick-ask-ignore` so selection extraction never copies the button labels.
 */
export function FormulaHoverActions({
  latex,
  onAskFormula,
}: {
  latex: string;
  onAskFormula: AskFormulaHandler;
}) {
  return (
    <span className="folio-math-hover-actions" data-quick-ask-ignore="true">
      <button
        type="button"
        className="folio-math-action-btn primary"
        title="就此公式问 AI"
        aria-label="就此公式问 AI"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const host = (e.currentTarget as HTMLElement)
            .closest(".folio-math-display-wrap")
            ?.querySelector<HTMLElement>("[data-latex]");
          if (host) onAskFormula(host);
        }}
      >
        <Sparkles size={11.5} strokeWidth={2} />
        <span>问 AI</span>
      </button>
      <button
        type="button"
        className="folio-math-action-btn"
        title="复制 LaTeX 源码"
        aria-label="复制 LaTeX 源码"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void copyTextToClipboard(latex).then((ok) =>
            notifyToast(ok ? "已复制 LaTeX 公式" : "复制失败，请重试"),
          );
        }}
      >
        <Copy size={11.5} strokeWidth={2} />
        <span>复制 LaTeX</span>
      </button>
    </span>
  );
}

export function renderFormulaNode(
  formula: ExtractedMathFormula,
  key: string,
  forceBlock = false,
  onAskFormula?: AskFormulaHandler,
): React.ReactNode {
  const displayMode = forceBlock || formula.displayMode;
  const mathMode = displayMode ? "display" : "inline";
  const html = renderKatexHtml(formula.latex, displayMode);
  if (!html) {
    return (
      <code
        key={key}
        className="folio-math-fallback"
        data-latex={formula.latex}
        data-math-mode={mathMode}
      >
        {displayMode ? `$$${formula.latex}$$` : `$${formula.latex}$`}
      </code>
    );
  }
  if (displayMode) {
    const node = (
      <span
        key={onAskFormula ? undefined : key}
        className="folio-math-display"
        data-math-display="true"
        data-latex={formula.latex}
        data-math-mode={mathMode}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
    if (!onAskFormula) return node;
    return (
      <span key={key} className="folio-math-display-wrap">
        {node}
        <FormulaHoverActions latex={formula.latex} onAskFormula={onAskFormula} />
      </span>
    );
  }
  return (
    <span
      key={key}
      className="folio-math-inline"
      data-math-inline="true"
      data-latex={formula.latex}
      data-math-mode={mathMode}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function renderTextWithMath(
  text: string,
  mathCtx: MathRenderContext,
  keyPrefix: string,
): React.ReactNode {
  const { formulas } = mathCtx;
  if (!text || formulas.length === 0 || !text.includes(MATH_PLACEHOLDER_PREFIX)) {
    return text;
  }

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  MATH_PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = MATH_PLACEHOLDER_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      parts.push(
        <React.Fragment key={`${keyPrefix}-t${partIdx++}`}>
          {text.slice(cursor, match.index)}
        </React.Fragment>,
      );
    }
    const formula = formulas[Number(match[1])];
    if (formula) {
      parts.push(
        renderFormulaNode(formula, `${keyPrefix}-m${partIdx++}`, false, mathCtx.onAskFormula),
      );
    }
    cursor = match.index + match[0].length;
  }

  if (cursor < text.length) {
    parts.push(
      <React.Fragment key={`${keyPrefix}-t${partIdx++}`}>{text.slice(cursor)}</React.Fragment>,
    );
  }
  return parts;
}

export type CitationClickHandler = (sourceId: string, sourceIds?: string[]) => void;

function renderCitationBadgeButton(
  badge: CitationBadge,
  key: string,
  onCiteClick: CitationClickHandler,
): React.ReactNode {
  const ids = getBadgeSourceIds(badge);
  const isSpan = ids.length > 1;
  const title = isSpan
    ? `查看原文引用 [${badge.num}]（连续 ${ids.length} 句）`
    : `查看原文引用 [${badge.num}]`;
  const ariaLabel = isSpan
    ? `查看原文引用 ${badge.num}，共 ${ids.length} 句连续原文`
    : `查看原文引用 ${badge.num}`;

  return (
    <button
      key={key}
      type="button"
      className="cite-btn folio-tabular"
      data-source-id={badge.sourceId}
      data-source-ids={isSpan ? ids.join(",") : undefined}
      title={title}
      aria-label={ariaLabel}
      onClick={(e) => {
        e.stopPropagation();
        onCiteClick(badge.sourceId, ids);
      }}
    >
      {badge.num}
    </button>
  );
}

function renderGlueSegments(
  segments: InlineSegment[],
  onCiteClick: CitationClickHandler,
  keyPrefix: string,
  mathCtx: MathRenderContext = { formulas: [] },
): React.ReactNode[] {
  return segments.map((seg, idx) => {
    const key = `${keyPrefix}-s${idx}`;
    if (seg.type === "text") {
      return (
        <React.Fragment key={key}>
          {renderTextWithMath(seg.text, mathCtx, key)}
        </React.Fragment>
      );
    }
    return (
      <span key={key} className="cite-glue" style={{ whiteSpace: "nowrap" }}>
        {renderTextWithMath(seg.leadChar, mathCtx, `${key}-lead`)}
        {seg.badges.map((badge, bIdx) =>
          renderCitationBadgeButton(badge, `${key}-b${bIdx}`, onCiteClick),
        )}
        {seg.trailingPunct}
      </span>
    );
  });
}

interface ImageRenderContext extends MathRenderContext {
  bookId?: string;
  onImageClick?: (info: LightboxImageInfo) => void;
  onRemoveImage?: (zipPath: string) => void;
  onAskImage?: AskImageHandler;
}

export function EpubCardFigure({
  bookId,
  zipPath,
  alt = "",
  compact = false,
  onZoom,
  onRemove,
  onAsk,
}: {
  bookId: string;
  zipPath: string;
  alt?: string;
  compact?: boolean;
  onZoom?: (info: LightboxImageInfo) => void;
  onRemove?: (zipPath: string) => void;
  onAsk?: AskImageHandler;
}) {
  const [src, setSrc] = useState<string | null | undefined>(() =>
    getCachedEpubImageUrl(bookId, zipPath),
  );

  useEffect(() => {
    let cancelled = false;
    const cached = getCachedEpubImageUrl(bookId, zipPath);
    if (cached !== undefined) {
      setSrc(cached);
      return;
    }
    setSrc(undefined);
    void loadEpubImageUrl(bookId, zipPath).then((url) => {
      if (!cancelled) setSrc(url);
    });
    return () => {
      cancelled = true;
    };
  }, [bookId, zipPath]);

  const cleanAlt = alt.replace(/\\\]/g, "]").trim();

  if (src === undefined) {
    return (
      <figure
        className={`card-figure ${compact ? "compact" : ""}`}
        data-epub-zip-path={zipPath}
      >
        <div className="card-figure-skeleton" aria-label="正在加载原书插图" />
        {cleanAlt && <figcaption className="card-figure-caption">{cleanAlt}</figcaption>}
      </figure>
    );
  }

  if (!src) {
    return (
      <figure
        className={`card-figure is-missing ${compact ? "compact" : ""}`}
        data-epub-zip-path={zipPath}
      >
        <div className="card-figure-missing">
          <ImageOff size={15} strokeWidth={1.7} />
          <span>{cleanAlt ? `原书插图暂不可用：${cleanAlt}` : "原书插图暂不可用"}</span>
          {onRemove && (
            <button
              type="button"
              className="card-figure-missing-remove"
              title="从卡片移除该插图"
              onClick={(e) => {
                e.stopPropagation();
                onRemove(zipPath);
              }}
            >
              移除
            </button>
          )}
        </div>
      </figure>
    );
  }

  return (
    <figure
      className={`card-figure ${compact ? "compact" : ""}`}
      data-epub-zip-path={zipPath}
    >
      <div className="card-figure-frame">
        <img
          src={src}
          alt={cleanAlt || "原书插图"}
          className="card-figure-img"
          loading="lazy"
          onClick={(e) => {
            e.stopPropagation();
            onZoom?.({ src, alt: cleanAlt, zipPath });
          }}
        />
        {onAsk && (
          <button
            type="button"
            className={`card-figure-ask-btn ${onRemove ? "with-remove" : ""}`}
            title="就这张插图问 AI"
            aria-label="就这张插图问 AI"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const fig = (e.currentTarget as HTMLElement).closest<HTMLElement>("figure.card-figure");
              if (fig) onAsk(fig);
            }}
          >
            <Sparkles size={11.5} strokeWidth={2} />
            <span>问 AI</span>
          </button>
        )}
        {onRemove && (
          <button
            type="button"
            className="card-figure-remove"
            title="从卡片移除该插图"
            aria-label="从卡片移除该插图"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(zipPath);
            }}
          >
            <X size={12} strokeWidth={2.2} />
          </button>
        )}
      </div>
      {cleanAlt && <figcaption className="card-figure-caption">{cleanAlt}</figcaption>}
    </figure>
  );
}

function extractStandaloneImageToken(tokens: Token[] | undefined): Tokens.Image | null {
  if (!tokens || tokens.length === 0) return null;
  let found: Tokens.Image | null = null;
  for (const tok of tokens) {
    if (tok.type === "image") {
      if (found) return null;
      found = tok as Tokens.Image;
    } else if (tok.type === "text" && !(tok as Tokens.Text).text.trim()) {
      continue;
    } else {
      return null;
    }
  }
  return found;
}

function renderInlineTokens(
  tokens: Token[] | undefined,
  anchors: ResolvedAnchor[],
  onCiteClick: CitationClickHandler,
  keyPrefix: string,
  imgCtx: ImageRenderContext,
): React.ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-i${idx}`;
    switch (token.type) {
      case "text": {
        const textTok = token as Tokens.Text;
        if (textTok.tokens && textTok.tokens.length > 0) {
          return (
            <React.Fragment key={key}>
              {renderInlineTokens(textTok.tokens, anchors, onCiteClick, key, imgCtx)}
            </React.Fragment>
          );
        }
        return (
          <React.Fragment key={key}>
            {renderGlueSegments(
              splitTextWithCitationGlue(textTok.text, anchors),
              onCiteClick,
              key,
              imgCtx,
            )}
          </React.Fragment>
        );
      }
      case "escape": {
        const escTok = token as Tokens.Escape;
        return (
          <React.Fragment key={key}>
            {renderGlueSegments(
              splitTextWithCitationGlue(escTok.text, anchors),
              onCiteClick,
              key,
              imgCtx,
            )}
          </React.Fragment>
        );
      }
      case "strong": {
        const strongTok = token as Tokens.Strong;
        return (
          <strong key={key}>
            {renderInlineTokens(strongTok.tokens, anchors, onCiteClick, key, imgCtx)}
          </strong>
        );
      }
      case "em": {
        const emTok = token as Tokens.Em;
        return (
          <em key={key}>{renderInlineTokens(emTok.tokens, anchors, onCiteClick, key, imgCtx)}</em>
        );
      }
      case "del": {
        const delTok = token as Tokens.Del;
        return (
          <del key={key}>{renderInlineTokens(delTok.tokens, anchors, onCiteClick, key, imgCtx)}</del>
        );
      }
      case "codespan": {
        const codeTok = token as Tokens.Codespan;
        return <code key={key}>{codeTok.text}</code>;
      }
      case "br":
        return <br key={key} />;
      case "image": {
        const imgTok = token as Tokens.Image;
        const zipPath = parseFolioEpubHref(imgTok.href);
        if (zipPath && imgCtx.bookId) {
          return (
            <EpubCardFigure
              key={key}
              bookId={imgCtx.bookId}
              zipPath={zipPath}
              alt={imgTok.text}
              onZoom={imgCtx.onImageClick}
              onRemove={imgCtx.onRemoveImage}
              onAsk={imgCtx.onAskImage}
            />
          );
        }
        return imgTok.text ? (
          <span key={key} className="card-figure-caption-inline">
            [{imgTok.text}]
          </span>
        ) : null;
      }
      case "link": {
        const linkTok = token as Tokens.Link;
        if (!isSafeHref(linkTok.href)) {
          return (
            <React.Fragment key={key}>
              {renderInlineTokens(linkTok.tokens, anchors, onCiteClick, key, imgCtx)}
            </React.Fragment>
          );
        }
        return (
          <a
            key={key}
            href={linkTok.href}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--savor-primary)", textDecoration: "underline" }}
          >
            {renderInlineTokens(linkTok.tokens, anchors, onCiteClick, key, imgCtx)}
          </a>
        );
      }
      default: {
        const raw = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        return (
          <React.Fragment key={key}>
            {renderGlueSegments(
              splitTextWithCitationGlue(raw, anchors),
              onCiteClick,
              key,
              imgCtx,
            )}
          </React.Fragment>
        );
      }
    }
  });
}

function renderListItemTokens(
  item: Tokens.ListItem,
  anchors: ResolvedAnchor[],
  onCiteClick: CitationClickHandler,
  keyPrefix: string,
  imgCtx: ImageRenderContext,
): React.ReactNode[] {
  const checkboxNode = item.task ? (
    <input
      key={`${keyPrefix}-chk`}
      type="checkbox"
      className="folio-task-checkbox"
      checked={Boolean(item.checked)}
      readOnly
      disabled
      tabIndex={-1}
      aria-label={item.checked ? "已完成" : "未完成"}
    />
  ) : null;

  let checkboxInserted = !checkboxNode;
  const nodes: React.ReactNode[] = [];

  for (let idx = 0; idx < item.tokens.length; idx++) {
    const tok = item.tokens[idx];
    const tokKey = `${keyPrefix}-t${idx}`;

    if (tok.type === "space") {
      continue;
    }

    if (tok.type === "text" || tok.type === "paragraph") {
      const textTok = tok as Tokens.Text | Tokens.Paragraph;
      const soloImg = extractStandaloneImageToken(textTok.tokens);
      if (soloImg) {
        if (!checkboxInserted && checkboxNode) {
          nodes.push(checkboxNode);
          checkboxInserted = true;
        }
        const zipPath = parseFolioEpubHref(soloImg.href);
        if (zipPath && imgCtx.bookId) {
          nodes.push(
            <EpubCardFigure
              key={tokKey}
              bookId={imgCtx.bookId}
              zipPath={zipPath}
              alt={soloImg.text}
              onZoom={imgCtx.onImageClick}
              onRemove={imgCtx.onRemoveImage}
              onAsk={imgCtx.onAskImage}
            />,
          );
        } else if (soloImg.text) {
          nodes.push(
            <p key={tokKey} className="card-figure-caption-inline">
              [{soloImg.text}]
            </p>,
          );
        }
        continue;
      }

      const inlineContent = textTok.tokens
        ? renderInlineTokens(textTok.tokens, anchors, onCiteClick, tokKey, imgCtx)
        : renderGlueSegments(
            splitTextWithCitationGlue(textTok.text, anchors),
            onCiteClick,
            tokKey,
            imgCtx,
          );

      const leadingCheckbox = !checkboxInserted && checkboxNode ? checkboxNode : null;
      if (leadingCheckbox) checkboxInserted = true;

      if (item.loose || tok.type === "paragraph") {
        nodes.push(
          <p key={tokKey}>
            {leadingCheckbox}
            {inlineContent}
          </p>,
        );
      } else {
        nodes.push(
          <React.Fragment key={tokKey}>
            {leadingCheckbox}
            {inlineContent}
          </React.Fragment>,
        );
      }
      continue;
    }

    if (!checkboxInserted && checkboxNode) {
      nodes.push(checkboxNode);
      checkboxInserted = true;
    }
    nodes.push(...renderBlockTokens([tok], anchors, onCiteClick, tokKey, imgCtx));
  }

  if (!checkboxInserted && checkboxNode) {
    nodes.unshift(checkboxNode);
  }

  return nodes;
}

function renderBlockTokens(
  tokens: Token[],
  anchors: ResolvedAnchor[],
  onCiteClick: CitationClickHandler,
  keyPrefix: string,
  imgCtx: ImageRenderContext,
): React.ReactNode[] {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-b${idx}`;
    switch (token.type) {
      case "space":
        return null;
      case "paragraph": {
        const pTok = token as Tokens.Paragraph;
        const soloImg = extractStandaloneImageToken(pTok.tokens);
        if (soloImg) {
          const zipPath = parseFolioEpubHref(soloImg.href);
          if (zipPath && imgCtx.bookId) {
            return (
              <EpubCardFigure
                key={key}
                bookId={imgCtx.bookId}
                zipPath={zipPath}
                alt={soloImg.text}
                onZoom={imgCtx.onImageClick}
                onRemove={imgCtx.onRemoveImage}
                onAsk={imgCtx.onAskImage}
              />
            );
          }
          return soloImg.text ? (
            <p key={key} className="card-figure-caption-inline">
              [{soloImg.text}]
            </p>
          ) : null;
        }
        return <p key={key}>{renderInlineTokens(pTok.tokens, anchors, onCiteClick, key, imgCtx)}</p>;
      }
      case "text": {
        const tTok = token as Tokens.Text;
        return (
          <p key={key}>
            {tTok.tokens
              ? renderInlineTokens(tTok.tokens, anchors, onCiteClick, key, imgCtx)
              : renderGlueSegments(
                  splitTextWithCitationGlue(tTok.text, anchors),
                  onCiteClick,
                  key,
                  imgCtx,
                )}
          </p>
        );
      }
      case "heading": {
        const hTok = token as Tokens.Heading;
        return (
          <p key={key} style={{ fontWeight: 650 }}>
            {renderInlineTokens(hTok.tokens, anchors, onCiteClick, key, imgCtx)}
          </p>
        );
      }
      case "list": {
        const lTok = token as Tokens.List;
        const allTasks = !lTok.ordered && lTok.items.length > 0 && lTok.items.every((it) => it.task);
        const olStart =
          lTok.ordered && typeof lTok.start === "number" && lTok.start !== 1
            ? lTok.start
            : undefined;
        const listItems = lTok.items.map((item, itemIdx) => (
          <li key={`${key}-li${itemIdx}`} className={item.task ? "folio-task-item" : undefined}>
            {renderListItemTokens(item, anchors, onCiteClick, `${key}-li${itemIdx}`, imgCtx)}
          </li>
        ));
        return lTok.ordered ? (
          <ol key={key} start={olStart}>
            {listItems}
          </ol>
        ) : (
          <ul key={key} className={allTasks ? "folio-task-list" : undefined}>
            {listItems}
          </ul>
        );
      }
      case "blockquote": {
        const bqTok = token as Tokens.Blockquote;
        return (
          <blockquote key={key}>
            {renderBlockTokens(bqTok.tokens, anchors, onCiteClick, key, imgCtx)}
          </blockquote>
        );
      }
      case "code": {
        const codeTok = token as Tokens.Code;
        return (
          <pre key={key}>
            <code>{codeTok.text}</code>
          </pre>
        );
      }
      case "table": {
        const tblTok = token as Tokens.Table;
        return (
          <div key={key} className="folio-md-table-wrap">
            <table className="folio-md-table">
              <thead>
                <tr>
                  {tblTok.header.map((cell, cIdx) => (
                    <th
                      key={`${key}-th${cIdx}`}
                      style={tblTok.align[cIdx] ? { textAlign: tblTok.align[cIdx]! } : undefined}
                    >
                      {renderInlineTokens(
                        cell.tokens,
                        anchors,
                        onCiteClick,
                        `${key}-th${cIdx}`,
                        imgCtx,
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tblTok.rows.map((row, rIdx) => (
                  <tr key={`${key}-tr${rIdx}`}>
                    {row.map((cell, cIdx) => (
                      <td
                        key={`${key}-td${rIdx}-${cIdx}`}
                        style={tblTok.align[cIdx] ? { textAlign: tblTok.align[cIdx]! } : undefined}
                      >
                        {renderInlineTokens(
                          cell.tokens,
                          anchors,
                          onCiteClick,
                          `${key}-td${rIdx}-${cIdx}`,
                          imgCtx,
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "hr":
        return (
          <hr
            key={key}
            style={{ border: "none", borderTop: "1px solid var(--savor-divider)", margin: "8px 0" }}
          />
        );
      default: {
        const raw = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        if (!raw.trim()) return null;
        return (
          <p key={key}>
            {renderGlueSegments(
              splitTextWithCitationGlue(raw, anchors),
              onCiteClick,
              key,
              imgCtx,
            )}
          </p>
        );
      }
    }
  });
}

export interface MarkdownCitationsProps {
  body: string;
  bookId?: string;
  citations?: SummaryCitation[];
  assistantSourceIds?: string[];
  /** Canonical per-chapter reading order map used to merge contiguous citations into one link. */
  sourceOrder?: SourceOrderMap;
  onCiteClick: CitationClickHandler;
  onImageClick?: (info: LightboxImageInfo) => void;
  onRemoveImage?: (zipPath: string) => void;
  /** Enables the hover `问 AI` badge on EPUB figures */
  onAskImage?: AskImageHandler;
  /** Enables hover `问 AI` / `复制 LaTeX` actions on display formulas */
  onAskFormula?: AskFormulaHandler;
}

/**
 * XSS-safe Markdown + inline citation + KaTeX math renderer using `marked.lexer()` -> React nodes.
 * Guarantees every citation badge stays glued to its preceding character/formula and trailing punctuation
 * via `<span className="cite-glue" style={{ whiteSpace: "nowrap" }}>`.
 */
export function MarkdownWithCitations({
  body,
  bookId,
  citations,
  assistantSourceIds,
  sourceOrder,
  onCiteClick,
  onImageClick,
  onRemoveImage,
  onAskImage,
  onAskFormula,
}: MarkdownCitationsProps) {
  let anchoredText = body;
  let anchors: ResolvedAnchor[] = [];
  let extraBadges: CitationBadge[] = [];

  if (citations && citations.length > 0) {
    const res = buildCitationAnchoredText(body, citations, sourceOrder);
    anchoredText = res.anchoredText;
    anchors = res.anchors;
    extraBadges = res.fallbackBadges;
  } else if (assistantSourceIds && assistantSourceIds.length > 0) {
    const res = buildAssistantAnchoredText(body, assistantSourceIds, sourceOrder);
    anchoredText = res.anchoredText;
    anchors = res.anchors;
    extraBadges = res.uncitedBadges;
  }

  const { text: mathProtectedText, formulas } = extractMathPlaceholders(anchoredText);
  const tokens = marked.lexer(mathProtectedText, { gfm: true, breaks: true });
  const imgCtx: ImageRenderContext = {
    bookId,
    onImageClick,
    onRemoveImage,
    onAskImage,
    onAskFormula,
    formulas,
  };

  return (
    <>
      {renderBlockTokens(tokens, anchors, onCiteClick, "md", imgCtx)}
      {extraBadges.length > 0 && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 4,
            marginTop: 6,
            alignItems: "center",
          }}
        >
          {extraBadges.map((badge, idx) => (
            <span
              key={`${makeBadgeGroupKey(getBadgeSourceIds(badge))}-${idx}`}
              className="cite-glue"
              style={{ whiteSpace: "nowrap" }}
            >
              {renderCitationBadgeButton(badge, `extra-${idx}`, onCiteClick)}
            </span>
          ))}
        </div>
      )}
    </>
  );
}
