/**
 * Folio Mobile — Unified MobileCoreService Facade
 *
 * Implements the frozen `MobileCoreService` contract from `mobile/shared/contracts.ts`,
 * composing offline IndexedDB storage, WebDAV atomic sync, EPUB metadata extraction,
 * SiYuan card send, and mobile AI chat engines.
 */

import {
  DEFAULT_MOBILE_READER_SETTINGS,
  type CreateMobileAiSessionInput,
  type FolioMobileExtManifestV1,
  type HighlightColor,
  type LibraryManifestV2,
  type MobileAiSession,
  type MobileBookDetail,
  type MobileBookRecord,
  type MobileBookView,
  type MobileCitationPeek,
  type MobileCoreService,
  type MobileReaderSettings,
  type MobileSearchHit,
  type MobileSendSiYuanInput,
  type MobileSendSiYuanResult,
  type MobileSnapshotSource,
  type MobileSyncStatusState,
  type NativeAiConfig,
  type NativeAiConfigureParams,
  type NativeAiTestResult,
  type NativeDeviceInfo,
  type NativeSiYuanConfig,
  type NativeSiYuanConfigureResult,
  type ProgressPosition,
  type SendMobileAiMessageCallbacks,
  type SharedHighlightRecord,
  type SharedSiYuanBindingRecord,
} from "../../../shared/contracts";
import {
  createEventId,
  isMd5Hex,
  isValidHighlightColor,
  validateProgressPosition,
} from "../../../shared/protocol";
import {
  createMobileAiChatEngine,
  parseAiSourceCitations,
  type ParsedAiCitationResult,
  type ParsedAiCitationSegment,
  type ParsedAiSourceCitation,
} from "./aiChatEngine";
import {
  KV_KEYS,
  createDefaultMobileStorage,
  createMemoryMobileStorage,
  type MobileStorage,
  type StoredBookBundle,
} from "./db";
import {
  bytesToBase64,
  extractEpubAsset,
  extractEpubMetadata,
  parseZipDirectory,
  stripFolioEpubImagesForSearch,
  type ZipCentralEntry,
} from "./epubMeta";
import {
  createAutoNativeBridge,
  createMockNativeBridge,
  type MockNativeBridgeController,
  type MockNativeBridgeOptions,
  type NativeBridgeClient,
} from "./nativeBridge";
import { createMobileSiYuanEngine } from "./siyuanEngine";
import { createMobileSyncEngine } from "./syncEngine";

export { parseAiSourceCitations };
export type { ParsedAiCitationResult, ParsedAiCitationSegment, ParsedAiSourceCitation };
export type {
  MobileStorage,
  MockNativeBridgeController,
  MockNativeBridgeOptions,
  NativeBridgeClient,
};
export {
  NativeBridgeError,
  createAutoNativeBridge,
  createMockNativeBridge,
  createWebViewNativeBridge,
  isAndroidNativeBridgeAvailable,
} from "./nativeBridge";
export { createDefaultMobileStorage, createIndexedDbMobileStorage, createMemoryMobileStorage } from "./db";
export {
  buildMinimalEpubBytes,
  extractEpubAsset,
  extractEpubMetadata,
  parseFolioEpubHref,
  stripFolioEpubImagesForPlainCopy,
  stripFolioEpubImagesForSearch,
} from "./epubMeta";

const DEFAULT_MOBILE_PEEK_RADIUS = 25;
const MAX_MOBILE_PEEK_RADIUS = 120;
const MAX_PARAGRAPH_BOUNDARY_EXTENSION = 12;

export function selectSurroundingSources(
  sameChapter: MobileSnapshotSource[],
  targetIdx: number,
  radius: number,
  targetEndIdx: number = targetIdx,
): MobileSnapshotSource[] {
  const len = sameChapter.length;
  if (len === 0 || targetIdx < 0 || targetIdx >= len) return [];

  const clampedEnd = Math.max(targetIdx, Math.min(len - 1, targetEndIdx));
  const safeRadius = Math.max(0, Math.min(MAX_MOBILE_PEEK_RADIUS, Math.floor(radius)));
  let start = Math.max(0, targetIdx - safeRadius);
  let end = Math.min(len, clampedEnd + safeRadius + 1);

  if (safeRadius >= 3) {
    const spanLen = clampedEnd - targetIdx + 1;
    const desired = Math.min(len, spanLen + safeRadius * 2);
    if (end - start < desired) {
      if (start === 0) {
        end = Math.min(len, start + desired);
      } else if (end === len) {
        start = Math.max(0, end - desired);
      }
    }

    const startBlockIdx = sameChapter[start].blockIndex;
    let extendedLeft = 0;
    while (
      start > 0 &&
      extendedLeft < MAX_PARAGRAPH_BOUNDARY_EXTENSION &&
      sameChapter[start - 1].blockIndex === startBlockIdx
    ) {
      start -= 1;
      extendedLeft += 1;
    }

    const endBlockIdx = sameChapter[end - 1].blockIndex;
    let extendedRight = 0;
    while (
      end < len &&
      extendedRight < MAX_PARAGRAPH_BOUNDARY_EXTENSION &&
      sameChapter[end].blockIndex === endBlockIdx
    ) {
      end += 1;
      extendedRight += 1;
    }
  }

  return sameChapter.slice(start, end);
}
export {
  extractDistinctiveBodySnippet,
  extractTopicAndTitle,
  formatSummaryBody,
  matchBookDatabase,
  normalizeBookTitle,
} from "./siyuanEngine";
export { buildMobileAiSystemPrompt } from "./aiChatEngine";

export interface CreateMobileCoreServiceOptions {
  bridge?: NativeBridgeClient;
  storage?: MobileStorage;
  autoSyncIntervalMs?: number;
  localChangeDebounceMs?: number;
  now?: () => number;
}

export interface MobileCoreServiceInstance extends MobileCoreService {
  readonly bridge: NativeBridgeClient;
  readonly storage: MobileStorage;
  dispose(): void;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

function normalizeReaderSettings(raw: Partial<MobileReaderSettings> | null): MobileReaderSettings {
  const merged: MobileReaderSettings = {
    ...DEFAULT_MOBILE_READER_SETTINGS,
    ...(raw ?? {}),
  };
  return {
    ...merged,
    fontSize: Math.round(clamp(merged.fontSize, 14, 26)),
    citationFontSize: Math.round(clamp(merged.citationFontSize, 13, 24)),
    lineHeight: Math.round(clamp(merged.lineHeight, 1.4, 2.3) * 100) / 100,
    autoSyncEnabled:
      typeof merged.autoSyncEnabled === "boolean"
        ? merged.autoSyncEnabled
        : DEFAULT_MOBILE_READER_SETTINGS.autoSyncEnabled,
    autoSyncIntervalMinutes: Math.round(clamp(merged.autoSyncIntervalMinutes, 1, 60)),
  };
}

function makeSearchSnippet(text: string, matchIdx: number, queryLen: number): string {
  const start = Math.max(0, matchIdx - 28);
  const end = Math.min(text.length, matchIdx + queryLen + 52);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

export function createMobileCoreService(
  options?: CreateMobileCoreServiceOptions,
): MobileCoreServiceInstance {
  const bridge = options?.bridge ?? createAutoNativeBridge();
  const storage = options?.storage ?? createDefaultMobileStorage();
  const nowFn = options?.now ?? (() => Date.now());

  const syncEngine = createMobileSyncEngine({
    storage,
    bridge,
    autoSyncIntervalMs: options?.autoSyncIntervalMs,
    localChangeDebounceMs: options?.localChangeDebounceMs,
    now: nowFn,
  });

  const MAX_CACHED_EPUB_ARCHIVES = 2;
  const MAX_CACHED_FIGURE_URLS = 64;
  const epubArchiveCache = new Map<
    string,
    { epubRevision: string; bytes: Uint8Array; entries: Map<string, ZipCentralEntry> }
  >();
  const figureUrlCache = new Map<string, string | null>();
  const figureInflight = new Map<string, Promise<string | null>>();

  const revokeFigureUrl = (url: string | null | undefined): void => {
    if (url && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore revoke failure
      }
    }
  };

  const clearBookFigureUrls = (bookHash: string): void => {
    const prefix = `${bookHash}::`;
    for (const [k, url] of Array.from(figureUrlCache.entries())) {
      if (k.startsWith(prefix)) {
        revokeFigureUrl(url);
        figureUrlCache.delete(k);
      }
    }
  };

  const getCachedEpubArchive = async (
    bookHash: string,
  ): Promise<{ bytes: Uint8Array; entries: Map<string, ZipCentralEntry> } | null> => {
    const rec = await storage.getBookEpub(bookHash);
    if (!rec || rec.bytes.byteLength === 0) {
      epubArchiveCache.delete(bookHash);
      return null;
    }
    const existing = epubArchiveCache.get(bookHash);
    if (existing && existing.epubRevision === rec.revision && existing.bytes.byteLength === rec.bytes.byteLength) {
      epubArchiveCache.delete(bookHash);
      epubArchiveCache.set(bookHash, existing);
      return { bytes: existing.bytes, entries: existing.entries };
    }
    if (existing) {
      clearBookFigureUrls(bookHash);
    }
    const entries = parseZipDirectory(rec.bytes);
    const created = { epubRevision: rec.revision, bytes: rec.bytes, entries };
    epubArchiveCache.set(bookHash, created);
    while (epubArchiveCache.size > MAX_CACHED_EPUB_ARCHIVES) {
      const oldestKey = epubArchiveCache.keys().next().value;
      if (oldestKey !== undefined) {
        epubArchiveCache.delete(oldestKey);
      } else {
        break;
      }
    }
    return { bytes: created.bytes, entries: created.entries };
  };

  const readEpubAsset = async (
    bookHash: string,
    zipPath: string,
  ): Promise<{ bytes: Uint8Array; mimeType: string; filename?: string } | null> => {
    const archive = await getCachedEpubArchive(bookHash);
    if (!archive) return null;
    const extracted = await extractEpubAsset(archive.bytes, zipPath, archive.entries);
    if (!extracted) return null;
    return {
      bytes: extracted.bytes,
      mimeType: extracted.mimeType,
      filename: zipPath.replace(/\\/g, "/").split("/").pop() || "figure.png",
    };
  };

  const getBookEpubImageUrl = async (bookHash: string, zipPath: string): Promise<string | null> => {
    const cleanPath = zipPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!bookHash || !cleanPath) return null;
    const cacheKey = `${bookHash}::${cleanPath.toLowerCase()}`;
    if (figureUrlCache.has(cacheKey)) {
      const hit = figureUrlCache.get(cacheKey) ?? null;
      figureUrlCache.delete(cacheKey);
      figureUrlCache.set(cacheKey, hit);
      return hit;
    }
    const inflight = figureInflight.get(cacheKey);
    if (inflight) return inflight;

    const promise = (async (): Promise<string | null> => {
      try {
        const asset = await readEpubAsset(bookHash, cleanPath);
        if (!asset) {
          figureUrlCache.set(cacheKey, null);
          return null;
        }
        let url: string;
        if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          const copy = new Uint8Array(asset.bytes.byteLength);
          copy.set(asset.bytes);
          url = URL.createObjectURL(new Blob([copy.buffer], { type: asset.mimeType }));
        } else {
          url = `data:${asset.mimeType};base64,${bytesToBase64(asset.bytes)}`;
        }
        figureUrlCache.set(cacheKey, url);
        while (figureUrlCache.size > MAX_CACHED_FIGURE_URLS) {
          const oldestKey = figureUrlCache.keys().next().value;
          if (oldestKey !== undefined) {
            const oldestUrl = figureUrlCache.get(oldestKey);
            revokeFigureUrl(oldestUrl);
            figureUrlCache.delete(oldestKey);
          } else {
            break;
          }
        }
        return url;
      } catch {
        return null;
      } finally {
        figureInflight.delete(cacheKey);
      }
    })();

    figureInflight.set(cacheKey, promise);
    return promise;
  };

  const siyuanEngine = createMobileSiYuanEngine({
    bridge,
    now: nowFn,
    readEpubAsset,
    async getBookBinding(bookHash: string): Promise<SharedSiYuanBindingRecord | null> {
      const merged = await syncEngine.getMergedState();
      return merged.siyuanBindings[bookHash] ?? null;
    },
    async saveBookBinding(bookHash: string, record: SharedSiYuanBindingRecord): Promise<void> {
      const ownState = await syncEngine.getOwnStateDoc();
      ownState.siyuanBindings[bookHash] = record;
      await syncEngine.saveOwnStateDoc(ownState);
      syncEngine.scheduleLocalChangeSync("siyuan-binding");
    },
  });

  const aiChatEngine = createMobileAiChatEngine({
    storage,
    bridge,
    now: nowFn,
  });

  const buildBookRecord = async (
    bundle: StoredBookBundle,
    extManifest: FolioMobileExtManifestV1 | null,
    mergedProgress: ReturnType<typeof syncEngine.getMergedProgress> extends Promise<infer T>
      ? T
      : never,
    mergedState: ReturnType<typeof syncEngine.getMergedState> extends Promise<infer T> ? T : never,
  ): Promise<MobileBookRecord> => {
    const id = bundle.entry.id;
    const extEntry = extManifest?.books.find((b) => b.id === id) ?? null;
    const meta = mergedState.bookMeta[id] ?? null;
    const cardPos = mergedProgress.positions[`${id}:cards`] ?? null;
    const epubPos = mergedProgress.positions[`${id}:original`] ?? null;
    const [epubRecord, localChats] = await Promise.all([
      storage.getBookEpub(id),
      storage.listLocalChatSessions(id),
    ]);

    let readingProgress = 0;
    if (cardPos && epubPos) {
      readingProgress = cardPos.updatedAt >= epubPos.updatedAt ? cardPos.offset : epubPos.offset;
    } else if (cardPos) {
      readingProgress = cardPos.offset;
    } else if (epubPos) {
      readingProgress = epubPos.offset;
    }

    let lastView: MobileBookView = bundle.lastView;
    if (bundle.lastOpenedAt === null) {
      if (epubPos && (!cardPos || epubPos.updatedAt > cardPos.updatedAt)) {
        lastView = "epub";
      } else if (cardPos) {
        lastView = "summary";
      }
    }

    const latestTs = Math.max(
      bundle.lastOpenedAt ?? 0,
      cardPos?.updatedAt ?? 0,
      epubPos?.updatedAt ?? 0,
    );

    const desktopChatCount = bundle.desktopChats
      ? bundle.desktopChats.sessions.length
      : (extEntry?.chatCount ?? 0);

    return {
      id,
      title: bundle.entry.title,
      author: bundle.author || extEntry?.author || "",
      bytes: bundle.entry.bytes,
      epubRevision: bundle.entry.epubRevision,
      cardsRevision: bundle.entry.cardsRevision,
      desktopChatsRevision: bundle.desktopChatsRevision ?? extEntry?.desktopChatsRevision,
      cardsCount: bundle.entry.cards,
      chaptersCount: bundle.entry.chapters,
      chatCount: desktopChatCount + localChats.length,
      groupName: meta ? meta.groupName : (extEntry?.groupName ?? ""),
      completed: meta ? meta.completed : (extEntry?.completed ?? false),
      coverDataUrl: bundle.coverDataUrl,
      lastView,
      readingProgress: clamp(readingProgress, 0, 1),
      lastOpenedAt: latestTs > 0 ? latestTs : null,
      addedAt: bundle.addedAt,
      hasEpub: Boolean(epubRecord && epubRecord.bytes.byteLength > 0),
      hasSnapshot: Boolean(bundle.snapshot),
    };
  };

  const listBooks = async (): Promise<MobileBookRecord[]> => {
    const [manifest, extManifest, bundles, mergedProgress, mergedState] = await Promise.all([
      storage.getKv<LibraryManifestV2>(KV_KEYS.LIBRARY_MANIFEST),
      storage.getKv<FolioMobileExtManifestV1>(KV_KEYS.EXT_MANIFEST),
      storage.listBookBundles(),
      syncEngine.getMergedProgress(),
      syncEngine.getMergedState(),
    ]);

    const bundleMap = new Map(bundles.map((b) => [b.entry.id, b]));
    const orderedBundles: StoredBookBundle[] = manifest
      ? manifest.books
          .map((e) => bundleMap.get(e.id))
          .filter((b): b is StoredBookBundle => Boolean(b))
      : bundles;

    const records = await Promise.all(
      orderedBundles.map((b) => buildBookRecord(b, extManifest, mergedProgress, mergedState)),
    );
    return records;
  };

  const listHighlights = async (bookHash: string): Promise<SharedHighlightRecord[]> => {
    const mergedState = await syncEngine.getMergedState();
    return Object.values(mergedState.highlights)
      .filter((h) => h.bookHash === bookHash && !h.deleted)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.updatedAt - b.updatedAt);
  };

  const service: MobileCoreServiceInstance = {
    bridge,
    storage,

    async init(): Promise<void> {
      await storage.init();
      const settings = normalizeReaderSettings(
        await storage.getKv<Partial<MobileReaderSettings>>(KV_KEYS.SETTINGS),
      );
      syncEngine.configureAutoSync({
        enabled: settings.autoSyncEnabled,
        intervalMs:
          options?.autoSyncIntervalMs === undefined
            ? settings.autoSyncIntervalMinutes * 60_000
            : options.autoSyncIntervalMs,
      });
      await syncEngine.init();
    },

    async getSettings(): Promise<MobileReaderSettings> {
      const saved = await storage.getKv<Partial<MobileReaderSettings>>(KV_KEYS.SETTINGS);
      return normalizeReaderSettings(saved);
    },

    async updateSettings(patch: Partial<MobileReaderSettings>): Promise<MobileReaderSettings> {
      const current = await this.getSettings();
      const next = normalizeReaderSettings({ ...current, ...patch });
      await storage.setKv(KV_KEYS.SETTINGS, next);
      if (patch.autoSyncEnabled !== undefined || patch.autoSyncIntervalMinutes !== undefined) {
        syncEngine.configureAutoSync({
          enabled: next.autoSyncEnabled,
          intervalMs:
            options?.autoSyncIntervalMs === undefined
              ? next.autoSyncIntervalMinutes * 60_000
              : options.autoSyncIntervalMs,
        });
      }
      return next;
    },

    async getDeviceInfo(): Promise<NativeDeviceInfo> {
      return bridge.call("getDeviceInfo", {});
    },

    async setAppearance(dark: boolean, bgHex: string): Promise<void> {
      await bridge.call("appearance", { dark, bgHex });
    },

    async copyText(text: string): Promise<void> {
      await bridge.call("copyText", { text });
    },

    listBooks,

    async getBookDetail(bookHash: string): Promise<MobileBookDetail | null> {
      const bundle = await storage.getBookBundle(bookHash);
      if (!bundle) return null;

      const [extManifest, mergedProgress, mergedState] = await Promise.all([
        storage.getKv<FolioMobileExtManifestV1>(KV_KEYS.EXT_MANIFEST),
        syncEngine.getMergedProgress(),
        syncEngine.getMergedState(),
      ]);

      const book = await buildBookRecord(bundle, extManifest, mergedProgress, mergedState);
      const highlights = Object.values(mergedState.highlights)
        .filter((h) => h.bookHash === bookHash && !h.deleted)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.updatedAt - b.updatedAt);

      return {
        book,
        snapshot: bundle.snapshot,
        cardProgress: mergedProgress.positions[`${bookHash}:cards`] ?? null,
        epubProgress: mergedProgress.positions[`${bookHash}:original`] ?? null,
        highlights,
        siyuanBinding: mergedState.siyuanBindings[bookHash] ?? null,
      };
    },

    async getBookEpubBlob(bookHash: string): Promise<Blob | null> {
      const rec = await storage.getBookEpub(bookHash);
      if (!rec || rec.bytes.byteLength === 0) return null;
      const copy = new Uint8Array(rec.bytes.byteLength);
      copy.set(rec.bytes);
      return new Blob([copy.buffer], { type: "application/epub+zip" });
    },

    getBookEpubImageUrl,

    async ensureBookCoverAndAuthor(
      bookHash: string,
    ): Promise<{ coverDataUrl: string | null; author: string }> {
      const bundle = await storage.getBookBundle(bookHash);
      if (!bundle) {
        return { coverDataUrl: null, author: "" };
      }
      if (bundle.metaExtracted) {
        return { coverDataUrl: bundle.coverDataUrl, author: bundle.author };
      }

      const epub = await storage.getBookEpub(bookHash);
      if (!epub || epub.bytes.byteLength === 0) {
        return { coverDataUrl: bundle.coverDataUrl, author: bundle.author };
      }

      const extracted = await extractEpubMetadata(epub.bytes);
      const nextCover = extracted.coverDataUrl ?? bundle.coverDataUrl;
      const nextAuthor = bundle.author.trim() || extracted.author.trim();

      const updatedBundle: StoredBookBundle = {
        ...bundle,
        coverDataUrl: nextCover,
        author: nextAuthor,
        metaExtracted: true,
      };
      await storage.putBookBundle(updatedBundle);
      return { coverDataUrl: nextCover, author: nextAuthor };
    },

    async markBookOpened(bookHash: string, view: MobileBookView): Promise<void> {
      const bundle = await storage.getBookBundle(bookHash);
      if (!bundle) return;
      await storage.putBookBundle({
        ...bundle,
        lastOpenedAt: nowFn(),
        lastView: view,
      });
    },

    async updateBookMeta(
      bookHash: string,
      patch: { groupName?: string; completed?: boolean },
    ): Promise<MobileBookRecord> {
      if (!isMd5Hex(bookHash)) {
        throw new Error("无效的书籍哈希标识。");
      }
      const bundle = await storage.getBookBundle(bookHash);
      if (!bundle) {
        throw new Error("未找到目标书籍。");
      }

      const [extManifest, mergedState, ownState] = await Promise.all([
        storage.getKv<FolioMobileExtManifestV1>(KV_KEYS.EXT_MANIFEST),
        syncEngine.getMergedState(),
        syncEngine.getOwnStateDoc(),
      ]);

      const extEntry = extManifest?.books.find((b) => b.id === bookHash) ?? null;
      const existingMerged = mergedState.bookMeta[bookHash] ?? null;
      const currentGroup = existingMerged ? existingMerged.groupName : (extEntry?.groupName ?? "");
      const currentCompleted = existingMerged
        ? existingMerged.completed
        : (extEntry?.completed ?? false);

      const nextGroup = patch.groupName !== undefined ? patch.groupName.trim() : currentGroup;
      const nextCompleted = patch.completed !== undefined ? patch.completed : currentCompleted;

      const prevUpdated = Math.max(
        existingMerged?.updatedAt ?? 0,
        ownState.bookMeta[bookHash]?.updatedAt ?? 0,
      );

      ownState.bookMeta[bookHash] = {
        bookHash,
        groupName: nextGroup,
        completed: nextCompleted,
        updatedAt: Math.max(nowFn(), prevUpdated + 1),
        eventId: createEventId("meta"),
      };
      await syncEngine.saveOwnStateDoc(ownState);
      syncEngine.scheduleLocalChangeSync("book-meta");

      const [nextMergedProgress, nextMergedState] = await Promise.all([
        syncEngine.getMergedProgress(),
        syncEngine.getMergedState(),
      ]);
      return buildBookRecord(bundle, extManifest, nextMergedProgress, nextMergedState);
    },

    async searchInBook(bookHash: string, query: string): Promise<MobileSearchHit[]> {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const bundle = await storage.getBookBundle(bookHash);
      const snapshot = bundle?.snapshot;
      if (!snapshot) return [];

      const hits: MobileSearchHit[] = [];
      const MAX_HITS = 100;

      for (const ch of snapshot.chapters) {
        for (const item of ch.items) {
          const cleanBody = stripFolioEpubImagesForSearch(item.body);
          const titleLower = item.title.toLowerCase();
          const bodyLower = cleanBody.toLowerCase();
          const titleIdx = titleLower.indexOf(q);
          const bodyIdx = bodyLower.indexOf(q);
          if (titleIdx >= 0 || bodyIdx >= 0) {
            const snippet =
              bodyIdx >= 0
                ? makeSearchSnippet(cleanBody, bodyIdx, q.length)
                : cleanBody.slice(0, 90);
            hits.push({
              kind: "summary",
              bookHash,
              chapterId: ch.id,
              chapterTitle: ch.title,
              itemId: item.id,
              title: item.title,
              snippet,
            });
            if (hits.length >= MAX_HITS) return hits;
          }
        }
      }

      const dirByIndex = new Map(
        (snapshot.directory ?? []).map((d) => [d.chapterIndex, d]),
      );
      for (const src of snapshot.sources) {
        const lowerQuote = src.textQuote.toLowerCase();
        const idx = lowerQuote.indexOf(q);
        if (idx >= 0) {
          const dir = dirByIndex.get(src.chapterIndex);
          const chapterTitle = src.logicalChapterTitle || src.chapterTitle || dir?.title || "";
          hits.push({
            kind: "source",
            bookHash,
            chapterId: dir?.id ?? `ch-${src.chapterIndex}`,
            chapterTitle,
            sourceId: src.id,
            title: chapterTitle || `第 ${src.chapterIndex + 1} 节`,
            snippet: makeSearchSnippet(src.textQuote, idx, q.length),
          });
          if (hits.length >= MAX_HITS) return hits;
        }
      }

      return hits;
    },

    async peekCitation(
      bookHash: string,
      sourceId: string,
      radius = DEFAULT_MOBILE_PEEK_RADIUS,
      sourceIds?: string[],
    ): Promise<MobileCitationPeek | null> {
      const bundle = await storage.getBookBundle(bookHash);
      const sources = bundle?.snapshot?.sources;
      if (!sources || sources.length === 0) return null;

      const target = sources.find((s) => s.id === sourceId);
      if (!target) return null;

      const sameChapter: MobileSnapshotSource[] = sources
        .filter(
          (s) => s.chapterIndex === target.chapterIndex && s.spineHref === target.spineHref,
        )
        .sort(
          (a, b) =>
            a.blockIndex - b.blockIndex ||
            a.sentenceIndex - b.sentenceIndex ||
            a.occurrence - b.occurrence,
        );

      let spanStart = sameChapter.findIndex((s) => s.id === target.id);
      let spanEnd = spanStart;
      if (sourceIds && sourceIds.length > 0) {
        const idSet = new Set(sourceIds.map((id) => id.trim()).filter(Boolean));
        sameChapter.forEach((s, idx) => {
          if (idSet.has(s.id)) {
            spanStart = spanStart < 0 ? idx : Math.min(spanStart, idx);
            spanEnd = spanEnd < 0 ? idx : Math.max(spanEnd, idx);
          }
        });
      }
      const primary = spanStart >= 0 ? sameChapter[spanStart] : target;
      const surrounding =
        spanStart >= 0
          ? selectSurroundingSources(sameChapter, spanStart, radius, spanEnd)
          : [target];

      return {
        source: primary,
        surrounding,
        chapterTitle: primary.logicalChapterTitle || primary.chapterTitle,
      };
    },

    async saveCardProgress(
      bookHash: string,
      pos: { chapterId: string; anchor: string; offset: number },
    ): Promise<void> {
      const [mergedProgress, ownProgress] = await Promise.all([
        syncEngine.getMergedProgress(),
        syncEngine.getOwnProgressDoc(),
      ]);
      const key = `${bookHash}:cards`;
      const clampedOffset = clamp(pos.offset, 0, 1);
      const current = mergedProgress.positions[key];

      if (
        current &&
        current.chapterId === pos.chapterId &&
        current.anchor === pos.anchor &&
        Math.abs(current.offset - clampedOffset) < 1e-6
      ) {
        return;
      }

      const prevTs = Math.max(current?.updatedAt ?? 0, ownProgress.positions[key]?.updatedAt ?? 0);
      const nextPos: ProgressPosition = {
        version: 1,
        bookHash,
        kind: "cards",
        eventId: createEventId("prog"),
        updatedAt: Math.max(nowFn(), prevTs + 1),
        offset: clampedOffset,
        chapterId: pos.chapterId,
        anchor: pos.anchor,
      };
      if (!validateProgressPosition(nextPos, nowFn())) {
        throw new Error("无法保存此卡片阅读位置。");
      }

      ownProgress.positions[key] = nextPos;
      await syncEngine.saveOwnProgressDoc(ownProgress);
      await this.markBookOpened(bookHash, "summary");
      syncEngine.scheduleLocalChangeSync("progress-cards");
    },

    async saveEpubProgress(
      bookHash: string,
      pos: { chapterIndex: number; offset: number; text: string; blockIndex?: number },
    ): Promise<void> {
      const [mergedProgress, ownProgress] = await Promise.all([
        syncEngine.getMergedProgress(),
        syncEngine.getOwnProgressDoc(),
      ]);
      const key = `${bookHash}:original`;
      const clampedOffset = clamp(pos.offset, 0, 1);
      const safeChapterIndex = Math.max(0, Math.floor(pos.chapterIndex));
      const safeText = Array.from(pos.text ?? "").slice(0, 2000).join("");
      const safeBlockIndex =
        pos.blockIndex !== undefined ? Math.max(0, Math.floor(pos.blockIndex)) : undefined;

      const current = mergedProgress.positions[key];
      if (
        current &&
        current.chapterIndex === safeChapterIndex &&
        Math.abs(current.offset - clampedOffset) < 1e-6 &&
        (current.text ?? "") === safeText &&
        current.blockIndex === safeBlockIndex
      ) {
        return;
      }

      const prevTs = Math.max(current?.updatedAt ?? 0, ownProgress.positions[key]?.updatedAt ?? 0);
      const nextPos: ProgressPosition = {
        version: 1,
        bookHash,
        kind: "original",
        eventId: createEventId("prog"),
        updatedAt: Math.max(nowFn(), prevTs + 1),
        offset: clampedOffset,
        chapterIndex: safeChapterIndex,
        text: safeText,
      };
      if (safeBlockIndex !== undefined) {
        nextPos.blockIndex = safeBlockIndex;
      }
      if (!validateProgressPosition(nextPos, nowFn())) {
        throw new Error("无法保存此原文阅读位置。");
      }

      ownProgress.positions[key] = nextPos;
      await syncEngine.saveOwnProgressDoc(ownProgress);
      await this.markBookOpened(bookHash, "epub");
      syncEngine.scheduleLocalChangeSync("progress-epub");
    },

    listHighlights,

    async upsertHighlight(
      bookHash: string,
      input: {
        id?: string;
        chapterId: string;
        cfiRange: string;
        sourceId?: string | null;
        quote: string;
        color: HighlightColor;
      },
    ): Promise<SharedHighlightRecord> {
      if (!isMd5Hex(bookHash)) {
        throw new Error("无效的书籍哈希标识。");
      }
      if (!isValidHighlightColor(input.color)) {
        throw new Error("不支持的高亮颜色。");
      }

      const [mergedState, ownState] = await Promise.all([
        syncEngine.getMergedState(),
        syncEngine.getOwnStateDoc(),
      ]);

      const id = input.id?.trim() || createEventId("hl");
      const existing = mergedState.highlights[id] ?? ownState.highlights[id];
      const prevTs = Math.max(existing?.updatedAt ?? 0, ownState.highlights[id]?.updatedAt ?? 0);
      const now = nowFn();

      const record: SharedHighlightRecord = {
        id,
        bookHash,
        chapterId: input.chapterId,
        cfiRange: input.cfiRange,
        sourceId: input.sourceId ?? null,
        quote: input.quote,
        color: input.color,
        createdAt: existing?.createdAt ?? new Date(now).toISOString(),
        updatedAt: Math.max(now, prevTs + 1),
        deleted: false,
      };

      ownState.highlights[id] = record;
      await syncEngine.saveOwnStateDoc(ownState);
      syncEngine.scheduleLocalChangeSync("highlight-upsert");
      return { ...record };
    },

    async deleteHighlight(bookHash: string, highlightId: string): Promise<void> {
      if (!isMd5Hex(bookHash)) {
        throw new Error("无效的书籍哈希标识。");
      }
      const [mergedState, ownState] = await Promise.all([
        syncEngine.getMergedState(),
        syncEngine.getOwnStateDoc(),
      ]);

      const existing = mergedState.highlights[highlightId] ?? ownState.highlights[highlightId];
      const prevTs = Math.max(
        existing?.updatedAt ?? 0,
        ownState.highlights[highlightId]?.updatedAt ?? 0,
      );
      const now = nowFn();

      const tombstone: SharedHighlightRecord = existing
        ? {
            ...existing,
            updatedAt: Math.max(now, prevTs + 1),
            deleted: true,
          }
        : {
            id: highlightId,
            bookHash,
            chapterId: "",
            cfiRange: "",
            sourceId: null,
            quote: "",
            color: "amber",
            createdAt: new Date(now).toISOString(),
            updatedAt: Math.max(now, prevTs + 1),
            deleted: true,
          };

      ownState.highlights[highlightId] = tombstone;
      await syncEngine.saveOwnStateDoc(ownState);
      syncEngine.scheduleLocalChangeSync("highlight-delete");
    },

    getSyncStatus(): MobileSyncStatusState {
      return syncEngine.getStatus();
    },

    subscribeSyncStatus(listener: (status: MobileSyncStatusState) => void): () => void {
      return syncEngine.subscribeStatus(listener);
    },

    connectWebDav(username: string, password?: string): Promise<MobileSyncStatusState> {
      return syncEngine.connectWebDav(username, password);
    },

    connectS3(params: {
      endpoint: string;
      region: string;
      bucket: string;
      prefix?: string;
      accessKeyId: string;
      secretAccessKey?: string;
    }): Promise<MobileSyncStatusState> {
      return syncEngine.connectS3(params);
    },

    disconnectWebDav(): Promise<MobileSyncStatusState> {
      return syncEngine.disconnectWebDav();
    },

    triggerSync(reason?: string): Promise<MobileSyncStatusState> {
      return syncEngine.triggerSync(reason);
    },

    getSiYuanConfig(): Promise<NativeSiYuanConfig> {
      return bridge.call("siyuanGetConfig", {});
    },

    configureSiYuan(serverUrl: string, token?: string): Promise<NativeSiYuanConfigureResult> {
      return bridge.call("siyuanConfigure", { serverUrl, token });
    },

    sendCardToSiYuan(input: MobileSendSiYuanInput): Promise<MobileSendSiYuanResult> {
      return siyuanEngine.sendCardToSiYuan(input);
    },

    openSiYuanApp(): Promise<boolean> {
      return siyuanEngine.openSiYuanApp();
    },

    openSiYuanBlock(blockId: string): Promise<boolean> {
      return siyuanEngine.openSiYuanBlock(blockId);
    },

    getAiConfig(): Promise<NativeAiConfig> {
      return bridge.call("aiGetConfig", {});
    },

    configureAi(params: NativeAiConfigureParams): Promise<NativeAiConfig> {
      return bridge.call("aiConfigure", params);
    },

    testAiConnection(): Promise<NativeAiTestResult> {
      return bridge.call("aiTestConnection", {});
    },

    listChatSessions(bookHash: string): Promise<MobileAiSession[]> {
      return aiChatEngine.listChatSessions(bookHash);
    },

    createChatSession(input: CreateMobileAiSessionInput): Promise<MobileAiSession> {
      return aiChatEngine.createChatSession(input);
    },

    sendChatMessage(
      sessionId: string,
      content: string,
      callbacks?: SendMobileAiMessageCallbacks,
      extraContext?: { contextExcerpt?: string },
    ): Promise<{ streamId: string; cancel: () => Promise<void> }> {
      return aiChatEngine.sendChatMessage(sessionId, content, callbacks, extraContext);
    },

    cancelChatStream(streamId: string): Promise<void> {
      return aiChatEngine.cancelChatStream(streamId);
    },

    dispose(): void {
      for (const url of figureUrlCache.values()) {
        revokeFigureUrl(url);
      }
      figureUrlCache.clear();
      figureInflight.clear();
      epubArchiveCache.clear();
      syncEngine.dispose();
      aiChatEngine.dispose();
      bridge.dispose?.();
      storage.close();
    },
  };

  return service;
}

export function createMockMobileCoreService(
  options?: MockNativeBridgeOptions & {
    autoSyncIntervalMs?: number;
    localChangeDebounceMs?: number;
    now?: () => number;
  },
): MobileCoreServiceInstance & { readonly mockBridge: MockNativeBridgeController } {
  const mockBridge = createMockNativeBridge({
    seedSampleBooks: true,
    initialWebDav: { username: "mock@folio.local", password: "mock-password" },
    initialSiYuan: { token: "mock-siyuan-token", scenario: "created" },
    initialAi: { provider: "openai", modelId: "gpt-4o-mini", apiKey: "mock-api-key" },
    ...options,
  });
  const storage = createMemoryMobileStorage();
  const base = createMobileCoreService({
    bridge: mockBridge,
    storage,
    autoSyncIntervalMs: options?.autoSyncIntervalMs ?? 0,
    localChangeDebounceMs: options?.localChangeDebounceMs ?? 50,
    now: options?.now,
  });
  return Object.assign(base, { mockBridge });
}

let singletonService: MobileCoreService | null = null;
let testOverrideService: MobileCoreService | null = null;

export function getMobileCoreService(): MobileCoreService {
  if (testOverrideService) {
    return testOverrideService;
  }
  if (!singletonService) {
    singletonService = createMobileCoreService();
  }
  return singletonService;
}

export function setMobileCoreServiceForTest(service: MobileCoreService | null): void {
  testOverrideService = service;
}
