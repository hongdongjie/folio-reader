import { useState } from "react";
import type { MobileBookRecord } from "@shared/contracts";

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

export function pickCoverPalette(seed: string): { bg: string; fg: string } {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTES[hash % FALLBACK_PALETTES.length];
}

export function BookCover({
  book,
  compact = false,
}: {
  book: Pick<MobileBookRecord, "id" | "title" | "author" | "coverDataUrl">;
  compact?: boolean;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const palette = pickCoverPalette(book.title || book.id);

  if (book.coverDataUrl && !imgFailed) {
    return (
      <div className="m-cover-wrap">
        <img
          src={book.coverDataUrl}
          alt={book.title}
          className="m-cover-img"
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
      </div>
    );
  }

  return (
    <div className="m-cover-wrap">
      <div
        className="m-cover-fallback"
        style={{
          background: palette.bg,
          color: palette.fg,
          padding: compact ? "6px 5px" : undefined,
        }}
      >
        <div
          className="m-cover-title"
          style={compact ? { fontSize: 9.5, WebkitLineClamp: 3 } : undefined}
        >
          {book.title}
        </div>
        {!compact && <div className="m-cover-author">{book.author || "未知作者"}</div>}
      </div>
    </div>
  );
}

export function BookRowSwatch({
  book,
}: {
  book: Pick<MobileBookRecord, "id" | "title" | "coverDataUrl">;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const palette = pickCoverPalette(book.title || book.id);

  return (
    <div className="m-row-swatch" style={{ background: palette.bg }}>
      {book.coverDataUrl && !imgFailed ? (
        <img
          src={book.coverDataUrl}
          alt={book.title}
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <div
          style={{
            width: "100%",
            height: "100%",
            padding: 3,
            color: palette.fg,
            fontSize: 8,
            fontWeight: 700,
            lineHeight: 1.2,
            overflow: "hidden",
          }}
        >
          {book.title.slice(0, 6)}
        </div>
      )}
    </div>
  );
}
