import React, { useEffect, useState } from "react";
import { marked, type Token, type Tokens } from "marked";
import type { SummaryCitation } from "@shared/contracts";
import { parseFolioEpubHref } from "../core/epubMeta";
import type { MobileSourceOrderMap } from "./citationPeek";
import { useOptionalMobileService } from "./serviceContext";

export interface MobileCardImageClickInfo {
  src: string;
  alt: string;
  zipPath: string;
}

function cleanCaptionForDisplay(alt: string, zipPath: string): string {
  const trimmed = alt.replace(/\\\]/g, "]").trim();
  if (!trimmed) return "";
  const baseName = zipPath.split("/").pop() ?? "";
  if (trimmed.toLowerCase() === baseName.toLowerCase()) return "";
  return trimmed;
}

function MobileEpubFigure({
  bookHash,
  zipPath,
  alt,
  inline = false,
  onImageClick,
}: {
  bookHash?: string;
  zipPath: string;
  alt: string;
  inline?: boolean;
  onImageClick?: (info: MobileCardImageClickInfo) => void;
}) {
  const service = useOptionalMobileService();
  const [src, setSrc] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const caption = cleanCaptionForDisplay(alt, zipPath);

  useEffect(() => {
    if (!bookHash || !service) {
      setSrc(null);
      setStatus("error");
      return;
    }
    let cancelled = false;
    setStatus("loading");
    void service
      .getBookEpubImageUrl(bookHash, zipPath)
      .then((url) => {
        if (cancelled) return;
        if (url) {
          setSrc(url);
          setStatus("ready");
        } else {
          setSrc(null);
          setStatus("error");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSrc(null);
          setStatus("error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bookHash, service, zipPath]);

  const content =
    status === "loading" ? (
      <div className="m-card-figure-skeleton" aria-label="正在加载原书插图" />
    ) : status === "ready" && src ? (
      <button
        type="button"
        className="m-card-figure-btn"
        aria-label={caption ? `放大查看插图：${caption}` : "放大查看原书插图"}
        onClick={(e) => {
          e.stopPropagation();
          onImageClick?.({ src, alt: caption, zipPath });
        }}
      >
        <img
          src={src}
          alt={caption || "原书插图"}
          className="m-card-figure-img"
          loading="lazy"
          draggable={false}
        />
      </button>
    ) : (
      <div className="m-card-figure-error">
        {caption ? `原书插图暂不可用（${caption}）` : "原书插图暂不可用"}
      </div>
    );

  if (inline) {
    return (
      <span className="m-card-figure-inline" data-epub-figure={zipPath}>
        {content}
      </span>
    );
  }

  return (
    <figure className="m-card-figure" data-epub-figure={zipPath}>
      {content}
      {caption && status === "ready" && (
        <figcaption className="m-card-figure-caption">{caption}</figcaption>
      )}
    </figure>
  );
}

export interface CitationBadge {
  num: number;
  sourceId: string;
  sourceIds?: string[];
  label?: string;
}

export function getMobileBadgeSourceIds(badge: CitationBadge): string[] {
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

export function groupContiguousMobileSourceIds(
  rawSourceIds: string[],
  sourceOrder?: MobileSourceOrderMap,
): string[][] {
  const uniqueIds: string[] = [];
  for (const raw of rawSourceIds) {
    const id = raw.trim();
    if (id && !uniqueIds.includes(id)) uniqueIds.push(id);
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
      bucketKey = `chapter:${ord.chapterKey}`;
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
      for (const e of bucket.entries) groups.push([e.id]);
      continue;
    }
    bucket.entries.sort((a, b) => a.orderIndex - b.orderIndex || a.firstSeen - b.firstSeen);
    let currentRun: string[] = [bucket.entries[0].id];
    let prevOrder = bucket.entries[0].orderIndex;
    for (let i = 1; i < bucket.entries.length; i += 1) {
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

function makeMobileCitationBadge(num: number, group: string[]): CitationBadge {
  return group.length > 1
    ? { num, sourceId: group[0], sourceIds: group }
    : { num, sourceId: group[0] };
}

function makeMobileGroupKey(group: string[]): string {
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

export function buildCitationAnchoredText(
  body: string,
  citations: SummaryCitation[],
  sourceOrder?: MobileSourceOrderMap,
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
        if (!fallbackRawIds.includes(sid)) fallbackRawIds.push(sid);
      }
      continue;
    }

    let insertPos = start + after.length;
    const trailingMatch = after.match(TRAILING_PUNCT_IN_AFTER_RE);
    if (trailingMatch && trailingMatch[0].length < after.length) {
      const candidatePos = insertPos - trailingMatch[0].length;
      if (candidatePos > 0) {
        insertPos = candidatePos;
      }
    }

    const existing = rawIdsByPos.get(insertPos);
    if (existing) {
      for (const sid of cleanedIds) {
        if (!existing.includes(sid)) existing.push(sid);
      }
    } else {
      rawIdsByPos.set(insertPos, [...cleanedIds]);
    }
  }

  const numberByGroupKey = new Map<string, number>();
  let nextNum = 1;
  const toBadges = (rawIds: string[]): CitationBadge[] => {
    const groups = groupContiguousMobileSourceIds(rawIds, sourceOrder);
    const out: CitationBadge[] = [];
    const seenKeys = new Set<string>();
    for (const group of groups) {
      const key = makeMobileGroupKey(group);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      let num = numberByGroupKey.get(key);
      if (num === undefined) {
        num = nextNum++;
        numberByGroupKey.set(key, num);
      }
      out.push(makeMobileCitationBadge(num, group));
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
  for (let i = sortedPositions.length - 1; i >= 0; i -= 1) {
    const pos = sortedPositions[i];
    const marker = `\uE000CITE:${i}\uE001`;
    anchoredText = anchoredText.slice(0, pos) + marker + anchoredText.slice(pos);
  }

  return { anchoredText, anchors, fallbackBadges };
}

function splitLastGrapheme(text: string): { head: string; tail: string } {
  if (!text) return { head: "", tail: "" };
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
 * Parses AI assistant messages containing `[说明](#book-source-<sourceId>)` links as well as
 * `[1]` / `[1, 2]` / `[src_...]` markers, gluing every inline badge to its preceding character
 * and trailing punctuation.
 */
export function buildAssistantAnchoredText(
  content: string,
  sourceIds: string[] = [],
): { anchoredText: string; anchors: ResolvedAnchor[]; uncitedBadges: CitationBadge[] } {
  const anchors: ResolvedAnchor[] = [];
  const usedSourceIds = new Set<string>();
  const numberBySourceId = new Map<string, number>();

  sourceIds.forEach((sid, idx) => {
    if (sid.trim()) {
      numberBySourceId.set(sid.trim(), idx + 1);
    }
  });

  const getOrAssignNum = (sid: string): number => {
    const existing = numberBySourceId.get(sid);
    if (existing !== undefined) return existing;
    const next = numberBySourceId.size + 1;
    numberBySourceId.set(sid, next);
    return next;
  };

  // 1) Parse `[说明](#book-source-<sourceId>)`
  const bookSourceLinkRe = /\[([^\]]+)\]\(#book-source-([^)\s]+)\)/g;
  let anchoredText = content.replace(bookSourceLinkRe, (_full, rawLabel: string, rawSid: string) => {
    const sourceId = decodeURIComponent(rawSid.trim());
    if (!sourceId) return rawLabel;
    const num = getOrAssignNum(sourceId);
    usedSourceIds.add(sourceId);
    const trimmedLabel = rawLabel.trim();
    const displayLabel =
      trimmedLabel && trimmedLabel.length <= 10 ? trimmedLabel : `原文 ${num}`;
    const anchorIdx = anchors.length;
    anchors.push({
      index: anchorIdx,
      badges: [{ num, sourceId, label: displayLabel }],
    });
    return `\uE000CITE:${anchorIdx}\uE001`;
  });

  // 2) Parse `[1]`, `[1, 2]`, `[src_...]` if sourceIds provided
  if (sourceIds.length > 0) {
    const inlineCiteRe = /\[(\d+(?:\s*,\s*\d+)*|src_[a-zA-Z0-9_-]+)\]/g;
    anchoredText = anchoredText.replace(inlineCiteRe, (full, inner: string) => {
      const badges: CitationBadge[] = [];
      if (inner.startsWith("src_")) {
        const idx = sourceIds.indexOf(inner);
        if (idx >= 0) {
          badges.push({ num: idx + 1, sourceId: inner });
          usedSourceIds.add(inner);
        }
      } else {
        const nums = inner
          .split(",")
          .map((n) => Number(n.trim()))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= sourceIds.length);
        for (const n of nums) {
          const sid = sourceIds[n - 1];
          if (!badges.some((b) => b.sourceId === sid)) {
            badges.push({ num: n, sourceId: sid });
            usedSourceIds.add(sid);
          }
        }
      }
      if (badges.length === 0) return full;
      const anchorIdx = anchors.length;
      anchors.push({ index: anchorIdx, badges });
      return `\uE000CITE:${anchorIdx}\uE001`;
    });
  }

  const uncitedBadges: CitationBadge[] = [];
  sourceIds.forEach((sid, idx) => {
    if (!usedSourceIds.has(sid)) {
      uncitedBadges.push({ num: idx + 1, sourceId: sid });
    }
  });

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

export type MobileCitationClickHandler = (sourceId: string, sourceIds?: string[]) => void;

function renderMobileBadgeButton(
  badge: CitationBadge,
  key: string,
  onCiteClick: MobileCitationClickHandler,
): React.ReactNode {
  const ids = getMobileBadgeSourceIds(badge);
  const isSpan = ids.length > 1;
  return (
    <button
      key={key}
      type="button"
      className="m-cite-btn folio-tabular"
      data-source-id={badge.sourceId}
      data-source-ids={isSpan ? ids.join(",") : undefined}
      aria-label={
        isSpan
          ? `查看原文引用 ${badge.label ?? badge.num}，共 ${ids.length} 句连续原文`
          : `查看原文引用 ${badge.label ?? badge.num}`
      }
      onClick={(e) => {
        e.stopPropagation();
        onCiteClick(badge.sourceId, ids);
      }}
    >
      {badge.label ?? badge.num}
    </button>
  );
}

function renderGlueSegments(
  segments: InlineSegment[],
  onCiteClick: MobileCitationClickHandler,
  keyPrefix: string,
): React.ReactNode[] {
  return segments.map((seg, idx) => {
    const key = `${keyPrefix}-s${idx}`;
    if (seg.type === "text") {
      return <React.Fragment key={key}>{seg.text}</React.Fragment>;
    }
    return (
      <span key={key} className="cite-glue" style={{ whiteSpace: "nowrap" }}>
        {seg.leadChar}
        {seg.badges.map((badge, bIdx) =>
          renderMobileBadgeButton(badge, `${key}-b${bIdx}`, onCiteClick),
        )}
        {seg.trailingPunct}
      </span>
    );
  });
}

interface RenderContext {
  anchors: ResolvedAnchor[];
  onCiteClick: MobileCitationClickHandler;
  bookHash?: string;
  onImageClick?: (info: MobileCardImageClickInfo) => void;
}

function getStandaloneFolioImageToken(
  tokens: Token[] | undefined,
): { zipPath: string; alt: string } | null {
  if (!tokens || tokens.length === 0) return null;
  const meaningful = tokens.filter((t) => {
    if (t.type === "space") return false;
    if (t.type === "text" && !(t as Tokens.Text).text.trim()) return false;
    return true;
  });
  if (meaningful.length !== 1 || meaningful[0].type !== "image") return null;
  const imgTok = meaningful[0] as Tokens.Image;
  const zipPath = parseFolioEpubHref(imgTok.href);
  if (!zipPath) return null;
  return { zipPath, alt: imgTok.text || "" };
}

function renderInlineTokens(
  tokens: Token[] | undefined,
  ctx: RenderContext,
  keyPrefix: string,
): React.ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  const { anchors, onCiteClick, bookHash, onImageClick } = ctx;
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-i${idx}`;
    switch (token.type) {
      case "text": {
        const textTok = token as Tokens.Text;
        if (textTok.tokens && textTok.tokens.length > 0) {
          return (
            <React.Fragment key={key}>
              {renderInlineTokens(textTok.tokens, ctx, key)}
            </React.Fragment>
          );
        }
        return (
          <React.Fragment key={key}>
            {renderGlueSegments(splitTextWithCitationGlue(textTok.text, anchors), onCiteClick, key)}
          </React.Fragment>
        );
      }
      case "escape": {
        const escTok = token as Tokens.Escape;
        return (
          <React.Fragment key={key}>
            {renderGlueSegments(splitTextWithCitationGlue(escTok.text, anchors), onCiteClick, key)}
          </React.Fragment>
        );
      }
      case "strong": {
        const strongTok = token as Tokens.Strong;
        return (
          <strong key={key}>
            {renderInlineTokens(strongTok.tokens, ctx, key)}
          </strong>
        );
      }
      case "em": {
        const emTok = token as Tokens.Em;
        return (
          <em key={key}>{renderInlineTokens(emTok.tokens, ctx, key)}</em>
        );
      }
      case "del": {
        const delTok = token as Tokens.Del;
        return (
          <del key={key}>{renderInlineTokens(delTok.tokens, ctx, key)}</del>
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
        if (!zipPath) {
          return imgTok.text ? <React.Fragment key={key}>{imgTok.text}</React.Fragment> : null;
        }
        return (
          <MobileEpubFigure
            key={key}
            bookHash={bookHash}
            zipPath={zipPath}
            alt={imgTok.text || ""}
            inline
            onImageClick={onImageClick}
          />
        );
      }
      case "link": {
        const linkTok = token as Tokens.Link;
        if (linkTok.href?.startsWith("#book-source-")) {
          const sid = decodeURIComponent(linkTok.href.slice("#book-source-".length).trim());
          return (
            <button
              key={key}
              type="button"
              className="m-cite-btn"
              data-source-id={sid}
              onClick={(e) => {
                e.stopPropagation();
                if (sid) onCiteClick(sid);
              }}
            >
              {linkTok.text || "原文"}
            </button>
          );
        }
        if (!isSafeHref(linkTok.href)) {
          return (
            <React.Fragment key={key}>
              {renderInlineTokens(linkTok.tokens, ctx, key)}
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
            {renderInlineTokens(linkTok.tokens, ctx, key)}
          </a>
        );
      }
      default: {
        const raw = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        return (
          <React.Fragment key={key}>
            {renderGlueSegments(splitTextWithCitationGlue(raw, anchors), onCiteClick, key)}
          </React.Fragment>
        );
      }
    }
  });
}

function renderListItemTokens(
  item: Tokens.ListItem,
  ctx: RenderContext,
  keyPrefix: string,
): React.ReactNode[] {
  const { anchors, onCiteClick, bookHash, onImageClick } = ctx;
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
      const standaloneImg = getStandaloneFolioImageToken(textTok.tokens);
      if (standaloneImg) {
        if (!checkboxInserted && checkboxNode) {
          nodes.push(checkboxNode);
          checkboxInserted = true;
        }
        nodes.push(
          <MobileEpubFigure
            key={tokKey}
            bookHash={bookHash}
            zipPath={standaloneImg.zipPath}
            alt={standaloneImg.alt}
            onImageClick={onImageClick}
          />,
        );
        continue;
      }

      const inlineContent = textTok.tokens
        ? renderInlineTokens(textTok.tokens, ctx, tokKey)
        : renderGlueSegments(splitTextWithCitationGlue(textTok.text, anchors), onCiteClick, tokKey);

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
    nodes.push(...renderBlockTokens([tok], ctx, tokKey));
  }

  if (!checkboxInserted && checkboxNode) {
    nodes.unshift(checkboxNode);
  }

  return nodes;
}

function renderBlockTokens(
  tokens: Token[],
  ctx: RenderContext,
  keyPrefix: string,
): React.ReactNode[] {
  const { anchors, onCiteClick, bookHash, onImageClick } = ctx;
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-b${idx}`;
    switch (token.type) {
      case "space":
        return null;
      case "paragraph": {
        const pTok = token as Tokens.Paragraph;
        const standaloneImg = getStandaloneFolioImageToken(pTok.tokens);
        if (standaloneImg) {
          return (
            <MobileEpubFigure
              key={key}
              bookHash={bookHash}
              zipPath={standaloneImg.zipPath}
              alt={standaloneImg.alt}
              onImageClick={onImageClick}
            />
          );
        }
        return <p key={key}>{renderInlineTokens(pTok.tokens, ctx, key)}</p>;
      }
      case "text": {
        const tTok = token as Tokens.Text;
        return (
          <p key={key}>
            {tTok.tokens
              ? renderInlineTokens(tTok.tokens, ctx, key)
              : renderGlueSegments(splitTextWithCitationGlue(tTok.text, anchors), onCiteClick, key)}
          </p>
        );
      }
      case "heading": {
        const hTok = token as Tokens.Heading;
        return (
          <p key={key} style={{ fontWeight: 650 }}>
            {renderInlineTokens(hTok.tokens, ctx, key)}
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
            {renderListItemTokens(item, ctx, `${key}-li${itemIdx}`)}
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
            {renderBlockTokens(bqTok.tokens, ctx, key)}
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
      case "hr":
        return (
          <hr
            key={key}
            style={{ border: "none", borderTop: "1px solid var(--savor-divider)", margin: "10px 0" }}
          />
        );
      default: {
        const raw = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        if (!raw.trim()) return null;
        return (
          <p key={key}>
            {renderGlueSegments(splitTextWithCitationGlue(raw, anchors), onCiteClick, key)}
          </p>
        );
      }
    }
  });
}

export interface MarkdownCitationsProps {
  body: string;
  citations?: SummaryCitation[];
  assistantMode?: boolean;
  assistantSourceIds?: string[];
  sourceOrder?: MobileSourceOrderMap;
  showCitations?: boolean;
  bookHash?: string;
  onImageClick?: (info: MobileCardImageClickInfo) => void;
  onCiteClick: MobileCitationClickHandler;
}

export function MarkdownWithCitations({
  body,
  citations,
  assistantMode = false,
  assistantSourceIds,
  sourceOrder,
  showCitations = true,
  bookHash,
  onImageClick,
  onCiteClick,
}: MarkdownCitationsProps) {
  let anchoredText = body;
  let anchors: ResolvedAnchor[] = [];
  let extraBadges: CitationBadge[] = [];

  if (citations && citations.length > 0) {
    const res = buildCitationAnchoredText(body, citations, sourceOrder);
    anchoredText = res.anchoredText;
    anchors = res.anchors;
    extraBadges = res.fallbackBadges;
  } else if (assistantMode || (assistantSourceIds && assistantSourceIds.length > 0)) {
    const res = buildAssistantAnchoredText(body, assistantSourceIds ?? []);
    anchoredText = res.anchoredText;
    anchors = res.anchors;
    extraBadges = res.uncitedBadges;
  }

  const tokens = marked.lexer(anchoredText, { gfm: true, breaks: true });
  const renderCtx: RenderContext = { anchors, onCiteClick, bookHash, onImageClick };

  return (
    <div className={showCitations ? "" : "m-hide-citations"}>
      {renderBlockTokens(tokens, renderCtx, "md")}
      {showCitations && extraBadges.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
          {extraBadges.map((badge, idx) => (
            <span
              key={`${makeMobileGroupKey(getMobileBadgeSourceIds(badge))}-${idx}`}
              className="cite-glue"
              style={{ whiteSpace: "nowrap" }}
            >
              {renderMobileBadgeButton(badge, `extra-${idx}`, onCiteClick)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
