import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, ImageOff, Plus, RefreshCw, Send, Square, X } from "lucide-react";
import type {
  AiProvider,
  ChatAttachment,
  ChatMessage,
  ChatScope,
  ChatSession,
} from "@/contracts/domain";
import { getInitialModelsForProvider, reconcileModelSelection } from "@/lib/aiModels";
import { callIpc, isTauriRuntime, subscribeEvent } from "@/lib/tauriClient";
import { getCachedEpubImageUrl, loadEpubImageUrl } from "@/lib/epubFigures";
import { renderKatexHtml, splitTextWithMath } from "@/lib/mathRender";
import {
  defaultPromptForAttachments,
  deriveQuickAskSessionTitle,
  describeAttachmentPreview,
  mergePendingAttachments,
  MAX_PENDING_ATTACHMENTS,
  toChatAttachmentInput,
} from "@/lib/selectionExtract";
import { useAppStore } from "@/stores/appStore";
import {
  notifyToast,
  useFolioBus,
  type PendingChatAttachment,
  type QuickAskRequest,
} from "@/components/folioUiBus";
import {
  PREVIEW_CHAT_MESSAGES,
  PREVIEW_CHAT_SESSIONS,
  PREVIEW_SOURCE_ORDER,
} from "@/components/previewData";
import {
  MarkdownWithCitations,
  renderFormulaNode,
  type SourceOrderMap,
} from "@/modules/summary/citations";
import { CardFigureLightbox, type LightboxImageInfo } from "@/modules/summary/CardFigureTools";

const DEFAULT_AI_PANEL_WIDTH = 392;
const MIN_AI_PANEL_WIDTH = 300;
const MAX_AI_PANEL_WIDTH = 560;

/** Persisted attachment plus an optional instant preview kept only for optimistic bubbles. */
export type DisplayChatAttachment = ChatAttachment & { previewDataUrl?: string };

function renderInlineMathText(text: string, keyPrefix: string): React.ReactNode {
  if (!text.includes("$")) return text;
  const segments = splitTextWithMath(text);
  return segments.map((seg, idx) =>
    seg.type === "text" ? (
      <React.Fragment key={`${keyPrefix}-t${idx}`}>{seg.text}</React.Fragment>
    ) : (
      renderFormulaNode({ latex: seg.latex, displayMode: false }, `${keyPrefix}-m${idx}`)
    ),
  );
}

export function AttachmentImageThumb({
  bookId,
  sessionId,
  attachment,
  className,
  onZoom,
}: {
  bookId: string;
  sessionId?: string | null;
  attachment: Pick<
    DisplayChatAttachment,
    "imageZipPath" | "imageRelativePath" | "imageCaption" | "previewDataUrl"
  >;
  className?: string;
  onZoom?: (info: LightboxImageInfo) => void;
}) {
  const { previewDataUrl, imageZipPath, imageRelativePath, imageCaption } = attachment;
  const [src, setSrc] = useState<string | null | undefined>(() => {
    if (previewDataUrl) return previewDataUrl;
    if (imageZipPath) return getCachedEpubImageUrl(bookId, imageZipPath) ?? undefined;
    return undefined;
  });

  useEffect(() => {
    if (previewDataUrl) {
      setSrc(previewDataUrl);
      return;
    }
    let cancelled = false;
    void (async () => {
      let url: string | null = null;
      if (imageZipPath) {
        url = await loadEpubImageUrl(bookId, imageZipPath);
      }
      if (!url && imageRelativePath && sessionId && isTauriRuntime()) {
        try {
          url = await callIpc("chat_read_attachment_data_url", {
            sessionId,
            relativePath: imageRelativePath,
          });
        } catch {
          url = null;
        }
      }
      if (!cancelled) setSrc(url);
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, sessionId, previewDataUrl, imageZipPath, imageRelativePath]);

  const caption = imageCaption || "原书插图";
  if (src === undefined) {
    return <span className={`att-thumb skeleton ${className ?? ""}`} aria-label="正在加载插图" />;
  }
  if (!src) {
    return (
      <span className={`att-thumb missing ${className ?? ""}`} title={`${caption}（暂不可用）`}>
        <ImageOff size={13} strokeWidth={1.7} />
      </span>
    );
  }
  return (
    <img
      className={`att-thumb ${className ?? ""}`}
      src={src}
      alt={caption}
      title={caption}
      loading="lazy"
      onClick={
        onZoom
          ? (e) => {
              e.stopPropagation();
              onZoom({ src, alt: imageCaption ?? "", zipPath: imageZipPath ?? "" });
            }
          : undefined
      }
    />
  );
}

export function MessageAttachments({
  bookId,
  sessionId,
  attachments,
  onZoom,
}: {
  bookId: string;
  sessionId: string;
  attachments: DisplayChatAttachment[];
  onZoom?: (info: LightboxImageInfo) => void;
}) {
  return (
    <div className="msg-attachments">
      {attachments.map((att, idx) => {
        const key = att.id || `att-${idx}`;
        if (att.kind === "image") {
          return (
            <figure key={key} className="msg-att-image">
              <AttachmentImageThumb
                bookId={bookId}
                sessionId={sessionId}
                attachment={att}
                onZoom={onZoom}
              />
              <figcaption className="folio-truncate" title={att.imageCaption || "原书插图"}>
                {att.imageCaption || "原书插图"}
              </figcaption>
            </figure>
          );
        }
        if (att.kind === "formula") {
          const latex = att.latex || "";
          const html = latex ? renderKatexHtml(latex, Boolean(att.displayMode)) : "";
          return (
            <div key={key} className="msg-att-formula" title={latex}>
              {html ? (
                <span dangerouslySetInnerHTML={{ __html: html }} />
              ) : (
                <code className="folio-math-fallback">{`$${latex}$`}</code>
              )}
            </div>
          );
        }
        const text = att.text || "";
        return (
          <div key={key} className={`msg-att-quote kind-${att.kind}`} title={text}>
            {renderInlineMathText(text, key)}
          </div>
        );
      })}
    </div>
  );
}

function formatSessionOptionLabel(session: ChatSession): string {
  const prefix =
    session.scope === "card"
      ? "笔记："
      : session.scope === "selection"
        ? "划词："
        : session.scope === "chapter"
          ? "章节："
          : "自由：";
  const rawTitle = session.title.trim() || "未命名对话";
  const cleaned = rawTitle.startsWith(prefix) ? rawTitle : `${prefix}${rawTitle}`;
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

export interface AiChatPanelProps {
  bookId: string;
  currentChapterId?: string | null;
  currentChapterTitle?: string | null;
}

export function AiChatPanel({
  bookId,
  currentChapterId = null,
  currentChapterTitle = null,
}: AiChatPanelProps) {
  const activeChatSessionId = useAppStore((s) => s.activeChatSessionId);
  const setAiPanelOpen = useAppStore((s) => s.setAiPanelOpen);
  const openCitationPeek = useAppStore((s) => s.openCitationPeek);

  const chatLaunchRequest = useFolioBus((s) => s.chatLaunchRequest);
  const clearChatLaunch = useFolioBus((s) => s.clearChatLaunch);
  const quickAskRequest = useFolioBus((s) => s.quickAskRequest);
  const clearQuickAsk = useFolioBus((s) => s.clearQuickAsk);
  const setActiveCard = useFolioBus((s) => s.setActiveCard);
  const bumpSummaryVersion = useFolioBus((s) => s.bumpSummaryVersion);
  const aiModelsByProvider = useFolioBus((s) => s.aiModelsByProvider);
  const aiModelsFetchedAt = useFolioBus((s) => s.aiModelsFetchedAt);
  const aiModelsLoading = useFolioBus((s) => s.aiModelsLoading);
  const aiModelsError = useFolioBus((s) => s.aiModelsError);
  const loadAiModels = useFolioBus((s) => s.loadAiModels);

  const tauriRuntime = isTauriRuntime();
  const [panelWidth, setPanelWidth] = useState(DEFAULT_AI_PANEL_WIDTH);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(activeChatSessionId);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [inputText, setInputText] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<PendingChatAttachment[]>([]);
  const [attachmentLightbox, setAttachmentLightbox] = useState<LightboxImageInfo | null>(null);
  const [sourceOrder, setSourceOrder] = useState<SourceOrderMap>(() =>
    tauriRuntime ? {} : (PREVIEW_SOURCE_ORDER[bookId] ?? {}),
  );
  const requestedChatSourceIdsRef = useRef<Set<string>>(new Set());

  const [provider, setProvider] = useState<AiProvider>("antigravity");
  const currentModels = useMemo(
    () => getInitialModelsForProvider(provider, tauriRuntime, aiModelsByProvider[provider]),
    [provider, tauriRuntime, aiModelsByProvider],
  );
  const modelsError = tauriRuntime ? aiModelsError[provider] : null;
  const loadingModels =
    tauriRuntime &&
    (aiModelsLoading[provider] ||
      (currentModels.length === 0 && aiModelsFetchedAt[provider] === 0 && !modelsError));

  const [modelId, setModelId] = useState<string>(() => {
    const initial = getInitialModelsForProvider(
      "antigravity",
      isTauriRuntime(),
      useFolioBus.getState().aiModelsByProvider.antigravity,
    );
    return reconcileModelSelection(initial, "", "").modelId;
  });
  const [effort, setEffort] = useState<string>(() => {
    const initial = getInitialModelsForProvider(
      "antigravity",
      isTauriRuntime(),
      useFolioBus.getState().aiModelsByProvider.antigravity,
    );
    return reconcileModelSelection(initial, "", "").effort;
  });

  const msgsRef = useRef<HTMLDivElement | null>(null);
  const selectedSessionRef = useRef<string | null>(selectedSessionId);
  selectedSessionRef.current = selectedSessionId;
  const lastSyncedSessionIdRef = useRef<string | null>(null);
  const pendingSessionPrefRef = useRef<{
    provider: AiProvider;
    modelId: string;
    effort: string;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sendingRef = useRef(false);

  useEffect(() => {
    requestedChatSourceIdsRef.current.clear();
    setSourceOrder(tauriRuntime ? {} : (PREVIEW_SOURCE_ORDER[bookId] ?? {}));
  }, [bookId, tauriRuntime]);

  useEffect(() => {
    if (!tauriRuntime || messages.length === 0) return;
    const missing: string[] = [];
    for (const msg of messages) {
      if (msg.role !== "assistant" || !msg.sourceIds?.length) continue;
      for (const sid of msg.sourceIds) {
        const trimmed = sid.trim();
        if (trimmed && !sourceOrder[trimmed] && !requestedChatSourceIdsRef.current.has(trimmed)) {
          requestedChatSourceIdsRef.current.add(trimmed);
          missing.push(trimmed);
        }
      }
    }
    if (missing.length === 0) return;
    let cancelled = false;
    void callIpc("book_source_order", { bookId, sourceIds: missing })
      .then((extra) => {
        if (cancelled || Object.keys(extra).length === 0) return;
        setSourceOrder((prev) => ({ ...prev, ...extra }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [bookId, messages, sourceOrder, tauriRuntime]);
  sendingRef.current = sending;
  const sessionsRef = useRef<ChatSession[]>(sessions);
  sessionsRef.current = sessions;
  /** Session id whose messages were already loaded by a quick-ask route (skip effect reload). */
  const skipLoadForSessionRef = useRef<string | null>(null);
  /**
   * Mount race guard: when the panel mounts because a quick-ask / chat-launch request is pending
   * for this book, the initial `loadSessions()` must NOT clobber the routed session with list[0].
   */
  const launchPendingRef = useRef<boolean | null>(null);
  if (launchPendingRef.current === null) {
    const bus = useFolioBus.getState();
    launchPendingRef.current =
      bus.quickAskRequest?.bookId === bookId || bus.chatLaunchRequest?.bookId === bookId;
  }

  const selectSession = useCallback((id: string | null) => {
    // Update the ref synchronously so async callbacks (initial load, stream filter) see it at once
    selectedSessionRef.current = id;
    setSelectedSessionId(id);
  }, []);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  // Sync active card highlight back to SummaryModule
  useEffect(() => {
    setActiveCard(
      bookId,
      activeSession?.scope === "card" && activeSession.cardItemId
        ? { itemId: activeSession.cardItemId, chapterId: activeSession.chapterId ?? null }
        : null,
    );
  }, [bookId, activeSession, setActiveCard]);

  // Load models dynamically via shared cache for current provider
  useEffect(() => {
    void loadAiModels(provider);
  }, [provider, loadAiModels]);

  // Sync provider & model preference when switching to an existing session
  useEffect(() => {
    if (!activeSession) {
      lastSyncedSessionIdRef.current = null;
      return;
    }
    if (lastSyncedSessionIdRef.current === activeSession.id) return;
    lastSyncedSessionIdRef.current = activeSession.id;

    const sessProvider: AiProvider =
      activeSession.provider === "codex" ? "codex" : "antigravity";
    pendingSessionPrefRef.current = {
      provider: sessProvider,
      modelId: activeSession.modelId,
      effort: activeSession.reasoningEffort,
    };
    if (sessProvider !== provider) {
      setProvider(sessProvider);
    } else if (currentModels.length > 0) {
      const reconciled = reconcileModelSelection(
        currentModels,
        activeSession.modelId,
        activeSession.reasoningEffort,
      );
      setModelId(reconciled.modelId);
      setEffort(reconciled.effort);
      pendingSessionPrefRef.current = null;
    }
  }, [activeSession, provider, currentModels]);

  // Reconcile selected model & reasoning effort whenever available models change
  useEffect(() => {
    if (currentModels.length === 0) {
      if (modelId !== "") setModelId("");
      if (effort !== "") setEffort("");
      return;
    }
    const pending =
      pendingSessionPrefRef.current && pendingSessionPrefRef.current.provider === provider
        ? pendingSessionPrefRef.current
        : null;
    const reconciled = reconcileModelSelection(
      currentModels,
      pending ? pending.modelId : modelId,
      pending ? pending.effort : effort,
    );
    if (reconciled.modelId !== modelId) setModelId(reconciled.modelId);
    if (reconciled.effort !== effort) setEffort(reconciled.effort);
    if (pending) {
      pendingSessionPrefRef.current = null;
    }
  }, [currentModels, provider, modelId, effort]);

  const currentModelObj = useMemo(
    () => currentModels.find((m) => m.id === modelId) ?? currentModels[0] ?? null,
    [currentModels, modelId],
  );

  // Load book sessions
  const loadSessions = useCallback(async (): Promise<ChatSession[]> => {
    if (!isTauriRuntime()) {
      const list = PREVIEW_CHAT_SESSIONS.filter((s) => s.bookId === bookId);
      setSessions((prev) => (prev.length > 0 ? prev : list));
      return list;
    }
    try {
      const list = await callIpc("chat_sessions_list", { bookId });
      setSessions(list);
      return list;
    } catch (err) {
      notifyToast(`加载对话列表失败：${String(err)}`);
      return [];
    }
  }, [bookId]);

  useEffect(() => {
    void loadSessions().then((list) => {
      if (launchPendingRef.current) return;
      if (!selectedSessionRef.current && list.length > 0) {
        selectSession(list[0].id);
        setAiPanelOpen(true, list[0].id);
      }
    });
  }, [loadSessions, setAiPanelOpen, selectSession]);

  // Load messages when selected session changes
  const loadMessages = useCallback(async (sessionId: string) => {
    if (!isTauriRuntime()) {
      setMessages(PREVIEW_CHAT_MESSAGES[sessionId] ?? []);
      return;
    }
    try {
      const list = await callIpc("chat_messages_list", { sessionId });
      setMessages(list);
    } catch (err) {
      notifyToast(`加载对话消息失败：${String(err)}`);
    }
  }, []);

  useEffect(() => {
    if (!selectedSessionId) {
      setMessages([]);
      return;
    }
    if (skipLoadForSessionRef.current === selectedSessionId) {
      skipLoadForSessionRef.current = null;
      return;
    }
    void loadMessages(selectedSessionId);
  }, [selectedSessionId, loadMessages]);

  // Auto-scroll message container
  useEffect(() => {
    const el = msgsRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  // Handle chatLaunchRequest (from Summary card "问 AI" or EPUB selection "问 AI")
  useEffect(() => {
    if (!chatLaunchRequest || chatLaunchRequest.bookId !== bookId) return;
    const req = chatLaunchRequest;
    clearChatLaunch();

    const activateOrCreate = async () => {
      const list = await loadSessions();

      if (req.scope === "card" && req.cardItemId) {
        const existing = list.find(
          (s) =>
            s.scope === "card" &&
            s.cardItemId === req.cardItemId &&
            (!req.chapterId || !s.chapterId || s.chapterId === req.chapterId),
        );
        if (existing) {
          selectSession(existing.id);
          setAiPanelOpen(true, existing.id);
          return;
        }
      }

      const targetModel = currentModelObj?.id ?? "";
      const targetEffort = currentModelObj ? effort || currentModelObj.defaultEffort : "";

      if (!isTauriRuntime()) {
        const mockSession: ChatSession = {
          id: `preview-sess-${Date.now()}`,
          bookId,
          scope: req.scope,
          title: req.title,
          chapterId: req.chapterId ?? currentChapterId,
          cardItemId: req.cardItemId ?? null,
          selectionQuote: req.selectionQuote ?? null,
          provider,
          modelId: targetModel,
          reasoningEffort: targetEffort,
          externalSessionId: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 0,
        };
        setSessions((prev) => [mockSession, ...prev]);
        selectSession(mockSession.id);
        setMessages([]);
        setAiPanelOpen(true, mockSession.id);
        return;
      }

      try {
        const created = await callIpc("chat_session_create", {
          bookId,
          scope: req.scope,
          title: req.title,
          chapterId: req.chapterId ?? currentChapterId ?? undefined,
          cardItemId: req.cardItemId,
          selectionQuote: req.selectionQuote,
          provider,
          modelId: targetModel,
          reasoningEffort: targetEffort,
        });
        setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
        selectSession(created.id);
        setMessages([]);
        setAiPanelOpen(true, created.id);
      } catch (err) {
        notifyToast(`创建 AI 会话失败：${String(err)}`);
      }
    };

    void activateOrCreate().finally(() => {
      launchPendingRef.current = false;
    });
  }, [
    chatLaunchRequest,
    bookId,
    clearChatLaunch,
    loadSessions,
    setAiPanelOpen,
    provider,
    modelId,
    effort,
    currentModels,
    currentModelObj,
    currentChapterId,
  ]);

  // Subscribe to streaming folio://chat-delta events
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let mounted = true;
    subscribeEvent("folio://chat-delta", (payload) => {
      if (!mounted) return;
      if (payload.sessionId !== selectedSessionRef.current) return;

      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === payload.messageId);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = {
            ...next[idx],
            content: next[idx].content + payload.delta,
          };
          return next;
        }
        return [
          ...prev,
          {
            id: payload.messageId,
            sessionId: payload.sessionId,
            role: "assistant",
            content: payload.delta,
            sourceIds: [],
            externalSources: [],
            createdAt: new Date().toISOString(),
          },
        ];
      });

      if (payload.done) {
        setStreamingMsgId(null);
        sendingRef.current = false;
        setSending(false);
        void loadMessages(payload.sessionId);
        bumpSummaryVersion(bookId);
      } else {
        setStreamingMsgId(payload.messageId);
      }
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [bookId, loadMessages, bumpSummaryVersion]);

  const handleNewFreeChat = async () => {
    const scope = currentChapterId ? "chapter" : "book";
    const title = currentChapterTitle
      ? `${currentChapterTitle} 上下文`
      : "全书自由问答";
    const targetModel = currentModelObj?.id ?? "";
    const targetEffort = currentModelObj ? effort || currentModelObj.defaultEffort : "";

    if (!isTauriRuntime()) {
      const mockSession: ChatSession = {
        id: `preview-free-${Date.now()}`,
        bookId,
        scope,
        title,
        chapterId: currentChapterId,
        cardItemId: null,
        selectionQuote: null,
        provider,
        modelId: targetModel,
        reasoningEffort: targetEffort,
        externalSessionId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messageCount: 0,
      };
      setSessions((prev) => [mockSession, ...prev]);
      selectSession(mockSession.id);
      setMessages([]);
      notifyToast("已新建自由对话");
      return;
    }

    try {
      const created = await callIpc("chat_session_create", {
        bookId,
        scope,
        title,
        chapterId: currentChapterId ?? undefined,
        provider,
        modelId: targetModel,
        reasoningEffort: targetEffort,
      });
      setSessions((prev) => [created, ...prev]);
      selectSession(created.id);
      setMessages([]);
      setAiPanelOpen(true, created.id);
      notifyToast("已新建自由对话");
    } catch (err) {
      notifyToast(`新建对话失败：${String(err)}`);
    }
  };

  type SendOutcome = "sent" | "aborted" | "failed";

  const buildOptimisticAttachments = (atts: PendingChatAttachment[]): DisplayChatAttachment[] =>
    atts.map((att) => ({
      id: att.localId,
      kind: att.kind,
      text: att.text,
      latex: att.latex,
      displayMode: att.displayMode,
      imageZipPath: att.imageZipPath,
      imageCaption: att.imageCaption,
      sourceOrigin: att.sourceOrigin,
      chapterId: att.chapterId,
      cardItemId: att.cardItemId,
      sourceIds: att.sourceIds,
      previewDataUrl: att.previewDataUrl ?? att.imageDataUrl,
    }));

  /**
   * Shared send path for the composer and quick-ask auto-send: optimistic user bubble (with
   * attachments) + `chat_message_send` + streamed assistant deltas.
   */
  const sendCore = async (
    rawContent: string,
    atts: PendingChatAttachment[],
    sessionOverride?: string | null,
  ): Promise<SendOutcome> => {
    const content = rawContent.trim() || (atts.length > 0 ? defaultPromptForAttachments(atts) : "");
    if (!content || sendingRef.current) return "aborted";

    let sessionId = sessionOverride ?? selectedSessionRef.current;
    let targetModel = currentModelObj?.id ?? "";
    let targetEffort = currentModelObj ? effort || currentModelObj.defaultEffort : "";
    const optimisticAtts = atts.length > 0 ? buildOptimisticAttachments(atts) : undefined;

    if (!isTauriRuntime()) {
      if (!sessionId) {
        const mockSession: ChatSession = {
          id: `preview-free-${Date.now()}`,
          bookId,
          scope: currentChapterId ? "chapter" : "book",
          title: currentChapterTitle || "自由问答",
          chapterId: currentChapterId,
          cardItemId: null,
          selectionQuote: null,
          provider,
          modelId: targetModel,
          reasoningEffort: targetEffort,
          externalSessionId: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 0,
        };
        setSessions((prev) => [mockSession, ...prev]);
        selectSession(mockSession.id);
        sessionId = mockSession.id;
      }
      const userMsg: ChatMessage = {
        id: `preview-u-${Date.now()}`,
        sessionId,
        role: "user",
        content,
        sourceIds: [],
        externalSources: [],
        attachments: optimisticAtts,
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, userMsg]);
      sendingRef.current = true;
      setSending(true);
      const replySessionId = sessionId;
      setTimeout(() => {
        const reply: ChatMessage = {
          id: `preview-a-${Date.now()}`,
          sessionId: replySessionId,
          role: "assistant",
          content:
            "结合本章原文，这一机制的关键在于名义增速必须跑赢名义利率[1]；否则单纯依靠财政紧缩只会推高债务与收入之比[2]。",
          sourceIds: ["src_preview_3", "src_preview_1"],
          externalSources: [],
          createdAt: new Date().toISOString(),
        };
        setMessages((prev) => [...prev, reply]);
        sendingRef.current = false;
        setSending(false);
      }, 280);
      return "sent";
    }

    sendingRef.current = true;
    setSending(true);
    try {
      if (!targetModel) {
        const loaded = await loadAiModels(provider);
        const reconciled = reconcileModelSelection(loaded, modelId, effort);
        if (!reconciled.modelId) {
          sendingRef.current = false;
          setSending(false);
          notifyToast("可用模型列表尚未加载完成，请稍后重试");
          return "aborted";
        }
        targetModel = reconciled.modelId;
        targetEffort = reconciled.effort;
        setModelId(reconciled.modelId);
        setEffort(reconciled.effort);
      }

      if (!sessionId) {
        const created = await callIpc("chat_session_create", {
          bookId,
          scope: currentChapterId ? "chapter" : "book",
          title: currentChapterTitle || "自由问答",
          chapterId: currentChapterId ?? undefined,
          provider,
          modelId: targetModel,
          reasoningEffort: targetEffort,
        });
        setSessions((prev) => [created, ...prev]);
        selectSession(created.id);
        setAiPanelOpen(true, created.id);
        sessionId = created.id;
      }

      const optimisticUser: ChatMessage = {
        id: `local-user-${Date.now()}`,
        sessionId,
        role: "user",
        content,
        sourceIds: [],
        externalSources: [],
        attachments: optimisticAtts,
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, optimisticUser]);

      const assistantMsg = await callIpc("chat_message_send", {
        sessionId,
        content,
        provider,
        modelId: targetModel,
        reasoningEffort: targetEffort,
        ...(atts.length > 0 ? { attachments: atts.map(toChatAttachmentInput) } : {}),
      });

      setMessages((prev) => {
        const exists = prev.some((m) => m.id === assistantMsg.id);
        if (exists) {
          return prev.map((m) => (m.id === assistantMsg.id ? assistantMsg : m));
        }
        return [...prev, assistantMsg];
      });
      setStreamingMsgId(null);
      sendingRef.current = false;
      setSending(false);
      void loadSessions();
      if (atts.length > 0 && selectedSessionRef.current === sessionId) {
        // Swap optimistic attachment previews for persisted attachment records
        void loadMessages(sessionId);
      }
      bumpSummaryVersion(bookId);
      return "sent";
    } catch (err) {
      sendingRef.current = false;
      setSending(false);
      setStreamingMsgId(null);
      notifyToast(`发送失败：${String(err)}`);
      return "failed";
    }
  };

  const handleSendMessage = async () => {
    const content = inputText.trim();
    const atts = pendingAttachments;
    if ((!content && atts.length === 0) || sendingRef.current) return;
    setInputText("");
    setPendingAttachments([]);
    const outcome = await sendCore(content, atts);
    if (outcome === "aborted") {
      setInputText((prev) => prev || content);
      setPendingAttachments((prev) => (prev.length > 0 ? prev : atts));
    }
  };

  // ---- Quick-ask requests from selection pill / formula / figure surfaces ----
  const createSessionRecord = async (opts: {
    scope: ChatScope;
    title: string;
    chapterId?: string | null;
    cardItemId?: string;
    selectionQuote?: string;
  }): Promise<ChatSession | null> => {
    const targetModel = currentModelObj?.id ?? "";
    const targetEffort = currentModelObj ? effort || currentModelObj.defaultEffort : "";
    if (!isTauriRuntime()) {
      const mockSession: ChatSession = {
        id: `preview-qa-${Date.now()}`,
        bookId,
        scope: opts.scope,
        title: opts.title,
        chapterId: opts.chapterId ?? null,
        cardItemId: opts.cardItemId ?? null,
        selectionQuote: opts.selectionQuote ?? null,
        provider,
        modelId: targetModel,
        reasoningEffort: targetEffort,
        externalSessionId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messageCount: 0,
      };
      setSessions((prev) => [mockSession, ...prev]);
      return mockSession;
    }
    try {
      const created = await callIpc("chat_session_create", {
        bookId,
        scope: opts.scope,
        title: opts.title,
        chapterId: opts.chapterId ?? undefined,
        cardItemId: opts.cardItemId,
        selectionQuote: opts.selectionQuote,
        provider,
        modelId: targetModel,
        reasoningEffort: targetEffort,
      });
      setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      return created;
    } catch (err) {
      notifyToast(`创建 AI 会话失败：${String(err)}`);
      return null;
    }
  };

  const routeQuickAskSession = async (req: QuickAskRequest): Promise<string | null> => {
    const list = await loadSessions();
    const known = [...list, ...sessionsRef.current.filter((s) => !list.some((l) => l.id === s.id))];
    const chapterId = req.chapterId ?? currentChapterId ?? undefined;
    const first = req.attachments[0];
    const selectionQuote = first ? describeAttachmentPreview(first, 200) : undefined;

    let target: ChatSession | null = null;
    if (req.targetMode === "new") {
      target = await createSessionRecord({
        scope: "selection",
        title: deriveQuickAskSessionTitle(req.attachments, req.question),
        chapterId,
        cardItemId: req.cardItemId,
        selectionQuote,
      });
    } else if (req.cardItemId) {
      target =
        known.find(
          (s) =>
            s.scope === "card" &&
            s.cardItemId === req.cardItemId &&
            (!req.chapterId || !s.chapterId || s.chapterId === req.chapterId),
        ) ?? null;
      if (!target) {
        target = await createSessionRecord({
          scope: "card",
          title: req.cardTitle || "单卡对话",
          chapterId: req.chapterId,
          cardItemId: req.cardItemId,
        });
      }
    } else {
      const currentId = selectedSessionRef.current;
      target =
        req.preferActiveSession !== false && currentId
          ? (known.find((s) => s.id === currentId) ?? null)
          : null;
      if (!target && chapterId) {
        target =
          known.find((s) => s.scope === "chapter" && s.chapterId === chapterId) ??
          (await createSessionRecord({
            scope: "chapter",
            title: currentChapterTitle ? `${currentChapterTitle} 上下文` : "章节对话",
            chapterId,
          }));
      }
      if (!target) {
        target = await createSessionRecord({
          scope: "selection",
          title: deriveQuickAskSessionTitle(req.attachments, req.question),
          selectionQuote,
        });
      }
    }
    if (!target) return null;

    if (selectedSessionRef.current !== target.id) {
      skipLoadForSessionRef.current = target.id;
      selectSession(target.id);
      await loadMessages(target.id);
    }
    setAiPanelOpen(true, target.id);
    return target.id;
  };

  const mergeIntoPending = (incoming: PendingChatAttachment[]) => {
    setPendingAttachments((prev) => {
      const { list, dropped } = mergePendingAttachments(prev, incoming, MAX_PENDING_ATTACHMENTS);
      if (dropped > 0) {
        notifyToast(`最多同时引用 ${MAX_PENDING_ATTACHMENTS} 项，已忽略 ${dropped} 项`);
      }
      return list;
    });
  };

  const quickAskHandlersRef = useRef({ routeQuickAskSession, sendCore, mergeIntoPending });
  quickAskHandlersRef.current = { routeQuickAskSession, sendCore, mergeIntoPending };

  const handledQuickAskNonceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!quickAskRequest || quickAskRequest.bookId !== bookId) return;
    const req = quickAskRequest;
    clearQuickAsk();
    // StrictMode double-invocation / re-render guard: handle each request exactly once
    if (handledQuickAskNonceRef.current === req.nonce) return;
    handledQuickAskNonceRef.current = req.nonce;
    launchPendingRef.current = true;

    void (async () => {
      const handlers = quickAskHandlersRef.current;
      let sessionId: string | null = null;
      try {
        sessionId = await handlers.routeQuickAskSession(req);
      } finally {
        launchPendingRef.current = false;
      }
      if (!sessionId) return;
      if (!req.autoSend) {
        quickAskHandlersRef.current.mergeIntoPending(req.attachments);
        if (req.question) {
          setInputText((prev) => (prev.trim() ? `${prev}\n${req.question}` : req.question));
        }
        const focus = () => textareaRef.current?.focus();
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(focus);
        else focus();
        return;
      }
      const outcome = await quickAskHandlersRef.current.sendCore(
        req.question,
        req.attachments,
        sessionId,
      );
      if (outcome === "aborted") {
        quickAskHandlersRef.current.mergeIntoPending(req.attachments);
        if (req.question) {
          setInputText((prev) => (prev.trim() ? `${prev}\n${req.question}` : req.question));
        }
        notifyToast("当前正在生成回复，已将本次引用与问题暂存到输入框");
      }
    })();
  }, [quickAskRequest, bookId, clearQuickAsk]);

  const handleCancelTurn = async () => {
    if (!selectedSessionId) return;
    if (isTauriRuntime()) {
      try {
        await callIpc("chat_turn_cancel", { sessionId: selectedSessionId });
      } catch {
        // ignore cancel race
      }
    }
    sendingRef.current = false;
    setSending(false);
    setStreamingMsgId(null);
    notifyToast("已停止生成");
  };

  // Drag left edge to resize drawer width
  const handleResizeStart = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = panelWidth;

    const onMove = (ev: MouseEvent) => {
      const delta = startX - ev.clientX;
      setPanelWidth(Math.max(MIN_AI_PANEL_WIDTH, Math.min(MAX_AI_PANEL_WIDTH, startWidth + delta)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const contextLabel = useMemo(() => {
    if (!activeSession) {
      return currentChapterTitle
        ? `自由问答 · 当前章节：${currentChapterTitle}`
        : "自由问答 · 结合本地原文 FTS5 片段回答";
    }
    if (activeSession.scope === "card") {
      return `已绑定笔记：${activeSession.title} + 所在章节原文索引`;
    }
    if (activeSession.scope === "selection" && activeSession.selectionQuote) {
      return `划词片段：「${activeSession.selectionQuote}」`;
    }
    if (activeSession.scope === "chapter") {
      return `章节问答 · ${activeSession.title}`;
    }
    return `全书自由问答 · ${activeSession.title}`;
  }, [activeSession, currentChapterTitle]);

  return (
    <aside
      className="ai-panel"
      style={{ width: panelWidth }}
      aria-label="统一 AI 对话面板"
    >
      <div
        className="ai-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整对话栏宽度"
        onMouseDown={handleResizeStart}
      />
      <div className="ai-panel-inner">
        {/* Header: session dropdown + new chat + close */}
        <div className="ai-head">
          <select
            className="session-select"
            aria-label="切换历史对话"
            value={selectedSessionId ?? ""}
            onChange={(e) => {
              const id = e.target.value || null;
              selectSession(id);
              setAiPanelOpen(true, id);
            }}
          >
            {sessions.length === 0 ? (
              <option value="">新对话（直接输入即可开始）</option>
            ) : (
              sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {formatSessionOptionLabel(s)}
                </option>
              ))
            )}
          </select>

          <button
            type="button"
            className="icon-btn"
            title="新建自由对话"
            aria-label="新建自由对话"
            onClick={() => void handleNewFreeChat()}
          >
            <Plus size={15} />
          </button>

          <button
            type="button"
            className="icon-btn"
            title="关闭面板 (Esc)"
            aria-label="关闭 AI 对话面板"
            onClick={() => {
              setAiPanelOpen(false);
              setActiveCard(bookId, null);
            }}
          >
            <X size={15} />
          </button>
        </div>

        {/* Context Binding Pill */}
        <div className="ai-context-pill" title={contextLabel}>
          <span className="folio-truncate">{contextLabel}</span>
        </div>

        {/* Messages */}
        <div ref={msgsRef} className="ai-msgs">
          {messages.length === 0 ? (
            <div
              style={{
                margin: "auto 12px",
                textAlign: "center",
                fontSize: 12,
                color: "var(--savor-ink-3)",
                lineHeight: 1.65,
              }}
            >
              {activeSession?.scope === "card"
                ? "已携带该条原子笔记与所在章节原文索引，直接追问细节、举例或反例。"
                : activeSession?.scope === "selection"
                  ? "已携带选中原句，直接提问即可展开解读。"
                  : "可围绕当前章节或全书提问，回复中的角标支持一键定位原文抽屉。"}
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`msg ${msg.role} folio-prose`}
              >
                {msg.role === "assistant" ? (
                  <>
                    <MarkdownWithCitations
                      body={msg.content || (streamingMsgId === msg.id ? "…" : "")}
                      assistantSourceIds={msg.sourceIds}
                      sourceOrder={sourceOrder}
                      onCiteClick={(sourceId, sourceIds) => openCitationPeek(bookId, sourceId, sourceIds)}
                    />
                    {msg.externalSources && msg.externalSources.length > 0 && (
                      <div
                        style={{
                          marginTop: 6,
                          paddingTop: 5,
                          borderTop: "1px solid var(--savor-divider)",
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 6,
                        }}
                      >
                        {msg.externalSources.map((src, i) => (
                          <a
                            key={`${msg.id}-ext-${i}`}
                            href={src.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{
                              fontSize: 10.5,
                              color: "var(--savor-primary)",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 3,
                              textDecoration: "none",
                            }}
                          >
                            <ExternalLink size={10} />
                            <span>{src.title || src.url}</span>
                          </a>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {msg.attachments && msg.attachments.length > 0 && (
                      <MessageAttachments
                        bookId={bookId}
                        sessionId={msg.sessionId}
                        attachments={msg.attachments as DisplayChatAttachment[]}
                        onZoom={setAttachmentLightbox}
                      />
                    )}
                    {msg.content}
                  </>
                )}
              </div>
            ))
          )}
          {sending && !streamingMsgId && (
            <div className="msg assistant" style={{ color: "var(--savor-ink-3)" }}>
              正在思考…
            </div>
          )}
        </div>

        {/* Composer + Dual Provider / Model / Effort Selector */}
        <div className="ai-composer">
          {pendingAttachments.length > 0 && (
            <div className="ai-pending-attachments" role="list" aria-label="待发送的引用">
              {pendingAttachments.map((att) => {
                const preview = describeAttachmentPreview(att, 26);
                const formulaHtml =
                  att.kind === "formula" && att.latex ? renderKatexHtml(att.latex, false) : "";
                return (
                  <div
                    key={att.localId}
                    role="listitem"
                    className={`ai-pending-chip kind-${att.kind}`}
                    title={att.kind === "formula" ? att.latex : att.kind === "image" ? att.imageCaption || "原书插图" : att.text}
                  >
                    {att.kind === "image" ? (
                      <>
                        <AttachmentImageThumb
                          bookId={bookId}
                          attachment={att}
                          className="pending"
                        />
                        <span className="ai-pending-label folio-truncate">{preview}</span>
                      </>
                    ) : att.kind === "formula" ? (
                      formulaHtml ? (
                        <span
                          className="ai-pending-formula"
                          dangerouslySetInnerHTML={{ __html: formulaHtml }}
                        />
                      ) : (
                        <code className="ai-pending-label">{`$${preview}$`}</code>
                      )
                    ) : (
                      <span className="ai-pending-label quote folio-truncate">{preview}</span>
                    )}
                    <button
                      type="button"
                      className="ai-pending-remove"
                      aria-label="移除该引用"
                      title="移除该引用"
                      onClick={() =>
                        setPendingAttachments((prev) =>
                          prev.filter((p) => p.localId !== att.localId),
                        )
                      }
                    >
                      <X size={11} strokeWidth={2.2} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="ai-input-row">
            <textarea
              ref={textareaRef}
              className="ai-textarea"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder={
                pendingAttachments.length > 0
                  ? "围绕引用内容提问，留空直接发送将使用默认问题…"
                  : activeSession?.scope === "card"
                    ? "围绕当前笔记继续追问…"
                    : "输入问题，Enter 发送，Shift+Enter 换行…"
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSendMessage();
                }
              }}
            />
            {sending ? (
              <button
                type="button"
                className="btn-tonal surface"
                style={{ height: 36, padding: "0 11px", color: "var(--folio-danger)" }}
                onClick={() => void handleCancelTurn()}
              >
                <Square size={12} fill="currentColor" />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn-filled"
                style={{ height: 36, padding: "0 11px" }}
                disabled={!inputText.trim() && pendingAttachments.length === 0}
                onClick={() => void handleSendMessage()}
              >
                <Send size={13} />
                <span>发送</span>
              </button>
            )}
          </div>

          <div className="ai-footer-bar">
            <div className="seg-pill" role="radiogroup" aria-label="AI 引擎">
              <button
                type="button"
                className={provider === "antigravity" ? "active" : ""}
                onClick={() => {
                  pendingSessionPrefRef.current = null;
                  setProvider("antigravity");
                }}
              >
                Antigravity
              </button>
              <button
                type="button"
                className={provider === "codex" ? "active" : ""}
                onClick={() => {
                  pendingSessionPrefRef.current = null;
                  setProvider("codex");
                }}
              >
                Codex
              </button>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
              <select
                className="mini-select"
                aria-label="选择模型"
                disabled={loadingModels && currentModels.length === 0}
                value={currentModelObj?.id ?? ""}
                onChange={(e) => {
                  pendingSessionPrefRef.current = null;
                  const reconciled = reconcileModelSelection(
                    currentModels,
                    e.target.value,
                    effort,
                  );
                  setModelId(reconciled.modelId);
                  setEffort(reconciled.effort);
                }}
              >
                {currentModels.length === 0 ? (
                  <option value="">
                    {loadingModels ? "加载模型中…" : "暂无可用模型"}
                  </option>
                ) : (
                  currentModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                    </option>
                  ))
                )}
              </select>

              {currentModels.length === 0 && !loadingModels && modelsError && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 24, height: 24 }}
                  title="重新加载模型列表"
                  aria-label="重新加载模型列表"
                  onClick={() => void loadAiModels(provider, { forceRefresh: true })}
                >
                  <RefreshCw size={12} />
                </button>
              )}

              {currentModelObj && currentModelObj.supportedEfforts.length > 0 && (
                <select
                  className="mini-select"
                  aria-label="推理强度"
                  value={effort}
                  onChange={(e) => {
                    pendingSessionPrefRef.current = null;
                    setEffort(e.target.value);
                  }}
                  style={{ maxWidth: 74 }}
                >
                  {currentModelObj.supportedEfforts.map((eff) => (
                    <option key={eff} value={eff}>
                      {eff}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
        </div>
      </div>
      {attachmentLightbox && (
        <CardFigureLightbox
          image={attachmentLightbox}
          onClose={() => setAttachmentLightbox(null)}
        />
      )}
    </aside>
  );
}
