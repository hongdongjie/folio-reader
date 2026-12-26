import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { FolderOpen, Palette, RefreshCw, ShieldCheck, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type {
  AiProvidersStatus,
  KoodoMigrationPreview,
  KoodoMigrationReport,
  MobileSyncConfigView,
  MobileSyncProvider,
  MobileSyncStatus,
  SiYuanStatus,
  SummaryTitleColor,
  WatchDirConfig,
} from "@/contracts/domain";
import {
  SUMMARY_TITLE_COLOR_PRESETS,
  formatSummaryTitleColorLabel,
  isCustomHexTitleColor,
  resolveSummaryTitleColorCss,
} from "@/lib/summaryTitleColor";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";
import { useAppStore, type SettingsTab } from "@/stores/appStore";
import { notifyToast, useFolioBus } from "@/components/folioUiBus";
import { ModelRefreshWarning } from "@/components/ModelRefreshWarning";
import {
  PREVIEW_MIGRATION,
  PREVIEW_MOBILE_CONFIG,
  PREVIEW_MOBILE_STATUS,
  PREVIEW_PROVIDERS_STATUS,
  PREVIEW_SIYUAN_STATUS,
  PREVIEW_WATCH_DIR,
} from "@/components/previewData";

const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: "general", label: "外观与阅读" },
  { id: "ai", label: "AI 通道" },
  { id: "siyuan", label: "思源笔记" },
  { id: "mobile", label: "手机同步" },
  { id: "migrate", label: "旧库迁移" },
];

const QINIU_S3_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  region: string;
  endpoint: string;
}> = [
  { id: "cn-east-1", label: "七牛云 · 华东-浙江", region: "cn-east-1", endpoint: "https://s3.cn-east-1.qiniucs.com" },
  { id: "cn-east-2", label: "七牛云 · 华东-浙江2", region: "cn-east-2", endpoint: "https://s3.cn-east-2.qiniucs.com" },
  { id: "cn-north-1", label: "七牛云 · 华北-河北", region: "cn-north-1", endpoint: "https://s3.cn-north-1.qiniucs.com" },
  { id: "cn-south-1", label: "七牛云 · 华南-广东", region: "cn-south-1", endpoint: "https://s3.cn-south-1.qiniucs.com" },
  { id: "ap-southeast-1", label: "七牛云 · 亚太-新加坡", region: "ap-southeast-1", endpoint: "https://s3.ap-southeast-1.qiniucs.com" },
  { id: "us-north-1", label: "七牛云 · 北美-洛杉矶", region: "us-north-1", endpoint: "https://s3.us-north-1.qiniucs.com" },
];

function detectQiniuPresetId(endpoint: string, region: string): string {
  const normEp = endpoint.trim().replace(/\/+$/, "").toLowerCase();
  const normReg = region.trim().toLowerCase();
  const matched = QINIU_S3_PRESETS.find(
    (p) => p.endpoint.toLowerCase() === normEp && p.region === normReg,
  );
  return matched ? matched.id : "custom";
}

export interface SummaryTitleColorRowProps {
  showSummaryTitle: boolean;
  summaryTitleColor: SummaryTitleColor;
  onSelect: (color: SummaryTitleColor) => void;
}

export function SummaryTitleColorRow({
  showSummaryTitle,
  summaryTitleColor,
  onSelect,
}: SummaryTitleColorRowProps) {
  const resolvedTitleColor = resolveSummaryTitleColorCss(summaryTitleColor);
  const isCustomTitleHex = isCustomHexTitleColor(summaryTitleColor);
  const customColorInputValue = isCustomTitleHex
    ? summaryTitleColor
    : (resolvedTitleColor?.primary ?? "#2e8b57");

  return (
    <div className="setting-row" style={showSummaryTitle ? undefined : { opacity: 0.52 }}>
      <div style={{ minWidth: 0 }}>
        <div>原子笔记标题颜色</div>
        {!showSummaryTitle ? (
          <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
            已保留当前偏好，重新开启标题后生效
          </div>
        ) : summaryTitleColor === "siyuan" && resolvedTitleColor ? (
          <div className="title-color-preview">
            <span
              className="title-color-preview-sample"
              style={{ color: resolvedTitleColor.primary }}
            >
              H5 森绿
            </span>
            <span style={{ color: "var(--savor-ink-3)" }}>·</span>
            <span
              className="title-color-preview-sample"
              style={{ color: resolvedTitleColor.level6 }}
            >
              H6 橄榄绿
            </span>
          </div>
        ) : (
          <div className="title-color-preview">
            <span
              className="title-color-preview-sample"
              style={{ color: resolvedTitleColor?.primary ?? "var(--savor-ink)" }}
            >
              {formatSummaryTitleColorLabel(summaryTitleColor)}
            </span>
            {resolvedTitleColor && !isCustomTitleHex && (
              <span
                className="folio-tabular"
                style={{ color: "var(--savor-ink-3)", fontSize: 10.5 }}
              >
                {resolvedTitleColor.primary.toUpperCase()}
              </span>
            )}
          </div>
        )}
      </div>

      <div
        className="title-color-swatches"
        role="radiogroup"
        aria-label="原子笔记标题颜色"
      >
        {SUMMARY_TITLE_COLOR_PRESETS.map((opt) => {
          const isActive = summaryTitleColor === opt.id;
          const isSplit = Boolean(opt.level6Color);
          const swatchStyle = {
            "--swatch-color": opt.color,
            ...(opt.level6Color ? { "--swatch-color-2": opt.level6Color } : {}),
          } as CSSProperties;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              disabled={!showSummaryTitle}
              aria-checked={isActive}
              aria-label={opt.label}
              title={`${opt.label} · ${opt.description}`}
              className={[
                "title-color-swatch",
                isSplit ? "title-color-swatch-split" : "",
                isActive ? "active" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={swatchStyle}
              onClick={() => onSelect(opt.id)}
            />
          );
        })}

        <label
          className={[
            "title-color-custom",
            isCustomTitleHex ? "active" : "",
            !showSummaryTitle ? "disabled" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          style={isCustomTitleHex ? { background: summaryTitleColor } : undefined}
          title={
            isCustomTitleHex
              ? `自定义标题颜色 (${summaryTitleColor.toUpperCase()})`
              : "自定义标题颜色"
          }
        >
          <Palette size={11} strokeWidth={2} aria-hidden="true" />
          <input
            type="color"
            disabled={!showSummaryTitle}
            aria-label="自定义标题颜色"
            value={customColorInputValue}
            onChange={(e) => {
              const next = e.target.value.toLowerCase() as SummaryTitleColor;
              onSelect(next);
            }}
          />
        </label>
      </div>
    </div>
  );
}

export function SettingsModal() {
  const {
    theme,
    summaryViewMode,
    showSummaryTitle,
    summaryTitlePosition,
    summaryTitleColor,
    showTopicLabel,
    settingsTab,
    openSettings,
    closeSettings,
  } = useAppStore();

  const typography = useFolioBus((s) => s.typography);
  const patchTypography = useFolioBus((s) => s.patchTypography);
  const globalMobileStatus = useFolioBus((s) => s.mobileSyncStatus);
  const setSiyuanStatusGlobal = useFolioBus((s) => s.setSiyuanStatus);
  const setMobileSyncStatusGlobal = useFolioBus((s) => s.setMobileSyncStatus);
  const bumpLibraryVersion = useFolioBus((s) => s.bumpLibraryVersion);
  const codexError = useFolioBus((s) => s.aiModelsError.codex);
  const codexModelCount = useFolioBus((s) => s.aiModelsByProvider.codex.length);

  // Tab 2: AI Providers & Watch Dir
  const [aiStatus, setAiStatus] = useState<AiProvidersStatus>(PREVIEW_PROVIDERS_STATUS);
  const [checkingAi, setCheckingAi] = useState(false);
  const [watchCfg, setWatchCfg] = useState<WatchDirConfig>(PREVIEW_WATCH_DIR);
  const [savingWatch, setSavingWatch] = useState(false);

  // Tab 3: SiYuan
  const [siyuan, setSiyuan] = useState<SiYuanStatus>(PREVIEW_SIYUAN_STATUS);
  const [siyuanUrl, setSiyuanUrl] = useState("http://127.0.0.1:6806");
  const [siyuanToken, setSiyuanToken] = useState("");
  const [siyuanAutoBackfill, setSiyuanAutoBackfill] = useState(true);
  const [savingSiYuan, setSavingSiYuan] = useState(false);

  // Tab 4: Mobile Sync
  const [mobileCfg, setMobileCfg] = useState<MobileSyncConfigView>(PREVIEW_MOBILE_CONFIG);
  const [mobileStatus, setMobileStatus] = useState<MobileSyncStatus>(
    globalMobileStatus ?? PREVIEW_MOBILE_STATUS,
  );
  const [syncProvider, setSyncProvider] = useState<MobileSyncProvider>("s3");
  const [nutstoreUser, setNutstoreUser] = useState("");
  const [nutstorePass, setNutstorePass] = useState("");
  const [s3Endpoint, setS3Endpoint] = useState("https://s3.cn-east-1.qiniucs.com");
  const [s3Region, setS3Region] = useState("cn-east-1");
  const [s3Bucket, setS3Bucket] = useState("");
  const [s3Prefix, setS3Prefix] = useState("folio-sync");
  const [s3AccessKeyId, setS3AccessKeyId] = useState("");
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState("");
  const [nutstoreEnabled, setNutstoreEnabled] = useState(false);
  const [savingMobile, setSavingMobile] = useState(false);

  // Tab 5: Koodo Read-Only Migration
  const [customKoodoPath, setCustomKoodoPath] = useState<string>("");
  const [migrationPreview, setMigrationPreview] = useState<KoodoMigrationPreview>(PREVIEW_MIGRATION);
  const [migrationReport, setMigrationReport] = useState<KoodoMigrationReport | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [previewingMigration, setPreviewingMigration] = useState(false);

  useEffect(() => {
    if (globalMobileStatus) setMobileStatus(globalMobileStatus);
  }, [globalMobileStatus]);

  const loadAiTab = useCallback(async (forceRefreshModels = false) => {
    if (!isTauriRuntime()) return;
    setCheckingAi(true);
    try {
      const [status, watch] = await Promise.all([
        callIpc("ai_providers_status", {}),
        callIpc("summary_get_watch_dir", {}),
      ]);
      setAiStatus(status);
      setWatchCfg(watch);
      if (forceRefreshModels) {
        const loadAiModels = useFolioBus.getState().loadAiModels;
        const refreshes: Promise<unknown>[] = [];
        if (status.antigravityReady) {
          refreshes.push(loadAiModels("antigravity", { forceRefresh: true }));
        }
        if (status.codexReady) {
          refreshes.push(loadAiModels("codex", { forceRefresh: true }));
        }
        if (refreshes.length > 0) {
          await Promise.allSettled(refreshes);
        }
      }
    } catch (err) {
      notifyToast(`探测 AI 通道失败：${String(err)}`);
    } finally {
      setCheckingAi(false);
    }
  }, []);

  const loadSiYuanTab = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const status = await callIpc("siyuan_status", {});
      setSiyuan(status);
      setSiyuanUrl(status.serverUrl || "http://127.0.0.1:6806");
      setSiyuanAutoBackfill(status.autoBackfillOnCopy);
      setSiyuanStatusGlobal(status);
    } catch {
      // ignore initial check error
    }
  }, [setSiyuanStatusGlobal]);

  const loadMobileTab = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const [cfg, status] = await Promise.all([
        callIpc("mobile_sync_get_config", {}),
        callIpc("mobile_sync_status", {}),
      ]);
      setMobileCfg(cfg);
      setSyncProvider(cfg.provider === "s3" ? "s3" : "webdav");
      setNutstoreUser(cfg.username);
      setS3Endpoint(cfg.s3Endpoint || "https://s3.cn-east-1.qiniucs.com");
      setS3Region(cfg.s3Region || "cn-east-1");
      setS3Bucket(cfg.s3Bucket || "");
      setS3Prefix(cfg.s3Prefix || "folio-sync");
      setS3AccessKeyId(cfg.s3AccessKeyId || "");
      setNutstoreEnabled(cfg.enabled);
      setMobileStatus(status);
      setMobileSyncStatusGlobal(status);
    } catch {
      // ignore
    }
  }, [setMobileSyncStatusGlobal]);

  const loadMigrationPreview = useCallback(async (pathOverride?: string) => {
    if (!isTauriRuntime()) return;
    setPreviewingMigration(true);
    try {
      const pathArg = (pathOverride ?? customKoodoPath).trim() || undefined;
      const preview = await callIpc("migration_koodo_preview", { customPath: pathArg });
      setMigrationPreview(preview);
    } catch (err) {
      notifyToast(`探测 Koodo 目录失败：${String(err)}`);
    } finally {
      setPreviewingMigration(false);
    }
  }, [customKoodoPath]);

  useEffect(() => {
    if (settingsTab === "ai") void loadAiTab();
    if (settingsTab === "siyuan") void loadSiYuanTab();
    if (settingsTab === "mobile") void loadMobileTab();
    if (settingsTab === "migrate") void loadMigrationPreview();
  }, [settingsTab, loadAiTab, loadSiYuanTab, loadMobileTab, loadMigrationPreview]);

  const pickDirectory = async (title: string): Promise<string | null> => {
    if (!isTauriRuntime()) {
      notifyToast("浏览器预览模式无法打开本地目录选择器");
      return null;
    }
    try {
      const picked = await openDialog({ title, directory: true, multiple: false });
      if (!picked || Array.isArray(picked)) return null;
      return picked;
    } catch {
      return null;
    }
  };

  const handleSaveWatchDir = async (nextCfg: WatchDirConfig) => {
    setWatchCfg(nextCfg);
    if (!isTauriRuntime()) {
      notifyToast("已更新监听目录设置（预览模式）");
      return;
    }
    setSavingWatch(true);
    try {
      await callIpc("summary_set_watch_dir", {
        dirPath: nextCfg.dirPath.trim(),
        enabled: nextCfg.enabled,
      });
      notifyToast(nextCfg.enabled ? "已保存并启用结果 ZIP 自动监听" : "已暂停自动监听");
    } catch (err) {
      notifyToast(`保存监听目录失败：${String(err)}`);
    } finally {
      setSavingWatch(false);
    }
  };

  const handleSaveSiYuan = async () => {
    if (!isTauriRuntime()) {
      notifyToast("预览模式：已模拟测试思源连接");
      return;
    }
    setSavingSiYuan(true);
    try {
      const status = await callIpc("siyuan_configure", {
        serverUrl: siyuanUrl.trim() || "http://127.0.0.1:6806",
        token: siyuanToken.trim(),
        autoBackfillOnCopy: siyuanAutoBackfill,
      });
      setSiyuan(status);
      setSiyuanToken("");
      setSiyuanStatusGlobal(status);
      notifyToast(status.connected ? "思源笔记已连接并保存配置" : "配置已保存，但未能连上思源本地服务");
    } catch (err) {
      notifyToast(`保存思源配置失败：${String(err)}`);
    } finally {
      setSavingSiYuan(false);
    }
  };

  const handleSaveMobile = async () => {
    if (!isTauriRuntime()) {
      notifyToast("预览模式：已模拟保存同步配置");
      return;
    }
    setSavingMobile(true);
    try {
      const status =
        syncProvider === "s3"
          ? await callIpc("mobile_sync_configure", {
              provider: "s3",
              enabled: nutstoreEnabled,
              s3Endpoint: s3Endpoint.trim(),
              s3Region: s3Region.trim(),
              s3Bucket: s3Bucket.trim(),
              s3Prefix: s3Prefix.trim() || "folio-sync",
              s3AccessKeyId: s3AccessKeyId.trim(),
              s3SecretAccessKey: s3SecretAccessKey.trim()
                ? s3SecretAccessKey.trim()
                : undefined,
            })
          : await callIpc("mobile_sync_configure", {
              provider: "webdav",
              username: nutstoreUser.trim(),
              password: nutstorePass.trim() ? nutstorePass.trim() : undefined,
              enabled: nutstoreEnabled,
            });
      setNutstorePass("");
      setS3SecretAccessKey("");
      setMobileStatus(status);
      setMobileSyncStatusGlobal(status);
      const refreshedCfg = await callIpc("mobile_sync_get_config", {});
      setMobileCfg(refreshedCfg);
      const label = syncProvider === "s3" ? "S3 对象存储" : "坚果云";
      notifyToast(status.connected ? `${label}配置已加密保存并连接成功` : `${label}配置已保存`);
    } catch (err) {
      notifyToast(`保存手机同步配置失败：${String(err)}`);
    } finally {
      setSavingMobile(false);
    }
  };

  const handleTriggerMobileSync = async () => {
    if (!isTauriRuntime()) {
      notifyToast("预览模式：在桌面端执行跨端同步");
      return;
    }
    try {
      const status = await callIpc("mobile_sync_trigger", {});
      setMobileStatus(status);
      setMobileSyncStatusGlobal(status);
      notifyToast(status.error ? `同步异常：${status.error}` : `手机同步完成（${status.books} 本书）`);
    } catch (err) {
      notifyToast(`触发同步失败：${String(err)}`);
    }
  };

  const handleRunMigration = async () => {
    if (!isTauriRuntime()) {
      notifyToast("预览模式：在桌面端执行 Koodo 只读增量导入");
      return;
    }
    setMigrating(true);
    try {
      const report = await callIpc("migration_koodo_run", {
        customPath: customKoodoPath.trim() || undefined,
      });
      setMigrationReport(report);
      bumpLibraryVersion();
      await loadMigrationPreview();
      notifyToast(
        `只读迁移完成：新导入 ${report.importedBooks} 本书、${report.importedSummaries} 条总结、${report.importedChats} 个对话`,
      );
    } catch (err) {
      notifyToast(`旧库迁移失败：${String(err)}`);
    } finally {
      setMigrating(false);
    }
  };

  return (
    <div className="modal-mask" onClick={closeSettings} role="dialog" aria-modal="true" aria-label="设置">
      <div className="folio-modal" onClick={(e) => e.stopPropagation()}>
        {/* Left 5-Tab Navigation */}
        <nav className="modal-nav" aria-label="设置分类">
          {SETTINGS_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={settingsTab === tab.id ? "active" : ""}
              onClick={() => openSettings(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        {/* Right Tab Content */}
        <div className="modal-body">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ fontWeight: 650, fontSize: 14 }}>
              {SETTINGS_TABS.find((t) => t.id === settingsTab)?.label}
            </div>
            <button type="button" className="icon-btn" title="关闭 (Esc)" aria-label="关闭设置" onClick={closeSettings}>
              <X size={15} />
            </button>
          </div>

          {/* TAB 1: 外观与阅读 */}
          {settingsTab === "general" && (
            <div>
              <div className="setting-row">
                <span>写味主题配色</span>
                <div className="seg-pill" role="radiogroup" aria-label="写味主题配色">
                  <button
                    type="button"
                    className={theme === "sugar" ? "active" : ""}
                    onClick={() => void patchTypography({ theme: "sugar" })}
                  >
                    糖 (Sugar)
                  </button>
                  <button
                    type="button"
                    className={theme === "light" ? "active" : ""}
                    onClick={() => void patchTypography({ theme: "light" })}
                  >
                    浅白 (Light)
                  </button>
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <div>总结阅读模式</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    切换后全局生效，并自动对齐每本书当前阅读笔记
                  </div>
                </div>
                <div className="seg-pill" role="radiogroup" aria-label="总结阅读模式">
                  <button
                    type="button"
                    className={summaryViewMode === "flow" ? "active" : ""}
                    onClick={() => void patchTypography({ summaryViewMode: "flow" })}
                  >
                    文档流
                  </button>
                  <button
                    type="button"
                    className={summaryViewMode === "card" ? "active" : ""}
                    onClick={() => void patchTypography({ summaryViewMode: "card" })}
                  >
                    单卡
                  </button>
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <div>显示原子笔记标题</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    关闭后文档流与单卡均隐藏标题，聚焦纯正文阅读
                  </div>
                </div>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  aria-checked={showSummaryTitle}
                  aria-label="显示原子笔记标题"
                  onClick={() => void patchTypography({ showSummaryTitle: !showSummaryTitle })}
                />
              </div>

              <div className="setting-row" style={showSummaryTitle ? undefined : { opacity: 0.52 }}>
                <div>
                  <div>原子笔记标题位置</div>
                  {!showSummaryTitle && (
                    <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                      已保留当前偏好，重新开启标题后生效
                    </div>
                  )}
                </div>
                <div className="seg-pill" role="radiogroup" aria-label="原子笔记标题位置">
                  <button
                    type="button"
                    disabled={!showSummaryTitle}
                    className={summaryTitlePosition === "below" ? "active" : ""}
                    onClick={() => void patchTypography({ summaryTitlePosition: "below" })}
                  >
                    内容下方
                  </button>
                  <button
                    type="button"
                    disabled={!showSummaryTitle}
                    className={summaryTitlePosition === "above" ? "active" : ""}
                    onClick={() => void patchTypography({ summaryTitlePosition: "above" })}
                  >
                    内容上方
                  </button>
                </div>
              </div>

              <SummaryTitleColorRow
                showSummaryTitle={showSummaryTitle}
                summaryTitleColor={summaryTitleColor}
                onSelect={(color) => void patchTypography({ summaryTitleColor: color })}
              />

              <div className="setting-row">
                <div>
                  <div>显示【所属笔记】标签</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    默认隐藏以保持纯粹阅读流；隐藏时仍保留思源归档映射
                  </div>
                </div>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  aria-checked={showTopicLabel}
                  aria-label="显示所属笔记标签"
                  onClick={() => void patchTypography({ showTopicLabel: !showTopicLabel })}
                />
              </div>

              <div className="setting-row">
                <span>正文字号</span>
                <div className="typo-slider-wrap">
                  <input
                    type="range"
                    min={13}
                    max={22}
                    step={1}
                    value={typography.fontSize}
                    onChange={(e) => void patchTypography({ fontSize: Number(e.target.value) })}
                    style={{ width: 130, accentColor: "var(--savor-primary)" }}
                  />
                  <span className="typo-val folio-tabular">{typography.fontSize}px</span>
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <div>原文定位字号</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    点击引用角标查看右侧原文上下文时的字号
                  </div>
                </div>
                <div className="typo-slider-wrap">
                  <input
                    type="range"
                    min={12}
                    max={24}
                    step={1}
                    aria-label="原文定位字号"
                    value={typography.citationFontSize}
                    onChange={(e) =>
                      void patchTypography({ citationFontSize: Number(e.target.value) })
                    }
                    style={{ width: 130, accentColor: "var(--savor-primary)" }}
                  />
                  <span className="typo-val folio-tabular">{typography.citationFontSize}px</span>
                </div>
              </div>

              <div className="setting-row">
                <span>正文行高</span>
                <div className="typo-slider-wrap">
                  <input
                    type="range"
                    min={1.5}
                    max={2.3}
                    step={0.05}
                    value={typography.lineHeight}
                    onChange={(e) => void patchTypography({ lineHeight: Number(e.target.value) })}
                    style={{ width: 130, accentColor: "var(--savor-primary)" }}
                  />
                  <span className="typo-val folio-tabular">{typography.lineHeight.toFixed(2)}</span>
                </div>
              </div>

              <div className="setting-row">
                <span>正文栏宽</span>
                <div className="typo-slider-wrap">
                  <input
                    type="range"
                    min={480}
                    max={840}
                    step={10}
                    value={typography.pageWidth}
                    onChange={(e) => void patchTypography({ pageWidth: Number(e.target.value) })}
                    style={{ width: 130, accentColor: "var(--savor-primary)" }}
                  />
                  <span className="typo-val folio-tabular">{typography.pageWidth}px</span>
                </div>
              </div>

              <div className="setting-row">
                <span>阅读字体</span>
                <select
                  className="mini-select"
                  style={{ height: 26 }}
                  value={typography.fontFamily}
                  onChange={(e) =>
                    void patchTypography({
                      fontFamily: e.target.value === "sans" ? "sans" : "serif",
                    })
                  }
                >
                  <option value="serif">思源宋体 / Serif</option>
                  <option value="sans">无衬线 / Sans</option>
                </select>
              </div>
            </div>
          )}

          {/* TAB 2: AI 通道 */}
          {settingsTab === "ai" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="setting-row">
                <div>
                  <div>Antigravity（标准 agy.exe acp）</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    {aiStatus.antigravityDetail}
                  </div>
                </div>
                <span
                  className="progress-pill"
                  style={{
                    color: aiStatus.antigravityReady ? "var(--folio-ok)" : "var(--folio-warn)",
                    background: aiStatus.antigravityReady ? "var(--folio-ok-bg)" : "var(--folio-warn-bg)",
                  }}
                >
                  {aiStatus.antigravityReady ? "已就绪" : "未就绪"}
                </span>
              </div>

              <div className="setting-row">
                <div>
                  <div>Codex（App Server）</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    {aiStatus.codexDetail}
                  </div>
                  <ModelRefreshWarning error={codexError} cached={codexModelCount > 0} />
                </div>
                <span
                  className="progress-pill"
                  style={{
                    color: aiStatus.codexReady ? "var(--folio-ok)" : "var(--folio-warn)",
                    background: aiStatus.codexReady ? "var(--folio-ok-bg)" : "var(--folio-warn-bg)",
                  }}
                >
                  {aiStatus.codexReady ? "已就绪" : "未就绪"}
                </span>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="btn-tonal surface"
                  disabled={checkingAi}
                  onClick={() => void loadAiTab(true)}
                >
                  <RefreshCw size={12} />
                  <span>{checkingAi ? "探测中…" : "重新检测通道与模型"}</span>
                </button>
              </div>

              <div style={{ borderTop: "1px solid var(--savor-divider)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>Gemini 网页 Task 结果 ZIP 监听目录</div>
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    type="text"
                    className="savor-input"
                    value={watchCfg.dirPath}
                    onChange={(e) => setWatchCfg((c) => ({ ...c, dirPath: e.target.value }))}
                    placeholder="例如 Downloads 目录路径"
                  />
                  <button
                    type="button"
                    className="btn-tonal surface"
                    style={{ height: 30, flexShrink: 0 }}
                    onClick={async () => {
                      const picked = await pickDirectory("选择 Gemini 结果 ZIP 下载监听目录");
                      if (picked) setWatchCfg((c) => ({ ...c, dirPath: picked }));
                    }}
                  >
                    <FolderOpen size={13} /> 选择
                  </button>
                </div>

                <div className="setting-row" style={{ padding: "4px 0" }}>
                  <span>后台自动捕获并校验导入结果 ZIP</span>
                  <button
                    type="button"
                    className="switch"
                    role="switch"
                    aria-checked={watchCfg.enabled}
                    onClick={() =>
                      void handleSaveWatchDir({ ...watchCfg, enabled: !watchCfg.enabled })
                    }
                  />
                </div>

                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn-filled"
                    disabled={savingWatch}
                    onClick={() => void handleSaveWatchDir(watchCfg)}
                  >
                    {savingWatch ? "保存中…" : "保存监听目录"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: 思源笔记 */}
          {settingsTab === "siyuan" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="setting-row">
                <span>连接状态</span>
                <span
                  className="progress-pill"
                  style={{
                    color: siyuan.connected ? "var(--folio-ok)" : "var(--savor-ink-3)",
                    background: siyuan.connected ? "var(--folio-ok-bg)" : "var(--savor-surface)",
                  }}
                >
                  {siyuan.connected ? "已连接" : "未连接"}
                </span>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>本地服务地址</span>
                <input
                  type="text"
                  className="savor-input"
                  value={siyuanUrl}
                  onChange={(e) => setSiyuanUrl(e.target.value)}
                  placeholder="http://127.0.0.1:6806"
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>API Token</span>
                <input
                  type="password"
                  className="savor-input"
                  value={siyuanToken}
                  onChange={(e) => setSiyuanToken(e.target.value)}
                  placeholder={siyuan.hasToken ? "已保存（留空保持不变）" : "输入思源笔记 API Token"}
                />
              </label>

              <div className="setting-row">
                <div>
                  <div>复制笔记时自动回填思源</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    点击纯图标复制后，粘贴到思源时自动关联书籍数据库
                  </div>
                </div>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  aria-checked={siyuanAutoBackfill}
                  onClick={() => setSiyuanAutoBackfill((v) => !v)}
                />
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
                <button
                  type="button"
                  className="btn-filled"
                  disabled={savingSiYuan}
                  onClick={() => void handleSaveSiYuan()}
                >
                  {savingSiYuan ? "连接测试中…" : "保存并测试连接"}
                </button>
              </div>
            </div>
          )}

          {/* TAB 4: 手机同步 */}
          {settingsTab === "mobile" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="setting-row">
                <div>
                  <div>{syncProvider === "s3" ? "对象存储同步状态" : "坚果云 WebDAV 状态"}</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }} className="folio-tabular">
                    远端路径：
                    {syncProvider === "s3"
                      ? `${s3Bucket.trim() ? `${s3Bucket.trim()}/` : ""}${s3Prefix.trim() || "folio-sync"}`
                      : mobileCfg.remoteDir || "/AI阅读卡片"}
                    {mobileStatus.lastSync ? ` · 上次同步 ${mobileStatus.lastSync}` : ""}
                    {mobileStatus.books > 0 ? ` · ${mobileStatus.books} 本书 / ${mobileStatus.cards} 张卡片` : ""}
                  </div>
                </div>
                <span
                  className="progress-pill"
                  style={{
                    color: mobileStatus.connected
                      ? "var(--folio-ok)"
                      : mobileStatus.error
                        ? "var(--folio-danger)"
                        : "var(--savor-ink-3)",
                    background: mobileStatus.connected
                      ? "var(--folio-ok-bg)"
                      : mobileStatus.error
                        ? "var(--folio-danger-bg)"
                        : "var(--savor-surface)",
                  }}
                >
                  {mobileStatus.busy ? "同步中…" : mobileStatus.connected ? "已连接" : mobileStatus.phase}
                </span>
              </div>

              <div className="setting-row">
                <div>
                  <div>同步服务类型</div>
                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}>
                    推荐七牛云等 S3 存储，免域名备案且无月度上传流量封顶
                  </div>
                </div>
                <div className="seg-pill" role="radiogroup" aria-label="同步服务类型">
                  <button
                    type="button"
                    className={syncProvider === "s3" ? "active" : ""}
                    onClick={() => setSyncProvider("s3")}
                  >
                    七牛云 / S3
                  </button>
                  <button
                    type="button"
                    className={syncProvider === "webdav" ? "active" : ""}
                    onClick={() => setSyncProvider("webdav")}
                  >
                    坚果云
                  </button>
                </div>
              </div>

              {mobileStatus.error && (
                <div
                  style={{
                    padding: "7px 10px",
                    borderRadius: 8,
                    background: "var(--folio-danger-bg)",
                    color: "var(--folio-danger)",
                    fontSize: 11.5,
                  }}
                >
                  {mobileStatus.error}
                </div>
              )}

              {syncProvider === "s3" ? (
                <>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>
                      服务区域预设（选择七牛云区域自动填入 Endpoint 与 Region）
                    </span>
                    <select
                      className="mini-select"
                      style={{ height: 30, width: "100%" }}
                      value={detectQiniuPresetId(s3Endpoint, s3Region)}
                      onChange={(e) => {
                        const preset = QINIU_S3_PRESETS.find((p) => p.id === e.target.value);
                        if (preset) {
                          setS3Endpoint(preset.endpoint);
                          setS3Region(preset.region);
                        }
                      }}
                    >
                      {QINIU_S3_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}（{p.region}）
                        </option>
                      ))}
                      <option value="custom">自定义 S3（Cloudflare R2 / 阿里云 OSS / 腾讯云 COS / MinIO）</option>
                    </select>
                  </label>

                  <div style={{ display: "grid", gridTemplateColumns: "1.6fr 1fr", gap: 8 }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>S3 Endpoint</span>
                      <input
                        type="text"
                        className="savor-input"
                        value={s3Endpoint}
                        onChange={(e) => setS3Endpoint(e.target.value)}
                        placeholder="https://s3.cn-east-1.qiniucs.com"
                      />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>区域 Region</span>
                      <input
                        type="text"
                        className="savor-input"
                        value={s3Region}
                        onChange={(e) => setS3Region(e.target.value)}
                        placeholder="cn-east-1"
                      />
                    </label>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1.3fr 1fr", gap: 8 }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>
                        空间名称（Bucket，七牛云请填 S3 空间名）
                      </span>
                      <input
                        type="text"
                        className="savor-input"
                        value={s3Bucket}
                        onChange={(e) => setS3Bucket(e.target.value)}
                        placeholder="my-folio-books"
                      />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>目录前缀</span>
                      <input
                        type="text"
                        className="savor-input"
                        value={s3Prefix}
                        onChange={(e) => setS3Prefix(e.target.value)}
                        placeholder="folio-sync"
                      />
                    </label>
                  </div>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>AccessKey (AK)</span>
                    <input
                      type="text"
                      className="savor-input"
                      value={s3AccessKeyId}
                      onChange={(e) => setS3AccessKeyId(e.target.value)}
                      placeholder="在七牛云「密钥管理」中复制 AccessKey"
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>
                      SecretKey (SK)（通过 Windows DPAPI 加密存储）
                    </span>
                    <input
                      type="password"
                      className="savor-input"
                      value={s3SecretAccessKey}
                      onChange={(e) => setS3SecretAccessKey(e.target.value)}
                      placeholder={
                        mobileCfg.hasS3SecretKey
                          ? "已加密保存（留空保持不变）"
                          : "在七牛云「密钥管理」中复制 SecretKey"
                      }
                    />
                  </label>

                  <div style={{ fontSize: 11, color: "var(--savor-ink-3)", lineHeight: 1.55 }}>
                    已自动开启未变更跳过、逐本断点续传与历史旧快照自动清理，切回窗口也会自动刷新进度。手机端填写相同 S3 配置即可双向同步。
                  </div>
                </>
              ) : (
                <>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>坚果云账号（邮箱）</span>
                    <input
                      type="text"
                      className="savor-input"
                      value={nutstoreUser}
                      onChange={(e) => setNutstoreUser(e.target.value)}
                      placeholder="name@example.com"
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: "var(--savor-ink-2)" }}>
                      应用专用密码（通过 Windows DPAPI 加密存储）
                    </span>
                    <input
                      type="password"
                      className="savor-input"
                      value={nutstorePass}
                      onChange={(e) => setNutstorePass(e.target.value)}
                      placeholder={mobileCfg.hasPassword ? "已加密保存（留空保持不变）" : "输入坚果云应用专用密码"}
                    />
                  </label>
                </>
              )}

              <div className="setting-row">
                <span>启用手机同步（自动同步书库、卡片、进度与划线）</span>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  aria-checked={nutstoreEnabled}
                  onClick={() => setNutstoreEnabled((v) => !v)}
                />
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn-tonal surface"
                  disabled={mobileStatus.busy}
                  onClick={() => void handleTriggerMobileSync()}
                >
                  {mobileStatus.busy ? "同步中…" : "立即同步"}
                </button>
                <button
                  type="button"
                  className="btn-filled"
                  disabled={savingMobile}
                  onClick={() => void handleSaveMobile()}
                >
                  {savingMobile ? "保存中…" : "保存配置"}
                </button>
              </div>
            </div>
          )}

          {/* TAB 5: 旧库迁移 */}
          {settingsTab === "migrate" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 11 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 8,
                  padding: "9px 11px",
                  borderRadius: 9,
                  background: "var(--savor-accent-soft)",
                  color: "var(--savor-accent-ink)",
                  fontSize: 11.5,
                  lineHeight: 1.55,
                }}
              >
                <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  严格只读迁移保障：仅将旧版 Koodo AI Reader 数据库与文件拷贝至隔离临时副本读取，绝不修改或删除原目录任何内容，支持幂等增量重复导入。
                </span>
              </div>

              <div style={{ display: "flex", gap: 6 }}>
                <input
                  type="text"
                  className="savor-input"
                  value={customKoodoPath}
                  onChange={(e) => setCustomKoodoPath(e.target.value)}
                  placeholder={
                    migrationPreview.detectedPath || "自动探测默认 %APPDATA%\\Koodo AI Reader"
                  }
                />
                <button
                  type="button"
                  className="btn-tonal surface"
                  style={{ height: 30, flexShrink: 0 }}
                  onClick={async () => {
                    const picked = await pickDirectory("选择 Koodo AI Reader 数据目录");
                    if (picked) {
                      setCustomKoodoPath(picked);
                      void loadMigrationPreview(picked);
                    }
                  }}
                >
                  <FolderOpen size={13} /> 选择目录
                </button>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                  gap: 8,
                  padding: "10px 12px",
                  borderRadius: 9,
                  background: "var(--savor-surface-low)",
                  fontSize: 12,
                }}
              >
                <div>
                  <span style={{ color: "var(--savor-ink-3)" }}>探测目录：</span>
                  <span className="folio-truncate" style={{ display: "inline-block", maxWidth: "100%", verticalAlign: "bottom" }}>
                    {migrationPreview.detectedPath || "未检测到"}
                  </span>
                </div>
                <div className="folio-tabular">
                  <span style={{ color: "var(--savor-ink-3)" }}>EPUB 书籍：</span>
                  <strong>{migrationPreview.totalEpubBooks}</strong> 本（已迁入 {migrationPreview.alreadyImportedBooks}）
                </div>
                <div className="folio-tabular">
                  <span style={{ color: "var(--savor-ink-3)" }}>含总结书籍：</span>
                  <strong>{migrationPreview.summarizedBooks}</strong> 本
                </div>
                <div className="folio-tabular">
                  <span style={{ color: "var(--savor-ink-3)" }}>单卡对话：</span>
                  <strong>{migrationPreview.cardChatSessions}</strong> 个
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                <button
                  type="button"
                  className="btn-tonal surface"
                  disabled={previewingMigration}
                  onClick={() => void loadMigrationPreview()}
                >
                  <RefreshCw size={12} /> {previewingMigration ? "探测中…" : "重新探测"}
                </button>
                <button
                  type="button"
                  className="btn-filled"
                  disabled={migrating}
                  onClick={() => void handleRunMigration()}
                >
                  {migrating ? "只读迁移中…" : "一键只读导入"}
                </button>
              </div>

              {migrationReport && (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: 9,
                    background: "var(--folio-ok-bg)",
                    color: "var(--folio-ok)",
                    fontSize: 12,
                    lineHeight: 1.6,
                  }}
                >
                  <div style={{ fontWeight: 650 }}>迁移报告</div>
                  <div className="folio-tabular">
                    新导入书籍 {migrationReport.importedBooks} 本 · 跳过已存在 {migrationReport.skippedBooks} 本 · 导入总结 {migrationReport.importedSummaries} 条 · 导入对话 {migrationReport.importedChats} 个
                  </div>
                  {migrationReport.warnings.length > 0 && (
                    <ul
                      style={{
                        margin: "6px 0 0",
                        paddingLeft: 18,
                        listStyleType: "disc",
                        color: "var(--folio-warn)",
                      }}
                    >
                      {migrationReport.warnings.slice(0, 5).map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
