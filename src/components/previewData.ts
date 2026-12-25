import type {
  AiModelOption,
  AiProvidersStatus,
  Book,
  Chapter,
  ChatMessage,
  ChatSession,
  KoodoMigrationPreview,
  MobileSyncConfigView,
  MobileSyncStatus,
  SiYuanStatus,
  SummaryItem,
  WatchDirConfig,
} from "@/contracts/domain";
import type { CitationPeekPayload, SourceBlockOrder } from "@/contracts/ipc";

export const PREVIEW_BOOKS: Book[] = [
  {
    id: "preview-debt",
    fileHash: "preview_debt_hash",
    title: "债务危机",
    author: "瑞·达利欧",
    publisher: "中信出版社",
    language: "zh-CN",
    coverPath: null,
    epubPath: "",
    sourceFormat: "epub",
    groupName: "",
    completed: false,
    lastView: "summary",
    readingProgress: 0.38,
    epubCfi: null,
    summaryAnchor: null,
    indexedAt: "2026-11-27T10:00:00Z",
    createdAt: "2026-11-20T10:00:00Z",
    updatedAt: "2026-11-27T10:00:00Z",
    lastOpenedAt: "2026-11-27T12:00:00Z",
    totalChapters: 4,
    summarizedChapters: 3,
    cardCount: 3,
  },
  {
    id: "preview-chip",
    fileHash: "preview_chip_hash",
    title: "芯片战争",
    author: "克里斯·米勒",
    publisher: "浙江人民出版社",
    language: "zh-CN",
    coverPath: null,
    epubPath: "",
    sourceFormat: "epub",
    groupName: "精读",
    completed: false,
    lastView: "auto",
    readingProgress: 0,
    epubCfi: null,
    summaryAnchor: null,
    indexedAt: "2026-11-26T10:00:00Z",
    createdAt: "2026-11-21T10:00:00Z",
    updatedAt: "2026-11-26T10:00:00Z",
    lastOpenedAt: null,
    totalChapters: 4,
    summarizedChapters: 1,
    cardCount: 0,
  },
  {
    id: "preview-santi",
    fileHash: "preview_santi_hash",
    title: "三体",
    author: "刘慈欣",
    publisher: "重庆出版社",
    language: "zh-CN",
    coverPath: null,
    epubPath: "",
    sourceFormat: "epub",
    groupName: "小说",
    completed: false,
    lastView: "epub",
    readingProgress: 0.24,
    epubCfi: null,
    summaryAnchor: null,
    indexedAt: "2026-11-25T10:00:00Z",
    createdAt: "2026-11-18T10:00:00Z",
    updatedAt: "2026-11-25T10:00:00Z",
    lastOpenedAt: "2026-11-25T10:00:00Z",
    totalChapters: 12,
    summarizedChapters: 0,
    cardCount: 0,
  },
];

export const PREVIEW_CHAPTERS: Record<string, Chapter[]> = {
  "preview-debt": [
    {
      id: "ch-debt-1",
      bookId: "preview-debt",
      spineIndex: 0,
      spineHref: "chapter1.xhtml",
      title: "1. 债务周期的模板",
      depth: 0,
      fromToc: true,
      blockCount: 142,
      summarized: true,
    },
    {
      id: "ch-debt-2",
      bookId: "preview-debt",
      spineIndex: 1,
      spineHref: "chapter2.xhtml",
      title: "2. 典型通缩性债务周期",
      depth: 0,
      fromToc: true,
      blockCount: 218,
      summarized: true,
    },
    {
      id: "ch-debt-3",
      bookId: "preview-debt",
      spineIndex: 2,
      spineHref: "chapter3.xhtml",
      title: "3. 通胀性衰退与货币危机",
      depth: 0,
      fromToc: true,
      blockCount: 184,
      summarized: true,
    },
    {
      id: "ch-debt-4",
      bookId: "preview-debt",
      spineIndex: 3,
      spineHref: "chapter4.xhtml",
      title: "4. 战争经济与债务重组",
      depth: 0,
      fromToc: true,
      blockCount: 165,
      summarized: false,
    },
  ],
  "preview-chip": [
    {
      id: "ch-chip-1",
      bookId: "preview-chip",
      spineIndex: 0,
      spineHref: "ch1.xhtml",
      title: "第 1 章 · 冷战与晶体管",
      depth: 0,
      fromToc: true,
      blockCount: 96,
      summarized: false,
    },
    {
      id: "ch-chip-2",
      bookId: "preview-chip",
      spineIndex: 1,
      spineHref: "ch2.xhtml",
      title: "第 2 章 · 硅谷的诞生",
      depth: 0,
      fromToc: true,
      blockCount: 112,
      summarized: false,
    },
    {
      id: "ch-chip-3",
      bookId: "preview-chip",
      spineIndex: 2,
      spineHref: "ch3.xhtml",
      title: "第 3 章 · 日本存储芯片崛起",
      depth: 0,
      fromToc: true,
      blockCount: 128,
      summarized: false,
    },
    {
      id: "ch-chip-4",
      bookId: "preview-chip",
      spineIndex: 3,
      spineHref: "ch4.xhtml",
      title: "第 4 章 · 台积电代工模式",
      depth: 0,
      fromToc: true,
      blockCount: 140,
      summarized: true,
    },
  ],
};

export const PREVIEW_SUMMARY_ITEMS: Record<string, SummaryItem[]> = {
  "preview-debt": [
    {
      id: "card-1",
      bookId: "preview-debt",
      chapterId: "ch-debt-2",
      taskId: "preview-task-1",
      sortOrder: 0,
      level: 5,
      topicLabel: "宏观机制",
      title: "去杠杆能否“和谐”取决于通缩与通胀力量的平衡",
      body: "当债务增速持续超过收入增速且利率逼近零下限时，常规货币政策会失去传导效力，经济转入去杠杆阶段。政策制定者手中有四类工具：财政紧缩、债务违约与重组、印钞与债务货币化，以及财富再分配。",
      parentItemId: null,
      sourceIds: ["src_preview_1", "src_preview_2"],
      relatedItemIds: ["card-2"],
      citations: [
        { after: "经济转入去杠杆阶段。", sourceIds: ["src_preview_1"] },
        { after: "以及财富再分配。", sourceIds: ["src_preview_2"] },
      ],
      chatCount: 2,
    },
    {
      id: "card-2",
      bookId: "preview-debt",
      chapterId: "ch-debt-2",
      taskId: "preview-task-1",
      sortOrder: 1,
      level: 6,
      topicLabel: "宏观机制",
      title: "前两种工具制造通缩，印钞负责对冲名义增长塌方",
      body: "单纯依靠紧缩与违约会导致收入萎缩速度快于债务缩减速度，结果债务与收入之比反而继续攀升。只有配合适度货币化使名义增长率高于名义利率，债务负担才能真正温和出清。",
      parentItemId: "card-1",
      sourceIds: ["src_preview_3"],
      relatedItemIds: ["card-1"],
      citations: [{ after: "反而继续攀升。", sourceIds: ["src_preview_3"] }],
      chatCount: 0,
    },
    {
      id: "card-3",
      bookId: "preview-debt",
      chapterId: "ch-debt-2",
      taskId: "preview-task-1",
      sortOrder: 2,
      level: 5,
      topicLabel: "泡沫识别",
      title: "泡沫见顶前的三个高频微观信号",
      body: "泡沫顶部通常同时出现三项微观特征：市场用线性外推把过去几年的高回报当成未来常态、大量缺乏经验的新买家涌入，同时借短买长的杠杆期限错配显著拉大。",
      parentItemId: null,
      sourceIds: ["src_preview_1"],
      relatedItemIds: [],
      citations: [{ after: "杠杆期限错配显著拉大。", sourceIds: ["src_preview_1"] }],
      chatCount: 0,
    },
  ],
};

export const PREVIEW_PEEKS: Record<string, CitationPeekPayload> = {
  src_preview_1: {
    chapterTitle: "第 2 章 · 典型通缩性债务周期",
    sourceBlock: {
      id: "src_preview_1",
      bookId: "preview-debt",
      bookHash: "preview_debt_hash",
      chapterId: "ch-debt-2",
      chapterIndex: 1,
      chapterTitle: "第 2 章 · 典型通缩性债务周期",
      logicalChapterTitle: "2. 典型通缩性债务周期",
      spineHref: "chapter2.xhtml",
      blockIndex: 12,
      sentenceIndex: 41,
      occurrence: 0,
      xpath: "/html/body/p[12]",
      textQuote:
        "当债务增速持续超过收入增速、且短期利率逼近 0% 下限时，常规降息刺激就会失去传导效力，经济必然转入痛苦的去杠杆阶段。",
      textHash: "hash1",
    },
    surroundingBlocks: [
      {
        id: "src_preview_0",
        bookId: "preview-debt",
        bookHash: "preview_debt_hash",
        chapterId: "ch-debt-2",
        chapterIndex: 1,
        chapterTitle: "第 2 章 · 典型通缩性债务周期",
        logicalChapterTitle: "2. 典型通缩性债务周期",
        spineHref: "chapter2.xhtml",
        blockIndex: 11,
        sentenceIndex: 40,
        occurrence: 0,
        xpath: "/html/body/p[11]",
        textQuote:
          "在大规模债务周期的顶部，债务偿还成本与收入之比达到临界点，央行通常会通过持续降息来刺激信贷扩张。",
        textHash: "hash0",
      },
      {
        id: "src_preview_1",
        bookId: "preview-debt",
        bookHash: "preview_debt_hash",
        chapterId: "ch-debt-2",
        chapterIndex: 1,
        chapterTitle: "第 2 章 · 典型通缩性债务周期",
        logicalChapterTitle: "2. 典型通缩性债务周期",
        spineHref: "chapter2.xhtml",
        blockIndex: 12,
        sentenceIndex: 41,
        occurrence: 0,
        xpath: "/html/body/p[12]",
        textQuote:
          "当债务增速持续超过收入增速、且短期利率逼近 0% 下限时，常规降息刺激就会失去传导效力，经济必然转入痛苦的去杠杆阶段。",
        textHash: "hash1",
      },
      {
        id: "src_preview_1b",
        bookId: "preview-debt",
        bookHash: "preview_debt_hash",
        chapterId: "ch-debt-2",
        chapterIndex: 1,
        chapterTitle: "第 2 章 · 典型通缩性债务周期",
        logicalChapterTitle: "2. 典型通缩性债务周期",
        spineHref: "chapter2.xhtml",
        blockIndex: 12,
        sentenceIndex: 42,
        occurrence: 0,
        xpath: "/html/body/p[12]",
        textQuote: "此时市场往往同时呈现预期线性外推与期限错配扩大的微观特征。",
        textHash: "hash1b",
      },
    ],
  },
  src_preview_2: {
    chapterTitle: "第 2 章 · 典型通缩性债务周期",
    sourceBlock: {
      id: "src_preview_2",
      bookId: "preview-debt",
      bookHash: "preview_debt_hash",
      chapterId: "ch-debt-2",
      chapterIndex: 1,
      chapterTitle: "第 2 章 · 典型通缩性债务周期",
      logicalChapterTitle: "2. 典型通缩性债务周期",
      spineHref: "chapter2.xhtml",
      blockIndex: 15,
      sentenceIndex: 57,
      occurrence: 0,
      xpath: "/html/body/p[15]",
      textQuote:
        "历史上所有政策制定者能动用的去杠杆工具都归结为四类：削减支出的财政紧缩、债务违约与重组、央行印钞与债务货币化，以及通过税收或转移支付进行的财富再分配。",
      textHash: "hash2",
    },
    surroundingBlocks: [
      {
        id: "src_preview_2a",
        bookId: "preview-debt",
        bookHash: "preview_debt_hash",
        chapterId: "ch-debt-2",
        chapterIndex: 1,
        chapterTitle: "第 2 章 · 典型通缩性债务周期",
        logicalChapterTitle: "2. 典型通缩性债务周期",
        spineHref: "chapter2.xhtml",
        blockIndex: 14,
        sentenceIndex: 56,
        occurrence: 0,
        xpath: "/html/body/p[14]",
        textQuote: "面对已经形成的过度负债，没有单一措施能够独立化解危机。",
        textHash: "hash2a",
      },
      {
        id: "src_preview_2",
        bookId: "preview-debt",
        bookHash: "preview_debt_hash",
        chapterId: "ch-debt-2",
        chapterIndex: 1,
        chapterTitle: "第 2 章 · 典型通缩性债务周期",
        logicalChapterTitle: "2. 典型通缩性债务周期",
        spineHref: "chapter2.xhtml",
        blockIndex: 15,
        sentenceIndex: 57,
        occurrence: 0,
        xpath: "/html/body/p[15]",
        textQuote:
          "历史上所有政策制定者能动用的去杠杆工具都归结为四类：削减支出的财政紧缩、债务违约与重组、央行印钞与债务货币化，以及通过税收或转移支付进行的财富再分配。",
        textHash: "hash2",
      },
    ],
  },
  src_preview_3: {
    chapterTitle: "第 2 章 · 典型通缩性债务周期",
    sourceBlock: {
      id: "src_preview_3",
      bookId: "preview-debt",
      bookHash: "preview_debt_hash",
      chapterId: "ch-debt-2",
      chapterIndex: 1,
      chapterTitle: "第 2 章 · 典型通缩性债务周期",
      logicalChapterTitle: "2. 典型通缩性债务周期",
      spineHref: "chapter2.xhtml",
      blockIndex: 19,
      sentenceIndex: 70,
      occurrence: 0,
      xpath: "/html/body/p[19]",
      textQuote:
        "单纯依靠紧缩与违约会造成收入萎缩速度快于债务名义缩减速度，最终导致债务与收入之比反而继续攀升，形成自我强化的通缩螺旋。",
      textHash: "hash3",
    },
    surroundingBlocks: [
      {
        id: "src_preview_3a",
        bookId: "preview-debt",
        bookHash: "preview_debt_hash",
        chapterId: "ch-debt-2",
        chapterIndex: 1,
        chapterTitle: "第 2 章 · 典型通缩性债务周期",
        logicalChapterTitle: "2. 典型通缩性债务周期",
        spineHref: "chapter2.xhtml",
        blockIndex: 18,
        sentenceIndex: 69,
        occurrence: 0,
        xpath: "/html/body/p[18]",
        textQuote: "很多人直觉上认为减少开支就能降低债务负担，但在宏观层面，一个人的支出正是另一个人的收入。",
        textHash: "hash3a",
      },
      {
        id: "src_preview_3",
        bookId: "preview-debt",
        bookHash: "preview_debt_hash",
        chapterId: "ch-debt-2",
        chapterIndex: 1,
        chapterTitle: "第 2 章 · 典型通缩性债务周期",
        logicalChapterTitle: "2. 典型通缩性债务周期",
        spineHref: "chapter2.xhtml",
        blockIndex: 19,
        sentenceIndex: 70,
        occurrence: 0,
        xpath: "/html/body/p[19]",
        textQuote:
          "单纯依靠紧缩与违约会造成收入萎缩速度快于债务名义缩减速度，最终导致债务与收入之比反而继续攀升，形成自我强化的通缩螺旋。",
        textHash: "hash3",
      },
    ],
  },
};

export const PREVIEW_SOURCE_ORDER: Record<string, Record<string, SourceBlockOrder>> = (() => {
  const byBook = new Map<
    string,
    Map<
      string,
      { id: string; chapterId: string; chapterIndex: number; blockIndex: number; sentenceIndex: number; occurrence: number }
    >
  >();
  for (const peek of Object.values(PREVIEW_PEEKS)) {
    const blocks =
      peek.surroundingBlocks.length > 0 ? peek.surroundingBlocks : [peek.sourceBlock];
    for (const blk of blocks) {
      let map = byBook.get(blk.bookId);
      if (!map) {
        map = new Map();
        byBook.set(blk.bookId, map);
      }
      if (!map.has(blk.id)) {
        map.set(blk.id, {
          id: blk.id,
          chapterId: blk.chapterId,
          chapterIndex: blk.chapterIndex,
          blockIndex: blk.blockIndex,
          sentenceIndex: blk.sentenceIndex,
          occurrence: blk.occurrence,
        });
      }
    }
  }
  const out: Record<string, Record<string, SourceBlockOrder>> = {};
  for (const [bookId, blockMap] of byBook.entries()) {
    const sorted = Array.from(blockMap.values()).sort(
      (a, b) =>
        a.chapterIndex - b.chapterIndex ||
        a.blockIndex - b.blockIndex ||
        a.sentenceIndex - b.sentenceIndex ||
        a.occurrence - b.occurrence,
    );
    const seqByChapter = new Map<string, number>();
    const bookOrder: Record<string, SourceBlockOrder> = {};
    for (const blk of sorted) {
      const seq = seqByChapter.get(blk.chapterId) ?? 0;
      seqByChapter.set(blk.chapterId, seq + 1);
      bookOrder[blk.id] = { chapterId: blk.chapterId, orderIndex: seq };
    }
    out[bookId] = bookOrder;
  }
  return out;
})();

export const PREVIEW_CHAT_SESSIONS: ChatSession[] = [
  {
    id: "preview-session-card-1",
    bookId: "preview-debt",
    scope: "card",
    title: "去杠杆能否“和谐”取决于通缩与通胀力量的平衡",
    chapterId: "ch-debt-2",
    cardItemId: "card-1",
    selectionQuote: null,
    provider: "antigravity",
    modelId: "gemini-4-neon",
    reasoningEffort: "high",
    externalSessionId: null,
    createdAt: "2026-11-27T11:00:00Z",
    updatedAt: "2026-11-27T11:05:00Z",
    messageCount: 2,
  },
];

export const PREVIEW_CHAT_MESSAGES: Record<string, ChatMessage[]> = {
  "preview-session-card-1": [
    {
      id: "preview-msg-1",
      sessionId: "preview-session-card-1",
      role: "user",
      content: "1930 年代大萧条和 2008 年相比，核心区别在于印钞介入时机吗？",
      sourceIds: [],
      externalSources: [],
      createdAt: "2026-11-27T11:00:00Z",
    },
    {
      id: "preview-msg-2",
      sessionId: "preview-session-card-1",
      role: "assistant",
      content:
        "是的。2008 年政策端在流动性冻结后数月内即启动资产购买，对冲了通缩缺口[1]；而 1930–1932 年长期维持紧缩与金本位约束，使债务/收入比逆势恶化[2]。",
      sourceIds: ["src_preview_2", "src_preview_3"],
      externalSources: [],
      createdAt: "2026-11-27T11:01:00Z",
    },
  ],
};

export const PREVIEW_MODELS: Record<"antigravity" | "codex", AiModelOption[]> = {
  antigravity: [
    {
      id: "gemini-4-neon",
      displayName: "Gemini 4 Neon",
      defaultEffort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      isDefault: true,
    },
    {
      id: "claude-sonnet-5-5",
      displayName: "Claude Sonnet 5.5",
      defaultEffort: "high",
      supportedEfforts: ["low", "medium", "high"],
      isDefault: false,
    },
  ],
  codex: [
    {
      id: "gpt-6-luna",
      displayName: "GPT-6-Luna",
      defaultEffort: "medium",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      isDefault: true,
    },
    {
      id: "gpt-5.6-terra",
      displayName: "GPT-5.6-Terra",
      defaultEffort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      isDefault: false,
    },
  ],
};

export const PREVIEW_PROVIDERS_STATUS: AiProvidersStatus = {
  antigravityReady: true,
  antigravityDetail: "预览模式（桌面端通过标准 agy.exe acp 连接）",
  codexReady: true,
  codexDetail: "预览模式（桌面端通过 Codex App Server 连接）",
};

export const PREVIEW_WATCH_DIR: WatchDirConfig = {
  dirPath: "~/Downloads",
  enabled: true,
};

export const PREVIEW_SIYUAN_STATUS: SiYuanStatus = {
  connected: false,
  serverUrl: "http://127.0.0.1:6806",
  autoBackfillOnCopy: true,
  hasToken: false,
};

export const PREVIEW_MOBILE_CONFIG: MobileSyncConfigView = {
  provider: "s3",
  username: "",
  hasPassword: false,
  enabled: false,
  remoteDir: "/folio-sync",
  s3Endpoint: "https://s3.cn-east-1.qiniucs.com",
  s3Region: "cn-east-1",
  s3Bucket: "",
  s3Prefix: "folio-sync",
  s3AccessKeyId: "",
  hasS3SecretKey: false,
};

export const PREVIEW_MOBILE_STATUS: MobileSyncStatus = {
  available: false,
  phase: "idle",
  connected: false,
  busy: false,
  lastSync: null,
  error: null,
  warnings: [],
  books: 0,
  uploaded: 0,
  cards: 0,
};

export const PREVIEW_MIGRATION: KoodoMigrationPreview = {
  detectedPath: null,
  totalEpubBooks: 0,
  alreadyImportedBooks: 0,
  summarizedBooks: 0,
  cardChatSessions: 0,
};
