import { describe, expect, it } from "vitest";
import type { MobileSyncStatus } from "@/contracts/domain";
import { getMobileSyncHeaderMeta, shouldRefreshLibraryOnMobileSync } from "./App";

function makeSyncStatus(overrides: Partial<MobileSyncStatus> = {}): MobileSyncStatus {
  return {
    available: true,
    phase: "synced",
    connected: true,
    busy: false,
    lastSync: "2026-11-28T10:00:00Z",
    error: null,
    warnings: [],
    books: 5,
    uploaded: 5,
    cards: 42,
    ...overrides,
  };
}

describe("header mobile sync status icon and library refresh contracts", () => {
  it("derives dot class and tooltip for all mobile sync states", () => {
    expect(getMobileSyncHeaderMeta(null)).toEqual({
      dotClass: "off",
      title: "手机同步：点击配置坚果云",
    });

    const starting = getMobileSyncHeaderMeta(
      makeSyncStatus({ phase: "starting", busy: false }),
    );
    expect(starting).toEqual({
      dotClass: "warn",
      title: "手机同步中…",
    });

    const syncing = getMobileSyncHeaderMeta(
      makeSyncStatus({ phase: "syncing", busy: true }),
    );
    expect(syncing).toEqual({
      dotClass: "warn",
      title: "手机同步中…",
    });

    const synced = getMobileSyncHeaderMeta(makeSyncStatus());
    expect(synced.dotClass).toBe("");
    expect(synced.title).toContain("手机同步正常 · 已同步 5 本书");
    expect(synced.title).toContain("最近同步");

    const warn = getMobileSyncHeaderMeta(
      makeSyncStatus({ phase: "warning", warnings: ["《测试》：尚未总结"] }),
    );
    expect(warn.dotClass).toBe("warn");
    expect(warn.title).toContain("手机同步完成（1 条提示）");
    expect(warn.title).toContain("已同步 5 本书");

    const errored = getMobileSyncHeaderMeta(
      makeSyncStatus({
        phase: "error",
        connected: false,
        error: "坚果云授权失败",
      }),
    );
    expect(errored).toEqual({
      dotClass: "error",
      title: "手机同步异常：坚果云授权失败",
    });

    const disconnected = getMobileSyncHeaderMeta(
      makeSyncStatus({
        available: false,
        phase: "idle",
        connected: false,
        lastSync: null,
      }),
    );
    expect(disconnected).toEqual({
      dotClass: "off",
      title: "手机同步：未连接（点击配置）",
    });
  });

  it("refreshes bookshelf libraryVersion strictly when a mobile sync completes", () => {
    const busy = makeSyncStatus({ phase: "syncing", busy: true });
    const done1 = makeSyncStatus({ phase: "synced", busy: false, lastSync: "2026-11-28T10:05:00Z" });
    const done2 = makeSyncStatus({ phase: "warning", busy: false, lastSync: "2026-11-28T10:06:00Z" });
    const errored = makeSyncStatus({ phase: "error", busy: false, error: "401" });

    expect(shouldRefreshLibraryOnMobileSync(null, busy)).toBe(false);
    expect(shouldRefreshLibraryOnMobileSync(busy, errored)).toBe(false);
    expect(shouldRefreshLibraryOnMobileSync(busy, done1)).toBe(true);
    expect(shouldRefreshLibraryOnMobileSync(done1, done1)).toBe(false);
    expect(shouldRefreshLibraryOnMobileSync(done1, done2)).toBe(true);
  });
});
