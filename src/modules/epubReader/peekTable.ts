import type { SourceBlock } from "@/contracts/domain";

export type TableSectionKind = "thead" | "tbody" | "tfoot" | "direct";
export type PeekTableViewMode = "table" | "cards";
export type PeekColumnWidthTier = "narrow" | "medium" | "wide";

export const WIDE_TABLE_CARD_COLUMN_THRESHOLD = 5;

export interface ParsedTableXPath {
  tableXPath: string;
  section: TableSectionKind;
  sectionIndex: number;
  rowXPath: string;
  rowIndex: number;
  cellTag: "th" | "td";
  cellIndex: number;
  cellXPath: string;
}

export interface PeekParagraphSegment {
  kind: "paragraph";
  key: string;
  blocks: SourceBlock[];
  isCode: boolean;
  afterFigureKeys: string[];
}

export interface PeekTableCell {
  colIndex: number;
  cellTag: "th" | "td";
  cellXPath: string;
  paragraphs: SourceBlock[][];
  containsTarget: boolean;
}

export interface PeekTableRow {
  key: string;
  section: TableSectionKind;
  sectionIndex: number;
  rowIndex: number;
  displayRowNumber: number | null;
  isHeader: boolean;
  cells: (PeekTableCell | null)[];
  containsTarget: boolean;
  omittedRowsBefore: number;
}

export interface PeekTableSegment {
  kind: "table";
  key: string;
  columnCount: number;
  headers: string[];
  columnWidthTiers: PeekColumnWidthTier[];
  headerRows: PeekTableRow[];
  bodyRows: PeekTableRow[];
  hasRealHeaders: boolean;
  containsTarget: boolean;
  defaultMode: PeekTableViewMode;
  afterFigureKeys: string[];
}

export type PeekSegment = PeekParagraphSegment | PeekTableSegment;

interface XPathSegmentInfo {
  tag: string;
  index: number;
  endOffset: number;
}

function parseXPathSegments(xpath: string): XPathSegmentInfo[] {
  const out: XPathSegmentInfo[] = [];
  let offset = 0;
  for (const raw of xpath.split("/")) {
    const endOffset = offset + raw.length;
    if (raw.length > 0) {
      const bracketIdx = raw.indexOf("[");
      if (bracketIdx >= 0) {
        const tag = raw.slice(0, bracketIdx).toLowerCase();
        const closeIdx = raw.indexOf("]", bracketIdx + 1);
        const rawNum = closeIdx > bracketIdx ? raw.slice(bracketIdx + 1, closeIdx) : "";
        const parsed = /^\d+$/.test(rawNum) ? Number(rawNum) : 1;
        out.push({ tag, index: parsed > 0 ? parsed : 1, endOffset });
      } else {
        out.push({ tag: raw.toLowerCase(), index: 1, endOffset });
      }
    }
    offset = endOffset + 1;
  }
  return out;
}

/**
 * Parse innermost `/table[N]/(thead|tbody|tfoot)?/tr[R]/(th|td)[C]` coordinates
 * from a `SourceBlock.xpath`. Mirrors backend `parse_table_xpath`.
 */
export function parseTableXPath(xpath: string): ParsedTableXPath | null {
  if (!xpath || !xpath.toLowerCase().includes("table")) {
    return null;
  }
  const segments = parseXPathSegments(xpath);
  let tablePos = -1;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].tag === "table") {
      tablePos = i;
      break;
    }
  }
  if (tablePos < 0) return null;

  const tableXPath = xpath.slice(0, segments[tablePos].endOffset);
  let cursor = tablePos + 1;

  let section: TableSectionKind = "direct";
  let sectionIndex = 1;
  const secSeg = segments[cursor];
  if (
    secSeg &&
    (secSeg.tag === "thead" || secSeg.tag === "tbody" || secSeg.tag === "tfoot")
  ) {
    section = secSeg.tag;
    sectionIndex = secSeg.index;
    cursor += 1;
  }

  const trSeg = segments[cursor];
  if (!trSeg || trSeg.tag !== "tr") {
    return null;
  }
  const rowXPath = xpath.slice(0, trSeg.endOffset);

  const cellSeg = segments[cursor + 1];
  if (!cellSeg || (cellSeg.tag !== "th" && cellSeg.tag !== "td")) {
    return null;
  }
  const cellXPath = xpath.slice(0, cellSeg.endOffset);

  return {
    tableXPath,
    section,
    sectionIndex,
    rowXPath,
    rowIndex: trSeg.index,
    cellTag: cellSeg.tag,
    cellIndex: cellSeg.index,
    cellXPath,
  };
}

function isCodeBlockParagraph(blocks: SourceBlock[]): boolean {
  return blocks.some((b) => b.xpath.includes("/pre[") || b.textQuote.includes("\n"));
}

interface RawCellEntry {
  cellTag: "th" | "td";
  cellIndex: number;
  cellXPath: string;
  blocks: SourceBlock[];
}

interface RawRowEntry {
  key: string;
  section: TableSectionKind;
  sectionIndex: number;
  rowIndex: number;
  cells: RawCellEntry[];
}

function groupBlocksInsideCell(blocks: SourceBlock[]): SourceBlock[][] {
  const paras: SourceBlock[][] = [];
  let lastKey = "";
  for (const blk of blocks) {
    const key = `${blk.chapterIndex}:${blk.blockIndex}`;
    if (paras.length > 0 && key === lastKey) {
      paras[paras.length - 1].push(blk);
    } else {
      paras.push([blk]);
      lastKey = key;
    }
  }
  return paras;
}

function cellPlainText(cell: PeekTableCell | null): string {
  if (!cell) return "";
  return cell.paragraphs
    .map((para) => para.map((b) => b.textQuote.trim()).filter(Boolean).join(" "))
    .filter(Boolean)
    .join(" ")
    .trim();
}

function estimateVisualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return width;
}

function classifyColumnWidthTier(maxVisualWidth: number): PeekColumnWidthTier {
  if (maxVisualWidth <= 10) return "narrow";
  if (maxVisualWidth <= 42) return "medium";
  return "wide";
}

export interface HighlightBlockRun {
  highlighted: boolean;
  blocks: SourceBlock[];
}

export function normalizeTargetBlockIds(
  target: string | ReadonlySet<string> | null | undefined,
): ReadonlySet<string> {
  if (!target) return new Set();
  if (typeof target === "string") return target ? new Set([target]) : new Set();
  return target;
}

/**
 * Splits ordered blocks inside a paragraph, code block, or table cell into contiguous
 * highlighted and non-highlighted runs so consecutive target sentences render inside
 * a single seamless `<mark class="cite-highlight">` element.
 */
export function splitHighlightRuns(
  blocks: SourceBlock[],
  targetIds: ReadonlySet<string>,
): HighlightBlockRun[] {
  const runs: HighlightBlockRun[] = [];
  for (const blk of blocks) {
    const highlighted = targetIds.has(blk.id);
    const last = runs[runs.length - 1];
    if (last && last.highlighted === highlighted) {
      last.blocks.push(blk);
    } else {
      runs.push({ highlighted, blocks: [blk] });
    }
  }
  return runs;
}

function buildTableSegment(
  tableKey: string,
  entries: { block: SourceBlock; parsed: ParsedTableXPath }[],
  targetBlockIds: ReadonlySet<string>,
): PeekTableSegment {
  const rawRows: RawRowEntry[] = [];
  const rawRowMap = new Map<string, RawRowEntry>();
  const afterFigureKeySet = new Set<string>();

  for (const { block, parsed } of entries) {
    afterFigureKeySet.add(`${block.chapterIndex}:${block.blockIndex}`);
    const rowKey = `${block.chapterIndex}:${parsed.rowXPath}`;
    let row = rawRowMap.get(rowKey);
    if (!row) {
      row = {
        key: rowKey,
        section: parsed.section,
        sectionIndex: parsed.sectionIndex,
        rowIndex: parsed.rowIndex,
        cells: [],
      };
      rawRowMap.set(rowKey, row);
      rawRows.push(row);
    }

    const existingCell = row.cells.find((c) => c.cellXPath === parsed.cellXPath);
    if (existingCell) {
      existingCell.blocks.push(block);
    } else {
      row.cells.push({
        cellTag: parsed.cellTag,
        cellIndex: parsed.cellIndex,
        cellXPath: parsed.cellXPath,
        blocks: [block],
      });
    }
  }

  // Assign 0-based columns per row, preserving empty-cell gaps and mixed th/td order
  let columnCount = 0;
  const placedRows: {
    raw: RawRowEntry;
    placedCells: Map<number, PeekTableCell>;
    containsTarget: boolean;
    allTh: boolean;
  }[] = [];

  for (const raw of rawRows) {
    let nextCol = 0;
    const lastTagIndex: { th: number; td: number } = { th: 0, td: 0 };
    const placedCells = new Map<number, PeekTableCell>();
    let rowHasTarget = false;
    let allTh = raw.cells.length > 0;

    for (const c of raw.cells) {
      const delta = Math.max(1, c.cellIndex - lastTagIndex[c.cellTag]);
      const colIndex = nextCol + (delta - 1);
      lastTagIndex[c.cellTag] = c.cellIndex;
      nextCol = colIndex + 1;
      if (colIndex + 1 > columnCount) {
        columnCount = colIndex + 1;
      }

      const cellHasTarget =
        targetBlockIds.size > 0 && c.blocks.some((b) => targetBlockIds.has(b.id));
      if (cellHasTarget) rowHasTarget = true;
      if (c.cellTag !== "th") allTh = false;

      placedCells.set(colIndex, {
        colIndex,
        cellTag: c.cellTag,
        cellXPath: c.cellXPath,
        paragraphs: groupBlocksInsideCell(c.blocks),
        containsTarget: cellHasTarget,
      });
    }

    placedRows.push({ raw, placedCells, containsTarget: rowHasTarget, allTh });
  }

  const hasExplicitThead = placedRows.some((r) => r.raw.section === "thead");
  const promoteFirstRowAsHeader =
    !hasExplicitThead &&
    placedRows.length >= 2 &&
    placedRows[0].raw.rowIndex === 1 &&
    placedRows[0].allTh;
  const hasRealHeaders = hasExplicitThead || promoteFirstRowAsHeader;

  const headerRows: PeekTableRow[] = [];
  const bodyRows: PeekTableRow[] = [];

  for (let i = 0; i < placedRows.length; i++) {
    const entry = placedRows[i];
    const isHeader =
      (hasExplicitThead && entry.raw.section === "thead") ||
      (promoteFirstRowAsHeader && i === 0);

    const cells: (PeekTableCell | null)[] = Array.from(
      { length: columnCount },
      (_, colIdx) => entry.placedCells.get(colIdx) ?? null,
    );

    const row: PeekTableRow = {
      key: entry.raw.key,
      section: entry.raw.section,
      sectionIndex: entry.raw.sectionIndex,
      rowIndex: entry.raw.rowIndex,
      displayRowNumber: null,
      isHeader,
      cells,
      containsTarget: entry.containsTarget,
      omittedRowsBefore: 0,
    };

    if (isHeader) {
      headerRows.push(row);
    } else {
      bodyRows.push(row);
    }
  }

  // Compute omitted row counts and human-friendly 1-based data row numbers
  const lastDirectHeaderRowIndex =
    promoteFirstRowAsHeader && headerRows.length > 0
      ? headerRows[headerRows.length - 1].rowIndex
      : 0;

  for (let i = 0; i < bodyRows.length; i++) {
    const cur = bodyRows[i];
    if (i === 0) {
      if (cur.section === "tbody" && cur.sectionIndex === 1 && cur.rowIndex > 1) {
        cur.omittedRowsBefore = cur.rowIndex - 1;
      } else if (cur.section === "direct") {
        const expectedFirstBody = lastDirectHeaderRowIndex + 1;
        if (cur.rowIndex > expectedFirstBody) {
          cur.omittedRowsBefore = cur.rowIndex - expectedFirstBody;
        }
      }
    } else {
      const prev = bodyRows[i - 1];
      if (
        cur.section === prev.section &&
        cur.sectionIndex === prev.sectionIndex &&
        cur.rowIndex > prev.rowIndex + 1
      ) {
        cur.omittedRowsBefore = cur.rowIndex - prev.rowIndex - 1;
      }
    }

    if (cur.section === "tbody" && cur.sectionIndex === 1) {
      cur.displayRowNumber = cur.rowIndex;
    } else if (cur.section === "direct") {
      cur.displayRowNumber = Math.max(1, cur.rowIndex - lastDirectHeaderRowIndex);
    } else {
      cur.displayRowNumber = i + 1;
    }
  }

  // Build plain-text header labels per column for Record Cards and accessible titles
  const headers: string[] = Array.from({ length: columnCount }, (_, colIdx) => {
    const parts: string[] = [];
    for (const hRow of headerRows) {
      const txt = cellPlainText(hRow.cells[colIdx] ?? null);
      if (txt && !parts.includes(txt)) {
        parts.push(txt);
      }
    }
    return parts.length > 0 ? parts.join(" / ") : `列 ${colIdx + 1}`;
  });

  // Compute per-column width hints based on observed CJK-aware visual widths
  const columnWidthTiers: PeekColumnWidthTier[] = Array.from(
    { length: columnCount },
    (_, colIdx) => {
      let maxWidth = 0;
      for (const hRow of headerRows) {
        maxWidth = Math.max(maxWidth, estimateVisualWidth(cellPlainText(hRow.cells[colIdx] ?? null)));
      }
      for (const bRow of bodyRows) {
        maxWidth = Math.max(maxWidth, estimateVisualWidth(cellPlainText(bRow.cells[colIdx] ?? null)));
      }
      return classifyColumnWidthTier(maxWidth);
    },
  );

  const targetInHeader = headerRows.some((r) => r.containsTarget);
  const containsTarget =
    targetInHeader || bodyRows.some((r) => r.containsTarget);

  const defaultMode: PeekTableViewMode =
    !targetInHeader &&
    hasRealHeaders &&
    bodyRows.length > 0 &&
    columnCount >= WIDE_TABLE_CARD_COLUMN_THRESHOLD
      ? "cards"
      : "table";

  return {
    kind: "table",
    key: tableKey,
    columnCount,
    headers,
    columnWidthTiers,
    headerRows,
    bodyRows,
    hasRealHeaders,
    containsTarget,
    defaultMode,
    afterFigureKeys: Array.from(afterFigureKeySet),
  };
}

/**
 * Group ordered `SourceBlock`s into contiguous paragraph and structured table segments
 * while preserving original reading order and sentence-level target attribution.
 */
export function groupPeekSegments(
  blocks: SourceBlock[],
  targetBlockId: string | ReadonlySet<string> | null = null,
): PeekSegment[] {
  const targetBlockIds = normalizeTargetBlockIds(targetBlockId);
  const segments: PeekSegment[] = [];
  let i = 0;

  while (i < blocks.length) {
    const blk = blocks[i];
    const parsed = parseTableXPath(blk.xpath);

    if (parsed) {
      const tableKey = `${blk.chapterIndex}:${parsed.tableXPath}`;
      const tableEntries: { block: SourceBlock; parsed: ParsedTableXPath }[] = [
        { block: blk, parsed },
      ];
      let j = i + 1;
      while (j < blocks.length) {
        const nextBlk = blocks[j];
        const nextParsed = parseTableXPath(nextBlk.xpath);
        if (
          nextParsed &&
          `${nextBlk.chapterIndex}:${nextParsed.tableXPath}` === tableKey
        ) {
          tableEntries.push({ block: nextBlk, parsed: nextParsed });
          j += 1;
        } else {
          break;
        }
      }
      segments.push(buildTableSegment(tableKey, tableEntries, targetBlockIds));
      i = j;
      continue;
    }

    const paraKey = `${blk.chapterIndex}:${blk.blockIndex}`;
    const paraBlocks: SourceBlock[] = [blk];
    let j = i + 1;
    while (j < blocks.length) {
      const nextBlk = blocks[j];
      if (
        !parseTableXPath(nextBlk.xpath) &&
        `${nextBlk.chapterIndex}:${nextBlk.blockIndex}` === paraKey
      ) {
        paraBlocks.push(nextBlk);
        j += 1;
      } else {
        break;
      }
    }
    segments.push({
      kind: "paragraph",
      key: paraKey,
      blocks: paraBlocks,
      isCode: isCodeBlockParagraph(paraBlocks),
      afterFigureKeys: [paraKey],
    });
    i = j;
  }

  return segments;
}
