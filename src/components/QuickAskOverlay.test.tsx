import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  QUICK_PROMPT_CHIPS,
  QuickAskOverlay,
  buildQuickAskRequest,
  computeQuickAskPosition,
  createQuickAskState,
  dispatchQuickAskRequest,
  offsetAnchorRect,
  quickAskReducer,
  resolveQuickAskKeyAction,
  resolveQuickAskQuestion,
  resolveQuickAskTargetLabels,
  type QuickAskSubmitContext,
} from "@/components/QuickAskOverlay";
import { useFolioBus } from "@/components/folioUiBus";
import { useAppStore } from "@/stores/appStore";
import type { SelectionPayload } from "@/lib/selectionExtract";
import { MarkdownWithCitations, EpubCardFigure } from "@/modules/summary/citations";
import { CardFigureLightbox } from "@/modules/summary/CardFigureTools";
import { MessageAttachments } from "@/modules/aiChat";

const textPayload: SelectionPayload = {
  kind: "text",
  text: "农场主假说认为，火鸡科学家总结出的规律并不是宇宙铁律，只是它们尚未遇到感恩节。",
  copyText: "农场主假说认为……",
  formulas: [],
  images: [],
  sourceIds: ["src_1"],
};

const formulaPayload: SelectionPayload = {
  kind: "formula",
  text: "$E = mc^2$",
  copyText: "E = mc^2",
  latex: "E = mc^2",
  displayMode: false,
  formulas: [{ latex: "E = mc^2", displayMode: false }],
  images: [],
  sourceIds: [],
};

const summaryCtx: QuickAskSubmitContext = {
  bookId: "book_1",
  origin: "summary_card",
  chapterId: "ch_1",
  cardItemId: "item_1",
  cardTitle: "名义增速与利率",
};

const anchor = { left: 400, top: 300, right: 520, bottom: 320 };

describe("QuickAskOverlay · collapsed pill → in-place quick-ask box flow", () => {
  beforeEach(() => {
    useFolioBus.setState({ quickAskRequest: null });
    useAppStore.setState({ aiPanelOpen: false, quickAskDismiss: null, peekCitation: null });
  });

  it("expands from pill, toggles 追加本卡对话 / 新开对话, and tracks the typed question", () => {
    let state = createQuickAskState("pill", "append");
    expect(state).toEqual({ mode: "pill", targetMode: "append", question: "" });
    state = quickAskReducer(state, { type: "expand" });
    expect(state.mode).toBe("expanded");
    state = quickAskReducer(state, { type: "toggleTarget" });
    expect(state.targetMode).toBe("new");
    state = quickAskReducer(state, { type: "toggleTarget" });
    expect(state.targetMode).toBe("append");
    state = quickAskReducer(state, { type: "setQuestion", value: "举个反例" });
    expect(state.question).toBe("举个反例");
    expect(quickAskReducer(state, { type: "expand" })).toBe(state);
  });

  it("maps Enter / Shift+Enter / IME composition / Escape to the right key actions", () => {
    expect(resolveQuickAskKeyAction({ key: "Enter" })).toBe("submit");
    expect(resolveQuickAskKeyAction({ key: "Enter", shiftKey: true })).toBe("newline");
    expect(resolveQuickAskKeyAction({ key: "Enter", isComposing: true })).toBeNull();
    expect(resolveQuickAskKeyAction({ key: "Process", keyCode: 229 })).toBeNull();
    expect(resolveQuickAskKeyAction({ key: "Escape" })).toBe("dismiss");
    expect(resolveQuickAskKeyAction({ key: "a" })).toBeNull();
  });

  it("resolves session-target labels per surface", () => {
    expect(resolveQuickAskTargetLabels("summary_card", { aiPanelOpen: false })).toMatchObject({
      append: "追加本卡对话",
      new: "新开对话",
      appendTitle: "点击切换为新开独立对话",
    });
    expect(resolveQuickAskTargetLabels("summary_flow", { aiPanelOpen: true }).append).toBe("追加本卡对话");
    expect(resolveQuickAskTargetLabels("epub_reader", { aiPanelOpen: false }).append).toBe("章节对话");
    expect(resolveQuickAskTargetLabels("citation_peek", { aiPanelOpen: true }).append).toBe("追加当前对话");
    expect(resolveQuickAskTargetLabels("lightbox", { aiPanelOpen: false }).new).toBe("新开对话");
    expect(resolveQuickAskTargetLabels("lightbox", { aiPanelOpen: false, hasCard: true }).append).toBe(
      "追加本卡对话",
    );
  });

  it("positions above the anchor, flips below near the top edge, and clamps horizontally", () => {
    const vp = { width: 1200, height: 800 };
    expect(computeQuickAskPosition(anchor, { width: 180, height: 32 }, vp)).toEqual({
      left: 370,
      top: 260,
      placement: "above",
    });
    const nearTop = computeQuickAskPosition({ left: 10, top: 12, right: 30, bottom: 30 }, { width: 380, height: 118 }, vp);
    expect(nearTop.placement).toBe("below");
    expect(nearTop.top).toBe(38);
    expect(nearTop.left).toBe(8);
    const nearRight = computeQuickAskPosition({ left: 1180, top: 500, right: 1195, bottom: 520 }, { width: 380, height: 118 }, vp);
    expect(nearRight.left).toBe(1200 - 380 - 8);
    expect(offsetAnchorRect(anchor, { left: 100, top: 50 })).toEqual({
      left: 500,
      top: 350,
      right: 620,
      bottom: 370,
    });
  });

  it("Enter submits with autoSend + default prompt; 引用到右侧 submits autoSend:false; chips submit their prompt", async () => {
    const enter = await buildQuickAskRequest(textPayload, { question: "", targetMode: "append" }, true, summaryCtx);
    expect(enter).toMatchObject({
      bookId: "book_1",
      question: "请解释这段内容",
      autoSend: true,
      targetMode: "append",
      chapterId: "ch_1",
      cardItemId: "item_1",
      cardTitle: "名义增速与利率",
    });
    expect(enter?.attachments[0]).toMatchObject({ kind: "text", sourceIds: ["src_1"], sourceOrigin: "summary_card" });

    const quoteOnly = await buildQuickAskRequest(textPayload, { question: "  ", targetMode: "new" }, false, summaryCtx);
    expect(quoteOnly).toMatchObject({ question: "", autoSend: false, targetMode: "new" });

    const chip = QUICK_PROMPT_CHIPS.formula[0];
    expect(chip).toBe("拆解并推导此公式");
    const chipReq = await buildQuickAskRequest(formulaPayload, { question: chip, targetMode: "append" }, true, summaryCtx);
    expect(chipReq?.question).toBe("拆解并推导此公式");
    expect(chipReq?.attachments[0]).toMatchObject({ kind: "formula", latex: "E = mc^2" });

    expect(resolveQuickAskQuestion("image", "")).toBe("请解读这张图");
    expect(resolveQuickAskQuestion("mixed", " ")).toBe("请结合图文解释");
  });

  it("dispatches the request onto the bus and opens the right AI panel", async () => {
    const req = await buildQuickAskRequest(textPayload, { question: "举个例子", targetMode: "append" }, true, summaryCtx);
    dispatchQuickAskRequest(req!);
    const pending = useFolioBus.getState().quickAskRequest;
    expect(pending?.question).toBe("举个例子");
    expect(typeof pending?.nonce).toBe("number");
    expect(useAppStore.getState().aiPanelOpen).toBe(true);
    useFolioBus.getState().clearQuickAsk();
    expect(useFolioBus.getState().quickAskRequest).toBeNull();
  });

  it("Escape dismisses the quick-ask layer first without closing Citation Peek behind it", () => {
    const dismiss = vi.fn();
    useAppStore.setState({ quickAskDismiss: dismiss, peekCitation: { bookId: "b", sourceId: "s" } });
    expect(useAppStore.getState().dismissTopOverlay()).toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().quickAskDismiss).toBeNull();
    expect(useAppStore.getState().peekCitation).not.toBeNull();
    expect(useAppStore.getState().dismissTopOverlay()).toBe(true);
    expect(useAppStore.getState().peekCitation).toBeNull();
  });

  it("renders the collapsed Savor pill with 问 AI / 解释 / 复制 / 高亮 (EPUB text) and 复制 LaTeX for formulas", () => {
    const labels = resolveQuickAskTargetLabels("epub_reader", { aiPanelOpen: false });
    const pill = renderToStaticMarkup(
      <QuickAskOverlay
        payload={textPayload}
        anchorRect={anchor}
        context={{ ...summaryCtx, origin: "epub_reader" }}
        targetLabels={labels}
        onHighlight={() => {}}
        onClose={() => {}}
      />,
    );
    expect(pill).toContain("quick-ask-pill");
    expect(pill).toContain("问 AI");
    expect(pill).toContain("解释");
    expect(pill).toContain("复制");
    expect(pill).toContain("高亮");
    expect(pill).toContain('data-quick-ask-ignore="true"');

    const formulaPill = renderToStaticMarkup(
      <QuickAskOverlay
        payload={formulaPayload}
        anchorRect={anchor}
        context={summaryCtx}
        targetLabels={labels}
        onHighlight={() => {}}
        onClose={() => {}}
      />,
    );
    expect(formulaPill).toContain("复制 LaTeX");
    expect(formulaPill).not.toContain("高亮");
  });

  it("renders the expanded single-line box with preview, target toggle, quote-to-panel and chips", () => {
    const html = renderToStaticMarkup(
      <QuickAskOverlay
        payload={textPayload}
        anchorRect={anchor}
        context={summaryCtx}
        initialMode="expanded"
        targetLabels={resolveQuickAskTargetLabels("summary_card", { aiPanelOpen: false })}
        onClose={() => {}}
      />,
    );
    expect(html).toContain("quick-ask-box");
    expect(html).toContain("「农场主假说认为，火鸡科学家总结出的规律并不是宇宙铁律，只…」");
    expect(html).toContain("追加本卡对话");
    expect(html).toContain("点击切换为新开独立对话");
    expect(html).toContain('placeholder="输入问题，Enter 直接提问…"');
    expect(html).toContain('aria-label="引用到右侧"');
    expect(html).toContain("仅引用到右侧输入框，不立即发送");
    expect(html).not.toContain("解释这段话");
    expect(html).toContain("举个例子");

    const formulaBox = renderToStaticMarkup(
      <QuickAskOverlay
        payload={formulaPayload}
        anchorRect={anchor}
        context={summaryCtx}
        initialMode="expanded"
        defaultTargetMode="new"
        targetLabels={resolveQuickAskTargetLabels("summary_card", { aiPanelOpen: false })}
        onClose={() => {}}
      />,
    );
    expect(formulaBox).toContain("quick-ask-formula-mini");
    expect(formulaBox).toContain("katex");
    expect(formulaBox).toContain("新开对话");
    expect(formulaBox).toContain("拆解并推导此公式");
  });
});

describe("Quick-ask surface wiring · formulas, figures, lightbox and chat bubbles", () => {
  it("emits data-latex / data-math-mode on rendered formulas and hover actions only when enabled", () => {
    const body = "行内 $E = mc^2$ 与块级：\n\n$$\\int_0^1 x\\,dx$$";
    const plain = renderToStaticMarkup(<MarkdownWithCitations body={body} onCiteClick={() => {}} />);
    expect(plain).toContain('data-latex="E = mc^2"');
    expect(plain).toContain('data-math-mode="inline"');
    expect(plain).toContain('data-math-mode="display"');
    expect(plain).toContain('class="folio-math-display"');
    expect(plain).not.toContain("folio-math-hover-actions");

    const withAsk = renderToStaticMarkup(
      <MarkdownWithCitations body={body} onCiteClick={() => {}} onAskFormula={() => {}} />,
    );
    expect(withAsk).toContain("folio-math-display-wrap");
    expect(withAsk).toContain("folio-math-hover-actions");
    expect(withAsk).toContain("复制 LaTeX");
    expect(withAsk).toContain('data-quick-ask-ignore="true"');
  });

  it("shows the lightbox 问 AI action only when a handler is provided", () => {
    const image = { src: "data:image/png;base64,AA", alt: "图 1", zipPath: "OEBPS/f.png" };
    expect(renderToStaticMarkup(<CardFigureLightbox image={image} onClose={() => {}} />)).not.toContain(
      "card-lightbox-ask",
    );
    const html = renderToStaticMarkup(
      <CardFigureLightbox image={image} onClose={() => {}} onAskAi={() => {}} />,
    );
    expect(html).toContain("card-lightbox-ask");
    expect(html).toContain("问 AI");
  });

  it("keeps EpubCardFigure free of ask buttons until the figure resolves", () => {
    // Desktop image data loads asynchronously; the skeleton never shows hover actions
    const html = renderToStaticMarkup(
      <EpubCardFigure bookId="book_1" zipPath="OEBPS/x.png" onAsk={() => {}} />,
    );
    expect(html).toContain('data-epub-zip-path="OEBPS/x.png"');
    expect(html).not.toContain("card-figure-ask-btn");
  });

  it("renders quote / formula / image attachments inside user chat bubbles", () => {
    const html = renderToStaticMarkup(
      <MessageAttachments
        bookId="book_1"
        sessionId="sess_1"
        attachments={[
          { id: "a1", kind: "text", text: "原文引用 $x^2$", sourceOrigin: "epub_reader" },
          { id: "a2", kind: "formula", latex: "E=mc^2", displayMode: true, sourceOrigin: "summary_card" },
          {
            id: "a3",
            kind: "image",
            imageCaption: "增长曲线",
            sourceOrigin: "lightbox",
            previewDataUrl: "data:image/png;base64,BB",
          },
        ]}
      />,
    );
    expect(html).toContain("msg-att-quote");
    expect(html).toContain('data-latex="x^2"');
    expect(html).toContain("msg-att-formula");
    expect(html).toContain("katex");
    expect(html).toContain("msg-att-image");
    expect(html).toContain('src="data:image/png;base64,BB"');
    expect(html).toContain("增长曲线");
  });
});
