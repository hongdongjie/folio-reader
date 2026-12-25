import katex from "katex";

export interface ExtractedMathFormula {
  latex: string;
  displayMode: boolean;
}

export interface MathPlaceholderResult {
  text: string;
  formulas: ExtractedMathFormula[];
}

export type MathTextSegment =
  | { type: "text"; text: string }
  | { type: "math"; latex: string; displayMode: boolean };

export const MATH_PLACEHOLDER_PREFIX = "\uE002MATH:";
export const MATH_PLACEHOLDER_SUFFIX = "\uE003";
export const MATH_PLACEHOLDER_RE = /\uE002MATH:(\d+)\uE003/g;
export const TRAILING_MATH_PLACEHOLDER_RE = /\uE002MATH:\d+\uE003$/;

function isOpeningFence(line: string): { ch: string; len: number } | null {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const ch = m[1][0];
  const len = m[1].length;
  if (ch === "`" && m[2].includes("`")) return null;
  return { ch, len };
}

function isClosingFence(line: string, ch: string, minLen: number): boolean {
  const trimmed = line.trim();
  return trimmed.length >= minLen && Array.from(trimmed).every((c) => c === ch);
}

function findMatchingBackticks(text: string, from: number, tickLen: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      const start = i;
      while (i < text.length && text[i] === "`") i++;
      if (i - start === tickLen) return start;
    } else {
      i++;
    }
  }
  return -1;
}

/**
 * Scan LaTeX `$...$` (inline) and `$$...$$` (display) formulas while strictly skipping fenced
 * code blocks, inline code spans, escaped `\$`, and currency amounts such as `$50`.
 */
function scanMathSpans(input: string): Array<{
  start: number;
  end: number;
  latex: string;
  displayMode: boolean;
}> {
  if (!input.includes("$")) return [];

  const spans: Array<{ start: number; end: number; latex: string; displayMode: boolean }> = [];
  const len = input.length;
  let i = 0;
  let atLineStart = true;
  let inFence: { ch: string; len: number } | null = null;

  while (i < len) {
    if (atLineStart) {
      const nlIdx = input.indexOf("\n", i);
      const lineEnd = nlIdx < 0 ? len : nlIdx;
      const line = input.slice(i, lineEnd);

      if (inFence) {
        if (isClosingFence(line, inFence.ch, inFence.len)) {
          inFence = null;
        }
        i = nlIdx < 0 ? len : nlIdx + 1;
        atLineStart = true;
        continue;
      }

      const fence = isOpeningFence(line);
      if (fence) {
        inFence = fence;
        i = nlIdx < 0 ? len : nlIdx + 1;
        atLineStart = true;
        continue;
      }
      atLineStart = false;
    }

    const ch = input[i];
    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }

    // Escaped character (`\$` etc.)
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === "`") {
      const start = i;
      while (i < len && input[i] === "`") i++;
      const tickLen = i - start;
      const close = findMatchingBackticks(input, i, tickLen);
      if (close >= 0) {
        i = close + tickLen;
      }
      continue;
    }

    // Display math: `$$...$$` (may span multiple lines)
    if (ch === "$" && i + 1 < len && input[i + 1] === "$") {
      let j = i + 2;
      let close = -1;
      while (j + 1 < len) {
        if (input[j] === "\\") {
          j += 2;
          continue;
        }
        if (input[j] === "$" && input[j + 1] === "$") {
          close = j;
          break;
        }
        j++;
      }
      if (close > i + 2) {
        const latex = input.slice(i + 2, close).trim();
        if (latex.length > 0 && !latex.includes("\uE000CITE:")) {
          spans.push({ start: i, end: close + 2, latex, displayMode: true });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    // Inline math: `$...$` (single paragraph, no leading/trailing whitespace inside delimiters)
    if (ch === "$" && i + 1 < len && !/\s/.test(input[i + 1])) {
      let j = i + 1;
      let close = -1;
      while (j < len) {
        if (input[j] === "\n" && j + 1 < len && input[j + 1] === "\n") {
          break;
        }
        if (input[j] === "\\") {
          j += 2;
          continue;
        }
        if (input[j] === "$") {
          if (j > i + 1 && !/\s/.test(input[j - 1])) {
            // Avoid currency patterns like `$50 and $60` when closing `$` is followed by digit
            if (j + 1 < len && /\d/.test(input[j + 1])) {
              close = -1;
            } else {
              close = j;
            }
          }
          break;
        }
        j++;
      }
      if (close > i + 1) {
        const latex = input.slice(i + 1, close).trim();
        if (latex.length > 0 && !latex.includes("\uE000CITE:")) {
          spans.push({ start: i, end: close + 1, latex, displayMode: false });
          i = close + 1;
          continue;
        }
      }
    }

    i++;
  }

  return spans;
}

/**
 * Replace LaTeX math spans with opaque placeholders before passing Markdown to `marked.lexer()`
 * so `_`, `*`, `\\`, etc. inside formulas are never mangled as Markdown emphasis/escapes.
 */
export function extractMathPlaceholders(input: string): MathPlaceholderResult {
  const spans = scanMathSpans(input);
  if (spans.length === 0) {
    return { text: input, formulas: [] };
  }

  const formulas: ExtractedMathFormula[] = [];
  let out = "";
  let cursor = 0;

  for (const span of spans) {
    out += input.slice(cursor, span.start);
    const idx = formulas.length;
    formulas.push({ latex: span.latex, displayMode: span.displayMode });
    out += `${MATH_PLACEHOLDER_PREFIX}${idx}${MATH_PLACEHOLDER_SUFFIX}`;
    cursor = span.end;
  }
  out += input.slice(cursor);

  return { text: out, formulas };
}

/**
 * Split plain text (such as `SourceBlock.textQuote` in CitationPeekDrawer) into text + math runs.
 */
export function splitTextWithMath(input: string): MathTextSegment[] {
  const spans = scanMathSpans(input);
  if (spans.length === 0) {
    return input ? [{ type: "text", text: input }] : [];
  }

  const segments: MathTextSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ type: "text", text: input.slice(cursor, span.start) });
    }
    segments.push({ type: "math", latex: span.latex, displayMode: span.displayMode });
    cursor = span.end;
  }
  if (cursor < input.length) {
    segments.push({ type: "text", text: input.slice(cursor) });
  }
  return segments;
}

/**
 * Render LaTeX to XSS-safe KaTeX HTML + MathML (`trust: false`, never throws on unknown macros).
 */
export function renderKatexHtml(latex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      output: "htmlAndMathml",
    });
  } catch {
    return "";
  }
}
