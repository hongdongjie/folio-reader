import type { BookFigure } from "@/contracts/domain";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";

export const FOLIO_EPUB_SCHEME = "folio-epub://";

const MAX_IMAGE_CACHE_ENTRIES = 64;
const imageUrlCache = new Map<string, string | null>();
const inflightLoads = new Map<string, Promise<string | null>>();

function makeCacheKey(bookId: string, zipPath: string): string {
  return `${bookId}\u0000${zipPath}`;
}

function touchCache(key: string, value: string | null): void {
  if (imageUrlCache.has(key)) {
    imageUrlCache.delete(key);
  }
  imageUrlCache.set(key, value);
  while (imageUrlCache.size > MAX_IMAGE_CACHE_ENTRIES) {
    const oldest = imageUrlCache.keys().next().value;
    if (oldest !== undefined) {
      imageUrlCache.delete(oldest);
    } else {
      break;
    }
  }
}

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * Parses and validates a `folio-epub://...` URL back into a safe normalized ZIP path.
 * Returns `null` for non-EPUB schemes or unsafe traversal paths.
 */
export function parseFolioEpubHref(href: string | null | undefined): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith(FOLIO_EPUB_SCHEME)) return null;
  const rawPath = trimmed.slice(FOLIO_EPUB_SCHEME.length).split(/[?#]/, 1)[0];
  if (!rawPath || rawPath.includes("\0")) return null;
  const replaced = rawPath.replace(/\\/g, "/");
  if (replaced.startsWith("/") || /^[a-zA-Z]:/.test(replaced)) return null;

  const stack: string[] = [];
  for (const rawSeg of replaced.split("/")) {
    const seg = safeDecodeSegment(rawSeg);
    if (!seg || seg === ".") continue;
    if (seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return null;
    }
    stack.push(seg);
  }
  return stack.length > 0 ? stack.join("/") : null;
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Encodes a normalized EPUB internal `zipPath` into a Markdown-safe `folio-epub://...` URL. */
export function buildFolioEpubHref(zipPath: string): string {
  const clean = zipPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0 && s !== ".")
    .map(encodeSegment)
    .join("/");
  return `${FOLIO_EPUB_SCHEME}${clean}`;
}

export function hasFolioEpubImages(body: string): boolean {
  return body.includes(FOLIO_EPUB_SCHEME);
}

export function getCachedEpubImageUrl(bookId: string, zipPath: string): string | null | undefined {
  const key = makeCacheKey(bookId, zipPath);
  if (!imageUrlCache.has(key)) return undefined;
  const val = imageUrlCache.get(key) ?? null;
  // Refresh LRU recency
  imageUrlCache.delete(key);
  imageUrlCache.set(key, val);
  return val;
}

export function clearEpubImageCache(bookId?: string): void {
  if (!bookId) {
    imageUrlCache.clear();
    return;
  }
  const prefix = `${bookId}\u0000`;
  for (const key of Array.from(imageUrlCache.keys())) {
    if (key.startsWith(prefix)) {
      imageUrlCache.delete(key);
    }
  }
}

export async function loadEpubImageUrl(bookId: string, zipPath: string): Promise<string | null> {
  if (!bookId || !zipPath || !isTauriRuntime()) return null;
  const key = makeCacheKey(bookId, zipPath);
  if (imageUrlCache.has(key)) {
    return getCachedEpubImageUrl(bookId, zipPath) ?? null;
  }
  const existing = inflightLoads.get(key);
  if (existing) return existing;

  const task = callIpc("books_read_epub_image_data_url", { bookId, zipPath })
    .then((dataUrl) => {
      const resolved = dataUrl && dataUrl.startsWith("data:image/") ? dataUrl : null;
      touchCache(key, resolved);
      return resolved;
    })
    .catch(() => {
      touchCache(key, null);
      return null;
    })
    .finally(() => {
      inflightLoads.delete(key);
    });

  inflightLoads.set(key, task);
  return task;
}

const STANDALONE_FOLIO_IMG_LINE_RE = /^[ \t]*!\[((?:\\.|[^\]\n])*)\]\((folio-epub:\/\/[^)\s]+)\)[ \t]*$/;
const INLINE_FOLIO_IMG_RE = /!\[((?:\\.|[^\]\n])*)\]\((folio-epub:\/\/[^)\s]+)\)/g;

export interface BodyParagraphBlock {
  /** 0-based index in the full block array (including figure blocks). */
  blockIndex: number;
  /** 0-based index among non-figure prose blocks, or -1 for figure blocks. */
  proseIndex: number;
  raw: string;
  isFigure: boolean;
  figureZipPath?: string;
  preview: string;
}

function splitMarkdownBlocks(body: string): string[] {
  const normalized = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized) return [];
  const lines = normalized.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;

  const flush = () => {
    if (current.length > 0) {
      blocks.push(current.join("\n"));
      current = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && trimmed === "") {
      flush();
      continue;
    }
    if (!inFence && STANDALONE_FOLIO_IMG_LINE_RE.test(line)) {
      flush();
      blocks.push(trimmed);
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

/** Splits card body into paragraph blocks while keeping prose text verbatim. */
export function parseBodyParagraphBlocks(body: string): BodyParagraphBlock[] {
  const rawBlocks = splitMarkdownBlocks(body);
  let proseCount = 0;
  return rawBlocks.map((raw, blockIndex) => {
    const m = raw.match(STANDALONE_FOLIO_IMG_LINE_RE);
    if (m) {
      const zipPath = parseFolioEpubHref(m[2]) ?? undefined;
      return {
        blockIndex,
        proseIndex: -1,
        raw,
        isFigure: true,
        figureZipPath: zipPath,
        preview: m[1].replace(/\\\]/g, "]").trim() || zipPath || "原书插图",
      };
    }
    const proseIndex = proseCount++;
    const compact = raw.replace(/\s+/g, " ").trim();
    const preview = compact.length > 42 ? `${compact.slice(0, 42)}…` : compact;
    return {
      blockIndex,
      proseIndex,
      raw,
      isFigure: false,
      preview,
    };
  });
}

function sanitizeCaptionForMarkdown(caption: string): string {
  return caption
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\]/g, "\\]");
}

/**
 * Inserts a standalone `![caption](folio-epub://...)` paragraph immediately below the selected
 * prose paragraph (preserving every character of prose so `citations[].after` never breaks).
 */
export function insertFigureAfterParagraph(
  body: string,
  targetProseIndex: number,
  figure: Pick<BookFigure, "zipPath" | "caption" | "alt">,
  customCaption?: string,
): string {
  const blocks = parseBodyParagraphBlocks(body);
  const rawCaption =
    customCaption !== undefined
      ? customCaption
      : figure.caption.trim() || figure.alt.trim() || "";
  const cleanCaption = sanitizeCaptionForMarkdown(rawCaption);
  const figureLine = `![${cleanCaption}](${buildFolioEpubHref(figure.zipPath)})`;

  if (blocks.length === 0) {
    return figureLine;
  }

  let insertAt = blocks.length;
  const targetBlock = blocks.find((b) => !b.isFigure && b.proseIndex === targetProseIndex);
  if (targetBlock) {
    // Insert right after the target prose block (and after any figures already attached to that same paragraph)
    insertAt = targetBlock.blockIndex + 1;
    while (insertAt < blocks.length && blocks[insertAt].isFigure) {
      insertAt += 1;
    }
  }

  const nextRaw = blocks.map((b) => b.raw);
  nextRaw.splice(insertAt, 0, figureLine);
  return nextRaw.join("\n\n");
}

/** Removes all occurrences of the figure matching `zipPath` from a card body cleanly. */
export function removeFigureFromBody(body: string, zipPath: string): string {
  const targetLower = zipPath.trim().toLowerCase();
  const blocks = parseBodyParagraphBlocks(body);
  const kept: string[] = [];

  for (const blk of blocks) {
    if (blk.isFigure && blk.figureZipPath?.toLowerCase() === targetLower) {
      continue;
    }
    if (blk.raw.includes(FOLIO_EPUB_SCHEME)) {
      const cleaned = blk.raw.replace(INLINE_FOLIO_IMG_RE, (full, _alt, href: string) => {
        const parsed = parseFolioEpubHref(href);
        return parsed && parsed.toLowerCase() === targetLower ? "" : full;
      });
      if (cleaned.trim()) {
        kept.push(cleaned.trimEnd());
      }
    } else {
      kept.push(blk.raw);
    }
  }

  return kept.join("\n\n").trim();
}

export function extractFigureZipPathsFromBody(body: string): string[] {
  if (!body.includes(FOLIO_EPUB_SCHEME)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  INLINE_FOLIO_IMG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_FOLIO_IMG_RE.exec(body)) !== null) {
    const zp = parseFolioEpubHref(m[2]);
    if (zp && !seen.has(zp.toLowerCase())) {
      seen.add(zp.toLowerCase());
      out.push(zp);
    }
  }
  return out;
}

/** Strips `folio-epub://` image syntax cleanly when copying without SiYuan asset upload. */
export function stripFolioEpubImagesForPlainCopy(body: string): string {
  if (!body.includes(FOLIO_EPUB_SCHEME)) return body;
  const blocks = parseBodyParagraphBlocks(body);
  const kept: string[] = [];
  for (const blk of blocks) {
    if (blk.isFigure) continue;
    const cleaned = blk.raw.replace(INLINE_FOLIO_IMG_RE, "").trimEnd();
    if (cleaned.trim()) kept.push(cleaned);
  }
  return kept.join("\n\n").trim();
}

/**
 * Extracts `(spineIndex, blockIndex)` pairs encoded inside canonical Folio `SourceBlock.id`s
 * (`src_<hash8>_<spine>_<block>_<sent>_<text10>`), used to prioritize nearby EPUB figures in the picker.
 */
export function extractSourceBlockPositions(
  sourceIds: string[],
): { spineIndex: number; blockIndex: number }[] {
  const out: { spineIndex: number; blockIndex: number }[] = [];
  for (const sid of sourceIds) {
    const m = sid.match(/^src_[^_]+_(\d+)_(\d+)_\d+_/);
    if (m) {
      out.push({ spineIndex: Number(m[1]), blockIndex: Number(m[2]) });
    }
  }
  return out;
}
