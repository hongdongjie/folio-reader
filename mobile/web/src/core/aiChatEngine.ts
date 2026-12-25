/**
 * Folio Mobile — Offline-Context AI Chat Engine
 *
 * Implements Spec Section 2.7:
 * - Strictly 3 new scopes (`card` | `selection` | `chapter`), no full-book (`book`) creation
 * - Read-only viewing of desktop-synced history (including desktop `book` scope sessions)
 * - Strict context character limits to keep mobile token usage predictable
 * - System prompt enforcing `[说明](#book-source-<sourceId>)` citations + `parseAiSourceCitations`
 * - Streaming lifecycle (`ai-stream-delta` / `ai-stream-done` / `ai-stream-error` / cancel)
 * - Local-only IndexedDB persistence (NEVER synced back to desktop)
 * - Automatic read-only downgrade when `!hasApiKey`
 */

import type {
  CreateMobileAiSessionInput,
  DesktopChatSessionSnapshot,
  MobileAiMessage,
  MobileAiSession,
  MobileAiWireMessage,
  MobileSnapshotChapter,
  MobileSnapshotItem,
  MobileSnapshotSource,
  MobileSnapshotV1,
  SendMobileAiMessageCallbacks,
} from "../../../shared/contracts";
import { createEventId } from "../../../shared/protocol";
import type { MobileStorage } from "./db";
import type { NativeBridgeClient } from "./nativeBridge";

export const MAX_AI_CONTEXT_CHARS = 8_000;
export const MAX_AI_EXCERPT_CHARS = 3_000;
export const MAX_AI_HISTORY_MESSAGES = 16;

const ALLOWED_NEW_SCOPES = new Set<string>(["card", "selection", "chapter"]);
const AI_SOURCE_CITATION_RE = /\[([^\]]+)\]\(#book-source-([a-zA-Z0-9_.:-]+)\)/g;

// =============================================================================
// 1. AI Source Citation Parser (`[说明](#book-source-<sourceId>)`)
// =============================================================================

export interface ParsedAiSourceCitation {
  label: string;
  sourceId: string;
  raw: string;
  start: number;
  end: number;
  index: number;
}

export type ParsedAiCitationSegment =
  | { type: "text"; text: string }
  | { type: "citation"; label: string; sourceId: string; index: number };

export interface ParsedAiCitationResult {
  citations: ParsedAiSourceCitation[];
  sourceIds: string[];
  segments: ParsedAiCitationSegment[];
}

export function parseAiSourceCitations(
  markdown: string,
  validSourceIds?: ReadonlySet<string> | ReadonlyArray<string>,
): ParsedAiCitationResult {
  const validSet = validSourceIds
    ? validSourceIds instanceof Set
      ? validSourceIds
      : new Set(validSourceIds)
    : null;

  const citations: ParsedAiSourceCitation[] = [];
  const sourceIds: string[] = [];
  const indexBySourceId = new Map<string, number>();
  const segments: ParsedAiCitationSegment[] = [];

  let cursor = 0;
  AI_SOURCE_CITATION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = AI_SOURCE_CITATION_RE.exec(markdown)) !== null) {
    const raw = match[0];
    const label = match[1].trim();
    const sourceId = match[2].trim();
    const start = match.index;
    const end = start + raw.length;

    if (validSet && !validSet.has(sourceId)) {
      if (start > cursor) {
        segments.push({ type: "text", text: markdown.slice(cursor, start) });
      }
      segments.push({ type: "text", text: label });
      cursor = end;
      continue;
    }

    if (start > cursor) {
      segments.push({ type: "text", text: markdown.slice(cursor, start) });
    }

    let badgeIndex = indexBySourceId.get(sourceId);
    if (badgeIndex === undefined) {
      badgeIndex = sourceIds.length + 1;
      indexBySourceId.set(sourceId, badgeIndex);
      sourceIds.push(sourceId);
    }

    citations.push({ label, sourceId, raw, start, end, index: badgeIndex });
    segments.push({ type: "citation", label, sourceId, index: badgeIndex });
    cursor = end;
  }

  if (cursor < markdown.length) {
    segments.push({ type: "text", text: markdown.slice(cursor) });
  }

  return { citations, sourceIds, segments };
}

// =============================================================================
// 2. Offline Scope Context & System Prompt Builder
// =============================================================================

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 20) return chars.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - 12).join("")}\n…（内容已截断）`;
}

function findCardInSnapshot(
  snapshot: MobileSnapshotV1 | null,
  cardItemId: string | null,
  chapterId: string | null,
): { chapter: MobileSnapshotChapter; item: MobileSnapshotItem } | null {
  if (!snapshot || !cardItemId) return null;
  if (chapterId) {
    const ch = snapshot.chapters.find((c) => c.id === chapterId);
    const item = ch?.items.find((i) => i.id === cardItemId);
    if (ch && item) return { chapter: ch, item };
  }
  for (const ch of snapshot.chapters) {
    const item = ch.items.find((i) => i.id === cardItemId);
    if (item) return { chapter: ch, item };
  }
  return null;
}

function formatSourceBlockLine(src: MobileSnapshotSource): string {
  return `- [sourceId: ${src.id}] ${src.textQuote.trim()}`;
}

export interface BuiltAiContext {
  systemPrompt: string;
  contextBody: string;
  injectedSourceIds: string[];
}

export function buildMobileAiSystemPrompt(params: {
  bookTitle: string;
  session: MobileAiSession;
  snapshot: MobileSnapshotV1 | null;
  contextExcerpt?: string;
  maxContextChars?: number;
}): BuiltAiContext {
  const maxChars = params.maxContextChars ?? MAX_AI_CONTEXT_CHARS;
  const { bookTitle, session, snapshot } = params;
  const sourceById = new Map<string, MobileSnapshotSource>(
    (snapshot?.sources ?? []).map((s) => [s.id, s]),
  );
  const injectedSourceIds: string[] = [];
  const addSource = (src: MobileSnapshotSource | undefined, lines: string[]): void => {
    if (!src) return;
    if (!injectedSourceIds.includes(src.id)) {
      injectedSourceIds.push(src.id);
    }
    lines.push(formatSourceBlockLine(src));
  };

  const contextLines: string[] = [`《${bookTitle}》`];

  if (session.scope === "card") {
    const found = findCardInSnapshot(snapshot, session.cardItemId, session.chapterId);
    if (found) {
      contextLines.push(`【对话作用域：单卡深读】`);
      contextLines.push(`所属章节：${found.chapter.title}`);
      contextLines.push(`卡片标题：${found.item.title}`);
      if (found.item.topicLabel) {
        contextLines.push(`主题标签：${found.item.topicLabel}`);
      }
      contextLines.push(`卡片正文：\n${found.item.body}`);
      if (found.item.sourceIds.length > 0) {
        contextLines.push(`引用原文片段：`);
        for (const sid of found.item.sourceIds) {
          addSource(sourceById.get(sid), contextLines);
        }
      }
    } else {
      contextLines.push(`【对话作用域：单卡深读】`);
      contextLines.push(`卡片标题：${session.title}`);
    }
  } else if (session.scope === "selection") {
    contextLines.push(`【对话作用域：原文划词提问】`);
    if (session.selectionQuote) {
      contextLines.push(`选中原句：\n「${truncateChars(session.selectionQuote.trim(), 1200)}」`);
    }
    const trimmedExcerpt = params.contextExcerpt?.trim();
    if (trimmedExcerpt) {
      contextLines.push(
        `上下文相邻段落：\n${truncateChars(trimmedExcerpt, MAX_AI_EXCERPT_CHARS)}`,
      );
    }
    if (snapshot && snapshot.sources.length > 0) {
      const needle = (session.selectionQuote ?? "").trim().slice(0, 24);
      const matchedSources = snapshot.sources.filter(
        (s) =>
          (needle && s.textQuote.includes(needle)) ||
          (session.chapterId &&
            snapshot.directory?.some(
              (d) => d.id === session.chapterId && d.chapterIndex === s.chapterIndex,
            )),
      );
      const picked = matchedSources.slice(0, 8);
      if (picked.length > 0) {
        contextLines.push(`可引用的原文索引片段：`);
        for (const src of picked) {
          addSource(src, contextLines);
        }
      }
    }
  } else if (session.scope === "chapter") {
    contextLines.push(`【对话作用域：当前章伴读】`);
    const chapter = session.chapterId
      ? snapshot?.chapters.find((c) => c.id === session.chapterId) ?? null
      : null;

    if (chapter && chapter.items.length > 0) {
      contextLines.push(`当前章节：${chapter.title}`);
      contextLines.push(`本章总结卡片：`);
      const usedSourceIds = new Set<string>();
      for (const item of chapter.items) {
        contextLines.push(`- ${item.title}：${item.body}`);
        for (const sid of item.sourceIds) usedSourceIds.add(sid);
      }
      if (usedSourceIds.size > 0) {
        contextLines.push(`本章关联原文片段：`);
        for (const sid of usedSourceIds) {
          addSource(sourceById.get(sid), contextLines);
        }
      }
    } else {
      const dirEntry = session.chapterId
        ? snapshot?.directory?.find((d) => d.id === session.chapterId)
        : undefined;
      if (dirEntry) {
        contextLines.push(`当前章节：${dirEntry.title}`);
      }
      const trimmedExcerpt = params.contextExcerpt?.trim();
      if (trimmedExcerpt) {
        contextLines.push(`本章正文节选：\n${truncateChars(trimmedExcerpt, maxChars - 600)}`);
      }
      if (snapshot && dirEntry) {
        const chapterSources = snapshot.sources
          .filter((s) => s.chapterIndex === dirEntry.chapterIndex)
          .slice(0, 16);
        if (chapterSources.length > 0) {
          contextLines.push(`本章原文索引片段：`);
          for (const src of chapterSources) {
            addSource(src, contextLines);
          }
        }
      }
    }
  }

  const contextBody = truncateChars(contextLines.join("\n"), maxChars);

  const systemPrompt = [
    "你是 Folio 伴读助手。请基于下面提供的本书离线上下文，用简洁、准确的中文回答读者的问题。",
    "要求：",
    "1. 回答紧扣提供的卡片与原文，不编造书中未出现的内容。",
    "2. 当你引用下方带有 `[sourceId: <id>]` 的原文片段时，请使用 Markdown 链接 `[说明](#book-source-<sourceId>)` 标注出处（例如 `[见原文](#book-source-src_ch1_1)`），禁止杜撰不存在的 sourceId。",
    "3. 回答条理清晰，直接切入重点。",
    "",
    "--- 以下为本书离线上下文 ---",
    contextBody,
  ].join("\n");

  return { systemPrompt, contextBody, injectedSourceIds };
}

// =============================================================================
// 3. Desktop History Adapter & Mobile AI Chat Engine
// =============================================================================

function mapDesktopSessionToMobile(
  bookHash: string,
  sess: DesktopChatSessionSnapshot,
): MobileAiSession {
  return {
    id: sess.id,
    bookHash,
    origin: "desktop",
    readOnly: true,
    scope: sess.scope,
    title: sess.title,
    chapterId: sess.chapterId,
    cardItemId: sess.cardItemId,
    selectionQuote: sess.selectionQuote,
    provider: sess.provider,
    modelId: sess.modelId,
    createdAt: sess.createdAt,
    updatedAt: sess.updatedAt,
    messages: sess.messages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      sourceIds: [...m.sourceIds],
      externalSources: m.externalSources.map((e) => ({ ...e })),
      createdAt: m.createdAt,
    })),
  };
}

export interface MobileAiChatEngineOptions {
  storage: MobileStorage;
  bridge: NativeBridgeClient;
  now?: () => number;
}

export interface MobileAiChatEngine {
  listChatSessions(bookHash: string): Promise<MobileAiSession[]>;
  createChatSession(input: CreateMobileAiSessionInput): Promise<MobileAiSession>;
  sendChatMessage(
    sessionId: string,
    content: string,
    callbacks?: SendMobileAiMessageCallbacks,
    extraContext?: { contextExcerpt?: string },
  ): Promise<{ streamId: string; cancel: () => Promise<void> }>;
  cancelChatStream(streamId: string): Promise<void>;
  dispose(): void;
}

interface ActiveStreamRecord {
  streamId: string;
  sessionId: string;
  cleanup: () => void;
  finishCancelled: () => Promise<void>;
}

export function createMobileAiChatEngine(options: MobileAiChatEngineOptions): MobileAiChatEngine {
  const { storage, bridge } = options;
  const nowFn = options.now ?? (() => Date.now());

  const activeStreams = new Map<string, ActiveStreamRecord>();
  const contextExcerptBySession = new Map<string, string>();

  const cancelChatStream = async (streamId: string): Promise<void> => {
    const active = activeStreams.get(streamId);
    if (active) {
      await active.finishCancelled();
    }
    try {
      await bridge.call("aiStreamCancel", { streamId });
    } catch {
      // Best-effort native cancellation.
    }
  };

  return {
    async listChatSessions(bookHash: string): Promise<MobileAiSession[]> {
      const [bundle, localSessions] = await Promise.all([
        storage.getBookBundle(bookHash),
        storage.listLocalChatSessions(bookHash),
      ]);

      const desktopSessions = (bundle?.desktopChats?.sessions ?? []).map((s) =>
        mapDesktopSessionToMobile(bookHash, s),
      );
      const mobileSessions: MobileAiSession[] = localSessions.map((s) => ({
        ...s,
        origin: "mobile",
        readOnly: false,
      }));

      const combined = [...mobileSessions, ...desktopSessions];
      combined.sort((a, b) => {
        const ta = Date.parse(a.updatedAt) || 0;
        const tb = Date.parse(b.updatedAt) || 0;
        return tb - ta || b.updatedAt.localeCompare(a.updatedAt);
      });
      return combined;
    },

    async createChatSession(input: CreateMobileAiSessionInput): Promise<MobileAiSession> {
      if (!ALLOWED_NEW_SCOPES.has(input.scope)) {
        throw new Error("手机端仅支持单卡、划词和当前章对话，不支持新建全书对话。");
      }

      const aiConfig = await bridge.call("aiGetConfig", {});
      const nowIso = new Date(nowFn()).toISOString();
      const session: MobileAiSession = {
        id: createEventId("mchat"),
        bookHash: input.bookHash,
        origin: "mobile",
        readOnly: false,
        scope: input.scope,
        title: input.title.trim() || "新对话",
        chapterId: input.chapterId ?? null,
        cardItemId: input.cardItemId ?? null,
        selectionQuote: input.selectionQuote ?? null,
        provider: aiConfig.provider,
        modelId: aiConfig.modelId,
        createdAt: nowIso,
        updatedAt: nowIso,
        messages: [],
      };

      if (input.contextExcerpt?.trim()) {
        contextExcerptBySession.set(session.id, input.contextExcerpt.trim());
      }

      await storage.putLocalChatSession(session);
      return session;
    },

    async sendChatMessage(
      sessionId: string,
      content: string,
      callbacks?: SendMobileAiMessageCallbacks,
      extraContext?: { contextExcerpt?: string },
    ): Promise<{ streamId: string; cancel: () => Promise<void> }> {
      const trimmedContent = content.trim();
      if (!trimmedContent) {
        throw new Error("请输入提问内容。");
      }

      const localSession = await storage.getLocalChatSession(sessionId);
      if (!localSession) {
        // Check whether the user tried to send into a desktop read-only session.
        const bundles = await storage.listBookBundles();
        const isDesktop = bundles.some((b) =>
          b.desktopChats?.sessions.some((s) => s.id === sessionId),
        );
        if (isDesktop) {
          throw new Error("电脑同步的历史对话为只读模式，请新建本机对话继续提问。");
        }
        throw new Error("未找到目标对话会话。");
      }

      if (localSession.readOnly || localSession.origin === "desktop") {
        throw new Error("电脑同步的历史对话为只读模式，请新建本机对话继续提问。");
      }

      const aiConfig = await bridge.call("aiGetConfig", {});
      if (!aiConfig.hasApiKey) {
        throw new Error("尚未配置 AI 接口 API Key，当前为只读模式，请在设置中配置后再发起新提问。");
      }

      const bundle = await storage.getBookBundle(localSession.bookHash);
      const bookTitle = bundle?.entry.title ?? bundle?.snapshot?.book.title ?? "当前书籍";
      const excerpt = extraContext?.contextExcerpt?.trim() || contextExcerptBySession.get(sessionId);
      if (extraContext?.contextExcerpt?.trim()) {
        contextExcerptBySession.set(sessionId, extraContext.contextExcerpt.trim());
      }

      const { systemPrompt } = buildMobileAiSystemPrompt({
        bookTitle,
        session: localSession,
        snapshot: bundle?.snapshot ?? null,
        contextExcerpt: excerpt,
      });

      const userMsg: MobileAiMessage = {
        id: createEventId("msg"),
        role: "user",
        content: trimmedContent,
        sourceIds: [],
        externalSources: [],
        createdAt: new Date(nowFn()).toISOString(),
      };

      const historyMessages: MobileAiWireMessage[] = [...localSession.messages, userMsg]
        .filter((m) => !m.streaming && m.content.trim().length > 0)
        .slice(-MAX_AI_HISTORY_MESSAGES)
        .map((m) => ({ role: m.role, content: m.content }));

      localSession.messages = [...localSession.messages, userMsg];
      localSession.provider = aiConfig.provider;
      localSession.modelId = aiConfig.modelId;
      localSession.updatedAt = userMsg.createdAt;
      await storage.putLocalChatSession(localSession);

      const streamId = createEventId("stream");
      const assistantMsgId = createEventId("msg");
      const assistantCreatedAt = new Date(nowFn()).toISOString();
      const validSourceSet = bundle?.snapshot
        ? new Set(bundle.snapshot.sources.map((s) => s.id))
        : undefined;

      let fullText = "";
      let settled = false;

      const persistAssistantText = async (text: string): Promise<{
        msg: MobileAiMessage;
        session: MobileAiSession;
      }> => {
        const parsed = parseAiSourceCitations(text, validSourceSet);
        const msg: MobileAiMessage = {
          id: assistantMsgId,
          role: "assistant",
          content: text,
          sourceIds: parsed.sourceIds,
          externalSources: [],
          createdAt: assistantCreatedAt,
          streaming: false,
        };
        const latest = (await storage.getLocalChatSession(sessionId)) ?? localSession;
        const nextMessages = [...latest.messages.filter((m) => m.id !== assistantMsgId), msg];
        const updatedSession: MobileAiSession = {
          ...latest,
          messages: nextMessages,
          updatedAt: new Date(nowFn()).toISOString(),
        };
        await storage.putLocalChatSession(updatedSession);
        return { msg, session: updatedSession };
      };

      const unsubDelta = bridge.subscribe("ai-stream-delta", (payload) => {
        if (settled || payload.streamId !== streamId) return;
        fullText += payload.delta;
        callbacks?.onDelta?.(payload.delta, fullText);
      });

      const unsubDone = bridge.subscribe("ai-stream-done", (payload) => {
        if (settled || payload.streamId !== streamId) return;
        settled = true;
        cleanup();
        void persistAssistantText(fullText)
          .then(({ msg, session }) => {
            callbacks?.onDone?.(msg, session);
          })
          .catch((err) => {
            callbacks?.onError?.(err instanceof Error ? err.message : String(err), false);
          });
      });

      const unsubError = bridge.subscribe("ai-stream-error", (payload) => {
        if (settled || payload.streamId !== streamId) return;
        settled = true;
        cleanup();
        const finalize = fullText.trim()
          ? persistAssistantText(fullText).catch(() => {})
          : Promise.resolve();
        void finalize.finally(() => {
          callbacks?.onError?.(payload.error, payload.cancelled);
        });
      });

      const cleanup = (): void => {
        unsubDelta();
        unsubDone();
        unsubError();
        activeStreams.delete(streamId);
      };

      const finishCancelled = async (): Promise<void> => {
        if (settled) return;
        settled = true;
        cleanup();
        if (fullText.trim()) {
          await persistAssistantText(fullText).catch(() => {});
        }
        callbacks?.onError?.("已停止生成", true);
      };

      activeStreams.set(streamId, {
        streamId,
        sessionId,
        cleanup,
        finishCancelled,
      });

      try {
        await bridge.call("aiStreamStart", {
          streamId,
          systemPrompt,
          messages: historyMessages,
          maxTokens: 2048,
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          const msg = err instanceof Error ? err.message : String(err);
          callbacks?.onError?.(msg, false);
        }
        throw err;
      }

      return {
        streamId,
        cancel: () => cancelChatStream(streamId),
      };
    },

    cancelChatStream,

    dispose(): void {
      for (const active of Array.from(activeStreams.values())) {
        active.cleanup();
      }
      activeStreams.clear();
      contextExcerptBySession.clear();
    },
  };
}
