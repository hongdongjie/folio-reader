/**
 * Folio Mobile — Offline Persistence Layer (IndexedDB + Node/Vitest Memory Adapter)
 *
 * Stores:
 * - `kv`: settings, deviceId, manifests, lastSyncAt, own/remote progress & state, sync revisions
 * - `books`: committed per-book metadata, snapshot, desktop read-only chats, cover/author cache
 * - `epubs`: raw EPUB bytes separated from book metadata to keep shelf queries lightweight
 * - `staging`: temporary staging area committed atomically in a single IDB transaction
 * - `localChats`: mobile-only AI chat sessions (NEVER synced back to desktop)
 */

import type {
  DesktopChatsSnapshotV1,
  FolioMobileExtManifestV1,
  LibraryManifestEntry,
  LibraryManifestV2,
  MobileAiSession,
  MobileBookView,
} from "../../../shared/contracts";

export const DEFAULT_MOBILE_DB_NAME = "folio-mobile-v1";
const DB_VERSION = 2;

export const KV_KEYS = {
  SETTINGS: "settings",
  DEVICE_ID: "deviceId",
  ACCOUNT_ID: "accountId",
  LIBRARY_MANIFEST: "libraryManifest",
  EXT_MANIFEST: "extManifest",
  LAST_SYNC_AT: "lastSyncAt",
  UPLOADED_PROGRESS_REV: "uploadedProgressRev",
  UPLOADED_STATE_REV: "uploadedStateRev",
  OWN_PROGRESS: "ownProgress",
  REMOTE_PROGRESS: "remoteProgress",
  OWN_STATE: "ownState",
  REMOTE_STATE: "remoteState",
  PROGRESS_DIR_READY: "progressDirReady",
  STATE_DIR_READY: "stateDirReady",
  REMOTE_ETAGS: "remoteEtags",
} as const;

export interface CachedDownloadRecord {
  key: string;
  sha256: string;
  bytes: Uint8Array;
  cachedAt: number;
}

export interface StoredBookBundle {
  entry: LibraryManifestEntry;
  snapshot: import("../../../shared/contracts").MobileSnapshotV1 | null;
  desktopChats: DesktopChatsSnapshotV1 | null;
  desktopChatsRevision?: string;
  coverDataUrl: string | null;
  author: string;
  metaExtracted: boolean;
  addedAt: number;
  lastOpenedAt: number | null;
  lastView: MobileBookView;
}

export interface StoredEpubRecord {
  bookHash: string;
  revision: string;
  bytes: Uint8Array;
}

export interface StagedSyncBook {
  bookHash: string;
  bundle: StoredBookBundle;
  epubBytes?: Uint8Array;
  epubRevision?: string;
}

export interface AtomicSyncCommit {
  manifest: LibraryManifestV2;
  extManifest: FolioMobileExtManifestV1 | null;
  stagedBookIds: string[];
  pruneRemovedBookIds?: string[];
}

export interface MobileStorage {
  readonly backend: "indexeddb" | "memory";
  init(): Promise<void>;
  getKv<T>(key: string): Promise<T | null>;
  setKv<T>(key: string, value: T): Promise<void>;
  deleteKv(key: string): Promise<void>;

  getBookBundle(bookHash: string): Promise<StoredBookBundle | null>;
  listBookBundles(): Promise<StoredBookBundle[]>;
  putBookBundle(bundle: StoredBookBundle): Promise<void>;

  getBookEpub(bookHash: string): Promise<StoredEpubRecord | null>;
  putBookEpub(record: StoredEpubRecord): Promise<void>;

  putStagedBook(staged: StagedSyncBook): Promise<void>;
  getStagedBook(bookHash: string): Promise<StagedSyncBook | null>;
  clearStaging(bookHashes?: string[]): Promise<void>;

  getCachedDownload(key: string): Promise<CachedDownloadRecord | null>;
  putCachedDownload(record: CachedDownloadRecord): Promise<void>;
  clearDownloadCache(keys?: string[]): Promise<void>;

  /**
   * Atomically commits all staged books/EPUBs together with the new library & ext manifests
   * in a single transaction, leaving committed offline data untouched on any failure.
   */
  commitStagedSync(commit: AtomicSyncCommit): Promise<void>;

  listLocalChatSessions(bookHash: string): Promise<MobileAiSession[]>;
  getLocalChatSession(sessionId: string): Promise<MobileAiSession | null>;
  putLocalChatSession(session: MobileAiSession): Promise<void>;
  deleteLocalChatSession(sessionId: string): Promise<void>;

  close(): void;
}

function deepClone<T>(value: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

// =============================================================================
// 1. In-Memory Storage Adapter (Node Vitest & Non-IDB Fallback)
// =============================================================================

export function createMemoryMobileStorage(): MobileStorage {
  const kv = new Map<string, unknown>();
  const books = new Map<string, StoredBookBundle>();
  const epubs = new Map<string, StoredEpubRecord>();
  const staging = new Map<string, StagedSyncBook>();
  const downloadCache = new Map<string, CachedDownloadRecord>();
  const localChats = new Map<string, MobileAiSession>();

  return {
    backend: "memory",

    async init(): Promise<void> {
      // No-op for memory backend.
    },

    async getKv<T>(key: string): Promise<T | null> {
      if (!kv.has(key)) return null;
      return deepClone(kv.get(key) as T);
    },

    async setKv<T>(key: string, value: T): Promise<void> {
      kv.set(key, deepClone(value));
    },

    async deleteKv(key: string): Promise<void> {
      kv.delete(key);
    },

    async getBookBundle(bookHash: string): Promise<StoredBookBundle | null> {
      const found = books.get(bookHash);
      return found ? deepClone(found) : null;
    },

    async listBookBundles(): Promise<StoredBookBundle[]> {
      return Array.from(books.values(), (b) => deepClone(b));
    },

    async putBookBundle(bundle: StoredBookBundle): Promise<void> {
      books.set(bundle.entry.id, deepClone(bundle));
    },

    async getBookEpub(bookHash: string): Promise<StoredEpubRecord | null> {
      const found = epubs.get(bookHash);
      if (!found) return null;
      return {
        bookHash: found.bookHash,
        revision: found.revision,
        bytes: found.bytes.slice(),
      };
    },

    async putBookEpub(record: StoredEpubRecord): Promise<void> {
      epubs.set(record.bookHash, {
        bookHash: record.bookHash,
        revision: record.revision,
        bytes: record.bytes.slice(),
      });
    },

    async putStagedBook(staged: StagedSyncBook): Promise<void> {
      staging.set(staged.bookHash, {
        bookHash: staged.bookHash,
        bundle: deepClone(staged.bundle),
        epubBytes: staged.epubBytes ? staged.epubBytes.slice() : undefined,
        epubRevision: staged.epubRevision,
      });
    },

    async getStagedBook(bookHash: string): Promise<StagedSyncBook | null> {
      const found = staging.get(bookHash);
      if (!found) return null;
      return {
        bookHash: found.bookHash,
        bundle: deepClone(found.bundle),
        epubBytes: found.epubBytes ? found.epubBytes.slice() : undefined,
        epubRevision: found.epubRevision,
      };
    },

    async clearStaging(bookHashes?: string[]): Promise<void> {
      if (!bookHashes) {
        staging.clear();
        return;
      }
      for (const id of bookHashes) {
        staging.delete(id);
      }
    },

    async getCachedDownload(key: string): Promise<CachedDownloadRecord | null> {
      const found = downloadCache.get(key);
      if (!found) return null;
      return {
        key: found.key,
        sha256: found.sha256,
        bytes: found.bytes.slice(),
        cachedAt: found.cachedAt,
      };
    },

    async putCachedDownload(record: CachedDownloadRecord): Promise<void> {
      downloadCache.set(record.key, {
        key: record.key,
        sha256: record.sha256,
        bytes: record.bytes.slice(),
        cachedAt: record.cachedAt,
      });
    },

    async clearDownloadCache(keys?: string[]): Promise<void> {
      if (!keys) {
        downloadCache.clear();
        return;
      }
      for (const key of keys) {
        downloadCache.delete(key);
      }
    },

    async commitStagedSync(commit: AtomicSyncCommit): Promise<void> {
      // Pre-validate all staged items exist before mutating anything.
      const stagedList: StagedSyncBook[] = [];
      for (const id of commit.stagedBookIds) {
        const staged = staging.get(id);
        if (!staged) {
          throw new Error(`原子提交失败：缺少暂存书籍 ${id}。`);
        }
        stagedList.push(staged);
      }

      // Apply all mutations synchronously so partial state cannot occur.
      for (const staged of stagedList) {
        books.set(staged.bookHash, deepClone(staged.bundle));
        if (staged.epubBytes && staged.epubRevision) {
          epubs.set(staged.bookHash, {
            bookHash: staged.bookHash,
            revision: staged.epubRevision,
            bytes: staged.epubBytes.slice(),
          });
        }
        staging.delete(staged.bookHash);
      }

      if (commit.pruneRemovedBookIds) {
        for (const removedId of commit.pruneRemovedBookIds) {
          books.delete(removedId);
          epubs.delete(removedId);
        }
      }

      kv.set(KV_KEYS.LIBRARY_MANIFEST, deepClone(commit.manifest));
      if (commit.extManifest) {
        kv.set(KV_KEYS.EXT_MANIFEST, deepClone(commit.extManifest));
      } else {
        kv.delete(KV_KEYS.EXT_MANIFEST);
      }
    },

    async listLocalChatSessions(bookHash: string): Promise<MobileAiSession[]> {
      const list: MobileAiSession[] = [];
      for (const session of localChats.values()) {
        if (session.bookHash === bookHash) {
          list.push(deepClone(session));
        }
      }
      return list;
    },

    async getLocalChatSession(sessionId: string): Promise<MobileAiSession | null> {
      const found = localChats.get(sessionId);
      return found ? deepClone(found) : null;
    },

    async putLocalChatSession(session: MobileAiSession): Promise<void> {
      localChats.set(session.id, deepClone(session));
    },

    async deleteLocalChatSession(sessionId: string): Promise<void> {
      localChats.delete(sessionId);
    },

    close(): void {
      // No-op for memory backend.
    },
  };
}

// =============================================================================
// 2. IndexedDB Storage Adapter (Android WebView & Browser)
// =============================================================================

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 请求失败。"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败。"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务已回滚。"));
  });
}

export function createIndexedDbMobileStorage(dbName = DEFAULT_MOBILE_DB_NAME): MobileStorage {
  let dbPromise: Promise<IDBDatabase> | null = null;
  let openDb: IDBDatabase | null = null;

  const ensureDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("kv")) {
          db.createObjectStore("kv");
        }
        if (!db.objectStoreNames.contains("books")) {
          db.createObjectStore("books", { keyPath: "entry.id" });
        }
        if (!db.objectStoreNames.contains("epubs")) {
          db.createObjectStore("epubs", { keyPath: "bookHash" });
        }
        if (!db.objectStoreNames.contains("staging")) {
          db.createObjectStore("staging", { keyPath: "bookHash" });
        }
        if (!db.objectStoreNames.contains("downloadCache")) {
          db.createObjectStore("downloadCache", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("localChats")) {
          const chatStore = db.createObjectStore("localChats", { keyPath: "id" });
          chatStore.createIndex("byBookHash", "bookHash", { unique: false });
        }
      };
      req.onsuccess = () => {
        openDb = req.result;
        resolve(req.result);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error ?? new Error("打开离线数据库失败。"));
      };
    });
    return dbPromise;
  };

  return {
    backend: "indexeddb",

    async init(): Promise<void> {
      await ensureDb();
    },

    async getKv<T>(key: string): Promise<T | null> {
      const db = await ensureDb();
      const tx = db.transaction("kv", "readonly");
      const val = await requestToPromise(tx.objectStore("kv").get(key));
      return val === undefined ? null : (val as T);
    },

    async setKv<T>(key: string, value: T): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      await transactionDone(tx);
    },

    async deleteKv(key: string): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").delete(key);
      await transactionDone(tx);
    },

    async getBookBundle(bookHash: string): Promise<StoredBookBundle | null> {
      const db = await ensureDb();
      const tx = db.transaction("books", "readonly");
      const val = await requestToPromise(tx.objectStore("books").get(bookHash));
      return val ? (val as StoredBookBundle) : null;
    },

    async listBookBundles(): Promise<StoredBookBundle[]> {
      const db = await ensureDb();
      const tx = db.transaction("books", "readonly");
      const list = await requestToPromise(tx.objectStore("books").getAll());
      return (list as StoredBookBundle[]) ?? [];
    },

    async putBookBundle(bundle: StoredBookBundle): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("books", "readwrite");
      tx.objectStore("books").put(bundle);
      await transactionDone(tx);
    },

    async getBookEpub(bookHash: string): Promise<StoredEpubRecord | null> {
      const db = await ensureDb();
      const tx = db.transaction("epubs", "readonly");
      const raw = await requestToPromise(tx.objectStore("epubs").get(bookHash));
      if (!raw) return null;
      const rec = raw as { bookHash: string; revision: string; bytes: Uint8Array | ArrayBuffer };
      return {
        bookHash: rec.bookHash,
        revision: rec.revision,
        bytes: rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes),
      };
    },

    async putBookEpub(record: StoredEpubRecord): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("epubs", "readwrite");
      tx.objectStore("epubs").put({
        bookHash: record.bookHash,
        revision: record.revision,
        bytes: record.bytes.slice(),
      });
      await transactionDone(tx);
    },

    async putStagedBook(staged: StagedSyncBook): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("staging", "readwrite");
      tx.objectStore("staging").put({
        bookHash: staged.bookHash,
        bundle: staged.bundle,
        epubBytes: staged.epubBytes ? staged.epubBytes.slice() : undefined,
        epubRevision: staged.epubRevision,
      });
      await transactionDone(tx);
    },

    async getStagedBook(bookHash: string): Promise<StagedSyncBook | null> {
      const db = await ensureDb();
      const tx = db.transaction("staging", "readonly");
      const raw = await requestToPromise(tx.objectStore("staging").get(bookHash));
      if (!raw) return null;
      const rec = raw as StagedSyncBook & { epubBytes?: Uint8Array | ArrayBuffer };
      return {
        bookHash: rec.bookHash,
        bundle: rec.bundle,
        epubRevision: rec.epubRevision,
        epubBytes:
          rec.epubBytes instanceof Uint8Array
            ? rec.epubBytes
            : rec.epubBytes
              ? new Uint8Array(rec.epubBytes)
              : undefined,
      };
    },

    async clearStaging(bookHashes?: string[]): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("staging", "readwrite");
      const store = tx.objectStore("staging");
      if (!bookHashes) {
        store.clear();
      } else {
        for (const id of bookHashes) {
          store.delete(id);
        }
      }
      await transactionDone(tx);
    },

    async getCachedDownload(key: string): Promise<CachedDownloadRecord | null> {
      const db = await ensureDb();
      const tx = db.transaction("downloadCache", "readonly");
      const raw = await requestToPromise(tx.objectStore("downloadCache").get(key));
      if (!raw) return null;
      const rec = raw as {
        key: string;
        sha256: string;
        bytes: Uint8Array | ArrayBuffer;
        cachedAt: number;
      };
      return {
        key: rec.key,
        sha256: rec.sha256,
        bytes: rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes),
        cachedAt: rec.cachedAt,
      };
    },

    async putCachedDownload(record: CachedDownloadRecord): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("downloadCache", "readwrite");
      tx.objectStore("downloadCache").put({
        key: record.key,
        sha256: record.sha256,
        bytes: record.bytes.slice(),
        cachedAt: record.cachedAt,
      });
      await transactionDone(tx);
    },

    async clearDownloadCache(keys?: string[]): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("downloadCache", "readwrite");
      const store = tx.objectStore("downloadCache");
      if (!keys) {
        store.clear();
      } else {
        for (const key of keys) {
          store.delete(key);
        }
      }
      await transactionDone(tx);
    },

    async commitStagedSync(commit: AtomicSyncCommit): Promise<void> {
      const db = await ensureDb();
      // Read all staged records first, then write everything inside ONE readwrite transaction.
      const stagedItems: StagedSyncBook[] = [];
      for (const id of commit.stagedBookIds) {
        const item = await this.getStagedBook(id);
        if (!item) {
          throw new Error(`原子提交失败：缺少暂存书籍 ${id}。`);
        }
        stagedItems.push(item);
      }

      const tx = db.transaction(["books", "epubs", "kv", "staging"], "readwrite");
      const booksStore = tx.objectStore("books");
      const epubsStore = tx.objectStore("epubs");
      const kvStore = tx.objectStore("kv");
      const stagingStore = tx.objectStore("staging");

      for (const staged of stagedItems) {
        booksStore.put(staged.bundle);
        if (staged.epubBytes && staged.epubRevision) {
          epubsStore.put({
            bookHash: staged.bookHash,
            revision: staged.epubRevision,
            bytes: staged.epubBytes,
          });
        }
        stagingStore.delete(staged.bookHash);
      }

      if (commit.pruneRemovedBookIds) {
        for (const removedId of commit.pruneRemovedBookIds) {
          booksStore.delete(removedId);
          epubsStore.delete(removedId);
        }
      }

      kvStore.put(commit.manifest, KV_KEYS.LIBRARY_MANIFEST);
      if (commit.extManifest) {
        kvStore.put(commit.extManifest, KV_KEYS.EXT_MANIFEST);
      } else {
        kvStore.delete(KV_KEYS.EXT_MANIFEST);
      }

      await transactionDone(tx);
    },

    async listLocalChatSessions(bookHash: string): Promise<MobileAiSession[]> {
      const db = await ensureDb();
      const tx = db.transaction("localChats", "readonly");
      const idx = tx.objectStore("localChats").index("byBookHash");
      const res = await requestToPromise(idx.getAll(bookHash));
      return (res as MobileAiSession[]) ?? [];
    },

    async getLocalChatSession(sessionId: string): Promise<MobileAiSession | null> {
      const db = await ensureDb();
      const tx = db.transaction("localChats", "readonly");
      const res = await requestToPromise(tx.objectStore("localChats").get(sessionId));
      return res ? (res as MobileAiSession) : null;
    },

    async putLocalChatSession(session: MobileAiSession): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("localChats", "readwrite");
      tx.objectStore("localChats").put(session);
      await transactionDone(tx);
    },

    async deleteLocalChatSession(sessionId: string): Promise<void> {
      const db = await ensureDb();
      const tx = db.transaction("localChats", "readwrite");
      tx.objectStore("localChats").delete(sessionId);
      await transactionDone(tx);
    },

    close(): void {
      if (openDb) {
        openDb.close();
        openDb = null;
      }
      dbPromise = null;
    },
  };
}

export function createDefaultMobileStorage(dbName = DEFAULT_MOBILE_DB_NAME): MobileStorage {
  if (typeof indexedDB !== "undefined") {
    return createIndexedDbMobileStorage(dbName);
  }
  return createMemoryMobileStorage();
}
