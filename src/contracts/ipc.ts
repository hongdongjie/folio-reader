import type {
  AiModelOption,
  AiProvider,
  AiProvidersStatus,
  Book,
  BookFigure,
  BookViewMode,
  Chapter,
  ChatAttachmentInput,
  ChatMessage,
  ChatScope,
  ChatSession,
  Highlight,
  KoodoMigrationPreview,
  KoodoMigrationReport,
  MobileSyncConfigView,
  MobileSyncProvider,
  MobileSyncStatus,
  SiYuanStatus,
  SourceBlock,
  SummaryChannel,
  SummaryCitation,
  SummaryDispatchPrefs,
  SummaryItem,
  SummaryReadingAnchor,
  SummaryRewritePrefs,
  SummaryTask,
  TypographySettings,
  WatchDirConfig,
} from "./domain";

export interface SourceBlockOrder {
  chapterId: string;
  orderIndex: number;
}

export interface CitationPeekPayload {
  sourceBlock: SourceBlock;
  surroundingBlocks: SourceBlock[];
  surroundingFigures?: BookFigure[];
  chapterTitle: string;
}

export interface SearchHit {
  kind: "summary" | "source";
  bookId: string;
  chapterId: string;
  itemId?: string;
  sourceId?: string;
  title: string;
  snippet: string;
}

export interface ExportWebZipPayload {
  taskId: string;
  zipPath: string;
  expectedResultZipName: string;
  batchCount: number;
  shortPrompt: string;
}

export interface ImportSummaryReport {
  taskId: string;
  importedBatchIds: string[];
  remainingBatches: number;
  errors: { batchId: string; error: string }[];
}

export interface RegenerateSummaryItemResult {
  item: SummaryItem;
  previousItem: SummaryItem;
  provider: AiProvider;
  modelId: string;
  reasoningEffort: string;
}

export interface SendSiYuanCardInput {
  bookId: string;
  title: string;
  body: string;
  topicLabel: string;
  level?: 5 | 6;
  targetDocId?: string;
  forceCreateNew?: boolean;
}

export interface SendSiYuanCardResult {
  status: "created" | "appended" | "duplicate" | "ambiguous";
  topic: string;
  docId?: string;
  blockId?: string;
  docTitle?: string;
  hpath?: string;
  databaseLinked?: boolean;
  candidates?: { id: string; title: string; hpath: string; notebookName: string }[];
}

/**
 * Frozen Tauri IPC command registry.
 * Every command name and payload shape must stay 1:1 synchronized with src-tauri/src/contracts.rs.
 */
export interface FolioIpcCommands {
  // Library & Documents (EPUB / Markdown)
  books_list: { args: { query?: string; groupName?: string }; result: Book[] };
  books_get: { args: { bookId: string }; result: Book | null };
  books_import_epub: { args: { filePath: string; groupName?: string }; result: Book };
  books_import_file: { args: { filePath: string; groupName?: string }; result: Book };
  books_update_meta: {
    args: {
      bookId: string;
      groupName?: string;
      completed?: boolean;
      lastView?: BookViewMode;
      readingProgress?: number;
      epubCfi?: string | null;
      summaryAnchor?: SummaryReadingAnchor | null;
    };
    result: Book;
  };
  books_delete: { args: { bookId: string }; result: void };
  books_read_epub_bytes: { args: { bookId: string }; result: number[] };
  books_read_cover_data_url: { args: { bookId: string }; result: string | null };
  books_read_epub_image_data_url: { args: { bookId: string; zipPath: string }; result: string | null };

  // Chapters & Unified SourceBlock Index
  book_chapters_list: { args: { bookId: string }; result: Chapter[] };
  book_ensure_index: { args: { bookId: string; force?: boolean }; result: { blockCount: number; chapterCount: number } };
  book_figures_list: { args: { bookId: string; chapterId?: string }; result: BookFigure[] };
  book_source_order: {
    args: { bookId: string; sourceIds?: string[] };
    result: Record<string, SourceBlockOrder>;
  };
  book_peek_citation: {
    args: { bookId: string; sourceId: string; sourceIds?: string[]; radius?: number };
    result: CitationPeekPayload;
  };
  book_search: { args: { bookId: string; query: string; scope: "summary" | "source" | "all" }; result: SearchHit[] };

  // Summaries & 3-Channel Dispatch
  summary_items_list: { args: { bookId: string }; result: SummaryItem[] };
  summary_tasks_list: { args: { bookId: string }; result: SummaryTask[] };
  summary_dispatch_start: {
    args: {
      bookId: string;
      chapterIds: string[];
      channel: SummaryChannel;
      modelId?: string;
      reasoningEffort?: string;
      regenerate?: boolean;
      resumeTaskId?: string;
    };
    result: { task: SummaryTask; webZip?: ExportWebZipPayload };
  };
  summary_dispatch_cancel: { args: { bookId: string; taskId: string }; result: void };
  summary_import_web_zip: { args: { bookId: string; taskId: string; zipPath: string }; result: ImportSummaryReport };
  summary_get_watch_dir: { args: Record<string, never>; result: WatchDirConfig };
  summary_set_watch_dir: { args: { dirPath: string; enabled: boolean }; result: void };
  summary_get_dispatch_prefs: { args: Record<string, never>; result: SummaryDispatchPrefs };
  summary_set_dispatch_prefs: {
    args: {
      channel?: SummaryChannel;
      provider?: AiProvider;
      modelId?: string;
      reasoningEffort?: string;
    };
    result: SummaryDispatchPrefs;
  };
  summary_get_rewrite_prefs: { args: Record<string, never>; result: SummaryRewritePrefs };
  summary_set_rewrite_prefs: {
    args: {
      provider?: AiProvider;
      modelId?: string;
      reasoningEffort?: string;
    };
    result: SummaryRewritePrefs;
  };
  summary_item_regenerate: {
    args: {
      bookId: string;
      chapterId: string;
      itemId: string;
      instruction?: string;
      provider?: AiProvider;
      modelId?: string;
      reasoningEffort?: string;
    };
    result: RegenerateSummaryItemResult;
  };
  summary_item_regenerate_cancel: {
    args: { bookId: string; chapterId: string; itemId: string };
    result: void;
  };
  summary_item_restore: {
    args: {
      bookId: string;
      chapterId: string;
      itemId: string;
      title: string;
      topicLabel: string;
      body: string;
      sourceIds: string[];
      relatedItemIds: string[];
      citations: SummaryCitation[];
    };
    result: SummaryItem;
  };
  summary_item_update_body: {
    args: {
      bookId: string;
      chapterId: string;
      itemId: string;
      body: string;
    };
    result: SummaryItem;
  };
  system_reveal_path: { args: { path: string }; result: void };

  // Unified AI Chat (Antigravity standard `agy.exe acp` + Codex App Server)
  ai_providers_status: { args: Record<string, never>; result: AiProvidersStatus };
  ai_models_list: { args: { provider: AiProvider; forceRefresh?: boolean }; result: AiModelOption[] };
  chat_sessions_list: { args: { bookId: string }; result: ChatSession[] };
  chat_session_create: {
    args: {
      bookId: string;
      scope: ChatScope;
      title: string;
      chapterId?: string;
      cardItemId?: string;
      selectionQuote?: string;
      provider: AiProvider;
      modelId: string;
      reasoningEffort: string;
    };
    result: ChatSession;
  };
  chat_messages_list: { args: { sessionId: string }; result: ChatMessage[] };
  chat_message_send: {
    args: {
      sessionId: string;
      content: string;
      provider?: AiProvider;
      modelId?: string;
      reasoningEffort?: string;
      attachments?: ChatAttachmentInput[];
    };
    result: ChatMessage;
  };
  chat_read_attachment_data_url: {
    args: { sessionId: string; relativePath: string };
    result: string | null;
  };
  chat_turn_cancel: { args: { sessionId: string }; result: void };

  // Lightweight EPUB Highlights
  highlights_list: { args: { bookId: string }; result: Highlight[] };
  highlights_create: {
    args: { bookId: string; chapterId: string; cfiRange: string; sourceId?: string; quote: string; color?: Highlight["color"] };
    result: Highlight;
  };
  highlights_delete: { args: { highlightId: string }; result: void };

  // Settings, SiYuan, Mobile Sync, Koodo Read-Only Migration
  settings_get_typography: { args: Record<string, never>; result: TypographySettings };
  settings_set_typography: { args: { patch: Partial<TypographySettings> }; result: TypographySettings };
  siyuan_status: { args: Record<string, never>; result: SiYuanStatus };
  siyuan_configure: { args: { serverUrl: string; token: string; autoBackfillOnCopy: boolean }; result: SiYuanStatus };
  siyuan_send_card: { args: SendSiYuanCardInput; result: SendSiYuanCardResult };
  siyuan_prepare_card_markdown: {
    args: { bookId: string; title: string; body: string; level: number };
    result: { markdown: string; uploadedAssets: number };
  };
  siyuan_notify_card_copied: { args: { bookId: string; title: string; body: string; topicLabel: string }; result: void };
  siyuan_open_block: { args: { blockId: string }; result: void };
  mobile_sync_status: { args: Record<string, never>; result: MobileSyncStatus };
  mobile_sync_get_config: { args: Record<string, never>; result: MobileSyncConfigView };
  mobile_sync_configure: {
    args: {
      provider?: MobileSyncProvider;
      username?: string;
      password?: string;
      enabled: boolean;
      s3Endpoint?: string;
      s3Region?: string;
      s3Bucket?: string;
      s3Prefix?: string;
      s3AccessKeyId?: string;
      s3SecretAccessKey?: string;
    };
    result: MobileSyncStatus;
  };
  mobile_sync_trigger: { args: { bookId?: string }; result: MobileSyncStatus };
  migration_koodo_preview: { args: { customPath?: string }; result: KoodoMigrationPreview };
  migration_koodo_run: { args: { customPath?: string }; result: KoodoMigrationReport };
  app_take_pending_epub_files: { args: Record<string, never>; result: string[] };
  app_take_pending_open_books: { args: Record<string, never>; result: string[] };
}

/** Frozen Tauri backend -> frontend streaming event payloads */
export interface FolioEvents {
  "folio://open-external-epub": {
    paths: string[];
  };
  "folio://open-external-book": {
    bookIds: string[];
  };
  "folio://library-changed": {
    bookId?: string | null;
    source?: "cli" | "external";
  };
  "folio://dispatch-progress": {
    bookId: string;
    bookTitle?: string;
    taskId: string;
    channel?: SummaryChannel;
    phase:
      | "connecting"
      | "running"
      | "importing"
      | "completed"
      | "partial"
      | "failed"
      | "interrupted";
    progressText: string;
    importedBatchIds: string[];
    remaining: number;
    totalBatches?: number;
    error?: string;
  };
  "folio://web-zip-auto-imported": {
    bookId: string;
    bookTitle?: string;
    taskId: string;
    fileName: string;
    importedBatchIds: string[];
    remaining: number;
    error?: string;
  };
  "folio://web-zip-auto-import-failed": {
    bookId: string;
    bookTitle?: string;
    taskId: string;
    fileName: string;
    error: string;
  };
  "folio://focus-book-screen": {
    bookId: string;
    bookTitle?: string;
    screen: "summary" | "dispatch" | "epub";
  };
  "folio://chat-delta": {
    sessionId: string;
    messageId: string;
    delta: string;
    done: boolean;
  };
  "folio://mobile-sync-status": MobileSyncStatus;
  "folio://siyuan-backfill": {
    bookId: string;
    status: "matched" | "error";
    message: string;
    blockId?: string;
  };
}
