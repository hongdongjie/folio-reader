use crate::ai::markdown_summary::{
    format_notes_as_markdown_with_figures, format_source_blocks_as_text_with_figures,
    select_figures_for_batch,
};
use crate::ai::redact::{atomic_write_bytes, atomic_write_str, validate_batch_id, validate_task_id};
use crate::contracts::{BookFigure, SourceBlock, SummaryBatch, SummaryBatchItem, SummaryTask};
use crate::db::load_book_figures;
use crate::epub::{infer_image_ext_and_mime, zip_safe};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use zip::ZipArchive;

pub const MAX_EXPORT_SINGLE_FIGURE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_EXPORT_BATCH_FIGURES_TOTAL_BYTES: usize = 24 * 1024 * 1024;

/// Max estimated source tokens (Folio estimator: ~2 tok/CJK char) per single `extract` batch.
/// ~40,000 corresponds to ~20,000 Chinese characters (~15k–17k modern BPE tokens): keeps normal
/// chapters unsplit while preventing giant chapters from degrading output detail.
const SUMMARY_SINGLE_BATCH_SOURCE_TOKENS: usize = 40_000;

/// Built-in fallback atomic notes skill snapshot when no user-local SKILL.md is present.
pub const DEFAULT_ATOMIC_NOTES_SKILL: &str = r#"---
name: extract-atomic-notes
description: 根据用户指定的封闭原文生成可长期复用的原子化 Markdown 笔记。用户要求提取原子笔记、原子化整理材料时使用；不得补充外部内容或浏览网络。
---

根据用户指定的封闭原文生成可长期复用的原子化 Markdown 笔记；严格基于原文，不得补充外部内容或浏览网络。

## 内容与结构

- 每个 `#####` 笔记块只讲清楚一件事（如一个概念、一条机制、一个实验或一组特定关系），避免把多个并列或无关的内容合并进同一块。不要使用“A与B”这种标题形式。
- 标题与正文范围须严格对齐：逐段核对每个论点与例证是否直接服务于标题主张，正文中除必要的简短背景外，不得展开超出标题范围的论点或例证。发现越界内容时，应拆出另立笔记块或归入对应笔记块；禁止通过把标题改宽、改泛来强行容纳多件事（仅当整块内容本就服务于同一具体主张、只是原标题取偏时，才修正标题）。
- 同一件事下信息量较大、且不与主正文重复的从属内容（如具体案例、操作步骤、特殊情况、限制条件）默认在其下用 `######` 展开；仅当该部分带来独立的实质信息增量（如新的因果机制、完整实验或可独立成立的论点），且脱离当前块仍能独立检索、理解、复用时，才另建平级 `#####` 笔记块。
- 合并并去重同一核心知识的换形式重述：当原文以不同形式反复表达同一内容（如概念定义与同义检验清单、原理解释与要点小结或反面重述），且新段落大部分要点与主块重合、仅带出少量补充条件时，既不另立平级 `#####` 块，也不直接降级为 `######` 照搬重复条目；应只提炼其中新增的视角、条件或边界融入主块正文，删去同义重复。仅当检验清单或步骤包含大量主正文未涵盖的新信息时，才作 `######` 子节完整保留。
- 单条笔记脱离原文上下文应能独立读懂（补全代词指代与原文中必要的背景，不引入外部知识）。同一事实、概念或机制只在一个笔记块中完整展开；其余笔记块提及时，可以简短交代，或者使用 `【目标标题】` 链接，不重复展开细节。
- 仅在有助理解或导航时关联其他笔记块：标题简短、能自然融入语境时可直接嵌入句中；标题较长或不便嵌入时，先用一句完整的话简明带出相关内容，在句号后直接附上 `【目标标题】`（多条关联用 `、` 分隔，如 `……。【标题A】、【标题B】`），不加“详见”“参见”等过渡词。链接目标须为本次输出中实际存在的 `#####` 标题，且链接文字与该标题去掉末尾 `【所属笔记】` 后的内容完全一致。

## 表达与格式

- `#####` 标题兼顾简洁与具体，须自身保留主体、条件、范围或关系（不依赖末尾 `【所属笔记】` 补全语义），末尾附 `【所属笔记】`；`######` 子标题末尾不加 `【所属笔记】`。
- `【所属笔记】` 表示该条笔记归档到的**长期主题文档名**（简短、稳定的通用名词或专有术语），须同时满足：
  - **独立自明**：脱离当前原文和书名仍能明确指代具体概念、理论、模型、机制或事物。
  - **粒度适中**：部件、属性、步骤、视角等依附性词汇须向上归并到所依附的核心主题（如“系统的要素/内在连接/功能”归入 `【系统思考】`，仅当子概念本身具备独立检索与跨来源复用价值时单列，如 `【反馈回路】`）；禁用书名、章节名、作者修辞词以及一级学科/空泛词（如 `【系统之美】`、`【心理学】`、`【方法】`）。
  - **命名收敛**：整次输出优先归拢到少量核心主题，同一主题固定使用同一标准命名，避免同义分叉（如混用 `【系统】`/`【系统思考】`/`【系统论】`），不用问句、完整论断或“A与B”形式。
  - 例：`##### 系统内在连接的物质流与信息流【系统思考】`、`##### 团体极化的原因【团体思维】`、`##### 双眼竞争实验【预测加工理论】`；反例：`【内在连接】`（脱离上下文歧义且过碎）、`【系统之美】`（书名）、`【管理】`（过泛）。
- 采用松快的短段排版、段间空行，不照搬原文的大段结构，按意群重新切分：
  - 每段默认 1–2 句话，不写超过 3 句的长段；单句不塞入多层逻辑，少用分号把多层意思强粘在一句里。
  - 每段只承担一个局部意群；信息功能切换时（如从核心论点切到机制展开、实验/案例、限制条件或例外）立刻空行换段；共同说明同一小点的紧密两句合放一段，不机械逐句换行。
  - 仅当整块内容只有 1–2 句话时才用单段，超过 2 句一律拆成多段。
- 流程、顺序和操作步骤优先使用有序列表；并列内容可以使用无序列表；普通说明不必强行改成列表。
- 直接陈述知识本身，删除指向本文作者、行文结构或纯转述外壳的表述（如“作者认为”“本例旨在说明”）；当来源、学派或实验归属本身用于区分观点或限定确定性时，予以保留。
- 改写时严格保留原意、适用范围、程度。
"#;

/// Canonical zero-dependency Node.js validator shipped inside task workspaces.
/// Validates native Markdown `result.md` (with `[sN]` source badges) and also remains
/// backward-compatible with legacy `result.json`.
/// Its SHA-256 is verified before approving execution in `agy.exe acp` manual-task mode.
pub const MANUAL_RESULT_VALIDATOR_JS: &str = r###""use strict";
// Run: node validate-result.cjs [result.md | result.json]
const fs = require("fs");
const path = require("path");

const TRAILING_PUNCT = new Set(Array.from("。；，！？：、”’）】》」』.,;:!?)\"'"));
const SENTENCE_END_PUNCT = new Set(Array.from("。！？；”’）】》」』.!?;)\"'"));

function isFenceMarker(line) {
  const m = line.match(/^( {0,3})(`{3,}|~{3,})/);
  return m ? { ch: m[2][0], len: m[2].length } : null;
}

function stripOuterFence(input) {
  const trimmed = input.trim();
  const firstNl = trimmed.indexOf("\n");
  if (firstNl < 0) return trimmed;
  const firstLine = trimmed.slice(0, firstNl).trim();
  const m = firstLine.match(/^(`{3,}|~{3,})(.*)$/);
  if (!m) return trimmed;
  const ch = m[1][0];
  const len = m[1].length;
  if (m[2].includes(ch)) return trimmed;
  const rest = trimmed.slice(firstNl + 1);
  const lastNl = rest.lastIndexOf("\n");
  if (lastNl < 0) {
    const closing = rest.trim();
    return closing.length >= len && Array.from(closing).every((c) => c === ch) ? "" : trimmed;
  }
  const lastLine = rest.slice(lastNl + 1).trim();
  if (lastLine.length < len || !Array.from(lastLine).every((c) => c === ch)) return trimmed;
  const inner = rest.slice(0, lastNl);
  let nestedOpen = false;
  for (const line of inner.split("\n")) {
    const t = line.trim();
    if (t.length >= len && t.startsWith(ch.repeat(len))) {
      const tail = t.replace(new RegExp("^" + (ch === "`" ? "`" : "~") + "+"), "").trim();
      if (!nestedOpen && !tail) return trimmed;
      nestedOpen = !nestedOpen;
    }
  }
  return nestedOpen ? trimmed : inner.trim();
}

function isHtmlCommentOnly(line) {
  const t = line.trim();
  return t.startsWith("<!--") && t.endsWith("-->") && t.length >= 7;
}

function parseHeading(line) {
  const m = line.match(/^ {0,3}(#+)[ \t]+(.*)$/);
  if (!m) return null;
  return { hashes: m[1].length, text: m[2].trim().replace(/#+$/, "").trim() };
}

function splitTitleTopic(raw) {
  const t = raw.trim();
  if (!t.endsWith("】")) return null;
  const closeIdx = t.length - 1;
  const openIdx = t.lastIndexOf("【", closeIdx - 1);
  if (openIdx < 0) return null;
  const title = t.slice(0, openIdx).trim();
  const topic = t.slice(openIdx + 1, closeIdx).trim();
  if (!title || !topic) return null;
  return { title, topic };
}

function looksLikeCitation(inner) {
  const t = inner.trim();
  return /^[sS]\d/.test(t) && /^[sS0-9,\-–—~，、 \t]+$/.test(t);
}

function parseCitationSpec(inner, maxSource) {
  const trimmed = inner.trim();
  const out = [];
  for (const rawPart of trimmed.split(/[,，、]/)) {
    const part = rawPart.trim();
    if (!part) throw new Error("Invalid citation [" + trimmed + "]: empty entry");
    const parts = part.split(/[-–—~]/);
    const parseOne = (tok) => {
      const digits = tok.trim().replace(/^[sS]/, "").trim();
      if (!/^\d+$/.test(digits)) throw new Error("Invalid citation [" + trimmed + "]: bad token " + tok);
      const num = Number(digits);
      if (!Number.isInteger(num) || num < 1 || num > maxSource) {
        throw new Error("Citation [" + trimmed + "] references s" + num + " outside s1..s" + maxSource);
      }
      return num;
    };
    if (parts.length === 1) {
      const n = parseOne(parts[0]);
      if (!out.includes(n)) out.push(n);
    } else if (parts.length === 2) {
      const a = parseOne(parts[0]);
      const b = parseOne(parts[1]);
      if (b < a) throw new Error("Citation [" + trimmed + "] has reversed range s" + a + "-s" + b);
      if (b - a > 500) throw new Error("Citation [" + trimmed + "] range is too wide");
      for (let n = a; n <= b; n++) if (!out.includes(n)) out.push(n);
    } else {
      throw new Error("Invalid citation [" + trimmed + "]");
    }
  }
  if (!out.length) throw new Error("Empty citation [" + trimmed + "]");
  return out;
}

function tryScanImage(line, start) {
  if (line[start] !== "!" || line[start + 1] !== "[") return null;
  let i = start + 2;
  let escaped = false;
  let closeBracket = -1;
  while (i < line.length) {
    const ch = line[i];
    if (escaped) { escaped = false; i++; continue; }
    if (ch === "\\") { escaped = true; i++; continue; }
    if (ch === "\n") return null;
    if (ch === "]") { closeBracket = i; break; }
    i++;
  }
  if (closeBracket < 0 || line[closeBracket + 1] !== "(") return null;
  i = closeBracket + 2;
  escaped = false;
  let depth = 0;
  let closeParen = -1;
  while (i < line.length) {
    const ch = line[i];
    if (escaped) { escaped = false; i++; continue; }
    if (ch === "\\") { escaped = true; i++; continue; }
    if (ch === "\n") return null;
    if (ch === "(") depth++;
    else if (ch === ")") {
      if (depth === 0) { closeParen = i; break; }
      depth--;
    }
    i++;
  }
  if (closeParen < 0) return null;
  const rawDest = line.slice(closeBracket + 2, closeParen).trim();
  const dest = rawDest.startsWith("<") && rawDest.endsWith(">") ? rawDest.slice(1, -1).trim() : rawDest;
  return { end: closeParen + 1, dest };
}

function validateImageDest(dest, maxImg, title) {
  if (maxImg < 1) {
    throw new Error("Note 「" + title + "」 references image 「" + dest + "」 but this batch has no EPUB figures");
  }
  const m = dest.match(/^(?:(?:\.\/)?images\/)?img(\d+)(?:\.[a-z0-9]+)?$/i);
  if (!m) {
    throw new Error("Note 「" + title + "」 has invalid image link 「" + dest + "」; only img1..img" + maxImg + " are allowed");
  }
  const num = Number(m[1]);
  if (!Number.isInteger(num) || num < 1 || num > maxImg) {
    throw new Error("Note 「" + title + "」 references img" + num + " outside img1..img" + maxImg);
  }
}

function tryScanCitation(line, start, maxSource) {
  if (line[start] !== "[") return null;
  const close = line.indexOf("]", start + 1);
  if (close < 0) return null;
  const inner = line.slice(start + 1, close);
  if (inner.includes("[") || inner.includes("\n")) return null;
  if (!looksLikeCitation(inner)) return null;
  return { end: close + 1, nums: parseCitationSpec(inner, maxSource) };
}

function hasUniqueAfter(body, endPos) {
  if (endPos <= 0 || endPos > body.length) return false;
  const prefix = body.slice(0, endPos);
  if (!prefix.trim()) return false;
  return body.indexOf(prefix) === 0 && body.indexOf(prefix, 1) < 0;
}

function checkMarkdownContract(raw, maxSource, maxImg) {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const stripped = stripOuterFence(normalized);
  const lines = stripped.split("\n");
  if (!lines.some((l) => l.trim() && !isHtmlCommentOnly(l))) return 0;
  if (maxSource < 1) throw new Error("No valid source sentences found in source.txt");

  const blocks = [];
  let inFence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (inFence) {
      if (!blocks.length) throw new Error("Line " + lineNo + ": unexpected content before first ##### heading");
      blocks[blocks.length - 1].bodyLines.push(line);
      const fm = isFenceMarker(line);
      if (fm && fm.ch === inFence.ch && fm.len >= inFence.len && Array.from(line.trim()).every((c) => c === inFence.ch)) {
        inFence = null;
      }
      continue;
    }
    const fm = isFenceMarker(line);
    if (fm) {
      if (!blocks.length) throw new Error("Line " + lineNo + ": unexpected code block before first ##### heading");
      inFence = fm;
      blocks[blocks.length - 1].bodyLines.push(line);
      continue;
    }
    const h = parseHeading(line);
    if (h) {
      if (h.hashes !== 5 && h.hashes !== 6) {
        throw new Error("Line " + lineNo + ": only level-5 (#####) and level-6 (######) headings are allowed");
      }
      blocks.push({ level: h.hashes, heading: h.text, bodyLines: [] });
      continue;
    }
    if (blocks.length) {
      blocks[blocks.length - 1].bodyLines.push(line);
    } else if (line.trim() && !isHtmlCommentOnly(line)) {
      throw new Error("Line " + lineNo + ": unexpected preamble before first ##### heading");
    }
  }
  if (!blocks.length) throw new Error("No ##### atomic note headings found");

  let hasL5 = false;
  for (const blk of blocks) {
    let title;
    if (blk.level === 5) {
      const parsed = splitTitleTopic(blk.heading);
      if (!parsed) throw new Error("Level-5 heading missing 【所属笔记】: " + blk.heading);
      title = parsed.title;
      hasL5 = true;
    } else {
      if (!hasL5) throw new Error("Level-6 heading must follow a level-5 ##### heading: " + blk.heading);
      const parsed = splitTitleTopic(blk.heading);
      title = parsed ? parsed.title : blk.heading.trim();
      if (!title) throw new Error("Empty level-6 heading");
    }

    const rawBody = blk.bodyLines.join("\n").trim();
    if (!rawBody) throw new Error("Note 「" + title + "」 has empty body");

    let clean = "";
    const anchorPositions = [];
    let bodyFence = null;
    const bLines = rawBody.split("\n");
    for (let li = 0; li < bLines.length; li++) {
      const line = bLines[li];
      if (li > 0) clean += "\n";
      const lineStart = clean.length;
      if (bodyFence) {
        clean += line;
        const f = isFenceMarker(line);
        if (f && f.ch === bodyFence.ch && f.len >= bodyFence.len && Array.from(line.trim()).every((c) => c === bodyFence.ch)) {
          bodyFence = null;
        }
        continue;
      }
      const f = isFenceMarker(line);
      if (f) {
        bodyFence = f;
        clean += line;
        continue;
      }
      let cursor = 0;
      let codeTicks = 0;
      while (cursor < line.length) {
        if (line[cursor] === "`") {
          const ts = cursor;
          while (cursor < line.length && line[cursor] === "`") cursor++;
          const tl = cursor - ts;
          clean += line.slice(ts, cursor);
          if (codeTicks === 0) codeTicks = tl;
          else if (codeTicks === tl) codeTicks = 0;
          continue;
        }
        if (codeTicks === 0 && line[cursor] === "!" && line[cursor + 1] === "[") {
          const imgHit = tryScanImage(line, cursor);
          if (imgHit) {
            validateImageDest(imgHit.dest, maxImg || 0, title);
            clean += line.slice(cursor, imgHit.end);
            cursor = imgHit.end;
            continue;
          }
        }
        if (codeTicks === 0 && line[cursor] === "[") {
          const hit = tryScanCitation(line, cursor, maxSource);
          if (hit) {
            let endIdx = hit.end;
            while (true) {
              let probe = endIdx;
              while (probe < line.length && (line[probe] === " " || line[probe] === "\t")) probe++;
              const nextHit = probe < line.length && line[probe] === "[" ? tryScanCitation(line, probe, maxSource) : null;
              if (!nextHit) break;
              endIdx = nextHit.end;
            }
            while (clean.length > lineStart && (clean.endsWith(" ") || clean.endsWith("\t"))) {
              clean = clean.slice(0, -1);
            }
            const prevCh = clean.length > lineStart ? clean[clean.length - 1] : "";
            if (!SENTENCE_END_PUNCT.has(prevCh)) {
              while (endIdx < line.length && TRAILING_PUNCT.has(line[endIdx])) {
                clean += line[endIdx];
                endIdx++;
              }
            }
            if (!clean.trim()) throw new Error("Note 「" + title + "」 has a citation with no preceding text");
            anchorPositions.push(clean.length);
            if (endIdx < line.length && line[endIdx] === " ") {
              const prev = clean[clean.length - 1] || "";
              const next = line[endIdx + 1] || "";
              if (/[\u3000-\u9fff\uff00-\uffef]/.test(prev) || /[\u3000-\u9fff\uff00-\uffef]/.test(next)) {
                if (next) endIdx++;
              }
            }
            cursor = endIdx;
            continue;
          }
        }
        clean += line[cursor];
        cursor++;
      }
    }
    clean = clean.trimEnd();
    if (!clean.trim()) throw new Error("Note 「" + title + "」 body is empty after stripping citations");
    if (!anchorPositions.length) {
      throw new Error("Note 「" + title + "」 is missing [sN] source citations");
    }
    for (const pos of anchorPositions) {
      const clamped = Math.min(pos, clean.length);
      if (!hasUniqueAfter(clean, clamped)) {
        throw new Error("Note 「" + title + "」 has an ambiguous duplicated citation position");
      }
    }
  }
  return blocks.length;
}

function checkJsonContract(raw, sources) {
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch (e) { throw new Error("Invalid result.json: expected a JSON object with an items array"); }
  const isObj = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObj(parsed) || !Array.isArray(parsed.items) || Object.keys(parsed).some((key) => key !== "items")) {
    throw new Error("Invalid result.json: only the top-level items array is allowed");
  }
  const known = new Set(sources.map((source) => source.id));
  const ids = new Map();
  const fields = ["id", "title", "body", "level", "topicLabel", "parentItemId", "sourceIds", "relatedItemIds", "citations"];
  parsed.items.forEach((item, index) => {
    const label = isObj(item) && typeof item.id === "string" && item.id.trim() ? item.id.trim() : "#" + (index + 1);
    const fail = (message) => { throw new Error("Summary item " + label + ": " + message); };
    if (!isObj(item)) fail("expected an object");
    fields.forEach((field) => { if (!Object.prototype.hasOwnProperty.call(item, field)) fail("missing " + field); });
    Object.keys(item).forEach((field) => { if (!fields.includes(field)) fail("unknown field " + field); });
    ["id", "title", "body", "topicLabel"].forEach((field) => {
      if (typeof item[field] !== "string" || !item[field].trim()) fail("invalid " + field);
      item[field] = item[field].trim();
    });
    if (ids.has(item.id)) fail("duplicate id " + item.id);
    ids.set(item.id, item);
    if (item.level !== 5 && item.level !== 6) fail("level must be 5 or 6");
    if (item.parentItemId !== null && typeof item.parentItemId !== "string") fail("invalid parentItemId");
    item.parentItemId = typeof item.parentItemId === "string" ? (item.parentItemId.trim() || null) : null;
    if (!Array.isArray(item.relatedItemIds) || item.relatedItemIds.some((id) => typeof id !== "string")) fail("invalid relatedItemIds");
    if (!Array.isArray(item.sourceIds) || !item.sourceIds.length) fail("sourceIds must be nonempty");
    const resolve = (value) => {
      if (typeof value !== "string" || !value.trim()) return fail("invalid sourceId");
      const id = value.trim();
      if (known.has(id)) return id;
      return fail("unknown sourceId " + id);
    };
    item.sourceIds = Array.from(new Set(item.sourceIds.map(resolve)));
    if (!Array.isArray(item.citations) || !item.citations.length) fail("citations must be nonempty");
    const positions = new Set();
    item.citations.forEach((citation, citationIndex) => {
      const at = "citations[" + citationIndex + "]";
      if (!isObj(citation) || Object.keys(citation).some((field) => field !== "after" && field !== "sourceIds")) fail("invalid " + at);
      if (typeof citation.after !== "string" || !citation.after.trim()) fail("invalid " + at + ".after");
      const start = item.body.indexOf(citation.after);
      if (start < 0 || item.body.indexOf(citation.after, start + 1) >= 0) fail(at + ".after must match a unique sentence ending");
      const end = start + citation.after.length;
      if (positions.has(end)) fail(at + ".after has a duplicate citation position");
      positions.add(end);
      if (!Array.isArray(citation.sourceIds) || !citation.sourceIds.length) fail(at + ".sourceIds must be nonempty");
      citation.sourceIds = Array.from(new Set(citation.sourceIds.map(resolve)));
      if (citation.sourceIds.some((id) => !item.sourceIds.includes(id))) fail(at + ".sourceIds must be a subset of item.sourceIds");
    });
  });
  parsed.items.forEach((item) => {
    const fail = (message) => { throw new Error("Summary item " + item.id + ": " + message); };
    if (item.parentItemId) {
      if (item.parentItemId === item.id) fail("parentItemId cannot reference itself");
      const parent = ids.get(item.parentItemId);
      if (!parent) fail("unknown parentItemId " + item.parentItemId);
      if (item.level !== 6 || parent.level !== 5) fail("parentItemId must link a level-6 item to a level-5 item");
    }
    item.relatedItemIds.forEach((id) => { if (!ids.has(id)) fail("unknown relatedItemId " + id); });
  });
  return parsed.items.length;
}

function readBatchBounds(batchDir) {
  const txtPath = path.join(batchDir, "source.txt");
  if (fs.existsSync(txtPath)) {
    const raw = fs.readFileSync(txtPath, "utf8");
    let maxSource = 0;
    const reS = /\[s(\d+)\]/gi;
    let m;
    while ((m = reS.exec(raw)) !== null) {
      const n = Number(m[1]);
      if (n > maxSource) maxSource = n;
    }
    let maxImg = 0;
    const reI = /\[img(\d+)\]/gi;
    while ((m = reI.exec(raw)) !== null) {
      const n = Number(m[1]);
      if (n > maxImg) maxImg = n;
    }
    return { maxSource, maxImg };
  }
  const jsonlPath = path.join(batchDir, "source.jsonl");
  if (fs.existsSync(jsonlPath)) {
    const maxSource = fs.readFileSync(jsonlPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim()).length;
    return { maxSource, maxImg: 0 };
  }
  throw new Error("Missing source.txt in " + batchDir);
}

if (require.main === module) {
  try {
    let resultFile;
    if (process.argv[2]) {
      resultFile = path.resolve(process.argv[2]);
    } else {
      const mdPath = path.join(__dirname, "result.md");
      const jsonPath = path.join(__dirname, "result.json");
      resultFile = fs.existsSync(mdPath) ? mdPath : (fs.existsSync(jsonPath) ? jsonPath : mdPath);
    }
    if (!fs.existsSync(resultFile)) throw new Error("Missing result file: " + resultFile);
    const batchDir = path.dirname(resultFile);
    const raw = fs.readFileSync(resultFile, "utf8");
    const trimmed = raw.replace(/^\uFEFF/, "").trimStart();
    let count;
    if (trimmed.startsWith("{")) {
      const sourceFile = path.join(batchDir, "source.jsonl");
      const sources = fs.readFileSync(sourceFile, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
        const source = JSON.parse(line);
        if (!source || typeof source.id !== "string" || !source.id.trim()) throw new Error("source.jsonl line " + (index + 1) + ": missing source id");
        return source;
      });
      count = checkJsonContract(raw, sources);
    } else {
      const bounds = readBatchBounds(batchDir);
      count = checkMarkdownContract(raw, bounds.maxSource, bounds.maxImg);
    }
    console.log("VALID_SUMMARY_RESULT (" + count + " items)");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
"###;

pub fn manual_validator_js_sha256() -> String {
    let mut hasher = Sha256::new();
    hasher.update(MANUAL_RESULT_VALIDATOR_JS.as_bytes());
    hex::encode(hasher.finalize())
}

#[allow(dead_code)]
pub fn summary_output_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "title": { "type": "string" },
                        "body": { "type": "string" },
                        "level": { "type": "integer", "enum": [5, 6] },
                        "topicLabel": { "type": "string" },
                        "parentItemId": { "type": ["string", "null"] },
                        "sourceIds": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
                        "relatedItemIds": { "type": "array", "items": { "type": "string" } },
                        "citations": {
                            "type": "array",
                            "minItems": 1,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "after": { "type": "string" },
                                    "sourceIds": { "type": "array", "items": { "type": "string" }, "minItems": 1 }
                                },
                                "required": ["after", "sourceIds"],
                                "additionalProperties": false
                            }
                        }
                    },
                    "required": [
                        "id", "title", "body", "level", "topicLabel",
                        "parentItemId", "sourceIds", "relatedItemIds", "citations"
                    ],
                    "additionalProperties": false
                }
            }
        },
        "required": ["items"],
        "additionalProperties": false
    })
}

pub fn estimate_summary_tokens(text: &str) -> usize {
    let mut ascii = 0usize;
    let mut non_ascii = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii += 1;
        } else {
            non_ascii += 1;
        }
    }
    ((ascii as f64) / 3.0 + (non_ascii as f64) * 2.0).ceil() as usize
}

/// Loads the most recently modified readable non-empty `SKILL.md` among candidate paths,
/// falling back to the built-in snapshot when none are available.
/// Ties in modification time preserve the candidate order.
pub fn load_atomic_notes_skill_from_paths(candidates: &[PathBuf]) -> (String, String) {
    let mut best: Option<(Option<std::time::SystemTime>, String)> = None;

    for path in candidates {
        let Ok(content) = std::fs::read_to_string(path) else {
            continue;
        };
        if content.trim().is_empty() {
            continue;
        }
        let modified = std::fs::metadata(path)
            .ok()
            .and_then(|meta| meta.modified().ok());
        let is_newer = match (&best, modified) {
            (None, _) => true,
            (Some((None, _)), Some(_)) => true,
            (Some((Some(best_time), _)), Some(cand_time)) => cand_time > *best_time,
            _ => false,
        };
        if is_newer {
            best = Some((modified, content));
        }
    }

    if let Some((_, content)) = best {
        let hash = sha256_hex(&content);
        return (content, hash);
    }

    let fallback = DEFAULT_ATOMIC_NOTES_SKILL.to_string();
    let hash = sha256_hex(&fallback);
    (fallback, hash)
}

/// Loads the freshest local `extract-atomic-notes/SKILL.md` if installed, else falls back to
/// the built-in snapshot.
pub fn load_atomic_notes_skill() -> (String, String) {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(codex_home) = std::env::var("CODEX_HOME") {
        if !codex_home.trim().is_empty() {
            candidates.push(
                PathBuf::from(codex_home)
                    .join("skills")
                    .join("extract-atomic-notes")
                    .join("SKILL.md"),
            );
        }
    }
    if let Some(home) = home_dir() {
        candidates.push(
            home.join(".gemini")
                .join("config")
                .join("skills")
                .join("extract-atomic-notes")
                .join("SKILL.md"),
        );
        candidates.push(
            home.join(".codex")
                .join("skills")
                .join("extract-atomic-notes")
                .join("SKILL.md"),
        );
    }

    load_atomic_notes_skill_from_paths(&candidates)
}

pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

pub fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

pub struct BookSummarySeed {
    pub book_id: String,
    pub book_hash: String,
    pub book_title: String,
    pub epub_path: String,
    pub chapter_titles: HashMap<String, String>,
    pub ordered_chapter_ids: Vec<String>,
    pub source_blocks: Vec<SourceBlock>,
    pub figures: Vec<BookFigure>,
}

pub fn load_book_summary_seed(
    conn: &Connection,
    book_id: &str,
    requested_chapter_ids: &[String],
) -> Result<BookSummarySeed, String> {
    if requested_chapter_ids.is_empty() {
        return Err("请至少选择一个章节".into());
    }

    let (book_hash, book_title, epub_path): (String, String, String) = conn
        .query_row(
            "SELECT file_hash, title, epub_path FROM books WHERE id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|_| format!("未找到书籍：{book_id}"))?;

    let requested_set: HashSet<&str> = requested_chapter_ids.iter().map(String::as_str).collect();

    let mut chapter_titles: HashMap<String, String> = HashMap::new();
    let mut ordered_chapter_ids: Vec<String> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, title FROM chapters WHERE book_id = ?1 ORDER BY spine_index ASC")
            .map_err(|e| format!("读取章节列表失败: {e}"))?;
        let rows = stmt
            .query_map(params![book_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("查询章节失败: {e}"))?;
        for row in rows {
            let (cid, title) = row.map_err(|e| e.to_string())?;
            if requested_set.contains(cid.as_str()) {
                ordered_chapter_ids.push(cid.clone());
                chapter_titles.insert(cid, title);
            }
        }
    }

    // Fallback if caller passed chapter_ids that only exist in source_blocks
    for cid in requested_chapter_ids {
        if !chapter_titles.contains_key(cid) {
            ordered_chapter_ids.push(cid.clone());
            chapter_titles.insert(cid.clone(), cid.clone());
        }
    }

    let source_blocks = load_source_blocks_for_chapters(conn, book_id, &ordered_chapter_ids)?;
    if source_blocks.is_empty() {
        return Err("所选章节暂无原文句子索引，请先完成章节索引".into());
    }

    // Fill chapter titles from source_blocks if missing
    for sb in &source_blocks {
        let entry = chapter_titles
            .entry(sb.chapter_id.clone())
            .or_insert_with(|| sb.chapter_id.clone());
        if entry == &sb.chapter_id {
            if !sb.logical_chapter_title.trim().is_empty() {
                *entry = sb.logical_chapter_title.clone();
            } else if !sb.chapter_title.trim().is_empty() {
                *entry = sb.chapter_title.clone();
            }
        }
    }

    let ch_set: HashSet<&str> = ordered_chapter_ids.iter().map(String::as_str).collect();
    let figures: Vec<BookFigure> = load_book_figures(conn, book_id, None)
        .unwrap_or_default()
        .into_iter()
        .filter(|fig| ch_set.contains(fig.chapter_id.as_str()))
        .collect();

    Ok(BookSummarySeed {
        book_id: book_id.to_string(),
        book_hash,
        book_title,
        epub_path,
        chapter_titles,
        ordered_chapter_ids,
        source_blocks,
        figures,
    })
}

pub fn load_source_blocks_for_chapters(
    conn: &Connection,
    book_id: &str,
    chapter_ids: &[String],
) -> Result<Vec<SourceBlock>, String> {
    if chapter_ids.is_empty() {
        return Ok(Vec::new());
    }
    let ch_set: HashSet<&str> = chapter_ids.iter().map(String::as_str).collect();
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, book_hash, chapter_id, chapter_index, chapter_title,
                    logical_chapter_title, spine_href, block_index, sentence_index,
                    occurrence, xpath, text_quote, text_hash, cfi_start, cfi_end
             FROM source_blocks
             WHERE book_id = ?1
             ORDER BY chapter_index ASC, block_index ASC, sentence_index ASC",
        )
        .map_err(|e| format!("查询原文块失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], row_to_source_block)
        .map_err(|e| format!("读取原文块失败: {e}"))?;

    let mut out = Vec::new();
    for row in rows {
        let block = row.map_err(|e| e.to_string())?;
        if ch_set.contains(block.chapter_id.as_str()) {
            out.push(block);
        }
    }
    Ok(out)
}

pub fn row_to_source_block(row: &rusqlite::Row<'_>) -> rusqlite::Result<SourceBlock> {
    Ok(SourceBlock {
        id: row.get(0)?,
        book_id: row.get(1)?,
        book_hash: row.get(2)?,
        chapter_id: row.get(3)?,
        chapter_index: row.get(4)?,
        chapter_title: row.get(5)?,
        logical_chapter_title: row.get(6)?,
        spine_href: row.get(7)?,
        block_index: row.get(8)?,
        sentence_index: row.get(9)?,
        occurrence: row.get(10)?,
        xpath: row.get(11)?,
        text_quote: row.get(12)?,
        text_hash: row.get(13)?,
        cfi_start: row.get(14)?,
        cfi_end: row.get(15)?,
    })
}

pub fn batch_is_executable(task: &SummaryTask, batch: &SummaryBatch) -> bool {
    if batch.status == "ready" {
        return false;
    }
    batch.input_batch_ids.iter().all(|req_id| {
        task.batches
            .iter()
            .find(|b| b.id == *req_id)
            .map(|b| b.status == "ready")
            .unwrap_or(false)
    })
}

pub fn batch_input_data<'a>(
    task: &SummaryTask,
    batch: &SummaryBatch,
    all_sources: &'a [SourceBlock],
) -> Result<(Vec<&'a SourceBlock>, Vec<SummaryBatchItem>), String> {
    let mut notes: Vec<SummaryBatchItem> = Vec::new();
    for req_id in &batch.input_batch_ids {
        let Some(prev) = task.batches.iter().find(|b| b.id == *req_id) else {
            return Err(format!("找不到依赖批次：{req_id}"));
        };
        if prev.status != "ready" {
            return Err(format!("前置批次 {req_id} 尚未完成"));
        }
        notes.extend(prev.items.iter().cloned());
    }

    let wanted_ids: HashSet<&str> = if batch.kind == "extract" {
        batch.source_ids.iter().map(String::as_str).collect()
    } else {
        notes
            .iter()
            .flat_map(|item| item.source_ids.iter().map(String::as_str))
            .collect()
    };

    let selected: Vec<&SourceBlock> = all_sources
        .iter()
        .filter(|sb| wanted_ids.contains(sb.id.as_str()))
        .collect();

    if batch.kind == "extract" && selected.is_empty() {
        return Err("当前批次没有可用的原文句子".into());
    }

    Ok((selected, notes))
}

/// Maximum batches dispatched in a single AI conversation window to prevent long-context degradation
/// and excessive tool-call loops on books with many short sections.
pub const MAX_BATCHES_PER_SESSION: usize = 20;
/// Maximum estimated source tokens (Folio estimator: ~2 tok/CJK char) per AI conversation window.
/// ~120,000 corresponds to ~60,000 Chinese characters (~50k real BPE tokens), leaving ample headroom
/// for outputs, thinking tokens, figures, and retries well below Antigravity's 512K compaction limit.
pub const MAX_SESSION_SOURCE_TOKENS: usize = 120_000;

/// Plans chunked `extract` (and optional `chapterMerge`) batches for a new SummaryTask.
pub fn build_summary_task(
    seed: &BookSummarySeed,
    channel: &str,
    model_id: &str,
    reasoning_effort: &str,
    _skill_content: &str,
    prompt_hash: &str,
    workspace_path: Option<String>,
    max_source_tokens_override: Option<usize>,
) -> Result<SummaryTask, String> {
    let max_source_tokens = max_source_tokens_override
        .unwrap_or(SUMMARY_SINGLE_BATCH_SOURCE_TOKENS)
        .max(1);

    let ts = chrono::Utc::now().timestamp_millis();
    let short_rand = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let task_id = format!("task_{ts}_{short_rand}");
    let now = chrono::Utc::now().to_rfc3339();

    let mut batches: Vec<SummaryBatch> = Vec::new();
    let mut chapter_ids_included: Vec<String> = Vec::new();

    for chapter_id in &seed.ordered_chapter_ids {
        let ch_sources: Vec<&SourceBlock> = seed
            .source_blocks
            .iter()
            .filter(|sb| &sb.chapter_id == chapter_id)
            .collect();
        if ch_sources.is_empty() {
            continue;
        }
        chapter_ids_included.push(chapter_id.clone());

        let mut chunks: Vec<Vec<&SourceBlock>> = Vec::new();
        let mut current_tokens = 0usize;
        for (idx, sb) in ch_sources.into_iter().enumerate() {
            let line = format!("[s{}] {}", idx + 1, sb.text_quote.trim());
            let line_tokens = estimate_summary_tokens(&line) + 1;
            if chunks.is_empty()
                || (current_tokens + line_tokens > max_source_tokens
                    && !chunks.last().map(|c| c.is_empty()).unwrap_or(true))
            {
                chunks.push(Vec::new());
                current_tokens = 0;
            }
            if let Some(last) = chunks.last_mut() {
                last.push(sb);
                current_tokens += line_tokens;
            }
        }

        let mut prev_final_id: Option<String> = None;
        for chunk in chunks {
            let batch_id = format!("batch_{}", batches.len());
            let source_ids: Vec<String> = chunk.iter().map(|sb| sb.id.clone()).collect();
            batches.push(SummaryBatch {
                id: batch_id.clone(),
                chapter_id: chapter_id.clone(),
                kind: "extract".into(),
                source_ids,
                input_batch_ids: Vec::new(),
                status: "pending".into(),
                items: Vec::new(),
            });

            if let Some(prev_id) = prev_final_id {
                let merge_id = format!("batch_{}", batches.len());
                batches.push(SummaryBatch {
                    id: merge_id.clone(),
                    chapter_id: chapter_id.clone(),
                    kind: "chapterMerge".into(),
                    source_ids: Vec::new(),
                    input_batch_ids: vec![prev_id, batch_id],
                    status: "pending".into(),
                    items: Vec::new(),
                });
                prev_final_id = Some(merge_id);
            } else {
                prev_final_id = Some(batch_id);
            }
        }
    }

    if batches.is_empty() {
        return Err("所选章节无可总结内容".into());
    }

    Ok(SummaryTask {
        id: task_id,
        book_id: seed.book_id.clone(),
        book_hash: seed.book_hash.clone(),
        channel: channel.to_string(),
        model_id: model_id.to_string(),
        reasoning_effort: reasoning_effort.to_string(),
        prompt_hash: prompt_hash.to_string(),
        chapter_ids: chapter_ids_included,
        batches,
        status: "pending".into(),
        error: None,
        workspace_path,
        created_at: now.clone(),
        updated_at: now,
    })
}

/// Selects the next bounded window of executable batches so long books run across clean,
/// fresh AI sessions rather than accumulating hundreds of thousands of context tokens.
pub fn select_next_dispatch_window(
    task: &SummaryTask,
    all_sources: &[SourceBlock],
    max_batches: usize,
    max_tokens: usize,
) -> Vec<String> {
    let limit_batches = max_batches.max(1);
    let mut window: Vec<String> = Vec::new();
    let mut acc_tokens: usize = 0;

    for batch in &task.batches {
        if !batch_is_executable(task, batch) {
            continue;
        }
        let batch_tokens = match batch_input_data(task, batch, all_sources) {
            Ok((sources, notes)) => {
                let src_text = format_source_blocks_as_text_with_figures(&sources, &[], None, None);
                let mut t = estimate_summary_tokens(&src_text);
                if !notes.is_empty() {
                    let notes_md = format_notes_as_markdown_with_figures(&notes, &sources, &[]);
                    t = t.saturating_add(estimate_summary_tokens(&notes_md));
                }
                t
            }
            Err(_) => 1,
        };

        if !window.is_empty()
            && (window.len() >= limit_batches || acc_tokens.saturating_add(batch_tokens) > max_tokens)
        {
            break;
        }
        window.push(batch.id.clone());
        acc_tokens = acc_tokens.saturating_add(batch_tokens);
    }

    window
}

/// Extracts bounded image payloads for a batch from the local EPUB archive.
/// Returns `(file_entries, num_to_filename_map)` where `num` is 1-based (`img1..imgM`).
pub fn extract_batch_figure_payloads(
    epub_abs: Option<&Path>,
    batch_figures: &[&BookFigure],
) -> (Vec<(String, Vec<u8>)>, HashMap<usize, String>) {
    let mut files = Vec::new();
    let mut map = HashMap::new();
    if batch_figures.is_empty() {
        return (files, map);
    }
    let Some(epub_path) = epub_abs.filter(|p| p.is_file()) else {
        return (files, map);
    };
    let Ok(file) = std::fs::File::open(epub_path) else {
        return (files, map);
    };
    let Ok(mut archive) = ZipArchive::new(file) else {
        return (files, map);
    };

    let mut total_bytes = 0usize;
    for (idx, fig) in batch_figures.iter().enumerate() {
        let num = idx + 1;
        let Ok(bytes) = zip_safe::read_zip_entry_bytes(
            &mut archive,
            &fig.zip_path,
            MAX_EXPORT_SINGLE_FIGURE_BYTES,
        ) else {
            continue;
        };
        if bytes.is_empty() {
            continue;
        }
        if total_bytes.saturating_add(bytes.len()) > MAX_EXPORT_BATCH_FIGURES_TOTAL_BYTES {
            continue;
        }
        let (ext, _) = infer_image_ext_and_mime(&fig.mime_type, &fig.zip_path, &bytes);
        let fname = format!("img{num}.{ext}");
        total_bytes = total_bytes.saturating_add(bytes.len());
        map.insert(num, fname.clone());
        files.push((fname, bytes));
    }

    (files, map)
}

pub fn build_batch_summary_prompt(
    book_title: &str,
    batch_kind: &str,
    batch_dir_label: &str,
    validation_error: Option<&str>,
) -> String {
    build_batch_summary_prompt_with_figures(
        book_title,
        batch_kind,
        batch_dir_label,
        validation_error,
        0,
    )
}

pub fn build_batch_summary_prompt_with_figures(
    book_title: &str,
    batch_kind: &str,
    batch_dir_label: &str,
    validation_error: Option<&str>,
    figure_count: usize,
) -> String {
    let mode_line = if batch_kind == "chapterMerge" {
        "- 前置笔记：./notes.md（已完成分片的原子笔记；按最小上位问题合并、去重、重建五级/六级层次与 `【目标标题】` 关联，并对照 `./source.txt` 逐项核验引用编号）。"
    } else {
        "- 提取范围：只提炼本批 `./source.txt` 中的原文，不推断未提供章节。"
    };

    let figure_line = if figure_count > 0 {
        format!(
            "\n4. 原书插图引用：本批 `./source.txt` 中包含原书已有插图 `[img1]`..`[img{figure_count}]`（对应图片已置于 `./images/`，图注不足时可按需查看）。仅当某段正文确实解释、引用或依赖某张原书插图时，在该段落**正下方空一行单独成段**插入 `![简洁中文图注](imgN)`；若不同段落分别讨论不同插图，应分别附在各自段落下方。严禁编造原书不存在的图或使用外部 URL，无关插图不附。"
        )
    } else {
        String::new()
    };

    let err_clause = match validation_error {
        Some(err) if !err.trim().is_empty() => format!(
            "\n上次校验报错（仅作诊断，请针对性修正）：{}\n",
            err.trim()
        ),
        _ => String::new(),
    };

    format!(
        r#"为《{book_title}》生成中文原子笔记（直接输出原生 Markdown 到 `./result.md`）。

当前批次目录：{batch_dir_label}
- 原文文件：`./source.txt`（唯一允许使用的原文；每句前带 `[s1]`、`[s2]`… 编号。禁止读取目录外文件、禁止联网、禁止补充书外事实）。
- 写作规则：`./SKILL.md`（严格仅遵守 `extract-atomic-notes` 的拆块、标题范围对齐、独立可读与排版要求，忽略外部通用对话或全局写作样式规则；所有标题与正文使用中文，专有名词可保留原文）。
{mode_line}

输出要求（直接写入 `./result.md`，纯 Markdown，不加 JSON 壳、不加外层代码围栏、不输出前言或总结语）：
1. 按 `./SKILL.md` 原样写作：五级主条目用 `##### 标题【所属笔记】`，六级从属条目用 `###### 子标题`（末尾不加 `【所属笔记】`），正文自然空行分段。
2. 原文溯源角标：在正文句末标点后附上对应句编号，如 `[s1]`、`[s2,s5]`、`[s2-s6]`。同一段内连续多句来源集合完全相同时，只在该组最后一句标点后标一次；来源切换或换段后重新标注。每个笔记块至少包含一个有效角标，所有编号必须取自本批 `./source.txt` 的真实 `[sN]`。
3. 若本批仅有版权页、目录页、空白或无实质可复用知识，只写入 `<!-- EMPTY -->`。{figure_line}{err_clause}

写完 `./result.md` 后运行 `node ./validate-result.cjs` 自检，修正全部报错直到输出 `VALID_SUMMARY_RESULT`。"#
    )
}

pub fn build_manual_dispatch_prompt(
    book_title: &str,
    workspace_path: &Path,
    task: &SummaryTask,
    chapter_titles: &HashMap<String, String>,
    source_counts: &HashMap<String, usize>,
    target_batch_ids: Option<&[String]>,
) -> String {
    build_manual_dispatch_prompt_with_figures(
        book_title,
        workspace_path,
        task,
        chapter_titles,
        source_counts,
        &HashMap::new(),
        target_batch_ids,
    )
}

pub fn build_manual_dispatch_prompt_with_figures(
    book_title: &str,
    workspace_path: &Path,
    task: &SummaryTask,
    chapter_titles: &HashMap<String, String>,
    source_counts: &HashMap<String, usize>,
    figure_counts: &HashMap<String, usize>,
    target_batch_ids: Option<&[String]>,
) -> String {
    let target_set: Option<HashSet<&str>> =
        target_batch_ids.map(|ids| ids.iter().map(String::as_str).collect());

    let pending: Vec<&SummaryBatch> = task
        .batches
        .iter()
        .filter(|b| {
            batch_is_executable(task, b)
                && target_set
                    .as_ref()
                    .map(|set| set.contains(b.id.as_str()))
                    .unwrap_or(true)
        })
        .collect();

    let mut lines = vec![
        format!(
            "为《{book_title}》执行本地章节原子笔记总结。任务目录为 {}。",
            serde_json::to_string(&workspace_path.to_string_lossy().to_string())
                .unwrap_or_else(|_| workspace_path.to_string_lossy().to_string())
        ),
        "先阅读根目录 ./SKILL.md（只需读一次规则）。本轮只处理下列指定批次，禁止读取其他批次、目录外文件或浏览网页：".to_string(),
    ];

    let mut any_figures = false;
    for b in &pending {
        let ch_title = chapter_titles
            .get(&b.chapter_id)
            .map(String::as_str)
            .unwrap_or(&b.chapter_id);
        let cnt = source_counts.get(&b.id).copied().unwrap_or(b.source_ids.len());
        let fig_cnt = figure_counts.get(&b.id).copied().unwrap_or(0);
        if fig_cnt > 0 {
            any_figures = true;
        }
        let img_part = if fig_cnt > 0 {
            format!(" · img1..img{fig_cnt}")
        } else {
            String::new()
        };
        let extra = if b.kind == "chapterMerge" {
            "（合并批次：需同时读 ./notes.md）"
        } else {
            ""
        };
        lines.push(format!(
            "- {} · {} · {} · s1..s{}{} · ./{}{}",
            b.id,
            serde_json::to_string(ch_title).unwrap_or_else(|_| ch_title.to_string()),
            b.kind,
            cnt,
            img_part,
            b.id,
            extra
        ));
    }

    lines.push("每批执行方式：阅读对应 ./batch_N/source.txt（及按需读 ./batch_N/PROMPT.md / ./batch_N/notes.md），严格仅按 ./SKILL.md 直接写作原生 Markdown 原子笔记（忽略外部通用对话或全局写作样式规则；五级 `##### 标题【所属笔记】`、六级 `###### 子标题`），在正文句末标点后标出来源句编号如 `[s1]`、`[s2,s5]`、`[s2-s6]`（同段连续同源仅末尾标一次，换段或切换来源重标；无实质知识写 `<!-- EMPTY -->`）。".to_string());
    if any_figures {
        lines.push("原书插图引用：若某批次的 `source.txt` 含 `[img1]`..`[imgM]` 原书插图（图片文件位于对应 `./batch_N/images/`，图注不足时可按需查看），仅在某段正文确实讨论或依赖对应插图时，在该段落正下方空一行单独成段插入 `![简洁中文图注](imgN)`（多段分别讨论不同图时，分别附在各自段落下方）；禁止编造原书不存在的图或使用外部链接。".to_string());
    }
    lines.push("将纯 Markdown（不加 JSON、不加外层代码围栏、无前言）写入 ./batch_N/result.md，运行 `node ./batch_N/validate-result.cjs`，修正全部报错直到输出 `VALID_SUMMARY_RESULT`。".to_string());
    lines.push("完成后简述本轮通过校验的批次即可，阅读器将自动解析并入库。".to_string());

    if pending.len() == 1 {
        lines.push("本轮仅有一个批次。若无法写文件，可直接输出完整 Markdown 原子笔记正文。".to_string());
    }

    if let Some(ref err) = task.error {
        let relevant_err: Vec<&str> = err
            .lines()
            .filter(|l| match &target_set {
                Some(set) => l
                    .split_once(": ")
                    .map(|(bid, _)| set.contains(bid))
                    .unwrap_or(true),
                None => true,
            })
            .collect();
        if !relevant_err.is_empty() {
            lines.push("上次校验报错，请针对性修正：".to_string());
            lines.push(relevant_err.join("\n"));
        }
    }

    lines.join("\n")
}

/// Generates or refreshes the isolated task workspace under `<data_dir>/ai-workspaces/<task_id>/`.
pub fn write_task_workspace(
    data_dir: &Path,
    task: &SummaryTask,
    book_title: &str,
    chapter_titles: &HashMap<String, String>,
    all_sources: &[SourceBlock],
    skill_content: &str,
) -> Result<PathBuf, String> {
    write_task_workspace_with_figures(
        data_dir,
        task,
        book_title,
        chapter_titles,
        all_sources,
        &[],
        None,
        skill_content,
    )
}

/// Generates or refreshes the isolated task workspace under `<data_dir>/ai-workspaces/<task_id>/`,
/// including `[imgN]` figure anchors and per-batch `./images/imgN.<ext>` assets when present.
#[allow(clippy::too_many_arguments)]
pub fn write_task_workspace_with_figures(
    data_dir: &Path,
    task: &SummaryTask,
    book_title: &str,
    chapter_titles: &HashMap<String, String>,
    all_sources: &[SourceBlock],
    all_figures: &[BookFigure],
    epub_abs: Option<&Path>,
    skill_content: &str,
) -> Result<PathBuf, String> {
    validate_task_id(&task.id)?;
    let workspace_dir = data_dir.join("ai-workspaces").join(&task.id);
    std::fs::create_dir_all(&workspace_dir)
        .map_err(|e| format!("创建任务工作目录失败: {e}"))?;

    // Sentinel file
    atomic_write_str(&workspace_dir.join(".ai-reader-workspace"), &task.book_id)?;

    let mut manifest_batches: Vec<Value> = Vec::new();
    let mut source_counts: HashMap<String, usize> = HashMap::new();
    let mut figure_counts: HashMap<String, usize> = HashMap::new();
    let mut ready_readme_lines: Vec<String> = Vec::new();

    for batch in &task.batches {
        validate_batch_id(&batch.id)?;
        let ready_for_run = batch_is_executable(task, batch);
        let batch_dir = workspace_dir.join(&batch.id);
        let ch_title = chapter_titles
            .get(&batch.chapter_id)
            .cloned()
            .unwrap_or_else(|| batch.chapter_id.clone());

        let mut src_count = batch.source_ids.len();
        let mut fig_count = 0usize;
        if ready_for_run {
            std::fs::create_dir_all(&batch_dir)
                .map_err(|e| format!("创建批次目录失败: {e}"))?;
            let (sources, notes) = batch_input_data(task, batch, all_sources)?;
            src_count = sources.len();
            let batch_figures = select_figures_for_batch(batch, &sources, all_sources, all_figures);
            fig_count = batch_figures.len();

            let (exported_payloads, exported_map) =
                extract_batch_figure_payloads(epub_abs, &batch_figures);
            if !exported_payloads.is_empty() {
                let images_dir = batch_dir.join("images");
                std::fs::create_dir_all(&images_dir)
                    .map_err(|e| format!("创建批次插图目录失败: {e}"))?;
                for (fname, bytes) in &exported_payloads {
                    atomic_write_bytes(&images_dir.join(fname), bytes)?;
                }
            }

            let source_txt = format_source_blocks_as_text_with_figures(
                &sources,
                &batch_figures,
                Some(&ch_title),
                if exported_map.is_empty() {
                    None
                } else {
                    Some(&exported_map)
                },
            );
            atomic_write_str(&batch_dir.join("source.txt"), &source_txt)?;

            if batch.kind == "chapterMerge" || !notes.is_empty() {
                let notes_md =
                    format_notes_as_markdown_with_figures(&notes, &sources, &batch_figures);
                atomic_write_str(&batch_dir.join("notes.md"), &notes_md)?;
            }

            atomic_write_str(&batch_dir.join("SKILL.md"), skill_content)?;

            let batch_err = task.error.as_deref().and_then(|err_text| {
                err_text
                    .lines()
                    .find(|l| l.starts_with(&format!("{}: ", batch.id)))
                    .map(|l| &l[batch.id.len() + 2..])
            });
            let batch_prompt = build_batch_summary_prompt_with_figures(
                book_title,
                &batch.kind,
                &serde_json::to_string(&batch_dir.to_string_lossy().to_string())
                    .unwrap_or_else(|_| format!("./{}", batch.id)),
                batch_err,
                fig_count,
            );
            atomic_write_str(&batch_dir.join("PROMPT.md"), &batch_prompt)?;
            atomic_write_str(
                &batch_dir.join("validate-result.cjs"),
                MANUAL_RESULT_VALIDATOR_JS,
            )?;

            let img_desc = if fig_count > 0 {
                format!("，img1..img{fig_count}")
            } else {
                String::new()
            };
            ready_readme_lines.push(format!(
                "- {} · {}（s1..s{}{}）：`{}`",
                batch.id,
                ch_title,
                src_count,
                img_desc,
                batch_dir.to_string_lossy()
            ));
        }

        source_counts.insert(batch.id.clone(), src_count);
        figure_counts.insert(batch.id.clone(), fig_count);
        manifest_batches.push(json!({
            "batchId": batch.id,
            "chapterId": batch.chapter_id,
            "chapterTitle": ch_title,
            "kind": batch.kind,
            "status": batch.status,
            "inputBatchIds": batch.input_batch_ids,
            "sourceCount": src_count,
            "figureCount": fig_count,
            "readyForManualRun": ready_for_run,
            "sourceFile": batch_dir.join("source.txt").to_string_lossy(),
            "resultFile": batch_dir.join("result.md").to_string_lossy(),
        }));
    }

    // Write root convenience & contract files (no monolithic book-wide source dump)
    atomic_write_str(&workspace_dir.join("SKILL.md"), skill_content)?;
    atomic_write_str(
        &workspace_dir.join("validate-result.cjs"),
        MANUAL_RESULT_VALIDATOR_JS,
    )?;

    let dispatch_prompt = build_manual_dispatch_prompt_with_figures(
        book_title,
        &workspace_dir,
        task,
        chapter_titles,
        &source_counts,
        &figure_counts,
        None,
    );
    atomic_write_str(&workspace_dir.join("PROMPT.md"), &dispatch_prompt)?;

    let manifest = json!({
        "protocolVersion": 2,
        "bookId": task.book_id,
        "bookName": book_title,
        "bookHash": task.book_hash,
        "taskId": task.id,
        "channel": task.channel,
        "createdAt": task.created_at,
        "batches": manifest_batches,
    });
    let manifest_str = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("序列化 MANIFEST.json 失败: {e}"))?;
    atomic_write_str(&workspace_dir.join("MANIFEST.json"), &manifest_str)?;

    let readme = format!(
        "# Folio 章节原子总结任务\n\n《{book_title}》\n\n\
        先阅读根目录 `SKILL.md`，再逐批阅读对应批次目录中的 `source.txt`（合并批次另读 `notes.md`）与 `PROMPT.md`，直接生成原生 Markdown 原子笔记（句末标 `[sN]` 来源角标）。\n\
        将结果保存到对应批次目录的 `result.md`，运行 `node validate-result.cjs`，看到 `VALID_SUMMARY_RESULT` 后即可自动或手动导入。\n\n\
        ## 当前可处理的批次\n\n{}\n",
        if ready_readme_lines.is_empty() {
            "暂无可处理批次。".to_string()
        } else {
            ready_readme_lines.join("\n")
        }
    );
    atomic_write_str(&workspace_dir.join("README.md"), &readme)?;

    Ok(workspace_dir)
}

/// Inserts or updates a `SummaryTask` row in SQLite `summary_tasks`.
pub fn upsert_summary_task(conn: &Connection, task: &SummaryTask) -> Result<(), String> {
    let chapter_ids_json = serde_json::to_string(&task.chapter_ids)
        .map_err(|e| format!("序列化 chapter_ids 失败: {e}"))?;
    let batches_json = serde_json::to_string(&task.batches)
        .map_err(|e| format!("序列化 batches 失败: {e}"))?;

    conn.execute(
        "INSERT INTO summary_tasks (
            id, book_id, book_hash, channel, model_id, reasoning_effort,
            prompt_hash, chapter_ids_json, batches_json, status, error,
            workspace_path, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
        ON CONFLICT(id) DO UPDATE SET
            model_id = excluded.model_id,
            reasoning_effort = excluded.reasoning_effort,
            batches_json = excluded.batches_json,
            status = excluded.status,
            error = excluded.error,
            workspace_path = excluded.workspace_path,
            updated_at = excluded.updated_at",
        params![
            task.id,
            task.book_id,
            task.book_hash,
            task.channel,
            task.model_id,
            task.reasoning_effort,
            task.prompt_hash,
            chapter_ids_json,
            batches_json,
            task.status,
            task.error,
            task.workspace_path,
            task.created_at,
            task.updated_at,
        ],
    )
    .map_err(|e| format!("保存总结任务失败: {e}"))?;
    Ok(())
}

pub fn load_summary_task(conn: &Connection, task_id: &str) -> Result<Option<SummaryTask>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, book_hash, channel, model_id, reasoning_effort,
                    prompt_hash, chapter_ids_json, batches_json, status, error,
                    workspace_path, created_at, updated_at
             FROM summary_tasks WHERE id = ?1",
        )
        .map_err(|e| format!("查询总结任务失败: {e}"))?;

    let mut rows = stmt
        .query(params![task_id])
        .map_err(|e| format!("执行总结任务查询失败: {e}"))?;

    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        Ok(Some(row_to_summary_task(row)?))
    } else {
        Ok(None)
    }
}

/// Reconciles orphaned `running` summary tasks left behind when the app exited or crashed mid-run.
/// Marks them as `interrupted` with an actionable message so reopening the Dispatch screen shows
/// what happened instead of falsely pretending the task is still running.
pub fn reconcile_interrupted_tasks(conn: &Connection) -> Result<usize, String> {
    let now = chrono::Utc::now().to_rfc3339();
    let msg = "上次总结任务因应用退出而中断，请重新发起生成";
    conn.execute(
        "UPDATE summary_tasks
         SET status = 'interrupted',
             error = CASE
                 WHEN error IS NULL OR TRIM(error) = '' THEN ?1
                 ELSE error
             END,
             updated_at = ?2
         WHERE status = 'running'",
        params![msg, now],
    )
    .map_err(|e| format!("清理中断总结任务状态失败: {e}"))
}

/// Startup reconciliation that first salvages any valid `batch_N/result.json` already written on
/// disk for orphaned `running` tasks, committing completed chapters into SQLite before marking
/// remaining unfinished tasks as `interrupted` (or `ready` if all batches were already written).
/// Returns `(reconciled_task_count, recovered_batch_count)`.
pub fn reconcile_interrupted_tasks_with_recovery(
    conn: &mut Connection,
    data_dir: &Path,
) -> Result<(usize, usize), String> {
    let running_ids: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT id FROM summary_tasks WHERE status = 'running'")
            .map_err(|e| format!("查询残留运行中任务失败: {e}"))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("读取残留运行中任务失败: {e}"))?;
        let mut ids = Vec::new();
        for row in rows {
            ids.push(row.map_err(|e| e.to_string())?);
        }
        ids
    };

    let mut reconciled_tasks = 0usize;
    let mut recovered_batches = 0usize;

    for task_id in running_ids {
        let Some(task) = load_summary_task(conn, &task_id)? else {
            continue;
        };
        if let Ok(report) =
            crate::ai::web_zip::recover_workspace_results_for_task(conn, data_dir, &task)
        {
            recovered_batches += report.imported_batch_ids.len();
        }

        let Some(mut fresh) = load_summary_task(conn, &task_id)? else {
            continue;
        };
        let total = fresh.batches.len();
        let ready = fresh.batches.iter().filter(|b| b.status == "ready").count();
        let remaining = total.saturating_sub(ready);

        if remaining == 0 {
            fresh.status = "ready".into();
            fresh.error = None;
        } else {
            fresh.status = "interrupted".into();
            if ready > 0 {
                fresh.error = Some(format!(
                    "上次总结任务因应用退出而中断，已自动保留入库 {ready}/{total} 批，剩余 {remaining} 批可继续生成"
                ));
            } else if fresh
                .error
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
            {
                fresh.error = Some("上次总结任务因应用退出而中断，请重新发起生成".into());
            }
        }
        fresh.updated_at = chrono::Utc::now().to_rfc3339();
        upsert_summary_task(conn, &fresh)?;
        reconciled_tasks += 1;
    }

    Ok((reconciled_tasks, recovered_batches))
}

pub fn list_summary_tasks(conn: &Connection, book_id: &str) -> Result<Vec<SummaryTask>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, book_hash, channel, model_id, reasoning_effort,
                    prompt_hash, chapter_ids_json, batches_json, status, error,
                    workspace_path, created_at, updated_at
             FROM summary_tasks WHERE book_id = ?1
             ORDER BY created_at DESC",
        )
        .map_err(|e| format!("查询书籍任务列表失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, Option<String>>(10)?,
                row.get::<_, Option<String>>(11)?,
                row.get::<_, String>(12)?,
                row.get::<_, String>(13)?,
            ))
        })
        .map_err(|e| format!("遍历总结任务列表失败: {e}"))?;

    let mut tasks = Vec::new();
    for r in rows {
        let (
            id,
            book_id,
            book_hash,
            channel,
            model_id,
            reasoning_effort,
            prompt_hash,
            chapter_ids_json,
            batches_json,
            status,
            error,
            workspace_path,
            created_at,
            updated_at,
        ) = r.map_err(|e| e.to_string())?;
        let chapter_ids: Vec<String> = serde_json::from_str(&chapter_ids_json).unwrap_or_default();
        let batches: Vec<SummaryBatch> = serde_json::from_str(&batches_json).unwrap_or_default();
        tasks.push(SummaryTask {
            id,
            book_id,
            book_hash,
            channel,
            model_id,
            reasoning_effort,
            prompt_hash,
            chapter_ids,
            batches,
            status,
            error,
            workspace_path,
            created_at,
            updated_at,
        });
    }
    Ok(tasks)
}

fn row_to_summary_task(row: &rusqlite::Row<'_>) -> Result<SummaryTask, String> {
    let chapter_ids_json: String = row.get(7).map_err(|e| e.to_string())?;
    let batches_json: String = row.get(8).map_err(|e| e.to_string())?;
    Ok(SummaryTask {
        id: row.get(0).map_err(|e| e.to_string())?,
        book_id: row.get(1).map_err(|e| e.to_string())?,
        book_hash: row.get(2).map_err(|e| e.to_string())?,
        channel: row.get(3).map_err(|e| e.to_string())?,
        model_id: row.get(4).map_err(|e| e.to_string())?,
        reasoning_effort: row.get(5).map_err(|e| e.to_string())?,
        prompt_hash: row.get(6).map_err(|e| e.to_string())?,
        chapter_ids: serde_json::from_str(&chapter_ids_json).unwrap_or_default(),
        batches: serde_json::from_str(&batches_json).unwrap_or_default(),
        status: row.get(9).map_err(|e| e.to_string())?,
        error: row.get(10).map_err(|e| e.to_string())?,
        workspace_path: row.get(11).map_err(|e| e.to_string())?,
        created_at: row.get(12).map_err(|e| e.to_string())?,
        updated_at: row.get(13).map_err(|e| e.to_string())?,
    })
}
