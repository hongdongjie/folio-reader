import { describe, expect, it } from "vitest";
import type { MobileAiMessage, MobileAiSession, MobileSnapshotV1 } from "../../../shared/contracts";
import {
  MAX_AI_CONTEXT_CHARS,
  buildMobileAiSystemPrompt,
  parseAiSourceCitations,
} from "./aiChatEngine";
import { createMockMobileCoreService } from "./index";

const BOOK_HASH = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

const SAMPLE_SNAPSHOT: MobileSnapshotV1 = {
  version: 1,
  book: { key: "bk-1", hash: BOOK_HASH, title: "思考，快与慢", format: "EPUB" },
  directory: [
    { id: "ch1", title: "第一章 书中的两个主角", chapterIndex: 0 },
    { id: "ch2", title: "第二章 未总结章节", chapterIndex: 1 },
  ],
  chapters: [
    {
      id: "ch1",
      title: "第一章 书中的两个主角",
      items: [
        {
          id: "card-1",
          title: "双系统认知分工",
          body: "系统一快速自动，系统二缓慢费力。",
          level: 5,
          topicLabel: "系统一与系统二",
          sourceIds: ["src_ch1_1", "src_ch1_2"],
        },
      ],
    },
  ],
  sources: [
    {
      id: "src_ch1_1",
      bookHash: BOOK_HASH,
      spineHref: "ch1.xhtml",
      chapterIndex: 0,
      chapterTitle: "第一章 书中的两个主角",
      blockIndex: 0,
      sentenceIndex: 0,
      occurrence: 0,
      xpath: "/html/body/p[1]",
      textQuote: "系统一的运行是无意识且快速的。",
    },
    {
      id: "src_ch1_2",
      bookHash: BOOK_HASH,
      spineHref: "ch1.xhtml",
      chapterIndex: 0,
      chapterTitle: "第一章 书中的两个主角",
      blockIndex: 1,
      sentenceIndex: 0,
      occurrence: 0,
      xpath: "/html/body/p[2]",
      textQuote: "系统二将注意力转移到需要费脑力的大脑活动上来。",
    },
  ],
};

describe("AI Citation Parser (`parseAiSourceCitations`)", () => {
  it("parses [说明](#book-source-<id>) links into segments and deduplicated sourceIds", () => {
    const md =
      "系统一自动运行 [见原文](#book-source-src_ch1_1)，而系统二需要专注 [详细出处](#book-source-src_ch1_2)，再次提到 [同处](#book-source-src_ch1_1)。";
    const parsed = parseAiSourceCitations(md);

    expect(parsed.sourceIds).toEqual(["src_ch1_1", "src_ch1_2"]);
    expect(parsed.citations).toHaveLength(3);
    expect(parsed.citations[0]).toMatchObject({ label: "见原文", sourceId: "src_ch1_1", index: 1 });
    expect(parsed.citations[1]).toMatchObject({ label: "详细出处", sourceId: "src_ch1_2", index: 2 });
    expect(parsed.citations[2]).toMatchObject({ label: "同处", sourceId: "src_ch1_1", index: 1 });

    // Filters unknown sourceId when validSourceIds set is provided
    const filtered = parseAiSourceCitations(
      "有效 [引用](#book-source-src_ch1_1) 与伪造 [幻觉](#book-source-fake_999)。",
      new Set(["src_ch1_1"]),
    );
    expect(filtered.sourceIds).toEqual(["src_ch1_1"]);
    expect(filtered.citations).toHaveLength(1);
    expect(filtered.segments.some((s) => s.type === "text" && s.text === "幻觉")).toBe(true);
  });
});

describe("AI Offline Context Builders (3 Scopes + Character Cap)", () => {
  const baseSession = (scope: "card" | "selection" | "chapter"): MobileAiSession => ({
    id: "sess-1",
    bookHash: BOOK_HASH,
    origin: "mobile",
    readOnly: false,
    scope,
    title: "测试会话",
    chapterId: "ch1",
    cardItemId: scope === "card" ? "card-1" : null,
    selectionQuote: scope === "selection" ? "系统一的运行是无意识且快速的。" : null,
    provider: "openai",
    modelId: "gpt-4o-mini",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    messages: [],
  });

  it("builds card, selection, and chapter contexts with #book-source- instruction and strict char cap", () => {
    // 1. card scope
    const cardCtx = buildMobileAiSystemPrompt({
      bookTitle: "思考，快与慢",
      session: baseSession("card"),
      snapshot: SAMPLE_SNAPSHOT,
    });
    expect(cardCtx.systemPrompt).toContain("#book-source-<sourceId>");
    expect(cardCtx.contextBody).toContain("双系统认知分工");
    expect(cardCtx.injectedSourceIds).toEqual(["src_ch1_1", "src_ch1_2"]);

    // 2. selection scope
    const selCtx = buildMobileAiSystemPrompt({
      bookTitle: "思考，快与慢",
      session: baseSession("selection"),
      snapshot: SAMPLE_SNAPSHOT,
      contextExcerpt: "相邻段落说明了双系统的能量消耗差异。",
    });
    expect(selCtx.contextBody).toContain("系统一的运行是无意识且快速的。");
    expect(selCtx.contextBody).toContain("相邻段落说明了双系统的能量消耗差异。");
    expect(selCtx.injectedSourceIds).toContain("src_ch1_1");

    // 3. chapter scope (summarized chapter uses summary cards; unsummarized falls back to excerpt with cap)
    const chSummarized = buildMobileAiSystemPrompt({
      bookTitle: "思考，快与慢",
      session: baseSession("chapter"),
      snapshot: SAMPLE_SNAPSHOT,
    });
    expect(chSummarized.contextBody).toContain("本章总结卡片");
    expect(chSummarized.contextBody).toContain("双系统认知分工");

    const hugeExcerpt = "长章节正文内容。".repeat(2000);
    const chUnsummarized = buildMobileAiSystemPrompt({
      bookTitle: "思考，快与慢",
      session: { ...baseSession("chapter"), chapterId: "ch2" },
      snapshot: SAMPLE_SNAPSHOT,
      contextExcerpt: hugeExcerpt,
    });
    expect(chUnsummarized.contextBody).toContain("本章正文节选");
    expect(Array.from(chUnsummarized.contextBody).length).toBeLessThanOrEqual(MAX_AI_CONTEXT_CHARS);
  });
});

describe("AI Chat Engine — Streaming, Cancellation, Read-Only Desktop History & Local-Only Isolation", () => {
  it("streams delta -> done, persists locally only, and merges read-only desktop sessions", async () => {
    const service = createMockMobileCoreService({ aiChunkDelayMs: 5 });
    await service.init();
    await service.triggerSync();

    // Rejects creating full-book session on mobile
    await expect(
      service.createChatSession({
        bookHash: BOOK_HASH,
        scope: "book" as "chapter",
        title: "禁止全书",
      }),
    ).rejects.toThrow("不支持新建全书对话");

    // Lists desktop read-only session synced from WebDAV
    const initialSessions = await service.listChatSessions(BOOK_HASH);
    expect(initialSessions).toHaveLength(1);
    expect(initialSessions[0].origin).toBe("desktop");
    expect(initialSessions[0].readOnly).toBe(true);

    // Sending to desktop read-only session is rejected
    await expect(service.sendChatMessage(initialSessions[0].id, "追问")).rejects.toThrow("只读");

    // Create mobile card session and stream response
    const session = await service.createChatSession({
      bookHash: BOOK_HASH,
      scope: "card",
      title: "单卡深读",
      chapterId: "ch1",
      cardItemId: "card-1",
    });

    const deltas: string[] = [];
    const doneResult = await new Promise<{ message: MobileAiMessage; session: MobileAiSession }>(
      (resolve, reject) => {
        void service
          .sendChatMessage(session.id, "为什么系统一容易产生偏见？", {
            onDelta: (d) => deltas.push(d),
            onDone: (message, updated) => resolve({ message, session: updated }),
            onError: (err) => reject(new Error(err)),
          })
          .catch(reject);
      },
    );

    expect(deltas.length).toBeGreaterThan(0);
    expect(doneResult.message.role).toBe("assistant");
    expect(doneResult.message.sourceIds).toEqual(["src_ch1_1"]);
    expect(doneResult.session.messages).toHaveLength(2);

    // Trigger sync -> verify mobile AI chats are NEVER uploaded to WebDAV!
    await service.triggerSync("after-mobile-chat");
    const uploadedPaths = service.mockBridge.listWebDavPaths();
    expect(uploadedPaths.some((p) => p.includes("mchat"))).toBe(false);
    expect(uploadedPaths.filter((p) => p.includes("state-mobile-"))).toEqual([]);

    const allSessions = await service.listChatSessions(BOOK_HASH);
    expect(allSessions).toHaveLength(2);
    expect(allSessions.some((s) => s.origin === "mobile" && !s.readOnly)).toBe(true);
    expect(allSessions.some((s) => s.origin === "desktop" && s.readOnly)).toBe(true);

    service.dispose();
  });

  it("supports mid-stream cancellation cleanly", async () => {
    const service = createMockMobileCoreService({
      aiStreamResponder: (_params, emit) => {
        emit.delta("第一段流式输出");
        setTimeout(() => {
          if (!emit.isCancelled()) {
            emit.delta("第二段不应到达");
            emit.done("stop");
          }
        }, 80);
      },
    });
    await service.init();
    await service.triggerSync();

    const session = await service.createChatSession({
      bookHash: BOOK_HASH,
      scope: "selection",
      title: "划词提问",
      selectionQuote: "系统一的运行是无意识且快速的。",
    });

    let cancelledFlag = false;
    let deltaText = "";
    const handle = await service.sendChatMessage(session.id, "解释一下", {
      onDelta: (_d, full) => {
        deltaText = full;
      },
      onError: (_err, cancelled) => {
        cancelledFlag = Boolean(cancelled);
      },
    });

    await handle.cancel();
    await new Promise((r) => setTimeout(r, 120));

    expect(cancelledFlag).toBe(true);
    expect(deltaText).toBe("第一段流式输出");

    service.dispose();
  });

  it("downgrades to read-only when API Key is missing", async () => {
    const service = createMockMobileCoreService({
      initialAi: { provider: "gemini", modelId: "gemini-2.5-flash", apiKey: "" },
    });
    await service.init();
    await service.triggerSync();

    const cfg = await service.getAiConfig();
    expect(cfg.hasApiKey).toBe(false);

    // Desktop history remains readable
    const sessions = await service.listChatSessions(BOOK_HASH);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].origin).toBe("desktop");

    // Creating/sending on mobile requires API key
    const mobileSession = await service.createChatSession({
      bookHash: BOOK_HASH,
      scope: "chapter",
      title: "当前章提问",
      chapterId: "ch1",
    });
    await expect(service.sendChatMessage(mobileSession.id, "本章讲了什么")).rejects.toThrow(
      "只读模式",
    );

    service.dispose();
  });
});
