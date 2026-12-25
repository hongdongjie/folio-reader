/**
 * Folio Mobile — Staged Atomic WebDAV Sync Engine
 *
 * Implements:
 * - Phased staging & atomic commit (SHA-256 verification on all EPUB, cards, desktop chats;
 *   any failure rolls back staging and keeps previous offline books intact)
 * - Graceful 404 degradation for optional `folio-ext-v1.json` and `/AI阅读卡片/state/`
 * - `MKCOL` initialization before first write to `progress/` or `state/`
 * - Bidirectional `progress/progress-<deviceId>.json` & `state/state-<deviceId>.json`
 *   with strict Anti-Echo guarantees
 * - Foreground periodic sync (configurable at runtime), startup sync, `app-resume`,
 *   `visibilitychange`, `network-online`, debounced local-change sync with resume cooldown,
 *   and 401/403 auth circuit breaker
 */

import {
  MAX_CARDS_BYTES,
  MAX_DESKTOP_CHATS_BYTES,
  MAX_EPUB_BYTES,
  MAX_STATE_DOC_BYTES,
  REMOTE_EXT_MANIFEST_PATH,
  REMOTE_LIBRARY_MANIFEST_PATH,
  REMOTE_PROGRESS_DIR,
  REMOTE_ROOT_DIR,
  REMOTE_STATE_DIR,
  type DesktopChatsSnapshotV1,
  type FolioMobileExtBookEntry,
  type FolioMobileExtManifestV1,
  type LibraryManifestV2,
  type MobileDeviceStateDocV1,
  type MobileSnapshotV1,
  type MobileSyncProvider,
  type MobileSyncStatusState,
  type NativeWebDavMethod,
  type NativeWebDavResponse,
  type NativeWebDavStatus,
  type ProgressDocument,
} from "../../../shared/contracts";
import {
  PROGRESS_FILENAME_PATTERN,
  STATE_FILENAME_PATTERN,
  createEmptyStateDoc,
  createMobileDeviceId,
  filterAntiEchoStateDoc,
  isStateDocEmpty,
  mergeProgressDocuments,
  mergeStateDocuments,
  normalizeEtag,
  parseWebDavPropfindEntries,
  sha256Hex,
  utf8ByteLength,
  validateDesktopChatsSnapshotV1,
  validateExtManifestV1,
  validateLibraryManifestV2,
  validateMobileSnapshotV1,
  validateStateDoc,
  type MergedMobileState,
} from "../../../shared/protocol";
import { KV_KEYS, type MobileStorage, type StoredBookBundle } from "./db";
import type { NativeBridgeClient } from "./nativeBridge";

const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

export const DEFAULT_AUTO_SYNC_INTERVAL_MS = 60_000;
export const DEFAULT_LOCAL_CHANGE_DEBOUNCE_MS = 3_000;
export const DEFAULT_RESUME_SYNC_COOLDOWN_MS = 15_000;

export class WebDavAuthError extends Error {
  constructor(message = "坚果云授权失效，请在设置中重新填写应用密码。") {
    super(message);
    this.name = "WebDavAuthError";
  }
}

export interface MobileSyncEngineOptions {
  storage: MobileStorage;
  bridge: NativeBridgeClient;
  autoSyncIntervalMs?: number;
  localChangeDebounceMs?: number;
  now?: () => number;
  autoSyncEnabled?: boolean;
  autoSyncOnStartup?: boolean;
  resumeSyncCooldownMs?: number;
}

export interface MobileSyncEngine {
  init(): Promise<void>;
  getDeviceId(): Promise<string>;
  getStatus(): MobileSyncStatusState;
  subscribeStatus(listener: (status: MobileSyncStatusState) => void): () => void;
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
  configureAutoSync(config: { enabled: boolean; intervalMs?: number }): void;
  scheduleLocalChangeSync(reason?: string): void;
  getMergedProgress(): Promise<ProgressDocument>;
  getMergedState(): Promise<MergedMobileState>;
  getOwnStateDoc(): Promise<MobileDeviceStateDocV1>;
  saveOwnStateDoc(doc: MobileDeviceStateDocV1): Promise<void>;
  getOwnProgressDoc(): Promise<ProgressDocument>;
  saveOwnProgressDoc(doc: ProgressDocument): Promise<void>;
  dispose(): void;
}

export function createMobileSyncEngine(options: MobileSyncEngineOptions): MobileSyncEngine {
  const { storage, bridge } = options;
  const autoSyncIntervalMs = options.autoSyncIntervalMs ?? DEFAULT_AUTO_SYNC_INTERVAL_MS;
  const localChangeDebounceMs = options.localChangeDebounceMs ?? DEFAULT_LOCAL_CHANGE_DEBOUNCE_MS;
  const nowFn = options.now ?? (() => Date.now());
  const intervalLockedToZero = options.autoSyncIntervalMs === 0;
  const autoSyncOnStartup = options.autoSyncOnStartup ?? (options.autoSyncIntervalMs !== 0);
  const resumeSyncCooldownMs = options.resumeSyncCooldownMs ?? DEFAULT_RESUME_SYNC_COOLDOWN_MS;
  let autoSyncEnabled = options.autoSyncEnabled ?? true;
  let activeIntervalMs = autoSyncIntervalMs;

  let status: MobileSyncStatusState = {
    phase: "disconnected",
    provider: "webdav",
    connected: false,
    username: "",
    accountId: "",
    s3Endpoint: "",
    s3Region: "",
    s3Bucket: "",
    s3Prefix: "folio-sync",
    s3AccessKeyId: "",
    hasS3SecretKey: false,
    busy: false,
    lastSyncAt: null,
    progressText: "",
    error: null,
    warnings: [],
    booksCount: 0,
  };

  const extractProviderPatch = (davStatus: NativeWebDavStatus): Partial<MobileSyncStatusState> => ({
    provider: (davStatus.provider === "s3" ? "s3" : "webdav") as MobileSyncProvider,
    username: davStatus.username,
    accountId: davStatus.accountId,
    connected: davStatus.connected,
    s3Endpoint: davStatus.s3Endpoint ?? "",
    s3Region: davStatus.s3Region ?? "",
    s3Bucket: davStatus.s3Bucket ?? "",
    s3Prefix: davStatus.s3Prefix || "folio-sync",
    s3AccessKeyId: davStatus.s3AccessKeyId ?? "",
    hasS3SecretKey: Boolean(davStatus.hasS3SecretKey),
  });

  const getRemoteEtags = async (): Promise<Record<string, string>> => {
    const saved = await storage.getKv<Record<string, string>>(KV_KEYS.REMOTE_ETAGS);
    return saved && typeof saved === "object" ? { ...saved } : {};
  };

  const saveRemoteEtags = async (next: Record<string, string>): Promise<void> => {
    await storage.setKv(KV_KEYS.REMOTE_ETAGS, next);
  };

  const statusListeners = new Set<(next: MobileSyncStatusState) => void>();
  let inFlightSync: Promise<MobileSyncStatusState> | null = null;
  let queuedReason: string | null = null;
  let authPaused = false;
  let initialized = false;
  let disposed = false;
  let localChangeCounter = 0;
  let pendingLocalChanges = false;

  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribers: Array<() => void> = [];

  const emitStatus = (patch: Partial<MobileSyncStatusState>): MobileSyncStatusState => {
    status = {
      ...status,
      ...patch,
      warnings: patch.warnings ? [...patch.warnings] : [...status.warnings],
    };
    const snapshot: MobileSyncStatusState = { ...status, warnings: [...status.warnings] };
    for (const listener of Array.from(statusListeners)) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
    return snapshot;
  };

  const getDeviceId = async (): Promise<string> => {
    const existing = await storage.getKv<string>(KV_KEYS.DEVICE_ID);
    if (existing && /^[a-zA-Z0-9_-]{4,64}$/.test(existing)) {
      return existing;
    }
    const created = createMobileDeviceId();
    await storage.setKv(KV_KEYS.DEVICE_ID, created);
    return created;
  };

  const getOwnProgressDoc = async (): Promise<ProgressDocument> => {
    const saved = await storage.getKv<ProgressDocument>(KV_KEYS.OWN_PROGRESS);
    return mergeProgressDocuments([saved], nowFn());
  };

  const saveOwnProgressDoc = async (doc: ProgressDocument): Promise<void> => {
    const clean = mergeProgressDocuments([doc], nowFn());
    await storage.setKv(KV_KEYS.OWN_PROGRESS, clean);
  };

  const getRemoteProgressDoc = async (): Promise<ProgressDocument> => {
    const saved = await storage.getKv<ProgressDocument>(KV_KEYS.REMOTE_PROGRESS);
    return mergeProgressDocuments([saved], nowFn());
  };

  const getMergedProgress = async (): Promise<ProgressDocument> => {
    const [own, remote] = await Promise.all([getOwnProgressDoc(), getRemoteProgressDoc()]);
    return mergeProgressDocuments([own, remote], nowFn());
  };

  const getOwnStateDoc = async (): Promise<MobileDeviceStateDocV1> => {
    const deviceId = await getDeviceId();
    const saved = await storage.getKv<MobileDeviceStateDocV1>(KV_KEYS.OWN_STATE);
    if (!saved) return createEmptyStateDoc(deviceId);
    return {
      version: 1,
      deviceId,
      highlights: saved.highlights ?? {},
      bookMeta: saved.bookMeta ?? {},
      siyuanBindings: saved.siyuanBindings ?? {},
    };
  };

  const saveOwnStateDoc = async (doc: MobileDeviceStateDocV1): Promise<void> => {
    await storage.setKv(KV_KEYS.OWN_STATE, doc);
  };

  const getRemoteStateDoc = async (): Promise<MergedMobileState> => {
    const saved = await storage.getKv<MergedMobileState>(KV_KEYS.REMOTE_STATE);
    if (!saved) {
      return { highlights: {}, bookMeta: {}, siyuanBindings: {} };
    }
    return mergeStateDocuments(
      [
        {
          version: 1,
          deviceId: "remote-cache",
          highlights: saved.highlights ?? {},
          bookMeta: saved.bookMeta ?? {},
          siyuanBindings: saved.siyuanBindings ?? {},
        },
      ],
      nowFn(),
    );
  };

  const getMergedState = async (): Promise<MergedMobileState> => {
    const [own, remote] = await Promise.all([getOwnStateDoc(), getRemoteStateDoc()]);
    return mergeStateDocuments(
      [
        own,
        {
          version: 1,
          deviceId: "remote-cache",
          highlights: remote.highlights,
          bookMeta: remote.bookMeta,
          siyuanBindings: remote.siyuanBindings,
        },
      ],
      nowFn(),
    );
  };

  const davRequest = async (
    accountId: string,
    path: string,
    method: NativeWebDavMethod = "GET",
    body?: string,
    headers?: Record<string, string>,
  ): Promise<NativeWebDavResponse> => {
    const res = await bridge.call("webdavRequest", {
      accountId,
      path,
      method,
      body,
      headers,
    });
    if (res.status === 401 || res.status === 403) {
      throw new WebDavAuthError(
        status.provider === "s3"
          ? "对象存储授权失效，请在设置中核对 AccessKey、SecretKey 与空间权限。"
          : "坚果云授权失效，请在设置中重新填写应用密码。",
      );
    }
    if (res.status === 429) {
      throw new Error("云端暂时限制请求，请稍后再同步。");
    }
    if (res.status === 507) {
      throw new Error("云端空间或流量额度不足，已保留手机上的书籍。");
    }
    return res;
  };

  const readResponseBytes = async (res: NativeWebDavResponse): Promise<Uint8Array> => {
    if (res.downloadUrl) {
      return bridge.fetchDownloadUrl(res.downloadUrl);
    }
    return textEncoder.encode(res.body ?? "");
  };

  const ensureRemoteDir = async (
    accountId: string,
    dirPath: string,
    kvFlagKey: string,
  ): Promise<void> => {
    const ready = await storage.getKv<boolean>(kvFlagKey);
    if (ready) return;
    const res = await davRequest(accountId, `${dirPath}/`, "MKCOL");
    if (![200, 201, 204, 405].includes(res.status)) {
      throw new Error(`创建远端同步目录失败（HTTP ${res.status}）。`);
    }
    await storage.setKv(kvFlagKey, true);
  };

  const putDeviceJsonWithMkcol = async (
    accountId: string,
    dirPath: string,
    filePath: string,
    kvFlagKey: string,
    jsonPayload: string,
    label: string,
  ): Promise<void> => {
    await ensureRemoteDir(accountId, dirPath, kvFlagKey);
    let putRes = await davRequest(accountId, filePath, "PUT", jsonPayload, {
      "Content-Type": "application/json; charset=utf-8",
    });
    if (putRes.status === 404 || putRes.status === 409) {
      // Directory may have been removed remotely; re-create once and retry.
      await storage.setKv(kvFlagKey, false);
      await ensureRemoteDir(accountId, dirPath, kvFlagKey);
      putRes = await davRequest(accountId, filePath, "PUT", jsonPayload, {
        "Content-Type": "application/json; charset=utf-8",
      });
    }
    if (![200, 201, 204].includes(putRes.status)) {
      throw new Error(`${label}上传失败（HTTP ${putRes.status}），下次联网会重试。`);
    }
  };

  const syncProgressDocuments = async (accountId: string, deviceId: string): Promise<void> => {
    const nowMs = nowFn();
    const ownClean = await getOwnProgressDoc();
    const ownJson = JSON.stringify(ownClean);
    const ownRevision = await sha256Hex(ownJson);

    if (Object.keys(ownClean.positions).length > 0) {
      const prevUploaded = await storage.getKv<string>(KV_KEYS.UPLOADED_PROGRESS_REV);
      if (prevUploaded !== ownRevision) {
        await putDeviceJsonWithMkcol(
          accountId,
          REMOTE_PROGRESS_DIR,
          `${REMOTE_PROGRESS_DIR}/progress-${deviceId}.json`,
          KV_KEYS.PROGRESS_DIR_READY,
          ownJson,
          "阅读进度",
        );
        await storage.setKv(KV_KEYS.UPLOADED_PROGRESS_REV, ownRevision);
      }
    }

    const listing = await davRequest(accountId, `${REMOTE_PROGRESS_DIR}/`, "PROPFIND", undefined, {
      Depth: "1",
    });
    if (listing.status === 404) {
      return;
    }
    if (listing.status !== 207) {
      throw new Error(`读取远端进度目录失败（HTTP ${listing.status}）。`);
    }

    const xml = listing.body ?? textDecoder.decode(await readResponseBytes(listing));
    const entries = parseWebDavPropfindEntries(xml, PROGRESS_FILENAME_PATTERN);
    const ownFilename = `progress-${deviceId}.json`;

    const remoteEtags = await getRemoteEtags();
    const activePeerPaths = new Set<string>();
    const pendingEtags: Record<string, string> = {};

    const prevRemote = await getRemoteProgressDoc();
    const peerDocs: ProgressDocument[] = [prevRemote];

    for (const entry of entries) {
      if (entry.name === ownFilename) continue;
      const remotePath = `${REMOTE_PROGRESS_DIR}/${entry.name}`;
      activePeerPaths.add(remotePath);
      const cachedEtag = remoteEtags[remotePath];
      if (entry.etag && cachedEtag && entry.etag === cachedEtag) {
        continue;
      }
      const resp = await davRequest(
        accountId,
        remotePath,
        "GET",
        undefined,
        cachedEtag ? { "If-None-Match": cachedEtag } : undefined,
      );
      if (resp.status === 304) {
        if (entry.etag) pendingEtags[remotePath] = entry.etag;
        continue;
      }
      if (resp.status === 404) continue;
      if (resp.status !== 200) {
        throw new Error(`下载设备进度文件失败（HTTP ${resp.status}）。`);
      }
      const rawText = resp.body ?? textDecoder.decode(await readResponseBytes(resp));
      try {
        const parsed = JSON.parse(rawText) as ProgressDocument;
        peerDocs.push(parsed);
        const nextTag = normalizeEtag(resp.etag) ?? entry.etag;
        if (nextTag) {
          pendingEtags[remotePath] = nextTag;
        }
      } catch (err) {
        // Ignore single corrupt peer JSON file without failing the whole sync.
        if (!(err instanceof SyntaxError)) throw err;
      }
    }

    const mergedRemote = mergeProgressDocuments(peerDocs, nowMs);
    await storage.setKv(KV_KEYS.REMOTE_PROGRESS, mergedRemote);

    const nextEtags = await getRemoteEtags();
    for (const k of Object.keys(nextEtags)) {
      if (k.startsWith(`${REMOTE_PROGRESS_DIR}/`) && !activePeerPaths.has(k)) {
        delete nextEtags[k];
      }
    }
    Object.assign(nextEtags, pendingEtags);
    await saveRemoteEtags(nextEtags);
  };

  const syncStateDocuments = async (
    accountId: string,
    deviceId: string,
    warnings: string[],
  ): Promise<void> => {
    const nowMs = nowFn();
    const [ownRaw, prevRemote] = await Promise.all([getOwnStateDoc(), getRemoteStateDoc()]);

    // Anti-echo: strip any record strictly identical to an unmodified remote record.
    const ownFiltered = filterAntiEchoStateDoc(ownRaw, prevRemote, nowMs);
    const ownValidated = validateStateDoc(ownFiltered, nowMs);

    if (!isStateDocEmpty(ownValidated)) {
      const ownJson = JSON.stringify(ownValidated);
      const ownRevision = await sha256Hex(ownJson);
      const prevUploaded = await storage.getKv<string>(KV_KEYS.UPLOADED_STATE_REV);
      if (prevUploaded !== ownRevision) {
        await putDeviceJsonWithMkcol(
          accountId,
          REMOTE_STATE_DIR,
          `${REMOTE_STATE_DIR}/state-${deviceId}.json`,
          KV_KEYS.STATE_DIR_READY,
          ownJson,
          "轻量状态",
        );
        await storage.setKv(KV_KEYS.UPLOADED_STATE_REV, ownRevision);
      }
    }

    const listing = await davRequest(accountId, `${REMOTE_STATE_DIR}/`, "PROPFIND", undefined, {
      Depth: "1",
    });
    if (listing.status === 404) {
      // Spec Section 3.1: silently initialize empty state when `/AI阅读卡片/state/` is absent.
      if (!(await storage.getKv<MergedMobileState>(KV_KEYS.REMOTE_STATE))) {
        await storage.setKv(KV_KEYS.REMOTE_STATE, {
          highlights: {},
          bookMeta: {},
          siyuanBindings: {},
        });
      }
      return;
    }
    if (listing.status !== 207) {
      throw new Error(`读取远端状态目录失败（HTTP ${listing.status}）。`);
    }

    const xml = listing.body ?? textDecoder.decode(await readResponseBytes(listing));
    const entries = parseWebDavPropfindEntries(xml, STATE_FILENAME_PATTERN);
    const ownFilename = `state-${deviceId}.json`;

    const remoteEtags = await getRemoteEtags();
    const activePeerPaths = new Set<string>();
    const pendingEtags: Record<string, string> = {};

    const peerDocs: MobileDeviceStateDocV1[] = [
      {
        version: 1,
        deviceId: "remote-cache",
        highlights: prevRemote.highlights,
        bookMeta: prevRemote.bookMeta,
        siyuanBindings: prevRemote.siyuanBindings,
      },
    ];

    for (const entry of entries) {
      if (entry.name === ownFilename) continue;
      const remotePath = `${REMOTE_STATE_DIR}/${entry.name}`;
      activePeerPaths.add(remotePath);
      const cachedEtag = remoteEtags[remotePath];
      if (entry.etag && cachedEtag && entry.etag === cachedEtag) {
        continue;
      }
      const resp = await davRequest(
        accountId,
        remotePath,
        "GET",
        undefined,
        cachedEtag ? { "If-None-Match": cachedEtag } : undefined,
      );
      if (resp.status === 304) {
        if (entry.etag) pendingEtags[remotePath] = entry.etag;
        continue;
      }
      if (resp.status === 404) continue;
      if (resp.status !== 200) {
        throw new Error(`下载设备状态文件失败（HTTP ${resp.status}）。`);
      }
      const rawText = resp.body ?? textDecoder.decode(await readResponseBytes(resp));
      const byteLen = utf8ByteLength(rawText);
      if (byteLen > MAX_STATE_DOC_BYTES) {
        warnings.push(`跳过超限设备状态文件 ${entry.name}（超过 4 MB）。`);
        continue;
      }
      try {
        const parsed = JSON.parse(rawText) as MobileDeviceStateDocV1;
        peerDocs.push(parsed);
        const nextTag = normalizeEtag(resp.etag) ?? entry.etag;
        if (nextTag) {
          pendingEtags[remotePath] = nextTag;
        }
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        warnings.push(`已跳过损坏的设备状态文件 ${entry.name}。`);
      }
    }

    const mergedRemote = mergeStateDocuments(peerDocs, nowMs);
    await storage.setKv(KV_KEYS.REMOTE_STATE, mergedRemote);

    const nextEtags = await getRemoteEtags();
    for (const k of Object.keys(nextEtags)) {
      if (k.startsWith(`${REMOTE_STATE_DIR}/`) && !activePeerPaths.has(k)) {
        delete nextEtags[k];
      }
    }
    Object.assign(nextEtags, pendingEtags);
    await saveRemoteEtags(nextEtags);
  };

  const performSyncOnce = async (): Promise<MobileSyncStatusState> => {
    const davStatus = await bridge.call("webdavStatus", {});
    const providerPatch = extractProviderPatch(davStatus);
    if (!davStatus.connected || !davStatus.accountId) {
      const existingManifest = await storage.getKv<LibraryManifestV2>(KV_KEYS.LIBRARY_MANIFEST);
      return emitStatus({
        ...providerPatch,
        phase: "disconnected",
        connected: false,
        busy: false,
        progressText: "",
        error: null,
        booksCount: existingManifest?.books.length ?? 0,
      });
    }

    const prevAccountId = await storage.getKv<string>(KV_KEYS.ACCOUNT_ID);
    if (prevAccountId && prevAccountId !== davStatus.accountId) {
      await storage.deleteKv(KV_KEYS.UPLOADED_PROGRESS_REV);
      await storage.deleteKv(KV_KEYS.UPLOADED_STATE_REV);
      await storage.deleteKv(KV_KEYS.PROGRESS_DIR_READY);
      await storage.deleteKv(KV_KEYS.STATE_DIR_READY);
      await storage.deleteKv(KV_KEYS.REMOTE_ETAGS);
      await storage.clearDownloadCache();
    }
    await storage.setKv(KV_KEYS.ACCOUNT_ID, davStatus.accountId);

    const warnings: string[] = [];
    emitStatus({
      ...providerPatch,
      phase: "syncing",
      connected: true,
      busy: true,
      progressText: "正在检查书架清单…",
      error: null,
      warnings: [],
    });

    const stagedBookIds: string[] = [];
    try {
      const remoteEtags = await getRemoteEtags();
      const cachedManifest = await storage.getKv<LibraryManifestV2>(KV_KEYS.LIBRARY_MANIFEST);
      const cachedExtManifest = await storage.getKv<FolioMobileExtManifestV1>(KV_KEYS.EXT_MANIFEST);

      // 1. Conditionally fetch & validate `library-v2.json` (If-None-Match -> 304 skips body)
      const manifestCachedTag = cachedManifest
        ? remoteEtags[REMOTE_LIBRARY_MANIFEST_PATH]
        : undefined;
      const manifestResp = await davRequest(
        davStatus.accountId,
        REMOTE_LIBRARY_MANIFEST_PATH,
        "GET",
        undefined,
        manifestCachedTag ? { "If-None-Match": manifestCachedTag } : undefined,
      );
      let manifest: LibraryManifestV2;
      let nextManifestEtag = manifestCachedTag;
      if (manifestResp.status === 304 && cachedManifest) {
        manifest = cachedManifest;
        nextManifestEtag = normalizeEtag(manifestResp.etag) ?? manifestCachedTag;
      } else if (manifestResp.status === 404) {
        throw new Error("电脑还没有上传书架，请先在电脑端 Folio 同步一次。");
      } else if (manifestResp.status !== 200) {
        throw new Error(`同步书架清单失败（HTTP ${manifestResp.status}）。`);
      } else {
        const manifestRaw =
          manifestResp.body ?? textDecoder.decode(await readResponseBytes(manifestResp));
        manifest = validateLibraryManifestV2(JSON.parse(manifestRaw));
        nextManifestEtag = normalizeEtag(manifestResp.etag);
      }

      // 2. Conditionally fetch optional `folio-ext-v1.json` (404 silently degrades, 304 reuses cache)
      let extManifest: FolioMobileExtManifestV1 | null = null;
      const extMap = new Map<string, FolioMobileExtBookEntry>();
      const extCachedTag = cachedExtManifest ? remoteEtags[REMOTE_EXT_MANIFEST_PATH] : undefined;
      const extResp = await davRequest(
        davStatus.accountId,
        REMOTE_EXT_MANIFEST_PATH,
        "GET",
        undefined,
        extCachedTag ? { "If-None-Match": extCachedTag } : undefined,
      );
      let nextExtEtag = extCachedTag;
      if (extResp.status === 304 && cachedExtManifest) {
        extManifest = cachedExtManifest;
        for (const item of extManifest.books) {
          extMap.set(item.id, item);
        }
        nextExtEtag = normalizeEtag(extResp.etag) ?? extCachedTag;
      } else if (extResp.status === 200) {
        try {
          const extRaw = extResp.body ?? textDecoder.decode(await readResponseBytes(extResp));
          extManifest = validateExtManifestV1(JSON.parse(extRaw), nowFn());
          for (const item of extManifest.books) {
            extMap.set(item.id, item);
          }
          nextExtEtag = normalizeEtag(extResp.etag);
        } catch (err) {
          warnings.push(
            `扩展清单解析异常，已降级仅使用基础书架：${err instanceof Error ? err.message : String(err)}`,
          );
          extManifest = null;
          nextExtEtag = undefined;
        }
      } else if (extResp.status === 404) {
        nextExtEtag = undefined;
      } else {
        warnings.push(`扩展清单读取失败（HTTP ${extResp.status}），已降级仅使用基础书架。`);
      }

      // 3. Download, SHA-256 verify (reusing resumable verified download cache across interrupted syncs),
      //    and stage all new/changed books BEFORE touching committed storage.
      const existingBundles = await storage.listBookBundles();
      const existingById = new Map<string, StoredBookBundle>(
        existingBundles.map((b) => [b.entry.id, b]),
      );

      const syncNow = nowFn();
      const fetchVerifiedImmutable = async (
        fileName: string,
        expectedSha256: string,
        maxBytes: number,
        exactBytes: number | undefined,
        failPrefix: string,
      ): Promise<Uint8Array> => {
        const cached = await storage.getCachedDownload(fileName);
        if (
          cached &&
          cached.sha256 === expectedSha256 &&
          cached.bytes.byteLength <= maxBytes &&
          (exactBytes === undefined || cached.bytes.byteLength === exactBytes)
        ) {
          const cachedSha = await sha256Hex(cached.bytes);
          if (cachedSha === expectedSha256) {
            return cached.bytes;
          }
          await storage.clearDownloadCache([fileName]);
        }

        const resp = await davRequest(davStatus.accountId, `${REMOTE_ROOT_DIR}/${fileName}`, "GET");
        if (resp.status !== 200) {
          throw new Error(`${failPrefix}下载失败，已保留原来的离线版本。`);
        }
        const downloadedBytes = await readResponseBytes(resp);
        if (
          downloadedBytes.byteLength > maxBytes ||
          (exactBytes !== undefined && downloadedBytes.byteLength !== exactBytes)
        ) {
          throw new Error(`${failPrefix}大小校验失败，已保留原来的离线版本。`);
        }
        const actualSha = await sha256Hex(downloadedBytes);
        if (actualSha !== expectedSha256) {
          throw new Error(`${failPrefix} SHA-256 校验失败，已保留原来的离线版本。`);
        }
        await storage.putCachedDownload({
          key: fileName,
          sha256: expectedSha256,
          bytes: downloadedBytes,
          cachedAt: syncNow,
        });
        return downloadedBytes;
      };

      for (const entry of manifest.books) {
        const oldBundle = existingById.get(entry.id) ?? null;
        const oldEpub = await storage.getBookEpub(entry.id);
        const extEntry = extMap.get(entry.id);

        const needEpub =
          !oldBundle ||
          oldBundle.entry.epubRevision !== entry.epubRevision ||
          !oldEpub ||
          oldEpub.revision !== entry.epubRevision;
        const needCards =
          !oldBundle ||
          oldBundle.entry.cardsRevision !== entry.cardsRevision ||
          !oldBundle.snapshot;
        const targetChatsRev = extEntry?.desktopChatsRevision;
        const targetChatsFile = extEntry?.desktopChatsFile;
        const needChats = Boolean(
          targetChatsRev &&
            targetChatsFile &&
            (!oldBundle || oldBundle.desktopChatsRevision !== targetChatsRev),
        );
        const needMetadataRefresh = Boolean(
          !oldBundle ||
            oldBundle.entry.title !== entry.title ||
            oldBundle.entry.cards !== entry.cards ||
            oldBundle.entry.chapters !== entry.chapters ||
            (extEntry && extEntry.author && extEntry.author !== oldBundle.author),
        );

        if (!needEpub && !needCards && !needChats && !needMetadataRefresh) {
          continue;
        }

        emitStatus({ progressText: `正在同步《${entry.title}》…` });

        let nextEpubBytes: Uint8Array | undefined;
        let nextEpubRevision: string | undefined;
        if (needEpub) {
          nextEpubBytes = await fetchVerifiedImmutable(
            entry.epubFile,
            entry.epubRevision,
            MAX_EPUB_BYTES,
            entry.bytes,
            `《${entry.title}》原书`,
          );
          nextEpubRevision = entry.epubRevision;
        }

        let nextSnapshot: MobileSnapshotV1 | null = oldBundle?.snapshot ?? null;
        if (needCards) {
          const cardsBytes = await fetchVerifiedImmutable(
            entry.cardsFile,
            entry.cardsRevision,
            MAX_CARDS_BYTES,
            undefined,
            `《${entry.title}》卡片快照`,
          );
          const parsedSnapshot = JSON.parse(textDecoder.decode(cardsBytes)) as unknown;
          nextSnapshot = validateMobileSnapshotV1(parsedSnapshot, entry.id, cardsBytes.byteLength);
        }

        let nextDesktopChats: DesktopChatsSnapshotV1 | null = oldBundle?.desktopChats ?? null;
        let nextDesktopChatsRev: string | undefined = oldBundle?.desktopChatsRevision;
        if (needChats && targetChatsFile && targetChatsRev) {
          const chatsBytes = await fetchVerifiedImmutable(
            targetChatsFile,
            targetChatsRev,
            MAX_DESKTOP_CHATS_BYTES,
            undefined,
            `《${entry.title}》桌面对话快照`,
          );
          const parsedChats = JSON.parse(textDecoder.decode(chatsBytes)) as unknown;
          nextDesktopChats = validateDesktopChatsSnapshotV1(
            parsedChats,
            entry.id,
            chatsBytes.byteLength,
          );
          nextDesktopChatsRev = targetChatsRev;
        } else if (extEntry && !targetChatsRev && !targetChatsFile && extEntry.chatCount === 0) {
          nextDesktopChats = null;
          nextDesktopChatsRev = undefined;
        }

        const nextBundle: StoredBookBundle = {
          entry,
          snapshot: nextSnapshot,
          desktopChats: nextDesktopChats,
          desktopChatsRevision: nextDesktopChatsRev,
          coverDataUrl: needEpub ? null : (oldBundle?.coverDataUrl ?? null),
          author: extEntry?.author?.trim() || oldBundle?.author || "",
          metaExtracted: needEpub ? false : (oldBundle?.metaExtracted ?? false),
          addedAt: oldBundle?.addedAt ?? syncNow,
          lastOpenedAt: oldBundle?.lastOpenedAt ?? null,
          lastView: oldBundle?.lastView ?? "summary",
        };

        await storage.putStagedBook({
          bookHash: entry.id,
          bundle: nextBundle,
          epubBytes: nextEpubBytes,
          epubRevision: nextEpubRevision,
        });
        stagedBookIds.push(entry.id);
      }

      // 4. Single atomic commit of all staged books + new manifests
      const manifestIds = new Set(manifest.books.map((b) => b.id));
      const pruneRemovedBookIds = existingBundles
        .map((b) => b.entry.id)
        .filter((id) => !manifestIds.has(id));

      await storage.commitStagedSync({
        manifest,
        extManifest,
        stagedBookIds,
        pruneRemovedBookIds,
      });

      // Clear verified download cache once atomically committed so zero duplicate storage remains.
      await storage.clearDownloadCache();

      // Persist manifest ETags for conditional 304 checks on subsequent polls.
      const updatedManifestEtags = await getRemoteEtags();
      if (nextManifestEtag) {
        updatedManifestEtags[REMOTE_LIBRARY_MANIFEST_PATH] = nextManifestEtag;
      } else {
        delete updatedManifestEtags[REMOTE_LIBRARY_MANIFEST_PATH];
      }
      if (nextExtEtag) {
        updatedManifestEtags[REMOTE_EXT_MANIFEST_PATH] = nextExtEtag;
      } else {
        delete updatedManifestEtags[REMOTE_EXT_MANIFEST_PATH];
      }
      await saveRemoteEtags(updatedManifestEtags);

      // 5. Bidirectional progress & state sync
      const deviceId = await getDeviceId();
      emitStatus({ progressText: "正在同步阅读进度与高亮状态…" });
      await syncProgressDocuments(davStatus.accountId, deviceId);
      await syncStateDocuments(davStatus.accountId, deviceId, warnings);

      const finishedAt = nowFn();
      await storage.setKv(KV_KEYS.LAST_SYNC_AT, finishedAt);
      authPaused = false;

      return emitStatus({
        phase: warnings.length > 0 ? "warning" : "synced",
        connected: true,
        busy: false,
        lastSyncAt: finishedAt,
        progressText:
          warnings.length > 0 ? "已同步（存在部分提示）" : "已同步 · 下载的书籍可离线阅读",
        error: null,
        warnings,
        booksCount: manifest.books.length,
      });
    } catch (err) {
      const isAuthErr = err instanceof WebDavAuthError;
      if (isAuthErr) {
        authPaused = true;
      }
      const message = err instanceof Error ? err.message : String(err);
      const existingManifest = await storage.getKv<LibraryManifestV2>(KV_KEYS.LIBRARY_MANIFEST);
      return emitStatus({
        phase: "error",
        connected: isAuthErr ? false : status.connected,
        busy: false,
        progressText: "",
        error: message,
        warnings,
        booksCount: existingManifest?.books.length ?? status.booksCount,
      });
    } finally {
      if (stagedBookIds.length > 0) {
        try {
          await storage.clearStaging(stagedBookIds);
        } catch {
          // Best-effort staging cleanup.
        }
      }
    }
  };

  const triggerSync = async (reason = "manual"): Promise<MobileSyncStatusState> => {
    if (disposed) return getStatus();
    if (inFlightSync) {
      queuedReason = reason;
      return inFlightSync;
    }
    const run = (async (): Promise<MobileSyncStatusState> => {
      const changeVersionAtStart = localChangeCounter;
      try {
        const result = await performSyncOnce();
        if (
          (result.phase === "synced" || result.phase === "warning") &&
          localChangeCounter === changeVersionAtStart
        ) {
          pendingLocalChanges = false;
        }
        return result;
      } finally {
        inFlightSync = null;
        const nextReason = queuedReason;
        queuedReason = null;
        if (nextReason && !disposed && !authPaused && status.connected) {
          void triggerSync(nextReason);
        }
      }
    })();
    inFlightSync = run;
    return run;
  };

  const maybeAutoSync = (reason: string): void => {
    if (disposed || authPaused || !status.connected || !autoSyncEnabled || inFlightSync) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (reason === "app-resume" || reason === "visibility-resume") {
      const lastSyncAt = status.lastSyncAt;
      if (
        !pendingLocalChanges &&
        lastSyncAt !== null &&
        nowFn() - lastSyncAt < resumeSyncCooldownMs
      ) {
        return;
      }
    }
    void triggerSync(reason);
  };

  const rebuildPeriodicTimer = (): void => {
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
    if (!initialized || disposed || !autoSyncEnabled || activeIntervalMs <= 0) return;
    periodicTimer = setInterval(() => {
      maybeAutoSync("periodic");
    }, activeIntervalMs);
  };

  const configureAutoSync = (config: { enabled: boolean; intervalMs?: number }): void => {
    if (disposed) return;
    const wasEnabled = autoSyncEnabled;
    autoSyncEnabled = config.enabled;

    if (config.intervalMs !== undefined && !intervalLockedToZero) {
      activeIntervalMs = Math.max(0, config.intervalMs);
    }

    if (!autoSyncEnabled) {
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      return;
    }

    rebuildPeriodicTimer();

    if (!wasEnabled && initialized && status.connected && !authPaused) {
      const lastSyncAt = status.lastSyncAt;
      if (pendingLocalChanges || lastSyncAt === null || nowFn() - lastSyncAt >= resumeSyncCooldownMs) {
        maybeAutoSync("auto-sync-enabled");
      }
    }
  };

  const scheduleLocalChangeSync = (reason = "local-change"): void => {
    if (disposed) return;
    localChangeCounter += 1;
    pendingLocalChanges = true;
    if (authPaused || !status.connected || !autoSyncEnabled) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      maybeAutoSync(reason);
    }, localChangeDebounceMs);
  };

  const getStatus = (): MobileSyncStatusState => ({
    ...status,
    warnings: [...status.warnings],
  });

  return {
    async init(): Promise<void> {
      if (initialized) return;
      initialized = true;
      await storage.init();
      await getDeviceId();

      const [davStatus, savedManifest, savedLastSync] = await Promise.all([
        bridge.call("webdavStatus", {}),
        storage.getKv<LibraryManifestV2>(KV_KEYS.LIBRARY_MANIFEST),
        storage.getKv<number>(KV_KEYS.LAST_SYNC_AT),
      ]);

      emitStatus({
        ...extractProviderPatch(davStatus),
        phase: davStatus.connected ? (savedLastSync ? "synced" : "idle") : "disconnected",
        busy: false,
        lastSyncAt: savedLastSync,
        progressText: davStatus.connected && savedLastSync ? "已同步 · 可离线阅读" : "",
        error: null,
        warnings: [],
        booksCount: savedManifest?.books.length ?? 0,
      });

      // Subscribe to Android lifecycle & connectivity events
      unsubscribers.push(
        bridge.subscribe("app-resume", () => {
          maybeAutoSync("app-resume");
        }),
      );
      unsubscribers.push(
        bridge.subscribe("network-online", () => {
          maybeAutoSync("network-online");
        }),
      );

      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        const onOnline = () => maybeAutoSync("browser-online");
        window.addEventListener("online", onOnline);
        unsubscribers.push(() => window.removeEventListener("online", onOnline));
      }

      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        const doc = document;
        const onVisibilityChange = () => {
          if (doc.visibilityState === "visible") {
            maybeAutoSync("visibility-resume");
          }
        };
        doc.addEventListener("visibilitychange", onVisibilityChange);
        unsubscribers.push(() => doc.removeEventListener("visibilitychange", onVisibilityChange));
      }

      rebuildPeriodicTimer();

      if (status.connected && autoSyncEnabled && autoSyncOnStartup) {
        maybeAutoSync("startup");
      }
    },

    getDeviceId,
    getStatus,

    subscribeStatus(listener: (next: MobileSyncStatusState) => void): () => void {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },

    async connectWebDav(username: string, password?: string): Promise<MobileSyncStatusState> {
      const res = await bridge.call("webdavConnect", {
        provider: "webdav",
        username,
        password,
      });
      authPaused = false;
      emitStatus({
        ...extractProviderPatch(res),
        phase: res.connected ? "idle" : "disconnected",
        error: null,
      });
      if (res.connected) {
        return triggerSync("connect");
      }
      return getStatus();
    },

    async connectS3(params: {
      endpoint: string;
      region: string;
      bucket: string;
      prefix?: string;
      accessKeyId: string;
      secretAccessKey?: string;
    }): Promise<MobileSyncStatusState> {
      const res = await bridge.call("webdavConnect", {
        provider: "s3",
        s3Endpoint: params.endpoint,
        s3Region: params.region,
        s3Bucket: params.bucket,
        s3Prefix: params.prefix,
        s3AccessKeyId: params.accessKeyId,
        s3SecretAccessKey: params.secretAccessKey,
      });
      authPaused = false;
      emitStatus({
        ...extractProviderPatch(res),
        phase: res.connected ? "idle" : "disconnected",
        error: null,
      });
      if (res.connected) {
        return triggerSync("connect");
      }
      return getStatus();
    },

    async disconnectWebDav(): Promise<MobileSyncStatusState> {
      await bridge.call("webdavDisconnect", {});
      authPaused = false;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      await storage.deleteKv(KV_KEYS.REMOTE_ETAGS);
      await storage.clearDownloadCache();
      // Keep offline books intact; only update connection state.
      return emitStatus({
        phase: "disconnected",
        connected: false,
        busy: false,
        progressText: "",
        error: null,
        warnings: [],
      });
    },

    triggerSync,
    configureAutoSync,
    scheduleLocalChangeSync,
    getMergedProgress,
    getMergedState,
    getOwnStateDoc,
    saveOwnStateDoc,
    getOwnProgressDoc,
    saveOwnProgressDoc,

    dispose(): void {
      disposed = true;
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      while (unsubscribers.length > 0) {
        const fn = unsubscribers.pop();
        fn?.();
      }
      statusListeners.clear();
    },
  };
}
