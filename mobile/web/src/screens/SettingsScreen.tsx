import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  Cloud,
  ExternalLink,
  Info,
  Minus,
  Palette,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
} from "lucide-react";
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_SIYUAN_SERVER_URL,
  GEMINI_API_BASE_URL,
  type MobileAiProvider,
  type MobileReaderSettings,
  type MobileSyncProvider,
  type MobileSyncStatusState,
  type MobileThemePreference,
  type NativeAiConfig,
  type NativeDeviceInfo,
  type NativeSiYuanConfig,
} from "@shared/contracts";
import { BACK_PRIORITY, useBackHandler } from "../components/backStack";
import { useMobileService } from "../components/serviceContext";
import { showToast } from "../components/toast";

const THEME_CHOICES: ReadonlyArray<{
  value: MobileThemePreference;
  label: string;
  swatch: string;
}> = [
  {
    value: "system",
    label: "跟随系统",
    swatch: "linear-gradient(135deg, #F9F8F5 50%, #1C1B19 50%)",
  },
  { value: "sugar", label: "写味·糖", swatch: "#F9F8F5" },
  { value: "light", label: "写味·浅白", swatch: "#FFFFFF" },
  { value: "dark", label: "写味·墨", swatch: "#1C1B19" },
];

const OPENAI_MODEL_PRESETS = ["gpt-4.1-mini", "gpt-4o-mini", "deepseek-chat", "qwen-plus"];
const GEMINI_MODEL_PRESETS = ["gemini-2.5-flash", "gemini-2.5-pro"];

const AUTO_SYNC_INTERVAL_CHOICES: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: "1 分钟" },
  { value: 5, label: "5 分钟" },
  { value: 15, label: "15 分钟" },
];

const QINIU_S3_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  region: string;
  endpoint: string;
}> = [
  { id: "cn-east-1", label: "华东-浙江", region: "cn-east-1", endpoint: "https://s3.cn-east-1.qiniucs.com" },
  { id: "cn-east-2", label: "华东-浙江2", region: "cn-east-2", endpoint: "https://s3.cn-east-2.qiniucs.com" },
  { id: "cn-north-1", label: "华北-河北", region: "cn-north-1", endpoint: "https://s3.cn-north-1.qiniucs.com" },
  { id: "cn-south-1", label: "华南-广东", region: "cn-south-1", endpoint: "https://s3.cn-south-1.qiniucs.com" },
  { id: "ap-southeast-1", label: "新加坡", region: "ap-southeast-1", endpoint: "https://s3.ap-southeast-1.qiniucs.com" },
  { id: "us-north-1", label: "北美", region: "us-north-1", endpoint: "https://s3.us-north-1.qiniucs.com" },
];

function formatLastSyncTime(ts: number | null): string {
  if (!ts) return "尚未同步";
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 1) return "刚刚同步";
  if (diffMin < 60) return `${diffMin} 分钟前同步`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前同步`;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())} 同步`;
}

export interface SettingsScreenProps {
  settings: MobileReaderSettings;
  syncStatus: MobileSyncStatusState;
  initialSection?: "webdav" | "siyuan" | "ai";
  onPatchSettings: (patch: Partial<MobileReaderSettings>) => void;
  onRefreshBooks: () => Promise<void>;
  onBack: () => void;
}

export function SettingsScreen({
  settings,
  syncStatus,
  initialSection,
  onPatchSettings,
  onRefreshBooks,
  onBack,
}: SettingsScreenProps) {
  const service = useMobileService();

  const webdavRef = useRef<HTMLElement | null>(null);
  const siyuanRef = useRef<HTMLElement | null>(null);
  const aiRef = useRef<HTMLElement | null>(null);

  // Cloud Sync state (S3 / WebDAV)
  const [syncProvider, setSyncProvider] = useState<MobileSyncProvider>(
    syncStatus.provider === "s3" ? "s3" : syncStatus.connected ? "webdav" : "s3",
  );
  const [webdavUser, setWebdavUser] = useState(syncStatus.username || "");
  const [webdavPass, setWebdavPass] = useState("");
  const [s3Endpoint, setS3Endpoint] = useState(
    syncStatus.s3Endpoint || "https://s3.cn-east-1.qiniucs.com",
  );
  const [s3Region, setS3Region] = useState(syncStatus.s3Region || "cn-east-1");
  const [s3Bucket, setS3Bucket] = useState(syncStatus.s3Bucket || "");
  const [s3Prefix, setS3Prefix] = useState(syncStatus.s3Prefix || "folio-sync");
  const [s3AccessKeyId, setS3AccessKeyId] = useState(syncStatus.s3AccessKeyId || "");
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState("");
  const [webdavBusy, setWebdavBusy] = useState(false);

  // SiYuan state
  const [siyuanConfig, setSiyuanConfig] = useState<NativeSiYuanConfig>({
    serverUrl: DEFAULT_SIYUAN_SERVER_URL,
    hasToken: false,
  });
  const [siyuanUrl, setSiyuanUrl] = useState(DEFAULT_SIYUAN_SERVER_URL);
  const [siyuanToken, setSiyuanToken] = useState("");
  const [siyuanBusy, setSiyuanBusy] = useState(false);
  const [siyuanFeedback, setSiyuanFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // AI state
  const [aiConfig, setAiConfig] = useState<NativeAiConfig>({
    provider: "openai",
    baseUrl: DEFAULT_OPENAI_BASE_URL,
    modelId: "gpt-4.1-mini",
    hasApiKey: false,
  });
  const [aiProvider, setAiProvider] = useState<MobileAiProvider>("openai");
  const [aiBaseUrl, setAiBaseUrl] = useState(DEFAULT_OPENAI_BASE_URL);
  const [aiModelId, setAiModelId] = useState("gpt-4.1-mini");
  const [aiApiKey, setAiApiKey] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiFeedback, setAiFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Device diagnostics
  const [deviceInfo, setDeviceInfo] = useState<NativeDeviceInfo | null>(null);

  useBackHandler(
    BACK_PRIORITY.SCREEN,
    () => {
      onBack();
      return true;
    },
    true,
  );

  useEffect(() => {
    if (syncStatus.provider === "s3" || (syncStatus.connected && syncStatus.provider === "webdav")) {
      setSyncProvider(syncStatus.provider);
    }
    if (syncStatus.username && !webdavUser) {
      setWebdavUser(syncStatus.username);
    }
    if (syncStatus.s3Endpoint && s3Endpoint === "https://s3.cn-east-1.qiniucs.com" && !s3Bucket) {
      setS3Endpoint(syncStatus.s3Endpoint);
    }
    if (syncStatus.s3Region && !s3Bucket) {
      setS3Region(syncStatus.s3Region);
    }
    if (syncStatus.s3Bucket && !s3Bucket) {
      setS3Bucket(syncStatus.s3Bucket);
    }
    if (syncStatus.s3Prefix && s3Prefix === "folio-sync" && !s3Bucket) {
      setS3Prefix(syncStatus.s3Prefix);
    }
    if (syncStatus.s3AccessKeyId && !s3AccessKeyId) {
      setS3AccessKeyId(syncStatus.s3AccessKeyId);
    }
  }, [
    syncStatus.provider,
    syncStatus.connected,
    syncStatus.username,
    syncStatus.s3Endpoint,
    syncStatus.s3Region,
    syncStatus.s3Bucket,
    syncStatus.s3Prefix,
    syncStatus.s3AccessKeyId,
    webdavUser,
    s3Endpoint,
    s3Bucket,
    s3Prefix,
    s3AccessKeyId,
  ]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      service.getSiYuanConfig(),
      service.getAiConfig(),
      service.getDeviceInfo(),
    ])
      .then(([sy, ai, dev]) => {
        if (cancelled) return;
        setSiyuanConfig(sy);
        setSiyuanUrl(sy.serverUrl || DEFAULT_SIYUAN_SERVER_URL);
        setAiConfig(ai);
        setAiProvider(ai.provider);
        setAiBaseUrl(ai.baseUrl || DEFAULT_OPENAI_BASE_URL);
        setAiModelId(
          ai.modelId || (ai.provider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini"),
        );
        setDeviceInfo(dev);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [service]);

  useEffect(() => {
    if (!initialSection) return;
    const target =
      initialSection === "webdav"
        ? webdavRef.current
        : initialSection === "siyuan"
          ? siyuanRef.current
          : aiRef.current;
    if (!target) return;
    const raf = requestAnimationFrame(() => {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(raf);
  }, [initialSection]);

  const sameConnectedAccount =
    syncStatus.connected &&
    syncStatus.provider !== "s3" &&
    webdavUser.trim().toLowerCase() === syncStatus.username.trim().toLowerCase();

  const sameConnectedS3 =
    syncStatus.connected &&
    syncStatus.provider === "s3" &&
    Boolean(syncStatus.hasS3SecretKey) &&
    s3Endpoint.trim().replace(/\/+$/, "").toLowerCase() ===
      (syncStatus.s3Endpoint ?? "").trim().replace(/\/+$/, "").toLowerCase() &&
    s3Region.trim().toLowerCase() === (syncStatus.s3Region ?? "").trim().toLowerCase() &&
    s3Bucket.trim() === (syncStatus.s3Bucket ?? "").trim() &&
    s3AccessKeyId.trim() === (syncStatus.s3AccessKeyId ?? "").trim();

  const handleConnectS3 = async () => {
    const endpoint = s3Endpoint.trim();
    const region = s3Region.trim();
    const bucket = s3Bucket.trim();
    const prefix = s3Prefix.trim() || "folio-sync";
    const ak = s3AccessKeyId.trim();
    const sk = s3SecretAccessKey.trim();
    if (!endpoint || !region || !bucket || !ak) {
      showToast("请完整填写 Endpoint、区域、空间名称和 AccessKey");
      return;
    }
    if (!sameConnectedS3 && !sk) {
      showToast("请输入 SecretKey (SK)");
      return;
    }
    setWebdavBusy(true);
    try {
      const res = await service.connectS3({
        endpoint,
        region,
        bucket,
        prefix,
        accessKeyId: ak,
        secretAccessKey: sk || undefined,
      });
      setS3SecretAccessKey("");
      if (res.connected) {
        showToast("已连接 S3 对象存储，开始同步书库…");
        await onRefreshBooks();
      } else {
        showToast(res.error || "连接 S3 对象存储失败");
      }
    } catch (err) {
      showToast(`连接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWebdavBusy(false);
    }
  };

  const handleConnectWebDav = async () => {
    const u = webdavUser.trim();
    if (!u) {
      showToast("请输入坚果云账号邮箱");
      return;
    }
    if (!sameConnectedAccount && !webdavPass.trim()) {
      showToast("请输入坚果云应用密码");
      return;
    }
    setWebdavBusy(true);
    try {
      const res = await service.connectWebDav(u, webdavPass.trim() || undefined);
      setWebdavPass("");
      if (res.connected) {
        showToast("已连接坚果云，开始同步书库…");
        await onRefreshBooks();
      } else {
        showToast(res.error || "连接坚果云失败");
      }
    } catch (err) {
      showToast(`连接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWebdavBusy(false);
    }
  };

  const handleDisconnectWebDav = async () => {
    setWebdavBusy(true);
    try {
      await service.disconnectWebDav();
      setWebdavPass("");
      showToast("已断开同步，离线书籍已保留");
    } catch (err) {
      showToast(`断开失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWebdavBusy(false);
    }
  };

  const handleManualSync = async () => {
    setWebdavBusy(true);
    try {
      const res = await service.triggerSync("settings");
      await onRefreshBooks();
      if (res.error) {
        showToast(`同步失败：${res.error}`);
      } else {
        showToast("同步完成");
      }
    } catch (err) {
      showToast(`同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWebdavBusy(false);
    }
  };

  const handleSaveSiYuan = async () => {
    setSiyuanBusy(true);
    setSiyuanFeedback(null);
    try {
      const res = await service.configureSiYuan(
        siyuanUrl.trim() || DEFAULT_SIYUAN_SERVER_URL,
        siyuanToken.trim() || undefined,
      );
      setSiyuanConfig({ serverUrl: res.serverUrl, hasToken: res.hasToken });
      setSiyuanUrl(res.serverUrl);
      setSiyuanToken("");
      if (res.connected) {
        setSiyuanFeedback({ ok: true, text: "连接思源笔记成功，已加密保存配置" });
        showToast("思源笔记连接成功");
      } else {
        setSiyuanFeedback({
          ok: false,
          text: res.error || "未能连接思源笔记，请先确认思源已启动并核对地址与 Token",
        });
      }
    } catch (err) {
      setSiyuanFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSiyuanBusy(false);
    }
  };

  const handleSwitchProvider = (provider: MobileAiProvider) => {
    setAiProvider(provider);
    setAiFeedback(null);
    if (provider === "gemini") {
      setAiBaseUrl(GEMINI_API_BASE_URL);
      if (!GEMINI_MODEL_PRESETS.includes(aiModelId)) {
        setAiModelId("gemini-2.5-flash");
      }
    } else {
      setAiBaseUrl(
        aiBaseUrl === GEMINI_API_BASE_URL || !aiBaseUrl ? DEFAULT_OPENAI_BASE_URL : aiBaseUrl,
      );
      if (GEMINI_MODEL_PRESETS.includes(aiModelId) || !aiModelId) {
        setAiModelId("gpt-4.1-mini");
      }
    }
  };

  const handleSaveAi = async () => {
    setAiBusy(true);
    setAiFeedback(null);
    try {
      const saved = await service.configureAi({
        provider: aiProvider,
        baseUrl:
          aiProvider === "gemini"
            ? GEMINI_API_BASE_URL
            : aiBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL,
        modelId:
          aiModelId.trim() || (aiProvider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini"),
        apiKey: aiApiKey.trim() || undefined,
      });
      setAiConfig(saved);
      setAiApiKey("");
      setAiFeedback({ ok: true, text: "已通过系统密钥库安全保存 AI 配置" });
      showToast("AI 配置已保存");
    } catch (err) {
      setAiFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAiBusy(false);
    }
  };

  const handleTestAi = async () => {
    setAiBusy(true);
    setAiFeedback(null);
    try {
      // Save unsaved edits before testing if user entered key or changed fields
      if (
        aiApiKey.trim() ||
        aiProvider !== aiConfig.provider ||
        aiModelId.trim() !== aiConfig.modelId ||
        (aiProvider === "openai" && aiBaseUrl.trim() !== aiConfig.baseUrl)
      ) {
        const saved = await service.configureAi({
          provider: aiProvider,
          baseUrl:
            aiProvider === "gemini"
              ? GEMINI_API_BASE_URL
              : aiBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL,
          modelId:
            aiModelId.trim() || (aiProvider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini"),
          apiKey: aiApiKey.trim() || undefined,
        });
        setAiConfig(saved);
        setAiApiKey("");
      }
      const res = await service.testAiConnection();
      setAiFeedback({ ok: res.ok, text: res.detail });
    } catch (err) {
      setAiFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAiBusy(false);
    }
  };

  const modelPresets = aiProvider === "gemini" ? GEMINI_MODEL_PRESETS : OPENAI_MODEL_PRESETS;

  return (
    <div className="m-screen" data-screen="settings">
      <header className="m-topbar">
        <div className="m-topbar-row">
          <div className="m-topbar-left">
            <button
              type="button"
              className="m-icon-btn"
              aria-label="返回书架"
              onClick={onBack}
            >
              <ArrowLeft size={20} strokeWidth={2} />
            </button>
            <span className="m-topbar-title">设置</span>
          </div>
        </div>
      </header>

      <main className="m-settings-scroll">
        {/* 1. Appearance & Reading */}
        <section className="m-section-card" aria-label="外观与阅读">
          <div className="m-section-head">
            <div className="m-section-title">
              <Palette size={17} />
              <span>外观与阅读</span>
            </div>
          </div>

          <div className="m-theme-grid" role="radiogroup" aria-label="主题外观">
            {THEME_CHOICES.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={settings.theme === opt.value}
                className={`m-theme-opt ${settings.theme === opt.value ? "active" : ""}`}
                onClick={() => onPatchSettings({ theme: opt.value })}
              >
                <span className="m-theme-swatch" style={{ background: opt.swatch }} />
                <span>{opt.label}</span>
              </button>
            ))}
          </div>

          <div className="m-field">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span className="m-field-label">原文定位字号</span>
              <span className="folio-tabular" style={{ fontSize: 13, color: "var(--savor-ink-2)" }}>
                {settings.citationFontSize} px
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                className="m-btn-tonal"
                aria-label="减小原文定位字号"
                disabled={settings.citationFontSize <= 13}
                onClick={() =>
                  onPatchSettings({
                    citationFontSize: Math.max(13, settings.citationFontSize - 1),
                  })
                }
              >
                <Minus size={16} />
              </button>
              <input
                type="range"
                min={13}
                max={24}
                step={1}
                value={settings.citationFontSize}
                aria-label="原文定位字号滑块"
                style={{ flex: 1, accentColor: "var(--savor-primary)" }}
                onChange={(e) => onPatchSettings({ citationFontSize: Number(e.target.value) })}
              />
              <button
                type="button"
                className="m-btn-tonal"
                aria-label="增大原文定位字号"
                disabled={settings.citationFontSize >= 24}
                onClick={() =>
                  onPatchSettings({
                    citationFontSize: Math.min(24, settings.citationFontSize + 1),
                  })
                }
              >
                <Plus size={16} />
              </button>
            </div>
          </div>

          <div className="m-field">
            <div className="m-field-label">默认字体</div>
            <div className="m-seg">
              <button
                type="button"
                className={settings.fontFamily === "serif" ? "active" : ""}
                onClick={() => onPatchSettings({ fontFamily: "serif" })}
              >
                宋体
              </button>
              <button
                type="button"
                className={settings.fontFamily === "sans" ? "active" : ""}
                onClick={() => onPatchSettings({ fontFamily: "sans" })}
              >
                无衬线
              </button>
            </div>
          </div>

          <div className="m-field">
            <div className="m-field-label">EPUB 默认翻页模式</div>
            <div className="m-seg">
              <button
                type="button"
                className={settings.epubLayout === "scroll" ? "active" : ""}
                onClick={() => onPatchSettings({ epubLayout: "scroll" })}
              >
                上下滚动
              </button>
              <button
                type="button"
                className={settings.epubLayout === "paginated" ? "active" : ""}
                onClick={() => onPatchSettings({ epubLayout: "paginated" })}
              >
                左右翻页
              </button>
            </div>
          </div>

          <div className="m-switch-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 550 }}>显示单卡标题</div>
              <div className="m-hint">标题固定位于总结正文上方</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showSummaryTitle}
              aria-label="显示单卡标题"
              className="m-switch"
              onClick={() => onPatchSettings({ showSummaryTitle: !settings.showSummaryTitle })}
            />
          </div>

          <div className="m-switch-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 550 }}>显示【所属笔记】标签</div>
              <div className="m-hint">默认隐藏，开启后在卡片顶部展示主题胶囊</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showTopicLabel}
              aria-label="显示所属笔记标签"
              className="m-switch"
              onClick={() => onPatchSettings({ showTopicLabel: !settings.showTopicLabel })}
            />
          </div>
        </section>

        {/* 2. Cloud Sync (S3 / Jianguoyun WebDAV) */}
        <section ref={webdavRef} className="m-section-card" aria-label="云端同步">
          <div className="m-section-head">
            <div className="m-section-title">
              <Cloud size={17} />
              <span>云端同步</span>
            </div>
            <span className={`m-status-pill ${syncStatus.connected ? "ok" : ""}`}>
              {syncStatus.connected
                ? syncStatus.provider === "s3"
                  ? "S3 已连接"
                  : "坚果云已连接"
                : "未连接"}
            </span>
          </div>

          {syncStatus.connected && (
            <div
              style={{
                padding: "9px 11px",
                borderRadius: 10,
                background: "var(--folio-ok-bg)",
                color: "var(--folio-ok)",
                fontSize: 12.5,
                fontWeight: 600,
                display: "flex",
                alignItems: "center",
                gap: 7,
              }}
            >
              <CheckCircle2 size={15} />
              <span className="folio-truncate">
                已连接（
                {syncStatus.provider === "s3"
                  ? `${syncStatus.s3Bucket}/${syncStatus.s3Prefix || "folio-sync"}`
                  : syncStatus.username}
                ）·{" "}
                {syncStatus.busy
                  ? "同步中…"
                  : formatLastSyncTime(syncStatus.lastSyncAt)}
              </span>
            </div>
          )}

          <div className="m-field">
            <div className="m-field-label">同步方式</div>
            <div className="m-seg" role="radiogroup" aria-label="同步方式">
              <button
                type="button"
                role="radio"
                aria-checked={syncProvider === "s3"}
                className={syncProvider === "s3" ? "active" : ""}
                onClick={() => setSyncProvider("s3")}
              >
                七牛云 / S3
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={syncProvider === "webdav"}
                className={syncProvider === "webdav" ? "active" : ""}
                onClick={() => setSyncProvider("webdav")}
              >
                坚果云 WebDAV
              </button>
            </div>
          </div>

          {syncProvider === "s3" ? (
            <>
              <div className="m-field">
                <div className="m-field-label">七牛云区域快捷预设</div>
                <div className="m-preset-chips">
                  {QINIU_S3_PRESETS.map((preset) => {
                    const active =
                      s3Endpoint.trim().replace(/\/+$/, "").toLowerCase() ===
                        preset.endpoint.toLowerCase() &&
                      s3Region.trim().toLowerCase() === preset.region;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`m-preset-chip ${active ? "active" : ""}`}
                        onClick={() => {
                          setS3Endpoint(preset.endpoint);
                          setS3Region(preset.region);
                        }}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="m-field">
                <label className="m-field-label" htmlFor="s3-endpoint">
                  S3 Endpoint
                </label>
                <input
                  id="s3-endpoint"
                  className="m-input"
                  type="url"
                  value={s3Endpoint}
                  placeholder="https://s3.cn-east-1.qiniucs.com"
                  onChange={(e) => setS3Endpoint(e.target.value)}
                />
              </div>

              <div className="m-field">
                <label className="m-field-label" htmlFor="s3-region">
                  区域 Region
                </label>
                <input
                  id="s3-region"
                  className="m-input"
                  value={s3Region}
                  placeholder="cn-east-1"
                  onChange={(e) => setS3Region(e.target.value)}
                />
              </div>

              <div className="m-field">
                <label className="m-field-label" htmlFor="s3-bucket">
                  空间名称（Bucket，七牛云填 S3 空间名）
                </label>
                <input
                  id="s3-bucket"
                  className="m-input"
                  value={s3Bucket}
                  placeholder="my-folio-books"
                  onChange={(e) => setS3Bucket(e.target.value)}
                />
              </div>

              <div className="m-field">
                <label className="m-field-label" htmlFor="s3-prefix">
                  目录前缀（与电脑端保持一致）
                </label>
                <input
                  id="s3-prefix"
                  className="m-input"
                  value={s3Prefix}
                  placeholder="folio-sync"
                  onChange={(e) => setS3Prefix(e.target.value)}
                />
              </div>

              <div className="m-field">
                <label className="m-field-label" htmlFor="s3-ak">
                  AccessKey (AK)
                </label>
                <input
                  id="s3-ak"
                  className="m-input"
                  value={s3AccessKeyId}
                  placeholder="输入对象存储 AccessKey"
                  onChange={(e) => setS3AccessKeyId(e.target.value)}
                />
              </div>

              <div className="m-field">
                <label className="m-field-label" htmlFor="s3-sk">
                  SecretKey (SK)
                </label>
                <input
                  id="s3-sk"
                  className="m-input"
                  type="password"
                  value={s3SecretAccessKey}
                  placeholder={
                    sameConnectedS3
                      ? "已安全保存；同配置留空将自动复用已存 SecretKey"
                      : "输入对象存储 SecretKey"
                  }
                  onChange={(e) => setS3SecretAccessKey(e.target.value)}
                />
                <div className="m-hint">
                  密钥经 Android Keystore 硬件级加密保存，支持未变更跳过与断点续传以节省流量。
                </div>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <button
                  type="button"
                  className="m-btn-filled"
                  disabled={webdavBusy}
                  onClick={() => void handleConnectS3()}
                >
                  <span>
                    {syncStatus.connected && syncStatus.provider === "s3"
                      ? "更新 S3 连接"
                      : "连接 S3 存储"}
                  </span>
                </button>

                {syncStatus.connected && (
                  <>
                    <button
                      type="button"
                      className="m-btn-tonal"
                      disabled={webdavBusy || syncStatus.busy}
                      onClick={() => void handleManualSync()}
                    >
                      <RefreshCw size={15} className={syncStatus.busy ? "m-spin" : ""} />
                      <span>立即同步</span>
                    </button>
                    <button
                      type="button"
                      className="m-btn-danger"
                      disabled={webdavBusy}
                      onClick={() => void handleDisconnectWebDav()}
                    >
                      断开同步（保留离线书）
                    </button>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="m-field">
                <label className="m-field-label" htmlFor="webdav-user">
                  坚果云账号（邮箱）
                </label>
                <input
                  id="webdav-user"
                  className="m-input"
                  type="email"
                  autoComplete="username"
                  value={webdavUser}
                  placeholder="name@example.com"
                  onChange={(e) => setWebdavUser(e.target.value)}
                />
              </div>

              <div className="m-field">
                <label className="m-field-label" htmlFor="webdav-pass">
                  第三方应用密码
                </label>
                <input
                  id="webdav-pass"
                  className="m-input"
                  type="password"
                  autoComplete="current-password"
                  value={webdavPass}
                  placeholder={
                    sameConnectedAccount
                      ? "已安全保存；同账号留空将自动复用已存应用密码"
                      : "在坚果云安全选项中生成的应用密码"
                  }
                  onChange={(e) => setWebdavPass(e.target.value)}
                />
                <div className="m-hint">
                  仅连接官方 WebDAV（dav.jianguoyun.com），凭据经 Android Keystore 硬件级加密保存。
                </div>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <button
                  type="button"
                  className="m-btn-filled"
                  disabled={webdavBusy}
                  onClick={() => void handleConnectWebDav()}
                >
                  <span>
                    {syncStatus.connected && syncStatus.provider !== "s3"
                      ? "更新连接"
                      : "连接坚果云"}
                  </span>
                </button>

                {syncStatus.connected && (
                  <>
                    <button
                      type="button"
                      className="m-btn-tonal"
                      disabled={webdavBusy || syncStatus.busy}
                      onClick={() => void handleManualSync()}
                    >
                      <RefreshCw size={15} className={syncStatus.busy ? "m-spin" : ""} />
                      <span>立即同步</span>
                    </button>
                    <button
                      type="button"
                      className="m-btn-danger"
                      disabled={webdavBusy}
                      onClick={() => void handleDisconnectWebDav()}
                    >
                      断开同步（保留离线书）
                    </button>
                  </>
                )}
              </div>
            </>
          )}

          <div className="m-switch-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 550 }}>自动同步</div>
              <div className="m-hint">
                启动应用、切回前台、联网恢复及产生阅读改动时自动同步
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.autoSyncEnabled}
              aria-label="自动同步"
              className="m-switch"
              onClick={() =>
                onPatchSettings({ autoSyncEnabled: !settings.autoSyncEnabled })
              }
            />
          </div>

          {settings.autoSyncEnabled && (
            <div className="m-field">
              <div className="m-field-label">前台定时同步间隔</div>
              <div className="m-seg" role="radiogroup" aria-label="自动同步间隔">
                {AUTO_SYNC_INTERVAL_CHOICES.map((choice) => (
                  <button
                    key={choice.value}
                    type="button"
                    role="radio"
                    aria-checked={settings.autoSyncIntervalMinutes === choice.value}
                    className={
                      settings.autoSyncIntervalMinutes === choice.value ? "active" : ""
                    }
                    onClick={() =>
                      onPatchSettings({ autoSyncIntervalMinutes: choice.value })
                    }
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* 3. SiYuan Notes */}
        <section ref={siyuanRef} className="m-section-card" aria-label="思源笔记">
          <div className="m-section-head">
            <div className="m-section-title">
              <Send size={17} />
              <span>思源笔记</span>
            </div>
            <span className={`m-status-pill ${siyuanConfig.hasToken ? "ok" : ""}`}>
              {siyuanConfig.hasToken ? "已保存 Token" : "未配置 Token"}
            </span>
          </div>

          <div className="m-field">
            <label className="m-field-label" htmlFor="siyuan-url">
              思源服务地址
            </label>
            <input
              id="siyuan-url"
              className="m-input"
              type="url"
              value={siyuanUrl}
              placeholder={DEFAULT_SIYUAN_SERVER_URL}
              onChange={(e) => setSiyuanUrl(e.target.value)}
            />
            <div className="m-hint">
              默认直连手机本机思源内置服务（{DEFAULT_SIYUAN_SERVER_URL}），也支持局域网 IP 或 HTTPS 自建地址。
            </div>
          </div>

          <div className="m-field">
            <label className="m-field-label" htmlFor="siyuan-token">
              API Token
            </label>
            <input
              id="siyuan-token"
              className="m-input"
              type="password"
              value={siyuanToken}
              placeholder={
                siyuanConfig.hasToken
                  ? "已加密保存，留空保留当前 Token"
                  : "取自思源笔记「设置 → 关于 → API token」"
              }
              onChange={(e) => setSiyuanToken(e.target.value)}
            />
          </div>

          {siyuanFeedback && (
            <div
              className="m-hint"
              style={{
                color: siyuanFeedback.ok ? "var(--folio-ok)" : "var(--folio-danger)",
                fontWeight: 600,
              }}
            >
              {siyuanFeedback.text}
            </div>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              className="m-btn-filled"
              disabled={siyuanBusy}
              onClick={() => void handleSaveSiYuan()}
            >
              <span>{siyuanBusy ? "测试中…" : "保存并测试连接"}</span>
            </button>

            <button
              type="button"
              className="m-btn-tonal"
              onClick={() => {
                void service.openSiYuanApp().then((ok) => {
                  if (!ok) showToast("未检测到手机思源笔记 App");
                });
              }}
            >
              <ExternalLink size={15} />
              <span>唤起思源</span>
            </button>
          </div>
        </section>

        {/* 4. AI API Configuration */}
        <section ref={aiRef} className="m-section-card" aria-label="AI 对话接口">
          <div className="m-section-head">
            <div className="m-section-title">
              <Bot size={17} />
              <span>AI 对话接口</span>
            </div>
            <span className={`m-status-pill ${aiConfig.hasApiKey ? "ok" : "warn"}`}>
              {aiConfig.hasApiKey ? "已配置 Key" : "只读模式"}
            </span>
          </div>

          <div className="m-field">
            <div className="m-field-label">协议类型</div>
            <div className="m-seg" role="radiogroup" aria-label="AI 接口协议">
              <button
                type="button"
                role="radio"
                aria-checked={aiProvider === "openai"}
                className={aiProvider === "openai" ? "active" : ""}
                onClick={() => handleSwitchProvider("openai")}
              >
                OpenAI 兼容
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={aiProvider === "gemini"}
                className={aiProvider === "gemini" ? "active" : ""}
                onClick={() => handleSwitchProvider("gemini")}
              >
                Gemini 原生
              </button>
            </div>
          </div>

          {aiProvider === "openai" ? (
            <div className="m-field">
              <label className="m-field-label" htmlFor="ai-base-url">
                Base URL
              </label>
              <input
                id="ai-base-url"
                className="m-input"
                type="url"
                value={aiBaseUrl}
                placeholder={DEFAULT_OPENAI_BASE_URL}
                onChange={(e) => setAiBaseUrl(e.target.value)}
              />
            </div>
          ) : (
            <div className="m-hint">
              Gemini 官方原生端点：{GEMINI_API_BASE_URL}（API Key 仅通过请求头安全发送，不拼入 URL）。
            </div>
          )}

          <div className="m-field">
            <label className="m-field-label" htmlFor="ai-api-key">
              API Key
            </label>
            <input
              id="ai-api-key"
              className="m-input"
              type="password"
              value={aiApiKey}
              placeholder={
                aiConfig.hasApiKey
                  ? "已加密保存，留空保留现有 Key"
                  : aiProvider === "gemini"
                    ? "输入 Google AI Studio API Key"
                    : "输入 sk-... API Key"
              }
              onChange={(e) => setAiApiKey(e.target.value)}
            />
          </div>

          <div className="m-field">
            <label className="m-field-label" htmlFor="ai-model-id">
              模型名称（可点预设或手动输入）
            </label>
            <div className="m-preset-chips">
              {modelPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`m-preset-chip ${aiModelId === preset ? "active" : ""}`}
                  onClick={() => setAiModelId(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
            <input
              id="ai-model-id"
              className="m-input"
              value={aiModelId}
              placeholder="输入自定义模型 ID"
              onChange={(e) => setAiModelId(e.target.value)}
            />
          </div>

          <div className="m-hint">
            手机端仅调用你自配的标准公开接口，对话仅保存在手机本地；未配置 Key 时仍可只读查看电脑同步的历史对话。
          </div>

          {aiFeedback && (
            <div
              className="m-hint"
              style={{
                color: aiFeedback.ok ? "var(--folio-ok)" : "var(--folio-danger)",
                fontWeight: 600,
              }}
            >
              {aiFeedback.text}
            </div>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              className="m-btn-filled"
              disabled={aiBusy}
              onClick={() => void handleSaveAi()}
            >
              保存配置
            </button>
            <button
              type="button"
              className="m-btn-tonal"
              disabled={aiBusy}
              onClick={() => void handleTestAi()}
            >
              <Sparkles size={15} />
              <span>{aiBusy ? "探测中…" : "测试连接"}</span>
            </button>
          </div>
        </section>

        {/* 5. Diagnostics & Version */}
        <section className="m-section-card" aria-label="本机诊断与版本">
          <div className="m-section-head">
            <div className="m-section-title">
              <Info size={17} />
              <span>本机诊断与版本</span>
            </div>
            <span className="m-status-pill folio-tabular">
              v{deviceInfo?.appVersion ?? "0.1.0"}
            </span>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "auto 1fr",
              gap: "6px 14px",
              fontSize: 12.5,
              color: "var(--savor-ink-2)",
            }}
          >
            <span style={{ color: "var(--savor-ink-3)" }}>应用标识</span>
            <span className="folio-tabular">local.folio.mobile (#{deviceInfo?.versionCode ?? 1})</span>
            <span style={{ color: "var(--savor-ink-3)" }}>设备型号</span>
            <span>{deviceInfo?.deviceModel ?? "加载中…"}</span>
            <span style={{ color: "var(--savor-ink-3)" }}>系统 SDK</span>
            <span className="folio-tabular">Android API {deviceInfo?.androidSdk ?? "-"}</span>
            <span style={{ color: "var(--savor-ink-3)" }}>WebView</span>
            <span className="folio-truncate">{deviceInfo?.webViewVersion ?? "-"}</span>
            <span style={{ color: "var(--savor-ink-3)" }}>本地书库</span>
            <span className="folio-tabular">{syncStatus.booksCount} 本</span>
          </div>

          {syncStatus.warnings.length > 0 && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: 9,
                background: "var(--folio-warn-bg)",
                color: "var(--folio-warn)",
                fontSize: 12,
                lineHeight: 1.5,
              }}
            >
              最近同步提示：{syncStatus.warnings.join("；")}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
