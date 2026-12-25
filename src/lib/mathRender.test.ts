import { describe, expect, it } from "vitest";
import { extractMathPlaceholders, renderKatexHtml, splitTextWithMath } from "./mathRender";

describe("mathRender LaTeX scanning and KaTeX rendering", () => {
  it("extracts inline and display math while ignoring fenced/inline code and currency", () => {
    const input = [
      "预算约 $50 美元，逃逸 \\$100，但方程 $a_1 + a_2 = b$ 需要渲染。",
      "行内代码 `$x + y$` 不应被识别。",
      "```latex",
      "$$\\alpha + \\beta$$",
      "```",
      "$$",
      "\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
      "$$",
    ].join("\n");

    const res = extractMathPlaceholders(input);
    expect(res.formulas).toEqual([
      { latex: "a_1 + a_2 = b", displayMode: false },
      { latex: "\\int_0^1 x^2 \\, dx = \\frac{1}{3}", displayMode: true },
    ]);
    expect(res.text).toContain("$50 美元");
    expect(res.text).toContain("`$x + y$`");
    expect(res.text).toContain("$$\\alpha + \\beta$$");
  });

  it("splits plain text with inline and display math for CitationPeekDrawer", () => {
    const segs = splitTextWithMath("定义 $f(x) = x^2$ 且 $$\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1$$ 成立。");
    expect(segs).toEqual([
      { type: "text", text: "定义 " },
      { type: "math", latex: "f(x) = x^2", displayMode: false },
      { type: "text", text: " 且 " },
      { type: "math", latex: "\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1", displayMode: true },
      { type: "text", text: " 成立。" },
    ]);
  });

  it("renders valid and malformed LaTeX safely without throwing", () => {
    const okHtml = renderKatexHtml("E = mc^2", false);
    expect(okHtml).toContain("katex");
    expect(okHtml).toContain("mathml");

    const badHtml = renderKatexHtml("\\unknownmacro{1", false);
    expect(typeof badHtml).toBe("string");
  });
});
