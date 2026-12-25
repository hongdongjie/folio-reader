import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  Layers,
  ListTree,
  MessageSquare,
  Search,
  Sparkles,
  Trash2,
  Type,
} from "lucide-react";
import type {
  HighlightColor,
  MobileBookDetail,
  MobileReaderSettings,
  MobileResolvedTheme,
  MobileSearchHit,
  MobileSnapshotSource,
  SharedHighlightRecord,
} from "@shared/contracts";
import type {
  FoliateBook,
  FoliateDrawAnnotationDetail,
  FoliateLoadDetail,
  FoliateRelocateDetail,
  FoliateShowAnnotationDetail,
  FoliateTocItem,
  FoliateViewElement,
} from "foliate-js/view.js";
import { AiChatSheet, type AiLaunchContext } from "../components/AiChatSheet";
import { BACK_PRIORITY, useBackHandler } from "../components/backStack";
import { BottomSheet } from "../components/BottomSheet";
import { CitationBottomSheet } from "../components/CitationBottomSheet";
import { InBookSearchSheet } from "../components/InBookSearchSheet";
import { useMobileService } from "../components/serviceContext";
import { showToast } from "../components/toast";
import { TypographySheet } from "../components/TypographySheet";

export interface EpubExternalNavTarget {
  cfi?: string | null;
  spineHref?: string | null;
  chapterIndex?: number;
  textQuote?: string;
}

export interface EpubReaderScreenProps {
  bookHash: string;
  settings: MobileReaderSettings;
  resolvedTheme: MobileResolvedTheme;
  navTarget?: EpubExternalNavTarget | null;
  onConsumeNavTarget?: () => void;
  onPatchSettings: (patch: Partial<MobileReaderSettings>) => void;
  onBack: () => void;
  onSwitchToSummary: (target?: { chapterId?: string; itemId?: string }) => void;
  onOpenAiSettings: () => void;
}

const HIGHLIGHT_COLORS_LIGHT: Record<HighlightColor, string> = {
  amber: "#F4DC86",
  sage: "#B9D4B0",
  sky: "#B8D7EE",
};

const HIGHLIGHT_COLORS_DARK: Record<HighlightColor, string> = {
  amber: "rgba(226, 184, 78, 0.48)",
  sage: "rgba(123, 163, 111, 0.48)",
  sky: "rgba(102, 168, 214, 0.48)",
};

const HIGHLIGHT_ORDER: readonly HighlightColor[] = ["amber", "sage", "sky"];
const HIGHLIGHT_LABELS: Record<HighlightColor, string> = {
  amber: "琥珀黄",
  sage: "鼠尾草绿",
  sky: "晴空蓝",
};

const SCROLL_NAV_ATTR = "data-folio-mobile-scroll-nav";

interface FlatTocEntry {
  id: string;
  label: string;
  href?: string;
  chapterIndex?: number;
  depth: number;
}

interface SelectionMenuState {
  quote: string;
  cfiRange: string;
  chapterId: string;
  contextExcerpt: string;
}

function flattenFoliateToc(items: FoliateTocItem[] | undefined, depth = 0): FlatTocEntry[] {
  if (!items || items.length === 0) return [];
  const out: FlatTocEntry[] = [];
  items.forEach((item, idx) => {
    out.push({
      id: `toc_${depth}_${idx}_${item.href}`,
      label: (item.label || "").replace(/\s+/g, " ").trim() || "未命名章节",
      href: item.href,
      depth,
    });
    if (item.subitems && item.subitems.length > 0) {
      out.push(...flattenFoliateToc(item.subitems, depth + 1));
    }
  });
  return out;
}

function normalizePath(raw: string): string {
  return raw
    .split("#")[0]
    .split("?")[0]
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .toLowerCase();
}

function resolveSectionForHref(book: FoliateBook | undefined, href: string): string | number | null {
  if (!book || !book.sections?.length || !href) return null;
  try {
    const direct = book.resolveHref?.(href);
    if (direct && typeof direct.index === "number" && direct.index >= 0) {
      return href;
    }
  } catch {
    // fallback to suffix match
  }
  const targetNorm = normalizePath(href);
  if (!targetNorm) return null;
  for (let i = 0; i < book.sections.length; i += 1) {
    const sec = book.sections[i];
    const candidates = [sec?.id, sec?.href].filter((v): v is string => Boolean(v));
    for (const cand of candidates) {
      const secNorm = normalizePath(cand);
      if (
        secNorm === targetNorm ||
        secNorm.endsWith(`/${targetNorm}`) ||
        targetNorm.endsWith(`/${secNorm}`)
      ) {
        return i;
      }
    }
  }
  return null;
}

function buildMobileFoliateCss(
  settings: MobileReaderSettings,
  theme: MobileResolvedTheme,
): string {
  const isDark = theme === "dark";
  const isLight = theme === "light";
  const isScrolled = settings.epubLayout === "scroll";

  const bg = isDark ? "#1C1B19" : isLight ? "#FFFFFF" : "#F9F8F5";
  const ink = isDark ? "#E6E2DA" : "#37352F";
  const mutedInk = isDark ? "#A8A29A" : isLight ? "#95938D" : "#928D84";
  const link = isDark ? "#7BA36F" : isLight ? "#2E7FB8" : "#5E8253";
  const navBg = isDark ? "#262421" : isLight ? "#F7F7F5" : "#F3EFE9";
  const navBorder = isDark ? "#38342F" : isLight ? "#E6E6E4" : "#E3DCD4";

  const uiSans =
    '"HarmonyOS Sans SC", "MiSans", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  const fontStack =
    settings.fontFamily === "sans"
      ? uiSans
      : '"Source Han Serif SC", "Noto Serif SC", "Songti SC", Georgia, serif';

  return `
    @namespace epub "http://www.idpf.org/2007/ops";
    :root {
      --theme-bg-color: ${bg};
      color-scheme: ${isDark ? "dark" : "light"};
    }
    html, body {
      background: ${bg} !important;
      color: ${ink} !important;
      font-family: ${fontStack} !important;
      font-size: ${settings.fontSize}px !important;
      line-height: ${settings.lineHeight} !important;
      text-autospace: normal;
      text-spacing-trim: trim-start;
      -webkit-font-smoothing: antialiased;
    }
    body {
      padding-top: ${isScrolled ? "56px" : "0px"} !important;
      padding-bottom: ${isScrolled ? "28px" : "0px"} !important;
    }
    p, li, blockquote, dd {
      line-height: ${settings.lineHeight} !important;
      text-wrap: pretty;
      text-align: justify;
    }
    h1, h2, h3, h4 {
      color: ${ink} !important;
      text-wrap: balance;
    }
    a:link, a:visited {
      color: ${link} !important;
    }
    img, svg {
      max-width: 100% !important;
      height: auto !important;
    }
    [${SCROLL_NAV_ATTR}="true"] {
      display: ${isScrolled ? "flex" : "none"} !important;
      align-items: center !important;
      justify-content: space-between !important;
      gap: 10px !important;
      box-sizing: border-box !important;
      width: 100% !important;
      padding: 28px 16px 88px !important;
      font-family: ${uiSans} !important;
      user-select: none !important;
      -webkit-user-select: none !important;
    }
    [${SCROLL_NAV_ATTR}="true"] button {
      min-height: 44px !important;
      padding: 0 16px !important;
      border-radius: 10px !important;
      border: 1px solid ${navBorder} !important;
      background: ${navBg} !important;
      color: ${ink} !important;
      font-family: inherit !important;
      font-size: 13.5px !important;
      font-weight: 550 !important;
      cursor: pointer !important;
    }
    [${SCROLL_NAV_ATTR}="true"] button:disabled {
      opacity: 0.35 !important;
    }
    [${SCROLL_NAV_ATTR}="true"] span {
      font-size: 12px !important;
      color: ${mutedInk} !important;
    }
  `;
}

function applyMobileFoliateLayout(
  view: FoliateViewElement,
  settings: MobileReaderSettings,
  theme: MobileResolvedTheme,
): void {
  const renderer = view.renderer;
  if (!renderer) return;
  const isScrolled = settings.epubLayout === "scroll";
  renderer.setStyles?.(buildMobileFoliateCss(settings, theme));
  renderer.setAttribute("flow", isScrolled ? "scrolled" : "paginated");
  renderer.setAttribute("max-column-count", "1");
  renderer.setAttribute("gap", isScrolled ? "6.6%" : "7.1%");
  renderer.setAttribute("margin", isScrolled ? "18px" : "22px");
}

function extractSelectionContext(range: Range): string {
  const container =
    range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  const block = container?.closest("p, li, blockquote, div") ?? container;
  if (!block) return range.toString().trim();
  const parts: string[] = [];
  if (block.previousElementSibling?.textContent) {
    parts.push(block.previousElementSibling.textContent.trim());
  }
  if (block.textContent) {
    parts.push(block.textContent.trim());
  }
  if (block.nextElementSibling?.textContent) {
    parts.push(block.nextElementSibling.textContent.trim());
  }
  return parts.filter(Boolean).join("\n").slice(0, 1200);
}

function mountMobileScrollNav(
  doc: Document,
  index: number,
  total: number,
  onStep: (dir: -1 | 1) => void,
): () => void {
  const root = doc.documentElement;
  if (!root) return () => {};
  const old = root.querySelector(`[${SCROLL_NAV_ATTR}="true"]`);
  if (old) old.remove();

  const nav = doc.createElement("nav");
  nav.setAttribute(SCROLL_NAV_ATTR, "true");
  nav.setAttribute("aria-label", "章节末尾导航");

  const prevBtn = doc.createElement("button");
  prevBtn.type = "button";
  prevBtn.textContent = "上一章";
  prevBtn.disabled = index <= 0;

  const meta = doc.createElement("span");
  meta.textContent = total > 0 ? `第 ${index + 1} / ${total} 节` : "";

  const nextBtn = doc.createElement("button");
  nextBtn.type = "button";
  nextBtn.textContent = "下一章";
  nextBtn.disabled = index >= total - 1;

  const onPrev = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!prevBtn.disabled) onStep(-1);
  };
  const onNext = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!nextBtn.disabled) onStep(1);
  };

  prevBtn.addEventListener("click", onPrev);
  nextBtn.addEventListener("click", onNext);
  nav.append(prevBtn, meta, nextBtn);
  root.appendChild(nav);

  return () => {
    prevBtn.removeEventListener("click", onPrev);
    nextBtn.removeEventListener("click", onNext);
    if (nav.parentNode) nav.parentNode.removeChild(nav);
  };
}

export function EpubReaderScreen({
  bookHash,
  settings,
  resolvedTheme,
  navTarget,
  onConsumeNavTarget,
  onPatchSettings,
  onBack,
  onSwitchToSummary,
  onOpenAiSettings,
}: EpubReaderScreenProps) {
  const service = useMobileService();

  const [detail, setDetail] = useState<MobileBookDetail | null>(null);
  const [epubBlob, setEpubBlob] = useState<Blob | null>(null);
  const [highlights, setHighlights] = useState<SharedHighlightRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [tocEntries, setTocEntries] = useState<FlatTocEntry[]>([]);
  const [currentChapterTitle, setCurrentChapterTitle] = useState("");
  const [currentChapterId, setCurrentChapterId] = useState<string>("ch_1");
  const [currentSectionIndex, setCurrentSectionIndex] = useState(0);
  const [progressPct, setProgressPct] = useState(0);
  const [sliderDraft, setSliderDraft] = useState<number | null>(null);
  const [hudVisible, setHudVisible] = useState(false);

  // Overlays & popovers
  const [selectionMenu, setSelectionMenu] = useState<SelectionMenuState | null>(null);
  const [activeHighlight, setActiveHighlight] = useState<SharedHighlightRecord | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [typoOpen, setTypoOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiLaunch, setAiLaunch] = useState<AiLaunchContext | null>(null);
  const [peekSourceId, setPeekSourceId] = useState<string | null>(null);

  // Fallback preview pagination state when no binary EPUB blob is available
  const [fallbackChapterIdx, setFallbackChapterIdx] = useState(0);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<FoliateViewElement | null>(null);
  const highlightsRef = useRef<SharedHighlightRecord[]>(highlights);
  const settingsRef = useRef<MobileReaderSettings>(settings);
  const themeRef = useRef<MobileResolvedTheme>(resolvedTheme);
  const detailRef = useRef<MobileBookDetail | null>(detail);
  const navTargetRef = useRef<EpubExternalNavTarget | null | undefined>(navTarget);
  const onConsumeNavTargetRef = useRef(onConsumeNavTarget);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  highlightsRef.current = highlights;
  settingsRef.current = settings;
  themeRef.current = resolvedTheme;
  detailRef.current = detail;
  navTargetRef.current = navTarget;
  onConsumeNavTargetRef.current = onConsumeNavTarget;

  useBackHandler(
    BACK_PRIORITY.POPOVER,
    () => {
      if (selectionMenu) {
        setSelectionMenu(null);
        viewRef.current?.deselect();
        return true;
      }
      if (activeHighlight) {
        setActiveHighlight(null);
        return true;
      }
      return false;
    },
    Boolean(selectionMenu || activeHighlight),
  );

  useBackHandler(
    BACK_PRIORITY.SCREEN,
    () => {
      onBack();
      return true;
    },
    true,
  );

  // Load book metadata, highlights, and EPUB blob
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSelectionMenu(null);
    setActiveHighlight(null);

    Promise.all([
      service.getBookDetail(bookHash),
      service.getBookEpubBlob(bookHash),
      service.listHighlights(bookHash),
    ])
      .then(([d, blob, hls]) => {
        if (cancelled) return;
        setDetail(d);
        setEpubBlob(blob);
        setHighlights(hls);
        if (d) {
          const pct = Math.max(0, Math.min(100, Math.round((d.book.readingProgress || 0) * 100)));
          setProgressPct(pct);
          if (d.snapshot?.directory?.length) {
            setTocEntries(
              d.snapshot.directory.map((entry) => ({
                id: entry.id,
                label: entry.title,
                chapterIndex: entry.chapterIndex,
                depth: 0,
              })),
            );
            setCurrentChapterId(d.snapshot.directory[0].id);
            setCurrentChapterTitle(d.snapshot.directory[0].title);
          } else if (d.snapshot?.chapters?.length) {
            setTocEntries(
              d.snapshot.chapters.map((ch, idx) => ({
                id: ch.id,
                label: ch.title,
                chapterIndex: idx,
                depth: 0,
              })),
            );
            setCurrentChapterId(d.snapshot.chapters[0].id);
            setCurrentChapterTitle(d.snapshot.chapters[0].title);
          }
        }
        if (!blob) {
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

    void service.markBookOpened(bookHash, "epub").catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [bookHash, service]);

  // Mount foliate-js when offline EPUB Blob is present
  useEffect(() => {
    if (!epubBlob || !hostRef.current) return;
    let disposed = false;
    let mountedView: FoliateViewElement | null = null;
    const cleanups: Array<() => void> = [];

    const init = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const [, overlayerMod] = await Promise.all([
          import("foliate-js/view.js"),
          import("foliate-js/overlayer.js"),
        ]);
        if (disposed || !hostRef.current) return;
        const { Overlayer } = overlayerMod;

        const file = new File(
          [epubBlob],
          `${detailRef.current?.book.title || bookHash}.epub`,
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

        await view.open(file);
        if (disposed) {
          view.close();
          return;
        }

        if (view.book?.toc?.length) {
          setTocEntries(flattenFoliateToc(view.book.toc));
        }

        applyMobileFoliateLayout(view, settingsRef.current, themeRef.current);

        view.addEventListener("create-overlay", () => {
          for (const hl of highlightsRef.current) {
            if (hl.deleted) continue;
            void view
              .addAnnotation({ value: hl.cfiRange, color: hl.color, id: hl.id })
              .catch(() => {});
          }
        });

        view.addEventListener("draw-annotation", (ev) => {
          const det = (ev as CustomEvent<FoliateDrawAnnotationDetail>).detail;
          const colorKey = (det.annotation.color as HighlightColor) || "amber";
          const palette =
            themeRef.current === "dark" ? HIGHLIGHT_COLORS_DARK : HIGHLIGHT_COLORS_LIGHT;
          det.draw(Overlayer.highlight, {
            color: palette[colorKey] ?? palette.amber,
          });
        });

        view.addEventListener("show-annotation", (ev) => {
          const det = (ev as CustomEvent<FoliateShowAnnotationDetail>).detail;
          const matched = highlightsRef.current.find((h) => h.cfiRange === det.value);
          if (!matched) return;
          setSelectionMenu(null);
          setActiveHighlight(matched);
        });

        view.addEventListener("relocate", (ev) => {
          const det = (ev as CustomEvent<FoliateRelocateDetail>).detail;
          setSelectionMenu(null);
          setActiveHighlight(null);

          const frac = typeof det.fraction === "number" ? det.fraction : 0;
          setProgressPct(Math.max(0, Math.min(100, Math.round(frac * 100))));

          const secIdx = det.section?.current ?? det.index ?? 0;
          setCurrentSectionIndex(secIdx);
          if (det.tocItem?.label) {
            setCurrentChapterTitle(det.tocItem.label.replace(/\s+/g, " ").trim());
          }

          if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
          const cfi = det.cfi ?? "";
          saveTimerRef.current = setTimeout(() => {
            void service
              .saveEpubProgress(bookHash, {
                chapterIndex: secIdx,
                offset: Number(frac.toFixed(4)),
                text: cfi,
              })
              .catch(() => {});
          }, 600);
        });

        view.addEventListener("load", (ev) => {
          const { doc, index } = (ev as CustomEvent<FoliateLoadDetail>).detail;
          const totalSections = view.book?.sections?.length ?? 0;

          const cleanupNav = mountMobileScrollNav(doc, index, totalSections, (dir) => {
            const target = index + dir;
            if (target >= 0 && target < totalSections) {
              void view.goTo(target).catch(() => {});
            }
          });

          let selTimer: ReturnType<typeof setTimeout> | null = null;
          const readSelection = () => {
            const sel = doc.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
              setSelectionMenu(null);
              return;
            }
            const quote = sel.toString().trim();
            if (!quote) {
              setSelectionMenu(null);
              return;
            }
            const range = sel.getRangeAt(0);
            const cfiRange = view.getCFI(index, range);
            setActiveHighlight(null);
            setSelectionMenu({
              quote,
              cfiRange,
              chapterId: `spine-${index}`,
              contextExcerpt: extractSelectionContext(range),
            });
          };

          const onSelectionChange = () => {
            if (selTimer) clearTimeout(selTimer);
            selTimer = setTimeout(readSelection, 160);
          };

          let touchStart: { x: number; y: number; time: number } | null = null;
          let lastTouchAt = 0;
          const onTouchStart = (e: TouchEvent) => {
            if (e.touches.length !== 1) return;
            touchStart = {
              x: e.touches[0].clientX,
              y: e.touches[0].clientY,
              time: Date.now(),
            };
          };

          const handleTapZone = (clientX: number, target: EventTarget | null) => {
            const el = target instanceof Element ? target : null;
            if (el?.closest("a, button, input, nav")) return;
            const sel = doc.getSelection();
            if (sel && !sel.isCollapsed && sel.toString().trim()) return;

            const frameRect = (
              doc.defaultView?.frameElement as HTMLElement | null
            )?.getBoundingClientRect();
            const screenX = (frameRect?.left ?? 0) + clientX;
            const width = window.innerWidth || 390;
            const ratio = screenX / width;

            if (settingsRef.current.epubLayout === "paginated") {
              if (ratio < 0.28) {
                void view.prev().catch(() => {});
                return;
              }
              if (ratio > 0.72) {
                void view.next().catch(() => {});
                return;
              }
            }
            setHudVisible((prev) => !prev);
          };

          const onTouchEnd = (e: TouchEvent) => {
            lastTouchAt = Date.now();
            const start = touchStart;
            touchStart = null;
            const t = e.changedTouches[0];
            if (!start || !t) return;
            const dx = t.clientX - start.x;
            const dy = t.clientY - start.y;
            const dt = Date.now() - start.time;

            // Horizontal swipe turn page in paginated mode
            if (
              settingsRef.current.epubLayout === "paginated" &&
              Math.abs(dx) > 42 &&
              Math.abs(dx) > Math.abs(dy) * 1.3
            ) {
              if (dx < 0) {
                void view.next().catch(() => {});
              } else {
                void view.prev().catch(() => {});
              }
              return;
            }

            // Clean tap
            if (dt < 260 && Math.abs(dx) < 10 && Math.abs(dy) < 10) {
              handleTapZone(t.clientX, e.target);
            } else {
              readSelection();
            }
          };

          const onDocClick = (e: MouseEvent) => {
            if (Date.now() - lastTouchAt < 450) return;
            handleTapZone(e.clientX, e.target);
          };

          const onMouseUp = () => {
            readSelection();
          };

          doc.addEventListener("selectionchange", onSelectionChange);
          doc.addEventListener("touchstart", onTouchStart, { passive: true });
          doc.addEventListener("touchend", onTouchEnd, { passive: true });
          doc.addEventListener("click", onDocClick);
          doc.addEventListener("mouseup", onMouseUp);

          cleanups.push(() => {
            if (selTimer) clearTimeout(selTimer);
            cleanupNav();
            doc.removeEventListener("selectionchange", onSelectionChange);
            doc.removeEventListener("touchstart", onTouchStart);
            doc.removeEventListener("touchend", onTouchEnd);
            doc.removeEventListener("click", onDocClick);
            doc.removeEventListener("mouseup", onMouseUp);
          });
        });

        const initialCfi = detailRef.current?.epubProgress?.text || undefined;
        const pendingNav = navTargetRef.current;
        if (pendingNav?.cfi) {
          await view.goTo(pendingNav.cfi);
          onConsumeNavTargetRef.current?.();
        } else if (pendingNav?.spineHref) {
          const resolved = resolveSectionForHref(view.book, pendingNav.spineHref);
          if (resolved !== null) {
            await view.goTo(resolved);
          } else if (typeof pendingNav.chapterIndex === "number") {
            await view.goTo(Math.max(0, pendingNav.chapterIndex));
          } else {
            await view.init({ lastLocation: initialCfi, showTextStart: true });
          }
          onConsumeNavTargetRef.current?.();
        } else if (typeof pendingNav?.chapterIndex === "number") {
          await view.goTo(Math.max(0, pendingNav.chapterIndex));
          onConsumeNavTargetRef.current?.();
        } else {
          await view.init({ lastLocation: initialCfi, showTextStart: true });
        }

        if (!disposed) setLoading(false);
      } catch (err) {
        if (!disposed) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    };

    void init();

    return () => {
      disposed = true;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      for (const fn of cleanups) fn();
      if (mountedView) {
        try {
          mountedView.close();
          mountedView.remove();
        } catch {
          // ignore
        }
      }
      if (viewRef.current === mountedView) {
        viewRef.current = null;
      }
    };
  }, [epubBlob, bookHash, service]);

  // Live update foliate CSS & layout on theme / typography change
  useEffect(() => {
    if (!viewRef.current) return;
    applyMobileFoliateLayout(viewRef.current, settings, resolvedTheme);
  }, [settings, resolvedTheme]);

  // Fallback chapters for preview mode when offline EPUB blob is absent
  const fallbackChapters = useMemo(() => {
    const snap = detail?.snapshot;
    if (!snap) return [];
    const byIndex = new Map<
      number,
      { chapterIndex: number; title: string; id: string; blocks: MobileSnapshotSource[] }
    >();
    for (const src of snap.sources) {
      const entry = byIndex.get(src.chapterIndex) ?? {
        chapterIndex: src.chapterIndex,
        title: src.chapterTitle,
        id:
          snap.directory?.find((d) => d.chapterIndex === src.chapterIndex)?.id ??
          `ch_${src.chapterIndex}`,
        blocks: [],
      };
      entry.blocks.push(src);
      byIndex.set(src.chapterIndex, entry);
    }
    return Array.from(byIndex.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, val]) => val);
  }, [detail?.snapshot]);

  // Respond to external navTarget changes only once foliate-view is ready or confirmed no-EPUB fallback
  useEffect(() => {
    if (!navTarget) return;
    if (viewRef.current?.book) {
      if (navTarget.cfi) {
        void viewRef.current.goTo(navTarget.cfi).catch(() => {});
      } else if (navTarget.spineHref) {
        const resolved = resolveSectionForHref(viewRef.current.book, navTarget.spineHref);
        if (resolved !== null) {
          void viewRef.current.goTo(resolved).catch(() => {});
        } else if (typeof navTarget.chapterIndex === "number") {
          void viewRef.current.goTo(Math.max(0, navTarget.chapterIndex)).catch(() => {});
        }
      } else if (typeof navTarget.chapterIndex === "number") {
        void viewRef.current.goTo(Math.max(0, navTarget.chapterIndex)).catch(() => {});
      }
      onConsumeNavTargetRef.current?.();
      return;
    }

    if (!loading && !epubBlob && typeof navTarget.chapterIndex === "number") {
      const matchedFallbackIdx = fallbackChapters.findIndex(
        (ch) => ch.chapterIndex === navTarget.chapterIndex,
      );
      setFallbackChapterIdx(
        matchedFallbackIdx >= 0 ? matchedFallbackIdx : Math.max(0, navTarget.chapterIndex),
      );
      onConsumeNavTargetRef.current?.();
    }
  }, [navTarget, loading, epubBlob, fallbackChapters]);

  const handleAddHighlight = async (color: HighlightColor) => {
    if (!selectionMenu) return;
    try {
      const created = await service.upsertHighlight(bookHash, {
        chapterId: selectionMenu.chapterId,
        cfiRange: selectionMenu.cfiRange,
        quote: selectionMenu.quote,
        color,
      });
      setHighlights((prev) => [...prev.filter((h) => h.id !== created.id), created]);
      if (viewRef.current) {
        await viewRef.current
          .addAnnotation({ value: created.cfiRange, color: created.color, id: created.id })
          .catch(() => {});
        viewRef.current.deselect();
      }
      setSelectionMenu(null);
      showToast(`已添加${HIGHLIGHT_LABELS[color]}高亮`);
    } catch (err) {
      showToast(`高亮失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRecolorHighlight = async (hl: SharedHighlightRecord, color: HighlightColor) => {
    try {
      const updated = await service.upsertHighlight(bookHash, {
        id: hl.id,
        chapterId: hl.chapterId,
        cfiRange: hl.cfiRange,
        sourceId: hl.sourceId,
        quote: hl.quote,
        color,
      });
      setHighlights((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      if (viewRef.current) {
        await viewRef.current.deleteAnnotation({ value: hl.cfiRange, id: hl.id }).catch(() => {});
        await viewRef.current
          .addAnnotation({ value: updated.cfiRange, color: updated.color, id: updated.id })
          .catch(() => {});
      }
      setActiveHighlight(null);
      showToast(`已切换为${HIGHLIGHT_LABELS[color]}`);
    } catch (err) {
      showToast(`改色失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteHighlight = async (hl: SharedHighlightRecord) => {
    try {
      await service.deleteHighlight(bookHash, hl.id);
      setHighlights((prev) => prev.filter((item) => item.id !== hl.id));
      if (viewRef.current) {
        await viewRef.current.deleteAnnotation({ value: hl.cfiRange, id: hl.id }).catch(() => {});
      }
      setActiveHighlight(null);
      showToast("已删除高亮");
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCopySelection = async () => {
    if (!selectionMenu) return;
    await service.copyText(selectionMenu.quote);
    viewRef.current?.deselect();
    setSelectionMenu(null);
    showToast("已复制选中原文");
  };

  const handleAskAiSelection = () => {
    if (!selectionMenu) return;
    const q = selectionMenu.quote;
    setAiLaunch({
      scope: "selection",
      title: `划词：${q.length > 18 ? `${q.slice(0, 18)}…` : q}`,
      chapterId: currentChapterId,
      selectionQuote: q,
      contextExcerpt: selectionMenu.contextExcerpt,
    });
    viewRef.current?.deselect();
    setSelectionMenu(null);
    setAiOpen(true);
  };

  const getCurrentChapterPlainText = useCallback((): string | undefined => {
    const view = viewRef.current;
    if (view?.renderer) {
      const contents = view.renderer.getContents();
      const text = contents
        .map((c) => c.doc.body?.innerText || "")
        .join("\n")
        .trim();
      if (text) return text.slice(0, 6000);
    }
    const sources = detail?.snapshot?.sources ?? [];
    if (sources.length > 0) {
      return sources
        .map((s) => s.textQuote)
        .join("\n")
        .slice(0, 4000);
    }
    return undefined;
  }, [detail?.snapshot?.sources]);

  const handleOpenChapterAi = () => {
    setAiLaunch({
      scope: "chapter",
      title: currentChapterTitle || detail?.book.title || "当前章伴读",
      chapterId: currentChapterId,
      contextExcerpt: getCurrentChapterPlainText(),
    });
    setAiOpen(true);
  };

  const handleTocSelect = (entry: FlatTocEntry, idx: number) => {
    setTocOpen(false);
    setCurrentChapterTitle(entry.label);
    setCurrentChapterId(entry.id);
    if (viewRef.current) {
      if (entry.href) {
        const target = resolveSectionForHref(viewRef.current.book, entry.href) ?? entry.href;
        void viewRef.current.goTo(target).catch(() => {});
      } else if (typeof entry.chapterIndex === "number") {
        void viewRef.current.goTo(Math.max(0, entry.chapterIndex)).catch(() => {});
      }
    } else {
      setFallbackChapterIdx(idx);
      const pct = tocEntries.length > 1 ? Math.round((idx / (tocEntries.length - 1)) * 100) : 0;
      setProgressPct(pct);
    }
  };

  const handleSliderCommit = (val: number) => {
    setSliderDraft(null);
    setProgressPct(val);
    const fraction = Math.max(0, Math.min(1, val / 100));
    if (viewRef.current) {
      void viewRef.current.goToFraction(fraction).catch(() => {});
    } else if (fallbackChapters.length > 0) {
      const idx = Math.round(fraction * (fallbackChapters.length - 1));
      setFallbackChapterIdx(idx);
    }
  };

  const handleSearchHit = (hit: MobileSearchHit) => {
    if (hit.kind === "summary" && hit.itemId) {
      onSwitchToSummary({ chapterId: hit.chapterId, itemId: hit.itemId });
      return;
    }
    if (hit.kind === "source" && hit.sourceId) {
      setPeekSourceId(hit.sourceId);
    }
  };

  const currentFallbackChapter =
    fallbackChapters[Math.max(0, Math.min(fallbackChapters.length - 1, fallbackChapterIdx))] ?? null;

  const availableChapterContext = useMemo(
    () => ({
      chapterId: currentChapterId || `spine-${currentSectionIndex}`,
      title: currentChapterTitle || detail?.book.title || "当前章",
      contextExcerpt: getCurrentChapterPlainText(),
    }),
    [
      currentChapterId,
      currentSectionIndex,
      currentChapterTitle,
      detail?.book.title,
      getCurrentChapterPlainText,
    ],
  );

  const readerVars = useMemo(
    () =>
      ({
        "--reader-font-size": `${settings.fontSize}px`,
        "--citation-font-size": `${settings.citationFontSize}px`,
        "--reader-line-height": String(settings.lineHeight),
        "--reader-font-family":
          settings.fontFamily === "sans"
            ? "var(--folio-font-sans)"
            : "var(--folio-font-serif)",
      }) as React.CSSProperties,
    [settings.fontSize, settings.citationFontSize, settings.lineHeight, settings.fontFamily],
  );

  const highlightPalette =
    resolvedTheme === "dark" ? HIGHLIGHT_COLORS_DARK : HIGHLIGHT_COLORS_LIGHT;
  const topHudVisible = loading || Boolean(loadError) || hudVisible;

  return (
    <div className="m-epub-shell" data-screen="epub-reader" style={readerVars}>
      {/* Floating Top HUD */}
      <header
        className={`m-epub-hud-top ${topHudVisible ? "" : "hidden-hud"}`}
        aria-hidden={!topHudVisible}
      >
        <div className="m-topbar-row">
          <div className="m-topbar-left">
            <button
              type="button"
              className="m-icon-btn"
              aria-label="返回书架"
              onClick={onBack}
            >
              <ArrowLeft size={20} strokeWidth={2} />
            </button>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="m-topbar-title folio-truncate" style={{ fontSize: 14 }}>
                {detail?.book.title || "EPUB 原文"}
              </div>
              {currentChapterTitle && (
                <div
                  className="folio-truncate"
                  style={{ fontSize: 11, color: "var(--savor-ink-3)" }}
                >
                  {currentChapterTitle}
                </div>
              )}
            </div>
          </div>

          <div className="m-topbar-right">
            <span
              className="m-status-pill folio-tabular"
              style={{ marginRight: 6 }}
            >
              {sliderDraft ?? progressPct}%
            </span>
          </div>
        </div>
      </header>

      {/* Main Reader Stage */}
      <main className="m-epub-stage">
        {epubBlob ? (
          <div ref={hostRef} className="m-epub-host" />
        ) : !loading && !loadError ? (
          /* Graceful fallback preview when no binary EPUB Blob is stored yet */
          <div
            className="m-epub-fallback folio-prose"
            onClick={(e) => {
              const target = e.target as Element;
              if (target.closest("button, mark")) return;
              const sel = window.getSelection();
              if (sel && !sel.isCollapsed && sel.toString().trim()) return;
              const ratio = e.clientX / (window.innerWidth || 390);
              if (settings.epubLayout === "paginated") {
                if (ratio < 0.28 && fallbackChapterIdx > 0) {
                  setFallbackChapterIdx((i) => i - 1);
                  return;
                }
                if (ratio > 0.72 && fallbackChapterIdx < fallbackChapters.length - 1) {
                  setFallbackChapterIdx((i) => i + 1);
                  return;
                }
              }
              setHudVisible((v) => !v);
            }}
            onMouseUp={() => {
              const sel = window.getSelection();
              if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
              const quote = sel.toString().trim();
              setActiveHighlight(null);
              setSelectionMenu({
                quote,
                cfiRange: `preview-cfi-${Date.now()}`,
                chapterId: currentFallbackChapter?.id ?? "ch_1",
                contextExcerpt: quote,
              });
            }}
          >
            <div className="m-epub-fallback-banner">
              离线 EPUB 文件尚未缓存（当前为预览模式），以下展示本书已同步的原文索引片段。
              {settings.epubLayout === "paginated"
                ? "点按左 28% / 右 28% 翻页，点按中间 44% 显隐工具栏。"
                : "上下滚动阅读，点按正文显隐工具栏。"}
            </div>

            {currentFallbackChapter ? (
              <>
                <h2
                  className="folio-heading"
                  style={{ fontSize: "1.18em", fontWeight: 700, margin: "0 0 16px" }}
                >
                  {currentFallbackChapter.title}
                </h2>

                {currentFallbackChapter.blocks.map((blk) => {
                  const matchedHl = highlights.find(
                    (h) => !h.deleted && (h.sourceId === blk.id || h.quote === blk.textQuote),
                  );
                  return (
                    <p key={blk.id} className="m-epub-fallback-para">
                      {matchedHl ? (
                        <mark
                          style={{
                            background: highlightPalette[matchedHl.color],
                            color: "inherit",
                            padding: "2px 3px",
                            borderRadius: 4,
                            cursor: "pointer",
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectionMenu(null);
                            setActiveHighlight(matchedHl);
                          }}
                        >
                          {blk.textQuote}
                        </mark>
                      ) : (
                        blk.textQuote
                      )}
                    </p>
                  );
                })}

                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    paddingTop: 20,
                    marginTop: 12,
                    borderTop: "1px solid var(--savor-divider)",
                    fontFamily: "var(--folio-font-sans)",
                  }}
                >
                  <button
                    type="button"
                    className="m-btn-tonal"
                    disabled={fallbackChapterIdx <= 0}
                    onClick={() => setFallbackChapterIdx((i) => Math.max(0, i - 1))}
                  >
                    <ChevronLeft size={16} />
                    <span>上一章</span>
                  </button>
                  <span className="m-hint folio-tabular">
                    第 {fallbackChapterIdx + 1} / {fallbackChapters.length} 章
                  </span>
                  <button
                    type="button"
                    className="m-btn-tonal"
                    disabled={fallbackChapterIdx >= fallbackChapters.length - 1}
                    onClick={() =>
                      setFallbackChapterIdx((i) => Math.min(fallbackChapters.length - 1, i + 1))
                    }
                  >
                    <span>下一章</span>
                    <ChevronRight size={16} />
                  </button>
                </div>
              </>
            ) : (
              <div className="m-empty-state">
                <div style={{ fontSize: 15, fontWeight: 650 }}>尚未缓存 EPUB 原文</div>
                <div className="m-hint">请先在书架同步离线 EPUB 文件后打开阅读。</div>
              </div>
            )}
          </div>
        ) : null}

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
              fontSize: 13.5,
              zIndex: 10,
            }}
          >
            正在渲染 EPUB 原文…
          </div>
        )}

        {loadError && (
          <div className="m-empty-state" style={{ position: "absolute", inset: 0, zIndex: 10 }}>
            <div style={{ color: "var(--folio-danger)", fontSize: 14 }}>
              EPUB 渲染失败：{loadError}
            </div>
            <button type="button" className="m-btn-tonal" onClick={onBack}>
              返回书架
            </button>
          </div>
        )}

        {/* Lightweight Selection Bar: 3-color highlight + Copy + Ask AI */}
        {selectionMenu && (
          <div
            className="m-float-bar"
            style={{ top: "calc(64px + var(--safe-top))" }}
            role="toolbar"
            aria-label="划词操作菜单"
          >
            {HIGHLIGHT_ORDER.map((color) => (
              <button
                key={color}
                type="button"
                className="m-swatch-btn"
                aria-label={`添加${HIGHLIGHT_LABELS[color]}高亮`}
                onClick={() => void handleAddHighlight(color)}
              >
                <span
                  className="m-swatch-dot"
                  style={{ background: HIGHLIGHT_COLORS_LIGHT[color] }}
                />
              </button>
            ))}
            <span className="m-float-divider" />
            <button
              type="button"
              className="m-float-action"
              onClick={() => void handleCopySelection()}
            >
              <Copy size={14} />
              <span>复制</span>
            </button>
            <button
              type="button"
              className="m-float-action"
              onClick={handleAskAiSelection}
            >
              <Sparkles size={14} />
              <span>问 AI</span>
            </button>
          </div>
        )}

        {/* Existing Highlight Edit Popover: recolor or delete */}
        {activeHighlight && (
          <div
            className="m-float-bar"
            style={{ top: "calc(64px + var(--safe-top))" }}
            role="toolbar"
            aria-label="编辑高亮颜色或删除"
          >
            {HIGHLIGHT_ORDER.map((color) => (
              <button
                key={color}
                type="button"
                className="m-swatch-btn"
                aria-label={`改为${HIGHLIGHT_LABELS[color]}`}
                onClick={() => void handleRecolorHighlight(activeHighlight, color)}
              >
                <span
                  className={`m-swatch-dot ${activeHighlight.color === color ? "selected" : ""}`}
                  style={{ background: HIGHLIGHT_COLORS_LIGHT[color] }}
                />
              </button>
            ))}
            <span className="m-float-divider" />
            <button
              type="button"
              className="m-float-action danger"
              onClick={() => void handleDeleteHighlight(activeHighlight)}
            >
              <Trash2 size={14} />
              <span>删除</span>
            </button>
          </div>
        )}
      </main>

      {/* Floating Bottom Toolbar HUD */}
      <footer
        className={`m-epub-hud-bottom ${hudVisible ? "" : "hidden-hud"}`}
        aria-hidden={!hudVisible}
      >
        <div className="m-epub-slider-row">
          <span className="m-hint folio-tabular" style={{ minWidth: 34 }}>
            {sliderDraft ?? progressPct}%
          </span>
          <input
            type="range"
            min={0}
            max={100}
            value={sliderDraft ?? progressPct}
            aria-label="全书阅读进度"
            onChange={(e) => setSliderDraft(Number(e.target.value))}
            onMouseUp={(e) => handleSliderCommit(Number((e.target as HTMLInputElement).value))}
            onTouchEnd={(e) => handleSliderCommit(Number((e.target as HTMLInputElement).value))}
          />
        </div>

        <nav className="m-epub-toolbar" aria-label="原文阅读工具栏">
          <button
            type="button"
            className="m-epub-tool-btn"
            onClick={() => setTocOpen(true)}
          >
            <ListTree size={18} strokeWidth={1.9} />
            <span>目录</span>
          </button>

          <button
            type="button"
            className="m-epub-tool-btn"
            onClick={() => onSwitchToSummary()}
          >
            <Layers size={18} strokeWidth={1.9} />
            <span>总结卡片</span>
          </button>

          <button
            type="button"
            className="m-epub-tool-btn"
            onClick={() => setSearchOpen(true)}
          >
            <Search size={18} strokeWidth={1.9} />
            <span>检索</span>
          </button>

          <button
            type="button"
            className="m-epub-tool-btn"
            onClick={handleOpenChapterAi}
          >
            <MessageSquare size={18} strokeWidth={1.9} />
            <span>本章 AI</span>
          </button>

          <button
            type="button"
            className="m-epub-tool-btn"
            onClick={() => setTypoOpen(true)}
          >
            <Type size={18} strokeWidth={1.9} />
            <span>排版</span>
          </button>
        </nav>
      </footer>

      {/* TOC Drawer */}
      <BottomSheet
        open={tocOpen}
        title="章节目录"
        height="72dvh"
        maxHeight="72dvh"
        onClose={() => setTocOpen(false)}
      >
        <div className="m-action-list">
          {tocEntries.length === 0 ? (
            <div className="m-hint" style={{ padding: "16px 0", textAlign: "center" }}>
              暂无目录项
            </div>
          ) : (
            tocEntries.map((entry, idx) => (
              <button
                key={entry.id}
                type="button"
                className="m-action-row"
                style={{
                  paddingLeft: 14 + Math.min(entry.depth, 3) * 14,
                  ...(entry.label === currentChapterTitle
                    ? {
                        borderColor: "var(--savor-primary)",
                        background: "var(--savor-accent-soft)",
                        color: "var(--savor-accent-ink)",
                      }
                    : {}),
                }}
                onClick={() => handleTocSelect(entry, idx)}
              >
                <span className="folio-truncate" style={{ fontSize: 13.5 }}>
                  {entry.label}
                </span>
              </button>
            ))
          )}
        </div>
      </BottomSheet>

      {/* In-Book Search Sheet */}
      <InBookSearchSheet
        open={searchOpen}
        bookHash={bookHash}
        onSelectHit={handleSearchHit}
        onClose={() => setSearchOpen(false)}
      />

      {/* Typography Settings Sheet */}
      <TypographySheet
        open={typoOpen}
        settings={settings}
        onPatch={onPatchSettings}
        onClose={() => setTypoOpen(false)}
      />

      {/* AI Chat Sheet */}
      <AiChatSheet
        open={aiOpen}
        bookHash={bookHash}
        bookTitle={detail?.book.title || ""}
        launchContext={aiLaunch}
        availableChapterContext={availableChapterContext}
        onCiteClick={(sourceId) => setPeekSourceId(sourceId)}
        onOpenAiSettings={onOpenAiSettings}
        onClose={() => setAiOpen(false)}
      />

      {/* Centered Citation Modal (opened from AI reply citations or search) */}
      <CitationBottomSheet
        open={Boolean(peekSourceId)}
        bookHash={bookHash}
        sourceId={peekSourceId}
        citationFontSize={settings.citationFontSize}
        onChangeCitationFontSize={(size) => onPatchSettings({ citationFontSize: size })}
        zIndex={74}
        backPriority={BACK_PRIORITY.NESTED_SHEET}
        onClose={() => setPeekSourceId(null)}
        onOpenInEpub={(source) => {
          setPeekSourceId(null);
          setAiOpen(false);
          if (viewRef.current?.book) {
            const resolved = source.spineHref
              ? resolveSectionForHref(viewRef.current.book, source.spineHref)
              : null;
            if (resolved !== null) {
              void viewRef.current.goTo(resolved).catch(() => {});
            } else {
              void viewRef.current.goTo(Math.max(0, source.chapterIndex)).catch(() => {});
            }
          } else {
            const matchedFallbackIdx = fallbackChapters.findIndex(
              (ch) => ch.chapterIndex === source.chapterIndex,
            );
            setFallbackChapterIdx(
              matchedFallbackIdx >= 0 ? matchedFallbackIdx : Math.max(0, source.chapterIndex),
            );
          }
        }}
      />
    </div>
  );
}
