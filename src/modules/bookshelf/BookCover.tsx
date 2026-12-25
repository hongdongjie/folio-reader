import { useEffect, useState } from "react";
import type { Book } from "@/contracts/domain";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";

const FALLBACK_PALETTES: readonly { bg: string; fg: string }[] = [
  { bg: "#3B4D61", fg: "#F7F5F0" },
  { bg: "#84422F", fg: "#FDF7F2" },
  { bg: "#313B4D", fg: "#F3F5FA" },
  { bg: "#486644", fg: "#F5FAF3" },
  { bg: "#5C4D6B", fg: "#F9F6FC" },
  { bg: "#34616B", fg: "#F3FAFB" },
  { bg: "#735847", fg: "#FCF8F4" },
  { bg: "#916D43", fg: "#FFFBF3" },
];

const coverDataUrlCache = new Map<string, string | null>();

export function pickCoverPalette(seed: string): { bg: string; fg: string } {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTES[hash % FALLBACK_PALETTES.length];
}

function useBookCoverDataUrl(book: Book): string | null {
  const cacheKey = `${book.id}:${book.coverPath ?? ""}`;
  const [dataUrl, setDataUrl] = useState<string | null>(() => {
    if (!book.coverPath) return null;
    return coverDataUrlCache.get(cacheKey) ?? null;
  });

  useEffect(() => {
    if (!book.coverPath || !isTauriRuntime()) {
      setDataUrl(null);
      return;
    }
    if (coverDataUrlCache.has(cacheKey)) {
      setDataUrl(coverDataUrlCache.get(cacheKey) ?? null);
      return;
    }
    let cancelled = false;
    callIpc("books_read_cover_data_url", { bookId: book.id })
      .then((url) => {
        coverDataUrlCache.set(cacheKey, url);
        if (!cancelled) setDataUrl(url);
      })
      .catch(() => {
        coverDataUrlCache.set(cacheKey, null);
        if (!cancelled) setDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [book.id, book.coverPath, cacheKey]);

  return dataUrl;
}

export function BookCover({ book }: { book: Book }) {
  const dataUrl = useBookCoverDataUrl(book);
  const [imgFailed, setImgFailed] = useState(false);
  const palette = pickCoverPalette(book.title || book.id);

  if (dataUrl && !imgFailed) {
    return (
      <div className="book-cover-wrap">
        <img
          src={dataUrl}
          alt={book.title}
          className="book-cover-img"
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
        {book.sourceFormat === "markdown" && (
          <span className="book-format-badge" title="Markdown 文档">
            MD
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="book-cover-wrap">
      <div
        className="book-cover-fallback"
        style={{ background: palette.bg, color: palette.fg }}
      >
        <div className="book-cover-title">{book.title}</div>
        <div className="book-cover-author">{book.author || "未知作者"}</div>
      </div>
      {book.sourceFormat === "markdown" && (
        <span className="book-format-badge" title="Markdown 文档">
          MD
        </span>
      )}
    </div>
  );
}

export function BookRowSwatch({ book }: { book: Book }) {
  const dataUrl = useBookCoverDataUrl(book);
  const [imgFailed, setImgFailed] = useState(false);
  const palette = pickCoverPalette(book.title || book.id);

  return (
    <div className="row-swatch" style={{ background: palette.bg }}>
      {dataUrl && !imgFailed && (
        <img
          src={dataUrl}
          alt={book.title}
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
      )}
    </div>
  );
}
