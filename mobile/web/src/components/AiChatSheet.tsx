import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  Lock,
  Plus,
  Settings,
  Square,
} from "lucide-react";
import type {
  ChatSessionScope,
  MobileAiMessage,
  MobileAiSession,
  MobileNewChatScope,
  NativeAiConfig,
} from "@shared/contracts";
import { BACK_PRIORITY } from "./backStack";
import { BottomSheet } from "./BottomSheet";
import { MarkdownWithCitations } from "./MarkdownCitations";
import { useMobileService } from "./serviceContext";
import { showToast } from "./toast";

export interface AiLaunchContext {
  scope: MobileNewChatScope;
  title: string;
  chapterId?: string | null;
  cardItemId?: string | null;
  selectionQuote?: string | null;
  contextExcerpt?: string;
}

export interface AiChatSheetProps {
  open: boolean;
  bookHash: string;
  bookTitle: string;
  launchContext: AiLaunchContext | null;
  availableCardContext?: { cardItemId: string; chapterId: string; title: string } | null;
  availableChapterContext?: { chapterId: string; title: string; contextExcerpt?: string } | null;
  onCiteClick: (sourceId: string, sourceIds?: string[]) => void;
  onOpenAiSettings: () => void;
  onSessionsChanged?: (sessions: MobileAiSession[]) => void;
  onClose: () => void;
}

const SCOPE_LABELS: Record<ChatSessionScope, string> = {
  card: "单卡深读",
  selection: "划词问 AI",
  chapter: "本章伴读",
  book: "全书（电脑历史）",
};

export function AiChatSheet({
  open,
  bookHash,
  bookTitle,
  launchContext,
  availableCardContext,
  availableChapterContext,
  onCiteClick,
  onOpenAiSettings,
  onSessionsChanged,
  onClose,
}: AiChatSheetProps) {
  const service = useMobileService();

  const [sessions, setSessions] = useState<MobileAiSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [pendingDraftScope, setPendingDraftScope] = useState<AiLaunchContext | null>(null);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);

  const [aiConfig, setAiConfig] = useState<NativeAiConfig | null>(null);
  const [input, setInput] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const [streamingUserMsg, setStreamingUserMsg] = useState<MobileAiMessage | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);

  const cancelRef = useRef<(() => Promise<void>) | null>(null);
  const streamIdRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const onSessionsChangedRef = useRef(onSessionsChanged);
  const availableCardContextRef = useRef(availableCardContext);
  const availableChapterContextRef = useRef(availableChapterContext);

  onSessionsChangedRef.current = onSessionsChanged;
  availableCardContextRef.current = availableCardContext;
  availableChapterContextRef.current = availableChapterContext;

  const loadData = useCallback(async () => {
    const [cfg, list] = await Promise.all([
      service.getAiConfig(),
      service.listChatSessions(bookHash),
    ]);
    setAiConfig(cfg);
    setSessions(list);
    onSessionsChangedRef.current?.(list);
    return { cfg, list };
  }, [service, bookHash]);

  // Load sessions & select matching context on open (deps strictly scoped to avoid re-fetch loops)
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setNewMenuOpen(false);
    setSessionMenuOpen(false);

    void loadData()
      .then(({ cfg, list }) => {
        if (cancelled) return;
        const cardCtx = availableCardContextRef.current;
        const chapterCtx = availableChapterContextRef.current;

        if (launchContext) {
          if (launchContext.scope === "card" && launchContext.cardItemId) {
            const matching = list.filter((s) => s.cardItemId === launchContext.cardItemId);
            const mobileMatch = matching.find((s) => !s.readOnly);
            if (mobileMatch) {
              setActiveSessionId(mobileMatch.id);
              setPendingDraftScope(null);
              return;
            }
            if (matching.length > 0 && !cfg.hasApiKey) {
              setActiveSessionId(matching[0].id);
              setPendingDraftScope(null);
              return;
            }
            if (matching.length > 0) {
              // Show existing desktop history first if user already has desktop notes for this card
              setActiveSessionId(matching[0].id);
              setPendingDraftScope(null);
              return;
            }
          } else if (launchContext.scope === "chapter" && launchContext.chapterId) {
            const matching = list.find(
              (s) => s.scope === "chapter" && s.chapterId === launchContext.chapterId && !s.readOnly,
            );
            if (matching) {
              setActiveSessionId(matching.id);
              setPendingDraftScope(null);
              return;
            }
          }
          // Otherwise prepare new draft in launchContext scope (card / selection / chapter)
          if (cfg.hasApiKey) {
            setActiveSessionId(null);
            setPendingDraftScope(launchContext);
            return;
          }
        }

        if (list.length > 0) {
          setActiveSessionId(list[0].id);
          setPendingDraftScope(null);
        } else {
          setActiveSessionId(null);
          setPendingDraftScope(
            launchContext ??
              (cardCtx
                ? {
                    scope: "card",
                    title: cardCtx.title,
                    chapterId: cardCtx.chapterId,
                    cardItemId: cardCtx.cardItemId,
                  }
                : chapterCtx
                  ? {
                      scope: "chapter",
                      title: chapterCtx.title,
                      chapterId: chapterCtx.chapterId,
                      contextExcerpt: chapterCtx.contextExcerpt,
                    }
                  : null),
          );
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [open, bookHash, launchContext, loadData]);

  // Clean up running stream if sheet unmounts
  useEffect(() => {
    return () => {
      if (cancelRef.current) {
        void cancelRef.current();
      }
    };
  }, []);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  // Auto-scroll to bottom on new messages or streaming text
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [activeSession?.messages.length, streamingText, streamingUserMsg]);

  const hasApiKey = Boolean(aiConfig?.hasApiKey);
  const isReadOnlySession = Boolean(activeSession?.readOnly || activeSession?.origin === "desktop");

  const startFreshScope = (scope: MobileNewChatScope) => {
    setNewMenuOpen(false);
    if (!hasApiKey) {
      showToast("请先在设置中配置 AI 接口");
      return;
    }
    let nextDraft: AiLaunchContext;
    if (scope === "card" && availableCardContext) {
      nextDraft = {
        scope: "card",
        title: availableCardContext.title,
        chapterId: availableCardContext.chapterId,
        cardItemId: availableCardContext.cardItemId,
      };
    } else if (scope === "selection" && launchContext?.selectionQuote) {
      const q = launchContext.selectionQuote;
      nextDraft = {
        scope: "selection",
        title: `划词：${q.length > 16 ? `${q.slice(0, 16)}…` : q}`,
        chapterId: launchContext.chapterId ?? availableChapterContext?.chapterId ?? null,
        selectionQuote: q,
        contextExcerpt: launchContext.contextExcerpt,
      };
    } else {
      nextDraft = {
        scope: "chapter",
        title: availableChapterContext?.title || `${bookTitle} · 当前章伴读`,
        chapterId: availableChapterContext?.chapterId ?? availableCardContext?.chapterId ?? null,
        contextExcerpt: availableChapterContext?.contextExcerpt,
      };
    }
    setActiveSessionId(null);
    setPendingDraftScope(nextDraft);
  };

  const handleStopStream = async () => {
    if (cancelRef.current) {
      await cancelRef.current();
      cancelRef.current = null;
    } else if (streamIdRef.current) {
      await service.cancelChatStream(streamIdRef.current);
    }
    streamIdRef.current = null;
    setIsStreaming(false);
    setStreamingText("");
    setStreamingUserMsg(null);
  };

  const handleSend = async () => {
    const text = input.trim();
    if (!text || isStreaming || !hasApiKey) return;

    let session = activeSession;
    let extraContextExcerpt: string | undefined =
      pendingDraftScope?.contextExcerpt ?? launchContext?.contextExcerpt;

    try {
      if (!session || session.readOnly || session.origin === "desktop") {
        const draft: AiLaunchContext = pendingDraftScope ??
          launchContext ??
          (availableCardContext
            ? {
                scope: "card",
                title: availableCardContext.title,
                chapterId: availableCardContext.chapterId,
                cardItemId: availableCardContext.cardItemId,
              }
            : {
                scope: "chapter",
                title: availableChapterContext?.title || `${bookTitle} · 当前章伴读`,
                chapterId: availableChapterContext?.chapterId ?? null,
                contextExcerpt: availableChapterContext?.contextExcerpt,
              });

        extraContextExcerpt = draft.contextExcerpt;
        session = await service.createChatSession({
          bookHash,
          scope: draft.scope,
          title: draft.title,
          chapterId: draft.chapterId ?? null,
          cardItemId: draft.cardItemId ?? null,
          selectionQuote: draft.selectionQuote ?? null,
          contextExcerpt: draft.contextExcerpt,
        });
        setSessions((prev) => {
          const updated = [session!, ...prev];
          onSessionsChanged?.(updated);
          return updated;
        });
        setActiveSessionId(session.id);
        setPendingDraftScope(null);
      }

      setInput("");
      setIsStreaming(true);
      setStreamingText("");
      setStreamingUserMsg({
        id: `pending_u_${Date.now()}`,
        role: "user",
        content: text,
        sourceIds: [],
        externalSources: [],
        createdAt: new Date().toISOString(),
      });

      const targetSessionId = session.id;
      const handle = await service.sendChatMessage(
        targetSessionId,
        text,
        {
          onDelta: (_delta, fullText) => {
            setStreamingText(fullText);
          },
          onDone: (_assistantMsg, updatedSession) => {
            setIsStreaming(false);
            setStreamingText("");
            setStreamingUserMsg(null);
            cancelRef.current = null;
            streamIdRef.current = null;
            setSessions((prev) => {
              const next = prev.map((s) => (s.id === updatedSession.id ? updatedSession : s));
              onSessionsChanged?.(next);
              return next;
            });
          },
          onError: (errMsg, cancelled) => {
            setIsStreaming(false);
            setStreamingText("");
            setStreamingUserMsg(null);
            cancelRef.current = null;
            streamIdRef.current = null;
            if (!cancelled) {
              showToast(`AI 回复失败：${errMsg}`);
            } else {
              showToast("已停止生成");
            }
            void loadData();
          },
        },
        extraContextExcerpt ? { contextExcerpt: extraContextExcerpt } : undefined,
      );

      streamIdRef.current = handle.streamId;
      cancelRef.current = handle.cancel;
    } catch (err) {
      setIsStreaming(false);
      setStreamingText("");
      setStreamingUserMsg(null);
      showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const displayedMessages = useMemo(() => {
    const base = activeSession?.messages ?? [];
    // Avoid duplicating user message if service already mutated synchronously
    if (
      streamingUserMsg &&
      base.length > 0 &&
      base[base.length - 1].role === "user" &&
      base[base.length - 1].content === streamingUserMsg.content
    ) {
      return base;
    }
    return streamingUserMsg ? [...base, streamingUserMsg] : base;
  }, [activeSession, streamingUserMsg]);

  const currentScope: ChatSessionScope =
    activeSession?.scope ?? pendingDraftScope?.scope ?? launchContext?.scope ?? "chapter";
  const currentContextTitle =
    activeSession?.selectionQuote ||
    activeSession?.title ||
    pendingDraftScope?.selectionQuote ||
    pendingDraftScope?.title ||
    bookTitle;

  const canCreateCard = Boolean(availableCardContext);
  const canCreateSelection = Boolean(launchContext?.scope === "selection" && launchContext.selectionQuote);

  return (
    <BottomSheet
      open={open}
      title="AI 伴读对话"
      height="85dvh"
      maxHeight="85dvh"
      zIndex={62}
      backPriority={BACK_PRIORITY.SHEET}
      rawBody
      ariaLabel="AI 对话抽屉"
      onClose={() => {
        if (isStreaming) {
          void handleStopStream();
        }
        onClose();
      }}
      headerRight={
        <button
          type="button"
          className="m-icon-btn"
          aria-label="配置 AI 接口"
          onClick={() => {
            onClose();
            onOpenAiSettings();
          }}
        >
          <Settings size={18} />
        </button>
      }
    >
      {/* Top Savor Session Switcher + New Session (3 scopes only: card / selection / chapter) */}
      <div className="m-ai-toolbar">
        <button
          type="button"
          className={`m-ai-session-trigger ${sessionMenuOpen ? "open" : ""}`}
          aria-label="切换历史对话"
          aria-haspopup="listbox"
          aria-expanded={sessionMenuOpen}
          onClick={() => {
            setNewMenuOpen(false);
            setSessionMenuOpen((prev) => !prev);
          }}
        >
          <span className={`m-ai-origin-pill ${isReadOnlySession ? "readonly" : ""}`}>
            {!activeSession
              ? "新对话"
              : isReadOnlySession
                ? "电脑历史（只读）"
                : "本机对话"}
          </span>
          <span className="folio-truncate" style={{ flex: 1, textAlign: "left" }}>
            {activeSession ? activeSession.title : SCOPE_LABELS[currentScope]}
          </span>
          <ChevronDown
            size={15}
            strokeWidth={2}
            className={`m-ai-session-chevron ${sessionMenuOpen ? "open" : ""}`}
          />
        </button>

        <button
          type="button"
          className="m-btn-tonal"
          style={{ minHeight: 38, padding: "0 11px", fontSize: 12.5 }}
          disabled={!hasApiKey || isStreaming}
          onClick={() => {
            setSessionMenuOpen(false);
            setNewMenuOpen((prev) => !prev);
          }}
        >
          <Plus size={15} />
          <span>新建</span>
        </button>
      </div>

      {/* Custom Savor Session Picker Panel (replaces native select popup) */}
      {sessionMenuOpen && (
        <div className="m-ai-session-drawer" role="listbox" aria-label="选择历史对话">
          {!activeSessionId && (
            <button
              type="button"
              role="option"
              aria-selected={true}
              className="m-ai-session-item selected"
              onClick={() => setSessionMenuOpen(false)}
            >
              <span className="m-ai-origin-pill">新对话</span>
              <span className="folio-truncate" style={{ flex: 1, textAlign: "left" }}>
                新建本机对话 · {SCOPE_LABELS[currentScope]}
              </span>
              <Check size={15} strokeWidth={2.2} style={{ color: "var(--savor-primary)", flexShrink: 0 }} />
            </button>
          )}
          {sessions.length === 0 && activeSessionId === null ? (
            <div className="m-hint" style={{ padding: "8px 4px", textAlign: "center" }}>
              暂无历史对话记录
            </div>
          ) : (
            sessions.map((sess) => {
              const isDesktop = sess.origin === "desktop" || sess.readOnly;
              const selected = sess.id === activeSessionId;
              return (
                <button
                  key={sess.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`m-ai-session-item ${selected ? "selected" : ""}`}
                  onClick={() => {
                    setActiveSessionId(sess.id);
                    setPendingDraftScope(null);
                    setSessionMenuOpen(false);
                  }}
                >
                  <span className={`m-ai-origin-pill ${isDesktop ? "readonly" : ""}`}>
                    {isDesktop ? "电脑历史（只读）" : "本机对话"}
                  </span>
                  <span className="folio-truncate" style={{ flex: 1, textAlign: "left" }}>
                    {sess.title}
                  </span>
                  {selected && (
                    <Check
                      size={15}
                      strokeWidth={2.2}
                      style={{ color: "var(--savor-primary)", flexShrink: 0 }}
                    />
                  )}
                </button>
              );
            })
          )}
        </div>
      )}

      {/* 3-scope creator bar (strictly NO book scope creation) */}
      {newMenuOpen && hasApiKey && (
        <div
          style={{
            padding: "8px 14px",
            borderBottom: "1px solid var(--savor-divider)",
            background: "var(--savor-surface-low)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            flexShrink: 0,
          }}
        >
          <div className="m-hint">选择新对话上下文（仅保留精准阅读作用域）：</div>
          <div className="m-scope-pills">
            {canCreateCard && (
              <button
                type="button"
                className="m-preset-chip active"
                onClick={() => startFreshScope("card")}
              >
                单卡深读
              </button>
            )}
            {canCreateSelection && (
              <button
                type="button"
                className="m-preset-chip active"
                onClick={() => startFreshScope("selection")}
              >
                划词问 AI
              </button>
            )}
            <button
              type="button"
              className="m-preset-chip"
              onClick={() => startFreshScope("chapter")}
            >
              当前章伴读
            </button>
          </div>
        </div>
      )}

      {/* Context Pill */}
      <div className={`m-ai-context-bar ${isReadOnlySession ? "readonly" : ""}`}>
        <div className="folio-truncate" style={{ flex: 1 }}>
          <strong>{SCOPE_LABELS[currentScope]}</strong> · {currentContextTitle}
        </div>
        <span style={{ flexShrink: 0, fontSize: 11, fontWeight: 600 }}>
          {isReadOnlySession
            ? "电脑历史 · 只读"
            : activeSession
              ? `本机 · ${activeSession.modelId || aiConfig?.modelId || "AI"}`
              : `本机 · ${aiConfig?.modelId || "待提问"}`}
        </span>
      </div>

      {/* Message List */}
      <div ref={listRef} className="m-ai-messages">
        {displayedMessages.length === 0 && !isStreaming ? (
          <div className="m-empty-state" style={{ padding: "36px 12px" }}>
            <div className="m-empty-icon">
              <Bot size={26} strokeWidth={1.8} />
            </div>
            <div style={{ fontSize: 14.5, fontWeight: 650, color: "var(--savor-ink)" }}>
              {hasApiKey ? "就当前内容向 AI 提问" : "暂无历史对话"}
            </div>
            <div className="m-hint" style={{ maxWidth: 280 }}>
              {hasApiKey
                ? "对话仅保存在手机本地；回复中的原文引用角标可直接点击居中查看原文上下文。"
                : "在设置中配置 OpenAI 兼容或 Gemini 原生 API Key 后即可发起手机端实时提问。"}
            </div>
          </div>
        ) : (
          displayedMessages.map((msg) => (
            <div key={msg.id} className={`m-ai-msg ${msg.role} folio-prose`}>
              {msg.role === "assistant" ? (
                <MarkdownWithCitations
                  body={msg.content}
                  assistantMode
                  assistantSourceIds={msg.sourceIds}
                  onCiteClick={onCiteClick}
                />
              ) : (
                msg.content
              )}
            </div>
          ))
        )}

        {isStreaming && (
          <div className="m-ai-msg assistant folio-prose">
            {streamingText ? (
              <MarkdownWithCitations
                body={streamingText}
                assistantMode
                onCiteClick={onCiteClick}
              />
            ) : (
              <span style={{ color: "var(--savor-ink-3)" }}>正在思考…</span>
            )}
            <span className="m-ai-cursor" aria-hidden="true" />
          </div>
        )}
      </div>

      {/* Bottom Composer or Read-Only Bar */}
      <div className="m-ai-composer">
        {!hasApiKey ? (
          <div className="m-ai-readonly-bar">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Lock size={14} />
              <span>在设置中配置 AI 接口后可发起新提问</span>
            </span>
            <button
              type="button"
              className="m-btn-filled"
              style={{ minHeight: 36, padding: "0 12px", fontSize: 12.5 }}
              onClick={() => {
                onClose();
                onOpenAiSettings();
              }}
            >
              前往设置
            </button>
          </div>
        ) : isReadOnlySession ? (
          <div className="m-ai-readonly-bar">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Lock size={14} />
              <span>电脑同步的历史对话仅支持只读浏览</span>
            </span>
            <button
              type="button"
              className="m-btn-filled"
              style={{ minHeight: 36, padding: "0 12px", fontSize: 12.5 }}
              onClick={() =>
                startFreshScope(
                  canCreateCard ? "card" : canCreateSelection ? "selection" : "chapter",
                )
              }
            >
              新建本机对话
            </button>
          </div>
        ) : (
          <div className="m-ai-input-row">
            <textarea
              className="m-ai-textarea"
              rows={1}
              value={input}
              disabled={isStreaming}
              placeholder={`围绕「${SCOPE_LABELS[currentScope]}」提问…`}
              aria-label="输入 AI 提问内容"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            {isStreaming ? (
              <button
                type="button"
                className="m-btn-danger"
                style={{ minHeight: 44, padding: "0 14px" }}
                aria-label="停止生成"
                onClick={() => void handleStopStream()}
              >
                <Square size={15} fill="currentColor" />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="button"
                className="m-btn-filled"
                style={{ minWidth: 44, minHeight: 44, padding: "0 14px" }}
                disabled={!input.trim()}
                aria-label="发送问题"
                onClick={() => void handleSend()}
              >
                <ArrowUp size={18} strokeWidth={2.2} />
              </button>
            )}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
