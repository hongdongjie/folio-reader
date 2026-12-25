import { createContext, useContext, type ReactNode } from "react";
import {
  DEFAULT_MOBILE_READER_SETTINGS,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_SIYUAN_SERVER_URL,
  type CreateMobileAiSessionInput,
  type HighlightColor,
  type MobileAiMessage,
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
  type MobileSnapshotV1,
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
} from "../../../shared/contracts";

const DEMO_BOOK_1_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const DEMO_BOOK_2_ID = "b2c3d4e5f60718293a4b5c6d7e8f90a1";
const DEMO_BOOK_3_ID = "c3d4e5f60718293a4b5c6d7e8f90a1b2";
const DEMO_BOOK_4_ID = "d4e5f60718293a4b5c6d7e8f90a1b2c3";

function buildDemoSnapshot1(): MobileSnapshotV1 {
  const sources: MobileSnapshotSource[] = [
    {
      id: "src_ch1_b1_s0",
      bookHash: DEMO_BOOK_1_ID,
      spineHref: "OEBPS/Text/chapter01.xhtml",
      chapterIndex: 0,
      chapterTitle: "第 1 章 · 科学边界与农场主假说",
      blockIndex: 1,
      sentenceIndex: 0,
      occurrence: 0,
      xpath: "/html/body/p[1]",
      textQuote: "汪淼在科学边界的聚会上第一次听到了「射手假说」与「农场主假说」。",
    },
    {
      id: "src_ch1_b1_s1",
      bookHash: DEMO_BOOK_1_ID,
      spineHref: "OEBPS/Text/chapter01.xhtml",
      chapterIndex: 0,
      chapterTitle: "第 1 章 · 科学边界与农场主假说",
      blockIndex: 1,
      sentenceIndex: 1,
      occurrence: 0,
      xpath: "/html/body/p[1]",
      textQuote:
        "射手假说认为，一名神枪手在靶子上每隔十厘米打一个洞，二维生物的科学家可能会将此总结为宇宙的铁律。",
    },
    {
      id: "src_ch1_b2_s0",
      bookHash: DEMO_BOOK_1_ID,
      spineHref: "OEBPS/Text/chapter01.xhtml",
      chapterIndex: 0,
      chapterTitle: "第 1 章 · 科学边界与农场主假说",
      blockIndex: 2,
      sentenceIndex: 0,
      occurrence: 0,
      xpath: "/html/body/p[2]",
      textQuote:
        "农场主假说则更为冷酷：火鸡科学家通过近一年每天上午十一点的喂食记录归纳出「上午十一点有食物降临」的定律。",
    },
    {
      id: "src_ch1_b2_s1",
      bookHash: DEMO_BOOK_1_ID,
      spineHref: "OEBPS/Text/chapter01.xhtml",
      chapterIndex: 0,
      chapterTitle: "第 1 章 · 科学边界与农场主假说",
      blockIndex: 2,
      sentenceIndex: 1,
      occurrence: 0,
      xpath: "/html/body/p[2]",
      textQuote: "然而感恩节那天上午十一点，没有食物降临，农场主进来把它们全捉去杀了。",
    },
    {
      id: "src_ch2_b1_s0",
      bookHash: DEMO_BOOK_1_ID,
      spineHref: "OEBPS/Text/chapter02.xhtml",
      chapterIndex: 1,
      chapterTitle: "第 2 章 · 三体问题与恒纪元",
      blockIndex: 1,
      sentenceIndex: 0,
      occurrence: 0,
      xpath: "/html/body/p[1]",
      textQuote:
        "三颗恒星在引力相互作用下的混沌运动没有解析解，导致行星气候在恒纪元与乱纪元之间无规律切换。",
    },
    {
      id: "src_ch2_b2_s0",
      bookHash: DEMO_BOOK_1_ID,
      spineHref: "OEBPS/Text/chapter02.xhtml",
      chapterIndex: 1,
      chapterTitle: "第 2 章 · 三体问题与恒纪元",
      blockIndex: 2,
      sentenceIndex: 0,
      occurrence: 0,
      xpath: "/html/body/p[2]",
      textQuote: "三体文明在数百次毁灭与重生中演化出脱水休眠机制，以应对极端酷热与严寒。",
    },
  ];

  return {
    version: 1,
    book: {
      key: DEMO_BOOK_1_ID,
      hash: DEMO_BOOK_1_ID,
      title: "三体",
      format: "EPUB",
    },
    directory: [
      { id: "ch_1", title: "第 1 章 · 科学边界与农场主假说", chapterIndex: 0 },
      { id: "ch_2", title: "第 2 章 · 三体问题与恒纪元", chapterIndex: 1 },
    ],
    chapters: [
      {
        id: "ch_1",
        title: "第 1 章 · 科学边界与农场主假说",
        items: [
          {
            id: "item_1",
            title: "归纳法的隐含边界：从射手假说到农场主假说",
            level: 5,
            topicLabel: "科学哲学",
            body: "经验归纳依赖观察样本的稳定性，但局部规律未必反映底层系统的真实约束。射手假说揭示了**将偶然人为干预误认为自然法则**的认知陷阱，而农场主假说进一步指出，当外部存在更高维度的操控者时，历史规律可能在临界点骤然失效。",
            sourceIds: ["src_ch1_b1_s1", "src_ch1_b2_s0"],
            citations: [
              {
                after: "认知陷阱，",
                sourceIds: ["src_ch1_b1_s1"],
              },
              {
                after: "骤然失效。",
                sourceIds: ["src_ch1_b2_s0", "src_ch1_b2_s1"],
              },
            ],
          },
          {
            id: "item_1_sub",
            title: "感恩节黑天鹅：样本内一致性的脆弱性",
            level: 6,
            topicLabel: "科学哲学",
            body: "火鸡科学家在 364 天内得到 100% 预测准确率，却在结构性突变发生时彻底崩溃。这提醒研究者必须区分**统计相关性**与**因果可控性**，对未观测到的外部变量保持警惕。",
            sourceIds: ["src_ch1_b2_s1"],
            citations: [
              {
                after: "彻底崩溃。",
                sourceIds: ["src_ch1_b2_s1"],
              },
            ],
          },
          {
            id: "item_2",
            title: "物理学失效感如何动摇科学家信念（多候选演示）",
            level: 5,
            topicLabel: "科学危机",
            body: "对撞机实验结果不再具备可重复性时，物理学家失去的不是某条具体公式，而是「自然规律在时空上均匀且可认识」的底层公理。本卡发送思源时将演示**重名文档候选弹窗**交互。",
            sourceIds: ["src_ch1_b1_s0"],
            citations: [
              {
                after: "底层公理。",
                sourceIds: ["src_ch1_b1_s0"],
              },
            ],
          },
        ],
      },
      {
        id: "ch_2",
        title: "第 2 章 · 三体问题与恒纪元",
        items: [
          {
            id: "item_3",
            title: "三体混沌动力学与文明生存策略",
            level: 5,
            topicLabel: "复杂系统",
            body: "三颗质量相近恒星的引力耦合构成经典混沌系统，无法给出长期解析预测。在高度不可预测的环境中，三体文明通过**脱水休眠**与集中动员机制压缩试错成本，把生存优先级置于一切伦理之上。",
            sourceIds: ["src_ch2_b1_s0", "src_ch2_b2_s0"],
            citations: [
              {
                after: "长期解析预测。",
                sourceIds: ["src_ch2_b1_s0"],
              },
              {
                after: "一切伦理之上。",
                sourceIds: ["src_ch2_b2_s0"],
              },
            ],
          },
        ],
      },
    ],
    sources,
  };
}

function buildDemoSnapshot2(): MobileSnapshotV1 {
  const sources: MobileSnapshotSource[] = [
    {
      id: "src_tf_1",
      bookHash: DEMO_BOOK_2_ID,
      spineHref: "OEBPS/ch01.xhtml",
      chapterIndex: 0,
      chapterTitle: "第 1 章 · 故事中的两个角色",
      blockIndex: 1,
      sentenceIndex: 0,
      occurrence: 0,
      xpath: "/html/body/p[1]",
      textQuote: "系统 1 的运行是无意识且快速的，不怎么费脑力，完全处于自主控制状态。",
    },
    {
      id: "src_tf_2",
      bookHash: DEMO_BOOK_2_ID,
      spineHref: "OEBPS/ch01.xhtml",
      chapterIndex: 0,
      chapterTitle: "第 1 章 · 故事中的两个角色",
      blockIndex: 1,
      sentenceIndex: 1,
      occurrence: 0,
      xpath: "/html/body/p[1]",
      textQuote: "系统 2 将注意力转移到需要费脑力的大脑活动上来，例如复杂的运算。",
    },
  ];
  return {
    version: 1,
    book: {
      key: DEMO_BOOK_2_ID,
      hash: DEMO_BOOK_2_ID,
      title: "思考，快与慢",
      format: "EPUB",
    },
    directory: [{ id: "tf_ch1", title: "第 1 章 · 故事中的两个角色", chapterIndex: 0 }],
    chapters: [
      {
        id: "tf_ch1",
        title: "第 1 章 · 故事中的两个角色",
        items: [
          {
            id: "tf_item_1",
            title: "双系统分工：直觉启发与慢速校验",
            level: 5,
            topicLabel: "认知心理学",
            body: "人类认知可抽象为快、慢两套协作机制：系统 1 自动生成印象与直觉判断，系统 2 负责耗能的逻辑推演与冲动抑制。日常大多数决策由系统 1 直接接管，仅在冲突显性化时系统 2 才介入纠偏。",
            sourceIds: ["src_tf_1", "src_tf_2"],
            citations: [
              { after: "冲动抑制。", sourceIds: ["src_tf_1", "src_tf_2"] },
            ],
          },
        ],
      },
    ],
    sources,
  };
}

export function createPreviewFallbackService(): MobileCoreService {
  let settings: MobileReaderSettings = { ...DEFAULT_MOBILE_READER_SETTINGS };

  const snapshots = new Map<string, MobileSnapshotV1>([
    [DEMO_BOOK_1_ID, buildDemoSnapshot1()],
    [DEMO_BOOK_2_ID, buildDemoSnapshot2()],
  ]);

  let books: MobileBookRecord[] = [
    {
      id: DEMO_BOOK_1_ID,
      title: "三体",
      author: "刘慈欣",
      bytes: 2_450_000,
      epubRevision: "a".repeat(64),
      cardsRevision: "b".repeat(64),
      desktopChatsRevision: "c".repeat(64),
      cardsCount: 4,
      chaptersCount: 2,
      chatCount: 2,
      groupName: "",
      completed: false,
      coverDataUrl: null,
      lastView: "summary",
      readingProgress: 0.42,
      lastOpenedAt: Date.now() - 1000 * 60 * 18,
      addedAt: Date.now() - 1000 * 60 * 60 * 24 * 5,
      hasEpub: true,
      hasSnapshot: true,
    },
    {
      id: DEMO_BOOK_2_ID,
      title: "思考，快与慢",
      author: "丹尼尔·卡尼曼",
      bytes: 3_120_000,
      epubRevision: "d".repeat(64),
      cardsRevision: "e".repeat(64),
      cardsCount: 1,
      chaptersCount: 1,
      chatCount: 0,
      groupName: "认知",
      completed: false,
      coverDataUrl: null,
      lastView: "epub",
      readingProgress: 0.28,
      lastOpenedAt: Date.now() - 1000 * 60 * 60 * 6,
      addedAt: Date.now() - 1000 * 60 * 60 * 24 * 12,
      hasEpub: true,
      hasSnapshot: true,
    },
    {
      id: DEMO_BOOK_3_ID,
      title: "置身事内：中国政府与经济发展",
      author: "兰小欢",
      bytes: 1_980_000,
      epubRevision: "f".repeat(64),
      cardsRevision: "1".repeat(64),
      cardsCount: 0,
      chaptersCount: 8,
      chatCount: 0,
      groupName: "精读",
      completed: false,
      coverDataUrl: null,
      lastView: "epub",
      readingProgress: 0.15,
      lastOpenedAt: Date.now() - 1000 * 60 * 60 * 30,
      addedAt: Date.now() - 1000 * 60 * 60 * 24 * 3,
      hasEpub: true,
      hasSnapshot: false,
    },
    {
      id: DEMO_BOOK_4_ID,
      title: "原则",
      author: "瑞·达利欧",
      bytes: 4_100_000,
      epubRevision: "2".repeat(64),
      cardsRevision: "3".repeat(64),
      cardsCount: 18,
      chaptersCount: 10,
      chatCount: 1,
      groupName: "认知",
      completed: true,
      coverDataUrl: null,
      lastView: "summary",
      readingProgress: 1,
      lastOpenedAt: Date.now() - 1000 * 60 * 60 * 72,
      addedAt: Date.now() - 1000 * 60 * 60 * 24 * 30,
      hasEpub: true,
      hasSnapshot: true,
    },
  ];

  const cardProgressMap = new Map<string, ProgressPosition>();
  const epubProgressMap = new Map<string, ProgressPosition>();
  const highlightsMap = new Map<string, SharedHighlightRecord[]>([
    [
      DEMO_BOOK_1_ID,
      [
        {
          id: "hl_demo_1",
          bookHash: DEMO_BOOK_1_ID,
          chapterId: "ch_1",
          cfiRange: "epubcfi(/6/2!/4/2/1:0,/4/2/1:28)",
          sourceId: "src_ch1_b2_s1",
          quote: "然而感恩节那天上午十一点，没有食物降临，农场主进来把它们全捉去杀了。",
          color: "amber",
          createdAt: new Date(Date.now() - 86400_000).toISOString(),
          updatedAt: Date.now() - 86400_000,
        },
      ],
    ],
  ]);

  let syncStatus: MobileSyncStatusState = {
    phase: "synced",
    connected: true,
    username: "reader@jianguoyun.example",
    accountId: "demo-account-id",
    busy: false,
    lastSyncAt: Date.now() - 1000 * 60 * 4,
    progressText: "演示模式已同步",
    error: null,
    warnings: [],
    booksCount: books.length,
  };
  const syncListeners = new Set<(s: MobileSyncStatusState) => void>();
  const emitSync = () => {
    syncStatus = { ...syncStatus, booksCount: books.length };
    for (const listener of syncListeners) listener(syncStatus);
  };

  let siyuanConfig: NativeSiYuanConfig = {
    serverUrl: DEFAULT_SIYUAN_SERVER_URL,
    hasToken: true,
  };
  const sentSiYuanKeys = new Set<string>();

  let aiConfig: NativeAiConfig = {
    provider: "openai",
    baseUrl: DEFAULT_OPENAI_BASE_URL,
    modelId: "gpt-4.1-mini",
    hasApiKey: true,
  };

  const sessionsByBook = new Map<string, MobileAiSession[]>([
    [
      DEMO_BOOK_1_ID,
      [
        {
          id: "desk_sess_book_1",
          bookHash: DEMO_BOOK_1_ID,
          origin: "desktop",
          readOnly: true,
          scope: "book",
          title: "全书主题脉络梳理（电脑端）",
          chapterId: null,
          cardItemId: null,
          selectionQuote: null,
          provider: "antigravity",
          modelId: "gemini-2.5-pro",
          createdAt: new Date(Date.now() - 3600_000 * 24).toISOString(),
          updatedAt: new Date(Date.now() - 3600_000 * 23).toISOString(),
          messages: [
            {
              id: "dm_1",
              role: "user",
              content: "农场主假说和后面的三体问题有什么哲学呼应？",
              sourceIds: [],
              externalSources: [],
              createdAt: new Date(Date.now() - 3600_000 * 24).toISOString(),
            },
            {
              id: "dm_2",
              role: "assistant",
              content:
                "两者共同指向**规律可预测性的崩塌**：农场主假说[原文](#book-source-src_ch1_b2_s0)说明局部归纳受制于更高层干预，而三体混沌系统[原文](#book-source-src_ch2_b1_s0)则展示即使没有外部干预，复杂引力耦合也会摧毁长期预测。",
              sourceIds: ["src_ch1_b2_s0", "src_ch2_b1_s0"],
              externalSources: [],
              createdAt: new Date(Date.now() - 3600_000 * 23).toISOString(),
            },
          ],
        },
        {
          id: "desk_sess_card_1",
          bookHash: DEMO_BOOK_1_ID,
          origin: "desktop",
          readOnly: true,
          scope: "card",
          title: "归纳法的隐含边界",
          chapterId: "ch_1",
          cardItemId: "item_1",
          selectionQuote: null,
          provider: "antigravity",
          modelId: "gemini-2.5-flash",
          createdAt: new Date(Date.now() - 3600_000 * 12).toISOString(),
          updatedAt: new Date(Date.now() - 3600_000 * 12).toISOString(),
          messages: [
            {
              id: "dm_3",
              role: "user",
              content: "用一句话总结射手假说和农场主假说的区别。",
              sourceIds: [],
              externalSources: [],
              createdAt: new Date(Date.now() - 3600_000 * 12).toISOString(),
            },
            {
              id: "dm_4",
              role: "assistant",
              content:
                "射手假说[射手](#book-source-src_ch1_b1_s1)讨论的是**空间上的偶然痕迹被误作铁律**，农场主假说[农场主](#book-source-src_ch1_b2_s1)讨论的是**时间上的阶段性规律在外部目标切换时骤然终结**。",
              sourceIds: ["src_ch1_b1_s1", "src_ch1_b2_s1"],
              externalSources: [],
              createdAt: new Date(Date.now() - 3600_000 * 12).toISOString(),
            },
          ],
        },
      ],
    ],
  ]);

  const activeStreams = new Map<string, ReturnType<typeof setInterval>>();

  return {
    async init() {
      // preview ready immediately
    },
    async getSettings() {
      return { ...settings };
    },
    async updateSettings(patch) {
      settings = { ...settings, ...patch };
      return { ...settings };
    },
    async getDeviceInfo(): Promise<NativeDeviceInfo> {
      return {
        appVersion: "0.1.0-preview",
        versionCode: 1,
        androidSdk: 35,
        webViewVersion: "Preview Browser",
        deviceModel: "Folio Mobile Preview",
      };
    },
    async setAppearance() {
      // handled visually by document theme
    },
    async copyText(text: string) {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text).catch(() => {});
      }
    },

    async listBooks() {
      return books.map((b) => ({ ...b }));
    },
    async getBookDetail(bookHash): Promise<MobileBookDetail | null> {
      const book = books.find((b) => b.id === bookHash);
      if (!book) return null;
      return {
        book: { ...book },
        snapshot: snapshots.get(bookHash) ?? null,
        cardProgress: cardProgressMap.get(bookHash) ?? null,
        epubProgress: epubProgressMap.get(bookHash) ?? null,
        highlights: [...(highlightsMap.get(bookHash) ?? [])],
        siyuanBinding: null,
      };
    },
    async getBookEpubBlob() {
      return null;
    },
    async getBookEpubImageUrl() {
      return null;
    },
    async ensureBookCoverAndAuthor(bookHash) {
      const book = books.find((b) => b.id === bookHash);
      return {
        coverDataUrl: book?.coverDataUrl ?? null,
        author: book?.author ?? "",
      };
    },
    async markBookOpened(bookHash: string, view: MobileBookView) {
      books = books.map((b) =>
        b.id === bookHash ? { ...b, lastView: view, lastOpenedAt: Date.now() } : b,
      );
    },
    async updateBookMeta(bookHash, patch) {
      let updated: MobileBookRecord | null = null;
      books = books.map((b) => {
        if (b.id !== bookHash) return b;
        updated = {
          ...b,
          ...(patch.groupName !== undefined ? { groupName: patch.groupName } : {}),
          ...(patch.completed !== undefined ? { completed: patch.completed } : {}),
        };
        return updated;
      });
      if (!updated) throw new Error("未找到书籍");
      return { ...(updated as MobileBookRecord) };
    },
    async searchInBook(bookHash, query): Promise<MobileSearchHit[]> {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const snap = snapshots.get(bookHash);
      if (!snap) return [];
      const hits: MobileSearchHit[] = [];

      for (const ch of snap.chapters) {
        for (const item of ch.items) {
          if (
            item.title.toLowerCase().includes(q) ||
            item.body.toLowerCase().includes(q) ||
            item.topicLabel.toLowerCase().includes(q)
          ) {
            hits.push({
              kind: "summary",
              bookHash,
              chapterId: ch.id,
              chapterTitle: ch.title,
              itemId: item.id,
              title: item.title,
              snippet: item.body.slice(0, 90),
            });
          }
        }
      }
      for (const src of snap.sources) {
        if (src.textQuote.toLowerCase().includes(q)) {
          hits.push({
            kind: "source",
            bookHash,
            chapterId: snap.directory?.find((d) => d.chapterIndex === src.chapterIndex)?.id ?? "",
            chapterTitle: src.chapterTitle,
            sourceId: src.id,
            title: `${src.chapterTitle} · 句 #${src.sentenceIndex + 1}`,
            snippet: src.textQuote,
          });
        }
      }
      return hits;
    },
    async peekCitation(
      bookHash,
      sourceId,
      radius = 25,
      sourceIds?: string[],
    ): Promise<MobileCitationPeek | null> {
      const snap = snapshots.get(bookHash);
      if (!snap) return null;
      const target = snap.sources.find((s) => s.id === sourceId) ?? snap.sources[0];
      if (!target) return null;
      const sameChapter = snap.sources
        .filter((s) => s.chapterIndex === target.chapterIndex && s.spineHref === target.spineHref)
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
      const safeStart = Math.max(0, spanStart);
      const safeEnd = Math.max(safeStart, spanEnd);
      const safeRadius = Math.max(0, Math.min(120, Math.floor(radius)));
      let start = Math.max(0, safeStart - safeRadius);
      let end = Math.min(sameChapter.length, safeEnd + safeRadius + 1);
      if (safeRadius >= 3) {
        const spanLen = safeEnd - safeStart + 1;
        const desired = Math.min(sameChapter.length, spanLen + safeRadius * 2);
        if (end - start < desired) {
          if (start === 0) end = Math.min(sameChapter.length, start + desired);
          else if (end === sameChapter.length) start = Math.max(0, end - desired);
        }
        const startBlock = sameChapter[start].blockIndex;
        let extLeft = 0;
        while (start > 0 && extLeft < 12 && sameChapter[start - 1].blockIndex === startBlock) {
          start -= 1;
          extLeft += 1;
        }
        const endBlock = sameChapter[end - 1].blockIndex;
        let extRight = 0;
        while (
          end < sameChapter.length &&
          extRight < 12 &&
          sameChapter[end].blockIndex === endBlock
        ) {
          end += 1;
          extRight += 1;
        }
      }
      const primary = sameChapter[safeStart] ?? target;
      return {
        source: primary,
        surrounding: sameChapter.slice(start, end),
        chapterTitle: primary.logicalChapterTitle || primary.chapterTitle,
      };
    },

    async saveCardProgress(bookHash, pos) {
      cardProgressMap.set(bookHash, {
        version: 1,
        bookHash,
        kind: "cards",
        eventId: `evt_${Date.now()}`,
        updatedAt: Date.now(),
        offset: pos.offset,
        chapterId: pos.chapterId,
        anchor: pos.anchor,
      });
      books = books.map((b) =>
        b.id === bookHash ? { ...b, readingProgress: pos.offset, lastView: "summary" } : b,
      );
    },
    async saveEpubProgress(bookHash, pos) {
      epubProgressMap.set(bookHash, {
        version: 1,
        bookHash,
        kind: "original",
        eventId: `evt_${Date.now()}`,
        updatedAt: Date.now(),
        offset: pos.offset,
        chapterIndex: pos.chapterIndex,
        text: pos.text,
        blockIndex: pos.blockIndex,
      });
      books = books.map((b) =>
        b.id === bookHash ? { ...b, readingProgress: pos.offset, lastView: "epub" } : b,
      );
    },
    async listHighlights(bookHash) {
      return [...(highlightsMap.get(bookHash) ?? [])];
    },
    async upsertHighlight(bookHash, input) {
      const existing = highlightsMap.get(bookHash) ?? [];
      const now = Date.now();
      const id = input.id ?? `hl_${now}_${Math.random().toString(36).slice(2, 6)}`;
      const prev = existing.find((h) => h.id === id);
      const record: SharedHighlightRecord = {
        id,
        bookHash,
        chapterId: input.chapterId,
        cfiRange: input.cfiRange,
        sourceId: input.sourceId ?? null,
        quote: input.quote,
        color: input.color as HighlightColor,
        createdAt: prev?.createdAt ?? new Date(now).toISOString(),
        updatedAt: now,
      };
      const next = prev
        ? existing.map((h) => (h.id === id ? record : h))
        : [...existing, record];
      highlightsMap.set(bookHash, next);
      return record;
    },
    async deleteHighlight(bookHash, highlightId) {
      const existing = highlightsMap.get(bookHash) ?? [];
      highlightsMap.set(
        bookHash,
        existing.filter((h) => h.id !== highlightId),
      );
    },

    getSyncStatus() {
      return { ...syncStatus };
    },
    subscribeSyncStatus(listener) {
      syncListeners.add(listener);
      return () => {
        syncListeners.delete(listener);
      };
    },
    async connectWebDav(username, _password) {
      syncStatus = {
        ...syncStatus,
        provider: "webdav",
        phase: "synced",
        connected: true,
        username: username.trim(),
        accountId: "demo-account-id",
        busy: false,
        lastSyncAt: Date.now(),
        progressText: "已连接坚果云",
        error: null,
      };
      emitSync();
      return { ...syncStatus };
    },
    async connectS3(params) {
      syncStatus = {
        ...syncStatus,
        provider: "s3",
        phase: "synced",
        connected: true,
        s3Endpoint: params.endpoint.trim(),
        s3Region: params.region.trim(),
        s3Bucket: params.bucket.trim(),
        s3Prefix: params.prefix?.trim() || "folio-sync",
        s3AccessKeyId: params.accessKeyId.trim(),
        hasS3SecretKey: true,
        accountId: "demo-s3-account-id",
        busy: false,
        lastSyncAt: Date.now(),
        progressText: "已连接 S3 对象存储",
        error: null,
      };
      emitSync();
      return { ...syncStatus };
    },
    async disconnectWebDav() {
      syncStatus = {
        ...syncStatus,
        phase: "disconnected",
        connected: false,
        username: "",
        accountId: "",
        busy: false,
        progressText: "未连接同步",
        error: null,
      };
      emitSync();
      return { ...syncStatus };
    },
    async triggerSync() {
      if (!syncStatus.connected) return { ...syncStatus };
      syncStatus = { ...syncStatus, phase: "syncing", busy: true, progressText: "正在同步…" };
      emitSync();
      await new Promise((r) => setTimeout(r, 450));
      syncStatus = {
        ...syncStatus,
        phase: "synced",
        busy: false,
        lastSyncAt: Date.now(),
        progressText: "同步完成",
        error: null,
      };
      emitSync();
      return { ...syncStatus };
    },

    async getSiYuanConfig() {
      return { ...siyuanConfig };
    },
    async configureSiYuan(serverUrl, token): Promise<NativeSiYuanConfigureResult> {
      const cleaned = serverUrl.trim() || DEFAULT_SIYUAN_SERVER_URL;
      const hasToken = token !== undefined && token.trim() !== "" ? true : siyuanConfig.hasToken;
      siyuanConfig = { serverUrl: cleaned, hasToken };
      if (cleaned.includes("unreachable")) {
        return {
          connected: false,
          serverUrl: cleaned,
          hasToken,
          error: "无法连接到思源笔记服务（演示模式）",
        };
      }
      return { connected: true, serverUrl: cleaned, hasToken };
    },
    async sendCardToSiYuan(input: MobileSendSiYuanInput): Promise<MobileSendSiYuanResult> {
      const topic = input.topicLabel || input.bookTitle;
      if (siyuanConfig.serverUrl.includes("unreachable")) {
        return {
          status: "unreachable",
          topic,
          unreachable: true,
          error: "未能连接手机思源笔记，请先唤醒思源后再试",
        };
      }
      if (!input.targetDocId && !input.forceCreateNew && input.topicLabel === "科学危机") {
        return {
          status: "ambiguous",
          topic,
          candidates: [
            {
              id: "20261128100000-cand001",
              title: "科学危机",
              hpath: "/读书笔记/科幻/科学危机",
              notebookName: "读书笔记",
            },
            {
              id: "20261128100000-cand002",
              title: "科学危机（物理哲学）",
              hpath: "/知识卡片/哲学/科学危机",
              notebookName: "知识卡片",
            },
          ],
        };
      }
      const dedupKey = `${input.bookHash}:${input.title}:${input.targetDocId ?? "auto"}`;
      if (!input.forceCreateNew && sentSiYuanKeys.has(dedupKey)) {
        return {
          status: "duplicate",
          topic,
          docId: input.targetDocId ?? "20261128100000-doc0001",
          docTitle: topic,
        };
      }
      sentSiYuanKeys.add(dedupKey);
      return {
        status: input.forceCreateNew ? "created" : "appended",
        topic,
        docId: input.targetDocId ?? "20261128100000-doc0001",
        blockId: "20261128223000-abc1234",
        docTitle: topic,
        hpath: `/读书笔记/${topic}`,
        databaseLinked: true,
      };
    },
    async openSiYuanApp() {
      return true;
    },
    async openSiYuanBlock() {
      return true;
    },

    async getAiConfig() {
      return { ...aiConfig };
    },
    async configureAi(params: NativeAiConfigureParams) {
      aiConfig = {
        provider: params.provider,
        baseUrl: params.baseUrl.trim() || DEFAULT_OPENAI_BASE_URL,
        modelId: params.modelId.trim() || "gpt-4.1-mini",
        hasApiKey:
          params.apiKey !== undefined ? params.apiKey.trim().length > 0 : aiConfig.hasApiKey,
      };
      return { ...aiConfig };
    },
    async testAiConnection(): Promise<NativeAiTestResult> {
      if (!aiConfig.hasApiKey) {
        return { ok: false, detail: "请先填写 API Key" };
      }
      return {
        ok: true,
        detail: `已连通 ${aiConfig.provider === "gemini" ? "Gemini 原生" : "OpenAI 兼容"} · ${aiConfig.modelId}`,
      };
    },
    async listChatSessions(bookHash) {
      return (sessionsByBook.get(bookHash) ?? []).map((s) => ({
        ...s,
        messages: s.messages.map((m) => ({ ...m })),
      }));
    },
    async createChatSession(input: CreateMobileAiSessionInput) {
      const now = new Date().toISOString();
      const session: MobileAiSession = {
        id: `mob_sess_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        bookHash: input.bookHash,
        origin: "mobile",
        readOnly: false,
        scope: input.scope,
        title: input.title,
        chapterId: input.chapterId ?? null,
        cardItemId: input.cardItemId ?? null,
        selectionQuote: input.selectionQuote ?? null,
        provider: aiConfig.provider,
        modelId: aiConfig.modelId,
        createdAt: now,
        updatedAt: now,
        messages: [],
      };
      const existing = sessionsByBook.get(input.bookHash) ?? [];
      sessionsByBook.set(input.bookHash, [session, ...existing]);
      books = books.map((b) =>
        b.id === input.bookHash ? { ...b, chatCount: existing.length + 1 } : b,
      );
      return { ...session };
    },
    async sendChatMessage(
      sessionId: string,
      content: string,
      callbacks?: SendMobileAiMessageCallbacks,
    ) {
      const streamId = `stream_${Date.now()}`;
      let targetSession: MobileAiSession | null = null;
      for (const list of sessionsByBook.values()) {
        const found = list.find((s) => s.id === sessionId);
        if (found) {
          targetSession = found;
          break;
        }
      }
      if (!targetSession) {
        callbacks?.onError?.("未找到对话会话");
        return { streamId, cancel: async () => {} };
      }

      const now = new Date().toISOString();
      const userMsg: MobileAiMessage = {
        id: `m_u_${Date.now()}`,
        role: "user",
        content,
        sourceIds: [],
        externalSources: [],
        createdAt: now,
      };
      targetSession.messages.push(userMsg);
      targetSession.updatedAt = now;

      const replyText =
        `结合当前阅读上下文来看，你提到的「${content.slice(0, 24)}」核心在于区分局部经验与系统边界。` +
        `参考原文可知[农场主假说](#book-source-src_ch1_b2_s0)，样本内的长期稳定性并不能排除外部结构性突变[感恩节事件](#book-source-src_ch1_b2_s1)。`;

      const chunks = Array.from(replyText);
      let cursor = 0;
      let fullText = "";

      const cancel = async () => {
        const timer = activeStreams.get(streamId);
        if (timer) {
          clearInterval(timer);
          activeStreams.delete(streamId);
          callbacks?.onError?.("已停止生成", true);
        }
      };

      const timer = setInterval(() => {
        if (cursor >= chunks.length) {
          clearInterval(timer);
          activeStreams.delete(streamId);
          const assistantMsg: MobileAiMessage = {
            id: `m_a_${Date.now()}`,
            role: "assistant",
            content: fullText,
            sourceIds: ["src_ch1_b2_s0", "src_ch1_b2_s1"],
            externalSources: [],
            createdAt: new Date().toISOString(),
          };
          targetSession!.messages.push(assistantMsg);
          targetSession!.updatedAt = assistantMsg.createdAt;
          callbacks?.onDone?.(assistantMsg, {
            ...targetSession!,
            messages: [...targetSession!.messages],
          });
          return;
        }
        const delta = chunks.slice(cursor, cursor + 3).join("");
        cursor += 3;
        fullText += delta;
        callbacks?.onDelta?.(delta, fullText);
      }, 36);

      activeStreams.set(streamId, timer);
      return { streamId, cancel };
    },
    async cancelChatStream(streamId: string) {
      const timer = activeStreams.get(streamId);
      if (timer) {
        clearInterval(timer);
        activeStreams.delete(streamId);
      }
    },
  };
}

const MobileServiceContext = createContext<MobileCoreService | null>(null);

export function MobileServiceProvider({
  service,
  children,
}: {
  service: MobileCoreService;
  children: ReactNode;
}) {
  return (
    <MobileServiceContext.Provider value={service}>
      {children}
    </MobileServiceContext.Provider>
  );
}

export function useMobileService(): MobileCoreService {
  const ctx = useContext(MobileServiceContext);
  if (!ctx) {
    throw new Error("useMobileService must be used inside MobileServiceProvider");
  }
  return ctx;
}

export function useOptionalMobileService(): MobileCoreService | null {
  return useContext(MobileServiceContext);
}
