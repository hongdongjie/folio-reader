export type ThemeMode = "sugar" | "light";
export type SummaryTitlePosition = "below" | "above";
export type SummaryTitleColorPreset =
  | "default"
  | "seagreen"
  | "olive"
  | "siyuan"
  | "sage"
  | "jade"
  | "pine";
export type SummaryTitleColor = SummaryTitleColorPreset | `#${string}`;
export type SummaryViewMode = "flow" | "card";
export type BookViewMode = "auto" | "summary" | "epub";
export type BookSourceFormat = "epub" | "markdown";
export type AiProvider = "antigravity" | "codex";
export type SummaryChannel = "antigravity" | "codex" | "gemini_web_zip";
export type SummaryTaskStatus =
  | "pending"
  | "running"
  | "ready"
  | "failed"
  | "interrupted"
  | "outdated";

export interface Book {
  id: string;
  fileHash: string;
  title: string;
  author: string;
  publisher: string;
  language: string;
  coverPath: string | null;
  epubPath: string;
  sourceFormat?: BookSourceFormat;
  groupName: string;
  completed: boolean;
  lastView: BookViewMode;
  readingProgress: number;
  epubCfi: string | null;
  summaryAnchor: SummaryReadingAnchor | null;
  indexedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
  /** Derived counts populated by list/get queries */
  totalChapters: number;
  summarizedChapters: number;
  cardCount: number;
}

export interface SummaryReadingAnchor {
  bookHash: string;
  chapterId: string;
  anchorId: string;
  offsetRatio: number;
}

export interface Chapter {
  id: string;
  bookId: string;
  spineIndex: number;
  spineHref: string;
  title: string;
  depth: number;
  fromToc: boolean;
  blockCount: number;
  summarized: boolean;
}

export interface SourceBlock {
  id: string;
  bookId: string;
  bookHash: string;
  chapterId: string;
  chapterIndex: number;
  chapterTitle: string;
  logicalChapterTitle: string;
  spineHref: string;
  blockIndex: number;
  sentenceIndex: number;
  occurrence: number;
  xpath: string;
  textQuote: string;
  textHash: string;
  cfiStart?: string | null;
  cfiEnd?: string | null;
}

export interface BookFigure {
  id: string;
  bookId: string;
  chapterId: string;
  spineIndex: number;
  afterBlockIndex: number;
  orderInGap: number;
  zipPath: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  alt: string;
  caption: string;
}

export interface SummaryCitation {
  /** Exact, unique substring ending at the cited sentence boundary inside body. */
  after: string;
  sourceIds: string[];
}

export interface SummaryItem {
  id: string;
  bookId: string;
  chapterId: string;
  taskId: string;
  sortOrder: number;
  level: 5 | 6;
  topicLabel: string;
  title: string;
  body: string;
  parentItemId: string | null;
  sourceIds: string[];
  relatedItemIds: string[];
  citations: SummaryCitation[];
  chatCount?: number;
}

export interface SummaryBatch {
  id: string;
  chapterId: string;
  kind: "extract" | "chapterMerge";
  sourceIds: string[];
  inputBatchIds: string[];
  status: "pending" | "running" | "ready";
  items: Omit<SummaryItem, "bookId" | "chapterId" | "taskId" | "sortOrder" | "chatCount">[];
}

export interface SummaryTask {
  id: string;
  bookId: string;
  bookHash: string;
  channel: SummaryChannel;
  modelId: string;
  reasoningEffort: string;
  promptHash: string;
  chapterIds: string[];
  batches: SummaryBatch[];
  status: SummaryTaskStatus;
  error: string | null;
  workspacePath: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ChatScope = "card" | "chapter" | "selection" | "book";

export interface ExternalSource {
  title: string;
  url: string;
}

export interface ChatSession {
  id: string;
  bookId: string;
  scope: ChatScope;
  title: string;
  chapterId: string | null;
  cardItemId: string | null;
  selectionQuote: string | null;
  provider: AiProvider;
  modelId: string;
  reasoningEffort: string;
  externalSessionId: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export type ChatAttachmentKind = "text" | "formula" | "image" | "mixed";

export type ChatAttachmentOrigin =
  | "summary_card"
  | "summary_flow"
  | "citation_peek"
  | "epub_reader"
  | "lightbox";

export interface ChatAttachment {
  id: string;
  kind: ChatAttachmentKind;
  /** Clean selected text (with LaTeX restored for inline/display math) */
  text?: string;
  /** Raw LaTeX source when kind === "formula" */
  latex?: string;
  displayMode?: boolean;
  /** Normalized EPUB zip path when sourced from an indexed EPUB figure */
  imageZipPath?: string;
  /** Persisted relative path under app data_dir (e.g. ai-workspaces/chat/<sid>/attachments/<id>.png) */
  imageRelativePath?: string;
  imageMimeType?: string;
  imageCaption?: string;
  sourceOrigin: ChatAttachmentOrigin;
  chapterId?: string;
  cardItemId?: string;
  sourceIds?: string[];
}

export interface ChatAttachmentInput {
  kind: ChatAttachmentKind;
  text?: string;
  latex?: string;
  displayMode?: boolean;
  /** Normalized EPUB zip path for direct backend extraction from the local EPUB archive */
  imageZipPath?: string;
  /** Bounded `data:image/...;base64,...` payload for iframe-extracted or rasterized images/SVGs */
  imageDataUrl?: string;
  imageCaption?: string;
  sourceOrigin: ChatAttachmentOrigin;
  chapterId?: string;
  cardItemId?: string;
  sourceIds?: string[];
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  sourceIds: string[];
  externalSources: ExternalSource[];
  attachments?: ChatAttachment[];
  createdAt: string;
}

export interface Highlight {
  id: string;
  bookId: string;
  chapterId: string;
  cfiRange: string;
  sourceId: string | null;
  quote: string;
  color: "amber" | "sage" | "sky";
  createdAt: string;
}

export interface TypographySettings {
  theme: ThemeMode;
  summaryViewMode: SummaryViewMode;
  showSummaryTitle: boolean;
  summaryTitlePosition: SummaryTitlePosition;
  summaryTitleColor: SummaryTitleColor;
  showTopicLabel: boolean;
  fontSize: number;
  citationFontSize: number;
  lineHeight: number;
  pageWidth: number;
  fontFamily: "serif" | "sans";
  epubLayout: "scroll" | "paginated-single" | "paginated-double";
}

export interface AiModelOption {
  id: string;
  displayName: string;
  defaultEffort: string;
  supportedEfforts: string[];
  isDefault: boolean;
}

export interface ProviderModelPref {
  modelId: string;
  reasoningEffort: string;
}

export interface SummaryDispatchPrefs {
  channel: SummaryChannel;
  antigravity: ProviderModelPref;
  codex: ProviderModelPref;
}

export interface SummaryRewritePrefs {
  provider: AiProvider;
  antigravity: ProviderModelPref;
  codex: ProviderModelPref;
}

/** 100% compatible with existing Android APK MobileSnapshot v1 contract */
export interface MobileSnapshotV1 {
  version: 1;
  book: {
    key: string;
    hash: string;
    title: string;
    format: "EPUB";
  };
  directory?: { id: string; title: string; chapterIndex: number }[];
  chapters: {
    id: string;
    title: string;
    items: {
      id: string;
      title: string;
      body: string;
      level: 5 | 6;
      topicLabel: string;
      sourceIds: string[];
      citations?: SummaryCitation[];
    }[];
  }[];
  sources: {
    id: string;
    bookHash: string;
    spineHref: string;
    chapterIndex: number;
    chapterTitle: string;
    logicalChapterTitle?: string;
    blockIndex: number;
    sentenceIndex: number;
    occurrence: number;
    xpath: string;
    textQuote: string;
  }[];
}

export interface SiYuanStatus {
  connected: boolean;
  serverUrl: string;
  autoBackfillOnCopy: boolean;
  hasToken?: boolean;
}

export interface WatchDirConfig {
  dirPath: string;
  enabled: boolean;
}

export interface AiProvidersStatus {
  antigravityReady: boolean;
  antigravityDetail: string;
  codexReady: boolean;
  codexDetail: string;
}

export type MobileSyncProvider = "webdav" | "s3";

export interface MobileSyncConfigView {
  provider: MobileSyncProvider;
  username: string;
  hasPassword: boolean;
  enabled: boolean;
  remoteDir: string;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3Prefix: string;
  s3AccessKeyId: string;
  hasS3SecretKey: boolean;
}

export interface MobileSyncStatus {
  available: boolean;
  phase: "idle" | "starting" | "syncing" | "synced" | "disconnected" | "warning" | "error";
  connected: boolean;
  busy: boolean;
  lastSync: string | null;
  error: string | null;
  warnings: string[];
  books: number;
  uploaded: number;
  cards: number;
}

export interface KoodoMigrationPreview {
  detectedPath: string | null;
  totalEpubBooks: number;
  alreadyImportedBooks: number;
  summarizedBooks: number;
  cardChatSessions: number;
}

export interface KoodoMigrationReport {
  importedBooks: number;
  skippedBooks: number;
  importedSummaries: number;
  importedChats: number;
  warnings: string[];
}
