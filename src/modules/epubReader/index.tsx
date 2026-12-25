import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ListTree, Sparkles, Trash2, Type } from "lucide-react";
import type { Book, Chapter, Highlight, TypographySettings } from "@/contracts/domain";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";
import { useAppStore } from "@/stores/appStore";
import { notifyToast, useFolioBus } from "@/components/folioUiBus";
import {
  handleGlobalKeyDown,
  resolveCitationPeekCloseShortcut,
} from "@/components/shortcuts";
import { PREVIEW_BOOKS, PREVIEW_CHAPTERS } from "@/components/previewData";
import {
  QuickAskOverlay,
  getRangeAnchorRect,
  isQuickAskInteractiveTarget,
  offsetAnchorRect,
  resolveQuickAskTargetLabels,
  toAnchorRect,
  type QuickAskAnchorRect,
  type QuickAskMode,
  type QuickAskOpenState,
} from "@/components/QuickAskOverlay";
import {
  buildTextPayload,
  extractSelectionPayload,
  extractTargetPayload,
  type SelectionPayload,
} from "@/lib/selectionExtract";
import { AiChatPanel } from "@/modules/aiChat";
import type {
  FoliateDrawAnnotationDetail,
  FoliateLoadDetail,
  FoliateRelocateDetail,
  FoliateShowAnnotationDetail,
  FoliateViewElement,
} from "foliate-js/view.js";
import { CitationPeekDrawer } from "./CitationPeekDrawer";
import { TypographyPopover } from "./TypographyPopover";
import {
  getLinearSectionNavInfo,
  getRelocateSectionIndex,
  matchChapterForRelocate,
  normalizeTocLabel,
  resolveAdjacentEpubChapterTarget,
  resolveChapterNavTarget,
  resolveEpubChapterNavigationDelta,
  resolveEpubNavTarget,
  scoreHrefPathMatch,
} from "./navigation";
import {
  FOLIO_SCROLL_NAV_ATTR,
  mountInFlowScrollNav,
  syncInFlowScrollNav,
} from "./scrollNavDom";

export { CitationPeekDrawer };

const HIGHLIGHT_COLOR_HEX: Record<Highlight["color"], string> = {
  amber: "#F4DC86",
  sage: "#B9D4B0",
  sky: "#B8D7EE",
};

function buildFoliateCss(typography: TypographySettings): string {
  const isLight = typography.theme === "light";
  const isScrolled = typography.epubLayout === "scroll";
  const bg = isLight ? "#FFFFFF" : "#F9F8F5";
  const ink = "#37352F";
  const mutedInk = isLight ? "#95938D" : "#928D84";
  const link = isLight ? "#2E7FB8" : "#5E8253";
  const navBtnBg = isLight ? "#F7F7F5" : "#F3EFE9";
  const navBtnBorder = isLight ? "#E6E6E4" : "#E3DCD4";
  const navBtnHoverBg = isLight ? "#E9E9E8" : "#E8E1DC";
  const navBtnHoverBorder = isLight ? "#D5D5D2" : "#D5CCC2";
  const navKbdBg = isLight ? "#EFEFED" : "#EAE4DC";
  const uiSansStack =
    '"HarmonyOS Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
  const fontStack =
    typography.fontFamily === "sans"
      ? uiSansStack
      : '"Source Han Serif SC", "Noto Serif SC", "Songti SC", Georgia, serif';

  return `
    @namespace epub "http://www.idpf.org/2007/ops";
    :root {
      --theme-bg-color: ${bg};
      color-scheme: light;
    }
    html, body {
      background: ${bg} !important;
      color: ${ink} !important;
      font-family: ${fontStack} !important;
      font-size: ${typography.fontSize}px !important;
      line-height: ${typography.lineHeight} !important;
      text-autospace: normal;
      text-spacing-trim: trim-start;
      -webkit-font-smoothing: antialiased;
    }
    p, li, blockquote, dd {
      line-height: ${typography.lineHeight} !important;
      text-wrap: pretty;
      text-align: justify;
    }
    h1, h2, h3, h4 {
      text-wrap: balance;
      color: ${ink};
    }
    a:link, a:visited {
      color: ${link};
    }
    img, svg {
      max-width: 100%;
      height: auto;
    }
    pre, pre.folio-code-block {
      background: ${isLight ? "#F7F7F5" : "#F3EFE9"} !important;
      border: 1px solid ${navBtnBorder} !important;
      border-radius: 6px !important;
      padding: 10px 12px !important;
      overflow-x: auto !important;
      white-space: pre-wrap !important;
      word-break: break-word !important;
      font-family: "JetBrains Mono", "Cascadia Code", Consolas, monospace !important;
      font-size: 0.86em !important;
      line-height: 1.55 !important;
      text-align: left !important;
      text-indent: 0 !important;
    }
    code {
      font-family: "JetBrains Mono", "Cascadia Code", Consolas, monospace !important;
      font-size: 0.88em;
      background: ${isLight ? "#F3F3F1" : "#EFEAE2"};
      padding: 0.1em 0.3em;
      border-radius: 4px;
    }
    pre code {
      background: transparent !important;
      padding: 0 !important;
      font-size: inherit !important;
    }
    blockquote {
      border-left: 3px solid ${navBtnHoverBorder} !important;
      background: ${isLight ? "#FAFAFA" : "#F5F1EB"} !important;
      padding: 6px 14px !important;
      margin: 12px 0 !important;
      border-radius: 0 6px 6px 0 !important;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 14px 0;
      font-size: 0.92em;
      line-height: 1.5;
    }
    th, td {
      border: 1px solid ${navBtnBorder};
      padding: 6px 10px;
      text-align: left;
    }
    th {
      background: ${isLight ? "#F5F5F3" : "#F2EDE6"};
      font-weight: 600;
    }
    figure {
      margin: 14px 0;
      text-align: center;
    }
    figcaption {
      color: ${mutedInk};
      font-size: 0.86em;
      text-align: center !important;
      margin-top: 6px;
    }
    math {
      font-size: 1.02em;
    }
    .folio-math-block {
      text-align: center !important;
      overflow-x: auto;
      margin: 14px 0;
    }
    [${FOLIO_SCROLL_NAV_ATTR}="true"] {
      display: ${isScrolled ? "flex" : "none"} !important;
      align-items: center !important;
      justify-content: space-between !important;
      gap: 12px !important;
      box-sizing: border-box !important;
      width: 100% !important;
      max-width: ${typography.pageWidth}px !important;
      margin: 0 auto !important;
      padding: 48px 0 12px !important;
      border: none !important;
      background: transparent !important;
      clear: both !important;
      writing-mode: horizontal-tb !important;
      direction: ltr !important;
      user-select: none !important;
      -webkit-user-select: none !important;
      font-family: ${uiSansStack} !important;
      line-height: 1.2 !important;
      text-indent: 0 !important;
    }
    [${FOLIO_SCROLL_NAV_ATTR}="true"] button {
      appearance: none !important;
      -webkit-appearance: none !important;
      height: 30px !important;
      padding: 0 13px !important;
      margin: 0 !important;
      border-radius: 8px !important;
      border: 1px solid ${navBtnBorder} !important;
      background: ${navBtnBg} !important;
      color: ${ink} !important;
      font-family: inherit !important;
      font-size: 12px !important;
      font-weight: 500 !important;
      line-height: 1 !important;
      text-indent: 0 !important;
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      gap: 5px !important;
      cursor: pointer !important;
      white-space: nowrap !important;
      flex-shrink: 0 !important;
      transition: background 130ms ease, border-color 130ms ease, opacity 130ms ease !important;
    }
    [${FOLIO_SCROLL_NAV_ATTR}="true"] button:hover:not(:disabled) {
      background: ${navBtnHoverBg} !important;
      border-color: ${navBtnHoverBorder} !important;
    }
    [${FOLIO_SCROLL_NAV_ATTR}="true"] button:disabled {
      opacity: 0.36 !important;
      cursor: not-allowed !important;
    }
    [${FOLIO_SCROLL_NAV_ATTR}="true"] [data-folio-nav-meta="true"] {
      font-size: 11.5px !important;
      font-weight: 400 !important;
      color: ${mutedInk} !important;
      font-variant-numeric: tabular-nums !important;
      text-align: center !important;
      text-indent: 0 !important;
      white-space: nowrap !important;
    }
    [${FOLIO_SCROLL_NAV_ATTR}="true"] svg {
      width: 14px !important;
      height: 14px !important;
      display: block !important;
      flex-shrink: 0 !important;
    }
    [${FOLIO_SCROLL_NAV_ATTR}="true"] kbd {
      font-family: inherit !important;
      font-size: 10px !important;
      font-weight: 500 !important;
      line-height: 1 !important;
      padding: 2px 4.5px !important;
      margin: 0 !important;
      border: none !important;
      border-radius: 4px !important;
      background: ${navKbdBg} !important;
      color: ${mutedInk} !important;
      box-shadow: none !important;
    }
  `;
}

function applyFoliateLayout(view: FoliateViewElement, typography: TypographySettings): void {
  const renderer = view.renderer;
  if (!renderer) return;
  const isScrolled = typography.epubLayout === "scroll";
  const maxCols = typography.epubLayout === "paginated-double" ? "2" : "1";
  // Apply styles before layout attributes so `render()` / `expand()` measures updated visibility immediately.
  renderer.setStyles?.(buildFoliateCss(typography));
  renderer.setAttribute("flow", isScrolled ? "scrolled" : "paginated");
  renderer.setAttribute("max-column-count", maxCols);
  renderer.setAttribute("max-inline-size", `${typography.pageWidth}px`);
  renderer.setAttribute("gap", typography.epubLayout === "paginated-double" ? "7%" : "5%");
  renderer.setAttribute("margin", "32px");
}

interface EpubSelectionHighlightInfo {
  quote: string;
  cfiRange: string | null;
  sectionIndex: number;
}

interface EpubQuickAskState extends QuickAskOpenState {
  /** Present for plain text selections so the pill can offer 「高亮」 */
  highlight: EpubSelectionHighlightInfo | null;
}

interface EpubImageHoverState {
  rect: QuickAskAnchorRect;
  el: Element;
}

const MIN_ASKABLE_IMAGE_WIDTH = 80;
const MIN_ASKABLE_IMAGE_HEIGHT = 60;

interface ActiveHighlightPopover {
  highlight: Highlight;
  x: number;
  y: number;
}

export function EpubReaderModule({ bookId }: { bookId: string }) {
  const {
    tocOpen,
    aiPanelOpen,
    peekCitation,
    typoPopoverOpen,
    toggleToc,
    toggleTypoPopover,
    setTypoPopoverOpen,
    setBookScreen,
    setAiPanelOpen,
    setFindBarOpen,
    dismissTopOverlay,
  } = useAppStore();

  const typography = useFolioBus((s) => s.typography);
  const patchTypography = useFolioBus((s) => s.patchTypography);
  const epubNavTarget = useFolioBus((s) => s.epubNavTarget);
  const clearEpubNav = useFolioBus((s) => s.clearEpubNav);
  const bumpFindFocusNonce = useFolioBus((s) => s.bumpFindFocusNonce);

  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [currentChapterLabel, setCurrentChapterLabel] = useState<string>("");
  const [currentChapterId, setCurrentChapterId] = useState<string | null>(null);
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(() => isTauriRuntime());
  const [loadError, setLoadError] = useState<string | null>(null);

  const [quickAsk, setQuickAsk] = useState<EpubQuickAskState | null>(null);
  const [imageHover, setImageHover] = useState<EpubImageHoverState | null>(null);
  const [activeHighlight, setActiveHighlight] = useState<ActiveHighlightPopover | null>(null);
  const [previewHighlightVisible, setPreviewHighlightVisible] = useState(true);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<FoliateViewElement | null>(null);
  const pendingTocChapterRef = useRef<Chapter | null>(null);
  const navBusyRef = useRef<boolean>(false);
  const highlightsRef = useRef<Highlight[]>([]);
  const chaptersRef = useRef<Chapter[]>([]);
  const typographyRef = useRef<TypographySettings>(typography);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentChapterIdRef = useRef<string | null>(null);
  const loadingRef = useRef<boolean>(loading);
  const loadErrorRef = useRef<string | null>(loadError);
  const quickAskModeRef = useRef<QuickAskMode | null>(null);
  const hoverHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stepEpubChapterRef = useRef<
    (dir: -1 | 1, fallbackSectionIndex?: number | null, showBoundaryToast?: boolean) => void
  >(() => {});
  const handleEpubChapterKeyDownRef = useRef<
    (event: KeyboardEvent, fallbackSectionIndex?: number | null) => void
  >(() => {});

  highlightsRef.current = highlights;
  chaptersRef.current = chapters;
  typographyRef.current = typography;
  currentChapterIdRef.current = currentChapterId;
  loadingRef.current = loading;
  loadErrorRef.current = loadError;

  const openEpubQuickAsk = useCallback(
    (
      payload: SelectionPayload,
      anchorRect: QuickAskAnchorRect,
      initialMode: QuickAskMode,
      anchorRange: Range | null,
      highlight: EpubSelectionHighlightInfo | null,
    ) => {
      setActiveHighlight(null);
      setImageHover(null);
      quickAskModeRef.current = initialMode;
      setQuickAsk({
        key: Date.now() + Math.random(),
        payload,
        anchorRect,
        initialMode,
        anchorRange,
        highlight: payload.kind === "text" || payload.kind === "mixed" ? highlight : null,
        context: {
          bookId,
          origin: "epub_reader",
          chapterId: currentChapterIdRef.current ?? undefined,
        },
      });
    },
    [bookId],
  );
  const openEpubQuickAskRef = useRef(openEpubQuickAsk);
  openEpubQuickAskRef.current = openEpubQuickAsk;

  const closeQuickAsk = useCallback(() => {
    quickAskModeRef.current = null;
    setQuickAsk(null);
  }, []);

  const cancelHoverHide = useCallback(() => {
    if (hoverHideTimerRef.current) {
      clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
  }, []);

  const scheduleHoverHide = useCallback(() => {
    if (hoverHideTimerRef.current) clearTimeout(hoverHideTimerRef.current);
    hoverHideTimerRef.current = setTimeout(() => {
      hoverHideTimerRef.current = null;
      setImageHover(null);
    }, 260);
  }, []);

  useEffect(() => {
    return () => {
      if (hoverHideTimerRef.current) clearTimeout(hoverHideTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setQuickAsk(null);
    setImageHover(null);
  }, [bookId]);

  // Load book metadata, chapters, and highlights
  useEffect(() => {
    let cancelled = false;
    if (!isTauriRuntime()) {
      const b = PREVIEW_BOOKS.find((x) => x.id === bookId) ?? PREVIEW_BOOKS[2] ?? PREVIEW_BOOKS[0];
      const chs = PREVIEW_CHAPTERS[bookId] ?? [];
      setBook(b);
      setChapters(chs);
      setCurrentChapterId(chs[0]?.id ?? null);
      setCurrentChapterLabel(chs[0]?.title ?? "第 7 章 · 射手与农场主");
      setProgressPercent(Math.round((b.readingProgress <= 1 ? b.readingProgress * 100 : b.readingProgress) || 24));
      setLoading(false);
      return;
    }

    Promise.all([
      callIpc("books_get", { bookId }),
      callIpc("book_chapters_list", { bookId }),
      callIpc("highlights_list", { bookId }),
    ])
      .then(([b, chs, hls]) => {
        if (cancelled) return;
        setBook(b);
        setChapters(chs);
        setHighlights(hls);
        if (b) {
          setProgressPercent(
            Math.round((b.readingProgress <= 1 ? b.readingProgress * 100 : b.readingProgress) || 0),
          );
          if (b.lastView !== "epub") {
            void callIpc("books_update_meta", { bookId, lastView: "epub" }).catch(() => {});
          }
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadError(String(err));
      });

    return () => {
      cancelled = true;
    };
  }, [bookId]);

  // Mount & initialize foliate-js view in Tauri runtime
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let mountedView: FoliateViewElement | null = null;
    const docCleanups: Array<() => void> = [];

    const initFoliate = async () => {
      setLoading(true);
      setLoadError(null);
      setCurrentChapterId(null);
      pendingTocChapterRef.current = null;
      navBusyRef.current = false;
      try {
        const [, overlayerMod, bytes, bookMeta] = await Promise.all([
          import("foliate-js/view.js"),
          import("foliate-js/overlayer.js"),
          callIpc("books_read_epub_bytes", { bookId }),
          callIpc("books_get", { bookId }),
        ]);

        if (disposed || !hostRef.current) return;
        const { Overlayer } = overlayerMod;
        const epubFile = new File(
          [new Uint8Array(bytes)],
          `${bookMeta?.title || bookId}.epub`,
          { type: "application/epub+zip" },
        );

        const view = document.createElement("foliate-view") as FoliateViewElement;
        view.style.position = "absolute";
        view.style.inset = "0";
        view.style.width = "100%";
        view.style.height = "100%";
        view.style.display = "block";
        hostRef.current.innerHTML = "";
        hostRef.current.appendChild(view);
        mountedView = view;
        viewRef.current = view;

        await view.open(epubFile);
        if (disposed) {
          view.close();
          return;
        }

        applyFoliateLayout(view, typographyRef.current);

        // Draw highlights when section overlay is created
        view.addEventListener("create-overlay", () => {
          for (const hl of highlightsRef.current) {
            void view
              .addAnnotation({ value: hl.cfiRange, color: hl.color, id: hl.id })
              .catch(() => {});
          }
        });

        view.addEventListener("draw-annotation", (ev) => {
          const detail = (ev as CustomEvent<FoliateDrawAnnotationDetail>).detail;
          const colorKey = (detail.annotation.color as Highlight["color"]) || "amber";
          detail.draw(Overlayer.highlight, {
            color: HIGHLIGHT_COLOR_HEX[colorKey] ?? HIGHLIGHT_COLOR_HEX.amber,
          });
        });

        view.addEventListener("show-annotation", (ev) => {
          const detail = (ev as CustomEvent<FoliateShowAnnotationDetail>).detail;
          const matched = highlightsRef.current.find((h) => h.cfiRange === detail.value);
          if (!matched || !stageRef.current) return;
          const stageRect = stageRef.current.getBoundingClientRect();
          setQuickAsk(null);
          setActiveHighlight({
            highlight: matched,
            x: stageRect.width / 2,
            y: 68,
          });
        });

        view.addEventListener("relocate", (ev) => {
          const detail = (ev as CustomEvent<FoliateRelocateDetail>).detail;
          if (quickAskModeRef.current === "pill") {
            quickAskModeRef.current = null;
            setQuickAsk(null);
          }
          setImageHover(null);
          setActiveHighlight(null);

          const frac = typeof detail.fraction === "number" ? detail.fraction : 0;
          setProgressPercent(Math.max(0, Math.min(100, Math.round(frac * 100))));

          const matchedChap = matchChapterForRelocate(chaptersRef.current, detail, view.book);
          if (matchedChap) {
            setCurrentChapterId(matchedChap.id);
            setCurrentChapterLabel(matchedChap.title);
          } else if (detail.tocItem?.label) {
            setCurrentChapterLabel(normalizeTocLabel(detail.tocItem.label));
          }

          if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
          const cfi = detail.cfi ?? null;
          saveTimerRef.current = setTimeout(() => {
            void callIpc("books_update_meta", {
              bookId,
              lastView: "epub",
              readingProgress: Number(frac.toFixed(4)),
              epubCfi: cfi,
            }).catch(() => {});
          }, 600);
        });

        view.addEventListener("load", (ev) => {
          const { doc, index } = (ev as CustomEvent<FoliateLoadDetail>).detail;

          const navInfo = getLinearSectionNavInfo(view.book, index, chaptersRef.current);
          const cleanupScrollNav = mountInFlowScrollNav(doc, navInfo, (dir) => {
            stepEpubChapterRef.current(dir, index, false);
          });

          const frameRectOf = () => {
            const frameEl = doc.defaultView?.frameElement as HTMLElement | null | undefined;
            return frameEl?.getBoundingClientRect() ?? null;
          };
          const isScrollNavTarget = (el: Element | null | undefined) =>
            Boolean(el?.closest?.(`[${FOLIO_SCROLL_NAV_ATTR}]`));

          const onMouseUp = (e: MouseEvent) => {
            if (e.button !== 0) return;
            if (isScrollNavTarget(e.target as Element | null)) return;
            // Read after click-to-collapse selection changes settle
            setTimeout(() => {
              const sel = doc.getSelection();
              if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
              const range = sel.getRangeAt(0);
              const payload = extractSelectionPayload(sel, {
                root: doc.body ?? doc.documentElement,
              });
              const innerRect = getRangeAnchorRect(range);
              if (!payload || !innerRect) return;
              const quote = sel.toString().trim() || payload.text;
              let cfiRange: string | null = null;
              if (quote) {
                try {
                  cfiRange = view.getCFI(index, range);
                } catch {
                  cfiRange = null;
                }
              }
              openEpubQuickAskRef.current(
                payload,
                offsetAnchorRect(innerRect, frameRectOf()),
                "pill",
                range.cloneRange(),
                quote ? { quote, cfiRange, sectionIndex: index } : null,
              );
            }, 0);
          };

          const onMouseDown = () => {
            // Clicks inside the iframe never reach the main document's outside-click listener
            if (useAppStore.getState().quickAskDismiss) {
              quickAskModeRef.current = null;
              setQuickAsk(null);
            }
          };

          const onContextMenu = (e: MouseEvent) => {
            const target = e.target as Element | null;
            if (!target || isScrollNavTarget(target)) return;
            const host = target.closest?.("math, img, svg") ?? null;
            if (!host) return;
            const payload = extractTargetPayload(host);
            if (!payload) return;
            e.preventDefault();
            openEpubQuickAskRef.current(
              payload,
              offsetAnchorRect(toAnchorRect(host.getBoundingClientRect()), frameRectOf()),
              "expanded",
              null,
              null,
            );
          };

          const onMouseOver = (e: MouseEvent) => {
            const target = e.target as Element | null;
            const media = target?.closest?.("img, svg") ?? null;
            if (!media || isScrollNavTarget(media) || media.closest("button, a[href]")) {
              scheduleHoverHide();
              return;
            }
            const r = media.getBoundingClientRect();
            if (r.width < MIN_ASKABLE_IMAGE_WIDTH || r.height < MIN_ASKABLE_IMAGE_HEIGHT) {
              scheduleHoverHide();
              return;
            }
            cancelHoverHide();
            const rect = offsetAnchorRect(toAnchorRect(r), frameRectOf());
            setImageHover((prev) =>
              prev &&
              prev.el === media &&
              prev.rect.top === rect.top &&
              prev.rect.right === rect.right
                ? prev
                : { rect, el: media },
            );
          };

          const onDocMouseLeave = () => scheduleHoverHide();

          const onDocScroll = () => {
            setImageHover(null);
            if (quickAskModeRef.current === "pill") {
              quickAskModeRef.current = null;
              setQuickAsk(null);
            }
          };

          const onIframeKeyDown = (e: KeyboardEvent) => {
            const uiState = useAppStore.getState();
            const closePeekAction = resolveCitationPeekCloseShortcut(e, {
              peekOpen: Boolean(uiState.peekCitation),
              blockedByHigherOverlay: uiState.findBarOpen || uiState.settingsOpen,
            });
            if (closePeekAction) {
              e.preventDefault();
              if (closePeekAction === "close") {
                uiState.closeCitationPeek();
              }
              return;
            }
            if (
              handleGlobalKeyDown(e, {
                openFindBar: () => {
                  setFindBarOpen(true);
                  bumpFindFocusNonce();
                },
                dismissTopOverlay,
              })
            ) {
              return;
            }
            handleEpubChapterKeyDownRef.current(e, index);
          };

          const onDocClick = () => {
            setTypoPopoverOpen(false);
          };

          doc.addEventListener("mouseup", onMouseUp);
          doc.addEventListener("mousedown", onMouseDown);
          doc.addEventListener("contextmenu", onContextMenu);
          doc.addEventListener("mouseover", onMouseOver);
          doc.documentElement?.addEventListener("mouseleave", onDocMouseLeave);
          doc.addEventListener("scroll", onDocScroll, true);
          doc.addEventListener("keydown", onIframeKeyDown);
          doc.addEventListener("click", onDocClick);
          docCleanups.push(() => {
            cleanupScrollNav();
            doc.removeEventListener("mouseup", onMouseUp);
            doc.removeEventListener("mousedown", onMouseDown);
            doc.removeEventListener("contextmenu", onContextMenu);
            doc.removeEventListener("mouseover", onMouseOver);
            doc.documentElement?.removeEventListener("mouseleave", onDocMouseLeave);
            doc.removeEventListener("scroll", onDocScroll, true);
            doc.removeEventListener("keydown", onIframeKeyDown);
            doc.removeEventListener("click", onDocClick);
          });
        });

        const pendingTocChapter = pendingTocChapterRef.current;
        pendingTocChapterRef.current = null;
        const pendingNav = useFolioBus.getState().epubNavTarget;

        if (pendingTocChapter) {
          const tocTarget = resolveChapterNavTarget(
            view.book,
            pendingTocChapter,
            chaptersRef.current,
          );
          if (tocTarget !== null) {
            await view.goTo(tocTarget);
          } else {
            await view.init({ lastLocation: bookMeta?.epubCfi ?? undefined, showTextStart: true });
          }
        } else if (pendingNav && pendingNav.bookId === bookId) {
          const resolvedPending = resolveEpubNavTarget(view.book, pendingNav);
          if (resolvedPending !== null) {
            await view.goTo(resolvedPending);
          } else {
            await view.init({ lastLocation: bookMeta?.epubCfi ?? undefined, showTextStart: true });
          }
          clearEpubNav();
        } else {
          await view.init({ lastLocation: bookMeta?.epubCfi ?? undefined, showTextStart: true });
        }
        if (!disposed) setLoading(false);
      } catch (err) {
        if (!disposed) {
          setLoadError(String(err));
          setLoading(false);
        }
      }
    };

    void initFoliate();

    return () => {
      disposed = true;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      for (const cleanup of docCleanups) cleanup();
      if (mountedView) {
        try {
          mountedView.close();
          mountedView.remove();
        } catch {
          // ignore teardown errors
        }
      }
      if (viewRef.current === mountedView) {
        viewRef.current = null;
      }
    };
  }, [
    bookId,
    clearEpubNav,
    dismissTopOverlay,
    setFindBarOpen,
    setTypoPopoverOpen,
    bumpFindFocusNonce,
    cancelHoverHide,
    scheduleHoverHide,
  ]);

  // Live-update foliate-js styles & layout whenever typography or theme changes
  useEffect(() => {
    if (!viewRef.current) return;
    applyFoliateLayout(viewRef.current, typography);
  }, [typography]);

  // Sync active TOC item and in-flow scroll nav tooltips once chapters finish loading
  useEffect(() => {
    if (chapters.length === 0) return;
    const view = viewRef.current;
    if (!view) return;
    if (view.lastLocation) {
      const matched = matchChapterForRelocate(chapters, view.lastLocation, view.book);
      if (matched) {
        setCurrentChapterId((prev) => prev ?? matched.id);
        setCurrentChapterLabel((prev) => prev || matched.title);
      }
    }
    const contents = view.renderer?.getContents() ?? [];
    for (const item of contents) {
      syncInFlowScrollNav(
        item.doc,
        getLinearSectionNavInfo(view.book, item.index, chapters),
      );
    }
  }, [chapters]);

  // Respond to external EPUB navigation requests (from Citation Peek "展开完整原文" or FindBar)
  useEffect(() => {
    if (!epubNavTarget || epubNavTarget.bookId !== bookId) return;
    const view = viewRef.current;
    if (!view?.book) return;
    const target = resolveEpubNavTarget(view.book, epubNavTarget);
    if (target !== null) {
      void view.goTo(target).catch(() => {});
    }
    clearEpubNav();
  }, [epubNavTarget, bookId, clearEpubNav]);

  const handleLayoutChange = (layout: TypographySettings["epubLayout"]) => {
    void patchTypography({ epubLayout: layout });
  };

  const handleCreateHighlight = useCallback(async () => {
    const info = quickAsk?.highlight;
    if (!info) return;
    const { quote, cfiRange, sectionIndex } = info;
    const sectionId = viewRef.current?.book?.sections?.[sectionIndex]?.id;
    const matchedChap =
      (sectionId
        ? chapters.find((c) => scoreHrefPathMatch(sectionId, c.spineHref) > 0)
        : undefined) ??
      chapters.find((c) => c.id === currentChapterId) ??
      chapters.find((c) => c.spineIndex === sectionIndex) ??
      chapters[0];

    if (!isTauriRuntime()) {
      setPreviewHighlightVisible(true);
      closeQuickAsk();
      notifyToast("已添加轻量高亮");
      return;
    }
    if (!cfiRange) {
      notifyToast("无法计算选中位置 CFI");
      return;
    }
    try {
      const created = await callIpc("highlights_create", {
        bookId,
        chapterId: matchedChap?.id ?? `spine-${sectionIndex}`,
        cfiRange,
        quote,
        color: "amber",
      });
      setHighlights((prev) => [...prev, created]);
      await viewRef.current?.addAnnotation({
        value: created.cfiRange,
        color: created.color,
        id: created.id,
      });
      viewRef.current?.deselect();
      closeQuickAsk();
      notifyToast("已添加轻量高亮");
    } catch (err) {
      notifyToast(`添加高亮失败：${String(err)}`);
    }
  }, [quickAsk, chapters, currentChapterId, bookId, closeQuickAsk]);

  const handleAskAiHighlight = (hl: ActiveHighlightPopover) => {
    const payload = buildTextPayload(hl.highlight.quote);
    const stageRect = stageRef.current?.getBoundingClientRect();
    if (!payload) return;
    const x = (stageRect?.left ?? 0) + hl.x;
    const y = (stageRect?.top ?? 0) + hl.y;
    openEpubQuickAsk(payload, { left: x, right: x, top: y, bottom: y + 4 }, "expanded", null, null);
  };

  const handleAskImageHover = () => {
    if (!imageHover) return;
    const payload = extractTargetPayload(imageHover.el);
    if (!payload) return;
    openEpubQuickAsk(payload, imageHover.rect, "expanded", null, null);
  };

  const handleDeleteHighlight = async (hl: Highlight) => {
    if (!isTauriRuntime()) {
      setPreviewHighlightVisible(false);
      setActiveHighlight(null);
      notifyToast("已删除高亮");
      return;
    }
    try {
      await callIpc("highlights_delete", { highlightId: hl.id });
      setHighlights((prev) => prev.filter((item) => item.id !== hl.id));
      await viewRef.current?.deleteAnnotation({ value: hl.cfiRange, id: hl.id });
      setActiveHighlight(null);
      notifyToast("已删除高亮");
    } catch (err) {
      notifyToast(`删除高亮失败：${String(err)}`);
    }
  };

  const handleTocJump = useCallback((chapter: Chapter) => {
    setCurrentChapterId(chapter.id);
    setCurrentChapterLabel(chapter.title);
    if (!isTauriRuntime()) {
      previewScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    const view = viewRef.current;
    if (!view?.book) {
      pendingTocChapterRef.current = chapter;
      return;
    }
    const target = resolveChapterNavTarget(view.book, chapter, chaptersRef.current);
    if (target !== null) {
      void view.goTo(target).catch(() => {
        notifyToast(`无法跳转到「${chapter.title}」`);
      });
    } else {
      notifyToast(`未能在正文中定位「${chapter.title}」`);
    }
  }, []);

  const isPaginated = typography.epubLayout !== "scroll";

  const previewScrollNavInfo = useMemo(() => {
    const idx = chapters.findIndex((c) => c.id === currentChapterId);
    const cur = idx >= 0 ? idx : chapters.length > 0 ? 0 : -1;
    return {
      prevIndex: cur > 0 ? cur - 1 : null,
      nextIndex: cur >= 0 && cur + 1 < chapters.length ? cur + 1 : null,
      currentOrdinal: cur >= 0 ? cur + 1 : 0,
      total: chapters.length,
      prevTitle: cur > 0 ? chapters[cur - 1]?.title ?? null : null,
      nextTitle: cur >= 0 && cur + 1 < chapters.length ? chapters[cur + 1]?.title ?? null : null,
    };
  }, [chapters, currentChapterId]);

  const handlePreviewScrollStep = useCallback(
    (dir: -1 | 1, showBoundaryToast = false) => {
      const targetIdx =
        dir < 0 ? previewScrollNavInfo.prevIndex : previewScrollNavInfo.nextIndex;
      if (targetIdx === null) {
        if (showBoundaryToast) {
          notifyToast(dir < 0 ? "已经是第一章了" : "已经是最后一章了", 1800);
        }
        return;
      }
      const nextChap = chapters[targetIdx];
      if (nextChap) {
        setCurrentChapterId(nextChap.id);
        setCurrentChapterLabel(nextChap.title);
        previewScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      }
    },
    [previewScrollNavInfo.prevIndex, previewScrollNavInfo.nextIndex, chapters],
  );

  const stepEpubChapter = useCallback(
    (dir: -1 | 1, fallbackSectionIndex?: number | null, showBoundaryToast = false) => {
      if (loadingRef.current || loadErrorRef.current) return;
      setTypoPopoverOpen(false);
      setActiveHighlight(null);
      setImageHover(null);

      if (!isTauriRuntime()) {
        handlePreviewScrollStep(dir, showBoundaryToast);
        return;
      }

      if (navBusyRef.current) return;
      const view = viewRef.current;
      if (!view?.book) return;

      const contentsIndex = view.renderer?.getContents?.()?.[0]?.index;
      const relocateIndex = view.lastLocation
        ? getRelocateSectionIndex(view.lastLocation)
        : null;
      const currentSectionIndex =
        typeof contentsIndex === "number"
          ? contentsIndex
          : (relocateIndex ?? fallbackSectionIndex ?? null);

      const resolved = resolveAdjacentEpubChapterTarget(
        view.book,
        currentSectionIndex,
        chaptersRef.current,
        currentChapterIdRef.current,
        dir,
      );
      if (!resolved) {
        if (showBoundaryToast) {
          notifyToast(dir < 0 ? "已经是第一章了" : "已经是最后一章了", 1800);
        }
        return;
      }

      if (resolved.chapterId) {
        setCurrentChapterId(resolved.chapterId);
        if (resolved.title) {
          setCurrentChapterLabel(resolved.title);
        }
      }

      navBusyRef.current = true;
      void view
        .goTo(resolved.target)
        .catch(() => {
          notifyToast(dir < 0 ? "跳转上一章失败" : "跳转下一章失败");
        })
        .finally(() => {
          navBusyRef.current = false;
        });
    },
    [handlePreviewScrollStep, setTypoPopoverOpen],
  );
  stepEpubChapterRef.current = stepEpubChapter;

  const handleEpubChapterKeyDown = useCallback(
    (event: KeyboardEvent, fallbackSectionIndex?: number | null) => {
      const uiState = useAppStore.getState();
      const blockedByOverlay =
        uiState.settingsOpen ||
        uiState.findBarOpen ||
        Boolean(uiState.peekCitation) ||
        uiState.typoPopoverOpen ||
        Boolean(uiState.quickAskDismiss);
      const delta = resolveEpubChapterNavigationDelta(event, {
        enabled: !loadingRef.current && !loadErrorRef.current,
        blockedByOverlay,
      });
      if (delta === 0) return;

      event.preventDefault();
      stepEpubChapterRef.current(delta, fallbackSectionIndex, true);
    },
    [],
  );
  handleEpubChapterKeyDownRef.current = handleEpubChapterKeyDown;

  // Scoped A / D shortcut on the parent window for switching chapters in EPUB original-text view
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      handleEpubChapterKeyDownRef.current(event);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const previewPageStyle = useMemo(
    () => ({
      maxWidth:
        typography.epubLayout === "paginated-double"
          ? `${Math.max(660, typography.pageWidth + 100)}px`
          : `${typography.pageWidth}px`,
      fontSize: `${typography.fontSize}px`,
      lineHeight: typography.lineHeight,
      fontFamily:
        typography.fontFamily === "sans"
          ? "var(--folio-font-sans)"
          : "var(--folio-font-serif)",
    }),
    [typography],
  );

  return (
    <div className="workspace">
      {/* Collapsible Left Chapter TOC */}
      <aside className={`toc-rail ${tocOpen ? "open" : ""}`} aria-label="章节目录">
        <div className="toc-inner">
          <div className="toc-head">章节目录</div>
          {chapters.length === 0 ? (
            <div style={{ padding: "8px 10px", fontSize: 11.5, color: "var(--savor-ink-3)" }}>
              暂无目录项
            </div>
          ) : (
            chapters.map((chapter) => (
              <button
                key={chapter.id}
                type="button"
                className={`toc-item ${currentChapterId === chapter.id ? "active" : ""}`}
                onClick={() => handleTocJump(chapter)}
                title={chapter.title}
              >
                <span className="folio-truncate">{chapter.title}</span>
                <span className={`toc-dot ${chapter.summarized ? "" : "pending"}`} />
              </button>
            ))
          )}
        </div>
      </aside>

      {/* Main Inset EPUB Document Sheet */}
      <div className="doc-pane">
        <div className="subbar">
          <div className="subbar-left">
            <button
              type="button"
              className={`icon-btn ${tocOpen ? "active" : ""}`}
              title="章节目录"
              aria-label="章节目录"
              onClick={toggleToc}
            >
              <ListTree size={15} strokeWidth={1.8} />
            </button>
            <span className="folio-truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>
              {book?.title || "EPUB 原文"}
            </span>
            <span className="progress-pill folio-tabular">
              {currentChapterLabel ? `${currentChapterLabel} · ` : ""}
              {progressPercent}%
            </span>
          </div>

          <div className="subbar-right">
            <div className="seg-pill" role="radiogroup" aria-label="排版模式">
              <button
                type="button"
                className={typography.epubLayout === "scroll" ? "active" : ""}
                onClick={() => handleLayoutChange("scroll")}
              >
                滚动
              </button>
              <button
                type="button"
                className={typography.epubLayout === "paginated-single" ? "active" : ""}
                onClick={() => handleLayoutChange("paginated-single")}
              >
                单栏分页
              </button>
              <button
                type="button"
                className={typography.epubLayout === "paginated-double" ? "active" : ""}
                onClick={() => handleLayoutChange("paginated-double")}
              >
                双栏分页
              </button>
            </div>

            <button
              type="button"
              className={`btn-tonal ${typoPopoverOpen ? "active" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                toggleTypoPopover();
              }}
            >
              <Type size={13} />
              <span>排版</span>
            </button>

            <button
              type="button"
              className="btn-tonal"
              onClick={() => {
                const targetScreen = (book?.summarizedChapters ?? 0) > 0 ? "summary" : "dispatch";
                if (isTauriRuntime() && targetScreen === "summary") {
                  void callIpc("books_update_meta", { bookId, lastView: "summary" }).catch(() => {});
                }
                setBookScreen(bookId, targetScreen);
              }}
            >
              切总结
            </button>

            <button
              type="button"
              className={`btn-tonal ${aiPanelOpen ? "active" : ""}`}
              onClick={() => setAiPanelOpen(!aiPanelOpen)}
            >
              AI 对话
            </button>
          </div>
        </div>

        <div
          ref={stageRef}
          className="epub-stage"
          onClick={() => {
            if (typoPopoverOpen) setTypoPopoverOpen(false);
            if (activeHighlight) setActiveHighlight(null);
          }}
        >
          {isTauriRuntime() ? (
            <>
              <div ref={hostRef} className="epub-host" />
              {loading && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: "var(--savor-canvas)",
                    color: "var(--savor-ink-3)",
                    fontSize: 12.5,
                    zIndex: 5,
                  }}
                >
                  正在载入 EPUB 正文…
                </div>
              )}
              {loadError && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                    background: "var(--savor-canvas)",
                    color: "var(--folio-danger)",
                    fontSize: 12.5,
                    padding: 24,
                    textAlign: "center",
                    zIndex: 5,
                  }}
                >
                  <div>加载 EPUB 失败：{loadError}</div>
                </div>
              )}

              {isPaginated && !loading && !loadError && (
                <>
                  <button
                    type="button"
                    className="epub-nav-arrow left"
                    title="上一页"
                    aria-label="上一页"
                    onClick={() => void viewRef.current?.prev()}
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <button
                    type="button"
                    className="epub-nav-arrow right"
                    title="下一页"
                    aria-label="下一页"
                    onClick={() => void viewRef.current?.next()}
                  >
                    <ChevronRight size={18} />
                  </button>
                </>
              )}
            </>
          ) : (
            /* Browser preview fallback matching docs/prototype.html Screen 4 */
            <div
              ref={previewScrollRef}
              className="epub-scroll"
              onMouseUp={(e) => {
                if (e.button !== 0 || isQuickAskInteractiveTarget(e.target)) return;
                const root = previewScrollRef.current;
                window.setTimeout(() => {
                  const sel = window.getSelection();
                  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
                  const range = sel.getRangeAt(0);
                  const payload = extractSelectionPayload(sel, { root });
                  const rect = getRangeAnchorRect(range);
                  if (!payload || !rect) return;
                  const quote = sel.toString().trim() || payload.text;
                  openEpubQuickAsk(
                    payload,
                    rect,
                    "pill",
                    range.cloneRange(),
                    quote ? { quote, cfiRange: null, sectionIndex: 0 } : null,
                  );
                }, 0);
              }}
            >
              <div
                className={`epub-page folio-prose ${typography.epubLayout === "paginated-double" ? "two-col" : ""}`}
                style={previewPageStyle}
              >
                <h2 className="folio-heading">{currentChapterLabel || "第 7 章 · 射手与农场主"}</h2>
                <p>
                  清晨的薄雾还没有从校园的林荫道上散去，汪淼推着自行车走过教学楼前空旷的广场。昨晚丁仪那番关于台球桌和物理规律均匀性的谈话，像一枚极细的针留在他的意识里。
                </p>
                <p>
                  {previewHighlightVisible ? (
                    <span
                      className="epub-hl"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActiveHighlight({
                          highlight: {
                            id: "preview-hl-1",
                            bookId,
                            chapterId: "preview-ch-7",
                            cfiRange: "epubcfi(/6/14!/4/2/1:0)",
                            sourceId: null,
                            quote:
                              "农场主假说认为，火鸡科学家总结出的“每天上午十一点食物必然降临”并不是宇宙铁律，只是它们尚未遇到感恩节。",
                            color: "amber",
                            createdAt: new Date().toISOString(),
                          },
                          x: 240,
                          y: 72,
                        });
                      }}
                    >
                      农场主假说认为，火鸡科学家总结出的“每天上午十一点食物必然降临”并不是宇宙铁律，只是它们尚未遇到感恩节。
                    </span>
                  ) : (
                    "农场主假说认为，火鸡科学家总结出的“每天上午十一点食物必然降临”并不是宇宙铁律，只是它们尚未遇到感恩节。"
                  )}
                </p>
                <p>
                  这个比喻本身并不复杂，真正令人坐立难安的是：当基础实验的结果开始呈现出无法用仪器误差解释的随机性时，人们不得不第一次怀疑自己赖以建立世界观的底层公理。
                </p>
              </div>

              {!isPaginated && (
                <nav
                  className="epub-scroll-nav"
                  style={{ maxWidth: `${typography.pageWidth}px` }}
                  aria-label="滚动模式翻页导航"
                >
                  <button
                    type="button"
                    className="epub-scroll-nav-btn"
                    disabled={previewScrollNavInfo.prevIndex === null}
                    title={
                      previewScrollNavInfo.prevTitle
                        ? `上一页：${previewScrollNavInfo.prevTitle} (A)`
                        : "上一页 (A)"
                    }
                    aria-label="上一页"
                    onClick={() => handlePreviewScrollStep(-1)}
                  >
                    <ChevronLeft size={14} />
                    <span>上一页</span>
                    <kbd className="summary-kbd" aria-hidden="true">
                      A
                    </kbd>
                  </button>

                  {previewScrollNavInfo.total > 0 && previewScrollNavInfo.currentOrdinal > 0 && (
                    <span className="epub-scroll-nav-meta folio-tabular folio-truncate">
                      第 {previewScrollNavInfo.currentOrdinal} / {previewScrollNavInfo.total} 节
                    </span>
                  )}

                  <button
                    type="button"
                    className="epub-scroll-nav-btn"
                    disabled={previewScrollNavInfo.nextIndex === null}
                    title={
                      previewScrollNavInfo.nextTitle
                        ? `下一页：${previewScrollNavInfo.nextTitle} (D)`
                        : "下一页 (D)"
                    }
                    aria-label="下一页"
                    onClick={() => handlePreviewScrollStep(1)}
                  >
                    <span>下一页</span>
                    <kbd className="summary-kbd" aria-hidden="true">
                      D
                    </kbd>
                    <ChevronRight size={14} />
                  </button>
                </nav>
              )}
            </div>
          )}

          {/* Hover 「问 AI」 badge for EPUB iframe images / SVG figures */}
          {imageHover && !quickAsk && (
            <button
              type="button"
              className="epub-image-ask-badge"
              style={{ left: imageHover.rect.right - 8, top: imageHover.rect.top + 8 }}
              title="就这张插图问 AI"
              aria-label="就这张插图问 AI"
              onMouseEnter={cancelHoverHide}
              onMouseLeave={scheduleHoverHide}
              onClick={(e) => {
                e.stopPropagation();
                handleAskImageHover();
              }}
            >
              <Sparkles size={11.5} strokeWidth={2} />
              <span>问 AI</span>
            </button>
          )}

          {/* Highlight Click Action Popover */}
          {activeHighlight && (
            <div
              className="selection-bar"
              style={{ left: activeHighlight.x, top: activeHighlight.y }}
              role="toolbar"
              aria-label="高亮操作"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={() => void handleDeleteHighlight(activeHighlight.highlight)}
                style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              >
                <Trash2 size={11} /> 删除高亮
              </button>
              <button
                type="button"
                onClick={() => handleAskAiHighlight(activeHighlight)}
              >
                问 AI
              </button>
              <button type="button" onClick={() => setActiveHighlight(null)}>
                关闭
              </button>
            </div>
          )}
        </div>

        {/* Exact 5-item Typography Popover */}
        {typoPopoverOpen && <TypographyPopover />}
      </div>

      {/* Unified Right AI Chat Panel */}
      {aiPanelOpen && (
        <AiChatPanel
          bookId={bookId}
          currentChapterId={currentChapterId}
          currentChapterTitle={currentChapterLabel || null}
        />
      )}

      {/* Non-obscuring Right-side Citation Peek Pane (for clicking AI citations while in EPUB view) */}
      {peekCitation && (
        <CitationPeekDrawer
          bookId={peekCitation.bookId}
          sourceId={peekCitation.sourceId}
          sourceIds={peekCitation.sourceIds}
          overlayRight={aiPanelOpen}
        />
      )}

      {/* Unified selection / formula / figure quick-ask (replaces the old dark selection bar) */}
      {quickAsk && (
        <QuickAskOverlay
          key={quickAsk.key}
          payload={quickAsk.payload}
          anchorRect={quickAsk.anchorRect}
          anchorRange={quickAsk.anchorRange}
          initialMode={quickAsk.initialMode}
          context={quickAsk.context}
          targetLabels={resolveQuickAskTargetLabels("epub_reader", { aiPanelOpen })}
          onHighlight={quickAsk.highlight ? () => void handleCreateHighlight() : undefined}
          onModeChange={(mode) => {
            quickAskModeRef.current = mode;
          }}
          onClose={closeQuickAsk}
        />
      )}
    </div>
  );
}
