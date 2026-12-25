/**
 * Folio Mobile — Android WebView Native Bridge Client & Injectable Browser/Vitest Mock Bridge
 *
 * Strictly implements Section 3.3 of `MOBILE_PRD_AND_SWARM_SPEC.md` and Section 4 of
 * `mobile/shared/contracts.ts`:
 * - JS -> Java: `window.FolioNative.call(requestId, action, payloadJson)`
 * - Java -> JS Reply: `window.__folioNativeReply(requestId, resultJson)` (FolioNativeReply<T>)
 * - Java -> JS Event: `window.__folioNativeEvent(eventName, payloadJson)`
 */

import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_SIYUAN_SERVER_URL,
  GEMINI_API_BASE_URL,
  REMOTE_EXT_MANIFEST_PATH,
  REMOTE_LIBRARY_MANIFEST_PATH,
  REMOTE_ROOT_DIR,
  SIYUAN_BLOCK_ID_PATTERN,
  type DesktopChatsSnapshotV1,
  type FolioMobileExtManifestV1,
  type FolioNativeAction,
  type FolioNativeActionMap,
  type FolioNativeEventMap,
  type FolioNativeEventName,
  type FolioNativeReply,
  type LibraryManifestV2,
  type MobileSnapshotV1,
  type NativeAiConfig,
  type NativeAiStreamStartParams,
  type NativeDeviceInfo,
  type NativeSiYuanConfig,
  type NativeSiYuanResponse,
  type NativeWebDavRequestParams,
  type NativeWebDavResponse,
  type NativeWebDavStatus,
} from "../../../shared/contracts";
import { createEventId, sha256Hex } from "../../../shared/protocol";
import { buildMinimalEpubBytes } from "./epubMeta";

export class NativeBridgeError extends Error {
  readonly code?: string;
  readonly action?: string;

  constructor(message: string, options?: { code?: string; action?: string }) {
    super(message);
    this.name = "NativeBridgeError";
    this.code = options?.code;
    this.action = options?.action;
  }
}

export interface NativeBridgeClient {
  readonly isNative: boolean;
  call<A extends FolioNativeAction>(
    action: A,
    params: FolioNativeActionMap[A]["req"],
    timeoutMs?: number,
  ): Promise<FolioNativeActionMap[A]["res"]>;
  subscribe<E extends FolioNativeEventName>(
    event: E,
    listener: (payload: FolioNativeEventMap[E]) => void,
  ): () => void;
  fetchDownloadUrl(downloadUrl: string): Promise<Uint8Array>;
  dispose?(): void;
}

const DEFAULT_TIMEOUT_BY_ACTION: Partial<Record<FolioNativeAction, number>> = {
  webdavRequest: 180_000,
  webdavConnect: 30_000,
  siyuanRequest: 15_000,
  siyuanUploadAsset: 30_000,
  siyuanConfigure: 15_000,
  aiTestConnection: 20_000,
  aiStreamStart: 15_000,
};

const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export function isAndroidNativeBridgeAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.FolioNative === "object" &&
    window.FolioNative !== null &&
    typeof window.FolioNative.call === "function"
  );
}

// =============================================================================
// 1. Real Android WebView Native Bridge Client
// =============================================================================

interface PendingRequest {
  action: FolioNativeAction;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createWebViewNativeBridge(options?: {
  defaultTimeoutMs?: number;
}): NativeBridgeClient {
  const defaultTimeout = options?.defaultTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const pending = new Map<string, PendingRequest>();
  const listeners = new Map<FolioNativeEventName, Set<(payload: unknown) => void>>();

  const handleReply = (requestId: string, resultJson: string): void => {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    clearTimeout(entry.timer);

    let parsed: FolioNativeReply<unknown>;
    try {
      parsed = JSON.parse(resultJson) as FolioNativeReply<unknown>;
    } catch {
      entry.reject(
        new NativeBridgeError("原生桥接响应 JSON 解析失败。", {
          code: "INVALID_REPLY",
          action: entry.action,
        }),
      );
      return;
    }

    if (parsed && parsed.ok === true) {
      entry.resolve(parsed.data);
    } else {
      const errMsg =
        parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string"
          ? parsed.error
          : "原生操作执行失败。";
      const errCode =
        parsed && typeof parsed === "object" && "code" in parsed && typeof parsed.code === "string"
          ? parsed.code
          : undefined;
      entry.reject(new NativeBridgeError(errMsg, { code: errCode, action: entry.action }));
    }
  };

  const handleEvent = (eventName: string, payloadJson: string): void => {
    const set = listeners.get(eventName as FolioNativeEventName);
    if (!set || set.size === 0) return;
    let payload: unknown;
    try {
      payload = payloadJson ? JSON.parse(payloadJson) : {};
    } catch {
      return;
    }
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch {
        // Isolate subscriber exceptions so other listeners still fire.
      }
    }
  };

  if (typeof window !== "undefined") {
    window.__folioNativeReply = handleReply;
    window.__folioNativeEvent = handleEvent;
  }

  return {
    isNative: true,

    call<A extends FolioNativeAction>(
      action: A,
      params: FolioNativeActionMap[A]["req"],
      timeoutMs?: number,
    ): Promise<FolioNativeActionMap[A]["res"]> {
      if (!isAndroidNativeBridgeAvailable() || !window.FolioNative) {
        return Promise.reject(
          new NativeBridgeError("Android 原生桥接不可用。", {
            code: "BRIDGE_UNAVAILABLE",
            action,
          }),
        );
      }

      const requestId = createEventId("req");
      const effectiveTimeout = timeoutMs ?? DEFAULT_TIMEOUT_BY_ACTION[action] ?? defaultTimeout;

      return new Promise<FolioNativeActionMap[A]["res"]>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(
            new NativeBridgeError(`原生操作 ${action} 超时（${effectiveTimeout}ms）。`, {
              code: "TIMEOUT",
              action,
            }),
          );
        }, effectiveTimeout);

        pending.set(requestId, {
          action,
          resolve: resolve as (data: unknown) => void,
          reject,
          timer,
        });

        try {
          window.FolioNative!.call(requestId, action, JSON.stringify(params ?? {}));
        } catch (err) {
          pending.delete(requestId);
          clearTimeout(timer);
          reject(
            new NativeBridgeError(err instanceof Error ? err.message : String(err), {
              code: "BRIDGE_CALL_ERROR",
              action,
            }),
          );
        }
      });
    },

    subscribe<E extends FolioNativeEventName>(
      event: E,
      listener: (payload: FolioNativeEventMap[E]) => void,
    ): () => void {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      const wrapped = listener as (payload: unknown) => void;
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
      };
    },

    async fetchDownloadUrl(downloadUrl: string): Promise<Uint8Array> {
      const response = await fetch(downloadUrl, { method: "GET", cache: "no-store" });
      if (!response.ok) {
        throw new NativeBridgeError(`读取临时下载文件失败（HTTP ${response.status}）。`, {
          code: "DOWNLOAD_FETCH_ERROR",
        });
      }
      return new Uint8Array(await response.arrayBuffer());
    },

    dispose(): void {
      for (const [id, req] of pending.entries()) {
        clearTimeout(req.timer);
        req.reject(new NativeBridgeError("原生桥接已释放。", { code: "DISPOSED", action: req.action }));
        pending.delete(id);
      }
      listeners.clear();
    },
  };
}

// =============================================================================
// 2. Injectable Browser / Vitest Mock Native Bridge
// =============================================================================

export type MockSiYuanScenario =
  | "created"
  | "appended"
  | "duplicate"
  | "ambiguous"
  | "unreachable"
  | "error";

export type MockAiStreamResponder = (
  params: NativeAiStreamStartParams,
  emit: {
    delta: (chunk: string) => void;
    done: (finishReason?: string) => void;
    error: (error: string, cancelled?: boolean) => void;
    isCancelled: () => boolean;
  },
) => void | Promise<void>;

export interface MockNativeBridgeOptions {
  /** Pre-seed a realistic sample library in the mock WebDAV server (default: false in tests, true in preview). */
  seedSampleBooks?: boolean;
  /** Pre-connect WebDAV account on startup. */
  initialWebDav?: { username: string; password: string };
  /** Initial SiYuan configuration. */
  initialSiYuan?: { serverUrl?: string; token?: string; scenario?: MockSiYuanScenario };
  /** Initial AI configuration. */
  initialAi?: {
    provider?: "openai" | "gemini";
    baseUrl?: string;
    modelId?: string;
    apiKey?: string;
  };
  /** Custom handler for raw SiYuan API requests (overrides default scenario mock). */
  siyuanRequestHandler?: (endpoint: string, body: Record<string, unknown>) => Promise<NativeSiYuanResponse>;
  /** Custom AI streaming responder. */
  aiStreamResponder?: MockAiStreamResponder;
  /** Delay per chunk in ms for default mock AI stream (default: 15ms). */
  aiChunkDelayMs?: number;
}

export interface MockNativeBridgeController extends NativeBridgeClient {
  emitEvent<E extends FolioNativeEventName>(event: E, payload: FolioNativeEventMap[E]): void;
  setWebDavFile(path: string, content: string | Uint8Array): void;
  getWebDavFile(path: string): string | Uint8Array | undefined;
  deleteWebDavFile(path: string): void;
  createWebDavDir(path: string): void;
  listWebDavPaths(): string[];
  setWebDavFault(
    fault: ((req: NativeWebDavRequestParams) => NativeWebDavResponse | Error | null) | null,
  ): void;
  setSiYuanScenario(scenario: MockSiYuanScenario): void;
  setSiYuanRequestHandler(
    handler:
      | ((endpoint: string, body: Record<string, unknown>) => Promise<NativeSiYuanResponse>)
      | null,
  ): void;
  setAiStreamResponder(responder: MockAiStreamResponder | null): void;
  getOpenAppCalls(): number;
  getOpenBlockCalls(): string[];
  getCopiedTexts(): string[];
  getAppearanceCalls(): Array<{ dark: boolean; bgHex: string }>;
  seedSampleLibrary(): Promise<{ bookHash: string }>;
}

const SAMPLE_BOOK_HASH = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

function normalizeMockDavPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+/g, "/");
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

function isAllowedWritePath(path: string): boolean {
  const normalized = path.replace(/\/+$/, "");
  if (normalized === `${REMOTE_ROOT_DIR}/progress` || normalized === `${REMOTE_ROOT_DIR}/state`) {
    return true;
  }
  if (/^\/AI阅读卡片\/progress\/progress-[a-zA-Z0-9_-]{1,80}\.json$/.test(normalized)) {
    return true;
  }
  if (/^\/AI阅读卡片\/state\/state-[a-zA-Z0-9_-]{4,64}\.json$/.test(normalized)) {
    return true;
  }
  return false;
}

function buildPropfindMultistatusXml(
  dirPath: string,
  children: Array<{ name: string; etag?: string }>,
): string {
  const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
  const encodeHref = (full: string) =>
    full
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
  const escapeXml = (val: string) =>
    val.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const responses = [
    `<d:response><d:href>${encodeHref(prefix)}</d:href></d:response>`,
    ...children.map((item) =>
      item.etag
        ? `<d:response><d:href>${encodeHref(prefix + item.name)}</d:href><d:propstat><d:prop><d:getetag>${escapeXml(item.etag)}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
        : `<d:response><d:href>${encodeHref(prefix + item.name)}</d:href></d:response>`,
    ),
  ];
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`;
}

export function createMockNativeBridge(
  options?: MockNativeBridgeOptions,
): MockNativeBridgeController {
  const listeners = new Map<FolioNativeEventName, Set<(payload: unknown) => void>>();
  const webdavFiles = new Map<string, string | Uint8Array>();
  const webdavDirs = new Set<string>([REMOTE_ROOT_DIR, `${REMOTE_ROOT_DIR}/progress`]);
  const oneTimeDownloads = new Map<string, Uint8Array>();

  let webdavFault:
    | ((req: NativeWebDavRequestParams) => NativeWebDavResponse | Error | null)
    | null = null;

  let syncProvider: "webdav" | "s3" = "webdav";
  let webdavUsername = options?.initialWebDav?.username ?? "";
  let webdavPassword = options?.initialWebDav?.password ?? "";
  let s3Endpoint = "";
  let s3Region = "";
  let s3Bucket = "";
  let s3Prefix = "folio-sync";
  let s3AccessKeyId = "";
  let s3SecretAccessKey = "";
  let webdavAccountId = "";
  let webdavConnected = Boolean(webdavUsername && webdavPassword);

  let siyuanServerUrl = options?.initialSiYuan?.serverUrl ?? DEFAULT_SIYUAN_SERVER_URL;
  let siyuanToken = options?.initialSiYuan?.token ?? "";
  let siyuanScenario: MockSiYuanScenario = options?.initialSiYuan?.scenario ?? "created";
  let customSiYuanHandler = options?.siyuanRequestHandler ?? null;

  let aiConfig: NativeAiConfig = {
    provider: options?.initialAi?.provider ?? "openai",
    baseUrl:
      options?.initialAi?.baseUrl ??
      (options?.initialAi?.provider === "gemini" ? GEMINI_API_BASE_URL : DEFAULT_OPENAI_BASE_URL),
    modelId:
      options?.initialAi?.modelId ??
      (options?.initialAi?.provider === "gemini" ? "gemini-2.5-flash" : "gpt-4o-mini"),
    hasApiKey: Boolean(options?.initialAi?.apiKey),
  };
  let aiApiKey = options?.initialAi?.apiKey ?? "";
  let customAiResponder = options?.aiStreamResponder ?? null;
  const aiChunkDelayMs = options?.aiChunkDelayMs ?? 15;

  const activeStreams = new Map<string, { cancelled: boolean; timers: ReturnType<typeof setTimeout>[] }>();
  let openAppCalls = 0;
  const openBlockCalls: string[] = [];
  const copiedTexts: string[] = [];
  const appearanceCalls: Array<{ dark: boolean; bgHex: string }> = [];

  const emitEvent = <E extends FolioNativeEventName>(
    event: E,
    payload: FolioNativeEventMap[E],
  ): void => {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch {
        // Ignore subscriber error.
      }
    }
  };

  const ensureAccountId = async (username: string): Promise<string> => {
    if (!username.trim()) return "";
    return sha256Hex(username.trim().toLowerCase());
  };

  const handleDefaultSiYuanRequest = async (
    endpoint: string,
    body: Record<string, unknown>,
  ): Promise<NativeSiYuanResponse> => {
    if (siyuanScenario === "unreachable") {
      return {
        ok: false,
        status: 0,
        code: "UNREACHABLE",
        body: "connect ECONNREFUSED 127.0.0.1:6806",
      };
    }
    if (siyuanScenario === "error") {
      return {
        ok: true,
        status: 200,
        body: JSON.stringify({ code: -1, msg: "思源笔记模拟内部错误", data: null }),
      };
    }

    const okJson = (data: unknown): NativeSiYuanResponse => ({
      ok: true,
      status: 200,
      body: JSON.stringify({ code: 0, msg: "", data }),
    });

    if (endpoint === "/api/notebook/lsNotebooks") {
      return okJson({
        notebooks: [
          { id: "20250101000000-nb00001", name: "通识", closed: false },
          { id: "20250101000000-nb00002", name: "读书笔记", closed: false },
        ],
      });
    }

    if (endpoint === "/api/av/searchAttributeView") {
      return okJson({
        views: [{ avID: "20250102000000-av00001", avName: "《思考，快与慢》" }],
      });
    }

    if (endpoint === "/api/query/sql") {
      const stmt = String(body.stmt ?? "");
      if (stmt.includes("type = 'av'")) {
        return okJson([
          {
            id: "20250102000000-avb0001",
            box: "20250101000000-nb00002",
            root_id: "20250102000000-docbook",
            hpath: "/《思考，快与慢》",
            content: "《思考，快与慢》 表格",
            markdown: '<div data-type="NodeAttributeView" data-av-id="20250102000000-av00001"></div>',
            updated: "20250102000000",
          },
        ]);
      }

      if (stmt.includes("type = 'd'") && stmt.includes("alias LIKE")) {
        if (siyuanScenario === "created") {
          return okJson([]);
        }
        if (siyuanScenario === "ambiguous") {
          return okJson([
            {
              id: "20250103000000-doc0001",
              box: "20250101000000-nb00002",
              hpath: "/心理学/系统一与系统二",
              content: "系统一与系统二",
              alias: "",
              updated: "20250103000000",
            },
            {
              id: "20250103000000-doc0002",
              box: "20250101000000-nb00001",
              hpath: "/通识/系统一与系统二",
              content: "系统一与系统二",
              alias: "",
              updated: "20250102000000",
            },
          ]);
        }
        return okJson([
          {
            id: "20250103000000-doc0001",
            box: "20250101000000-nb00002",
            hpath: "/心理学/系统一与系统二",
            content: "系统一与系统二",
            alias: "",
            updated: "20250103000000",
          },
        ]);
      }

      if (stmt.includes("type = 'd'") && stmt.includes("id =")) {
        const match = stmt.match(/id = '([^']+)'/);
        const id = match?.[1] ?? "20250103000000-doc0001";
        return okJson([
          {
            id,
            box: "20250101000000-nb00002",
            hpath: "/心理学/系统一与系统二",
            content: "系统一与系统二",
          },
        ]);
      }

      if (
        stmt.includes("subtype = 'h5'") ||
        stmt.includes("subtype = 'h6'") ||
        stmt.includes("subtype IN ('h5', 'h6')")
      ) {
        if (siyuanScenario === "duplicate") {
          return okJson([
            {
              id: "20250104000000-dup0001",
              ial: '{: id="20250104000000-dup0001"}',
            },
          ]);
        }
        return okJson([
          {
            id: "20250104000000-new0001",
            ial: '{: id="20250104000000-new0001"}',
          },
        ]);
      }

      return okJson([]);
    }

    if (endpoint === "/api/block/getChildBlocks") {
      if (siyuanScenario === "duplicate") {
        return okJson([
          { id: "20250104000000-dup0001", type: "h", subType: "h5", content: "双系统认知分工" },
          {
            id: "20250104000000-par0001",
            type: "p",
            content: "系统一运行快且自动，几乎不耗费意志力，但容易受到直觉启发式的系统性偏差影响。",
          },
        ]);
      }
      return okJson([
        { id: "20250104000000-new0001", type: "h", subType: "h5", content: "" },
      ]);
    }

    if (endpoint === "/api/filetree/createDocWithMd") {
      return okJson("20250105000000-newdoc1");
    }

    if (endpoint === "/api/block/appendBlock" || endpoint === "/api/block/prependBlock") {
      return okJson([
        {
          doOperations: [
            {
              action: "insert",
              id: "20250105000000-blk0001",
              data: '<div data-node-id="20250105000000-blk0001" data-type="NodeHeading" data-subtype="h5"></div>',
            },
          ],
        },
      ]);
    }

    if (endpoint === "/api/attr/getBlockAttrs") {
      return okJson({});
    }

    if (
      endpoint === "/api/av/addAttributeViewBlocks" ||
      endpoint === "/api/attr/setBlockAttrs" ||
      endpoint === "/api/transactions"
    ) {
      return okJson(null);
    }

    if (endpoint === "/api/av/renderAttributeView") {
      return okJson({ viewID: "20250105000000-view001" });
    }

    return okJson(null);
  };

  const seedSampleLibrary = async (): Promise<{ bookHash: string }> => {
    const coverSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="340" viewBox="0 0 240 340"><rect width="240" height="340" fill="#F0ECE5"/><rect x="18" y="20" width="204" height="300" rx="8" fill="#5E8253"/><text x="120" y="150" text-anchor="middle" fill="#F9F8F5" font-size="22" font-family="serif">思考，快与慢</text><text x="120" y="192" text-anchor="middle" fill="#E6EFE2" font-size="14" font-family="sans-serif">丹尼尔·卡尼曼</text></svg>`;
    const epubBytes = buildMinimalEpubBytes({
      title: "思考，快与慢",
      author: "丹尼尔·卡尼曼",
      coverBytes: new TextEncoder().encode(coverSvg),
      coverMime: "image/svg+xml",
      chapters: [
        {
          id: "ch1",
          title: "第一章 书中的两个主角",
          paragraphs: [
            "系统一的运行是无意识且快速的，不怎么费脑力，没有感觉，完全处于自主控制状态。",
            "系统二将注意力转移到需要费脑力的大脑活动上来，例如复杂的运算。",
          ],
        },
      ],
    });
    const epubRevision = await sha256Hex(epubBytes);
    const snapshot: MobileSnapshotV1 = {
      version: 1,
      book: {
        key: "book-sample-1",
        hash: SAMPLE_BOOK_HASH,
        title: "思考，快与慢",
        format: "EPUB",
      },
      directory: [{ id: "ch1", title: "第一章 书中的两个主角", chapterIndex: 0 }],
      chapters: [
        {
          id: "ch1",
          title: "第一章 书中的两个主角",
          items: [
            {
              id: "card-1",
              title: "双系统认知分工",
              body: "系统一运行快且自动，几乎不耗费意志力，但容易受到直觉启发式的系统性偏差影响。系统二负责刻意分析与纠偏，但认知带宽有限。",
              level: 5,
              topicLabel: "系统一与系统二",
              sourceIds: ["src_ch1_1", "src_ch1_2"],
              citations: [
                {
                  after: "但容易受到直觉启发式的系统性偏差影响。",
                  sourceIds: ["src_ch1_1"],
                },
                {
                  after: "但认知带宽有限。",
                  sourceIds: ["src_ch1_2"],
                },
              ],
            },
          ],
        },
      ],
      sources: [
        {
          id: "src_ch1_1",
          bookHash: SAMPLE_BOOK_HASH,
          spineHref: "OEBPS/text/ch1.xhtml",
          chapterIndex: 0,
          chapterTitle: "第一章 书中的两个主角",
          blockIndex: 0,
          sentenceIndex: 0,
          occurrence: 0,
          xpath: "/html/body/p[1]",
          textQuote: "系统一的运行是无意识且快速的，不怎么费脑力，没有感觉，完全处于自主控制状态。",
        },
        {
          id: "src_ch1_2",
          bookHash: SAMPLE_BOOK_HASH,
          spineHref: "OEBPS/text/ch1.xhtml",
          chapterIndex: 0,
          chapterTitle: "第一章 书中的两个主角",
          blockIndex: 1,
          sentenceIndex: 0,
          occurrence: 0,
          xpath: "/html/body/p[2]",
          textQuote: "系统二将注意力转移到需要费脑力的大脑活动上来，例如复杂的运算。",
        },
      ],
    };

    const cardsJson = JSON.stringify(snapshot);
    const cardsRevision = await sha256Hex(cardsJson);

    const desktopChats: DesktopChatsSnapshotV1 = {
      version: 1,
      bookHash: SAMPLE_BOOK_HASH,
      sessions: [
        {
          id: "desk-sess-1",
          scope: "card",
          title: "双系统为什么需要节能",
          chapterId: "ch1",
          cardItemId: "card-1",
          selectionQuote: null,
          provider: "antigravity",
          modelId: "gemini-3-pro",
          createdAt: "2026-01-10T10:00:00.000Z",
          updatedAt: "2026-01-10T10:05:00.000Z",
          messages: [
            {
              id: "desk-msg-1",
              role: "user",
              content: "为什么系统二总是尽量少介入？",
              sourceIds: [],
              externalSources: [],
              createdAt: "2026-01-10T10:00:00.000Z",
            },
            {
              id: "desk-msg-2",
              role: "assistant",
              content:
                "系统一几乎不耗费注意力资源 [见原文](#book-source-src_ch1_1)，而系统二调用需要持续消耗有限认知资源 [见原文](#book-source-src_ch1_2)。",
              sourceIds: ["src_ch1_1", "src_ch1_2"],
              externalSources: [],
              createdAt: "2026-01-10T10:05:00.000Z",
            },
          ],
        },
      ],
    };
    const desktopChatsJson = JSON.stringify(desktopChats);
    const desktopChatsRevision = await sha256Hex(desktopChatsJson);

    const epubFile = `book-${SAMPLE_BOOK_HASH}-${epubRevision}.epub`;
    const cardsFile = `cards-${SAMPLE_BOOK_HASH}-${cardsRevision}.json`;
    const desktopChatsFile = `desktop-chats-${SAMPLE_BOOK_HASH}-${desktopChatsRevision}.json`;

    const manifest: LibraryManifestV2 = {
      version: 2,
      books: [
        {
          id: SAMPLE_BOOK_HASH,
          title: "思考，快与慢",
          bytes: epubBytes.byteLength,
          epubRevision,
          cardsRevision,
          epubFile,
          cardsFile,
          cards: 1,
          chapters: 1,
        },
      ],
    };

    const extManifest: FolioMobileExtManifestV1 = {
      version: 1,
      updatedAt: Date.now() - 1000,
      books: [
        {
          id: SAMPLE_BOOK_HASH,
          author: "丹尼尔·卡尼曼",
          groupName: "精读",
          completed: false,
          desktopChatsRevision,
          desktopChatsFile,
          chatCount: 1,
        },
      ],
    };

    webdavFiles.set(`${REMOTE_ROOT_DIR}/${epubFile}`, epubBytes);
    webdavFiles.set(`${REMOTE_ROOT_DIR}/${cardsFile}`, cardsJson);
    webdavFiles.set(`${REMOTE_ROOT_DIR}/${desktopChatsFile}`, desktopChatsJson);
    webdavFiles.set(REMOTE_LIBRARY_MANIFEST_PATH, JSON.stringify(manifest));
    webdavFiles.set(REMOTE_EXT_MANIFEST_PATH, JSON.stringify(extManifest));

    return { bookHash: SAMPLE_BOOK_HASH };
  };

  let initSamplePromise: Promise<unknown> | null = null;
  if (options?.seedSampleBooks) {
    initSamplePromise = seedSampleLibrary();
  }

  const controller: MockNativeBridgeController = {
    isNative: false,
    emitEvent,

    setWebDavFile(path: string, content: string | Uint8Array): void {
      webdavFiles.set(normalizeMockDavPath(path), content);
    },

    getWebDavFile(path: string): string | Uint8Array | undefined {
      return webdavFiles.get(normalizeMockDavPath(path));
    },

    deleteWebDavFile(path: string): void {
      webdavFiles.delete(normalizeMockDavPath(path));
    },

    createWebDavDir(path: string): void {
      webdavDirs.add(normalizeMockDavPath(path).replace(/\/+$/, ""));
    },

    listWebDavPaths(): string[] {
      return Array.from(webdavFiles.keys()).sort();
    },

    setWebDavFault(fault): void {
      webdavFault = fault;
    },

    setSiYuanScenario(scenario: MockSiYuanScenario): void {
      siyuanScenario = scenario;
    },

    setSiYuanRequestHandler(handler): void {
      customSiYuanHandler = handler;
    },

    setAiStreamResponder(responder): void {
      customAiResponder = responder;
    },

    getOpenAppCalls(): number {
      return openAppCalls;
    },

    getOpenBlockCalls(): string[] {
      return [...openBlockCalls];
    },

    getCopiedTexts(): string[] {
      return [...copiedTexts];
    },

    getAppearanceCalls(): Array<{ dark: boolean; bgHex: string }> {
      return [...appearanceCalls];
    },

    seedSampleLibrary,

    subscribe<E extends FolioNativeEventName>(
      event: E,
      listener: (payload: FolioNativeEventMap[E]) => void,
    ): () => void {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      const wrapped = listener as (payload: unknown) => void;
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
      };
    },

    async fetchDownloadUrl(downloadUrl: string): Promise<Uint8Array> {
      const bytes = oneTimeDownloads.get(downloadUrl);
      if (!bytes) {
        throw new NativeBridgeError("一次性下载链接不存在或已被读取。", {
          code: "DOWNLOAD_NOT_FOUND",
        });
      }
      oneTimeDownloads.delete(downloadUrl);
      return bytes.slice();
    },

    async call<A extends FolioNativeAction>(
      action: A,
      params: FolioNativeActionMap[A]["req"],
    ): Promise<FolioNativeActionMap[A]["res"]> {
      if (initSamplePromise) {
        await initSamplePromise;
        initSamplePromise = null;
      }

      switch (action) {
        case "appearance": {
          const p = params as FolioNativeActionMap["appearance"]["req"];
          appearanceCalls.push({ dark: p.dark, bgHex: p.bgHex });
          return { ok: true } as FolioNativeActionMap[A]["res"];
        }

        case "copyText": {
          const p = params as FolioNativeActionMap["copyText"]["req"];
          copiedTexts.push(p.text);
          if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
            try {
              await navigator.clipboard.writeText(p.text);
            } catch {
              // Clipboard permission may be unavailable in headless browser.
            }
          }
          return { ok: true } as FolioNativeActionMap[A]["res"];
        }

        case "getDeviceInfo": {
          const info: NativeDeviceInfo = {
            appVersion: "0.1.0-mock",
            versionCode: 1,
            androidSdk: 35,
            webViewVersion: "MockWebView/135.0",
            deviceModel: "Browser Preview / Test",
          };
          return info as FolioNativeActionMap[A]["res"];
        }

        case "webdavStatus": {
          if (syncProvider === "s3" && s3Endpoint && s3Bucket && !webdavAccountId) {
            webdavAccountId = await sha256Hex(
              `s3|${s3Endpoint.toLowerCase()}|${s3Region.toLowerCase()}|${s3Bucket}|${s3Prefix}|${s3AccessKeyId}`,
            );
          } else if (syncProvider === "webdav" && webdavUsername && !webdavAccountId) {
            webdavAccountId = await ensureAccountId(webdavUsername);
          }
          const status: NativeWebDavStatus = {
            provider: syncProvider,
            username: webdavUsername,
            accountId: webdavAccountId,
            connected: webdavConnected,
            s3Endpoint,
            s3Region,
            s3Bucket,
            s3Prefix,
            s3AccessKeyId,
            hasS3SecretKey: Boolean(s3SecretAccessKey),
          };
          return status as FolioNativeActionMap[A]["res"];
        }

        case "webdavConnect": {
          const p = params as FolioNativeActionMap["webdavConnect"]["req"];
          if (p.provider === "s3") {
            const ep = (p.s3Endpoint ?? "").trim().replace(/\/+$/, "");
            const reg = (p.s3Region ?? "").trim().toLowerCase();
            const bucket = (p.s3Bucket ?? "").trim();
            const prefix = (p.s3Prefix ?? "").trim().replace(/^\/+|\/+$/g, "") || "folio-sync";
            const ak = (p.s3AccessKeyId ?? "").trim();
            if (!ep || !reg || !bucket || !ak) {
              throw new NativeBridgeError("请填写完整的 S3 配置信息。", {
                code: "INVALID_CONFIG",
                action,
              });
            }
            const sameS3 =
              ep.toLowerCase() === s3Endpoint.toLowerCase() &&
              reg === s3Region.toLowerCase() &&
              bucket === s3Bucket &&
              ak === s3AccessKeyId;
            const nextSk = p.s3SecretAccessKey?.trim()
              ? p.s3SecretAccessKey.trim()
              : sameS3
                ? s3SecretAccessKey
                : "";
            if (!nextSk) {
              throw new NativeBridgeError("请填写 S3 SecretKey（SK）。", {
                code: "MISSING_PASSWORD",
                action,
              });
            }
            syncProvider = "s3";
            s3Endpoint = ep;
            s3Region = reg;
            s3Bucket = bucket;
            s3Prefix = prefix;
            s3AccessKeyId = ak;
            s3SecretAccessKey = nextSk;
            webdavAccountId = await sha256Hex(
              `s3|${ep.toLowerCase()}|${reg}|${bucket}|${prefix}|${ak}`,
            );
            webdavConnected = true;
            return {
              provider: "s3",
              username: webdavUsername,
              accountId: webdavAccountId,
              connected: true,
              s3Endpoint,
              s3Region,
              s3Bucket,
              s3Prefix,
              s3AccessKeyId,
              hasS3SecretKey: true,
            } as FolioNativeActionMap[A]["res"];
          }

          const nextUser = (p.username ?? "").trim();
          if (!nextUser) {
            throw new NativeBridgeError("请填写坚果云账号。", { code: "INVALID_CONFIG", action });
          }
          const sameUser = nextUser.toLowerCase() === webdavUsername.toLowerCase();
          const nextPw = p.password?.trim() ? p.password : sameUser ? webdavPassword : "";
          if (!nextPw) {
            throw new NativeBridgeError("请填写坚果云专用应用密码。", {
              code: "MISSING_PASSWORD",
              action,
            });
          }
          syncProvider = "webdav";
          webdavUsername = nextUser;
          webdavPassword = nextPw;
          webdavAccountId = await ensureAccountId(nextUser);
          webdavConnected = true;
          return {
            provider: "webdav",
            username: webdavUsername,
            accountId: webdavAccountId,
            connected: true,
            s3Endpoint,
            s3Region,
            s3Bucket,
            s3Prefix,
            s3AccessKeyId,
            hasS3SecretKey: Boolean(s3SecretAccessKey),
          } as FolioNativeActionMap[A]["res"];
        }

        case "webdavDisconnect": {
          if (syncProvider === "s3") {
            s3SecretAccessKey = "";
          } else {
            webdavPassword = "";
          }
          webdavConnected = false;
          return { ok: true } as FolioNativeActionMap[A]["res"];
        }

        case "webdavRequest": {
          const p = params as NativeWebDavRequestParams;
          if (!webdavConnected) {
            return { status: 401, body: "Unauthorized" } as FolioNativeActionMap[A]["res"];
          }
          if (webdavFault) {
            const faultRes = webdavFault(p);
            if (faultRes instanceof Error) throw faultRes;
            if (faultRes) return faultRes as FolioNativeActionMap[A]["res"];
          }

          const path = normalizeMockDavPath(p.path);
          if (
            !path.startsWith(`${REMOTE_ROOT_DIR}/`) &&
            path !== REMOTE_ROOT_DIR
          ) {
            throw new NativeBridgeError("WebDAV 路径越界。", { code: "FORBIDDEN_PATH", action });
          }
          if (path.includes("..")) {
            throw new NativeBridgeError("WebDAV 路径包含非法穿越段。", {
              code: "FORBIDDEN_PATH",
              action,
            });
          }

          if (p.method === "MKCOL") {
            if (!isAllowedWritePath(path)) {
              throw new NativeBridgeError("禁止在该目录执行 MKCOL。", {
                code: "FORBIDDEN_WRITE",
                action,
              });
            }
            const dir = path.replace(/\/+$/, "");
            const existed = webdavDirs.has(dir);
            webdavDirs.add(dir);
            return {
              status: syncProvider === "s3" ? 204 : existed ? 405 : 201,
            } as FolioNativeActionMap[A]["res"];
          }

          if (p.method === "PUT") {
            if (!isAllowedWritePath(path)) {
              throw new NativeBridgeError("仅允许写入 progress/ 与 state/ 设备文件。", {
                code: "FORBIDDEN_WRITE",
                action,
              });
            }
            const parentDir = path.slice(0, path.lastIndexOf("/"));
            if (syncProvider === "webdav" && !webdavDirs.has(parentDir)) {
              return { status: 409, body: "Parent collection missing" } as FolioNativeActionMap[A]["res"];
            }
            webdavDirs.add(parentDir);
            const payload = p.body ?? "";
            webdavFiles.set(path, payload);
            const etag = `"${(await sha256Hex(payload)).slice(0, 32)}"`;
            return { status: 201, etag } as FolioNativeActionMap[A]["res"];
          }

          if (p.method === "PROPFIND") {
            const dir = path.replace(/\/+$/, "");
            if (syncProvider === "webdav" && !webdavDirs.has(dir)) {
              return { status: 404, body: "Not Found" } as FolioNativeActionMap[A]["res"];
            }
            const prefix = `${dir}/`;
            const children: Array<{ name: string; etag?: string }> = [];
            for (const [filePath, val] of webdavFiles.entries()) {
              if (filePath.startsWith(prefix)) {
                const rest = filePath.slice(prefix.length);
                if (rest && !rest.includes("/")) {
                  const etag = `"${(await sha256Hex(val)).slice(0, 32)}"`;
                  children.push({ name: rest, etag });
                }
              }
            }
            return {
              status: 207,
              body: buildPropfindMultistatusXml(dir, children),
            } as FolioNativeActionMap[A]["res"];
          }

          if (p.method === "GET") {
            const found = webdavFiles.get(path);
            if (found === undefined) {
              return { status: 404, body: "Not Found" } as FolioNativeActionMap[A]["res"];
            }
            const etag = `"${(await sha256Hex(found)).slice(0, 32)}"`;
            const inm = p.headers?.["If-None-Match"] ?? p.headers?.["if-none-match"];
            if (inm && inm.trim() === etag) {
              return { status: 304, body: "", etag } as FolioNativeActionMap[A]["res"];
            }
            if (path.endsWith(".epub") || found instanceof Uint8Array) {
              const bytes = found instanceof Uint8Array ? found : new TextEncoder().encode(found);
              const downloadUrl = `https://app.folio.local/downloads/${createEventId("dl")}`;
              oneTimeDownloads.set(downloadUrl, bytes.slice());
              return { status: 200, downloadUrl, etag } as FolioNativeActionMap[A]["res"];
            }
            return { status: 200, body: found, etag } as FolioNativeActionMap[A]["res"];
          }

          throw new NativeBridgeError(`不支持的 WebDAV 方法: ${String(p.method)}`, {
            code: "INVALID_METHOD",
            action,
          });
        }

        case "siyuanGetConfig": {
          const cfg: NativeSiYuanConfig = {
            serverUrl: siyuanServerUrl,
            hasToken: Boolean(siyuanToken),
          };
          return cfg as FolioNativeActionMap[A]["res"];
        }

        case "siyuanConfigure": {
          const p = params as FolioNativeActionMap["siyuanConfigure"]["req"];
          siyuanServerUrl = p.serverUrl.trim() || DEFAULT_SIYUAN_SERVER_URL;
          if (p.token && p.token.trim()) {
            siyuanToken = p.token.trim();
          }
          const reachable = siyuanScenario !== "unreachable" && siyuanScenario !== "error";
          return {
            connected: reachable && Boolean(siyuanToken),
            serverUrl: siyuanServerUrl,
            hasToken: Boolean(siyuanToken),
            error: reachable ? undefined : "未能连接思源笔记，请先唤醒思源后再试",
          } as FolioNativeActionMap[A]["res"];
        }

        case "siyuanRequest": {
          const p = params as FolioNativeActionMap["siyuanRequest"]["req"];
          if (!p.endpoint.startsWith("/api/") || p.endpoint.includes("..")) {
            throw new NativeBridgeError("思源接口路径无效。", { code: "INVALID_ENDPOINT", action });
          }
          const parsedBody = p.bodyJson ? (JSON.parse(p.bodyJson) as Record<string, unknown>) : {};
          const response = customSiYuanHandler
            ? await customSiYuanHandler(p.endpoint, parsedBody)
            : await handleDefaultSiYuanRequest(p.endpoint, parsedBody);
          return response as FolioNativeActionMap[A]["res"];
        }

        case "siyuanUploadAsset": {
          const p = params as FolioNativeActionMap["siyuanUploadAsset"]["req"];
          if (!p.filename || p.filename.includes("/") || p.filename.includes("\\") || p.filename.includes("..")) {
            throw new NativeBridgeError("思源插图文件名无效。", { code: "INVALID_FILENAME", action });
          }
          if (!p.mimeType || !p.mimeType.toLowerCase().startsWith("image/")) {
            throw new NativeBridgeError("仅支持上传合法的图片资源。", { code: "INVALID_MIME", action });
          }
          if (!p.base64Data) {
            throw new NativeBridgeError("插图数据不能为空。", { code: "INVALID_PAYLOAD", action });
          }
          if (customSiYuanHandler) {
            const response = await customSiYuanHandler("/api/asset/upload", {
              filename: p.filename,
              mimeType: p.mimeType,
              base64Data: p.base64Data,
            });
            return response as FolioNativeActionMap[A]["res"];
          }
          if (siyuanScenario === "unreachable") {
            return {
              ok: false,
              status: 0,
              code: "UNREACHABLE",
              body: "connect ECONNREFUSED 127.0.0.1:6806",
            } as FolioNativeActionMap[A]["res"];
          }
          if (siyuanScenario === "error") {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({ code: -1, msg: "思源笔记模拟上传错误", data: null }),
            } as FolioNativeActionMap[A]["res"];
          }
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              code: 0,
              msg: "",
              data: {
                errFiles: [],
                succMap: {
                  [p.filename]: `assets/${p.filename}`,
                },
              },
            }),
          } as FolioNativeActionMap[A]["res"];
        }

        case "siyuanOpenApp": {
          openAppCalls += 1;
          return { launched: true } as FolioNativeActionMap[A]["res"];
        }

        case "siyuanOpenBlock": {
          const p = params as FolioNativeActionMap["siyuanOpenBlock"]["req"];
          if (!SIYUAN_BLOCK_ID_PATTERN.test(p.blockId)) {
            throw new NativeBridgeError("无效的思源笔记块 ID。", {
              code: "INVALID_BLOCK_ID",
              action,
            });
          }
          openBlockCalls.push(p.blockId);
          return { launched: true } as FolioNativeActionMap[A]["res"];
        }

        case "aiGetConfig": {
          return { ...aiConfig } as FolioNativeActionMap[A]["res"];
        }

        case "aiConfigure": {
          const p = params as FolioNativeActionMap["aiConfigure"]["req"];
          if (p.apiKey && p.apiKey.trim()) {
            aiApiKey = p.apiKey.trim();
          }
          aiConfig = {
            provider: p.provider,
            baseUrl:
              p.baseUrl.trim() ||
              (p.provider === "gemini" ? GEMINI_API_BASE_URL : DEFAULT_OPENAI_BASE_URL),
            modelId: p.modelId.trim() || aiConfig.modelId,
            hasApiKey: Boolean(aiApiKey),
          };
          return { ...aiConfig } as FolioNativeActionMap[A]["res"];
        }

        case "aiTestConnection": {
          if (!aiApiKey) {
            return {
              ok: false,
              detail: "尚未配置 API Key。",
            } as FolioNativeActionMap[A]["res"];
          }
          return {
            ok: true,
            detail: `已连通 ${aiConfig.provider} (${aiConfig.modelId})`,
          } as FolioNativeActionMap[A]["res"];
        }

        case "aiStreamStart": {
          const p = params as NativeAiStreamStartParams;
          if (!aiApiKey) {
            throw new NativeBridgeError("尚未配置 AI API Key。", {
              code: "MISSING_API_KEY",
              action,
            });
          }
          const state = { cancelled: false, timers: [] as ReturnType<typeof setTimeout>[] };
          activeStreams.set(p.streamId, state);

          if (customAiResponder) {
            void Promise.resolve(
              customAiResponder(p, {
                delta: (chunk) => {
                  if (!state.cancelled) {
                    emitEvent("ai-stream-delta", { streamId: p.streamId, delta: chunk });
                  }
                },
                done: (finishReason) => {
                  if (!state.cancelled) {
                    activeStreams.delete(p.streamId);
                    emitEvent("ai-stream-done", { streamId: p.streamId, finishReason });
                  }
                },
                error: (error, cancelled) => {
                  activeStreams.delete(p.streamId);
                  emitEvent("ai-stream-error", { streamId: p.streamId, error, cancelled });
                },
                isCancelled: () => state.cancelled,
              }),
            );
          } else {
            // Default mock streaming reply that references the first injected sourceId if present.
            const srcMatch = p.systemPrompt.match(/\[sourceId:\s*([a-zA-Z0-9_.:-]+)\]/);
            const citationSuffix = srcMatch ? ` [参考原文](#book-source-${srcMatch[1]})` : "";
            const lastUser = p.messages[p.messages.length - 1]?.content ?? "";
            const chunks = [
              `针对「${lastUser.slice(0, 18)}」，`,
              "结合当前离线上下文可以看出：",
              `核心观点清晰连贯${citationSuffix}。`,
            ];
            chunks.forEach((chunk, idx) => {
              const t = setTimeout(() => {
                if (state.cancelled) return;
                emitEvent("ai-stream-delta", { streamId: p.streamId, delta: chunk });
                if (idx === chunks.length - 1) {
                  activeStreams.delete(p.streamId);
                  emitEvent("ai-stream-done", { streamId: p.streamId, finishReason: "stop" });
                }
              }, aiChunkDelayMs * (idx + 1));
              state.timers.push(t);
            });
          }

          return { started: true } as FolioNativeActionMap[A]["res"];
        }

        case "aiStreamCancel": {
          const p = params as FolioNativeActionMap["aiStreamCancel"]["req"];
          const state = activeStreams.get(p.streamId);
          if (state) {
            state.cancelled = true;
            for (const timer of state.timers) clearTimeout(timer);
            activeStreams.delete(p.streamId);
            emitEvent("ai-stream-error", {
              streamId: p.streamId,
              error: "已停止生成",
              cancelled: true,
            });
          }
          return { ok: true } as FolioNativeActionMap[A]["res"];
        }
      }
    },

    dispose(): void {
      for (const state of activeStreams.values()) {
        state.cancelled = true;
        for (const timer of state.timers) clearTimeout(timer);
      }
      activeStreams.clear();
      listeners.clear();
      oneTimeDownloads.clear();
    },
  };

  return controller;
}

export function createAutoNativeBridge(mockOptions?: MockNativeBridgeOptions): NativeBridgeClient {
  if (isAndroidNativeBridgeAvailable()) {
    return createWebViewNativeBridge();
  }
  return createMockNativeBridge({
    seedSampleBooks: true,
    initialWebDav: { username: "preview@folio.local", password: "preview-app-password" },
    initialSiYuan: { token: "preview-siyuan-token", scenario: "created" },
    initialAi: { provider: "openai", modelId: "gpt-4o-mini", apiKey: "preview-key" },
    ...mockOptions,
  });
}
