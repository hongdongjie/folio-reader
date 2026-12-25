/**
 * Folio Mobile — Cross-Platform Sync Protocol Validators & Deterministic Merge Engine
 *
 * 1:1 semantic parity with desktop Rust (`src-tauri/src/sync/mobile.rs`) and
 * `MOBILE_PRD_AND_SWARM_SPEC.md` Section 3.
 *
 * Pure TypeScript using only standard Web/ECMAScript APIs (zero Node-only imports).
 */

import {
  DEVICE_ID_PATTERN,
  MAX_CARDS_BYTES,
  MAX_DESKTOP_CHATS_BYTES,
  MAX_EPUB_BYTES,
  MAX_FUTURE_CLOCK_SKEW_MS,
  MAX_LIBRARY_BOOKS,
  MAX_STATE_DOC_BYTES,
  MD5_HEX_PATTERN,
  SHA256_HEX_PATTERN,
  type ChatSessionScope,
  type DesktopChatMessageSnapshot,
  type DesktopChatSessionSnapshot,
  type DesktopChatsSnapshotV1,
  type FolioMobileExtBookEntry,
  type FolioMobileExtManifestV1,
  type HighlightColor,
  type LibraryManifestEntry,
  type LibraryManifestV2,
  type MobileDeviceStateDocV1,
  type MobileSnapshotChapter,
  type MobileSnapshotDirectoryEntry,
  type MobileSnapshotItem,
  type MobileSnapshotSource,
  type MobileSnapshotV1,
  type ProgressDocument,
  type ProgressPosition,
  type SharedBookMetaRecord,
  type SharedHighlightRecord,
  type SharedSiYuanBindingPayload,
  type SharedSiYuanBindingRecord,
  type SummaryCitation,
} from "./contracts";

const VALID_HIGHLIGHT_COLORS = new Set<string>(["amber", "sage", "sky"]);
const VALID_CHAT_SCOPES = new Set<string>(["card", "chapter", "selection", "book"]);
const VALID_CHAT_ROLES = new Set<string>(["user", "assistant"]);

const textEncoder = new TextEncoder();

export const PROGRESS_FILENAME_PATTERN = /^progress-[a-zA-Z0-9_-]{1,80}\.json$/;
export const STATE_FILENAME_PATTERN = /^state-[a-zA-Z0-9_-]{4,64}\.json$/;

// =============================================================================
// 1. Primitive Guards & Byte Helpers
// =============================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function assertByteLimit(
  input: string | Uint8Array | number,
  maxBytes: number,
  label: string,
): number {
  const len =
    typeof input === "number"
      ? input
      : typeof input === "string"
        ? utf8ByteLength(input)
        : input.byteLength;
  if (!Number.isSafeInteger(len) || len < 0 || len > maxBytes) {
    throw new Error(`${label}超过体积上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）。`);
  }
  return len;
}

export function isMd5Hex(value: unknown): value is string {
  return typeof value === "string" && MD5_HEX_PATTERN.test(value);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

export function isValidDeviceId(value: unknown): value is string {
  return typeof value === "string" && DEVICE_ID_PATTERN.test(value);
}

export function isValidHighlightColor(value: unknown): value is HighlightColor {
  return typeof value === "string" && VALID_HIGHLIGHT_COLORS.has(value);
}

export function isValidTimestampMs(value: unknown, nowMs = Date.now()): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value < nowMs + MAX_FUTURE_CLOCK_SKEW_MS
  );
}

export function createMobileDeviceId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `mobile-${crypto.randomUUID().toLowerCase()}`;
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `mobile-${hex}`;
}

export function createEventId(prefix = "mob"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID().toLowerCase()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

// =============================================================================
// 2. WebDAV Manifest & Snapshot Validators
// =============================================================================

export function validateLibraryManifestV2(value: unknown): LibraryManifestV2 {
  if (
    !isRecord(value) ||
    value.version !== 2 ||
    !Array.isArray(value.books) ||
    value.books.length > MAX_LIBRARY_BOOKS
  ) {
    throw new Error("书架版本不兼容，请更新手机阅读器。");
  }

  const seen = new Set<string>();
  const books: LibraryManifestEntry[] = [];

  for (const raw of value.books) {
    if (!isRecord(raw)) {
      throw new Error("书架数据无效，未替换本地书库。");
    }
    const id = raw.id;
    const epubRevision = raw.epubRevision;
    const cardsRevision = raw.cardsRevision;
    const epubFile = raw.epubFile;
    const cardsFile = raw.cardsFile;
    const title = raw.title;
    const bytes = raw.bytes;
    const cards = raw.cards === undefined ? 0 : raw.cards;
    const chapters = raw.chapters === undefined ? 0 : raw.chapters;

    if (
      !isMd5Hex(id) ||
      seen.has(id) ||
      !isSha256Hex(epubRevision) ||
      !isSha256Hex(cardsRevision) ||
      epubFile !== `book-${id}-${epubRevision}.epub` ||
      cardsFile !== `cards-${id}-${cardsRevision}.json` ||
      typeof title !== "string" ||
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > MAX_EPUB_BYTES ||
      typeof cards !== "number" ||
      !Number.isSafeInteger(cards) ||
      cards < 0 ||
      typeof chapters !== "number" ||
      !Number.isSafeInteger(chapters) ||
      chapters < 0
    ) {
      throw new Error("书架数据无效，未替换本地书库。");
    }

    seen.add(id);
    books.push({
      id,
      title,
      bytes,
      epubRevision,
      cardsRevision,
      epubFile,
      cardsFile,
      cards,
      chapters,
    });
  }

  return {
    version: 2,
    books,
  };
}

export function validateExtManifestV1(
  value: unknown,
  nowMs = Date.now(),
): FolioMobileExtManifestV1 {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isValidTimestampMs(value.updatedAt, nowMs) ||
    !Array.isArray(value.books) ||
    value.books.length > MAX_LIBRARY_BOOKS
  ) {
    throw new Error("扩展书架清单格式无效。");
  }

  const seen = new Set<string>();
  const books: FolioMobileExtBookEntry[] = [];

  for (const raw of value.books) {
    if (!isRecord(raw)) {
      throw new Error("扩展书架清单条目无效。");
    }
    const id = raw.id;
    const author = raw.author;
    const groupName = raw.groupName;
    const completed = raw.completed;
    const chatCount = raw.chatCount;
    const revRaw = raw.desktopChatsRevision;
    const fileRaw = raw.desktopChatsFile;

    if (
      !isMd5Hex(id) ||
      seen.has(id) ||
      typeof author !== "string" ||
      typeof groupName !== "string" ||
      typeof completed !== "boolean" ||
      typeof chatCount !== "number" ||
      !Number.isSafeInteger(chatCount) ||
      chatCount < 0
    ) {
      throw new Error("扩展书架清单条目字段无效。");
    }

    const hasRev = revRaw !== undefined && revRaw !== null;
    const hasFile = fileRaw !== undefined && fileRaw !== null;
    if (hasRev !== hasFile) {
      throw new Error("扩展书架清单对话快照字段不完整。");
    }

    let desktopChatsRevision: string | undefined;
    let desktopChatsFile: string | undefined;
    if (hasRev && hasFile) {
      if (
        !isSha256Hex(revRaw) ||
        fileRaw !== `desktop-chats-${id}-${revRaw}.json`
      ) {
        throw new Error("扩展书架清单对话快照校验失败。");
      }
      desktopChatsRevision = revRaw;
      desktopChatsFile = fileRaw;
    }

    seen.add(id);
    const entry: FolioMobileExtBookEntry = {
      id,
      author,
      groupName,
      completed,
      chatCount,
    };
    if (desktopChatsRevision && desktopChatsFile) {
      entry.desktopChatsRevision = desktopChatsRevision;
      entry.desktopChatsFile = desktopChatsFile;
    }
    books.push(entry);
  }

  return {
    version: 1,
    updatedAt: value.updatedAt,
    books,
  };
}

function validateCitationsArray(raw: unknown): SummaryCitation[] {
  if (!Array.isArray(raw)) {
    throw new Error("卡片逐句引用格式无效。");
  }
  const out: SummaryCitation[] = [];
  for (const entry of raw) {
    if (
      !isRecord(entry) ||
      typeof entry.after !== "string" ||
      !Array.isArray(entry.sourceIds) ||
      !entry.sourceIds.every((s) => typeof s === "string")
    ) {
      throw new Error("卡片逐句引用字段无效。");
    }
    out.push({
      after: entry.after,
      sourceIds: [...entry.sourceIds],
    });
  }
  return out;
}

export function validateMobileSnapshotV1(
  value: unknown,
  expectedBookHash?: string,
  rawByteLength?: number,
): MobileSnapshotV1 {
  if (rawByteLength !== undefined) {
    assertByteLimit(rawByteLength, MAX_CARDS_BYTES, "卡片快照");
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.book)) {
    throw new Error("卡片快照版本或结构无效。");
  }

  const rawBook = value.book;
  const bookKey = rawBook.key;
  const bookHash = typeof rawBook.hash === "string" ? rawBook.hash.toLowerCase() : "";
  const bookTitle = rawBook.title;
  const bookFormat = rawBook.format;

  if (
    typeof bookKey !== "string" ||
    !bookKey.trim() ||
    !isMd5Hex(bookHash) ||
    typeof bookTitle !== "string" ||
    bookFormat !== "EPUB"
  ) {
    throw new Error("卡片快照书籍元信息无效。");
  }
  if (expectedBookHash && bookHash !== expectedBookHash.toLowerCase()) {
    throw new Error("卡片与原书版本不一致。");
  }

  let directory: MobileSnapshotDirectoryEntry[] | undefined;
  if (value.directory !== undefined && value.directory !== null) {
    if (!Array.isArray(value.directory)) {
      throw new Error("卡片快照目录格式无效。");
    }
    directory = [];
    for (const d of value.directory) {
      if (
        !isRecord(d) ||
        typeof d.id !== "string" ||
        typeof d.title !== "string" ||
        typeof d.chapterIndex !== "number" ||
        !Number.isInteger(d.chapterIndex) ||
        d.chapterIndex < 0
      ) {
        throw new Error("卡片快照目录条目无效。");
      }
      directory.push({
        id: d.id,
        title: d.title,
        chapterIndex: d.chapterIndex,
      });
    }
  }

  if (!Array.isArray(value.chapters) || !Array.isArray(value.sources)) {
    throw new Error("卡片快照缺少章节或原文索引。");
  }

  const chapters: MobileSnapshotChapter[] = [];
  for (const ch of value.chapters) {
    if (
      !isRecord(ch) ||
      typeof ch.id !== "string" ||
      typeof ch.title !== "string" ||
      !Array.isArray(ch.items)
    ) {
      throw new Error("卡片快照章节数据无效。");
    }
    const items: MobileSnapshotItem[] = [];
    for (const item of ch.items) {
      if (
        !isRecord(item) ||
        typeof item.id !== "string" ||
        typeof item.title !== "string" ||
        typeof item.body !== "string" ||
        (item.level !== 5 && item.level !== 6) ||
        typeof item.topicLabel !== "string" ||
        !Array.isArray(item.sourceIds) ||
        !item.sourceIds.every((s) => typeof s === "string")
      ) {
        throw new Error("卡片快照卡片条目无效。");
      }
      const nextItem: MobileSnapshotItem = {
        id: item.id,
        title: item.title,
        body: item.body,
        level: item.level,
        topicLabel: item.topicLabel,
        sourceIds: [...item.sourceIds],
      };
      if (item.citations !== undefined && item.citations !== null) {
        nextItem.citations = validateCitationsArray(item.citations);
      }
      items.push(nextItem);
    }
    chapters.push({
      id: ch.id,
      title: ch.title,
      items,
    });
  }

  const sources: MobileSnapshotSource[] = [];
  for (const src of value.sources) {
    if (
      !isRecord(src) ||
      typeof src.id !== "string" ||
      typeof src.bookHash !== "string" ||
      !isMd5Hex(src.bookHash.toLowerCase()) ||
      src.bookHash.toLowerCase() !== bookHash ||
      typeof src.spineHref !== "string" ||
      typeof src.chapterIndex !== "number" ||
      !Number.isInteger(src.chapterIndex) ||
      src.chapterIndex < 0 ||
      typeof src.chapterTitle !== "string" ||
      (src.logicalChapterTitle !== undefined &&
        src.logicalChapterTitle !== null &&
        typeof src.logicalChapterTitle !== "string") ||
      typeof src.blockIndex !== "number" ||
      !Number.isInteger(src.blockIndex) ||
      src.blockIndex < 0 ||
      typeof src.sentenceIndex !== "number" ||
      !Number.isInteger(src.sentenceIndex) ||
      src.sentenceIndex < 0 ||
      typeof src.occurrence !== "number" ||
      !Number.isInteger(src.occurrence) ||
      src.occurrence < 0 ||
      typeof src.xpath !== "string" ||
      typeof src.textQuote !== "string"
    ) {
      throw new Error("卡片快照原文索引条目无效。");
    }
    const nextSource: MobileSnapshotSource = {
      id: src.id,
      bookHash: src.bookHash.toLowerCase(),
      spineHref: src.spineHref,
      chapterIndex: src.chapterIndex,
      chapterTitle: src.chapterTitle,
      blockIndex: src.blockIndex,
      sentenceIndex: src.sentenceIndex,
      occurrence: src.occurrence,
      xpath: src.xpath,
      textQuote: src.textQuote,
    };
    if (typeof src.logicalChapterTitle === "string") {
      nextSource.logicalChapterTitle = src.logicalChapterTitle;
    }
    sources.push(nextSource);
  }

  const result: MobileSnapshotV1 = {
    version: 1,
    book: {
      key: bookKey,
      hash: bookHash,
      title: bookTitle,
      format: "EPUB",
    },
    chapters,
    sources,
  };
  if (directory !== undefined) {
    result.directory = directory;
  }
  return result;
}

export function validateDesktopChatsSnapshotV1(
  value: unknown,
  expectedBookHash?: string,
  rawByteLength?: number,
): DesktopChatsSnapshotV1 {
  if (rawByteLength !== undefined) {
    assertByteLimit(rawByteLength, MAX_DESKTOP_CHATS_BYTES, "桌面对话快照");
  }
  if (!isRecord(value) || value.version !== 1 || !isMd5Hex(value.bookHash)) {
    throw new Error("桌面对话快照版本或书籍哈希无效。");
  }
  if (expectedBookHash && value.bookHash !== expectedBookHash.toLowerCase()) {
    throw new Error("桌面对话快照与目标书籍不匹配。");
  }
  if (!Array.isArray(value.sessions)) {
    throw new Error("桌面对话快照缺少会话列表。");
  }

  const sessions: DesktopChatSessionSnapshot[] = [];
  for (const rawSess of value.sessions) {
    if (
      !isRecord(rawSess) ||
      typeof rawSess.id !== "string" ||
      !rawSess.id.trim() ||
      typeof rawSess.scope !== "string" ||
      !VALID_CHAT_SCOPES.has(rawSess.scope) ||
      typeof rawSess.title !== "string" ||
      (rawSess.chapterId !== null && typeof rawSess.chapterId !== "string") ||
      (rawSess.cardItemId !== null && typeof rawSess.cardItemId !== "string") ||
      (rawSess.selectionQuote !== null && typeof rawSess.selectionQuote !== "string") ||
      typeof rawSess.provider !== "string" ||
      typeof rawSess.modelId !== "string" ||
      typeof rawSess.createdAt !== "string" ||
      typeof rawSess.updatedAt !== "string" ||
      !Array.isArray(rawSess.messages)
    ) {
      throw new Error("桌面对话会话条目无效。");
    }

    const messages: DesktopChatMessageSnapshot[] = [];
    for (const rawMsg of rawSess.messages) {
      if (
        !isRecord(rawMsg) ||
        typeof rawMsg.id !== "string" ||
        !rawMsg.id.trim() ||
        typeof rawMsg.role !== "string" ||
        !VALID_CHAT_ROLES.has(rawMsg.role) ||
        typeof rawMsg.content !== "string" ||
        !Array.isArray(rawMsg.sourceIds) ||
        !rawMsg.sourceIds.every((s) => typeof s === "string") ||
        !Array.isArray(rawMsg.externalSources) ||
        typeof rawMsg.createdAt !== "string"
      ) {
        throw new Error("桌面对话消息条目无效。");
      }

      const externalSources: { title: string; url: string }[] = [];
      for (const ext of rawMsg.externalSources) {
        if (!isRecord(ext) || typeof ext.title !== "string" || typeof ext.url !== "string") {
          throw new Error("桌面对话外部来源字段无效。");
        }
        externalSources.push({ title: ext.title, url: ext.url });
      }

      messages.push({
        id: rawMsg.id,
        role: rawMsg.role as "user" | "assistant",
        content: rawMsg.content,
        sourceIds: [...rawMsg.sourceIds],
        externalSources,
        createdAt: rawMsg.createdAt,
      });
    }

    sessions.push({
      id: rawSess.id,
      scope: rawSess.scope as ChatSessionScope,
      title: rawSess.title,
      chapterId: rawSess.chapterId,
      cardItemId: rawSess.cardItemId,
      selectionQuote: rawSess.selectionQuote,
      provider: rawSess.provider,
      modelId: rawSess.modelId,
      createdAt: rawSess.createdAt,
      updatedAt: rawSess.updatedAt,
      messages,
    });
  }

  return {
    version: 1,
    bookHash: value.bookHash,
    sessions,
  };
}

// =============================================================================
// 3. Reading Progress Validation & Merge (1:1 parity with mobile.rs)
// =============================================================================

export function validateProgressPosition(
  value: unknown,
  nowMs = Date.now(),
): value is ProgressPosition {
  if (!isRecord(value)) return false;
  if (
    value.version !== 1 ||
    !isMd5Hex(value.bookHash) ||
    (value.kind !== "cards" && value.kind !== "original") ||
    typeof value.eventId !== "string" ||
    value.eventId.length > 100 ||
    !isValidTimestampMs(value.updatedAt, nowMs) ||
    typeof value.offset !== "number" ||
    !Number.isFinite(value.offset) ||
    value.offset < 0 ||
    value.offset > 1
  ) {
    return false;
  }

  if (value.kind === "cards") {
    return typeof value.chapterId === "string" && typeof value.anchor === "string";
  }

  return (
    typeof value.chapterIndex === "number" &&
    Number.isInteger(value.chapterIndex) &&
    value.chapterIndex >= 0 &&
    typeof value.text === "string" &&
    Array.from(value.text).length <= 2000 &&
    (value.blockIndex === undefined ||
      (typeof value.blockIndex === "number" &&
        Number.isInteger(value.blockIndex) &&
        value.blockIndex >= 0))
  );
}

export function pickLatestProgressPosition(
  a: ProgressPosition | null | undefined,
  b: ProgressPosition | null | undefined,
  nowMs = Date.now(),
): ProgressPosition | null {
  const aValid = validateProgressPosition(a, nowMs) ? a : null;
  const bValid = validateProgressPosition(b, nowMs) ? b : null;
  if (!aValid) return bValid ? { ...bValid } : null;
  if (!bValid) return { ...aValid };
  if (
    aValid.updatedAt > bValid.updatedAt ||
    (aValid.updatedAt === bValid.updatedAt && aValid.eventId >= bValid.eventId)
  ) {
    return { ...aValid };
  }
  return { ...bValid };
}

export function mergeProgressDocuments(
  docs: ReadonlyArray<ProgressDocument | null | undefined>,
  nowMs = Date.now(),
): ProgressDocument {
  const positions: Record<string, ProgressPosition> = {};
  for (const doc of docs) {
    if (!doc || !isRecord(doc.positions)) continue;
    for (const pos of Object.values(doc.positions)) {
      if (!validateProgressPosition(pos, nowMs)) continue;
      const key = `${pos.bookHash}:${pos.kind}`;
      const winner = pickLatestProgressPosition(positions[key], pos, nowMs);
      if (winner) {
        positions[key] = winner;
      }
    }
  }
  return {
    version: 1,
    positions,
  };
}

// =============================================================================
// 4. Bidirectional State Validation, LWW Merge & Anti-Echo (Spec Section 3.2)
// =============================================================================

export function isValidHighlightRecord(
  value: unknown,
  nowMs = Date.now(),
): value is SharedHighlightRecord {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    value.id.length <= 128 &&
    isMd5Hex(value.bookHash) &&
    typeof value.chapterId === "string" &&
    typeof value.cfiRange === "string" &&
    (value.sourceId === null || typeof value.sourceId === "string") &&
    typeof value.quote === "string" &&
    isValidHighlightColor(value.color) &&
    typeof value.createdAt === "string" &&
    isValidTimestampMs(value.updatedAt, nowMs) &&
    (value.deleted === undefined || typeof value.deleted === "boolean")
  );
}

export function isValidBookMetaRecord(
  value: unknown,
  nowMs = Date.now(),
): value is SharedBookMetaRecord {
  if (!isRecord(value)) return false;
  return (
    isMd5Hex(value.bookHash) &&
    typeof value.groupName === "string" &&
    value.groupName.length <= 200 &&
    typeof value.completed === "boolean" &&
    isValidTimestampMs(value.updatedAt, nowMs) &&
    typeof value.eventId === "string" &&
    value.eventId.length > 0 &&
    value.eventId.length <= 100
  );
}

export function isValidSiYuanBindingPayload(
  value: unknown,
): value is SharedSiYuanBindingPayload {
  if (!isRecord(value)) return false;
  return (
    typeof value.avID === "string" &&
    value.avID.trim().length > 0 &&
    typeof value.avBlockID === "string" &&
    value.avBlockID.trim().length > 0 &&
    typeof value.avName === "string" &&
    typeof value.box === "string" &&
    typeof value.hpath === "string" &&
    (value.rootId === undefined || value.rootId === null || typeof value.rootId === "string")
  );
}

export function isValidSiYuanBindingRecord(
  value: unknown,
  nowMs = Date.now(),
): value is SharedSiYuanBindingRecord {
  if (!isRecord(value)) return false;
  if (
    !isMd5Hex(value.bookHash) ||
    !isValidTimestampMs(value.updatedAt, nowMs) ||
    typeof value.eventId !== "string" ||
    value.eventId.length === 0 ||
    value.eventId.length > 100 ||
    !isRecord(value.topicMemory)
  ) {
    return false;
  }

  if (value.binding !== undefined && value.binding !== null) {
    if (!isValidSiYuanBindingPayload(value.binding)) {
      return false;
    }
  }

  for (const [topic, docId] of Object.entries(value.topicMemory)) {
    if (!topic.trim() || typeof docId !== "string" || !docId.trim()) {
      return false;
    }
  }

  return true;
}

export function createEmptyStateDoc(deviceId: string): MobileDeviceStateDocV1 {
  return {
    version: 1,
    deviceId,
    highlights: {},
    bookMeta: {},
    siyuanBindings: {},
  };
}

export function validateStateDoc(
  value: unknown,
  nowMs = Date.now(),
  rawByteLength?: number,
): MobileDeviceStateDocV1 {
  if (rawByteLength !== undefined) {
    assertByteLimit(rawByteLength, MAX_STATE_DOC_BYTES, "设备状态文档");
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isValidDeviceId(value.deviceId) ||
    !isRecord(value.highlights) ||
    !isRecord(value.bookMeta) ||
    !isRecord(value.siyuanBindings)
  ) {
    throw new Error("设备状态文档结构无效。");
  }

  const highlights: Record<string, SharedHighlightRecord> = {};
  for (const [key, rec] of Object.entries(value.highlights)) {
    if (!isValidHighlightRecord(rec, nowMs) || key !== rec.id) {
      throw new Error(`高亮状态记录无效（${key}）。`);
    }
    highlights[key] = cloneHighlightRecord(rec);
  }

  const bookMeta: Record<string, SharedBookMetaRecord> = {};
  for (const [key, rec] of Object.entries(value.bookMeta)) {
    if (!isValidBookMetaRecord(rec, nowMs) || key !== rec.bookHash) {
      throw new Error(`书籍元信息状态记录无效（${key}）。`);
    }
    bookMeta[key] = { ...rec };
  }

  const siyuanBindings: Record<string, SharedSiYuanBindingRecord> = {};
  for (const [key, rec] of Object.entries(value.siyuanBindings)) {
    if (!isValidSiYuanBindingRecord(rec, nowMs) || key !== rec.bookHash) {
      throw new Error(`思源绑定状态记录无效（${key}）。`);
    }
    siyuanBindings[key] = cloneSiYuanBindingRecord(rec);
  }

  const doc: MobileDeviceStateDocV1 = {
    version: 1,
    deviceId: value.deviceId,
    highlights,
    bookMeta,
    siyuanBindings,
  };

  if (rawByteLength === undefined) {
    assertByteLimit(JSON.stringify(doc), MAX_STATE_DOC_BYTES, "设备状态文档");
  }

  return doc;
}

function cloneHighlightRecord(rec: SharedHighlightRecord): SharedHighlightRecord {
  const out: SharedHighlightRecord = {
    id: rec.id,
    bookHash: rec.bookHash,
    chapterId: rec.chapterId,
    cfiRange: rec.cfiRange,
    sourceId: rec.sourceId,
    quote: rec.quote,
    color: rec.color,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
  if (rec.deleted !== undefined) {
    out.deleted = rec.deleted;
  }
  return out;
}

function cloneSiYuanBindingRecord(rec: SharedSiYuanBindingRecord): SharedSiYuanBindingRecord {
  const out: SharedSiYuanBindingRecord = {
    bookHash: rec.bookHash,
    topicMemory: { ...rec.topicMemory },
    updatedAt: rec.updatedAt,
    eventId: rec.eventId,
  };
  if (rec.binding !== undefined) {
    out.binding = rec.binding ? { ...rec.binding } : null;
  }
  return out;
}

function compareHighlightWinner(
  current: SharedHighlightRecord,
  candidate: SharedHighlightRecord,
): SharedHighlightRecord {
  if (candidate.updatedAt > current.updatedAt) {
    return cloneHighlightRecord(candidate);
  }
  if (candidate.updatedAt < current.updatedAt) {
    return current;
  }

  // Tie-break rule: same timestamp -> `deleted: true` wins to prevent resurrection.
  const curDeleted = Boolean(current.deleted);
  const candDeleted = Boolean(candidate.deleted);
  if (candDeleted && !curDeleted) {
    return cloneHighlightRecord(candidate);
  }
  if (!candDeleted && curDeleted) {
    return current;
  }

  // Commutative deterministic tie-breaker when timestamps and deleted flags match.
  const curKey = `${current.color}|${current.cfiRange}|${current.quote}`;
  const candKey = `${candidate.color}|${candidate.cfiRange}|${candidate.quote}`;
  return candKey >= curKey ? cloneHighlightRecord(candidate) : current;
}

function compareBookMetaWinner(
  current: SharedBookMetaRecord,
  candidate: SharedBookMetaRecord,
): SharedBookMetaRecord {
  if (
    candidate.updatedAt > current.updatedAt ||
    (candidate.updatedAt === current.updatedAt && candidate.eventId >= current.eventId)
  ) {
    return { ...candidate };
  }
  return current;
}

function isNewerStamped(
  candTs: number,
  candEventId: string,
  curTs: number,
  curEventId: string,
): boolean {
  return candTs > curTs || (candTs === curTs && candEventId >= curEventId);
}

export interface MergedMobileState {
  highlights: Record<string, SharedHighlightRecord>;
  bookMeta: Record<string, SharedBookMetaRecord>;
  siyuanBindings: Record<string, SharedSiYuanBindingRecord>;
}

/**
 * Deterministic, order-independent LWW merge across multiple device state documents.
 * Invalid individual records (e.g. future clock skew or invalid color) are skipped
 * without aborting valid records from other devices.
 */
export function mergeStateDocuments(
  docs: ReadonlyArray<MobileDeviceStateDocV1 | null | undefined>,
  nowMs = Date.now(),
): MergedMobileState {
  const highlights: Record<string, SharedHighlightRecord> = {};
  const bookMeta: Record<string, SharedBookMetaRecord> = {};

  interface SiYuanAccumulator {
    bookHash: string;
    latestUpdatedAt: number;
    latestEventId: string;
    binding: SharedSiYuanBindingPayload | null;
    bindingUpdatedAt: number;
    bindingEventId: string;
    topicEntries: Map<string, { docId: string; updatedAt: number; eventId: string }>;
  }
  const siyuanAcc = new Map<string, SiYuanAccumulator>();

  for (const doc of docs) {
    if (!doc || !isRecord(doc)) continue;

    if (isRecord(doc.highlights)) {
      for (const rec of Object.values(doc.highlights)) {
        if (!isValidHighlightRecord(rec, nowMs)) continue;
        const existing = highlights[rec.id];
        highlights[rec.id] = existing
          ? compareHighlightWinner(existing, rec)
          : cloneHighlightRecord(rec);
      }
    }

    if (isRecord(doc.bookMeta)) {
      for (const rec of Object.values(doc.bookMeta)) {
        if (!isValidBookMetaRecord(rec, nowMs)) continue;
        const existing = bookMeta[rec.bookHash];
        bookMeta[rec.bookHash] = existing
          ? compareBookMetaWinner(existing, rec)
          : { ...rec };
      }
    }

    if (isRecord(doc.siyuanBindings)) {
      for (const rec of Object.values(doc.siyuanBindings)) {
        if (!isValidSiYuanBindingRecord(rec, nowMs)) continue;
        let acc = siyuanAcc.get(rec.bookHash);
        if (!acc) {
          acc = {
            bookHash: rec.bookHash,
            latestUpdatedAt: rec.updatedAt,
            latestEventId: rec.eventId,
            binding: null,
            bindingUpdatedAt: 0,
            bindingEventId: "",
            topicEntries: new Map(),
          };
          siyuanAcc.set(rec.bookHash, acc);
        } else if (
          isNewerStamped(rec.updatedAt, rec.eventId, acc.latestUpdatedAt, acc.latestEventId)
        ) {
          acc.latestUpdatedAt = rec.updatedAt;
          acc.latestEventId = rec.eventId;
        }

        if (rec.binding) {
          if (
            acc.binding === null ||
            isNewerStamped(rec.updatedAt, rec.eventId, acc.bindingUpdatedAt, acc.bindingEventId)
          ) {
            acc.binding = { ...rec.binding };
            acc.bindingUpdatedAt = rec.updatedAt;
            acc.bindingEventId = rec.eventId;
          }
        }

        for (const [topic, docId] of Object.entries(rec.topicMemory)) {
          const prev = acc.topicEntries.get(topic);
          if (
            !prev ||
            rec.updatedAt > prev.updatedAt ||
            (rec.updatedAt === prev.updatedAt &&
              (rec.eventId > prev.eventId ||
                (rec.eventId === prev.eventId && docId >= prev.docId)))
          ) {
            acc.topicEntries.set(topic, {
              docId,
              updatedAt: rec.updatedAt,
              eventId: rec.eventId,
            });
          }
        }
      }
    }
  }

  const siyuanBindings: Record<string, SharedSiYuanBindingRecord> = {};
  for (const [bookHash, acc] of siyuanAcc.entries()) {
    const topicMemory: Record<string, string> = {};
    for (const [topic, entry] of acc.topicEntries.entries()) {
      topicMemory[topic] = entry.docId;
    }
    const mergedRecord: SharedSiYuanBindingRecord = {
      bookHash,
      topicMemory,
      updatedAt: acc.latestUpdatedAt,
      eventId: acc.latestEventId,
    };
    if (acc.binding !== null) {
      mergedRecord.binding = acc.binding;
    }
    siyuanBindings[bookHash] = mergedRecord;
  }

  return {
    highlights,
    bookMeta,
    siyuanBindings,
  };
}

function sameHighlightRecord(a: SharedHighlightRecord, b: SharedHighlightRecord): boolean {
  return (
    a.id === b.id &&
    a.bookHash === b.bookHash &&
    a.chapterId === b.chapterId &&
    a.cfiRange === b.cfiRange &&
    a.sourceId === b.sourceId &&
    a.quote === b.quote &&
    a.color === b.color &&
    a.updatedAt === b.updatedAt &&
    Boolean(a.deleted) === Boolean(b.deleted)
  );
}

function sameBookMetaRecord(a: SharedBookMetaRecord, b: SharedBookMetaRecord): boolean {
  return (
    a.bookHash === b.bookHash &&
    a.groupName === b.groupName &&
    a.completed === b.completed &&
    a.updatedAt === b.updatedAt &&
    a.eventId === b.eventId
  );
}

function sameSiYuanBindingPayload(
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

function sameSiYuanBindingRecord(
  a: SharedSiYuanBindingRecord,
  b: SharedSiYuanBindingRecord,
): boolean {
  if (
    a.bookHash !== b.bookHash ||
    a.updatedAt !== b.updatedAt ||
    a.eventId !== b.eventId ||
    !sameSiYuanBindingPayload(a.binding, b.binding)
  ) {
    return false;
  }
  const aKeys = Object.keys(a.topicMemory);
  const bKeys = Object.keys(b.topicMemory);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => a.topicMemory[k] === b.topicMemory[k]);
}

/**
 * Anti-echo filter: removes any record in `ownDoc` that is strictly an unmodified
 * duplicate of a record already present in `remoteState`, guaranteeing this device
 * never echoes remote-authored entries back into `state-<ownDeviceId>.json`.
 */
export function filterAntiEchoStateDoc(
  ownDoc: MobileDeviceStateDocV1,
  remoteState: MergedMobileState | MobileDeviceStateDocV1 | null | undefined,
  nowMs = Date.now(),
): MobileDeviceStateDocV1 {
  const cleanOwn = createEmptyStateDoc(ownDoc.deviceId);
  const remoteHighlights = remoteState?.highlights ?? {};
  const remoteBookMeta = remoteState?.bookMeta ?? {};
  const remoteSiYuan = remoteState?.siyuanBindings ?? {};

  for (const [id, rec] of Object.entries(ownDoc.highlights)) {
    if (!isValidHighlightRecord(rec, nowMs)) continue;
    const remote = remoteHighlights[id];
    if (remote && sameHighlightRecord(rec, remote)) continue;
    cleanOwn.highlights[id] = cloneHighlightRecord(rec);
  }

  for (const [bookHash, rec] of Object.entries(ownDoc.bookMeta)) {
    if (!isValidBookMetaRecord(rec, nowMs)) continue;
    const remote = remoteBookMeta[bookHash];
    if (remote && sameBookMetaRecord(rec, remote)) continue;
    cleanOwn.bookMeta[bookHash] = { ...rec };
  }

  for (const [bookHash, rec] of Object.entries(ownDoc.siyuanBindings)) {
    if (!isValidSiYuanBindingRecord(rec, nowMs)) continue;
    const remote = remoteSiYuan[bookHash];
    if (remote && sameSiYuanBindingRecord(rec, remote)) continue;
    cleanOwn.siyuanBindings[bookHash] = cloneSiYuanBindingRecord(rec);
  }

  return cleanOwn;
}

export function isStateDocEmpty(doc: MobileDeviceStateDocV1): boolean {
  return (
    Object.keys(doc.highlights).length === 0 &&
    Object.keys(doc.bookMeta).length === 0 &&
    Object.keys(doc.siyuanBindings).length === 0
  );
}

// =============================================================================
// 5. WebDAV PROPFIND Multistatus Filename Parser
// =============================================================================

export interface PropfindEntry {
  name: string;
  etag?: string;
}

function unescapeXmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

export function normalizeEtag(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = unescapeXmlEntities(raw).trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('W/"') && trimmed.endsWith('"')) return trimmed;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) return trimmed;
  const stripped = trimmed.replace(/^"+|"+$/g, "");
  return stripped ? `"${stripped}"` : undefined;
}

export function parseWebDavPropfindEntries(
  xml: string,
  filenamePattern: RegExp,
): PropfindEntry[] {
  const seen = new Set<string>();
  const entries: PropfindEntry[] = [];
  const responseRegex = /<(?:[\w-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?response>/gi;
  const hrefRegex = /<(?:[\w-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w-]+:)?href>/i;
  const etagRegex = /<(?:[\w-]+:)?getetag\b[^>]*>([^<]+)<\/(?:[\w-]+:)?getetag>/i;

  let matchedResponse = false;
  for (const respMatch of xml.matchAll(responseRegex)) {
    matchedResponse = true;
    const block = respMatch[1] ?? "";
    const hrefMatch = block.match(hrefRegex);
    const rawHref = hrefMatch?.[1]?.trim();
    if (!rawHref) continue;
    try {
      const decoded = decodeURIComponent(rawHref).replace(/\/+$/, "");
      const segment = decoded.split("/").pop() ?? "";
      if (filenamePattern.test(segment) && !seen.has(segment)) {
        seen.add(segment);
        const etagMatch = block.match(etagRegex);
        const etag = normalizeEtag(etagMatch?.[1]);
        entries.push(etag ? { name: segment, etag } : { name: segment });
      }
    } catch {
      // Ignore malformed percent-encoding in single href entry.
    }
  }

  if (matchedResponse) {
    return entries;
  }

  const globalHrefRegex = /<(?:[\w-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w-]+:)?href>/gi;
  for (const match of xml.matchAll(globalHrefRegex)) {
    const rawHref = match[1]?.trim();
    if (!rawHref) continue;
    try {
      const decoded = decodeURIComponent(rawHref).replace(/\/+$/, "");
      const segment = decoded.split("/").pop() ?? "";
      if (filenamePattern.test(segment) && !seen.has(segment)) {
        seen.add(segment);
        entries.push({ name: segment });
      }
    } catch {
      // Ignore malformed percent-encoding in single href entry.
    }
  }

  return entries;
}

export function parseWebDavPropfindNames(xml: string, filenamePattern: RegExp): string[] {
  return parseWebDavPropfindEntries(xml, filenamePattern).map((e) => e.name);
}

// =============================================================================
// 6. Crypto Digest Helper (WebCrypto SHA-256)
// =============================================================================

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const raw = typeof data === "string" ? textEncoder.encode(data) : data;
  // Create a fresh ArrayBuffer slice so BufferSource typing is strict across TS/Node/DOM.
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
