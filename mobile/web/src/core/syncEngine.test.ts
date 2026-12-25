import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_EXT_MANIFEST_PATH,
  REMOTE_LIBRARY_MANIFEST_PATH,
  REMOTE_PROGRESS_DIR,
  REMOTE_ROOT_DIR,
  REMOTE_STATE_DIR,
  type FolioMobileExtManifestV1,
  type LibraryManifestV2,
  type MobileCoreService,
  type MobileDeviceStateDocV1,
  type MobileSnapshotV1,
  type MobileSyncPhase,
  type MobileSyncStatusState,
  type ProgressDocument,
} from "../../../shared/contracts";
import { sha256Hex } from "../../../shared/protocol";
import { createMemoryMobileStorage } from "./db";
import { buildMinimalEpubBytes, extractEpubMetadata } from "./epubMeta";
import {
  createMobileCoreService,
  createMockMobileCoreService,
  getMobileCoreService,
  setMobileCoreServiceForTest,
} from "./index";
import { createMockNativeBridge, createWebViewNativeBridge } from "./nativeBridge";

const BOOK_1 = "11111111111111111111111111111111";
const BOOK_2 = "22222222222222222222222222222222";

type SyncStatusHandle = Pick<MobileCoreService, "getSyncStatus" | "subscribeSyncStatus">;

function waitForSyncPhase(
  service: SyncStatusHandle,
  phase: MobileSyncPhase,
  timeoutMs = 5000,
): Promise<MobileSyncStatusState> {
  return new Promise((resolve, reject) => {
    const initial = service.getSyncStatus();
    if (initial.phase === phase) {
      resolve(initial);
      return;
    }
    let settled = false;
    let unsubscribe: () => void = () => {};
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      reject(new Error(`等待同步阶段 ${phase} 超时，当前为 ${service.getSyncStatus().phase}`));
    }, timeoutMs);
    unsubscribe = service.subscribeSyncStatus((next) => {
      if (settled || next.phase !== phase) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(next);
    });
  });
}

interface FakeDocumentHarness {
  setVisibility(visibility: "visible" | "hidden"): void;
  dispatchVisibilityChange(): void;
  listenerCount(): number;
  restore(): void;
}

function installFakeDocument(initial: "visible" | "hidden" = "visible"): FakeDocumentHarness {
  const listeners = new Set<() => void>();
  const fakeDocument = {
    visibilityState: initial as DocumentVisibilityState,
    addEventListener(type: string, listener: () => void) {
      if (type === "visibilitychange") listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "visibilitychange") listeners.delete(listener);
    },
  };
  const target = globalThis as unknown as { document?: unknown };
  const previous = target.document;
  target.document = fakeDocument;
  return {
    setVisibility(visibility) {
      fakeDocument.visibilityState = visibility as DocumentVisibilityState;
    },
    dispatchVisibilityChange() {
      for (const listener of Array.from(listeners)) listener();
    },
    listenerCount: () => listeners.size,
    restore() {
      target.document = previous;
    },
  };
}

async function makeBookArtifacts(params: {
  bookHash: string;
  title: string;
  author: string;
  cardTitle: string;
  epubVersion?: "2" | "3";
}) {
  const coverSvg = `<svg xmlns="http://www.w3.org/2000/svg"><text>${params.title}</text></svg>`;
  const epubBytes = buildMinimalEpubBytes({
    title: params.title,
    author: params.author,
    epubVersion: params.epubVersion ?? "3",
    coverBytes: new TextEncoder().encode(coverSvg),
    coverMime: "image/svg+xml",
  });
  const epubRevision = await sha256Hex(epubBytes);
  const snapshot: MobileSnapshotV1 = {
    version: 1,
    book: { key: `key-${params.bookHash}`, hash: params.bookHash, title: params.title, format: "EPUB" },
    directory: [{ id: "ch1", title: "第一章", chapterIndex: 0 }],
    chapters: [
      {
        id: "ch1",
        title: "第一章",
        items: [
          {
            id: "card-1",
            title: params.cardTitle,
            body: `这是《${params.title}》的一张核心总结卡片。`,
            level: 5,
            topicLabel: "核心主题",
            sourceIds: ["src_1"],
          },
        ],
      },
    ],
    sources: [
      {
        id: "src_1",
        bookHash: params.bookHash,
        spineHref: "OEBPS/text/ch1.xhtml",
        chapterIndex: 0,
        chapterTitle: "第一章",
        blockIndex: 0,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: "/html/body/p[1]",
        textQuote: `《${params.title}》的第一段原文。`,
      },
      {
        id: "src_2",
        bookHash: params.bookHash,
        spineHref: "OEBPS/text/ch1.xhtml",
        chapterIndex: 0,
        chapterTitle: "第一章",
        blockIndex: 1,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: "/html/body/p[2]",
        textQuote: `《${params.title}》的第二段原文。`,
      },
    ],
  };
  const cardsJson = JSON.stringify(snapshot);
  const cardsRevision = await sha256Hex(cardsJson);
  const epubFile = `book-${params.bookHash}-${epubRevision}.epub`;
  const cardsFile = `cards-${params.bookHash}-${cardsRevision}.json`;
  return { epubBytes, epubRevision, snapshot, cardsJson, cardsRevision, epubFile, cardsFile };
}

afterEach(() => {
  setMobileCoreServiceForTest(null);
  vi.useRealTimers();
});

describe("EPUB Metadata Extraction", () => {
  it("extracts cover DataURL and author from EPUB 3 and EPUB 2 archives", async () => {
    const epub3 = await makeBookArtifacts({
      bookHash: BOOK_1,
      title: "原则",
      author: "瑞·达利欧",
      cardTitle: "透明原则",
      epubVersion: "3",
    });
    const meta3 = await extractEpubMetadata(epub3.epubBytes);
    expect(meta3.author).toBe("瑞·达利欧");
    expect(meta3.coverDataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);

    const epub2 = await makeBookArtifacts({
      bookHash: BOOK_2,
      title: "国富论",
      author: "亚当·斯密",
      cardTitle: "分工效率",
      epubVersion: "2",
    });
    const meta2 = await extractEpubMetadata(epub2.epubBytes);
    expect(meta2.author).toBe("亚当·斯密");
    expect(meta2.coverDataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);
  });

  it("extracts metadata from DEFLATE-compressed EPUB entries", async () => {
    const deflateRaw = async (data: Uint8Array): Promise<Uint8Array> => {
      const cs = new CompressionStream("deflate-raw");
      const writer = cs.writable.getWriter();
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const writeP = writer.write(copy).then(() => writer.close());
      const reader = cs.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      await writeP;
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    };

    const enc = new TextEncoder();
    const entries = [
      {
        name: "META-INF/container.xml",
        raw: enc.encode(
          '<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="OEBPS/pkg.opf"/></rootfiles></container>',
        ),
      },
      {
        name: "OEBPS/pkg.opf",
        raw: enc.encode(
          '<?xml version="1.0"?><package><metadata><dc:creator>压缩作者</dc:creator></metadata><manifest><item id="c" href="cover.png" media-type="image/png" properties="cover-image"/></manifest></package>',
        ),
      },
      {
        name: "OEBPS/cover.png",
        raw: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      },
    ];

    const localChunks: Uint8Array[] = [];
    const cdChunks: Uint8Array[] = [];
    let offset = 0;
    for (const item of entries) {
      const nameBytes = enc.encode(item.name);
      const compBytes = await deflateRaw(item.raw);
      const lh = new Uint8Array(30 + nameBytes.byteLength);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(8, 8, true); // DEFLATE
      lv.setUint32(18, compBytes.byteLength, true);
      lv.setUint32(22, item.raw.byteLength, true);
      lv.setUint16(26, nameBytes.byteLength, true);
      lh.set(nameBytes, 30);

      const cd = new Uint8Array(46 + nameBytes.byteLength);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(10, 8, true); // DEFLATE
      cv.setUint32(20, compBytes.byteLength, true);
      cv.setUint32(24, item.raw.byteLength, true);
      cv.setUint16(28, nameBytes.byteLength, true);
      cv.setUint32(42, offset, true);
      cd.set(nameBytes, 46);

      localChunks.push(lh, compBytes);
      cdChunks.push(cd);
      offset += lh.byteLength + compBytes.byteLength;
    }

    const cdOffset = offset;
    const cdSize = cdChunks.reduce((acc, c) => acc + c.byteLength, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdOffset, true);

    const zip = new Uint8Array(cdOffset + cdSize + 22);
    let p = 0;
    for (const c of [...localChunks, ...cdChunks, eocd]) {
      zip.set(c, p);
      p += c.byteLength;
    }

    const meta = await extractEpubMetadata(zip);
    expect(meta.author).toBe("压缩作者");
    expect(meta.coverDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
  });
});

describe("WebDAV Atomic Sync Engine & Bidirectional State", () => {
  it("silently degrades when folio-ext-v1.json and /state/ return 404, then MKCOLs /state/ on first write", async () => {
    const bridge = createMockNativeBridge({
      initialWebDav: { username: "user@example.com", password: "secret" },
    });
    const b1 = await makeBookArtifacts({
      bookHash: BOOK_1,
      title: "思考，快与慢",
      author: "丹尼尔·卡尼曼",
      cardTitle: "系统一与系统二",
    });

    const manifest: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: BOOK_1,
          title: "思考，快与慢",
          bytes: b1.epubBytes.byteLength,
          epubRevision: b1.epubRevision,
          cardsRevision: b1.cardsRevision,
          epubFile: b1.epubFile,
          cardsFile: b1.cardsFile,
          cards: 1,
          chapters: 1,
        },
      ],
    };
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.epubFile}`, b1.epubBytes);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.cardsFile}`, b1.cardsJson);
    bridge.setWebDavFile(REMOTE_LIBRARY_MANIFEST_PATH, JSON.stringify(manifest));
    // Intentionally omit folio-ext-v1.json and /state/ directory!

    const service = createMobileCoreService({
      bridge,
      storage: createMemoryMobileStorage(),
      autoSyncIntervalMs: 0,
      localChangeDebounceMs: 5000,
    });
    await service.init();

    const st1 = await service.triggerSync("initial");
    expect(st1.phase).toBe("synced");
    expect(st1.error).toBeNull();
    expect(st1.warnings).toEqual([]);
    expect(st1.booksCount).toBe(1);

    const books = await service.listBooks();
    expect(books).toHaveLength(1);
    expect(books[0].hasEpub).toBe(true);

    // Lazy cover & author extraction from offline EPUB
    const meta = await service.ensureBookCoverAndAuthor(BOOK_1);
    expect(meta.author).toBe("丹尼尔·卡尼曼");
    expect(meta.coverDataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);

    // Mutate highlight locally -> next sync should MKCOL /AI阅读卡片/state/ and PUT state-<deviceId>.json
    const hl = await service.upsertHighlight(BOOK_1, {
      chapterId: "ch1",
      cfiRange: "epubcfi(/6/2!/4/2/1:0,/4/2/1:8)",
      quote: "第一段原文",
      color: "sage",
    });

    const st2 = await service.triggerSync("push-state");
    expect(st2.phase).toBe("synced");

    const statePaths = bridge
      .listWebDavPaths()
      .filter((p) => p.startsWith(`${REMOTE_STATE_DIR}/state-`));
    expect(statePaths).toHaveLength(1);
    const uploadedDoc = JSON.parse(String(bridge.getWebDavFile(statePaths[0]))) as MobileDeviceStateDocV1;
    expect(uploadedDoc.highlights[hl.id].color).toBe("sage");

    service.dispose();
  });

  it("rolls back atomically on SHA-256 verification failure and preserves existing offline books", async () => {
    const bridge = createMockNativeBridge({
      initialWebDav: { username: "user@example.com", password: "secret" },
    });
    const v1Book = await makeBookArtifacts({
      bookHash: BOOK_1,
      title: "旧版离线书",
      author: "作者甲",
      cardTitle: "旧版卡片",
    });
    const manifestV1: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: BOOK_1,
          title: "旧版离线书",
          bytes: v1Book.epubBytes.byteLength,
          epubRevision: v1Book.epubRevision,
          cardsRevision: v1Book.cardsRevision,
          epubFile: v1Book.epubFile,
          cardsFile: v1Book.cardsFile,
          cards: 1,
          chapters: 1,
        },
      ],
    };
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${v1Book.epubFile}`, v1Book.epubBytes);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${v1Book.cardsFile}`, v1Book.cardsJson);
    bridge.setWebDavFile(REMOTE_LIBRARY_MANIFEST_PATH, JSON.stringify(manifestV1));

    const storage = createMemoryMobileStorage();
    const service = createMobileCoreService({
      bridge,
      storage,
      autoSyncIntervalMs: 0,
    });
    await service.init();
    expect((await service.triggerSync()).phase).toBe("synced");

    // Prepare v2 update: Book 1 updated validly, Book 2 has corrupted EPUB bytes (wrong SHA-256)
    const v2Book1 = await makeBookArtifacts({
      bookHash: BOOK_1,
      title: "新版书一",
      author: "作者甲",
      cardTitle: "新版卡片一",
    });
    const v2Book2 = await makeBookArtifacts({
      bookHash: BOOK_2,
      title: "损坏书二",
      author: "作者乙",
      cardTitle: "卡片二",
    });
    const corruptedEpub = v2Book2.epubBytes.slice();
    corruptedEpub[0] ^= 0xff; // same byte length, broken SHA-256

    const manifestV2: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: BOOK_1,
          title: "新版书一",
          bytes: v2Book1.epubBytes.byteLength,
          epubRevision: v2Book1.epubRevision,
          cardsRevision: v2Book1.cardsRevision,
          epubFile: v2Book1.epubFile,
          cardsFile: v2Book1.cardsFile,
          cards: 1,
          chapters: 1,
        },
        {
          id: BOOK_2,
          title: "损坏书二",
          bytes: v2Book2.epubBytes.byteLength,
          epubRevision: v2Book2.epubRevision,
          cardsRevision: v2Book2.cardsRevision,
          epubFile: v2Book2.epubFile,
          cardsFile: v2Book2.cardsFile,
          cards: 1,
          chapters: 1,
        },
      ],
    };

    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${v2Book1.epubFile}`, v2Book1.epubBytes);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${v2Book1.cardsFile}`, v2Book1.cardsJson);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${v2Book2.epubFile}`, corruptedEpub);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${v2Book2.cardsFile}`, v2Book2.cardsJson);
    bridge.setWebDavFile(REMOTE_LIBRARY_MANIFEST_PATH, JSON.stringify(manifestV2));

    const failStatus = await service.triggerSync("v2-corrupt");
    expect(failStatus.phase).toBe("error");
    expect(failStatus.error).toContain("SHA-256");

    // Verify Book 1 stayed on v1 and Book 2 was NOT committed, staging cleaned up!
    const booksAfter = await service.listBooks();
    expect(booksAfter).toHaveLength(1);
    expect(booksAfter[0].title).toBe("旧版离线书");
    expect(booksAfter[0].cardsRevision).toBe(v1Book.cardsRevision);
    expect(await storage.getStagedBook(BOOK_1)).toBeNull();
    expect(await storage.getStagedBook(BOOK_2)).toBeNull();

    service.dispose();
  });

  it("merges remote desktop state & progress without echoing remote records back to mobile device files", async () => {
    const now = 1_750_000_000_000;
    const bridge = createMockNativeBridge({
      initialWebDav: { username: "user@example.com", password: "secret" },
    });
    const b1 = await makeBookArtifacts({
      bookHash: BOOK_1,
      title: "精读书籍",
      author: "测试作者",
      cardTitle: "卡片一",
    });

    const manifest: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: BOOK_1,
          title: "精读书籍",
          bytes: b1.epubBytes.byteLength,
          epubRevision: b1.epubRevision,
          cardsRevision: b1.cardsRevision,
          epubFile: b1.epubFile,
          cardsFile: b1.cardsFile,
          cards: 1,
          chapters: 1,
        },
      ],
    };
    const extManifest: FolioMobileExtManifestV1 = {
      version: 1,
      updatedAt: now - 10_000,
      books: [{ id: BOOK_1, author: "测试作者", groupName: "默认分组", completed: false, chatCount: 0 }],
    };

    const desktopState: MobileDeviceStateDocV1 = {
      version: 1,
      deviceId: "desktop-pc-01",
      highlights: {
        "hl-desk-1": {
          id: "hl-desk-1",
          bookHash: BOOK_1,
          chapterId: "ch1",
          cfiRange: "epubcfi(/6/2!/4/2/1:0,/4/2/1:6)",
          sourceId: "src_1",
          quote: "电脑高亮原句",
          color: "amber",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: now - 5000,
        },
      },
      bookMeta: {
        [BOOK_1]: {
          bookHash: BOOK_1,
          groupName: "精读",
          completed: true,
          updatedAt: now - 4000,
          eventId: "desk-meta-1",
        },
      },
      siyuanBindings: {},
    };
    const desktopProgress: ProgressDocument = {
      version: 1,
      positions: {
        [`${BOOK_1}:cards`]: {
          version: 1,
          bookHash: BOOK_1,
          kind: "cards",
          eventId: "desk-prog-1",
          updatedAt: now - 3000,
          offset: 0.65,
          chapterId: "ch1",
          anchor: "card-1",
        },
      },
    };

    bridge.createWebDavDir(REMOTE_STATE_DIR);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.epubFile}`, b1.epubBytes);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.cardsFile}`, b1.cardsJson);
    bridge.setWebDavFile(REMOTE_LIBRARY_MANIFEST_PATH, JSON.stringify(manifest));
    bridge.setWebDavFile(REMOTE_EXT_MANIFEST_PATH, JSON.stringify(extManifest));
    bridge.setWebDavFile(`${REMOTE_STATE_DIR}/state-desktop-pc-01.json`, JSON.stringify(desktopState));
    bridge.setWebDavFile(
      `${REMOTE_PROGRESS_DIR}/progress-desktop-pc-01.json`,
      JSON.stringify(desktopProgress),
    );

    const service = createMobileCoreService({
      bridge,
      storage: createMemoryMobileStorage(),
      autoSyncIntervalMs: 0,
      now: () => now,
    });
    await service.init();
    expect((await service.triggerSync()).phase).toBe("synced");

    const detail = await service.getBookDetail(BOOK_1);
    expect(detail?.book.groupName).toBe("精读");
    expect(detail?.book.completed).toBe(true);
    expect(detail?.cardProgress?.offset).toBe(0.65);
    expect(detail?.highlights.map((h) => h.id)).toEqual(["hl-desk-1"]);

    // Anti-echo verification: mobile MUST NOT create state-mobile-* or progress-mobile-* without local edits
    const mobileStateFiles = bridge
      .listWebDavPaths()
      .filter((p) => p.includes("state-mobile-"));
    const mobileProgressFiles = bridge
      .listWebDavPaths()
      .filter((p) => p.includes("progress-mobile-"));
    expect(mobileStateFiles).toEqual([]);
    expect(mobileProgressFiles).toEqual([]);

    // Now delete the remote highlight on mobile -> must emit tombstone in mobile's state file ONLY
    await service.deleteHighlight(BOOK_1, "hl-desk-1");
    expect(await service.listHighlights(BOOK_1)).toEqual([]);

    expect((await service.triggerSync()).phase).toBe("synced");
    const uploadedStatePath = bridge
      .listWebDavPaths()
      .find((p) => p.includes("state-mobile-"));
    expect(uploadedStatePath).toBeDefined();
    const uploadedDoc = JSON.parse(String(bridge.getWebDavFile(uploadedStatePath!))) as MobileDeviceStateDocV1;
    expect(uploadedDoc.highlights["hl-desk-1"].deleted).toBe(true);
    // Remote bookMeta was never edited on mobile -> MUST NOT be echoed!
    expect(uploadedDoc.bookMeta[BOOK_1]).toBeUndefined();

    service.dispose();
  });

  it("pauses auto-sync on 401/403 and resumes on app-resume/network-online after reconnect", async () => {
    const service = createMockMobileCoreService({ autoSyncIntervalMs: 0, localChangeDebounceMs: 20 });
    await service.init();

    // Inject 401 auth fault
    service.mockBridge.setWebDavFault(() => ({ status: 401, body: "Unauthorized" }));
    const errStatus = await service.triggerSync("manual");
    expect(errStatus.phase).toBe("error");
    expect(errStatus.connected).toBe(false);

    let callCount = 0;
    service.mockBridge.setWebDavFault(() => {
      callCount += 1;
      return null;
    });

    // While auth-paused, app-resume & network-online MUST NOT trigger requests
    service.mockBridge.emitEvent("app-resume", { timestamp: Date.now() });
    service.mockBridge.emitEvent("network-online", { timestamp: Date.now() });
    await new Promise((r) => setTimeout(r, 20));
    expect(callCount).toBe(0);

    // Reconnect clears auth pause and runs sync
    const reconnected = await service.connectWebDav("mock@folio.local", "new-pass");
    expect(reconnected.phase).toBe("synced");
    expect(callCount).toBeGreaterThan(0);

    service.dispose();
  });

  it("supports searchInBook, peekCitation, settings clamping, and test singleton override", async () => {
    const service = createMockMobileCoreService();
    await service.init();
    await service.triggerSync();

    const books = await service.listBooks();
    expect(books.length).toBe(1);
    const hash = books[0].id;

    const hits = await service.searchInBook(hash, "系统一");
    expect(hits.some((h) => h.kind === "summary")).toBe(true);
    expect(hits.some((h) => h.kind === "source")).toBe(true);

    const peek = await service.peekCitation(hash, "src_ch1_1", 1);
    expect(peek?.source.id).toBe("src_ch1_1");
    expect(peek?.surrounding.map((s) => s.id)).toEqual(["src_ch1_1", "src_ch1_2"]);

    const updated = await service.updateSettings({
      fontSize: 99,
      citationFontSize: 99,
      lineHeight: 0.5,
    });
    expect(updated.fontSize).toBe(26);
    expect(updated.citationFontSize).toBe(24);
    expect(updated.lineHeight).toBe(1.4);

    const updatedMin = await service.updateSettings({ citationFontSize: 8 });
    expect(updatedMin.citationFontSize).toBe(13);

    setMobileCoreServiceForTest(service);
    expect(getMobileCoreService()).toBe(service);

    service.dispose();
  });
});

describe("Mobile Auto Sync Scheduling", () => {
  it("runs a background sync right after cold start when connected and the interval is enabled", async () => {
    const bridge = createMockNativeBridge({
      seedSampleBooks: true,
      initialWebDav: { username: "user@example.com", password: "secret" },
    });
    await bridge.seedSampleLibrary();

    const service = createMobileCoreService({
      bridge,
      storage: createMemoryMobileStorage(),
    });

    await service.init();
    const status = await waitForSyncPhase(service, "synced");

    expect(status.connected).toBe(true);
    expect(status.lastSyncAt).not.toBeNull();
    expect(status.booksCount).toBe(1);
    expect((await service.listBooks()).length).toBe(1);

    service.dispose();
  });

  it("blocks resume, visibility and local-change auto sync when disabled while manual sync still works", async () => {
    const fakeDocument = installFakeDocument("visible");
    try {
      const service = createMockMobileCoreService({
        autoSyncIntervalMs: 0,
        localChangeDebounceMs: 20,
      });
      await service.init();
      expect((await service.triggerSync("manual")).phase).toBe("synced");

      const books = await service.listBooks();
      expect(books.length).toBeGreaterThan(0);
      const hash = books[0].id;

      const disabled = await service.updateSettings({ autoSyncEnabled: false });
      expect(disabled.autoSyncEnabled).toBe(false);

      let webdavCalls = 0;
      service.mockBridge.setWebDavFault(() => {
        webdavCalls += 1;
        return null;
      });

      service.mockBridge.emitEvent("app-resume", { timestamp: Date.now() });
      fakeDocument.setVisibility("hidden");
      fakeDocument.dispatchVisibilityChange();
      fakeDocument.setVisibility("visible");
      fakeDocument.dispatchVisibilityChange();
      await service.saveCardProgress(hash, {
        chapterId: "ch1",
        anchor: "card-1",
        offset: 0.42,
      });
      await service.upsertHighlight(hash, {
        chapterId: "ch1",
        cfiRange: "epubcfi(/6/2!/4/2/1:0,/4/2/1:8)",
        quote: "第一段原文",
        color: "sage",
      });
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(webdavCalls).toBe(0);
      expect(service.getSyncStatus().phase).toBe("synced");

      const manual = await service.triggerSync("manual");
      expect(webdavCalls).toBeGreaterThan(0);
      expect(manual.phase).toBe("synced");

      service.dispose();
      expect(fakeDocument.listenerCount()).toBe(0);
    } finally {
      fakeDocument.restore();
    }
  });

  it("restores auto sync after re-enabling, applies the new interval, and clamps it to 1..60 minutes", async () => {
    const bridge = createMockNativeBridge({
      seedSampleBooks: true,
      initialWebDav: { username: "user@example.com", password: "secret" },
    });
    await bridge.seedSampleLibrary();
    let nowMs = Date.now();

    const service = createMobileCoreService({
      bridge,
      storage: createMemoryMobileStorage(),
      localChangeDebounceMs: 20,
      now: () => nowMs,
    });

    await service.init();
    await waitForSyncPhase(service, "synced");

    const defaults = await service.getSettings();
    expect(defaults.autoSyncEnabled).toBe(true);
    expect(defaults.autoSyncIntervalMinutes).toBe(5);

    await service.updateSettings({ autoSyncEnabled: false });

    let webdavCalls = 0;
    bridge.setWebDavFault(() => {
      webdavCalls += 1;
      return null;
    });

    // Re-enabling inside the resume cooldown must not fire an immediate request.
    nowMs += 5_000;
    const reenabled = await service.updateSettings({
      autoSyncEnabled: true,
      autoSyncIntervalMinutes: 10,
    });
    expect(reenabled.autoSyncEnabled).toBe(true);
    expect(reenabled.autoSyncIntervalMinutes).toBe(10);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(webdavCalls).toBe(0);

    // Past the cooldown, flipping back on resumes automatic syncing.
    await service.updateSettings({ autoSyncEnabled: false });
    nowMs += 20_000;
    const sawSyncing = new Promise<void>((resolve) => {
      const unsubscribe = service.subscribeSyncStatus((next) => {
        if (next.phase === "syncing") {
          unsubscribe();
          resolve();
        }
      });
    });
    await service.updateSettings({ autoSyncEnabled: true, autoSyncIntervalMinutes: 10 });
    await sawSyncing;
    const resumed = await waitForSyncPhase(service, "synced");
    expect(resumed.phase).toBe("synced");
    expect(webdavCalls).toBeGreaterThan(0);

    const maxClamped = await service.updateSettings({ autoSyncIntervalMinutes: 999 });
    expect(maxClamped.autoSyncIntervalMinutes).toBe(60);
    const minClamped = await service.updateSettings({ autoSyncIntervalMinutes: 0 });
    expect(minClamped.autoSyncIntervalMinutes).toBe(1);
    const rounded = await service.updateSettings({ autoSyncIntervalMinutes: 7.6 });
    expect(rounded.autoSyncIntervalMinutes).toBe(8);

    service.dispose();
  });

  it("throttles app-resume and visibilitychange syncs within the resume cooldown", async () => {
    let nowMs = Date.now();
    const fakeDocument = installFakeDocument("visible");
    try {
      const service = createMockMobileCoreService({
        autoSyncIntervalMs: 0,
        localChangeDebounceMs: 20,
        now: () => nowMs,
      });
      await service.init();

      const first = await service.triggerSync("manual");
      expect(first.phase).toBe("synced");
      expect(first.lastSyncAt).toBe(nowMs);

      let webdavCalls = 0;
      service.mockBridge.setWebDavFault(() => {
        webdavCalls += 1;
        return null;
      });

      nowMs += 5_000;
      service.mockBridge.emitEvent("app-resume", { timestamp: nowMs });
      fakeDocument.dispatchVisibilityChange();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(webdavCalls).toBe(0);

      nowMs += 20_000;
      const sawSyncing = new Promise<void>((resolve) => {
        const unsubscribe = service.subscribeSyncStatus((next) => {
          if (next.phase === "syncing") {
            unsubscribe();
            resolve();
          }
        });
      });
      service.mockBridge.emitEvent("app-resume", { timestamp: nowMs });
      await sawSyncing;
      const resumed = await waitForSyncPhase(service, "synced");
      expect(resumed.lastSyncAt).toBe(nowMs);
      expect(webdavCalls).toBeGreaterThan(0);

      service.dispose();
      expect(fakeDocument.listenerCount()).toBe(0);
    } finally {
      fakeDocument.restore();
    }
  });
});

describe("WebView Native Bridge Client", () => {
  it("handles FolioNativeReply success, error, timeout, and event dispatch", async () => {
    const fakeCalls: Array<{ requestId: string; action: string; payloadJson: string }> = [];
    const fakeWindow = {
      FolioNative: {
        call(requestId: string, action: string, payloadJson: string) {
          fakeCalls.push({ requestId, action, payloadJson });
        },
      },
      __folioNativeReply: undefined as ((id: string, json: string) => void) | undefined,
      __folioNativeEvent: undefined as ((name: string, json: string) => void) | undefined,
    };
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = fakeWindow;

    try {
      const bridge = createWebViewNativeBridge({ defaultTimeoutMs: 60 });

      // Success reply
      const p1 = bridge.call("getDeviceInfo", {});
      expect(fakeCalls).toHaveLength(1);
      fakeWindow.__folioNativeReply?.(
        fakeCalls[0].requestId,
        JSON.stringify({
          ok: true,
          data: {
            appVersion: "1.0.0",
            versionCode: 10,
            androidSdk: 35,
            webViewVersion: "135",
            deviceModel: "Android Phone",
          },
        }),
      );
      const info = await p1;
      expect(info.deviceModel).toBe("Android Phone");

      // Error reply
      const p2 = bridge.call("copyText", { text: "abc" });
      fakeWindow.__folioNativeReply?.(
        fakeCalls[1].requestId,
        JSON.stringify({ ok: false, error: "剪贴板受限", code: "DENIED" }),
      );
      await expect(p2).rejects.toThrow("剪贴板受限");

      // Timeout protection
      const p3 = bridge.call("siyuanOpenApp", {}, 25);
      await expect(p3).rejects.toThrow("超时");

      // Event subscription
      const received: number[] = [];
      const unsub = bridge.subscribe("app-resume", (payload) => received.push(payload.timestamp));
      fakeWindow.__folioNativeEvent?.("app-resume", JSON.stringify({ timestamp: 12345 }));
      unsub();
      fakeWindow.__folioNativeEvent?.("app-resume", JSON.stringify({ timestamp: 67890 }));
      expect(received).toEqual([12345]);

      bridge.dispose?.();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});

describe("S3 Sync, ETag Skip & Resumable Verified Download Cache", () => {
  it("connects via S3, skips unchanged files via ETag/304 on idle polls, and pulls only changed peer files", async () => {
    const now = 1_760_000_000_000;
    const bridge = createMockNativeBridge();
    const b1 = await makeBookArtifacts({
      bookHash: BOOK_1,
      title: "原则",
      author: "瑞·达利欧",
      cardTitle: "五步流程",
    });

    const manifest: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: BOOK_1,
          title: "原则",
          bytes: b1.epubBytes.byteLength,
          epubRevision: b1.epubRevision,
          cardsRevision: b1.cardsRevision,
          epubFile: b1.epubFile,
          cardsFile: b1.cardsFile,
          cards: 1,
          chapters: 1,
        },
      ],
    };
    const extManifest: FolioMobileExtManifestV1 = {
      version: 1,
      updatedAt: now - 10_000,
      books: [{ id: BOOK_1, author: "瑞·达利欧", groupName: "管理", completed: false, chatCount: 0 }],
    };
    const desktopProgressV1: ProgressDocument = {
      version: 1,
      positions: {
        [`${BOOK_1}:cards`]: {
          version: 1,
          bookHash: BOOK_1,
          kind: "cards",
          eventId: "desk-p1",
          updatedAt: now - 5_000,
          offset: 0.35,
          chapterId: "ch1",
          anchor: "card-1",
        },
      },
    };
    const desktopStateV1: MobileDeviceStateDocV1 = {
      version: 1,
      deviceId: "desktop-pc-01",
      highlights: {},
      bookMeta: {
        [BOOK_1]: {
          bookHash: BOOK_1,
          groupName: "管理",
          completed: false,
          updatedAt: now - 5_000,
          eventId: "desk-m1",
        },
      },
      siyuanBindings: {},
    };

    bridge.createWebDavDir(REMOTE_STATE_DIR);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.epubFile}`, b1.epubBytes);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.cardsFile}`, b1.cardsJson);
    bridge.setWebDavFile(REMOTE_LIBRARY_MANIFEST_PATH, JSON.stringify(manifest));
    bridge.setWebDavFile(REMOTE_EXT_MANIFEST_PATH, JSON.stringify(extManifest));
    bridge.setWebDavFile(
      `${REMOTE_PROGRESS_DIR}/progress-desktop-pc-01.json`,
      JSON.stringify(desktopProgressV1),
    );
    bridge.setWebDavFile(
      `${REMOTE_STATE_DIR}/state-desktop-pc-01.json`,
      JSON.stringify(desktopStateV1),
    );

    const service = createMobileCoreService({
      bridge,
      storage: createMemoryMobileStorage(),
      autoSyncIntervalMs: 0,
      now: () => now,
    });
    await service.init();

    // 1. Connect via Qiniu S3
    const st1 = await service.connectS3({
      endpoint: "https://s3.cn-east-1.qiniucs.com",
      region: "cn-east-1",
      bucket: "folio-qiniu-books",
      prefix: "folio-sync",
      accessKeyId: "AK_QINIU_DEMO",
      secretAccessKey: "SK_QINIU_DEMO",
    });
    expect(st1.phase).toBe("synced");
    expect(st1.provider).toBe("s3");
    expect(st1.s3Bucket).toBe("folio-qiniu-books");
    expect(st1.booksCount).toBe(1);

    // 2. Round 2 idle sync: track all GET requests and headers
    const idleGets: Array<{ path: string; hasIfNoneMatch: boolean }> = [];
    bridge.setWebDavFault((req) => {
      if (req.method === "GET") {
        idleGets.push({
          path: req.path,
          hasIfNoneMatch: Boolean(req.headers?.["If-None-Match"]),
        });
      }
      return null;
    });

    const st2 = await service.triggerSync("idle-poll");
    expect(st2.phase).toBe("synced");
    // Only conditional manifest checks (with If-None-Match -> 304); ZERO GETs for unchanged peer progress/state/epub/cards!
    expect(idleGets.every((g) => g.hasIfNoneMatch)).toBe(true);
    expect(idleGets.some((g) => g.path.includes("progress-desktop-pc-01"))).toBe(false);
    expect(idleGets.some((g) => g.path.includes("state-desktop-pc-01"))).toBe(false);
    expect(idleGets.some((g) => g.path.endsWith(".epub"))).toBe(false);

    // 3. Desktop updates progress -> Round 3 fetches ONLY the changed progress file
    const desktopProgressV2: ProgressDocument = {
      version: 1,
      positions: {
        [`${BOOK_1}:cards`]: {
          version: 1,
          bookHash: BOOK_1,
          kind: "cards",
          eventId: "desk-p2",
          updatedAt: now - 1_000,
          offset: 0.88,
          chapterId: "ch1",
          anchor: "card-1",
        },
      },
    };
    bridge.setWebDavFile(
      `${REMOTE_PROGRESS_DIR}/progress-desktop-pc-01.json`,
      JSON.stringify(desktopProgressV2),
    );
    const round3Gets: string[] = [];
    bridge.setWebDavFault((req) => {
      if (req.method === "GET") round3Gets.push(req.path);
      return null;
    });

    const st3 = await service.triggerSync("after-desktop-progress");
    expect(st3.phase).toBe("synced");
    expect(round3Gets.some((p) => p.includes("progress-desktop-pc-01"))).toBe(true);
    expect(round3Gets.some((p) => p.includes("state-desktop-pc-01"))).toBe(false);
    const detail = await service.getBookDetail(BOOK_1);
    expect(detail?.cardProgress?.offset).toBe(0.88);

    service.dispose();
  });

  it("reuses verified downloadCache across interrupted multi-book syncs without re-downloading finished books", async () => {
    const bridge = createMockNativeBridge({
      initialWebDav: { username: "user@example.com", password: "secret" },
    });
    const b1 = await makeBookArtifacts({
      bookHash: BOOK_1,
      title: "书一",
      author: "作者一",
      cardTitle: "卡片一",
    });
    const b2 = await makeBookArtifacts({
      bookHash: BOOK_2,
      title: "书二",
      author: "作者二",
      cardTitle: "卡片二",
    });

    const manifest: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: BOOK_1,
          title: "书一",
          bytes: b1.epubBytes.byteLength,
          epubRevision: b1.epubRevision,
          cardsRevision: b1.cardsRevision,
          epubFile: b1.epubFile,
          cardsFile: b1.cardsFile,
          cards: 1,
          chapters: 1,
        },
        {
          id: BOOK_2,
          title: "书二",
          bytes: b2.epubBytes.byteLength,
          epubRevision: b2.epubRevision,
          cardsRevision: b2.cardsRevision,
          epubFile: b2.epubFile,
          cardsFile: b2.cardsFile,
          cards: 1,
          chapters: 1,
        },
      ],
    };
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.epubFile}`, b1.epubBytes);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b1.cardsFile}`, b1.cardsJson);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b2.epubFile}`, b2.epubBytes);
    bridge.setWebDavFile(`${REMOTE_ROOT_DIR}/${b2.cardsFile}`, b2.cardsJson);
    bridge.setWebDavFile(REMOTE_LIBRARY_MANIFEST_PATH, JSON.stringify(manifest));

    const storage = createMemoryMobileStorage();
    const service = createMobileCoreService({
      bridge,
      storage,
      autoSyncIntervalMs: 0,
    });
    await service.init();

    // Round 1: inject transient network failure on Book 2's EPUB after Book 1 finishes downloading
    let failBook2 = true;
    const epubGetCounts = new Map<string, number>();
    bridge.setWebDavFault((req) => {
      if (req.method === "GET" && req.path.endsWith(".epub")) {
        epubGetCounts.set(req.path, (epubGetCounts.get(req.path) ?? 0) + 1);
      }
      if (failBook2 && req.method === "GET" && req.path.endsWith(b2.epubFile)) {
        return { status: 503, body: "Transient network drop" };
      }
      return null;
    });

    const failed = await service.triggerSync("interrupted-batch");
    expect(failed.phase).toBe("error");
    expect(await storage.getStagedBook(BOOK_1)).toBeNull();
    // Book 1 was verified and preserved in downloadCache
    expect(await storage.getCachedDownload(b1.epubFile)).not.toBeNull();
    expect(epubGetCounts.get(`${REMOTE_ROOT_DIR}/${b1.epubFile}`)).toBe(1);

    // Round 2: network recovers -> Book 1 MUST NOT be re-downloaded; only Book 2 downloads!
    failBook2 = false;
    const recovered = await service.triggerSync("retry-batch");
    expect(recovered.phase).toBe("synced");
    expect(recovered.booksCount).toBe(2);
    expect(epubGetCounts.get(`${REMOTE_ROOT_DIR}/${b1.epubFile}`)).toBe(1);
    expect(epubGetCounts.get(`${REMOTE_ROOT_DIR}/${b2.epubFile}`)).toBe(2);
    // Once committed atomically, downloadCache is purged so no duplicate storage remains
    expect(await storage.getCachedDownload(b1.epubFile)).toBeNull();
    expect(await storage.getCachedDownload(b2.epubFile)).toBeNull();

    service.dispose();
  });
});
