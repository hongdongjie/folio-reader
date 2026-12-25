import { useEffect, useState } from "react";
import { BookOpen, Layers, Search, X } from "lucide-react";
import type { MobileSearchHit } from "@shared/contracts";
import { BottomSheet } from "./BottomSheet";
import { useMobileService } from "./serviceContext";

export interface InBookSearchSheetProps {
  open: boolean;
  bookHash: string;
  onSelectHit: (hit: MobileSearchHit) => void;
  onClose: () => void;
}

export function InBookSearchSheet({
  open,
  bookHash,
  onSelectHit,
  onClose,
}: InBookSearchSheetProps) {
  const service = useMobileService();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<MobileSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      service
        .searchInBook(bookHash, trimmed)
        .then((res) => {
          if (!cancelled) {
            setHits(res);
            setSearching(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setHits([]);
            setSearching(false);
          }
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, bookHash, query, service]);

  return (
    <BottomSheet
      open={open}
      title="书内检索"
      height="76dvh"
      maxHeight="76dvh"
      onClose={onClose}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="m-search-input-wrap" style={{ height: 44 }}>
          <Search size={16} strokeWidth={2} />
          <input
            type="search"
            autoFocus
            value={query}
            placeholder="搜索总结卡片与原文段落…"
            aria-label="书内检索关键字"
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="m-icon-btn"
              style={{ width: 34, height: 34, minWidth: 34, minHeight: 34 }}
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X size={15} />
            </button>
          )}
        </div>

        {!query.trim() ? (
          <div className="m-hint" style={{ textAlign: "center", padding: "24px 8px" }}>
            输入关键词可同时检索当前书的总结卡片与原文索引
          </div>
        ) : searching ? (
          <div className="m-hint" style={{ textAlign: "center", padding: "24px 8px" }}>
            正在检索…
          </div>
        ) : hits.length === 0 ? (
          <div className="m-hint" style={{ textAlign: "center", padding: "24px 8px" }}>
            未找到包含「{query.trim()}」的内容
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="m-hint folio-tabular">找到 {hits.length} 条命中结果</div>
            {hits.map((hit, idx) => (
              <button
                key={`${hit.kind}-${hit.itemId ?? hit.sourceId ?? idx}`}
                type="button"
                onClick={() => {
                  onSelectHit(hit);
                  onClose();
                }}
                style={{
                  padding: "11px 12px",
                  borderRadius: 12,
                  border: "1px solid var(--savor-border)",
                  background: "var(--savor-surface-low)",
                  textAlign: "left",
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                  cursor: "pointer",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span
                    className="m-view-badge"
                    style={
                      hit.kind === "source"
                        ? {
                            background: "var(--savor-surface-high)",
                            color: "var(--savor-ink-2)",
                          }
                        : undefined
                    }
                  >
                    {hit.kind === "summary" ? (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                        <Layers size={11} /> 总结
                      </span>
                    ) : (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                        <BookOpen size={11} /> 原文
                      </span>
                    )}
                  </span>
                  <span
                    className="folio-truncate"
                    style={{ fontSize: 13.5, fontWeight: 600, color: "var(--savor-ink)" }}
                  >
                    {hit.title}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 12.5,
                    lineHeight: 1.55,
                    color: "var(--savor-ink-2)",
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    overflow: "hidden",
                  }}
                >
                  {hit.snippet}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
