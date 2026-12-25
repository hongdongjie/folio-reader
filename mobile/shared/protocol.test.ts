import { describe, expect, it } from "vitest";
import {
  MAX_CARDS_BYTES,
  MAX_DESKTOP_CHATS_BYTES,
  MAX_EPUB_BYTES,
  MAX_FUTURE_CLOCK_SKEW_MS,
  MAX_STATE_DOC_BYTES,
  type DesktopChatsSnapshotV1,
  type FolioMobileExtManifestV1,
  type LibraryManifestV2,
  type MobileDeviceStateDocV1,
  type MobileSnapshotV1,
  type ProgressDocument,
  type ProgressPosition,
  type SharedBookMetaRecord,
  type SharedHighlightRecord,
  type SharedSiYuanBindingRecord,
} from "./contracts";
import {
  PROGRESS_FILENAME_PATTERN,
  STATE_FILENAME_PATTERN,
  createEmptyStateDoc,
  createMobileDeviceId,
  filterAntiEchoStateDoc,
  mergeProgressDocuments,
  mergeStateDocuments,
  parseWebDavPropfindNames,
  validateDesktopChatsSnapshotV1,
  validateExtManifestV1,
  validateLibraryManifestV2,
  validateMobileSnapshotV1,
  validateProgressPosition,
  validateStateDoc,
} from "./protocol";

const BOOK_A = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const BOOK_B = "0f9e8d7c6b5a4938271605f4e3d2c1b0";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const NOW_MS = 1_750_000_000_000;

describe("mobile/shared/protocol — Manifest & Snapshot Validators", () => {
  it("validates valid LibraryManifestV2 and rejects tampered or oversized entries", () => {
    const valid: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: BOOK_A,
          title: "思考，快与慢",
          bytes: 1024,
          epubRevision: SHA_A,
          cardsRevision: SHA_B,
          epubFile: `book-${BOOK_A}-${SHA_A}.epub`,
          cardsFile: `cards-${BOOK_A}-${SHA_B}.json`,
          cards: 12,
          chapters: 3,
        },
      ],
    };
    expect(validateLibraryManifestV2(valid)).toEqual(valid);

    // Wrong version
    expect(() => validateLibraryManifestV2({ version: 1, books: [] })).toThrow();
    // Duplicate book id
    expect(() =>
      validateLibraryManifestV2({ version: 2, books: [valid.books[0], valid.books[0]] }),
    ).toThrow();
    // Mismatched epubFile
    expect(() =>
      validateLibraryManifestV2({
        version: 2,
        books: [{ ...valid.books[0], epubFile: "wrong.epub" }],
      }),
    ).toThrow();
    // Exceeds 150MB limit
    expect(() =>
      validateLibraryManifestV2({
        version: 2,
        books: [{ ...valid.books[0], bytes: MAX_EPUB_BYTES + 1 }],
      }),
    ).toThrow();
  });

  it("validates FolioMobileExtManifestV1 with optional desktop chats and clock skew check", () => {
    const valid: FolioMobileExtManifestV1 = {
      version: 1,
      updatedAt: NOW_MS - 1000,
      books: [
        {
          id: BOOK_A,
          author: "丹尼尔·卡尼曼",
          groupName: "精读",
          completed: false,
          desktopChatsRevision: SHA_C,
          desktopChatsFile: `desktop-chats-${BOOK_A}-${SHA_C}.json`,
          chatCount: 2,
        },
        {
          id: BOOK_B,
          author: "",
          groupName: "",
          completed: true,
          chatCount: 0,
        },
      ],
    };
    expect(validateExtManifestV1(valid, NOW_MS)).toEqual(valid);

    // Future clock skew >= nowMs + 300_000 rejected
    expect(() =>
      validateExtManifestV1({ ...valid, updatedAt: NOW_MS + MAX_FUTURE_CLOCK_SKEW_MS }, NOW_MS),
    ).toThrow();

    // Missing desktopChatsFile while revision is present
    expect(() =>
      validateExtManifestV1(
        {
          ...valid,
          books: [{ ...valid.books[0], desktopChatsFile: undefined }],
        },
        NOW_MS,
      ),
    ).toThrow();
  });

  it("validates MobileSnapshotV1 and enforces book hash and 16MB size guardrail", () => {
    const snap: MobileSnapshotV1 = {
      version: 1,
      book: { key: "bk-1", hash: BOOK_A, title: "示例书", format: "EPUB" },
      directory: [{ id: "ch1", title: "第一章", chapterIndex: 0 }],
      chapters: [
        {
          id: "ch1",
          title: "第一章",
          items: [
            {
              id: "item-1",
              title: "核心观点",
              body: "正文内容。",
              level: 5,
              topicLabel: "主题A",
              sourceIds: ["src_1"],
              citations: [{ after: "正文内容。", sourceIds: ["src_1"] }],
            },
          ],
        },
      ],
      sources: [
        {
          id: "src_1",
          bookHash: BOOK_A,
          spineHref: "ch1.xhtml",
          chapterIndex: 0,
          chapterTitle: "第一章",
          blockIndex: 0,
          sentenceIndex: 0,
          occurrence: 0,
          xpath: "/html/body/p[1]",
          textQuote: "原文句。",
        },
      ],
    };

    expect(validateMobileSnapshotV1(snap, BOOK_A, 1024)).toEqual(snap);
    expect(() => validateMobileSnapshotV1(snap, BOOK_B, 1024)).toThrow();
    expect(() => validateMobileSnapshotV1(snap, BOOK_A, MAX_CARDS_BYTES + 1)).toThrow();
  });

  it("validates DesktopChatsSnapshotV1 including read-only book scope and 8MB guardrail", () => {
    const chats: DesktopChatsSnapshotV1 = {
      version: 1,
      bookHash: BOOK_A,
      sessions: [
        {
          id: "sess-book",
          scope: "book",
          title: "全书脉络回顾",
          chapterId: null,
          cardItemId: null,
          selectionQuote: null,
          provider: "antigravity",
          modelId: "gemini-3-pro",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:10:00Z",
          messages: [
            {
              id: "m1",
              role: "user",
              content: "总结全书主线",
              sourceIds: [],
              externalSources: [],
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
        },
      ],
    };
    expect(validateDesktopChatsSnapshotV1(chats, BOOK_A, 2048)).toEqual(chats);
    expect(() => validateDesktopChatsSnapshotV1(chats, BOOK_A, MAX_DESKTOP_CHATS_BYTES + 1)).toThrow();
    expect(() => validateDesktopChatsSnapshotV1(chats, BOOK_B)).toThrow();
  });
});

describe("mobile/shared/protocol — Progress Validation & Merge (1:1 Rust parity)", () => {
  it("validates cards/original progress positions and rejects future skew or invalid offsets", () => {
    const cardsPos: ProgressPosition = {
      version: 1,
      bookHash: BOOK_A,
      kind: "cards",
      eventId: "evt-1",
      updatedAt: NOW_MS - 1000,
      offset: 0.4,
      chapterId: "ch1",
      anchor: "card-2",
    };
    const origPos: ProgressPosition = {
      version: 1,
      bookHash: BOOK_A,
      kind: "original",
      eventId: "evt-2",
      updatedAt: NOW_MS - 500,
      offset: 0.25,
      chapterIndex: 2,
      text: "定位摘录",
      blockIndex: 5,
    };

    expect(validateProgressPosition(cardsPos, NOW_MS)).toBe(true);
    expect(validateProgressPosition(origPos, NOW_MS)).toBe(true);
    expect(
      validateProgressPosition({ ...cardsPos, updatedAt: NOW_MS + MAX_FUTURE_CLOCK_SKEW_MS }, NOW_MS),
    ).toBe(false);
    expect(validateProgressPosition({ ...cardsPos, updatedAt: 0 }, NOW_MS)).toBe(false);
    expect(validateProgressPosition({ ...cardsPos, offset: 1.2 }, NOW_MS)).toBe(false);
    expect(validateProgressPosition({ ...origPos, text: "字".repeat(2001) }, NOW_MS)).toBe(false);
  });

  it("merges progress documents with LWW timestamp and eventId >= tie-breaker", () => {
    const doc1: ProgressDocument = {
      version: 1,
      positions: {
        [`${BOOK_A}:cards`]: {
          version: 1,
          bookHash: BOOK_A,
          kind: "cards",
          eventId: "evt-a",
          updatedAt: NOW_MS - 10_000,
          offset: 0.3,
          chapterId: "ch1",
          anchor: "card-1",
        },
      },
    };
    const doc2: ProgressDocument = {
      version: 1,
      positions: {
        [`${BOOK_A}:cards`]: {
          version: 1,
          bookHash: BOOK_A,
          kind: "cards",
          eventId: "evt-z",
          updatedAt: NOW_MS - 10_000,
          offset: 0.7,
          chapterId: "ch2",
          anchor: "card-5",
        },
      },
    };

    const merged12 = mergeProgressDocuments([doc1, doc2], NOW_MS);
    const merged21 = mergeProgressDocuments([doc2, doc1], NOW_MS);
    expect(merged12.positions[`${BOOK_A}:cards`].eventId).toBe("evt-z");
    expect(merged21.positions[`${BOOK_A}:cards`].eventId).toBe("evt-z");
  });
});

describe("mobile/shared/protocol — State Validation, LWW Merge & Anti-Echo", () => {
  const makeHighlight = (overrides: Partial<SharedHighlightRecord>): SharedHighlightRecord => ({
    id: "hl-1",
    bookHash: BOOK_A,
    chapterId: "ch1",
    cfiRange: "epubcfi(/6/2!/4/2/1:0,/4/2/1:10)",
    sourceId: "src_1",
    quote: "原句摘录",
    color: "amber",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: NOW_MS - 5000,
    ...overrides,
  });

  const makeMeta = (overrides: Partial<SharedBookMetaRecord>): SharedBookMetaRecord => ({
    bookHash: BOOK_A,
    groupName: "精读",
    completed: false,
    updatedAt: NOW_MS - 5000,
    eventId: "meta-a",
    ...overrides,
  });

  const makeSiYuan = (
    overrides: Partial<SharedSiYuanBindingRecord>,
  ): SharedSiYuanBindingRecord => ({
    bookHash: BOOK_A,
    binding: {
      avID: "20250101000000-av00001",
      avBlockID: "20250101000000-bl00001",
      avName: "《书A》",
      box: "nb-1",
      hpath: "/《书A》",
      rootId: "doc-a",
    },
    topicMemory: { 主题1: "doc-1" },
    updatedAt: NOW_MS - 5000,
    eventId: "sy-a",
    ...overrides,
  });

  it("enforces highlight color, bookHash, clock skew, and 4MB limit in validateStateDoc", () => {
    const deviceId = createMobileDeviceId();
    const doc: MobileDeviceStateDocV1 = {
      version: 1,
      deviceId,
      highlights: { "hl-1": makeHighlight({}) },
      bookMeta: { [BOOK_A]: makeMeta({}) },
      siyuanBindings: { [BOOK_A]: makeSiYuan({}) },
    };

    expect(validateStateDoc(doc, NOW_MS)).toEqual(doc);

    // Invalid highlight color
    expect(() =>
      validateStateDoc(
        {
          ...doc,
          highlights: { "hl-1": makeHighlight({ color: "red" as "amber" }) },
        },
        NOW_MS,
      ),
    ).toThrow();

    // Future clock skew
    expect(() =>
      validateStateDoc(
        {
          ...doc,
          bookMeta: { [BOOK_A]: makeMeta({ updatedAt: NOW_MS + MAX_FUTURE_CLOCK_SKEW_MS }) },
        },
        NOW_MS,
      ),
    ).toThrow();

    // Exceeds 4MB size limit
    expect(() => validateStateDoc(doc, NOW_MS, MAX_STATE_DOC_BYTES + 1)).toThrow();
  });

  it("resolves highlight LWW with same-timestamp tombstone `deleted: true` winning", () => {
    const ts = NOW_MS - 2000;
    const activeDoc: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("desktop-1"),
      highlights: {
        "hl-1": makeHighlight({ id: "hl-1", color: "sky", updatedAt: ts, deleted: false }),
      },
    };
    const deletedDoc: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("mobile-1"),
      highlights: {
        "hl-1": makeHighlight({ id: "hl-1", color: "amber", updatedAt: ts, deleted: true }),
      },
    };

    const m1 = mergeStateDocuments([activeDoc, deletedDoc], NOW_MS);
    const m2 = mergeStateDocuments([deletedDoc, activeDoc], NOW_MS);
    expect(m1.highlights["hl-1"].deleted).toBe(true);
    expect(m2.highlights["hl-1"].deleted).toBe(true);

    // Strictly newer edit can supersede an older tombstone
    const newerDoc: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("mobile-2"),
      highlights: {
        "hl-1": makeHighlight({ id: "hl-1", color: "sage", updatedAt: ts + 1, deleted: false }),
      },
    };
    const m3 = mergeStateDocuments([deletedDoc, newerDoc], NOW_MS);
    expect(m3.highlights["hl-1"].deleted).toBe(false);
    expect(m3.highlights["hl-1"].color).toBe("sage");
  });

  it("resolves bookMeta LWW with same-timestamp eventId >= tie-breaker", () => {
    const ts = NOW_MS - 3000;
    const d1: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("desktop-1"),
      bookMeta: {
        [BOOK_A]: makeMeta({ groupName: "小说", completed: false, updatedAt: ts, eventId: "e-01" }),
      },
    };
    const d2: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("mobile-1"),
      bookMeta: {
        [BOOK_A]: makeMeta({ groupName: "精读", completed: true, updatedAt: ts, eventId: "e-99" }),
      },
    };

    const mergedA = mergeStateDocuments([d1, d2], NOW_MS);
    const mergedB = mergeStateDocuments([d2, d1], NOW_MS);
    expect(mergedA.bookMeta[BOOK_A]).toMatchObject({ groupName: "精读", completed: true, eventId: "e-99" });
    expect(mergedB.bookMeta[BOOK_A]).toEqual(mergedA.bookMeta[BOOK_A]);
  });

  it("merges siyuanBindings via binding LWW + key-level topicMemory union", () => {
    const d1: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("desktop-1"),
      siyuanBindings: {
        [BOOK_A]: makeSiYuan({
          binding: {
            avID: "av-old",
            avBlockID: "blk-old",
            avName: "《旧库》",
            box: "nb-1",
            hpath: "/《旧库》",
          },
          topicMemory: { 主题A: "doc-a-old", 主题B: "doc-b-only" },
          updatedAt: NOW_MS - 8000,
          eventId: "sy-1",
        }),
      },
    };
    const d2: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("mobile-1"),
      siyuanBindings: {
        [BOOK_A]: makeSiYuan({
          binding: {
            avID: "av-new",
            avBlockID: "blk-new",
            avName: "《新库》",
            box: "nb-2",
            hpath: "/《新库》",
          },
          topicMemory: { 主题A: "doc-a-new", 主题C: "doc-c-only" },
          updatedAt: NOW_MS - 4000,
          eventId: "sy-2",
        }),
      },
    };

    const merged12 = mergeStateDocuments([d1, d2], NOW_MS);
    const merged21 = mergeStateDocuments([d2, d1], NOW_MS);

    expect(merged12.siyuanBindings[BOOK_A].binding?.avID).toBe("av-new");
    expect(merged12.siyuanBindings[BOOK_A].topicMemory).toEqual({
      主题A: "doc-a-new",
      主题B: "doc-b-only",
      主题C: "doc-c-only",
    });
    expect(merged21.siyuanBindings[BOOK_A]).toEqual(merged12.siyuanBindings[BOOK_A]);
  });

  it("filters unmodified remote duplicates for anti-echo", () => {
    const remote = mergeStateDocuments(
      [
        {
          ...createEmptyStateDoc("desktop-1"),
          highlights: { "hl-remote": makeHighlight({ id: "hl-remote" }) },
          bookMeta: { [BOOK_A]: makeMeta({ groupName: "精读" }) },
        },
      ],
      NOW_MS,
    );

    const ownWithEcho: MobileDeviceStateDocV1 = {
      ...createEmptyStateDoc("mobile-1"),
      highlights: {
        "hl-remote": makeHighlight({ id: "hl-remote" }), // unmodified echo
        "hl-local": makeHighlight({ id: "hl-local", color: "sage", updatedAt: NOW_MS - 1000 }),
      },
      bookMeta: {
        [BOOK_A]: makeMeta({ groupName: "精读" }), // unmodified echo
      },
      siyuanBindings: {},
    };

    const filtered = filterAntiEchoStateDoc(ownWithEcho, remote, NOW_MS);
    expect(Object.keys(filtered.highlights)).toEqual(["hl-local"]);
    expect(Object.keys(filtered.bookMeta)).toEqual([]);
  });

  it("parses WebDAV PROPFIND multistatus XML for progress and state files", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/state-desktop_1.json</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/state-mobile-abc123.json</D:href></D:response>
        <D:response><D:href>/dav/AI%E9%98%85%E8%AF%BB%E5%8D%A1%E7%89%87/state/invalid.txt</D:href></D:response>
      </D:multistatus>`;
    expect(parseWebDavPropfindNames(xml, STATE_FILENAME_PATTERN)).toEqual([
      "state-desktop_1.json",
      "state-mobile-abc123.json",
    ]);

    const progXml = `<d:multistatus><d:response><d:href>/AI/progress/progress-mobile-01.json</d:href></d:response></d:multistatus>`;
    expect(parseWebDavPropfindNames(progXml, PROGRESS_FILENAME_PATTERN)).toEqual([
      "progress-mobile-01.json",
    ]);
  });
});
