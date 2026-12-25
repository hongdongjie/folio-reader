import { describe, expect, it } from "vitest";
import type {
  MobileSnapshotV1,
  NativeSiYuanResponse,
  SharedSiYuanBindingRecord,
} from "../../../shared/contracts";
import { createMemoryMobileStorage } from "./db";
import { buildMinimalEpubBytes, extractEpubAsset, stripFolioEpubImagesForPlainCopy } from "./epubMeta";
import { createMobileCoreService } from "./index";
import { createMockNativeBridge } from "./nativeBridge";
import {
  createMobileSiYuanEngine,
  extractDistinctiveBodySnippet,
  extractInsertedBlockId,
  extractTopicAndTitle,
  formatSummaryBody,
  ialContainsAvId,
  matchBookDatabase,
  normalizeBookTitle,
  splitSiYuanAliases,
  type SiYuanDatabaseInfo,
} from "./siyuanEngine";

const BOOK_HASH = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

describe("SiYuan Pure Helpers (1:1 parity with siyuan.rs)", () => {
  it("extracts topic from topicLabel or inline 【topic】 suffix and formats H5 markdown", () => {
    const fromLabel = extractTopicAndTitle("双系统分工【旧主题】", "系统一与系统二", "简短正文。");
    expect(fromLabel.cleanTitle).toBe("双系统分工");
    expect(fromLabel.topic).toBe("系统一与系统二");
    expect(fromLabel.fullMarkdown).toBe("##### 双系统分工\n\n简短正文。");

    const fromInline = extractTopicAndTitle("双系统分工【认知偏差】", "", "简短正文。");
    expect(fromInline.cleanTitle).toBe("双系统分工");
    expect(fromInline.topic).toBe("认知偏差");

    const h6Card = extractTopicAndTitle("顺应存量变化速度的决策准则", "存量", "准确把握存量的变化速度。", "", 6);
    expect(h6Card.fullMarkdown).toBe("###### 顺应存量变化速度的决策准则\n\n准确把握存量的变化速度。");
  });

  it("splits long single-paragraph body conservatively without breaking inside quotes", () => {
    const longBody =
      "系统一的运行是无意识且快速的，不怎么费脑力，没有感觉，完全处于自主控制状态，它会在面对日常各种感官与语言刺激时自动生成印象、直觉和意向，几乎不需要主体付出额外意志努力，这使人类能在复杂多变的环境中长期维持高效率判断。" +
      "系统二则将有限的注意力资源主动转移到需要费脑力的大脑活动上来，例如复杂运算、规则核验与深度逻辑推演，当直觉出现明显冲突或任务难度陡增时，系统二才会介入进行校验与修正。";
    expect(Array.from(longBody).length).toBeGreaterThanOrEqual(180);
    const formatted = formatSummaryBody(longBody);
    expect(formatted).toContain("\n\n");
    expect(formatted.split("\n\n")).toHaveLength(2);

    // Does not split inside unclosed Chinese quotation marks
    const quotedLong =
      "作者在开篇明确指出：“系统一的运行是无意识且快速的，不怎么费脑力，没有感觉，完全处于自主控制状态，它会在面对日常刺激时自动生成印象、直觉和意向，几乎不需要主体付出额外意志努力，这使人类能在复杂环境中维持高效率判断。" +
      "系统二则将注意力转移到需要费脑力的大脑活动上来，例如复杂运算与深度逻辑推演，当直觉出现冲突时介入校验。”" +
      "这一划分构成了全书双系统框架的核心基础，用于解释大量日常判断与决策中的认知偏差。";
    const quotedFormatted = formatSummaryBody(quotedLong);
    const [firstPart] = quotedFormatted.split("\n\n");
    expect(firstPart.endsWith("”")).toBe(true);

    // Short paragraph untouched
    expect(formatSummaryBody("短段落不会分段。")).toBe("短段落不会分段。");
  });

  it("matches book databases by normalized title scoring and parses aliases / IAL / inserted block IDs", () => {
    expect(normalizeBookTitle("《思考，快与慢：决定版》.epub")).toMatchObject({
      bare: "思考，快与慢：决定版",
      primary: "思考快与慢",
    });

    const dbs: SiYuanDatabaseInfo[] = [
      {
        avID: "av-1",
        avBlockID: "blk-1",
        avName: "《思考，快与慢》",
        box: "nb-1",
        rootId: "doc-1",
        hpath: "/《思考，快与慢》",
        updated: "20260101000000",
      },
      {
        avID: "av-2",
        avBlockID: "blk-2",
        avName: "《原则》",
        box: "nb-1",
        rootId: "doc-2",
        hpath: "/《原则》",
        updated: "20260101000000",
      },
    ];
    expect(matchBookDatabase("思考，快与慢", dbs)?.avID).toBe("av-1");
    expect(splitSiYuanAliases("别名A，别名B、别名C;别名D")).toEqual(["别名A", "别名B", "别名C", "别名D"]);
    expect(ialContainsAvId('{: custom-avs="av-0,av-1"}', "av-1")).toBe(true);
    expect(ialContainsAvId('{: custom-avs="av-0"}', "av-1")).toBe(false);

    const snippet = extractDistinctiveBodySnippet("**系统一运行快且自动**，几乎不耗费意志力。后句。");
    expect(snippet).toBe("系统一运行快且自动，几乎不耗费意志力");

    const extractedId = extractInsertedBlockId(
      [
        {
          doOperations: [
            {
              action: "insert",
              id: "20260101000000-p000001",
              data: '<div data-node-id="20260101000000-h500001" data-type="NodeHeading" data-subtype="h5"></div>',
            },
          ],
        },
      ],
      true,
    );
    expect(extractedId).toBe("20260101000000-h500001");
    const extractedH6Id = extractInsertedBlockId(
      [
        {
          doOperations: [
            {
              action: "insert",
              id: "20260101000000-p000002",
              data: '<div data-node-id="20260101000000-h600001" data-subtype="h6"></div>',
            },
          ],
        },
      ],
      true,
    );
    expect(extractedH6Id).toBe("20260101000000-h600001");
  });
});

describe("SiYuan Mobile Send Engine — 4 States, Unreachable, DB Link & topicMemory", () => {
  it("handles created, appended, duplicate, ambiguous (+ disambiguation memory), and unreachable", async () => {
    const bridge = createMockNativeBridge({
      initialSiYuan: { token: "tok-123", scenario: "created" },
    });
    const savedBindings = new Map<string, SharedSiYuanBindingRecord>();
    let saveCalls = 0;

    const engine = createMobileSiYuanEngine({
      bridge,
      async getBookBinding(bookHash) {
        return savedBindings.get(bookHash) ?? null;
      },
      async saveBookBinding(bookHash, record) {
        saveCalls += 1;
        savedBindings.set(bookHash, record);
      },
    });

    // 1. created + DB linked + topicMemory saved
    const createdRes = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "双系统认知分工",
      body: "系统一运行快且自动，几乎不耗费意志力，但容易受到直觉启发式的系统性偏差影响。",
      topicLabel: "系统一与系统二",
    });
    expect(createdRes.status).toBe("created");
    expect(createdRes.docId).toBe("20250105000000-newdoc1");
    expect(createdRes.databaseLinked).toBe(true);
    expect(savedBindings.get(BOOK_HASH)?.topicMemory["系统一与系统二"]).toBe("20250105000000-newdoc1");
    expect(savedBindings.get(BOOK_HASH)?.binding?.avID).toBe("20250102000000-av00001");
    expect(saveCalls).toBe(1);

    // 2. appended
    bridge.setSiYuanScenario("appended");
    const appendedRes = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "新观点卡片",
      body: "这是追加的新卡片正文内容。",
      topicLabel: "系统一与系统二",
    });
    expect(appendedRes.status).toBe("appended");
    expect(appendedRes.blockId).toBe("20250105000000-blk0001");
    expect(appendedRes.databaseLinked).toBe(true);

    // 3. duplicate
    bridge.setSiYuanScenario("duplicate");
    const dupRes = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "双系统认知分工",
      body: "系统一运行快且自动，几乎不耗费意志力，但容易受到直觉启发式的系统性偏差影响。",
      topicLabel: "系统一与系统二",
    });
    expect(dupRes.status).toBe("duplicate");
    expect(dupRes.blockId).toBe("20250104000000-dup0001");

    // 4. ambiguous (clear topicMemory first so multiple docs prompt candidates)
    savedBindings.clear();
    bridge.setSiYuanScenario("ambiguous");
    const ambigRes = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "重名主题卡片",
      body: "存在两个同名文档时的处理。",
      topicLabel: "系统一与系统二",
    });
    expect(ambigRes.status).toBe("ambiguous");
    expect(ambigRes.candidates).toHaveLength(2);
    // Preferred book notebook ("读书笔记") sorts ahead of "通识"
    expect(ambigRes.candidates?.[0].notebookName).toBe("读书笔记");

    // Picking a candidate persists topicMemory -> subsequent ambiguous query auto-resolves!
    const pickedRes = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "重名主题卡片",
      body: "存在两个同名文档时的处理。",
      topicLabel: "系统一与系统二",
      targetDocId: "20250103000000-doc0002",
    });
    expect(pickedRes.status).toBe("appended");
    expect(pickedRes.docId).toBe("20250103000000-doc0002");
    expect(savedBindings.get(BOOK_HASH)?.topicMemory["系统一与系统二"]).toBe("20250103000000-doc0002");

    // Next send without targetDocId automatically reuses remembered doc!
    const autoResolved = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "另一张卡片",
      body: "再次发送到同一个重名主题。",
      topicLabel: "系统一与系统二",
    });
    expect(autoResolved.status).toBe("appended");
    expect(autoResolved.docId).toBe("20250103000000-doc0002");

    // 5. unreachable (e.g. HyperOS froze local SiYuan kernel) -> openSiYuanApp recovery
    bridge.setSiYuanScenario("unreachable");
    const unreachRes = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "后台冻结测试",
      body: "思源未启动时的提示。",
      topicLabel: "系统一与系统二",
    });
    expect(unreachRes.status).toBe("unreachable");
    expect(unreachRes.unreachable).toBe(true);
    expect(unreachRes.error).toContain("唤醒思源");

    expect(await engine.openSiYuanApp()).toBe(true);
    expect(bridge.getOpenAppCalls()).toBe(1);

    // Block deep-link validation
    expect(await engine.openSiYuanBlock("20250105000000-blk0001")).toBe(true);
    expect(bridge.getOpenBlockCalls()).toEqual(["20250105000000-blk0001"]);
    await expect(engine.openSiYuanBlock("invalid-block-id")).rejects.toThrow("无效的思源笔记块 ID");
  });

  it("auto-creates book database when none exists and triggers state sync via MobileCoreService", async () => {
    const calledEndpoints: string[] = [];
    const bridge = createMockNativeBridge({
      seedSampleBooks: true,
      initialWebDav: { username: "u@example.com", password: "p" },
      initialSiYuan: { token: "tok" },
      siyuanRequestHandler: async (endpoint, body): Promise<NativeSiYuanResponse> => {
        calledEndpoints.push(endpoint);
        const ok = (data: unknown): NativeSiYuanResponse => ({
          ok: true,
          status: 200,
          body: JSON.stringify({ code: 0, msg: "", data }),
        });
        if (endpoint === "/api/notebook/lsNotebooks") {
          return ok({ notebooks: [{ id: "nb-gen", name: "通识", closed: false }] });
        }
        if (endpoint === "/api/query/sql") {
          const stmt = String(body.stmt ?? "");
          if (stmt.includes("subtype = 'h5'")) {
            return ok([{ id: "20260101000000-h500001" }]);
          }
          return ok([]);
        }
        if (endpoint === "/api/av/searchAttributeView") return ok({ views: [] });
        if (endpoint === "/api/filetree/createDocWithMd") {
          const path = String(body.path ?? "");
          return ok(path.includes("《") ? "20260101000000-bookdoc" : "20260101000000-topdoc1");
        }
        if (endpoint === "/api/block/getChildBlocks") {
          return ok([{ id: "20260101000000-h500001", type: "h", subType: "h5", content: "测试标题" }]);
        }
        if (endpoint === "/api/block/prependBlock" || endpoint === "/api/block/appendBlock") {
          return ok([
            {
              doOperations: [
                { action: "insert", id: "20260101000000-avblk01", data: "<div></div>" },
              ],
            },
          ]);
        }
        if (endpoint === "/api/av/renderAttributeView") return ok({ viewID: "20260101000000-view001" });
        return ok(null);
      },
    });

    const service = createMobileCoreService({
      bridge,
      storage: createMemoryMobileStorage(),
      autoSyncIntervalMs: 0,
      localChangeDebounceMs: 5000,
    });
    await service.init();
    await service.triggerSync();

    const res = await service.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "思考，快与慢",
      title: "测试标题",
      body: "测试正文内容。",
      topicLabel: "新主题",
    });

    expect(res.status).toBe("created");
    expect(res.databaseLinked).toBe(true);
    expect(calledEndpoints).toContain("/api/av/renderAttributeView");
    expect(calledEndpoints).toContain("/api/av/addAttributeViewBlocks");

    const detail = await service.getBookDetail(BOOK_HASH);
    expect(detail?.siyuanBinding?.binding?.avName).toBe("《思考，快与慢》");
    expect(detail?.siyuanBinding?.topicMemory["新主题"]).toBe("20260101000000-topdoc1");

    service.dispose();
  });

  it("uploads EPUB figures via siyuanUploadAsset inline, skips upload on duplicate, and resolves mobile offline figures", async () => {
    const tinyPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
      0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8,
      0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00,
      0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);

    const epubBytes = buildMinimalEpubBytes({
      title: "系统之美",
      author: "德内拉·梅多斯",
      extraFiles: [
        { name: "OEBPS/images/fig1.png", data: tinyPng },
        { name: "OEBPS/images/fig2.png", data: tinyPng },
      ],
    });

    const extracted = await extractEpubAsset(epubBytes, "OEBPS/images/fig1.png");
    expect(extracted?.mimeType).toBe("image/png");
    expect(extracted?.bytes.byteLength).toBe(tinyPng.byteLength);
    expect(await extractEpubAsset(epubBytes, "../etc/passwd")).toBeNull();

    // Snippet extraction must ignore standalone image lines and inline image syntax
    const bodyWithFigs = [
      "![图 1 存量流量图](folio-epub://OEBPS/images/fig1.png)",
      "",
      "在存量—流量图中，存量用方框表示，流量用带箭头水管表示。",
      "",
      "![图 2 云朵边界](folio-epub://OEBPS/images/fig2.png)",
      "",
      "云朵图案概略代表流量的来源与去处。",
    ].join("\n");
    expect(extractDistinctiveBodySnippet(bodyWithFigs)).toBe("在存量—流量图中，存量用方框表示，流量用带箭头水");
    expect(stripFolioEpubImagesForPlainCopy(bodyWithFigs)).not.toContain("folio-epub://");

    const uploadedFilenames: string[] = [];
    let createdMarkdown = "";
    const bridge = createMockNativeBridge({
      initialSiYuan: { token: "tok-img" },
      siyuanRequestHandler: async (endpoint, body): Promise<NativeSiYuanResponse> => {
        const ok = (data: unknown): NativeSiYuanResponse => ({
          ok: true,
          status: 200,
          body: JSON.stringify({ code: 0, msg: "", data }),
        });
        if (endpoint === "/api/asset/upload") {
          const fname = String(body.filename ?? "fig.png");
          uploadedFilenames.push(fname);
          return ok({ errFiles: [], succMap: { [fname]: `assets/uploaded-${fname}` } });
        }
        if (endpoint === "/api/notebook/lsNotebooks") {
          return ok({ notebooks: [{ id: "nb-1", name: "通识", closed: false }] });
        }
        if (endpoint === "/api/av/searchAttributeView") return ok({ views: [] });
        if (endpoint === "/api/query/sql") return ok([]);
        if (endpoint === "/api/filetree/createDocWithMd") {
          if (!String(body.path ?? "").includes("《")) {
            createdMarkdown = String(body.markdown ?? "");
          }
          return ok("20260101000000-docimg1");
        }
        if (endpoint === "/api/block/getChildBlocks") {
          return ok([{ id: "20260101000000-h5img01", type: "h", subType: "h5", content: "存量流量图示" }]);
        }
        if (endpoint === "/api/block/prependBlock" || endpoint === "/api/block/appendBlock") {
          return ok([{ doOperations: [{ action: "insert", id: "20260101000000-avbimg1", data: "<div></div>" }] }]);
        }
        if (endpoint === "/api/av/renderAttributeView") return ok({ viewID: "20260101000000-vimg1" });
        return ok(null);
      },
    });

    const storage = createMemoryMobileStorage();
    const snapshot: MobileSnapshotV1 = {
      version: 1,
      book: { key: "k", hash: BOOK_HASH, title: "系统之美", format: "EPUB" },
      directory: [{ id: "ch1", title: "第 1 章", chapterIndex: 0 }],
      chapters: [
        {
          id: "ch1",
          title: "第 1 章",
          items: [
            {
              id: "c1",
              title: "存量流量图示",
              body: bodyWithFigs,
              level: 5,
              topicLabel: "系统思考",
              sourceIds: [],
              citations: [],
            },
          ],
        },
      ],
      sources: [],
    };
    await storage.putBookBundle({
      entry: {
        id: BOOK_HASH,
        title: "系统之美",
        bytes: epubBytes.byteLength,
        epubRevision: "rev1",
        cardsRevision: "rev2",
        epubFile: "book.epub",
        cardsFile: "cards.json",
        cards: 1,
        chapters: 1,
      },
      snapshot,
      author: "德内拉·梅多斯",
      coverDataUrl: null,
      metaExtracted: true,
      lastView: "summary",
      lastOpenedAt: null,
      addedAt: 1,
    });
    await storage.putBookEpub({ bookHash: BOOK_HASH, revision: "rev1", bytes: epubBytes });

    const service = createMobileCoreService({ bridge, storage, autoSyncIntervalMs: 0 });
    const imgUrl = await service.getBookEpubImageUrl(BOOK_HASH, "OEBPS/images/fig1.png");
    expect(imgUrl).toBeTruthy();

    // searchInBook must strip folio-epub:// URLs from matching and snippets
    expect(await service.searchInBook(BOOK_HASH, "folio-epub")).toHaveLength(0);
    const hits = await service.searchInBook(BOOK_HASH, "存量用方框");
    expect(hits).toHaveLength(1);
    expect(hits[0].snippet).not.toContain("folio-epub://");

    const sendRes = await service.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "系统之美",
      title: "存量流量图示",
      body: `${bodyWithFigs}\n\n![重复引用同图](folio-epub://OEBPS/images/fig1.png)`,
      topicLabel: "系统思考",
    });
    expect(sendRes.status).toBe("created");
    // fig1 referenced twice must only upload once
    expect(uploadedFilenames).toEqual(["fig1.png", "fig2.png"]);
    expect(createdMarkdown).toContain("![图 1 存量流量图](assets/uploaded-fig1.png)");
    expect(createdMarkdown).toContain("![图 2 云朵边界](assets/uploaded-fig2.png)");
    expect(createdMarkdown).toContain("![重复引用同图](assets/uploaded-fig1.png)");
    expect(createdMarkdown).not.toContain("folio-epub://");

    service.dispose();
  });

  it("preserves H6 heading on created, appended, and duplicate sends", async () => {
    const createdMarkdowns: string[] = [];
    const appendedMarkdowns: string[] = [];
    const linkedBlocks: string[] = [];

    const bridge = createMockNativeBridge({
      initialSiYuan: { token: "tok-h6" },
      siyuanRequestHandler: async (endpoint, body): Promise<NativeSiYuanResponse> => {
        const ok = (data: unknown): NativeSiYuanResponse => ({
          ok: true,
          status: 200,
          body: JSON.stringify({ code: 0, msg: "", data }),
        });
        if (endpoint === "/api/notebook/lsNotebooks") {
          return ok({ notebooks: [{ id: "nb-1", name: "通识", closed: false }] });
        }
        if (endpoint === "/api/av/searchAttributeView") {
          return ok({ views: [{ avID: "av-sys", avName: "《系统之美》", blockID: "blk-av-sys" }] });
        }
        if (endpoint === "/api/query/sql") {
          const stmt = String(body.stmt ?? "");
          if (stmt.includes("WHERE type = 'av'")) {
            return ok([
              {
                id: "blk-av-sys",
                box: "nb-1",
                root_id: "doc-book",
                hpath: "/《系统之美》",
                content: "《系统之美》 表格",
                markdown: '<div data-av-id="av-sys"></div>',
                updated: "20261201010000",
              },
            ]);
          }
          if (stmt.includes("WHERE type = 'd'") && stmt.includes("存量")) {
            return ok([
              {
                id: "doc-stock",
                box: "nb-1",
                hpath: "/存量",
                content: "存量",
                alias: "",
                updated: "20261201010000",
              },
            ]);
          }
          if (stmt.includes("subtype IN ('h5', 'h6')") && stmt.includes("已存在六级标题")) {
            return ok([{ id: "20261201010000-duph601", ial: '{: id="20261201010000-duph601"}' }]);
          }
          return ok([]);
        }
        if (endpoint === "/api/filetree/createDocWithMd") {
          createdMarkdowns.push(String(body.markdown ?? ""));
          return ok("20261201010000-doch601");
        }
        if (endpoint === "/api/block/appendBlock") {
          appendedMarkdowns.push(String(body.data ?? ""));
          return ok([
            {
              doOperations: [
                {
                  action: "insert",
                  id: "20261201010000-apph601",
                  data: '<div data-node-id="20261201010000-apph601" data-subtype="h6"></div>',
                },
              ],
            },
          ]);
        }
        if (endpoint === "/api/block/getChildBlocks") {
          const id = String(body.id ?? "");
          if (id === "20261201010000-doch601") {
            return ok([
              { id: "20261201010000-crh6001", type: "h", subType: "h6", content: "###### 新建六级子要点" },
            ]);
          }
          if (id === "doc-stock") {
            return ok([
              { id: "20261201010000-duph601", type: "h", subType: "h6", content: "已存在六级标题" },
              {
                id: "20261201010000-dupp001",
                type: "p",
                content: "准确把握存量的变化速度，要求决策者不违背客观规律强求速成。",
              },
            ]);
          }
          return ok([]);
        }
        if (endpoint === "/api/attr/getBlockAttrs") return ok({});
        if (endpoint === "/api/av/addAttributeViewBlocks") {
          const srcs = (body.srcs as Array<{ id: string }>) ?? [];
          if (srcs[0]?.id) linkedBlocks.push(srcs[0].id);
          return ok(null);
        }
        return ok(null);
      },
    });

    const saved = new Map<string, SharedSiYuanBindingRecord>();
    const engine = createMobileSiYuanEngine({
      bridge,
      async getBookBinding(hash) {
        return saved.get(hash) ?? null;
      },
      async saveBookBinding(hash, rec) {
        saved.set(hash, rec);
      },
    });

    const appended = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "系统之美",
      title: "顺应存量变化速度的决策准则",
      body: "准确把握存量的变化速度，要求决策者不违背客观规律强求速成。",
      topicLabel: "存量",
      level: 6,
    });
    expect(appended.status).toBe("appended");
    expect(appended.blockId).toBe("20261201010000-apph601");
    expect(appended.databaseLinked).toBe(true);
    expect(appendedMarkdowns[0]).toBe(
      "###### 顺应存量变化速度的决策准则\n\n准确把握存量的变化速度，要求决策者不违背客观规律强求速成。",
    );

    const dup = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "系统之美",
      title: "已存在六级标题",
      body: "准确把握存量的变化速度，要求决策者不违背客观规律强求速成。",
      topicLabel: "存量",
      level: 6,
    });
    expect(dup.status).toBe("duplicate");
    expect(dup.blockId).toBe("20261201010000-duph601");

    const created = await engine.sendCardToSiYuan({
      bookHash: BOOK_HASH,
      bookTitle: "系统之美",
      title: "新建六级子要点",
      body: "新主题下的六级卡片正文。",
      topicLabel: "全新主题",
      level: 6,
    });
    expect(created.status).toBe("created");
    expect(created.blockId).toBe("20261201010000-crh6001");
    expect(created.databaseLinked).toBe(true);
    expect(createdMarkdowns[0]).toBe("###### 新建六级子要点\n\n新主题下的六级卡片正文。");
    expect(linkedBlocks).toEqual([
      "20261201010000-apph601",
      "20261201010000-duph601",
      "20261201010000-crh6001",
    ]);
  });
});
