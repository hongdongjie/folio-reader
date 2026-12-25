import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachmentDedupKey,
  buildImagePayload,
  copyTextToClipboard,
  defaultPromptForAttachments,
  deriveQuickAskSessionTitle,
  extractImageDataUrlFromElement,
  extractRangePayload,
  extractSelectionPayload,
  extractTargetPayload,
  mergePendingAttachments,
  payloadToAttachments,
  readFormulaFromElement,
  serializeSelectionNodes,
  toChatAttachmentInput,
  type SelectionPayload,
} from "./selectionExtract";
import type { PendingChatAttachment } from "@/components/folioUiBus";

// ---------------------------------------------------------------------------
// Minimal realm-independent fake DOM (the project runs Vitest without jsdom)
// ---------------------------------------------------------------------------

class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  constructor(public nodeType: number) {}
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  appendChild(child: FakeNode): FakeNode {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  constructor(public nodeValue: string) {
    super(3);
  }
  override get textContent(): string {
    return this.nodeValue;
  }
}

class FakeElement extends FakeNode {
  localName: string;
  nodeName: string;
  constructor(
    tag: string,
    public attrs: Record<string, string>,
  ) {
    super(1);
    this.localName = tag;
    this.nodeName = tag.toUpperCase();
  }
  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  get outerHTML(): string {
    const attrs = Object.entries(this.attrs)
      .map(([k, v]) => ` ${k}="${v}"`)
      .join("");
    const inner = this.childNodes
      .map((c) => (c instanceof FakeElement ? c.outerHTML : c.textContent))
      .join("");
    return `<${this.localName}${attrs}>${inner}</${this.localName}>`;
  }
}

type Child = FakeNode | string;

function h(tag: string, attrs: Record<string, string> = {}, ...children: Child[]): FakeElement {
  const el = new FakeElement(tag, attrs);
  for (const c of children) el.appendChild(typeof c === "string" ? new FakeText(c) : c);
  return el;
}

function frag(...children: Child[]): FakeNode {
  const f = new FakeNode(11);
  for (const c of children) f.appendChild(typeof c === "string" ? new FakeText(c) : c);
  return f;
}

function asNode(n: FakeNode): Node {
  return n as unknown as Node;
}

function fakeRange(common: FakeNode, contents: FakeNode): Range {
  return {
    collapsed: false,
    commonAncestorContainer: common,
    cloneContents: () => contents,
    intersectsNode: () => true,
  } as unknown as Range;
}

function fakeSelection(range: Range | null, collapsed = false): Selection {
  return {
    isCollapsed: collapsed,
    rangeCount: range ? 1 : 0,
    getRangeAt: () => range,
  } as unknown as Selection;
}

/** Mirrors KaTeX `htmlAndMathml` output wrapped by Folio's `renderFormulaNode`. */
function katexFormula(
  latex: string,
  glyphs: string,
  opts: { display?: boolean; withDataLatex?: boolean } = {},
): FakeElement {
  const { display = false, withDataLatex = true } = opts;
  const katex = h(
    "span",
    { class: "katex" },
    h(
      "span",
      { class: "katex-mathml" },
      h(
        "math",
        display ? { display: "block" } : {},
        h(
          "semantics",
          {},
          h("mrow", {}, h("mi", {}, glyphs)),
          h("annotation", { encoding: "application/x-tex" }, latex),
        ),
      ),
    ),
    h("span", { class: "katex-html", "aria-hidden": "true" }, h("span", { class: "base" }, glyphs)),
  );
  const inner = display ? h("span", { class: "katex-display" }, katex) : katex;
  if (!withDataLatex) return inner;
  return h(
    "span",
    display
      ? {
          class: "folio-math-display",
          "data-math-display": "true",
          "data-latex": latex,
          "data-math-mode": "display",
        }
      : {
          class: "folio-math-inline",
          "data-math-inline": "true",
          "data-latex": latex,
          "data-math-mode": "inline",
        },
    inner,
  );
}

function cardFigure(zipPath: string, caption: string, src = "data:image/png;base64,AAAA"): FakeElement {
  return h(
    "figure",
    { class: "card-figure", "data-epub-zip-path": zipPath },
    h(
      "div",
      { class: "card-figure-frame" },
      h("img", { src, alt: caption, class: "card-figure-img" }),
      h("button", { class: "card-figure-ask-btn" }, "问 AI"),
      h("button", { class: "card-figure-remove" }),
    ),
    h("figcaption", { class: "card-figure-caption" }, caption),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("selectionExtract · clean text / formula / image serialization", () => {
  it("serializes pure prose with paragraph breaks and collapsed blank lines", () => {
    const root = frag(
      h("p", {}, "Hello ", h("strong", {}, "world"), "  again"),
      h("p", {}, ""),
      h("p", {}, "第二段", h("br"), "换行"),
    );
    const out = serializeSelectionNodes(asNode(root));
    expect(out.text).toBe("Hello world again\n\n第二段\n换行");
    expect(out.formulas).toHaveLength(0);
    expect(out.images).toHaveLength(0);
  });

  it("restores inline KaTeX as $latex$ without duplicating KaTeX HTML / MathML glyph text", () => {
    const root = frag(h("p", {}, "质能方程 ", katexFormula("E = mc^2", "E=mc2"), " 很重要"));
    const out = serializeSelectionNodes(asNode(root));
    expect(out.text).toBe("质能方程 $E = mc^2$ 很重要");
    expect(out.text).not.toContain("E=mc2");
    expect(out.formulas).toEqual([{ latex: "E = mc^2", displayMode: false }]);
  });

  it("restores display KaTeX as a standalone $$latex$$ block", () => {
    const root = frag(
      h("p", {}, "推导：", katexFormula("\\int_0^1 x\\,dx", "∫01xdx", { display: true }), "得证"),
    );
    const out = serializeSelectionNodes(asNode(root));
    expect(out.text).toBe("推导：\n\n$$\\int_0^1 x\\,dx$$\n\n得证");
    expect(out.text).not.toContain("∫01xdx");
  });

  it("falls back to the TeX annotation for raw .katex nodes without data-latex", () => {
    const raw = katexFormula("a_i", "ai", { withDataLatex: false });
    expect(readFormulaFromElement(raw as unknown as Element)).toEqual({
      latex: "a_i",
      displayMode: false,
    });
    const out = serializeSelectionNodes(asNode(frag("系数 ", raw)));
    expect(out.text).toBe("系数 $a_i$");
  });

  it("restores EPUB MathML via alttext, TeX annotation, or concise MathML fallback", () => {
    const withAlt = h("math", { alttext: "a^2+b^2=c^2", display: "block" }, h("mi", {}, "a"));
    const withAnn = h(
      "math",
      {},
      h("semantics", {}, h("mi", {}, "x"), h("annotation", { encoding: "application/x-tex" }, "\\sqrt{x}")),
    );
    const bare = h("math", {}, h("mi", {}, "y"));
    const out = serializeSelectionNodes(
      asNode(frag(h("p", {}, "勾股：", withAlt), h("p", {}, "根号 ", withAnn, "；裸 ", bare))),
    );
    expect(out.text).toContain("$$a^2+b^2=c^2$$");
    expect(out.text).toContain("根号 $\\sqrt{x}$");
    expect(out.text).toContain("<math><mi>y</mi></math>");
    expect(out.formulas[0]).toEqual({ latex: "a^2+b^2=c^2", displayMode: true });
  });

  it("strips .cite-btn numeric badges while collecting data-source-id into sourceIds", () => {
    const root = frag(
      h(
        "p",
        {},
        "名义增速必须跑赢名义利",
        h(
          "span",
          { class: "cite-glue" },
          "率",
          h("button", { class: "cite-btn folio-tabular", "data-source-id": "src_1" }, "1"),
          "。",
        ),
        "否则债务上升",
        h("button", { class: "cite-btn", "data-source-id": "src_2" }, "2"),
      ),
    );
    const out = serializeSelectionNodes(asNode(root));
    expect(out.text).toBe("名义增速必须跑赢名义利率。否则债务上升");
    expect(out.text).not.toMatch(/\d/);
    expect(out.sourceIds).toEqual(["src_1", "src_2"]);
  });

  it("extracts all sourceIds from a merged contiguous citation badge via data-source-ids", () => {
    const root = frag(
      h(
        "p",
        {},
        "打动全球观众的故",
        h(
          "span",
          { class: "cite-glue" },
          "事",
          h(
            "button",
            {
              class: "cite-btn folio-tabular",
              "data-source-id": "s6",
              "data-source-ids": "s6,s7,s8,s9,s10",
            },
            "2",
          ),
          "。",
        ),
      ),
    );
    const out = serializeSelectionNodes(asNode(root));
    expect(out.text).toBe("打动全球观众的故事。");
    expect(out.sourceIds).toEqual(["s6", "s7", "s8", "s9", "s10"]);
  });

  it("extracts EpubCardFigure metadata and never copies hover button labels", () => {
    const fig = cardFigure("OEBPS/images/f1.png", "图 1 · 增长曲线");
    const img = (fig.childNodes[0] as FakeElement).childNodes[0] as FakeElement;
    const target = extractTargetPayload(img as unknown as Element);
    expect(target?.kind).toBe("image");
    expect(target?.imageZipPath).toBe("OEBPS/images/f1.png");
    expect(target?.imageCaption).toBe("图 1 · 增长曲线");
    expect(target?.previewSrc).toBe("data:image/png;base64,AAAA");

    const selected = extractRangePayload(fakeRange(frag(), frag(fig)), { resolveLiveImages: false });
    expect(selected?.kind).toBe("image");
    expect(selected?.text).not.toContain("问 AI");
  });

  it("classifies mixed text + formula + image selections and caps images at 3", () => {
    const content = frag(
      h("p", {}, "如图所示，", katexFormula("x^2", "x2"), " 递增"),
      cardFigure("OEBPS/a.png", "图 A"),
      cardFigure("OEBPS/b.png", "图 B"),
      cardFigure("OEBPS/c.png", "图 C"),
      cardFigure("OEBPS/d.png", "图 D"),
      h("p", {}, "结论成立"),
    );
    const payload = extractRangePayload(fakeRange(frag(), content), { resolveLiveImages: false });
    expect(payload?.kind).toBe("mixed");
    expect(payload?.text).toContain("如图所示，$x^2$ 递增");
    expect(payload?.text).toContain("结论成立");
    expect(payload?.text).not.toContain("问 AI");
    expect(payload?.text).not.toContain("x2 ");
    expect(payload?.images.map((i) => i.imageZipPath)).toEqual(["OEBPS/a.png", "OEBPS/b.png", "OEBPS/c.png"]);
  });

  it("classifies a lone formula (ignoring stray punctuation) as kind formula with clean LaTeX copy text", () => {
    const content = frag(katexFormula("\\frac{a}{b}", "ab"), "，");
    const payload = extractRangePayload(fakeRange(frag(), content));
    expect(payload).toMatchObject({
      kind: "formula",
      latex: "\\frac{a}{b}",
      displayMode: false,
      copyText: "\\frac{a}{b}",
      text: "$\\frac{a}{b}$",
    });
  });

  it("treats a drag inside a single formula's glyphs as that whole formula", () => {
    const formula = katexFormula("\\alpha + \\beta", "α+β", { display: true });
    const base = (
      ((formula.childNodes[0] as FakeElement).childNodes[0] as FakeElement).childNodes[1] as FakeElement
    ).childNodes[0];
    const payload = extractRangePayload(fakeRange(base, frag("α+")));
    expect(payload).toMatchObject({ kind: "formula", latex: "\\alpha + \\beta", displayMode: true });
  });

  it("respects root containment and collapsed selections", () => {
    const root = h("div", {}, h("p", {}, "inside"));
    const outside = h("p", {}, "outside");
    const range = fakeRange(outside, frag("outside"));
    expect(extractSelectionPayload(fakeSelection(range), { root: asNode(root) })).toBeNull();
    expect(extractSelectionPayload(fakeSelection(range, true))).toBeNull();
    expect(extractSelectionPayload(null)).toBeNull();
    const insideRange = fakeRange(root.childNodes[0], frag("inside"));
    expect(extractSelectionPayload(fakeSelection(insideRange), { root: asNode(root) })?.text).toBe(
      "inside",
    );
  });
});

describe("selectionExtract · attachments, clipboard and rasterization helpers", () => {
  const ctx = { origin: "summary_card" as const, chapterId: "ch1", cardItemId: "item1" };

  it("converts text / formula / image / mixed payloads into pending chat attachments", async () => {
    const textAtts = await payloadToAttachments(
      { kind: "text", text: "一段话", copyText: "一段话", formulas: [], images: [], sourceIds: ["src_9"] },
      ctx,
    );
    expect(textAtts).toHaveLength(1);
    expect(textAtts[0]).toMatchObject({
      kind: "text",
      text: "一段话",
      sourceIds: ["src_9"],
      sourceOrigin: "summary_card",
      chapterId: "ch1",
      cardItemId: "item1",
    });
    expect(textAtts[0].localId).toMatch(/^qa-/);

    const formulaAtts = await payloadToAttachments(
      {
        kind: "formula",
        text: "$$E$$",
        copyText: "E",
        latex: "E",
        displayMode: true,
        formulas: [{ latex: "E", displayMode: true }],
        images: [],
        sourceIds: [],
      },
      ctx,
    );
    expect(formulaAtts[0]).toMatchObject({ kind: "formula", latex: "E", displayMode: true });

    const imagePayload = buildImagePayload([
      { imageZipPath: "OEBPS/f.png", caption: "图", previewSrc: "data:image/png;base64,QQ" },
    ]) as SelectionPayload;
    const imageAtts = await payloadToAttachments(imagePayload, ctx);
    expect(imageAtts[0]).toMatchObject({
      kind: "image",
      imageZipPath: "OEBPS/f.png",
      imageCaption: "图",
      previewDataUrl: "data:image/png;base64,QQ",
    });
    // Raster EPUB figures travel by zip path (lossless backend read), no inline data URL
    expect(imageAtts[0].imageDataUrl).toBeUndefined();

    const iframeImg = buildImagePayload([{ previewSrc: "data:image/jpeg;base64,ZZ" }]) as SelectionPayload;
    const iframeAtts = await payloadToAttachments(iframeImg, { origin: "epub_reader" });
    expect(iframeAtts[0].imageDataUrl).toBe("data:image/jpeg;base64,ZZ");

    const unreadable = buildImagePayload([{ caption: "无法读取" }]) as SelectionPayload;
    expect(await payloadToAttachments(unreadable, { origin: "epub_reader" })).toHaveLength(0);

    // SVG figures must be rasterized; when no canvas is available they are skipped instead of
    // sending raw SVG bytes the backend would reject
    const svgFigure = buildImagePayload([
      { imageZipPath: "OEBPS/chart.svg", previewSrc: "data:image/svg+xml;base64,PHN2Zz4=" },
    ]) as SelectionPayload;
    expect(await payloadToAttachments(svgFigure, ctx)).toHaveLength(0);

    const mixedAtts = await payloadToAttachments(
      {
        kind: "mixed",
        text: "看图 $x$",
        copyText: "看图 $x$",
        formulas: [{ latex: "x", displayMode: false }],
        images: [{ imageZipPath: "OEBPS/m.png" }],
        sourceIds: [],
      },
      ctx,
    );
    expect(mixedAtts.map((a) => a.kind)).toEqual(["mixed", "image"]);
  });

  it("dedupes, caps and strips pending attachments for IPC", () => {
    const mk = (over: Partial<PendingChatAttachment>): PendingChatAttachment => ({
      localId: `l-${Math.random()}`,
      kind: "text",
      sourceOrigin: "epub_reader",
      ...over,
    });
    const a = mk({ text: "甲" });
    const dup = mk({ text: "甲 " });
    const b = mk({ kind: "formula", latex: "x" });
    const c = mk({ kind: "image", imageZipPath: "a.png", previewDataUrl: "data:image/png;base64,1" });
    const d = mk({ text: "丁" });
    expect(attachmentDedupKey(a)).toBe(attachmentDedupKey(dup));
    const { list, dropped } = mergePendingAttachments([a], [dup, b, c, d]);
    expect(list).toHaveLength(3);
    expect(dropped).toBe(1);

    const clean = toChatAttachmentInput(c);
    expect(clean).toEqual({ kind: "image", sourceOrigin: "epub_reader", imageZipPath: "a.png" });
    expect("localId" in clean).toBe(false);
    expect("previewDataUrl" in clean).toBe(false);
  });

  it("derives default prompts and concise session titles per attachment kind", () => {
    expect(defaultPromptForAttachments([{ kind: "text" }])).toBe("请解释这段内容");
    expect(defaultPromptForAttachments([{ kind: "formula" }])).toBe("请拆解并推导这个公式");
    expect(defaultPromptForAttachments([{ kind: "image" }])).toBe("请解读这张图");
    expect(defaultPromptForAttachments([{ kind: "text" }, { kind: "image" }])).toBe("请结合图文解释");
    expect(deriveQuickAskSessionTitle([{ kind: "formula", latex: "E=mc^2" }], "")).toBe("公式：E=mc^2");
    expect(deriveQuickAskSessionTitle([{ kind: "image" }], "")).toBe("插图：原书插图");
    expect(deriveQuickAskSessionTitle([{ kind: "text", text: "火鸡科学家" }], "")).toBe("划词：火鸡科学家");
  });

  it("copies via navigator.clipboard and reports failures without throwing", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await copyTextToClipboard("$x$")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("$x$");
    expect(await copyTextToClipboard("")).toBe(false);
  });

  it("rasterization degrades to null instead of throwing when no canvas / serializer exists", async () => {
    const svg = h("svg", { viewBox: "0 0 10 10" }) as unknown as SVGSVGElement;
    await expect(extractImageDataUrlFromElement(svg)).resolves.toBeNull();
  });
});
