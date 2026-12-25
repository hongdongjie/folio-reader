import type { LinearSectionNavInfo } from "./navigation";

export const FOLIO_SCROLL_NAV_ATTR = "data-folio-scroll-nav";

function createHtmlEl(doc: Document, tag: string): HTMLElement {
  const ns = doc.documentElement?.namespaceURI;
  if (ns && ns !== "http://www.w3.org/1999/xhtml") {
    return doc.createElement(tag);
  }
  return ns
    ? (doc.createElementNS(ns, tag) as HTMLElement)
    : doc.createElement(tag);
}

function createChevronSvg(doc: Document, dir: "left" | "right"): SVGSVGElement {
  const svgNs = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const path = doc.createElementNS(svgNs, "path");
  path.setAttribute("d", dir === "left" ? "m15 18-6-6 6-6" : "m9 18 6-6-6-6");
  svg.appendChild(path);
  return svg;
}

function applyNavState(nav: Element, navInfo: LinearSectionNavInfo): void {
  const prevBtn = nav.querySelector('button[data-folio-nav-dir="prev"]') as HTMLButtonElement | null;
  const nextBtn = nav.querySelector('button[data-folio-nav-dir="next"]') as HTMLButtonElement | null;
  const metaEl = nav.querySelector('[data-folio-nav-meta="true"]') as HTMLElement | null;

  if (prevBtn) {
    prevBtn.disabled = navInfo.prevSectionIndex === null;
    prevBtn.title = navInfo.prevTitle ? `上一页：${navInfo.prevTitle} (A)` : "上一页 (A)";
  }
  if (nextBtn) {
    nextBtn.disabled = navInfo.nextSectionIndex === null;
    nextBtn.title = navInfo.nextTitle ? `下一页：${navInfo.nextTitle} (D)` : "下一页 (D)";
  }
  if (metaEl) {
    metaEl.textContent =
      navInfo.totalLinearSections > 0 && navInfo.currentOrdinal > 0
        ? `第 ${navInfo.currentOrdinal} / ${navInfo.totalLinearSections} 节`
        : "";
  }
}

/**
 * Mounts an in-flow Prev/Next navigation block at the bottom of an EPUB section document
 * as a sibling right after `doc.body` (child of `doc.documentElement`).
 *
 * Placing it outside `doc.body` keeps `foliate-js` CFI / visible-range tree walking
 * (which only traverses `doc.body`) completely unaffected while letting `View.expand()`
 * measure the full height of `doc.documentElement` naturally in scrolled mode.
 */
export function mountInFlowScrollNav(
  doc: Document,
  navInfo: LinearSectionNavInfo,
  onStep: (dir: -1 | 1) => void,
): () => void {
  const root = doc.documentElement;
  if (!root) return () => {};

  const existing = root.querySelector(`[${FOLIO_SCROLL_NAV_ATTR}="true"]`);
  if (existing) existing.remove();

  const nav = createHtmlEl(doc, "nav");
  nav.setAttribute(FOLIO_SCROLL_NAV_ATTR, "true");
  nav.setAttribute("aria-label", "滚动模式翻页导航");

  const prevBtn = createHtmlEl(doc, "button") as HTMLButtonElement;
  prevBtn.setAttribute("type", "button");
  prevBtn.setAttribute("data-folio-nav-dir", "prev");
  prevBtn.setAttribute("aria-label", "上一页");
  prevBtn.appendChild(createChevronSvg(doc, "left"));
  const prevLabel = createHtmlEl(doc, "span");
  prevLabel.textContent = "上一页";
  prevBtn.appendChild(prevLabel);
  const prevKbd = createHtmlEl(doc, "kbd");
  prevKbd.setAttribute("aria-hidden", "true");
  prevKbd.textContent = "A";
  prevBtn.appendChild(prevKbd);

  const meta = createHtmlEl(doc, "span");
  meta.setAttribute("data-folio-nav-meta", "true");

  const nextBtn = createHtmlEl(doc, "button") as HTMLButtonElement;
  nextBtn.setAttribute("type", "button");
  nextBtn.setAttribute("data-folio-nav-dir", "next");
  nextBtn.setAttribute("aria-label", "下一页");
  const nextLabel = createHtmlEl(doc, "span");
  nextLabel.textContent = "下一页";
  nextBtn.appendChild(nextLabel);
  const nextKbd = createHtmlEl(doc, "kbd");
  nextKbd.setAttribute("aria-hidden", "true");
  nextKbd.textContent = "D";
  nextBtn.appendChild(nextKbd);
  nextBtn.appendChild(createChevronSvg(doc, "right"));

  nav.appendChild(prevBtn);
  nav.appendChild(meta);
  nav.appendChild(nextBtn);

  applyNavState(nav, navInfo);

  const stopMouseUp = (e: Event) => {
    e.stopPropagation();
  };
  const onPrevClick = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!prevBtn.disabled) onStep(-1);
  };
  const onNextClick = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!nextBtn.disabled) onStep(1);
  };

  nav.addEventListener("mouseup", stopMouseUp);
  prevBtn.addEventListener("click", onPrevClick);
  nextBtn.addEventListener("click", onNextClick);

  root.appendChild(nav);

  return () => {
    nav.removeEventListener("mouseup", stopMouseUp);
    prevBtn.removeEventListener("click", onPrevClick);
    nextBtn.removeEventListener("click", onNextClick);
    if (nav.parentNode) nav.parentNode.removeChild(nav);
  };
}

/**
 * Updates tooltips/disabled state on an already-mounted in-flow scroll nav
 * (e.g. once async chapter titles finish loading).
 */
export function syncInFlowScrollNav(doc: Document | null | undefined, navInfo: LinearSectionNavInfo): void {
  const nav = doc?.documentElement?.querySelector(`[${FOLIO_SCROLL_NAV_ATTR}="true"]`);
  if (nav) {
    applyNavState(nav, navInfo);
  }
}
