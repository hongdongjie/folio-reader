import type {
  ChatAttachmentInput,
  ChatAttachmentKind,
  ChatAttachmentOrigin,
} from "@/contracts/domain";
import type { PendingChatAttachment } from "@/components/folioUiBus";

/**
 * Selection / formula / image extraction for the quick-ask overlay.
 *
 * All DOM access goes through `nodeType`, `getAttribute`, `childNodes` and `parentNode`
 * (never `instanceof`), so the same code works on cloned fragments, on nodes that live in
 * foliate-js EPUB iframes (a different JS realm), and on lightweight fake nodes in tests.
 */

export const MAX_QUICK_ASK_IMAGES = 3;
export const MAX_PENDING_ATTACHMENTS = 3;
export const DEFAULT_RASTER_MAX_DIM = 1600;
const JPEG_FALLBACK_BYTES = 3.5 * 1024 * 1024;

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;

export interface ExtractedSelectionImage {
  /** Normalized EPUB zip path when the image comes from an indexed `EpubCardFigure` */
  imageZipPath?: string;
  caption?: string;
  /** Already loaded `src` (data/blob URL) used for instant thumbnails */
  previewSrc?: string;
  /** Live element for async canvas rasterization (iframe images / inline SVG) */
  element?: HTMLImageElement | SVGSVGElement | null;
}

export interface ExtractedSelectionFormula {
  latex: string;
  displayMode: boolean;
  /** Concise MathML source when no TeX annotation exists (EPUB MathML without alttext) */
  mathml?: string;
}

export interface SelectionPayload {
  kind: ChatAttachmentKind;
  /** Clean text with inline/display LaTeX restored as `$...$` / `$$...$$` */
  text: string;
  /** What the 复制 button writes to the clipboard */
  copyText: string;
  latex?: string;
  displayMode?: boolean;
  formulas: ExtractedSelectionFormula[];
  images: ExtractedSelectionImage[];
  sourceIds: string[];
  imageZipPath?: string;
  imageCaption?: string;
  previewSrc?: string;
}

export interface ExtractSelectionOptions {
  /** Only accept selections whose common ancestor lies inside this root */
  root?: Node | null;
  /** Map cloned image nodes back to live elements for rasterization (default: true) */
  resolveLiveImages?: boolean;
}

// ---------------------------------------------------------------------------
// Low-level node helpers (realm independent)
// ---------------------------------------------------------------------------

function isElement(node: Node | null | undefined): node is Element {
  return Boolean(node) && (node as Node).nodeType === ELEMENT_NODE;
}

function tagOf(el: Element): string {
  const raw = String(el.localName || el.nodeName || "").toLowerCase();
  const colon = raw.indexOf(":");
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

function attrOf(el: Element, name: string): string | null {
  return typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
}

function hasClass(el: Element, cls: string): boolean {
  const raw = attrOf(el, "class");
  if (!raw) return false;
  return raw.split(/\s+/).includes(cls);
}

function childrenOf(node: Node): Node[] {
  const list = node.childNodes;
  if (!list) return [];
  const out: Node[] = [];
  for (let i = 0; i < list.length; i++) out.push(list[i]);
  return out;
}

function findDescendant(node: Node, pred: (el: Element) => boolean): Element | null {
  for (const child of childrenOf(node)) {
    if (isElement(child)) {
      if (pred(child)) return child;
      const deep = findDescendant(child, pred);
      if (deep) return deep;
    }
  }
  return null;
}

function findAncestor(
  node: Node | null | undefined,
  pred: (el: Element) => boolean,
  stopAt?: Node | null,
): Element | null {
  let cur: Node | null | undefined = node;
  while (cur) {
    if (isElement(cur) && pred(cur)) return cur;
    if (stopAt && cur === stopAt) return null;
    cur = cur.parentNode;
  }
  return null;
}

function nodeContains(root: Node, node: Node): boolean {
  if (root === node) return true;
  if (typeof (root as Node).contains === "function") {
    try {
      return root.contains(node);
    } catch {
      // fall through to manual walk
    }
  }
  let cur: Node | null = node.parentNode;
  while (cur) {
    if (cur === root) return true;
    cur = cur.parentNode;
  }
  return false;
}

function cleanCaption(raw: string | null | undefined): string {
  const text = (raw ?? "").replace(/\\\]/g, "]").replace(/\s+/g, " ").trim();
  if (!text || text === "原书插图") return "";
  return text;
}

// ---------------------------------------------------------------------------
// Formula detection
// ---------------------------------------------------------------------------

function isTexAnnotation(el: Element): boolean {
  if (tagOf(el) !== "annotation") return false;
  const enc = (attrOf(el, "encoding") ?? "").toLowerCase();
  return enc === "application/x-tex" || enc === "tex" || enc === "text/x-tex";
}

function isFormulaElement(el: Element): boolean {
  if (attrOf(el, "data-latex") !== null) return true;
  const tag = tagOf(el);
  if (tag === "math") return true;
  return hasClass(el, "katex-display") || hasClass(el, "katex") || hasClass(el, "katex-mathml");
}

function compactMathMl(el: Element): string {
  const html = typeof (el as Element).outerHTML === "string" ? el.outerHTML : "";
  if (html) {
    return html
      .replace(/\s+xmlns(:\w+)?="[^"]*"/g, "")
      .replace(/>\s+</g, "><")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Reads a clean formula from a rendered KaTeX span (`[data-latex]`, `.katex`, `.katex-display`)
 * or an EPUB MathML `<math>` node (`alttext` / TeX annotation, falling back to compact MathML).
 */
export function readFormulaFromElement(el: Element): ExtractedSelectionFormula | null {
  const dataLatex = attrOf(el, "data-latex");
  if (dataLatex !== null && dataLatex.trim()) {
    const mode = attrOf(el, "data-math-mode");
    const displayMode =
      mode === "display" ||
      (mode === null &&
        (hasClass(el, "folio-math-display") || attrOf(el, "data-math-display") === "true"));
    return { latex: dataLatex.trim(), displayMode };
  }

  const tag = tagOf(el);
  if (tag === "math") {
    const displayMode =
      (attrOf(el, "display") ?? "").toLowerCase() === "block" ||
      (attrOf(el, "mode") ?? "").toLowerCase() === "display";
    const alt = (attrOf(el, "alttext") ?? "").trim();
    if (alt) return { latex: stripTexDelimiters(alt), displayMode };
    const ann = findDescendant(el, isTexAnnotation);
    const annText = ann?.textContent?.trim();
    if (annText) return { latex: annText, displayMode };
    const mathml = compactMathMl(el);
    if (!mathml) return null;
    return { latex: "", displayMode, mathml };
  }

  if (hasClass(el, "katex-display") || hasClass(el, "katex") || hasClass(el, "katex-mathml")) {
    const ann = findDescendant(el, isTexAnnotation);
    const annText = ann?.textContent?.trim();
    if (!annText) return null;
    const mathEl = findDescendant(el, (d) => tagOf(d) === "math");
    const displayMode =
      hasClass(el, "katex-display") ||
      Boolean(findAncestor(el.parentNode, (p) => hasClass(p, "katex-display"))) ||
      (mathEl ? (attrOf(mathEl, "display") ?? "").toLowerCase() === "block" : false);
    return { latex: annText, displayMode };
  }
  return null;
}

function stripTexDelimiters(raw: string): string {
  const t = raw.trim();
  if (t.startsWith("$$") && t.endsWith("$$") && t.length > 4) return t.slice(2, -2).trim();
  if (t.startsWith("\\[") && t.endsWith("\\]")) return t.slice(2, -2).trim();
  if (t.startsWith("\\(") && t.endsWith("\\)")) return t.slice(2, -2).trim();
  if (t.startsWith("$") && t.endsWith("$") && t.length > 2) return t.slice(1, -1).trim();
  return t;
}

export function formatFormulaSource(formula: ExtractedSelectionFormula): string {
  if (!formula.latex) return formula.mathml ?? "";
  return formula.displayMode ? `$$${formula.latex}$$` : `$${formula.latex}$`;
}

/** Finds the outermost formula host around `node` (prefers `[data-latex]` over inner `.katex`). */
function findFormulaHost(node: Node | null | undefined): Element | null {
  return (
    findAncestor(node, (el) => attrOf(el, "data-latex") !== null) ??
    findAncestor(node, (el) => tagOf(el) === "math") ??
    findAncestor(node, (el) => hasClass(el, "katex-display")) ??
    findAncestor(node, (el) => hasClass(el, "katex"))
  );
}

// ---------------------------------------------------------------------------
// Image detection
// ---------------------------------------------------------------------------

function isCardFigure(el: Element): boolean {
  return tagOf(el) === "figure" && hasClass(el, "card-figure");
}

function isInsideNonContent(el: Element): boolean {
  return Boolean(
    findAncestor(
      el.parentNode,
      (p) => hasClass(p, "katex") || tagOf(p) === "button" || tagOf(p) === "svg",
    ),
  );
}

function readSvgCaption(el: Element): string {
  const label = attrOf(el, "aria-label");
  if (label) return cleanCaption(label);
  const title = findDescendant(el, (d) => tagOf(d) === "title");
  return cleanCaption(title?.textContent ?? "");
}

export function readImageFromElement(el: Element): ExtractedSelectionImage | null {
  const tag = tagOf(el);
  if (isCardFigure(el)) {
    const img = findDescendant(el, (d) => tagOf(d) === "img");
    const figcaption = findDescendant(el, (d) => tagOf(d) === "figcaption");
    const zip = attrOf(el, "data-epub-zip-path") ?? undefined;
    const caption =
      cleanCaption(figcaption?.textContent ?? "") || cleanCaption(img ? attrOf(img, "alt") : "");
    const src = img ? attrOf(img, "src") ?? undefined : undefined;
    if (!zip && !src) return null;
    return {
      imageZipPath: zip || undefined,
      caption: caption || undefined,
      previewSrc: src || undefined,
      element: (img as HTMLImageElement | null) ?? null,
    };
  }
  if (tag === "img") {
    const src = attrOf(el, "src") ?? attrOf(el, "data-src") ?? undefined;
    const fig = findAncestor(el, isCardFigure);
    const zip =
      attrOf(el, "data-epub-zip-path") ?? (fig ? attrOf(fig, "data-epub-zip-path") : null) ?? undefined;
    if (!src && !zip) return null;
    return {
      imageZipPath: zip || undefined,
      caption: cleanCaption(attrOf(el, "alt")) || undefined,
      previewSrc: src || undefined,
      element: el as HTMLImageElement,
    };
  }
  if (tag === "svg") {
    return {
      caption: readSvgCaption(el) || undefined,
      element: el as SVGSVGElement,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fragment walker
// ---------------------------------------------------------------------------

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "aside",
  "nav",
  "main",
  "blockquote",
  "pre",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "figure",
  "figcaption",
  "hr",
  "address",
  "caption",
]);

const SKIP_TAGS = new Set(["script", "style", "template", "noscript", "head", "title"]);

const SKIP_CLASSES = [
  "card-figure-remove",
  "card-figure-ask-btn",
  "card-figure-missing-remove",
  "folio-math-hover-actions",
  "katex-html",
];

const CJK = "\\u2e80-\\u2fff\\u3000-\\u303f\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef";
const CJK_NEWLINE_RE = new RegExp(`([${CJK}])[ \\t\\f\\v]*[\\r\\n]+[ \\t\\f\\v\\r\\n]*(?=[${CJK}])`, "g");
const MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u;

interface WalkState {
  parts: string[];
  formulas: ExtractedSelectionFormula[];
  images: ExtractedSelectionImage[];
  sourceIds: string[];
  plainChars: number;
  inPre: number;
}

function pushBlockBreak(state: WalkState, strong = true): void {
  state.parts.push(strong ? "\n\n" : "\n");
}

function countMeaningful(text: string): number {
  let n = 0;
  for (const ch of text) {
    if (MEANINGFUL_CHAR_RE.test(ch)) n++;
  }
  return n;
}

function addSourceId(state: WalkState, raw: string | null): void {
  const id = raw?.trim();
  if (id && !state.sourceIds.includes(id)) state.sourceIds.push(id);
}

function addSourceIdsFromElement(state: WalkState, el: Element): void {
  const multi = attrOf(el, "data-source-ids");
  if (multi) {
    for (const part of multi.split(",")) {
      addSourceId(state, part);
    }
  }
  addSourceId(state, attrOf(el, "data-source-id"));
}

function collectNestedSourceIds(state: WalkState, node: Node): void {
  for (const child of childrenOf(node)) {
    if (isElement(child)) {
      addSourceIdsFromElement(state, child);
      collectNestedSourceIds(state, child);
    }
  }
}

function walkNode(node: Node, state: WalkState): void {
  const type = node.nodeType;
  if (type === TEXT_NODE || type === CDATA_SECTION_NODE) {
    const raw = node.nodeValue ?? node.textContent ?? "";
    if (!raw) return;
    const text = state.inPre > 0 ? raw : raw.replace(CJK_NEWLINE_RE, "$1").replace(/\s+/g, " ");
    if (!text) return;
    state.parts.push(text);
    state.plainChars += countMeaningful(text);
    return;
  }
  if (type !== ELEMENT_NODE) {
    // Document fragments & documents: walk children
    for (const child of childrenOf(node)) walkNode(child, state);
    return;
  }

  const el = node as Element;
  const tag = tagOf(el);
  if (SKIP_TAGS.has(tag)) return;
  if (attrOf(el, "data-quick-ask-ignore") !== null) return;

  // Citation badges: keep all covered source ids, drop the numeric badge text
  if (hasClass(el, "cite-btn") || tag === "button") {
    addSourceIdsFromElement(state, el);
    collectNestedSourceIds(state, el);
    return;
  }

  if (isFormulaElement(el)) {
    const formula = readFormulaFromElement(el);
    if (formula) {
      state.formulas.push(formula);
      const src = formatFormulaSource(formula);
      if (formula.displayMode) {
        pushBlockBreak(state);
        state.parts.push(src);
        pushBlockBreak(state);
      } else {
        state.parts.push(src);
      }
      return;
    }
    // KaTeX fragments without a TeX source: never leak duplicated glyph text
    if (hasClass(el, "katex") || hasClass(el, "katex-mathml") || hasClass(el, "katex-display")) {
      return;
    }
  }

  if (SKIP_CLASSES.some((cls) => hasClass(el, cls))) return;

  if (isCardFigure(el) || tag === "img" || (tag === "svg" && !isInsideNonContent(el))) {
    const image = readImageFromElement(el);
    if (image) state.images.push(image);
    if (isCardFigure(el)) pushBlockBreak(state);
    return;
  }
  if (tag === "svg") return;

  if (tag === "br") {
    state.parts.push("\n");
    return;
  }

  const isBlock = BLOCK_TAGS.has(tag);
  const isPre = tag === "pre";
  if (isBlock) pushBlockBreak(state, tag !== "li" && tag !== "tr" && tag !== "dt" && tag !== "dd");
  if (isPre) state.inPre++;
  for (const child of childrenOf(el)) walkNode(child, state);
  if (isPre) state.inPre--;
  if (tag === "td" || tag === "th") state.parts.push(" ");
  if (isBlock) pushBlockBreak(state, tag !== "li" && tag !== "tr" && tag !== "dt" && tag !== "dd");
}

export function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00a0]+\n/g, "\n")
    .replace(/\n[ \t\f\v\u00a0]+/g, "\n")
    .replace(/[ \t\f\v]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Serializes a (cloned) DOM subtree into clean text + formula/image/source metadata. */
export function serializeSelectionNodes(root: Node): {
  text: string;
  formulas: ExtractedSelectionFormula[];
  images: ExtractedSelectionImage[];
  sourceIds: string[];
  plainChars: number;
} {
  const state: WalkState = {
    parts: [],
    formulas: [],
    images: [],
    sourceIds: [],
    plainChars: 0,
    inPre: 0,
  };
  walkNode(root, state);
  return {
    text: normalizeExtractedText(state.parts.join("")),
    formulas: state.formulas,
    images: state.images,
    sourceIds: state.sourceIds,
    plainChars: state.plainChars,
  };
}

// ---------------------------------------------------------------------------
// Payload builders
// ---------------------------------------------------------------------------

export function buildFormulaPayload(formula: ExtractedSelectionFormula): SelectionPayload {
  const text = formatFormulaSource(formula);
  return {
    kind: "formula",
    text,
    copyText: formula.latex || formula.mathml || "",
    latex: formula.latex || formula.mathml || "",
    displayMode: formula.displayMode,
    formulas: [formula],
    images: [],
    sourceIds: [],
  };
}

export function buildImagePayload(images: ExtractedSelectionImage[]): SelectionPayload | null {
  const capped = images.slice(0, MAX_QUICK_ASK_IMAGES);
  const first = capped[0];
  if (!first) return null;
  return {
    kind: "image",
    text: first.caption ?? "",
    copyText: capped.map((img) => img.caption ?? "").filter(Boolean).join("\n"),
    formulas: [],
    images: capped,
    sourceIds: [],
    imageZipPath: first.imageZipPath,
    imageCaption: first.caption,
    previewSrc: first.previewSrc,
  };
}

export function buildTextPayload(text: string, sourceIds: string[] = []): SelectionPayload | null {
  const clean = normalizeExtractedText(text);
  if (!clean) return null;
  return {
    kind: "text",
    text: clean,
    copyText: clean,
    formulas: [],
    images: [],
    sourceIds,
  };
}

function classifySerialized(
  serialized: ReturnType<typeof serializeSelectionNodes>,
): SelectionPayload | null {
  const { text, formulas, sourceIds, plainChars } = serialized;
  const images = serialized.images.slice(0, MAX_QUICK_ASK_IMAGES);

  if (images.length === 0 && formulas.length === 1 && plainChars === 0) {
    return buildFormulaPayload(formulas[0]);
  }
  if (images.length > 0 && formulas.length === 0 && plainChars === 0) {
    return buildImagePayload(images);
  }
  if (images.length > 0) {
    return {
      kind: "mixed",
      text,
      copyText: text,
      formulas,
      images,
      sourceIds,
      imageZipPath: images[0].imageZipPath,
      imageCaption: images[0].caption,
      previewSrc: images[0].previewSrc,
    };
  }
  if (!text) return null;
  return { kind: "text", text, copyText: text, formulas, images: [], sourceIds };
}

function collectLiveImageCandidates(range: Range): Array<HTMLImageElement | SVGSVGElement | Element> {
  const common = range.commonAncestorContainer;
  const root = isElement(common) ? common : common.parentNode;
  if (!root || typeof (root as Element).querySelectorAll !== "function") return [];
  const all = Array.from((root as Element).querySelectorAll("figure.card-figure, img, svg"));
  const out: Element[] = [];
  for (const el of all) {
    const tag = tagOf(el);
    if (tag !== "figure" && findAncestor(el.parentNode, isCardFigure)) continue;
    if (tag !== "figure" && isInsideNonContent(el)) continue;
    try {
      if (typeof range.intersectsNode === "function" && !range.intersectsNode(el)) continue;
    } catch {
      continue;
    }
    out.push(el);
  }
  return out;
}

function attachLiveImageElements(range: Range, images: ExtractedSelectionImage[]): void {
  const live = collectLiveImageCandidates(range);
  for (let i = 0; i < images.length && i < live.length; i++) {
    const el = live[i];
    if (isCardFigure(el)) {
      const img = findDescendant(el, (d) => tagOf(d) === "img");
      if (img) images[i].element = img as HTMLImageElement;
    } else {
      images[i].element = el as HTMLImageElement | SVGSVGElement;
    }
  }
}

/** Extracts a clean payload from a live `Range` (summary DOM, peek drawer or EPUB iframe). */
export function extractRangePayload(
  range: Range,
  options: ExtractSelectionOptions = {},
): SelectionPayload | null {
  if (!range || range.collapsed) return null;
  const common = range.commonAncestorContainer;
  if (options.root && !nodeContains(options.root, common)) return null;

  // Selection entirely inside one formula (e.g. dragging across a few KaTeX glyphs)
  const formulaHost = findFormulaHost(common);
  if (formulaHost) {
    const formula = readFormulaFromElement(formulaHost);
    if (formula) return buildFormulaPayload(formula);
  }

  const figureHost = findAncestor(common, isCardFigure);
  if (figureHost) {
    const img = readImageFromElement(figureHost);
    return img ? buildImagePayload([img]) : null;
  }

  const fragment = range.cloneContents();
  const serialized = serializeSelectionNodes(fragment);
  if (options.resolveLiveImages !== false && serialized.images.length > 0) {
    attachLiveImageElements(range, serialized.images);
  }
  return classifySerialized(serialized);
}

export function extractSelectionPayload(
  selection: Selection | null | undefined,
  options: ExtractSelectionOptions = {},
): SelectionPayload | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  let range: Range;
  try {
    range = selection.getRangeAt(0);
  } catch {
    return null;
  }
  return extractRangePayload(range, options);
}

/**
 * Builds a payload for a direct trigger (right-click / hover button) on a formula or image node.
 */
export function extractTargetPayload(target: Element | null | undefined): SelectionPayload | null {
  if (!target) return null;
  const formulaHost = findFormulaHost(target);
  if (formulaHost) {
    const formula = readFormulaFromElement(formulaHost);
    if (formula) return buildFormulaPayload(formula);
  }
  const figure = findAncestor(target, isCardFigure);
  if (figure) {
    const img = readImageFromElement(figure);
    return img ? buildImagePayload([img]) : null;
  }
  const media = findAncestor(target, (el) => {
    const tag = tagOf(el);
    return tag === "img" || (tag === "svg" && !isInsideNonContent(el));
  });
  if (media) {
    const img = readImageFromElement(media);
    return img ? buildImagePayload([img]) : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Rasterization (canvas -> PNG / JPEG data URL)
// ---------------------------------------------------------------------------

function waitForImage(img: HTMLImageElement, timeoutMs = 5000): Promise<boolean> {
  if (img.complete && (img.naturalWidth > 0 || img.width > 0)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      img.removeEventListener("load", onLoad);
      img.removeEventListener("error", onError);
      clearTimeout(timer);
      resolve(ok);
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    img.addEventListener("load", onLoad);
    img.addEventListener("error", onError);
  });
}

function loadImageFromSrc(src: string, timeoutMs = 6000): Promise<HTMLImageElement | null> {
  if (typeof Image === "undefined") return Promise.resolve(null);
  const img = new Image();
  img.decoding = "async";
  const ready = waitForImage(img, timeoutMs);
  img.src = src;
  return ready.then((ok) => (ok ? img : null));
}

function drawToDataUrl(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxDim: number,
  allowUpscale: boolean,
): string | null {
  if (typeof document === "undefined") return null;
  if (!(width > 0) || !(height > 0)) return null;
  const longest = Math.max(width, height);
  let scale = maxDim / longest;
  if (!allowUpscale) scale = Math.min(1, scale);
  else scale = Math.min(scale, 2);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  // White matte so transparent PNG/SVG line art stays legible for multimodal models
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  let url = canvas.toDataURL("image/png");
  if (url.length * 0.75 > JPEG_FALLBACK_BYTES) {
    url = canvas.toDataURL("image/jpeg", 0.88);
  }
  return url.startsWith("data:image/") ? url : null;
}

function isSvgSource(src: string | null | undefined): boolean {
  if (!src) return false;
  const lower = src.trim().toLowerCase();
  return lower.startsWith("data:image/svg+xml") || /\.svgz?(?:[?#].*)?$/.test(lower);
}

/** Rasterizes an image URL (e.g. an EPUB figure's cached `data:image/svg+xml` URL) to PNG. */
export async function extractImageDataUrlFromSrc(
  src: string,
  maxDim = DEFAULT_RASTER_MAX_DIM,
): Promise<string | null> {
  try {
    const img = await loadImageFromSrc(src);
    if (!img) return null;
    const w = img.naturalWidth || img.width || 800;
    const h = img.naturalHeight || img.height || 600;
    return drawToDataUrl(img, w, h, maxDim, isSvgSource(src));
  } catch {
    return null;
  }
}

/**
 * Draws an `<img>` or inline `<svg>` (also inside EPUB iframes) onto an offscreen canvas scaled to
 * `maxDim` on the longest side and exports PNG (JPEG q=0.88 when the PNG exceeds ~3.5MB).
 */
export async function extractImageDataUrlFromElement(
  el: HTMLImageElement | SVGSVGElement,
  maxDim = DEFAULT_RASTER_MAX_DIM,
): Promise<string | null> {
  try {
    const tag = tagOf(el);
    if (tag === "img") {
      const img = el as HTMLImageElement;
      const ok = await waitForImage(img);
      if (!ok) return null;
      const rect = typeof img.getBoundingClientRect === "function" ? img.getBoundingClientRect() : null;
      const w = img.naturalWidth || img.width || rect?.width || 0;
      const h = img.naturalHeight || img.height || rect?.height || 0;
      const svg = isSvgSource(img.currentSrc || img.src);
      try {
        return drawToDataUrl(img, w, h, maxDim, svg);
      } catch {
        // Cross-realm/tainted draw failures: retry through a fresh main-document image
        const src = img.currentSrc || img.src;
        return src ? extractImageDataUrlFromSrc(src, maxDim) : null;
      }
    }
    if (tag === "svg") {
      if (typeof XMLSerializer === "undefined") return null;
      const svgEl = el as SVGSVGElement;
      const clone = svgEl.cloneNode(true) as SVGSVGElement;
      const rect = svgEl.getBoundingClientRect();
      let w = rect.width;
      let h = rect.height;
      const viewBox = attrOf(svgEl, "viewBox")?.split(/[\s,]+/).map(Number);
      if ((!w || !h) && viewBox && viewBox.length === 4) {
        w = viewBox[2];
        h = viewBox[3];
      }
      if (!w || !h) return null;
      if (!attrOf(clone, "xmlns")) clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      if (!attrOf(clone, "width")) clone.setAttribute("width", String(Math.round(w)));
      if (!attrOf(clone, "height")) clone.setAttribute("height", String(Math.round(h)));
      const markup = new XMLSerializer().serializeToString(clone);
      const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
      const img = await loadImageFromSrc(src);
      if (!img) return null;
      return drawToDataUrl(img, w, h, maxDim, true);
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    if (typeof document === "undefined") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.("copy") ?? false;
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Attachment helpers shared by QuickAskOverlay + AiChatPanel
// ---------------------------------------------------------------------------

export const DEFAULT_QUICK_ASK_PROMPTS: Record<ChatAttachmentKind, string> = {
  text: "请解释这段内容",
  formula: "请拆解并推导这个公式",
  image: "请解读这张图",
  mixed: "请结合图文解释",
};

export function defaultPromptForAttachments(
  attachments: Array<Pick<ChatAttachmentInput, "kind">>,
): string {
  if (attachments.length === 0) return DEFAULT_QUICK_ASK_PROMPTS.text;
  const kinds = new Set(attachments.map((a) => a.kind));
  if (kinds.size === 1) return DEFAULT_QUICK_ASK_PROMPTS[attachments[0].kind];
  if (kinds.has("image")) return DEFAULT_QUICK_ASK_PROMPTS.mixed;
  return "请结合这些引用内容解释";
}

export interface AttachmentBuildContext {
  origin: ChatAttachmentOrigin;
  chapterId?: string;
  cardItemId?: string;
  maxDim?: number;
}

let localIdSeq = 0;
export function makeAttachmentLocalId(): string {
  localIdSeq += 1;
  return `qa-${Date.now().toString(36)}-${localIdSeq}`;
}

function needsRaster(image: ExtractedSelectionImage): boolean {
  if (!image.imageZipPath) return true;
  return isSvgSource(image.previewSrc) || isSvgSource(image.imageZipPath);
}

/**
 * Converts a selection payload into pending chat attachments, rasterizing iframe/SVG images to
 * bounded PNG data URLs while letting raster EPUB figures travel by `imageZipPath` (lossless,
 * read by Rust straight from the EPUB archive) with the loaded `src` kept as an instant preview.
 */
export async function payloadToAttachments(
  payload: SelectionPayload,
  ctx: AttachmentBuildContext,
): Promise<PendingChatAttachment[]> {
  const base = {
    sourceOrigin: ctx.origin,
    chapterId: ctx.chapterId || undefined,
    cardItemId: ctx.cardItemId || undefined,
  };
  const out: PendingChatAttachment[] = [];

  if (payload.kind === "formula") {
    out.push({
      ...base,
      localId: makeAttachmentLocalId(),
      kind: "formula",
      latex: payload.latex ?? "",
      displayMode: Boolean(payload.displayMode),
      text: payload.text || undefined,
    });
    return out;
  }

  if ((payload.kind === "text" || payload.kind === "mixed") && payload.text) {
    out.push({
      ...base,
      localId: makeAttachmentLocalId(),
      kind: payload.kind,
      text: payload.text,
      sourceIds: payload.sourceIds.length > 0 ? [...payload.sourceIds] : undefined,
    });
  }

  for (const image of payload.images.slice(0, MAX_QUICK_ASK_IMAGES)) {
    let dataUrl: string | null = null;
    const rasterRequired = needsRaster(image);
    if (rasterRequired) {
      if (image.element) {
        dataUrl = await extractImageDataUrlFromElement(image.element, ctx.maxDim);
      }
      if (!dataUrl && image.previewSrc) {
        if (image.previewSrc.startsWith("data:image/") && !isSvgSource(image.previewSrc)) {
          dataUrl = image.previewSrc;
        } else {
          dataUrl = await extractImageDataUrlFromSrc(image.previewSrc, ctx.maxDim);
        }
      }
    }
    // Iframe images and SVG figures are only sendable as rasterized PNG/JPEG (the backend
    // accepts raster MIME types only and prefers `imageDataUrl` over `imageZipPath`).
    if (rasterRequired && !dataUrl) continue;
    out.push({
      ...base,
      localId: makeAttachmentLocalId(),
      kind: "image",
      imageZipPath: image.imageZipPath,
      imageDataUrl: dataUrl ?? undefined,
      imageCaption: image.caption,
      previewDataUrl: dataUrl ?? image.previewSrc,
    });
  }
  return out;
}

export function attachmentDedupKey(att: Pick<
  PendingChatAttachment,
  "kind" | "text" | "latex" | "imageZipPath" | "imageDataUrl" | "previewDataUrl"
>): string {
  const body =
    att.kind === "formula"
      ? att.latex ?? att.text ?? ""
      : att.kind === "image"
        ? att.imageZipPath ?? att.imageDataUrl?.slice(0, 256) ?? att.previewDataUrl?.slice(0, 256) ?? ""
        : att.text ?? "";
  return `${att.kind}\u001f${body.trim()}`;
}

/** Merges new attachments into an existing list, deduplicating and capping at `max`. */
export function mergePendingAttachments(
  current: PendingChatAttachment[],
  incoming: PendingChatAttachment[],
  max = MAX_PENDING_ATTACHMENTS,
): { list: PendingChatAttachment[]; dropped: number } {
  const list = [...current];
  const seen = new Set(list.map(attachmentDedupKey));
  let dropped = 0;
  for (const att of incoming) {
    const key = attachmentDedupKey(att);
    if (seen.has(key)) continue;
    if (list.length >= max) {
      dropped++;
      continue;
    }
    seen.add(key);
    list.push(att);
  }
  return { list, dropped };
}

export function toChatAttachmentInput(att: PendingChatAttachment): ChatAttachmentInput {
  const { localId: _localId, previewDataUrl: _preview, ...rest } = att;
  const clean: ChatAttachmentInput = { kind: rest.kind, sourceOrigin: rest.sourceOrigin };
  if (rest.text) clean.text = rest.text;
  if (rest.latex) clean.latex = rest.latex;
  if (typeof rest.displayMode === "boolean") clean.displayMode = rest.displayMode;
  if (rest.imageZipPath) clean.imageZipPath = rest.imageZipPath;
  if (rest.imageDataUrl) clean.imageDataUrl = rest.imageDataUrl;
  if (rest.imageCaption) clean.imageCaption = rest.imageCaption;
  if (rest.chapterId) clean.chapterId = rest.chapterId;
  if (rest.cardItemId) clean.cardItemId = rest.cardItemId;
  if (rest.sourceIds && rest.sourceIds.length > 0) clean.sourceIds = [...rest.sourceIds];
  return clean;
}

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Short human preview used in the quick-ask header & pending chips. */
export function describeAttachmentPreview(
  att: Pick<ChatAttachmentInput, "kind" | "text" | "latex" | "imageCaption">,
  max = 28,
): string {
  if (att.kind === "formula") return shorten(att.latex ?? att.text ?? "", max);
  if (att.kind === "image") return shorten(att.imageCaption || "原书插图", max);
  return shorten(att.text ?? "", max);
}

/** Concise session title for a newly created `selection` session. */
export function deriveQuickAskSessionTitle(
  attachments: Array<Pick<ChatAttachmentInput, "kind" | "text" | "latex" | "imageCaption">>,
  question: string,
): string {
  const first = attachments[0];
  if (!first) return shorten(question || "划词提问", 18);
  if (first.kind === "formula") return `公式：${describeAttachmentPreview(first, 16)}`;
  if (first.kind === "image") return `插图：${describeAttachmentPreview(first, 16)}`;
  return `划词：${describeAttachmentPreview(first, 18)}`;
}
