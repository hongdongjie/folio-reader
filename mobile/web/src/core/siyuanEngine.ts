/**
 * Folio Mobile — SiYuan Notes Single-Card Send Engine
 *
 * 1:1 behavioral port of desktop `src-tauri/src/sync/siyuan.rs`:
 * - Topic & cleanTitle extraction (`topicLabel` > inline `【...】` suffix)
 * - Conservative long-paragraph splitting & `##### ` / `###### ` Markdown formatting
 * - Open notebook listing & topic document matching (exact title > alias, preferred book notebook)
 * - Full 6 result statuses: `created` / `appended` / `duplicate` / `ambiguous` / `unreachable` / `error`
 * - Book database (`avID`) discovery, auto-creation, and block linking via `/api/av/addAttributeViewBlocks`
 * - `topicMemory` & `binding` persistence with bidirectional state sync trigger
 */

import {
  SIYUAN_BLOCK_ID_PATTERN,
  type MobileSendSiYuanInput,
  type MobileSendSiYuanResult,
  type MobileSiYuanCandidate,
  type SharedSiYuanBindingPayload,
  type SharedSiYuanBindingRecord,
} from "../../../shared/contracts";
import { createEventId } from "../../../shared/protocol";
import { NativeBridgeError, type NativeBridgeClient } from "./nativeBridge";

export interface SiYuanNotebook {
  id: string;
  name: string;
  closed: boolean;
}

export interface SiYuanDatabaseInfo {
  avID: string;
  avBlockID: string;
  avName: string;
  box: string;
  rootId: string;
  hpath: string;
  updated: string;
}

export interface ExtractedCardText {
  topic: string;
  cleanTitle: string;
  formattedBody: string;
  fullMarkdown: string;
}

export interface NormalizedBookTitle {
  full: string;
  primary: string;
  bare: string;
}

interface TopicDocCandidateInternal {
  id: string;
  boxId: string;
  notebookName: string;
  hpath: string;
  title: string;
  updated: string;
  matchKindTitle: boolean;
}

interface ChildBlock {
  id: string;
  blockType?: string;
  subtype?: string;
  content?: string;
}

class SiYuanRequestError extends Error {
  readonly unreachable: boolean;
  readonly code?: string;

  constructor(message: string, options?: { unreachable?: boolean; code?: string }) {
    super(message);
    this.name = "SiYuanRequestError";
    this.unreachable = Boolean(options?.unreachable);
    this.code = options?.code;
  }
}

// =============================================================================
// 1. Pure Formatting, Parsing & Matching Helpers (1:1 parity with siyuan.rs)
// =============================================================================

export function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

export function sanitizeDocTitle(title: string): string {
  let out = "";
  let prevInvalid = false;
  for (const ch of title) {
    if (
      ch === "\\" ||
      ch === "/" ||
      ch === ":" ||
      ch === "*" ||
      ch === "?" ||
      ch === '"' ||
      ch === "<" ||
      ch === ">" ||
      ch === "|" ||
      ch === "\r" ||
      ch === "\n"
    ) {
      if (!prevInvalid) {
        out += "_";
        prevInvalid = true;
      }
    } else {
      out += ch;
      prevInvalid = false;
    }
  }
  return out.trim();
}

export function formatSiYuanTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export function generateSiYuanId(date = new Date()): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const ts = formatSiYuanTimestamp(date);
  const bytes = new Uint8Array(7);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let suffix = "";
  for (let i = 0; i < 7; i++) {
    suffix += alphabet[bytes[i] % 36];
  }
  return `${ts}-${suffix}`;
}

function updateQuoteStack(stack: string[], ch: string): void {
  if (stack.length > 0 && stack[stack.length - 1] === ch) {
    stack.pop();
    return;
  }
  const closingMap: Record<string, string> = {
    "“": "”",
    "‘": "’",
    "「": "」",
    "『": "』",
    "（": "）",
    "(": ")",
    "【": "】",
    "[": "]",
    "《": "》",
    '"': '"',
  };
  const close = closingMap[ch];
  if (close) {
    stack.push(close);
  }
}

const CLOSING_PUNCT_SET = new Set([
  "”",
  "’",
  "」",
  "』",
  "）",
  ")",
  "】",
  "]",
  "》",
  '"',
  "'",
]);
const SENTENCE_END_SET = new Set(["。", "！", "？", "!", "?"]);

/**
 * Conservative paragraph break formatter matching `siyuan.rs::format_summary_body`.
 */
export function formatSummaryBody(body: string): string {
  const chars = Array.from(body);
  if (chars.length < 180 || body.includes("\n") || body.includes("\r")) {
    return body;
  }

  const totalChars = chars.length;
  const stack: string[] = [];
  const breaks: number[] = [];
  let lastBreakIdx = 0;

  let i = 0;
  while (i < totalChars) {
    const ch = chars[i];
    updateQuoteStack(stack, ch);

    if (SENTENCE_END_SET.has(ch)) {
      let j = i + 1;
      while (j < totalChars && CLOSING_PUNCT_SET.has(chars[j])) {
        updateQuoteStack(stack, chars[j]);
        j += 1;
      }
      const endIdx = j;
      if (stack.length === 0 && endIdx - lastBreakIdx >= 100 && totalChars - endIdx >= 40) {
        breaks.push(endIdx);
        lastBreakIdx = endIdx;
      }
      i = j;
      continue;
    }

    i += 1;
  }

  if (breaks.length === 0) return body;

  const segments: string[] = [];
  let start = 0;
  for (const end of breaks) {
    segments.push(chars.slice(start, end).join(""));
    start = end;
  }
  segments.push(chars.slice(start).join(""));
  return segments.join("\n\n");
}

function splitInlineTopicSuffix(rawTitle: string): [string, string] {
  if (rawTitle.endsWith("】")) {
    const withoutClose = rawTitle.slice(0, -1);
    const openIdx = withoutClose.lastIndexOf("【");
    if (openIdx >= 0) {
      const inside = withoutClose.slice(openIdx + 1).trim();
      if (inside && !inside.includes("】")) {
        const before = withoutClose.slice(0, openIdx).trim();
        return [before || rawTitle, inside];
      }
    }
  }
  return [rawTitle, ""];
}

export function normalizeHeadingLevel(level?: number): 5 | 6 {
  return level === 6 ? 6 : 5;
}

function headingMarkdownPrefix(level: 5 | 6): "#####" | "######" {
  return level === 6 ? "######" : "#####";
}

function headingSubtype(level: 5 | 6): "h5" | "h6" {
  return level === 6 ? "h6" : "h5";
}

function formatHeadingMarkdown(level: 5 | 6, cleanTitle: string, body: string): string {
  const prefix = headingMarkdownPrefix(level);
  return body ? `${prefix} ${cleanTitle}\n\n${body}` : `${prefix} ${cleanTitle}`;
}

export function extractTopicAndTitle(
  title: string,
  topicLabel: string,
  body: string,
  fallbackTopic = "",
  level?: number,
): ExtractedCardText {
  const headingLevel = normalizeHeadingLevel(level);
  const rawTitle = title.trim();
  const [cleanTitle, inlineTopic] = splitInlineTopicSuffix(rawTitle);
  const topic = topicLabel.trim() || inlineTopic || fallbackTopic.trim();
  const formattedBody = formatSummaryBody(body);
  const fullMarkdown = formatHeadingMarkdown(headingLevel, cleanTitle, formattedBody);

  return {
    topic,
    cleanTitle,
    formattedBody,
    fullMarkdown,
  };
}

const STRIP_SNIPPET_CHARS = new Set([
  "*",
  "_",
  "`",
  "~",
  "=",
  "#",
  ">",
  "[",
  "]",
  "(",
  ")",
  "（",
  "）",
  "《",
  "》",
  "“",
  "”",
  '"',
  "'",
]);

const FOLIO_EPUB_SCHEME = "folio-epub://";
const MAX_SIYUAN_ASSET_BYTES = 8 * 1024 * 1024;

function findUnescapedChar(s: string, start: number, target: string): number {
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      return -1;
    }
    if (ch === target) {
      return i;
    }
  }
  return -1;
}

function parseMarkdownImageAt(
  text: string,
  start: number,
): { alt: string; dest: string; end: number } | null {
  if (!text.startsWith("![", start)) return null;
  const closeBracket = findUnescapedChar(text, start + 2, "]");
  if (closeBracket < 0 || text[closeBracket + 1] !== "(") return null;
  const closeParen = findUnescapedChar(text, closeBracket + 2, ")");
  if (closeParen < 0) return null;
  const alt = text.slice(start + 2, closeBracket);
  const dest = text.slice(closeBracket + 2, closeParen).trim();
  if (!dest) return null;
  return { alt, dest, end: closeParen + 1 };
}

function isStandaloneMarkdownImageLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("![")) return false;
  const parsed = parseMarkdownImageAt(trimmed, 0);
  return Boolean(parsed && parsed.end === trimmed.length);
}

function stripMarkdownImagesFromLine(line: string): string {
  if (!line.includes("![")) return line;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "!" && line[i + 1] === "[") {
      const parsed = parseMarkdownImageAt(line, i);
      if (parsed) {
        i = parsed.end;
        continue;
      }
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function parseFolioEpubHref(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed.startsWith(FOLIO_EPUB_SCHEME)) return null;
  const raw = trimmed.slice(FOLIO_EPUB_SCHEME.length).split(/[?#]/)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const normalized = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return null;
  const segs = normalized.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return null;
  return segs.join("/");
}

function sanitizeAssetFilename(rawPath: string, mimeType: string): string {
  const base = rawPath.replace(/\\/g, "/").split("/").pop() || "folio-figure";
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
  const extFromMime =
    mimeType === "image/jpeg"
      ? "jpg"
      : mimeType === "image/webp"
        ? "webp"
        : mimeType === "image/gif"
          ? "gif"
          : mimeType === "image/svg+xml"
            ? "svg"
            : "png";
  let name = !cleaned
    ? `folio-figure.${extFromMime}`
    : cleaned.includes(".")
      ? cleaned
      : `${cleaned}.${extFromMime}`;
  if (name.length > 80) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot - 1 <= 8 ? name.slice(dot + 1) : extFromMime;
    const stem = name.slice(0, Math.max(1, 80 - ext.length - 1)).replace(/^[._]+|[._]+$/g, "");
    name = `${stem || "folio-figure"}.${ext}`;
  }
  if (!/^[a-zA-Z0-9]/.test(name)) {
    name = `fig_${name}`;
  }
  return name;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let part = "";
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]);
    }
    binary += part;
  }
  return btoa(binary);
}

function collapseExtraBlankLines(text: string): string {
  const lines: string[] = [];
  let prevBlank = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (lines.length > 0 && !prevBlank) {
        lines.push("");
        prevBlank = true;
      }
    } else {
      lines.push(line);
      prevBlank = false;
    }
  }
  while (lines.length > 0 && !lines[lines.length - 1]) {
    lines.pop();
  }
  return lines.join("\n");
}

export function extractDistinctiveBodySnippet(body: string): string {
  const formatted = formatSummaryBody(body);
  let firstPara = "";
  for (const line of formatted.split(/\r?\n/)) {
    if (isStandaloneMarkdownImageLine(line)) continue;
    const withoutImages = stripMarkdownImagesFromLine(line);
    const cleaned = Array.from(withoutImages)
      .filter((c) => !STRIP_SNIPPET_CHARS.has(c))
      .join("")
      .trim();
    if (Array.from(cleaned).length >= 10) {
      firstPara = cleaned;
      break;
    }
  }
  if (!firstPara) return "";

  const firstSentence = firstPara.split(/[。！？!?;；]/)[0]?.trim() || firstPara;
  const sentenceChars = Array.from(firstSentence);
  if (sentenceChars.length >= 12) {
    return sentenceChars.slice(0, 24).join("");
  }
  return Array.from(firstPara).slice(0, 24).join("");
}

function stripEbookExtension(s: string): string {
  const lower = s.toLowerCase();
  for (const ext of [".epub", ".pdf", ".mobi", ".azw3", ".txt", ".md"]) {
    if (s.length > ext.length && lower.endsWith(ext)) {
      return s.slice(0, -ext.length);
    }
  }
  return s;
}

const BOOK_BRACKETS = new Set(["《", "》", "<", ">", "〈", "〉", "「", "」", "『", "』"]);
const COLLAPSE_PUNCT = new Set([
  "\u3000",
  "·",
  "•",
  ".",
  ",",
  "，",
  "。",
  "!",
  "?",
  "！",
  "？",
  "、",
  '"',
  "'",
  "“",
  "”",
  "‘",
  "’",
]);

export function normalizeBookTitle(name: string): NormalizedBookTitle {
  const withoutExt = stripEbookExtension(name.trim());
  const bare = Array.from(withoutExt)
    .filter((c) => !BOOK_BRACKETS.has(c))
    .join("")
    .trim();

  const collapse = (s: string): string =>
    Array.from(s)
      .filter((c) => !/\s/.test(c) && !COLLAPSE_PUNCT.has(c))
      .join("")
      .toLowerCase();

  const full = collapse(bare);
  const primaryRaw = bare.split(/[：:—–\-（(]/)[0]?.trim() || bare;
  const primary = collapse(primaryRaw);

  return { full, primary, bare };
}

export function formatBookDisplayName(bookName: string): string {
  const norm = normalizeBookTitle(bookName);
  return norm.bare ? `《${norm.bare}》` : "《未命名书籍》";
}

export function parseAvIdFromMarkdown(markdown: string): string | null {
  const marker = 'data-av-id="';
  const start = markdown.indexOf(marker);
  if (start < 0) return null;
  const valStart = start + marker.length;
  const end = markdown.indexOf('"', valStart);
  if (end < 0) return null;
  const id = markdown.slice(valStart, end);
  return id || null;
}

function findWhitespaceKeyword(text: string, kw: string): number {
  const lowerText = text.toLowerCase();
  const lowerKw = kw.toLowerCase();
  let searchFrom = 0;
  while (searchFrom <= lowerText.length) {
    const pos = lowerText.indexOf(lowerKw, searchFrom);
    if (pos < 0) return -1;
    const beforeOk = pos > 0 && /\s/.test(text[pos - 1]);
    const afterPos = pos + kw.length;
    const afterOk = afterPos === text.length || /\s/.test(text[afterPos]);
    if (beforeOk && afterOk) return pos;
    searchFrom = pos + Math.max(kw.length, 1);
  }
  return -1;
}

export function parseAvNameFromRow(content: string, hpath: string): string {
  const trimmed = content.trim();
  if (trimmed) {
    const keywords = [
      "表格",
      "列表",
      "画廊",
      "看板",
      "日历",
      "Table",
      "List",
      "Gallery",
      "Kanban",
      "Calendar",
      "主键",
    ];
    for (const kw of keywords) {
      const pos = findWhitespaceKeyword(trimmed, kw);
      if (pos >= 0) {
        const prefix = trimmed.slice(0, pos).trim();
        if (prefix) return prefix;
      }
    }
  }
  const hpathTrimmed = hpath.trim();
  if (hpathTrimmed) {
    const parts = hpathTrimmed.split("/").filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return Array.from(trimmed).slice(0, 40).join("");
}

export function matchBookDatabase(
  bookName: string,
  databases: ReadonlyArray<SiYuanDatabaseInfo>,
): SiYuanDatabaseInfo | null {
  const target = normalizeBookTitle(bookName);
  if (!target.full) return null;

  const targetPrimaryLen = Array.from(target.primary).length;
  const targetFullLen = Array.from(target.full).length;

  let best: { db: SiYuanDatabaseInfo; score: number } | null = null;
  for (const db of databases) {
    const avNorm = normalizeBookTitle(db.avName);
    const hpathParts = db.hpath.split("/").filter(Boolean);
    const docBase = hpathParts.length > 0 ? hpathParts[hpathParts.length - 1] : "";
    const docNorm = normalizeBookTitle(docBase);

    const avPrimaryLen = Array.from(avNorm.primary).length;
    const docPrimaryLen = Array.from(docNorm.primary).length;
    const avFullLen = Array.from(avNorm.full).length;
    const docFullLen = Array.from(docNorm.full).length;

    let score = 0;
    if (avNorm.full && avNorm.full === target.full) {
      score = 1000;
    } else if (docNorm.full && docNorm.full === target.full) {
      score = 950;
    } else if (targetPrimaryLen >= 2 && avPrimaryLen >= 2 && avNorm.primary === target.primary) {
      score = 900;
    } else if (targetPrimaryLen >= 2 && docPrimaryLen >= 2 && docNorm.primary === target.primary) {
      score = 860;
    } else if (
      targetPrimaryLen >= 3 &&
      avFullLen >= 3 &&
      (avNorm.full.includes(target.primary) || (avNorm.primary && target.full.includes(avNorm.primary)))
    ) {
      score = Math.max(500, 780 - Math.abs(avFullLen - targetFullLen) * 8);
    } else if (
      targetPrimaryLen >= 3 &&
      docFullLen >= 3 &&
      (docNorm.full.includes(target.primary) ||
        (docNorm.primary && target.full.includes(docNorm.primary)))
    ) {
      score = Math.max(450, 720 - Math.abs(docFullLen - targetFullLen) * 8);
    }

    if (score > 0 && (!best || score > best.score)) {
      best = { db, score };
    }
  }

  return best?.db ?? null;
}

export function splitSiYuanAliases(alias: string): string[] {
  return alias
    .split(/[,，、;；]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function ialContainsAvId(ial: string, avId: string): boolean {
  if (!ial || !avId) return false;
  const marker = 'custom-avs="';
  const start = ial.indexOf(marker);
  if (start < 0) return false;
  const valStart = start + marker.length;
  const end = ial.indexOf('"', valStart);
  if (end < 0) return false;
  return ial
    .slice(valStart, end)
    .split(",")
    .map((s) => s.trim())
    .some((id) => id === avId);
}

function extractNodeIdFromHtml(html: string, preferHeading: boolean): string | null {
  const lower = html.toLowerCase();
  const divTags: string[] = [];
  let cursor = 0;

  while (cursor < lower.length) {
    const start = lower.indexOf("<div", cursor);
    if (start < 0) break;
    const afterDiv = start + 4;
    if (afterDiv < html.length && !/\s|>/.test(html[afterDiv])) {
      cursor = afterDiv;
      continue;
    }
    const end = html.indexOf(">", start);
    if (end < 0) break;
    divTags.push(html.slice(start, end + 1));
    cursor = end + 1;
  }

  const extractAttr = (tag: string): string | null => {
    const tagLower = tag.toLowerCase();
    const needle = 'data-node-id="';
    const pos = tagLower.indexOf(needle);
    if (pos < 0) return null;
    const valStart = pos + needle.length;
    const close = tag.indexOf('"', valStart);
    if (close < 0) return null;
    const val = tag.slice(valStart, close);
    return val || null;
  };

  if (preferHeading) {
    for (const tag of divTags) {
      const tagLower = tag.toLowerCase();
      if (
        tagLower.includes('data-type="nodeheading"') ||
        tagLower.includes('data-subtype="h5"') ||
        tagLower.includes('data-subtype="h6"')
      ) {
        const id = extractAttr(tag);
        if (id) return id;
      }
    }
    return null;
  }

  for (const tag of divTags) {
    const id = extractAttr(tag);
    if (id) return id;
  }
  return null;
}

export function extractInsertedBlockId(appendResult: unknown, preferHeading: boolean): string | null {
  if (!Array.isArray(appendResult)) return null;
  const ops: Record<string, unknown>[] = [];
  for (const tx of appendResult) {
    if (tx && typeof tx === "object" && Array.isArray((tx as { doOperations?: unknown }).doOperations)) {
      for (const op of (tx as { doOperations: unknown[] }).doOperations) {
        if (op && typeof op === "object") {
          ops.push(op as Record<string, unknown>);
        }
      }
    }
  }

  if (preferHeading) {
    for (const op of ops) {
      if (typeof op.data === "string") {
        const idFromHtml = extractNodeIdFromHtml(op.data, true);
        if (idFromHtml) return idFromHtml;
        const lower = op.data.toLowerCase();
        if (
          lower.includes('data-type="nodeheading"') ||
          lower.includes('data-subtype="h5"') ||
          lower.includes('data-subtype="h6"')
        ) {
          if (typeof op.id === "string" && op.id) return op.id;
        }
      }
    }
    return null;
  }

  for (const op of ops) {
    const action = typeof op.action === "string" ? op.action : "insert";
    if (action === "insert") {
      if (typeof op.id === "string" && op.id) return op.id;
      if (typeof op.data === "string") {
        const id = extractNodeIdFromHtml(op.data, false);
        if (id) return id;
      }
    }
  }

  for (const op of ops) {
    if (typeof op.id === "string" && op.id) return op.id;
  }
  return null;
}

function sameBinding(
  a: SharedSiYuanBindingPayload | null | undefined,
  b: SharedSiYuanBindingPayload | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.avID === b.avID &&
    a.avBlockID === b.avBlockID &&
    a.avName === b.avName &&
    a.box === b.box &&
    a.hpath === b.hpath &&
    (a.rootId ?? null) === (b.rootId ?? null)
  );
}

// =============================================================================
// 2. SiYuan Mobile Engine Service
// =============================================================================

export interface MobileSiYuanEngineOptions {
  bridge: NativeBridgeClient;
  getBookBinding: (bookHash: string) => Promise<SharedSiYuanBindingRecord | null>;
  saveBookBinding: (bookHash: string, record: SharedSiYuanBindingRecord) => Promise<void>;
  readEpubAsset?: (
    bookHash: string,
    zipPath: string,
  ) => Promise<{ bytes: Uint8Array; mimeType: string; filename?: string } | null>;
  now?: () => number;
}

export interface MobileSiYuanEngine {
  sendCardToSiYuan(input: MobileSendSiYuanInput): Promise<MobileSendSiYuanResult>;
  openSiYuanApp(): Promise<boolean>;
  openSiYuanBlock(blockId: string): Promise<boolean>;
}

export function createMobileSiYuanEngine(options: MobileSiYuanEngineOptions): MobileSiYuanEngine {
  const { bridge, getBookBinding, saveBookBinding, readEpubAsset } = options;
  const nowFn = options.now ?? (() => Date.now());

  const parseSiYuanBridgeResponse = (
    resp: { ok: boolean; status: number; body?: string; code?: string },
  ): unknown => {
    if (!resp.ok) {
      if (resp.code === "UNREACHABLE" || resp.code === "TIMEOUT") {
        throw new SiYuanRequestError("未能连接手机思源笔记，请先唤醒思源后再试", {
          unreachable: true,
          code: resp.code,
        });
      }
      if (resp.status === 401 || resp.status === 403) {
        throw new SiYuanRequestError("思源笔记 API Token 无效或未授权。", {
          unreachable: false,
          code: "UNAUTHORIZED",
        });
      }
      throw new SiYuanRequestError(
        resp.body?.trim()
          ? `思源笔记请求失败（HTTP ${resp.status}）：${resp.body.trim().slice(0, 160)}`
          : `思源笔记请求失败（HTTP ${resp.status}）。`,
        { unreachable: false, code: resp.code },
      );
    }

    if (!resp.body) return null;
    let parsed: { code?: number; msg?: string; data?: unknown };
    try {
      parsed = JSON.parse(resp.body) as { code?: number; msg?: string; data?: unknown };
    } catch {
      throw new SiYuanRequestError("解析思源笔记响应失败。");
    }

    if (typeof parsed.code === "number" && parsed.code !== 0) {
      throw new SiYuanRequestError(
        parsed.msg?.trim() || `思源笔记接口错误（code ${parsed.code}）。`,
      );
    }

    return parsed.data ?? null;
  };

  const siyuanRequest = async (endpoint: string, payload: Record<string, unknown>): Promise<unknown> => {
    let resp;
    try {
      resp = await bridge.call("siyuanRequest", {
        endpoint,
        bodyJson: JSON.stringify(payload),
      });
    } catch (err) {
      if (err instanceof NativeBridgeError && (err.code === "UNREACHABLE" || err.code === "TIMEOUT")) {
        throw new SiYuanRequestError("未能连接手机思源笔记，请先唤醒思源后再试", {
          unreachable: true,
          code: err.code,
        });
      }
      throw new SiYuanRequestError(err instanceof Error ? err.message : String(err));
    }
    return parseSiYuanBridgeResponse(resp);
  };

  const uploadSiYuanAsset = async (
    filename: string,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<string> => {
    const safeFilename = sanitizeAssetFilename(filename, mimeType);
    let resp;
    try {
      resp = await bridge.call("siyuanUploadAsset", {
        filename: safeFilename,
        mimeType,
        base64Data: bytesToBase64(bytes),
      });
    } catch (err) {
      if (err instanceof NativeBridgeError && (err.code === "UNREACHABLE" || err.code === "TIMEOUT")) {
        throw new SiYuanRequestError("未能连接手机思源笔记，请先唤醒思源后再试", {
          unreachable: true,
          code: err.code,
        });
      }
      throw new SiYuanRequestError(err instanceof Error ? err.message : String(err));
    }

    const data = parseSiYuanBridgeResponse(resp);
    if (data && typeof data === "object") {
      const succMap = (data as { succMap?: Record<string, unknown> }).succMap;
      if (succMap && typeof succMap === "object") {
        const direct = succMap[safeFilename];
        if (typeof direct === "string" && direct.trim()) {
          return direct.trim();
        }
        for (const val of Object.values(succMap)) {
          if (typeof val === "string" && val.trim()) {
            return val.trim();
          }
        }
      }
    }
    throw new SiYuanRequestError("思源笔记未返回上传后的插图资源路径。");
  };

  const resolveEpubImagesForSiYuan = async (bookHash: string, body: string): Promise<string> => {
    if (!body.includes(FOLIO_EPUB_SCHEME)) return body;
    const spans: Array<{ start: number; end: number; alt: string; dest: string }> = [];
    let i = 0;
    while (i < body.length) {
      if (body[i] === "!" && body[i + 1] === "[") {
        const parsed = parseMarkdownImageAt(body, i);
        if (parsed && parsed.dest.startsWith(FOLIO_EPUB_SCHEME)) {
          spans.push({ start: i, end: parsed.end, alt: parsed.alt, dest: parsed.dest });
          i = parsed.end;
          continue;
        }
      }
      i += 1;
    }
    if (spans.length === 0) return body;

    const uploadedByKey = new Map<string, string | null>();
    for (const sp of spans) {
      const zipPath = parseFolioEpubHref(sp.dest);
      if (!zipPath) continue;
      const key = zipPath.toLowerCase();
      if (uploadedByKey.has(key)) continue;

      if (!readEpubAsset) {
        uploadedByKey.set(key, null);
        continue;
      }
      const asset = await readEpubAsset(bookHash, zipPath);
      if (
        !asset ||
        asset.bytes.byteLength === 0 ||
        asset.bytes.byteLength > MAX_SIYUAN_ASSET_BYTES ||
        !asset.mimeType.toLowerCase().startsWith("image/")
      ) {
        uploadedByKey.set(key, null);
        continue;
      }
      const uploadedPath = await uploadSiYuanAsset(
        asset.filename ?? zipPath,
        asset.mimeType.toLowerCase(),
        asset.bytes,
      );
      uploadedByKey.set(key, uploadedPath);
    }

    let out = "";
    let cursor = 0;
    let hadDropped = false;
    for (const sp of spans) {
      out += body.slice(cursor, sp.start);
      const zipPath = parseFolioEpubHref(sp.dest);
      const uploadedPath = zipPath ? uploadedByKey.get(zipPath.toLowerCase()) : null;
      if (uploadedPath) {
        out += `![${sp.alt}](${uploadedPath})`;
      } else {
        hadDropped = true;
      }
      cursor = sp.end;
    }
    out += body.slice(cursor);
    return hadDropped ? collapseExtraBlankLines(out) : out;
  };

  const querySql = async (stmt: string): Promise<Record<string, unknown>[]> => {
    const data = await siyuanRequest("/api/query/sql", { stmt });
    if (!Array.isArray(data)) return [];
    return data.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"));
  };

  const listOpenNotebooks = async (): Promise<SiYuanNotebook[]> => {
    const data = await siyuanRequest("/api/notebook/lsNotebooks", {});
    const raw =
      data && typeof data === "object" && Array.isArray((data as { notebooks?: unknown }).notebooks)
        ? ((data as { notebooks: unknown[] }).notebooks)
        : [];
    const open: SiYuanNotebook[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id : "";
      const name = typeof obj.name === "string" ? obj.name : "";
      const closed = Boolean(obj.closed);
      if (!closed && id) {
        open.push({ id, name, closed: false });
      }
    }
    return open;
  };

  const listSiYuanDatabases = async (): Promise<SiYuanDatabaseInfo[]> => {
    const sql =
      "SELECT id, box, root_id, hpath, content, markdown, updated FROM blocks WHERE type = 'av' ORDER BY updated DESC LIMIT 300";
    const [rows, searchRes] = await Promise.all([
      querySql(sql),
      siyuanRequest("/api/av/searchAttributeView", {
        keyword: "",
        excludes: [],
        includeViewMatches: false,
      }).catch(() => null),
    ]);

    const exactNameByAvId = new Map<string, string>();
    if (
      searchRes &&
      typeof searchRes === "object" &&
      Array.isArray((searchRes as { views?: unknown }).views)
    ) {
      for (const view of (searchRes as { views: unknown[] }).views) {
        if (!view || typeof view !== "object") continue;
        const v = view as Record<string, unknown>;
        const avID = typeof v.avID === "string" ? v.avID : "";
        const avName = typeof v.avName === "string" ? v.avName.trim() : "";
        if (avID && avName) exactNameByAvId.set(avID, avName);
      }
    }

    const seen = new Set<string>();
    const result: SiYuanDatabaseInfo[] = [];
    for (const row of rows) {
      const markdown = typeof row.markdown === "string" ? row.markdown : "";
      const avID = parseAvIdFromMarkdown(markdown);
      if (!avID || seen.has(avID)) continue;
      seen.add(avID);

      const avBlockID = typeof row.id === "string" ? row.id : "";
      const box = typeof row.box === "string" ? row.box : "";
      const rootId = typeof row.root_id === "string" ? row.root_id : "";
      const hpath = typeof row.hpath === "string" ? row.hpath : "";
      const content = typeof row.content === "string" ? row.content : "";
      const updated = typeof row.updated === "string" ? row.updated : "";
      const avName = exactNameByAvId.get(avID) || parseAvNameFromRow(content, hpath) || avID;

      result.push({ avID, avBlockID, avName, box, rootId, hpath, updated });
    }
    return result;
  };

  const resolveBookDatabaseRemote = async (
    bookName: string,
    saved: SharedSiYuanBindingPayload | null | undefined,
  ): Promise<{
    binding: SharedSiYuanBindingPayload | null;
    changed: boolean;
    verifiedLive: boolean;
  }> => {
    const databases = await listSiYuanDatabases();
    if (saved) {
      const live = databases.find((d) => d.avID === saved.avID);
      if (live) {
        const refreshed: SharedSiYuanBindingPayload = {
          avID: live.avID,
          avBlockID: live.avBlockID,
          avName: live.avName,
          box: live.box,
          hpath: live.hpath,
          rootId: live.rootId || null,
        };
        return {
          binding: refreshed,
          changed: !sameBinding(refreshed, saved),
          verifiedLive: true,
        };
      }
      return { binding: saved, changed: false, verifiedLive: false };
    }

    const matched = matchBookDatabase(bookName, databases);
    if (matched) {
      return {
        binding: {
          avID: matched.avID,
          avBlockID: matched.avBlockID,
          avName: matched.avName,
          box: matched.box,
          hpath: matched.hpath,
          rootId: matched.rootId || null,
        },
        changed: true,
        verifiedLive: true,
      };
    }

    return { binding: null, changed: false, verifiedLive: false };
  };

  const getChildBlocks = async (parentId: string): Promise<ChildBlock[]> => {
    const data = await siyuanRequest("/api/block/getChildBlocks", { id: parentId });
    if (!Array.isArray(data)) return [];
    const children: ChildBlock[] = [];
    for (const entry of data) {
      if (typeof entry === "string" && entry) {
        children.push({ id: entry });
      } else if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        const id = typeof obj.id === "string" ? obj.id : "";
        if (!id) continue;
        children.push({
          id,
          blockType: typeof obj.type === "string" ? obj.type : undefined,
          subtype:
            typeof obj.subType === "string"
              ? obj.subType
              : typeof obj.subtype === "string"
                ? obj.subtype
                : undefined,
          content:
            typeof obj.content === "string"
              ? obj.content
              : typeof obj.markdown === "string"
                ? obj.markdown
                : undefined,
        });
      }
    }
    return children;
  };

  const pickDefaultNotebookId = (
    notebooks: SiYuanNotebook[],
    bookBinding: SharedSiYuanBindingPayload | null,
  ): string => {
    const openIds = new Set(notebooks.map((nb) => nb.id));
    if (bookBinding?.box && openIds.has(bookBinding.box)) {
      return bookBinding.box;
    }
    const general = notebooks.find((nb) => nb.name === "通识");
    if (general) return general.id;
    return notebooks[0]?.id ?? "";
  };

  const pickBookDatabaseNotebookId = (
    notebooks: SiYuanNotebook[],
    preferredBox: string,
  ): string => {
    const openIds = new Set(notebooks.map((nb) => nb.id));
    const general = notebooks.find((nb) => nb.name === "通识");
    if (general) return general.id;
    if (preferredBox && openIds.has(preferredBox)) return preferredBox;
    return notebooks[0]?.id ?? "";
  };

  const findTopicDocuments = async (
    topic: string,
    notebooks: SiYuanNotebook[],
    preferredBox: string,
  ): Promise<TopicDocCandidateInternal[]> => {
    const cleanTopic = topic.trim();
    if (!cleanTopic) return [];

    const notebookNames = new Map(notebooks.map((nb) => [nb.id, nb.name]));
    const sql = `SELECT id, box, hpath, content, alias, updated FROM blocks WHERE type = 'd' AND (content = '${sqlEscape(cleanTopic)}' OR alias LIKE '%${sqlEscape(cleanTopic)}%') ORDER BY updated DESC LIMIT 30`;
    const rows = await querySql(sql);

    const matched: TopicDocCandidateInternal[] = [];
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : "";
      const boxId = typeof row.box === "string" ? row.box : "";
      if (!id) continue;
      if (notebookNames.size > 0 && !notebookNames.has(boxId)) continue;

      const content = typeof row.content === "string" ? row.content.trim() : "";
      const alias = typeof row.alias === "string" ? row.alias.trim() : "";
      const isTitleMatch = content === cleanTopic;
      const isAliasMatch = !isTitleMatch && splitSiYuanAliases(alias).includes(cleanTopic);
      if (!isTitleMatch && !isAliasMatch) continue;

      const hpath =
        typeof row.hpath === "string" && row.hpath.trim() ? row.hpath : `/${content}`;
      const updated = typeof row.updated === "string" ? row.updated : "";
      const notebookName = notebookNames.get(boxId) ?? boxId;

      matched.push({
        id,
        boxId,
        notebookName,
        hpath,
        title: content,
        updated,
        matchKindTitle: isTitleMatch,
      });
    }

    matched.sort((a, b) => {
      if (a.matchKindTitle !== b.matchKindTitle) {
        return a.matchKindTitle ? -1 : 1;
      }
      const aPref = Boolean(preferredBox && a.boxId === preferredBox);
      const bPref = Boolean(preferredBox && b.boxId === preferredBox);
      if (aPref !== bPref) return aPref ? -1 : 1;
      return b.updated.localeCompare(a.updated);
    });

    return matched;
  };

  const resolveHeadingBlockInDoc = async (
    docId: string,
    cleanTitle: string,
    headingLevel: 5 | 6,
    searchFromEnd: boolean,
  ): Promise<string | null> => {
    const expectedSubtype = headingSubtype(headingLevel);
    const children = await getChildBlocks(docId).catch(() => [] as ChildBlock[]);
    const ordered = searchFromEnd ? [...children].reverse() : children;
    for (const child of ordered) {
      const isExpectedHeading =
        child.blockType === "h" &&
        (child.subtype === undefined || child.subtype.toLowerCase() === expectedSubtype);
      const contentMatches =
        child.content === undefined ||
        child.content.trim() === "" ||
        child.content.trim() === cleanTitle ||
        child.content.trim().replace(/^#+/, "").trim() === cleanTitle;
      if (isExpectedHeading && contentMatches) {
        return child.id;
      }
    }

    const sql = `SELECT id FROM blocks WHERE root_id = '${sqlEscape(docId)}' AND type = 'h' AND subtype = '${expectedSubtype}' AND content = '${sqlEscape(cleanTitle)}' ORDER BY updated DESC LIMIT 1`;
    const rows = await querySql(sql);
    const id = rows[0] && typeof rows[0].id === "string" ? rows[0].id : "";
    return id || null;
  };

  const addBlockToSiYuanDatabase = async (
    avID: string,
    avBlockID: string,
    blockId: string,
    existingIal?: string,
  ): Promise<boolean> => {
    if (existingIal && ialContainsAvId(existingIal, avID)) {
      return true;
    }

    try {
      const attrs = await siyuanRequest("/api/attr/getBlockAttrs", { id: blockId });
      if (attrs && typeof attrs === "object") {
        const avs = String((attrs as Record<string, unknown>)["custom-avs"] ?? "");
        if (
          avs
            .split(",")
            .map((s) => s.trim())
            .includes(avID)
        ) {
          return true;
        }
      }
    } catch {
      // Proceed to link directly if getBlockAttrs fails.
    }

    await siyuanRequest("/api/av/addAttributeViewBlocks", {
      avID,
      blockID: avBlockID,
      srcs: [{ id: blockId, isDetached: false }],
    });
    return true;
  };

  const createBookDatabaseInSiYuan = async (
    bookName: string,
    notebooks: SiYuanNotebook[],
    preferredBox: string,
    excludeDocId?: string,
  ): Promise<SharedSiYuanBindingPayload> => {
    const avName = formatBookDisplayName(bookName);
    const openIds = new Set(notebooks.map((nb) => nb.id));
    let docId = "";
    let boxId = "";
    let hpath = `/${sanitizeDocTitle(avName)}`;
    let preferPrepend = false;

    // 1. Check if a 《Book》 document already exists
    const existingDocSql = `SELECT id, box, hpath, content, updated FROM blocks WHERE type = 'd' AND content = '${sqlEscape(avName)}' ORDER BY updated DESC LIMIT 5`;
    const existingDocs = await querySql(existingDocSql).catch(() => []);
    for (const row of existingDocs) {
      const id = typeof row.id === "string" ? row.id : "";
      const rowBox = typeof row.box === "string" ? row.box : "";
      if (!id || id === excludeDocId) continue;
      if (openIds.size > 0 && !openIds.has(rowBox)) continue;

      // Check if an AV block already exists in this book doc
      const avSql = `SELECT id, box, root_id, hpath, content, markdown FROM blocks WHERE root_id = '${sqlEscape(id)}' AND type = 'av' ORDER BY updated DESC LIMIT 1`;
      const avRows = await querySql(avSql).catch(() => []);
      const firstAv = avRows[0];
      if (firstAv) {
        const existingAvId = parseAvIdFromMarkdown(String(firstAv.markdown ?? ""));
        const existingAvBlockId = typeof firstAv.id === "string" ? firstAv.id : "";
        if (existingAvId && existingAvBlockId) {
          const parsedName = parseAvNameFromRow(
            String(firstAv.content ?? ""),
            String(firstAv.hpath ?? ""),
          );
          return {
            avID: existingAvId,
            avBlockID: existingAvBlockId,
            avName: parsedName || avName,
            box: String(firstAv.box ?? rowBox),
            hpath: String(firstAv.hpath ?? hpath),
            rootId: id,
          };
        }
      }

      const existingChildren = await getChildBlocks(id).catch(() => []);
      preferPrepend = existingChildren.every((c) => !(c.content ?? "").trim());
      docId = id;
      boxId = rowBox;
      hpath = typeof row.hpath === "string" && row.hpath ? row.hpath : hpath;
      break;
    }

    if (!docId) {
      boxId = pickBookDatabaseNotebookId(notebooks, preferredBox);
      if (!boxId) {
        throw new SiYuanRequestError("思源笔记中没有已打开的笔记本，无法创建书籍数据库。");
      }
      const created = await siyuanRequest("/api/filetree/createDocWithMd", {
        notebook: boxId,
        path: hpath,
        markdown: "",
      });
      if (typeof created !== "string" || !created) {
        throw new SiYuanRequestError("在思源笔记中创建书籍文档失败。");
      }
      docId = created;
      preferPrepend = true;
    }

    const avID = generateSiYuanId();
    const avDom = `<div data-type="NodeAttributeView" data-av-id="${avID}" data-av-type="table"></div>`;
    const insertPayload = { parentID: docId, dataType: "dom", data: avDom };
    const insertRes = preferPrepend
      ? await siyuanRequest("/api/block/prependBlock", insertPayload).catch(() =>
          siyuanRequest("/api/block/appendBlock", insertPayload),
        )
      : await siyuanRequest("/api/block/appendBlock", insertPayload);

    let avBlockID = extractInsertedBlockId(insertRes, false);
    if (!avBlockID) {
      const children = await getChildBlocks(docId).catch(() => []);
      const avChild = [...children].reverse().find((c) => c.blockType === "av");
      avBlockID = avChild?.id ?? (preferPrepend ? children[0]?.id : children[children.length - 1]?.id) ?? null;
    }
    if (!avBlockID) {
      throw new SiYuanRequestError("已创建书籍数据库块，但未能读取其块 ID。");
    }

    const renderRes = await siyuanRequest("/api/av/renderAttributeView", {
      id: avID,
      createIfNotExist: true,
    });
    if (renderRes && typeof renderRes === "object") {
      const viewId = (renderRes as Record<string, unknown>).viewID;
      if (typeof viewId === "string" && viewId) {
        await siyuanRequest("/api/attr/setBlockAttrs", {
          id: avBlockID,
          attrs: { "custom-sy-av-view": viewId },
        }).catch(() => {});
      }
    }

    await siyuanRequest("/api/transactions", {
      session: "folio-mobile",
      app: "folio-mobile",
      transactions: [
        {
          doOperations: [{ action: "setAttrViewName", id: avID, data: avName }],
          undoOperations: [],
        },
      ],
    }).catch(() => {});

    return {
      avID,
      avBlockID,
      avName,
      box: boxId,
      hpath,
      rootId: docId,
    };
  };

  const ensureBookDatabaseForSend = async (
    bookName: string,
    notebooks: SiYuanNotebook[],
    preferredBox: string,
    excludeDocId?: string,
  ): Promise<SharedSiYuanBindingPayload> => {
    const resolved = await resolveBookDatabaseRemote(bookName, null).catch(() => null);
    if (resolved?.binding) return resolved.binding;
    return createBookDatabaseInSiYuan(bookName, notebooks, preferredBox, excludeDocId);
  };

  return {
    async sendCardToSiYuan(input: MobileSendSiYuanInput): Promise<MobileSendSiYuanResult> {
      const headingLevel = normalizeHeadingLevel(input.level);
      const extracted = extractTopicAndTitle(
        input.title,
        input.topicLabel,
        input.body,
        "",
        headingLevel,
      );
      if (!extracted.topic) {
        return {
          status: "error",
          topic: "",
          error: "该笔记缺少【所属笔记】主题标签，无法匹配或新建思源文档。",
        };
      }

      const existingRecord = await getBookBinding(input.bookHash);
      let currentBinding: SharedSiYuanBindingPayload | null = existingRecord?.binding
        ? { ...existingRecord.binding }
        : null;
      const topicMemory: Record<string, string> = { ...(existingRecord?.topicMemory ?? {}) };
      let stateMutated = false;

      const persistBindingIfChanged = async (): Promise<void> => {
        if (!stateMutated) return;
        const prevUpdated = existingRecord?.updatedAt ?? 0;
        const nextRecord: SharedSiYuanBindingRecord = {
          bookHash: input.bookHash,
          binding: currentBinding,
          topicMemory,
          updatedAt: Math.max(nowFn(), prevUpdated + 1),
          eventId: createEventId("siyuan"),
        };
        await saveBookBinding(input.bookHash, nextRecord);
      };

      try {
        const [notebooks, dbResolution] = await Promise.all([
          listOpenNotebooks(),
          resolveBookDatabaseRemote(input.bookTitle, currentBinding).catch(() => ({
            binding: currentBinding,
            changed: false,
            verifiedLive: false,
          })),
        ]);

        let bookDb = dbResolution.binding;
        let bookDbVerifiedLive = dbResolution.verifiedLive;
        if (dbResolution.changed && dbResolution.binding) {
          currentBinding = dbResolution.binding;
          stateMutated = true;
        }

        const defaultNotebookId = pickDefaultNotebookId(notebooks, bookDb);

        let targetDoc: { id: string; boxId: string; hpath: string; title: string } | null = null;
        const explicitId = input.targetDocId?.trim();

        if (explicitId) {
          const sql = `SELECT id, box, hpath, content FROM blocks WHERE id = '${sqlEscape(explicitId)}' AND type = 'd' LIMIT 1`;
          const rows = await querySql(sql);
          const row = rows[0];
          if (row) {
            targetDoc = {
              id: typeof row.id === "string" && row.id ? row.id : explicitId,
              boxId:
                typeof row.box === "string" && row.box ? row.box : defaultNotebookId,
              hpath:
                typeof row.hpath === "string" && row.hpath ? row.hpath : `/${extracted.topic}`,
              title:
                typeof row.content === "string" && row.content ? row.content : extracted.topic,
            };
          } else {
            targetDoc = {
              id: explicitId,
              boxId: defaultNotebookId,
              hpath: `/${extracted.topic}`,
              title: extracted.topic,
            };
          }
          if (topicMemory[extracted.topic] !== explicitId) {
            topicMemory[extracted.topic] = explicitId;
            stateMutated = true;
          }
        } else if (!input.forceCreateNew) {
          const preferredBox = bookDb?.box ?? "";
          const matches = await findTopicDocuments(extracted.topic, notebooks, preferredBox);
          if (matches.length === 1) {
            const m = matches[0];
            targetDoc = { id: m.id, boxId: m.boxId, hpath: m.hpath, title: m.title };
          } else if (matches.length > 1) {
            const rememberedId = topicMemory[extracted.topic];
            const found = rememberedId ? matches.find((m) => m.id === rememberedId) : undefined;
            if (found) {
              targetDoc = {
                id: found.id,
                boxId: found.boxId,
                hpath: found.hpath,
                title: found.title,
              };
            } else {
              await persistBindingIfChanged();
              const candidates: MobileSiYuanCandidate[] = matches.map((m) => ({
                id: m.id,
                title: m.title,
                hpath: m.hpath,
                notebookName: m.notebookName,
              }));
              return {
                status: "ambiguous",
                topic: extracted.topic,
                candidates,
              };
            }
          }
        }

        let status: "created" | "appended" | "duplicate";
        let docId: string;
        let docTitle: string;
        let hpath: string;
        let noteBoxId: string;
        let headingBlockId: string | null = null;
        let existingIal: string | undefined;

        if (targetDoc) {
          docId = targetDoc.id;
          noteBoxId = targetDoc.boxId;
          docTitle = targetDoc.title || extracted.topic;
          hpath = targetDoc.hpath || `/${docTitle}`;

          // Check duplicate H5/H6 heading + matching distinctive body snippet inside targetDoc
          const dupSql = `SELECT id, ial FROM blocks WHERE root_id = '${sqlEscape(docId)}' AND type = 'h' AND subtype IN ('h5', 'h6') AND content = '${sqlEscape(extracted.cleanTitle)}' LIMIT 20`;
          const existingHeadings = await querySql(dupSql);
          let matchedDup: { id: string; ial: string } | null = null;

          if (existingHeadings.length > 0) {
            const bodySnippet = extractDistinctiveBodySnippet(input.body);
            if (!bodySnippet) {
              const first = existingHeadings[0];
              const id = typeof first.id === "string" ? first.id : "";
              if (id) {
                matchedDup = { id, ial: typeof first.ial === "string" ? first.ial : "" };
              }
            } else {
              const docChildren = await getChildBlocks(docId);
              for (const heading of existingHeadings) {
                const hid = typeof heading.id === "string" ? heading.id : "";
                if (!hid) continue;
                const idx = docChildren.findIndex((c) => c.id === hid);
                if (idx < 0) continue;
                const end = Math.min(idx + 7, docChildren.length);
                let bodyMatched = false;
                for (let k = idx + 1; k < end; k++) {
                  const child = docChildren[k];
                  if (child.blockType === "h") break;
                  if (child.content && child.content.includes(bodySnippet)) {
                    bodyMatched = true;
                    break;
                  }
                }
                if (bodyMatched) {
                  matchedDup = {
                    id: hid,
                    ial: typeof heading.ial === "string" ? heading.ial : "",
                  };
                  break;
                }
              }
            }
          }

          if (matchedDup) {
            status = "duplicate";
            headingBlockId = matchedDup.id;
            existingIal = matchedDup.ial;
          } else {
            const resolvedBody = extracted.formattedBody.includes(FOLIO_EPUB_SCHEME)
              ? await resolveEpubImagesForSiYuan(input.bookHash, extracted.formattedBody)
              : extracted.formattedBody;
            const markdownToSend = formatHeadingMarkdown(
              headingLevel,
              extracted.cleanTitle,
              resolvedBody,
            );
            const appendRes = await siyuanRequest("/api/block/appendBlock", {
              parentID: docId,
              dataType: "markdown",
              data: markdownToSend,
            });
            headingBlockId =
              extractInsertedBlockId(appendRes, true) ??
              (await resolveHeadingBlockInDoc(docId, extracted.cleanTitle, headingLevel, true).catch(
                () => null,
              ));
            status = "appended";
          }
        } else {
          if (!defaultNotebookId) {
            return {
              status: "error",
              topic: extracted.topic,
              error: "思源笔记中没有已打开的笔记本，无法创建新文档。",
            };
          }
          const safePath = `/${sanitizeDocTitle(extracted.topic)}`;
          const resolvedBody = extracted.formattedBody.includes(FOLIO_EPUB_SCHEME)
            ? await resolveEpubImagesForSiYuan(input.bookHash, extracted.formattedBody)
            : extracted.formattedBody;
          const markdownToSend = formatHeadingMarkdown(
            headingLevel,
            extracted.cleanTitle,
            resolvedBody,
          );
          const created = await siyuanRequest("/api/filetree/createDocWithMd", {
            notebook: defaultNotebookId,
            path: safePath,
            markdown: markdownToSend,
          });
          if (typeof created !== "string" || !created) {
            return {
              status: "error",
              topic: extracted.topic,
              error: "在思源笔记中创建文档失败。",
            };
          }
          docId = created;
          noteBoxId = defaultNotebookId;
          docTitle = extracted.topic;
          hpath = safePath;
          status = "created";
          headingBlockId = await resolveHeadingBlockInDoc(
            docId,
            extracted.cleanTitle,
            headingLevel,
            false,
          ).catch(() => null);
        }

        // Remember topic -> docId mapping so future sends stay consistent across devices.
        if (topicMemory[extracted.topic] !== docId) {
          topicMemory[extracted.topic] = docId;
          stateMutated = true;
        }

        let databaseLinked = false;
        if (headingBlockId) {
          if (!bookDb) {
            try {
              const ensured = await ensureBookDatabaseForSend(
                input.bookTitle,
                notebooks,
                noteBoxId,
                docId,
              );
              bookDb = ensured;
              currentBinding = ensured;
              bookDbVerifiedLive = true;
              stateMutated = true;
            } catch {
              // Non-fatal: card content was already written cleanly.
            }
          }

          if (bookDb) {
            try {
              databaseLinked = await addBlockToSiYuanDatabase(
                bookDb.avID,
                bookDb.avBlockID,
                headingBlockId,
                existingIal,
              );
            } catch {
              if (!bookDbVerifiedLive) {
                try {
                  const recreated = await ensureBookDatabaseForSend(
                    input.bookTitle,
                    notebooks,
                    noteBoxId,
                    docId,
                  );
                  bookDb = recreated;
                  currentBinding = recreated;
                  stateMutated = true;
                  databaseLinked = await addBlockToSiYuanDatabase(
                    recreated.avID,
                    recreated.avBlockID,
                    headingBlockId,
                  );
                } catch {
                  // Keep databaseLinked = false.
                }
              }
            }
          }
        }

        await persistBindingIfChanged();

        return {
          status,
          topic: extracted.topic,
          docId,
          blockId: headingBlockId ?? undefined,
          docTitle,
          hpath,
          databaseLinked,
        };
      } catch (err) {
        await persistBindingIfChanged().catch(() => {});
        if (err instanceof SiYuanRequestError && err.unreachable) {
          return {
            status: "unreachable",
            topic: extracted.topic,
            unreachable: true,
            error: "未能连接手机思源笔记，请先唤醒思源后再试",
          };
        }
        return {
          status: "error",
          topic: extracted.topic,
          unreachable: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async openSiYuanApp(): Promise<boolean> {
      const res = await bridge.call("siyuanOpenApp", {});
      return Boolean(res.launched);
    },

    async openSiYuanBlock(blockId: string): Promise<boolean> {
      const trimmed = blockId.trim();
      if (!SIYUAN_BLOCK_ID_PATTERN.test(trimmed)) {
        throw new Error("无效的思源笔记块 ID。");
      }
      const res = await bridge.call("siyuanOpenBlock", { blockId: trimmed });
      return Boolean(res.launched);
    },
  };
}
