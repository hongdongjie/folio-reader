import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { SearchHit } from "@/contracts/ipc";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";
import { useAppStore } from "@/stores/appStore";
import { useFolioBus } from "@/components/folioUiBus";
import { FIND_INPUT_DATA_ATTR } from "@/components/shortcuts";
import { PREVIEW_SUMMARY_ITEMS } from "@/components/previewData";

export function FindBar() {
  const {
    tabs,
    activeTab,
    setFindBarOpen,
    openCitationPeek,
  } = useAppStore();

  const findFocusNonce = useFolioBus((s) => s.findFocusNonce);
  const requestSummaryJump = useFolioBus((s) => s.requestSummaryJump);
  const requestEpubNav = useFolioBus((s) => s.requestEpubNav);

  const currentBookTab = tabs.find((t) => t.bookId === activeTab) ?? null;

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [searching, setSearching] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [findFocusNonce]);

  const jumpToHit = useCallback(
    (hit: SearchHit) => {
      if (!currentBookTab) return;
      if (hit.kind === "summary") {
        requestSummaryJump({
          bookId: currentBookTab.bookId,
          itemId: hit.itemId,
          chapterId: hit.chapterId,
        });
        return;
      }

      // Source hit: resolve via citation peek or direct EPUB navigation
      if (hit.sourceId) {
        if (currentBookTab.screen === "epub" && isTauriRuntime()) {
          void callIpc("book_peek_citation", {
            bookId: currentBookTab.bookId,
            sourceId: hit.sourceId,
            radius: 1,
          })
            .then((peek) => {
              requestEpubNav({
                bookId: currentBookTab.bookId,
                cfi: peek.sourceBlock.cfiStart ?? null,
                spineHref: peek.sourceBlock.spineHref,
                textQuote: peek.sourceBlock.textQuote,
              });
            })
            .catch(() => {
              openCitationPeek(currentBookTab.bookId, hit.sourceId!);
            });
        } else {
          openCitationPeek(currentBookTab.bookId, hit.sourceId);
        }
      }
    },
    [currentBookTab, requestSummaryJump, requestEpubNav, openCitationPeek],
  );

  // Debounced search query
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || !currentBookTab) {
      setHits([]);
      setActiveIndex(0);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        let result: SearchHit[] = [];
        if (isTauriRuntime()) {
          const scope =
            currentBookTab.screen === "summary"
              ? "summary"
              : currentBookTab.screen === "epub"
                ? "source"
                : "all";
          result = await callIpc("book_search", {
            bookId: currentBookTab.bookId,
            query: trimmed,
            scope,
          });
        } else {
          const previewItems = PREVIEW_SUMMARY_ITEMS[currentBookTab.bookId] ?? [];
          const lower = trimmed.toLowerCase();
          result = previewItems
            .filter(
              (it) =>
                it.title.toLowerCase().includes(lower) ||
                it.body.toLowerCase().includes(lower),
            )
            .map((it) => ({
              kind: "summary" as const,
              bookId: currentBookTab.bookId,
              chapterId: it.chapterId,
              itemId: it.id,
              title: it.title,
              snippet: it.body.slice(0, 80),
            }));
        }

        if (!cancelled) {
          setHits(result);
          setActiveIndex(0);
          if (result.length > 0) {
            jumpToHit(result[0]);
          }
        }
      } catch {
        if (!cancelled) {
          setHits([]);
          setActiveIndex(0);
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, currentBookTab, jumpToHit]);

  const stepHit = (delta: number) => {
    if (hits.length === 0) return;
    const nextIdx = (activeIndex + delta + hits.length) % hits.length;
    setActiveIndex(nextIdx);
    jumpToHit(hits[nextIdx]);
  };

  const placeholder = !currentBookTab
    ? "请先打开书籍后检索…"
    : currentBookTab.screen === "summary"
      ? "检索总结原子笔记…"
      : currentBookTab.screen === "epub"
        ? "检索 EPUB 原文…"
        : "检索当前书籍内容…";

  return (
    <div className="find-bar" role="search" aria-label="文内检索">
      <Search size={13} strokeWidth={2} style={{ color: "var(--savor-ink-3)", flexShrink: 0 }} />
      <input
        ref={inputRef}
        type="text"
        value={query}
        disabled={!currentBookTab}
        placeholder={placeholder}
        aria-label="文内检索关键词"
        {...{ [FIND_INPUT_DATA_ATTR]: "true" }}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            stepHit(e.shiftKey ? -1 : 1);
          }
        }}
      />

      {query.trim() && currentBookTab && (
        <span
          className="folio-tabular"
          style={{ fontSize: 11, color: "var(--savor-ink-3)", minWidth: 32, textAlign: "center" }}
        >
          {searching ? "…" : hits.length > 0 ? `${activeIndex + 1}/${hits.length}` : "0/0"}
        </span>
      )}

      <button
        type="button"
        className="icon-btn"
        style={{ width: 22, height: 22 }}
        disabled={hits.length === 0}
        title="上一处 (Shift+Enter)"
        aria-label="上一处匹配"
        onClick={() => stepHit(-1)}
      >
        <ChevronUp size={13} />
      </button>

      <button
        type="button"
        className="icon-btn"
        style={{ width: 22, height: 22 }}
        disabled={hits.length === 0}
        title="下一处 (Enter)"
        aria-label="下一处匹配"
        onClick={() => stepHit(1)}
      >
        <ChevronDown size={13} />
      </button>

      <button
        type="button"
        className="icon-btn"
        style={{ width: 22, height: 22 }}
        title="关闭检索 (Esc)"
        aria-label="关闭检索"
        onClick={() => setFindBarOpen(false)}
      >
        <X size={13} />
      </button>
    </div>
  );
}
