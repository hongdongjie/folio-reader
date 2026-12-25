/**
 * Folio Mobile — Frozen Cross-Platform Contracts (Stage 0 Single Source of Truth)
 *
 * Strictly aligned with:
 * - MOBILE_PRD_AND_SWARM_SPEC.md (Sections 3.1, 3.2, 3.3)
 * - src-tauri/src/sync/mobile.rs (backward-compatible library-v2, MobileSnapshotV1, progress/)
 * - src/contracts/domain.ts & src/contracts/ipc.ts
 *
 * DO NOT modify frozen wire field names unilaterally. Any cross-platform contract change
 * must be coordinated through the Swarm Coordinator.
 */

// =============================================================================
// 1. Protocol Constants & Guardrails
// =============================================================================

export const MAX_EPUB_BYTES = 150 * 1024 * 1024;
export const MAX_CARDS_BYTES = 16 * 1024 * 1024;
export const MAX_DESKTOP_CHATS_BYTES = 8 * 1024 * 1024;
export const MAX_STATE_DOC_BYTES = 4 * 1024 * 1024;
export const MAX_LIBRARY_BOOKS = 10_000;
export const MAX_FUTURE_CLOCK_SKEW_MS = 300_000;

export const REMOTE_ROOT_DIR = "/AI阅读卡片";
export const REMOTE_LIBRARY_MANIFEST_PATH = "/AI阅读卡片/library-v2.json";
export const REMOTE_EXT_MANIFEST_PATH = "/AI阅读卡片/folio-ext-v1.json";
export const REMOTE_PROGRESS_DIR = "/AI阅读卡片/progress";
export const REMOTE_STATE_DIR = "/AI阅读卡片/state";

export const NUTSTORE_WEBDAV_BASE = "https://dav.jianguoyun.com/dav/";
export const DEFAULT_SIYUAN_SERVER_URL = "http://127.0.0.1:6806";
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export const MD5_HEX_PATTERN = /^[0-9a-f]{32}$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const DEVICE_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
export const SIYUAN_BLOCK_ID_PATTERN = /^[0-9]{14}-[a-z0-9]{7}$/;

// =============================================================================
// 2. Existing Backward-Compatible WebDAV Sync Contracts
//    (100% compatible with desktop mobile.rs & legacy Android APK)
// =============================================================================

export interface LibraryManifestEntry {
  id: string; // 32-char lowercase MD5
  title: string;
  bytes: number;
  epubRevision: string; // 64-char lowercase SHA-256
  cardsRevision: string; // 64-char lowercase SHA-256
  epubFile: string; // "book-<md5>-<sha256>.epub"
  cardsFile: string; // "cards-<md5>-<sha256>.json"
  cards: number;
  chapters: number;
}

export interface LibraryManifestV2 {
  version: 2;
  books: LibraryManifestEntry[];
}

export interface SummaryCitation {
  /** Exact, unique substring ending at the cited sentence boundary inside body. */
  after: string;
  sourceIds: string[];
}

export interface MobileSnapshotBook {
  key: string;
  hash: string;
  title: string;
  format: "EPUB";
}

export interface MobileSnapshotDirectoryEntry {
  id: string;
  title: string;
  chapterIndex: number;
}

export interface MobileSnapshotItem {
  id: string;
  title: string;
  body: string;
  level: 5 | 6;
  topicLabel: string;
  sourceIds: string[];
  citations?: SummaryCitation[];
}

export interface MobileSnapshotChapter {
  id: string;
  title: string;
  items: MobileSnapshotItem[];
}

export interface MobileSnapshotSource {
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
}

export interface MobileSnapshotV1 {
  version: 1;
  book: MobileSnapshotBook;
  directory?: MobileSnapshotDirectoryEntry[];
  chapters: MobileSnapshotChapter[];
  sources: MobileSnapshotSource[];
}

export type ProgressPositionKind = "cards" | "original";

export interface ProgressPosition {
  version: 1;
  bookHash: string; // 32-char lowercase MD5
  kind: ProgressPositionKind;
  eventId: string;
  updatedAt: number; // epoch ms
  offset: number; // 0..1
  chapterId?: string;
  anchor?: string;
  chapterIndex?: number;
  text?: string;
  blockIndex?: number;
}

export interface ProgressDocument {
  version: 1;
  positions: Record<string, ProgressPosition>; // key = `${bookHash}:${kind}`
}

// =============================================================================
// 3. New Frozen Folio Mobile Sync Schemas (Spec Section 3.2)
// =============================================================================

/** `/AI阅读卡片/folio-ext-v1.json` */
export interface FolioMobileExtBookEntry {
  id: string; // 32-char lowercase MD5 (matches library-v2.json entry.id)
  author: string;
  groupName: string;
  completed: boolean;
  desktopChatsRevision?: string; // 64-char lowercase SHA-256
  desktopChatsFile?: string; // "desktop-chats-<md5>-<sha256>.json"
  chatCount: number;
}

export interface FolioMobileExtManifestV1 {
  version: 1;
  updatedAt: number; // epoch ms
  books: FolioMobileExtBookEntry[];
}

/** `/AI阅读卡片/desktop-chats-<md5>-<sha256>.json` */
export interface DesktopChatMessageSnapshot {
  id: string;
  role: "user" | "assistant";
  content: string;
  sourceIds: string[];
  externalSources: { title: string; url: string }[];
  createdAt: string;
}

export type ChatSessionScope = "card" | "chapter" | "selection" | "book";
export type MobileNewChatScope = "card" | "chapter" | "selection";

export interface DesktopChatSessionSnapshot {
  id: string;
  scope: ChatSessionScope;
  title: string;
  chapterId: string | null;
  cardItemId: string | null;
  selectionQuote: string | null;
  provider: string;
  modelId: string;
  createdAt: string;
  updatedAt: string;
  messages: DesktopChatMessageSnapshot[];
}

export interface DesktopChatsSnapshotV1 {
  version: 1;
  bookHash: string; // 32-char lowercase MD5
  sessions: DesktopChatSessionSnapshot[];
}

/** `/AI阅读卡片/state/state-<deviceId>.json` */
export type HighlightColor = "amber" | "sage" | "sky";

export interface SharedHighlightRecord {
  id: string;
  bookHash: string; // 32-char lowercase MD5
  chapterId: string;
  cfiRange: string;
  sourceId: string | null;
  quote: string;
  color: HighlightColor;
  createdAt: string;
  updatedAt: number; // epoch ms, LWW for color change & delete tombstone
  deleted?: boolean;
}

export interface SharedBookMetaRecord {
  bookHash: string; // 32-char lowercase MD5
  groupName: string;
  completed: boolean;
  updatedAt: number; // epoch ms
  eventId: string;
}

export interface SharedSiYuanBindingPayload {
  avID: string;
  avBlockID: string;
  avName: string;
  box: string;
  hpath: string;
  rootId?: string | null;
}

export interface SharedSiYuanBindingRecord {
  bookHash: string; // 32-char lowercase MD5
  binding?: SharedSiYuanBindingPayload | null;
  topicMemory: Record<string, string>; // topic -> docId
  updatedAt: number; // epoch ms
  eventId: string;
}

export interface MobileDeviceStateDocV1 {
  version: 1;
  deviceId: string;
  highlights: Record<string, SharedHighlightRecord>; // key = highlight.id
  bookMeta: Record<string, SharedBookMetaRecord>; // key = bookHash
  siyuanBindings: Record<string, SharedSiYuanBindingRecord>; // key = bookHash
}

// =============================================================================
// 4. Android Native Bridge ABI (`window.FolioNative`, Spec Section 3.3)
// =============================================================================

export type MobileAiProvider = "openai" | "gemini";

export interface MobileAiWireMessage {
  role: "user" | "assistant";
  content: string;
}

export interface NativeAppearanceParams {
  dark: boolean;
  bgHex: string;
}

export interface NativeDeviceInfo {
  appVersion: string;
  versionCode: number;
  androidSdk: number;
  webViewVersion: string;
  deviceModel: string;
}

export type MobileSyncProvider = "webdav" | "s3";

export interface NativeWebDavStatus {
  provider?: MobileSyncProvider;
  username: string;
  accountId: string;
  connected: boolean;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  hasS3SecretKey?: boolean;
}

export interface NativeWebDavConnectParams {
  provider?: MobileSyncProvider;
  username?: string;
  password?: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
}

export type NativeWebDavMethod = "GET" | "PUT" | "PROPFIND" | "MKCOL";

export interface NativeWebDavRequestParams {
  accountId: string;
  path: string;
  method: NativeWebDavMethod;
  body?: string;
  headers?: Record<string, string>;
}

export interface NativeWebDavResponse {
  status: number;
  body?: string;
  downloadUrl?: string;
  etag?: string;
}

export interface NativeSiYuanConfig {
  serverUrl: string;
  hasToken: boolean;
}

export interface NativeSiYuanConfigureParams {
  serverUrl: string;
  token?: string;
}

export interface NativeSiYuanConfigureResult {
  connected: boolean;
  serverUrl: string;
  hasToken: boolean;
  error?: string;
}

export interface NativeSiYuanRequestParams {
  endpoint: string;
  bodyJson: string;
}

export interface NativeSiYuanUploadAssetParams {
  filename: string;
  mimeType: string;
  base64Data: string;
}

export interface NativeSiYuanResponse {
  ok: boolean;
  status: number;
  body?: string;
  code?: "UNREACHABLE" | "TIMEOUT" | "HTTP_ERROR" | "INVALID_CONFIG" | string;
}

export interface NativeAiConfig {
  provider: MobileAiProvider;
  baseUrl: string;
  modelId: string;
  hasApiKey: boolean;
}

export interface NativeAiConfigureParams {
  provider: MobileAiProvider;
  baseUrl: string;
  modelId: string;
  apiKey?: string;
}

export interface NativeAiTestResult {
  ok: boolean;
  detail: string;
}

export interface NativeAiStreamStartParams {
  streamId: string;
  systemPrompt: string;
  messages: MobileAiWireMessage[];
  maxTokens?: number;
}

export interface FolioNativeActionMap {
  appearance: {
    req: NativeAppearanceParams;
    res: { ok: true };
  };
  copyText: {
    req: { text: string };
    res: { ok: true };
  };
  getDeviceInfo: {
    req: Record<string, never>;
    res: NativeDeviceInfo;
  };
  webdavStatus: {
    req: Record<string, never>;
    res: NativeWebDavStatus;
  };
  webdavConnect: {
    req: NativeWebDavConnectParams;
    res: NativeWebDavStatus;
  };
  webdavDisconnect: {
    req: Record<string, never>;
    res: { ok: true };
  };
  webdavRequest: {
    req: NativeWebDavRequestParams;
    res: NativeWebDavResponse;
  };
  siyuanGetConfig: {
    req: Record<string, never>;
    res: NativeSiYuanConfig;
  };
  siyuanConfigure: {
    req: NativeSiYuanConfigureParams;
    res: NativeSiYuanConfigureResult;
  };
  siyuanRequest: {
    req: NativeSiYuanRequestParams;
    res: NativeSiYuanResponse;
  };
  siyuanUploadAsset: {
    req: NativeSiYuanUploadAssetParams;
    res: NativeSiYuanResponse;
  };
  siyuanOpenApp: {
    req: Record<string, never>;
    res: { launched: boolean };
  };
  siyuanOpenBlock: {
    req: { blockId: string };
    res: { launched: boolean };
  };
  aiGetConfig: {
    req: Record<string, never>;
    res: NativeAiConfig;
  };
  aiConfigure: {
    req: NativeAiConfigureParams;
    res: NativeAiConfig;
  };
  aiTestConnection: {
    req: Record<string, never>;
    res: NativeAiTestResult;
  };
  aiStreamStart: {
    req: NativeAiStreamStartParams;
    res: { started: true };
  };
  aiStreamCancel: {
    req: { streamId: string };
    res: { ok: true };
  };
}

export type FolioNativeAction = keyof FolioNativeActionMap;

/**
 * Standard JSON envelope passed by Java to `window.__folioNativeReply(requestId, resultJson)`.
 */
export type FolioNativeReply<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

/**
 * Native -> JS push events dispatched via `window.__folioNativeEvent(eventName, payloadJson)`.
 */
export interface FolioNativeEventMap {
  "ai-stream-delta": {
    streamId: string;
    delta: string;
  };
  "ai-stream-done": {
    streamId: string;
    finishReason?: string;
  };
  "ai-stream-error": {
    streamId: string;
    error: string;
    code?: string;
    cancelled?: boolean;
  };
  "app-resume": {
    timestamp: number;
  };
  "network-online": {
    timestamp: number;
  };
  "insets-changed": {
    top: number;
    bottom: number;
    left: number;
    right: number;
    imeBottom: number;
  };
}

export type FolioNativeEventName = keyof FolioNativeEventMap;

export interface FolioNativeJavascriptInterface {
  call(requestId: string, action: string, payloadJson: string): void;
}

declare global {
  interface Window {
    FolioNative?: FolioNativeJavascriptInterface;
    __folioNativeReply?: (requestId: string, resultJson: string) => void;
    __folioNativeEvent?: (eventName: string, payloadJson: string) => void;
    __folioHandleBack?: () => boolean;
  }
}

// =============================================================================
// 5. Shared Mobile App Domain & Service Interfaces (mobile-core <-> mobile-ui)
// =============================================================================

export type MobileThemePreference = "system" | "sugar" | "light" | "dark";
export type MobileResolvedTheme = "sugar" | "light" | "dark";
export type MobileEpubLayout = "scroll" | "paginated";
export type MobileFontFamily = "serif" | "sans";
export type MobileShelfViewMode = "grid" | "list";
export type MobileShelfSortMode = "recent" | "title" | "author" | "added";
export type MobileBookView = "summary" | "epub";

export interface MobileReaderSettings {
  theme: MobileThemePreference;
  fontSize: number; // 14..26
  citationFontSize: number; // 13..24
  lineHeight: number; // 1.4..2.3
  fontFamily: MobileFontFamily;
  epubLayout: MobileEpubLayout;
  showSummaryTitle: boolean; // default true
  showTopicLabel: boolean; // default false
  showCitations: boolean; // default true
  shelfViewMode: MobileShelfViewMode; // default "grid"
  shelfSortMode: MobileShelfSortMode; // default "recent"
  autoSyncEnabled: boolean; // default true
  autoSyncIntervalMinutes: number; // default 5 (valid range 1..60)
}

export const DEFAULT_MOBILE_READER_SETTINGS: MobileReaderSettings = {
  theme: "system",
  fontSize: 17,
  citationFontSize: 16,
  lineHeight: 1.75,
  fontFamily: "serif",
  epubLayout: "scroll",
  showSummaryTitle: true,
  showTopicLabel: false,
  showCitations: true,
  shelfViewMode: "grid",
  shelfSortMode: "recent",
  autoSyncEnabled: true,
  autoSyncIntervalMinutes: 5,
};

export interface MobileBookRecord {
  id: string; // 32-char lowercase MD5 (bookHash)
  title: string;
  author: string;
  bytes: number;
  epubRevision: string;
  cardsRevision: string;
  desktopChatsRevision?: string;
  cardsCount: number;
  chaptersCount: number;
  chatCount: number;
  groupName: string;
  completed: boolean;
  coverDataUrl: string | null;
  lastView: MobileBookView;
  readingProgress: number; // 0..1
  lastOpenedAt: number | null; // epoch ms
  addedAt: number; // epoch ms
  hasEpub: boolean;
  hasSnapshot: boolean;
}

export interface MobileBookDetail {
  book: MobileBookRecord;
  snapshot: MobileSnapshotV1 | null;
  cardProgress: ProgressPosition | null;
  epubProgress: ProgressPosition | null;
  highlights: SharedHighlightRecord[];
  siyuanBinding: SharedSiYuanBindingRecord | null;
}

export type MobileSyncPhase =
  | "idle"
  | "disconnected"
  | "syncing"
  | "synced"
  | "warning"
  | "error";

export interface MobileSyncStatusState {
  phase: MobileSyncPhase;
  provider?: MobileSyncProvider;
  connected: boolean;
  username: string;
  accountId: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  hasS3SecretKey?: boolean;
  busy: boolean;
  lastSyncAt: number | null;
  progressText: string;
  error: string | null;
  warnings: string[];
  booksCount: number;
}

export interface MobileCitationPeek {
  source: MobileSnapshotSource;
  surrounding: MobileSnapshotSource[];
  chapterTitle: string;
}

export interface MobileSearchHit {
  kind: "summary" | "source";
  bookHash: string;
  chapterId: string;
  chapterTitle: string;
  itemId?: string;
  sourceId?: string;
  title: string;
  snippet: string;
}

export interface MobileSiYuanCandidate {
  id: string;
  title: string;
  hpath: string;
  notebookName: string;
}

export interface MobileSendSiYuanInput {
  bookHash: string;
  bookTitle: string;
  title: string;
  body: string;
  topicLabel: string;
  level?: 5 | 6;
  targetDocId?: string;
  forceCreateNew?: boolean;
}

export interface MobileSendSiYuanResult {
  status: "created" | "appended" | "duplicate" | "ambiguous" | "unreachable" | "error";
  topic: string;
  docId?: string;
  blockId?: string;
  docTitle?: string;
  hpath?: string;
  databaseLinked?: boolean;
  candidates?: MobileSiYuanCandidate[];
  error?: string;
  unreachable?: boolean;
}

export interface MobileAiMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  sourceIds: string[];
  externalSources: { title: string; url: string }[];
  createdAt: string;
  streaming?: boolean;
}

export interface MobileAiSession {
  id: string;
  bookHash: string;
  origin: "desktop" | "mobile";
  readOnly: boolean;
  scope: ChatSessionScope;
  title: string;
  chapterId: string | null;
  cardItemId: string | null;
  selectionQuote: string | null;
  provider: string;
  modelId: string;
  createdAt: string;
  updatedAt: string;
  messages: MobileAiMessage[];
}

export interface CreateMobileAiSessionInput {
  bookHash: string;
  scope: MobileNewChatScope;
  title: string;
  chapterId?: string | null;
  cardItemId?: string | null;
  selectionQuote?: string | null;
  /** Optional chapter/surrounding plain text provided by EPUB reader for selection/chapter scopes. */
  contextExcerpt?: string;
}

export interface SendMobileAiMessageCallbacks {
  onDelta?: (delta: string, fullText: string) => void;
  onDone?: (message: MobileAiMessage, session: MobileAiSession) => void;
  onError?: (error: string, cancelled?: boolean) => void;
}

/**
 * Unified service surface implemented by `mobile-core` (`mobile/web/src/core/index.ts`)
 * and consumed by `mobile-ui`.
 */
export interface MobileCoreService {
  // Lifecycle & Settings
  init(): Promise<void>;
  getSettings(): Promise<MobileReaderSettings>;
  updateSettings(patch: Partial<MobileReaderSettings>): Promise<MobileReaderSettings>;
  getDeviceInfo(): Promise<NativeDeviceInfo>;
  setAppearance(dark: boolean, bgHex: string): Promise<void>;
  copyText(text: string): Promise<void>;

  // Bookshelf & Offline Book Data
  listBooks(): Promise<MobileBookRecord[]>;
  getBookDetail(bookHash: string): Promise<MobileBookDetail | null>;
  getBookEpubBlob(bookHash: string): Promise<Blob | null>;
  getBookEpubImageUrl(bookHash: string, zipPath: string): Promise<string | null>;
  ensureBookCoverAndAuthor(bookHash: string): Promise<{ coverDataUrl: string | null; author: string }>;
  markBookOpened(bookHash: string, view: MobileBookView): Promise<void>;
  updateBookMeta(bookHash: string, patch: { groupName?: string; completed?: boolean }): Promise<MobileBookRecord>;
  searchInBook(bookHash: string, query: string): Promise<MobileSearchHit[]>;
  peekCitation(
    bookHash: string,
    sourceId: string,
    radius?: number,
    sourceIds?: string[],
  ): Promise<MobileCitationPeek | null>;

  // Reading Progress & Highlights (bidirectional sync)
  saveCardProgress(bookHash: string, pos: { chapterId: string; anchor: string; offset: number }): Promise<void>;
  saveEpubProgress(
    bookHash: string,
    pos: { chapterIndex: number; offset: number; text: string; blockIndex?: number },
  ): Promise<void>;
  listHighlights(bookHash: string): Promise<SharedHighlightRecord[]>;
  upsertHighlight(
    bookHash: string,
    input: {
      id?: string;
      chapterId: string;
      cfiRange: string;
      sourceId?: string | null;
      quote: string;
      color: HighlightColor;
    },
  ): Promise<SharedHighlightRecord>;
  deleteHighlight(bookHash: string, highlightId: string): Promise<void>;

  // Cloud Sync (S3 / Nutstore WebDAV)
  getSyncStatus(): MobileSyncStatusState;
  subscribeSyncStatus(listener: (status: MobileSyncStatusState) => void): () => void;
  connectWebDav(username: string, password?: string): Promise<MobileSyncStatusState>;
  connectS3(params: {
    endpoint: string;
    region: string;
    bucket: string;
    prefix?: string;
    accessKeyId: string;
    secretAccessKey?: string;
  }): Promise<MobileSyncStatusState>;
  disconnectWebDav(): Promise<MobileSyncStatusState>;
  triggerSync(reason?: string): Promise<MobileSyncStatusState>;

  // SiYuan Notes
  getSiYuanConfig(): Promise<NativeSiYuanConfig>;
  configureSiYuan(serverUrl: string, token?: string): Promise<NativeSiYuanConfigureResult>;
  sendCardToSiYuan(input: MobileSendSiYuanInput): Promise<MobileSendSiYuanResult>;
  openSiYuanApp(): Promise<boolean>;
  openSiYuanBlock(blockId: string): Promise<boolean>;

  // Mobile AI Chat (read-only desktop history + local mobile streams)
  getAiConfig(): Promise<NativeAiConfig>;
  configureAi(params: NativeAiConfigureParams): Promise<NativeAiConfig>;
  testAiConnection(): Promise<NativeAiTestResult>;
  listChatSessions(bookHash: string): Promise<MobileAiSession[]>;
  createChatSession(input: CreateMobileAiSessionInput): Promise<MobileAiSession>;
  sendChatMessage(
    sessionId: string,
    content: string,
    callbacks?: SendMobileAiMessageCallbacks,
    extraContext?: { contextExcerpt?: string },
  ): Promise<{ streamId: string; cancel: () => Promise<void> }>;
  cancelChatStream(streamId: string): Promise<void>;
}
