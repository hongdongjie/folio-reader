/**
 * Folio Mobile — Zero-Dependency Offline EPUB Metadata Extractor (Cover & Author)
 *
 * Parses EPUB ZIP archives natively (`META-INF/container.xml` + OPF) using
 * standard `DecompressionStream("deflate-raw")` with a pure-JS RFC 1951 fallback.
 * Includes strict decompression byte guardrails and a valid minimal EPUB builder
 * for browser previews and tests.
 */

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const MAX_XML_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_COVER_ENTRY_BYTES = 5 * 1024 * 1024;
export const MAX_FIGURE_ENTRY_BYTES = 15 * 1024 * 1024;
export const FOLIO_EPUB_SCHEME = "folio-epub://";

const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

export interface ExtractedEpubMeta {
  coverDataUrl: string | null;
  author: string;
}

export interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

// =============================================================================
// 1. Minimal ZIP Reader (STORE & DEFLATE)
// =============================================================================

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen <= bytes.byteLength) {
        return pos;
      }
    }
  }
  return -1;
}

export function parseZipDirectory(bytes: Uint8Array): Map<string, ZipCentralEntry> {
  const entries = new Map<string, ZipCentralEntry>();
  if (bytes.byteLength < 22) return entries;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);
  if (eocdOffset < 0) return entries;

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > bytes.byteLength) return entries;

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries && cursor + 46 <= cdEnd; i++) {
    if (view.getUint32(cursor, true) !== CD_SIG) break;
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > cdEnd) break;

    const rawName = textDecoder.decode(bytes.subarray(nameStart, nameEnd));
    const normalizedName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    entries.set(normalizedName, {
      name: normalizedName,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = nameEnd + extraLen + commentLen;
  }

  return entries;
}

function lookupZipEntry(
  entries: Map<string, ZipCentralEntry>,
  targetPath: string,
): ZipCentralEntry | null {
  const clean = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const exact = entries.get(clean);
  if (exact) return exact;

  const lower = clean.toLowerCase();
  for (const [key, entry] of entries.entries()) {
    if (key.toLowerCase() === lower) {
      return entry;
    }
  }
  return null;
}

async function inflateRawBytes(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "undefined") {
    try {
      const ds = new DecompressionStream("deflate-raw");
      const writer = ds.writable.getWriter();
      const copy = new Uint8Array(compressed.byteLength);
      copy.set(compressed);
      const writePromise = writer.write(copy).then(() => writer.close());

      const reader = ds.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error("EPUB 条目解压体积超限。");
          }
          chunks.push(value);
        }
      }
      await writePromise;

      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    } catch (err) {
      if (err instanceof Error && err.message.includes("超限")) {
        throw err;
      }
      // Fall through to pure-JS inflate fallback if `deflate-raw` is unsupported in this runtime.
    }
  }

  return inflateRawFallback(compressed, maxBytes);
}

// =============================================================================
// 2. Compact Pure-JS RFC 1951 Raw Inflate Fallback
// =============================================================================

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface HuffmanTable {
  counts: Int32Array;
  symbols: Int32Array;
  maxBits: number;
}

function buildHuffmanTable(lengths: Int32Array): HuffmanTable {
  let maxBits = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > maxBits) maxBits = lengths[i];
  }
  const counts = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) counts[lengths[i]]++;
  }
  const offsets = new Int32Array(maxBits + 1);
  let sum = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    offsets[bits] = sum;
    sum += counts[bits];
  }
  const symbols = new Int32Array(sum);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (len > 0) {
      symbols[offsets[len]++] = sym;
    }
  }
  return { counts, symbols, maxBits };
}

function inflateRawFallback(src: Uint8Array, maxBytes: number): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const readBits = (n: number): number => {
    while (bitCount < n) {
      if (bytePos >= src.byteLength) {
        throw new Error("Deflate 数据提前结束。");
      }
      bitBuf |= src[bytePos++] << bitCount;
      bitCount += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const decodeSymbol = (table: HuffmanTable): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code = (code << 1) | readBits(1);
      const count = table.counts[len];
      if (code - count < first) {
        return table.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
    }
    throw new Error("无效的 Huffman 编码。");
  };

  const fixedLitLengths = new Int32Array(288);
  fixedLitLengths.fill(8, 0, 144);
  fixedLitLengths.fill(9, 144, 256);
  fixedLitLengths.fill(7, 256, 280);
  fixedLitLengths.fill(8, 280, 288);
  const fixedLitTable = buildHuffmanTable(fixedLitLengths);

  const fixedDistLengths = new Int32Array(32);
  fixedDistLengths.fill(5);
  const fixedDistTable = buildHuffmanTable(fixedDistLengths);

  const out: number[] = [];
  let isFinal = 0;

  while (!isFinal) {
    isFinal = readBits(1);
    const blockType = readBits(2);

    if (blockType === 0) {
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > src.byteLength) throw new Error("Deflate 未压缩块头截断。");
      const len = src[bytePos] | (src[bytePos + 1] << 8);
      bytePos += 4;
      if (bytePos + len > src.byteLength) throw new Error("Deflate 未压缩块体截断。");
      if (out.length + len > maxBytes) throw new Error("EPUB 条目解压体积超限。");
      for (let i = 0; i < len; i++) {
        out.push(src[bytePos++]);
      }
    } else if (blockType === 1 || blockType === 2) {
      let litTable = fixedLitTable;
      let distTable = fixedDistTable;

      if (blockType === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;

        const clLengths = new Int32Array(19);
        for (let i = 0; i < hclen; i++) {
          clLengths[CL_ORDER[i]] = readBits(3);
        }
        const clTable = buildHuffmanTable(clLengths);

        const totalCodes = hlit + hdist;
        const lengths = new Int32Array(totalCodes);
        let idx = 0;
        while (idx < totalCodes) {
          const sym = decodeSymbol(clTable);
          if (sym < 16) {
            lengths[idx++] = sym;
          } else if (sym === 16) {
            const repeat = readBits(2) + 3;
            const prev = idx > 0 ? lengths[idx - 1] : 0;
            for (let r = 0; r < repeat && idx < totalCodes; r++) lengths[idx++] = prev;
          } else if (sym === 17) {
            const repeat = readBits(3) + 3;
            for (let r = 0; r < repeat && idx < totalCodes; r++) lengths[idx++] = 0;
          } else {
            const repeat = readBits(7) + 11;
            for (let r = 0; r < repeat && idx < totalCodes; r++) lengths[idx++] = 0;
          }
        }
        litTable = buildHuffmanTable(lengths.subarray(0, hlit));
        distTable = buildHuffmanTable(lengths.subarray(hlit, totalCodes));
      }

      while (true) {
        const sym = decodeSymbol(litTable);
        if (sym < 256) {
          if (out.length >= maxBytes) throw new Error("EPUB 条目解压体积超限。");
          out.push(sym);
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) {
            throw new Error("无效的 Deflate 长度符号。");
          }
          const length = LENGTH_BASE[lenIdx] + readBits(LENGTH_EXTRA[lenIdx]);
          const distSym = decodeSymbol(distTable);
          if (distSym < 0 || distSym >= DIST_BASE.length) {
            throw new Error("无效的 Deflate 距离符号。");
          }
          const dist = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
          if (dist > out.length) throw new Error("无效的 Deflate 回溯距离。");
          if (out.length + length > maxBytes) throw new Error("EPUB 条目解压体积超限。");
          for (let i = 0; i < length; i++) {
            out.push(out[out.length - dist]);
          }
        }
      }
    } else {
      throw new Error("不支持的 Deflate 块类型。");
    }
  }

  return new Uint8Array(out);
}

async function readZipEntryBytes(
  zipBytes: Uint8Array,
  entry: ZipCentralEntry,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes) {
    return null;
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > zipBytes.byteLength || view.getUint32(offset, true) !== LFH_SIG) {
    return null;
  }
  const fileNameLen = view.getUint16(offset + 26, true);
  const extraLen = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + fileNameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBytes.byteLength) return null;

  const rawSlice = zipBytes.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return rawSlice.slice();
  }
  if (entry.compressionMethod === 8) {
    return inflateRawBytes(rawSlice, maxBytes);
  }
  return null;
}

// =============================================================================
// 3. Container XML & OPF Parsing
// =============================================================================

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseXmlAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of tag.matchAll(attrRe)) {
    const key = match[1].toLowerCase();
    const rawVal = match[2] ?? match[3] ?? "";
    attrs[key] = decodeXmlEntities(rawVal);
  }
  return attrs;
}

function resolveRelativeZipPath(baseFilePath: string, href: string): string {
  const cleanHref = href.split("#")[0].split("?")[0].trim();
  let decoded = cleanHref;
  try {
    decoded = decodeURIComponent(cleanHref);
  } catch {
    // Keep original if percent-encoding is malformed.
  }

  const baseDir = baseFilePath.includes("/")
    ? baseFilePath.slice(0, baseFilePath.lastIndexOf("/"))
    : "";
  const combined = decoded.startsWith("/")
    ? decoded.slice(1)
    : baseDir
      ? `${baseDir}/${decoded}`
      : decoded;

  const segments: string[] = [];
  for (const seg of combined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      segments.pop();
    } else {
      segments.push(seg);
    }
  }
  return segments.join("/");
}

function inferImageMime(mediaType: string | undefined, href: string): string {
  if (mediaType && mediaType.toLowerCase().startsWith("image/")) {
    return mediaType.toLowerCase();
  }
  const lower = href.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return "";
}

export function inferImageMimeFromBytes(href: string, bytes: Uint8Array): string {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  const headText = textDecoder
    .decode(bytes.subarray(0, Math.min(256, bytes.byteLength)))
    .trimStart()
    .toLowerCase();
  if (headText.startsWith("<svg") || (headText.startsWith("<?xml") && headText.includes("<svg"))) {
    return "image/svg+xml";
  }
  return inferImageMime(undefined, href);
}

export function parseFolioEpubHref(href: string | null | undefined): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith(FOLIO_EPUB_SCHEME)) return null;
  const raw = trimmed.slice(FOLIO_EPUB_SCHEME.length).split(/[?#]/)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const normalized = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return null;
  const segs = normalized.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return null;
  return segs.join("/");
}

const FOLIO_IMG_INLINE_RE = /!\[((?:\\.|[^\]\n])*)\]\((folio-epub:\/\/[^)\s\n]+)\)/g;
const FOLIO_IMG_STANDALONE_RE = /^\s*!\[((?:\\.|[^\]\n])*)\]\((folio-epub:\/\/[^)\s\n]+)\)\s*$/;

export function stripFolioEpubImagesForSearch(text: string): string {
  if (!text.includes(FOLIO_EPUB_SCHEME)) return text;
  return text.replace(FOLIO_IMG_INLINE_RE, (_full, alt: string) => alt.replace(/\\\]/g, "]").trim());
}

export function stripFolioEpubImagesForPlainCopy(text: string): string {
  if (!text.includes(FOLIO_EPUB_SCHEME)) return text;
  const kept: string[] = [];
  let prevBlank = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (kept.length > 0 && !prevBlank) {
        kept.push("");
        prevBlank = true;
      }
      continue;
    }
    if (FOLIO_IMG_STANDALONE_RE.test(line)) {
      continue;
    }
    const cleaned = line.replace(FOLIO_IMG_INLINE_RE, "").trimEnd();
    if (cleaned.trim()) {
      kept.push(cleaned);
      prevBlank = false;
    }
  }
  while (kept.length > 0 && !kept[kept.length - 1]) {
    kept.pop();
  }
  return kept.join("\n");
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    let chunk = "";
    for (let j = 0; j < slice.length; j++) {
      chunk += String.fromCharCode(slice[j]);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(""));
}

export async function extractEpubAsset(
  epubBytes: Uint8Array,
  zipPath: string,
  preParsedEntries?: Map<string, ZipCentralEntry>,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const normalized = zipPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return null;
  const segs = normalized.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return null;

  const entries = preParsedEntries ?? parseZipDirectory(epubBytes);
  if (entries.size === 0) return null;
  const entry = lookupZipEntry(entries, segs.join("/"));
  if (!entry) return null;

  const assetBytes = await readZipEntryBytes(epubBytes, entry, MAX_FIGURE_ENTRY_BYTES);
  if (!assetBytes || assetBytes.byteLength === 0) return null;

  const mimeType = inferImageMimeFromBytes(entry.name, assetBytes);
  if (!mimeType.startsWith("image/")) return null;
  return { bytes: assetBytes, mimeType };
}

function extractOpfAuthor(opfXml: string): string {
  const authors: string[] = [];
  const creatorRe = /<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/gi;
  for (const match of opfXml.matchAll(creatorRe)) {
    const stripped = decodeXmlEntities(match[1].replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (stripped && !authors.includes(stripped)) {
      authors.push(stripped);
    }
  }
  return authors.join(" / ");
}

interface OpfManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
}

function extractOpfCoverItem(opfXml: string): OpfManifestItem | null {
  const items: OpfManifestItem[] = [];
  for (const match of opfXml.matchAll(/<item\b[^>]*\/?>/gi)) {
    const attrs = parseXmlAttributes(match[0]);
    if (!attrs.href) continue;
    items.push({
      id: attrs.id ?? "",
      href: attrs.href,
      mediaType: attrs["media-type"] ?? "",
      properties: attrs.properties ?? "",
    });
  }

  // 1. EPUB 3 `properties="cover-image"`
  const epub3Cover = items.find((item) =>
    item.properties
      .split(/\s+/)
      .map((p) => p.toLowerCase())
      .includes("cover-image"),
  );
  if (epub3Cover) return epub3Cover;

  // 2. EPUB 2 `<meta name="cover" content="..."/>`
  let coverMetaId = "";
  for (const match of opfXml.matchAll(/<meta\b[^>]*\/?>/gi)) {
    const attrs = parseXmlAttributes(match[0]);
    if ((attrs.name ?? "").toLowerCase() === "cover" && attrs.content) {
      coverMetaId = attrs.content.trim();
      break;
    }
  }
  if (coverMetaId) {
    const byId = items.find((item) => item.id === coverMetaId);
    if (byId && (!byId.mediaType || byId.mediaType.toLowerCase().startsWith("image/"))) {
      return byId;
    }
  }

  // 3. Common ID/href fallbacks for image items
  const imageItems = items.filter((item) => item.mediaType.toLowerCase().startsWith("image/"));
  const byCommonId = imageItems.find((item) => {
    const lowerId = item.id.toLowerCase();
    return lowerId === "cover-image" || lowerId === "cover" || lowerId === "cover-img";
  });
  if (byCommonId) return byCommonId;

  const byHref = imageItems.find((item) => item.href.toLowerCase().includes("cover"));
  if (byHref) return byHref;

  return null;
}

export async function extractEpubMetadata(
  input: Uint8Array | Blob | ArrayBuffer,
): Promise<ExtractedEpubMeta> {
  try {
    let bytes: Uint8Array;
    if (input instanceof Uint8Array) {
      bytes = input;
    } else if (input instanceof ArrayBuffer) {
      bytes = new Uint8Array(input);
    } else {
      bytes = new Uint8Array(await input.arrayBuffer());
    }

    const entries = parseZipDirectory(bytes);
    if (entries.size === 0) {
      return { coverDataUrl: null, author: "" };
    }

    const containerEntry = lookupZipEntry(entries, "META-INF/container.xml");
    if (!containerEntry) {
      return { coverDataUrl: null, author: "" };
    }
    const containerBytes = await readZipEntryBytes(bytes, containerEntry, MAX_XML_ENTRY_BYTES);
    if (!containerBytes) {
      return { coverDataUrl: null, author: "" };
    }
    const containerXml = textDecoder.decode(containerBytes);
    const rootfileMatch = containerXml.match(/<rootfile\b[^>]*\/?>/i);
    if (!rootfileMatch) {
      return { coverDataUrl: null, author: "" };
    }
    const opfPath = parseXmlAttributes(rootfileMatch[0])["full-path"];
    if (!opfPath) {
      return { coverDataUrl: null, author: "" };
    }

    const opfEntry = lookupZipEntry(entries, opfPath);
    if (!opfEntry) {
      return { coverDataUrl: null, author: "" };
    }
    const opfBytes = await readZipEntryBytes(bytes, opfEntry, MAX_XML_ENTRY_BYTES);
    if (!opfBytes) {
      return { coverDataUrl: null, author: "" };
    }
    const opfXml = textDecoder.decode(opfBytes);

    const author = extractOpfAuthor(opfXml);
    let coverDataUrl: string | null = null;

    const coverItem = extractOpfCoverItem(opfXml);
    if (coverItem) {
      const coverZipPath = resolveRelativeZipPath(opfEntry.name, coverItem.href);
      const coverEntry = lookupZipEntry(entries, coverZipPath);
      if (coverEntry) {
        const coverBytes = await readZipEntryBytes(bytes, coverEntry, MAX_COVER_ENTRY_BYTES);
        if (coverBytes && coverBytes.byteLength > 0) {
          const mime = inferImageMime(coverItem.mediaType, coverItem.href) || "image/jpeg";
          coverDataUrl = `data:${mime};base64,${bytesToBase64(coverBytes)}`;
        }
      }
    }

    return { coverDataUrl, author };
  } catch {
    return { coverDataUrl: null, author: "" };
  }
}

// =============================================================================
// 4. Minimal Valid EPUB Builder (ZIP STORE, useful for Mocks & Tests)
// =============================================================================

let crcTable: Uint32Array | null = null;

function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZipStoreBytes(files: Array<{ name: string; data: Uint8Array | string }>): Uint8Array {
  const encodedFiles = files.map((file) => ({
    nameBytes: textEncoder.encode(file.name),
    dataBytes: typeof file.data === "string" ? textEncoder.encode(file.data) : file.data,
  }));

  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let offset = 0;

  for (const { nameBytes, dataBytes } of encodedFiles) {
    const crc = crc32(dataBytes);
    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, LFH_SIG, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.byteLength, true);
    lv.setUint32(22, dataBytes.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const cdHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, CD_SIG, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.byteLength, true);
    cv.setUint32(24, dataBytes.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdHeader.set(nameBytes, 46);

    localChunks.push(localHeader, dataBytes);
    cdChunks.push(cdHeader);
    offset += localHeader.byteLength + dataBytes.byteLength;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const chunk of cdChunks) cdSize += chunk.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, EOCD_SIG, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, encodedFiles.length, true);
  ev.setUint16(10, encodedFiles.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);

  const totalSize = cdOffset + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const chunk of localChunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  for (const chunk of cdChunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  out.set(eocd, cursor);
  return out;
}

export interface MinimalEpubOptions {
  title: string;
  author: string;
  chapters?: Array<{ id: string; title: string; paragraphs: string[] }>;
  coverBytes?: Uint8Array;
  coverMime?: string;
  coverFilename?: string;
  extraFiles?: Array<{ name: string; data: Uint8Array | string }>;
  epubVersion?: "2" | "3";
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildMinimalEpubBytes(options: MinimalEpubOptions): Uint8Array {
  const chapters = options.chapters ?? [
    {
      id: "ch1",
      title: "第一章",
      paragraphs: [`《${options.title}》示例正文段落。`],
    },
  ];

  const coverFilename = options.coverFilename ?? "images/cover.svg";
  const coverMime = options.coverMime ?? "image/svg+xml";
  const useEpub3 = (options.epubVersion ?? "3") === "3";

  const manifestItems: string[] = [];
  const spineItems: string[] = [];
  const files: Array<{ name: string; data: Uint8Array | string }> = [
    { name: "mimetype", data: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
  ];

  if (options.coverBytes) {
    files.push({ name: `OEBPS/${coverFilename}`, data: options.coverBytes });
    manifestItems.push(
      useEpub3
        ? `    <item id="cover-img" href="${escapeXml(coverFilename)}" media-type="${escapeXml(coverMime)}" properties="cover-image"/>`
        : `    <item id="cover-img" href="${escapeXml(coverFilename)}" media-type="${escapeXml(coverMime)}"/>`,
    );
  }

  for (const ch of chapters) {
    const href = `text/${ch.id}.xhtml`;
    manifestItems.push(
      `    <item id="${escapeXml(ch.id)}" href="${escapeXml(href)}" media-type="application/xhtml+xml"/>`,
    );
    spineItems.push(`    <itemref idref="${escapeXml(ch.id)}"/>`);
    const bodyHtml = ch.paragraphs.map((p) => `<p>${escapeXml(p)}</p>`).join("\n");
    files.push({
      name: `OEBPS/${href}`,
      data: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>${escapeXml(ch.title)}</title></head>
<body><h1>${escapeXml(ch.title)}</h1>${bodyHtml}</body>
</html>`,
    });
  }

  const coverMetaTag = options.coverBytes ? `\n    <meta name="cover" content="cover-img"/>` : "";
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${useEpub3 ? "3.0" : "2.0"}" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:folio-sample</dc:identifier>
    <dc:title>${escapeXml(options.title)}</dc:title>
    <dc:creator>${escapeXml(options.author)}</dc:creator>
    <dc:language>zh-CN</dc:language>${coverMetaTag}
  </metadata>
  <manifest>
${manifestItems.join("\n")}
  </manifest>
  <spine>
${spineItems.join("\n")}
  </spine>
</package>`;

  if (options.extraFiles && options.extraFiles.length > 0) {
    for (const extra of options.extraFiles) {
      files.push(extra);
    }
  }

  files.push({ name: "OEBPS/content.opf", data: opf });
  return buildZipStoreBytes(files);
}
