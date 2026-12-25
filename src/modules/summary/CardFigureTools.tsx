import { useEffect, useMemo, useState } from "react";
import { Check, ImageOff, ImagePlus, Sparkles, X } from "lucide-react";
import type { BookFigure, SummaryItem } from "@/contracts/domain";
import {
  extractFigureZipPathsFromBody,
  extractSourceBlockPositions,
  getCachedEpubImageUrl,
  insertFigureAfterParagraph,
  loadEpubImageUrl,
  parseBodyParagraphBlocks,
} from "@/lib/epubFigures";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";

export interface LightboxImageInfo {
  src: string;
  alt: string;
  zipPath: string;
}

export function CardFigureLightbox({
  image,
  onClose,
  onAskAi,
}: {
  image: LightboxImageInfo;
  onClose: () => void;
  /** Shows a `问 AI` action in the lightbox top bar for asking about this exact figure */
  onAskAi?: (image: LightboxImageInfo) => void;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return (
    <div
      className="card-lightbox-mask"
      role="dialog"
      aria-modal="true"
      aria-label={image.alt ? `放大查看插图：${image.alt}` : "放大查看原书插图"}
      onClick={onClose}
    >
      {onAskAi && (
        <button
          type="button"
          className="card-lightbox-ask"
          aria-label="就这张插图问 AI"
          title="就这张插图问 AI"
          onClick={(e) => {
            e.stopPropagation();
            onAskAi(image);
          }}
        >
          <Sparkles size={14} strokeWidth={2} />
          <span>问 AI</span>
        </button>
      )}
      <button
        type="button"
        className="card-lightbox-close"
        aria-label="关闭图片预览"
        title="关闭 (Esc)"
        onClick={onClose}
      >
        <X size={18} strokeWidth={2} />
      </button>
      <div className="card-lightbox-stage" onClick={(e) => e.stopPropagation()}>
        <img
          src={image.src}
          alt={image.alt || "原书插图"}
          className="card-lightbox-img"
        />
        {image.alt && <div className="card-lightbox-caption">{image.alt}</div>}
      </div>
    </div>
  );
}

function PickerThumb({ bookId, zipPath, alt }: { bookId: string; zipPath: string; alt: string }) {
  const [src, setSrc] = useState<string | null | undefined>(() =>
    getCachedEpubImageUrl(bookId, zipPath),
  );

  useEffect(() => {
    let cancelled = false;
    const cached = getCachedEpubImageUrl(bookId, zipPath);
    if (cached !== undefined) {
      setSrc(cached);
      return;
    }
    setSrc(undefined);
    void loadEpubImageUrl(bookId, zipPath).then((url) => {
      if (!cancelled) setSrc(url);
    });
    return () => {
      cancelled = true;
    };
  }, [bookId, zipPath]);

  if (src === undefined) {
    return <div className="figure-picker-thumb-skeleton" aria-hidden="true" />;
  }
  if (!src) {
    return (
      <div className="figure-picker-thumb-empty">
        <ImageOff size={16} strokeWidth={1.7} />
      </div>
    );
  }
  return <img src={src} alt={alt || "原书插图"} className="figure-picker-thumb-img" loading="lazy" />;
}

export interface CardFigurePickerModalProps {
  bookId: string;
  item: SummaryItem;
  busy?: boolean;
  onConfirm: (nextBody: string, proseSlotIndex: number) => void;
  onClose: () => void;
}

export function CardFigurePickerModal({
  bookId,
  item,
  busy = false,
  onConfirm,
  onClose,
}: CardFigurePickerModalProps) {
  const [figures, setFigures] = useState<BookFigure[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedFigureId, setSelectedFigureId] = useState<string | null>(null);
  const [captionInput, setCaptionInput] = useState("");
  const [targetProseIndex, setTargetProseIndex] = useState(0);

  const proseBlocks = useMemo(
    () => parseBodyParagraphBlocks(item.body).filter((b) => !b.isFigure),
    [item.body],
  );

  const attachedZipSet = useMemo(() => {
    return new Set(extractFigureZipPathsFromBody(item.body).map((z) => z.toLowerCase()));
  }, [item.body]);

  useEffect(() => {
    setTargetProseIndex(0);
  }, [item.id, item.chapterId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    if (!isTauriRuntime()) {
      setFigures([]);
      setLoading(false);
      return;
    }
    callIpc("book_figures_list", { bookId, chapterId: item.chapterId })
      .then((list) => {
        if (!cancelled) {
          setFigures(list);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(String(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, item.chapterId]);

  const rankedFigures = useMemo(() => {
    const positions = extractSourceBlockPositions(item.sourceIds);
    const spineBounds = new Map<number, { min: number; max: number }>();
    for (const pos of positions) {
      const cur = spineBounds.get(pos.spineIndex);
      if (!cur) {
        spineBounds.set(pos.spineIndex, { min: pos.blockIndex, max: pos.blockIndex });
      } else {
        cur.min = Math.min(cur.min, pos.blockIndex);
        cur.max = Math.max(cur.max, pos.blockIndex);
      }
    }

    const withScore = figures.map((fig, idx) => {
      const range = spineBounds.get(fig.spineIndex);
      let isNear = false;
      let distance = 100_000 + idx;
      if (range) {
        if (fig.afterBlockIndex >= range.min - 2 && fig.afterBlockIndex <= range.max + 2) {
          isNear = true;
          distance = Math.abs(fig.afterBlockIndex - range.min);
        } else {
          distance =
            1000 +
            Math.min(
              Math.abs(fig.afterBlockIndex - range.min),
              Math.abs(fig.afterBlockIndex - range.max),
            );
        }
      }
      return { fig, isNear, distance, originalIndex: idx };
    });

    withScore.sort((a, b) => {
      if (a.isNear !== b.isNear) return a.isNear ? -1 : 1;
      if (a.distance !== b.distance) return a.distance - b.distance;
      return a.originalIndex - b.originalIndex;
    });
    return withScore;
  }, [figures, item.sourceIds]);

  const selectedFigure = useMemo(
    () => rankedFigures.find((r) => r.fig.id === selectedFigureId)?.fig ?? null,
    [rankedFigures, selectedFigureId],
  );

  // Auto-select first unattached nearby figure when figures finish loading
  useEffect(() => {
    if (rankedFigures.length === 0 || selectedFigureId) return;
    const preferred =
      rankedFigures.find((r) => !attachedZipSet.has(r.fig.zipPath.toLowerCase())) ??
      rankedFigures[0];
    if (preferred) {
      setSelectedFigureId(preferred.fig.id);
      setCaptionInput(preferred.fig.caption || preferred.fig.alt || "");
    }
  }, [rankedFigures, selectedFigureId, attachedZipSet]);

  const handleSelectFigure = (fig: BookFigure) => {
    setSelectedFigureId(fig.id);
    setCaptionInput(fig.caption || fig.alt || "");
  };

  const handleInsert = () => {
    if (!selectedFigure || busy) return;
    const safeProseIdx = Math.min(targetProseIndex, Math.max(0, proseBlocks.length - 1));
    const nextBody = insertFigureAfterParagraph(
      item.body,
      safeProseIdx,
      selectedFigure,
      captionInput,
    );
    onConfirm(nextBody, safeProseIdx);
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div
        className="figure-picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label="附上原书插图"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="figure-picker-head">
          <div>
            <div style={{ fontSize: 13.5, fontWeight: 650 }}>附上原书插图</div>
            <div style={{ fontSize: 11.5, color: "var(--savor-ink-3)", marginTop: 2 }}>
              仅从本书 EPUB 本章已有插图中选取，按需插入对应段落下方
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {loading ? (
          <div className="figure-picker-empty">正在读取本章 EPUB 插图索引…</div>
        ) : error ? (
          <div className="figure-picker-empty" style={{ color: "var(--folio-danger)" }}>
            读取插图失败：{error}
          </div>
        ) : rankedFigures.length === 0 ? (
          <div className="figure-picker-empty">
            <ImageOff size={22} strokeWidth={1.6} style={{ opacity: 0.55 }} />
            <div>本章 EPUB 原文没有可附上的正文插图</div>
          </div>
        ) : (
          <>
            <div className="figure-picker-grid">
              {rankedFigures.map(({ fig, isNear }) => {
                const isSelected = fig.id === selectedFigureId;
                const isAttached = attachedZipSet.has(fig.zipPath.toLowerCase());
                const label = fig.caption || fig.alt || fig.zipPath.split("/").pop() || "原书插图";
                return (
                  <button
                    key={fig.id}
                    type="button"
                    className={`figure-picker-tile ${isSelected ? "selected" : ""}`}
                    onClick={() => handleSelectFigure(fig)}
                  >
                    <div className="figure-picker-thumb-wrap">
                      <PickerThumb bookId={bookId} zipPath={fig.zipPath} alt={label} />
                      <div className="figure-picker-badges">
                        {isNear && <span className="figure-picker-badge near">附近原文</span>}
                        {isAttached && (
                          <span className="figure-picker-badge attached">
                            <Check size={10} strokeWidth={2.5} /> 已附图
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="figure-picker-tile-label" title={label}>
                      {label}
                    </div>
                  </button>
                );
              })}
            </div>

            {proseBlocks.length > 0 && (
              <div className="figure-picker-section">
                <div className="figure-picker-label">插入位置</div>
                <div className="figure-picker-slots">
                  {proseBlocks.map((blk) => (
                    <button
                      key={blk.proseIndex}
                      type="button"
                      className={`figure-picker-slot-btn ${targetProseIndex === blk.proseIndex ? "active" : ""}`}
                      onClick={() => setTargetProseIndex(blk.proseIndex)}
                    >
                      <span className="figure-picker-slot-num">第 {blk.proseIndex + 1} 段下方</span>
                      <span className="figure-picker-slot-preview folio-truncate">{blk.preview}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="figure-picker-section">
              <label className="figure-picker-label" htmlFor="folio-figure-caption-input">
                图注文字（可选）
              </label>
              <input
                id="folio-figure-caption-input"
                type="text"
                className="savor-input"
                value={captionInput}
                placeholder="输入简洁图注，留空则不显示图注文字"
                onChange={(e) => setCaptionInput(e.target.value)}
              />
            </div>
          </>
        )}

        <div className="figure-picker-foot">
          <button type="button" className="btn-tonal surface" disabled={busy} onClick={onClose}>
            取消
          </button>
          {rankedFigures.length > 0 && (
            <button
              type="button"
              className="btn-filled"
              disabled={!selectedFigure || busy}
              onClick={handleInsert}
            >
              <ImagePlus size={13} strokeWidth={2} />
              <span>{busy ? "正在保存…" : "插入该图"}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
