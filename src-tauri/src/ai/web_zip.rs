use crate::ai::markdown_summary::{
    format_notes_as_markdown_with_figures, format_source_blocks_as_text_with_figures,
    select_figures_for_batch,
};
use crate::ai::redact::{
    atomic_write_bytes, atomic_write_str, validate_batch_id, validate_manual_task_workspace,
    validate_task_id,
};
use crate::ai::validator::{
    commit_chapter_summary_items, prefix_batch_items, validate_summary_batch_output_with_figures,
};
use crate::ai::workspace::{
    batch_input_data, batch_is_executable, build_batch_summary_prompt_with_figures,
    extract_batch_figure_payloads, load_atomic_notes_skill, load_book_summary_seed,
    load_source_blocks_for_chapters, load_summary_task, upsert_summary_task,
    write_task_workspace_with_figures, MANUAL_RESULT_VALIDATOR_JS,
};
use crate::contracts::{
    BatchImportError, BookFigure, ExportWebZipPayload, ImportSummaryReport, SourceBlock,
    SummaryBatch, SummaryTask,
};
use crate::db::{ensure_book_figures_indexed, load_book_figures, resolve_safe_subpath};
use rusqlite::Connection;
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const MAX_RESULT_ZIP_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_RESULT_ZIP_ENTRIES: usize = 500;
pub const MAX_RESULT_ENTRY_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_TOTAL_EXTRACTED_BYTES: usize = 32 * 1024 * 1024;

pub fn web_task_zip_file_name(task_id: &str) -> String {
    format!("folio-task-{task_id}.zip")
}

pub fn expected_web_result_zip_name(task_id: &str) -> String {
    format!("folio-results-{task_id}.zip")
}

pub fn build_web_task_short_prompt(task_id: &str, batch_count: usize) -> String {
    format!(
        "解压附件压缩包，严格按包内 README.md 完成全部 {} 个批次的总结与 python3 validate_result.py 校验，全部通过后把结果打包成可下载的 {} 给我。",
        batch_count,
        expected_web_result_zip_name(task_id)
    )
}

/// Extracts `<task_id>` from a downloaded result ZIP filename if it matches:
/// - `folio-results-<task_id>.zip` (or with browser copy suffix ` (1).zip`)
/// - `koodo-results-<task_id>.zip` (or with browser copy suffix ` (1).zip`)
pub fn extract_task_id_from_result_zip_name(file_name: &str) -> Option<String> {
    let trimmed = file_name.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.ends_with(".zip") {
        return None;
    }
    let prefix_len = if lower.starts_with("folio-results-") {
        "folio-results-".len()
    } else if lower.starts_with("koodo-results-") {
        "koodo-results-".len()
    } else {
        return None;
    };

    // Strip prefix and `.zip` using original casing for task_id
    let without_ext = &trimmed[prefix_len..trimmed.len() - 4];

    // Strip optional browser duplicate suffix like " (1)"
    let candidate = if let Some(paren_start) = without_ext.rfind(" (") {
        if without_ext.ends_with(')') {
            let digits = &without_ext[paren_start + 2..without_ext.len() - 1];
            if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
                &without_ext[..paren_start]
            } else {
                return None;
            }
        } else {
            return None;
        }
    } else {
        without_ext
    };

    if validate_task_id(candidate).is_ok() {
        Some(candidate.to_string())
    } else {
        None
    }
}

pub fn is_matching_result_zip_name(file_name: &str, task_id: &str) -> bool {
    if validate_task_id(task_id).is_err() {
        return false;
    }
    extract_task_id_from_result_zip_name(file_name)
        .map(|found| found.eq_ignore_ascii_case(task_id))
        .unwrap_or(false)
}

/// Zero-dependency Python 3 validator packaged inside Gemini Web Task ZIPs as `validate_result.py`.
/// Validates native Markdown `result.md` (with `[sN]` citations) and remains compatible with legacy `result.json`.
pub fn build_manual_python_validator() -> String {
    r###"#!/usr/bin/env python3
"""Zero-dependency validator mirroring Folio Markdown & legacy JSON summary contracts."""
import json
import os
import re
import sys

FIELDS = [
    "id",
    "title",
    "body",
    "level",
    "topicLabel",
    "parentItemId",
    "sourceIds",
    "relatedItemIds",
    "citations",
]

TRAILING_PUNCT = set("。；，！？：、”’）】》」』.,;:!?)\"'")
SENTENCE_END_PUNCT = set("。！？；”’）】》」』.!?;)\"'")


def is_fence_marker(line):
    m = re.match(r"^( {0,3})(`{3,}|~{3,})", line)
    return (m.group(2)[0], len(m.group(2))) if m else None


def strip_outer_fence(text):
    trimmed = text.strip()
    first_nl = trimmed.find("\n")
    if first_nl < 0:
        return trimmed
    first_line = trimmed[:first_nl].strip()
    m = re.match(r"^(`{3,}|~{3,})(.*)$", first_line)
    if not m:
        return trimmed
    ch = m.group(1)[0]
    flen = len(m.group(1))
    if ch in m.group(2):
        return trimmed
    rest = trimmed[first_nl + 1 :]
    last_nl = rest.rfind("\n")
    if last_nl < 0:
        closing = rest.strip()
        return "" if len(closing) >= flen and all(c == ch for c in closing) else trimmed
    last_line = rest[last_nl + 1 :].strip()
    if len(last_line) < flen or not all(c == ch for c in last_line):
        return trimmed
    inner = rest[:last_nl]
    nested_open = False
    for line in inner.split("\n"):
        t = line.strip()
        if len(t) >= flen and t.startswith(ch * flen):
            tail = t.lstrip(ch).strip()
            if not nested_open and not tail:
                return trimmed
            nested_open = not nested_open
    return trimmed if nested_open else inner.strip()


def is_html_comment_only(line):
    t = line.strip()
    return t.startswith("<!--") and t.endswith("-->") and len(t) >= 7


def parse_heading(line):
    m = re.match(r"^ {0,3}(#+)[ \t]+(.*)$", line)
    if not m:
        return None
    return len(m.group(1)), m.group(2).strip().rstrip("#").strip()


def split_title_topic(raw):
    t = raw.strip()
    if not t.endswith("】"):
        return None
    close_idx = len(t) - 1
    open_idx = t.rfind("【", 0, close_idx)
    if open_idx < 0:
        return None
    title = t[:open_idx].strip()
    topic = t[open_idx + 1 : close_idx].strip()
    if not title or not topic:
        return None
    return title, topic


def looks_like_citation(inner):
    t = inner.strip()
    return bool(re.match(r"^[sS]\d", t)) and bool(re.match(r"^[sS0-9,\-–—~，、 \t]+$", t))


def parse_citation_spec(inner, max_source):
    trimmed = inner.strip()
    out = []
    for raw_part in re.split(r"[,，、]", trimmed):
        part = raw_part.strip()
        if not part:
            raise ValueError(f"Invalid citation [{trimmed}]: empty entry")
        pieces = re.split(r"[-–—~]", part)

        def parse_one(tok):
            digits = re.sub(r"^[sS]", "", tok.strip()).strip()
            if not digits.isdigit():
                raise ValueError(f"Invalid citation [{trimmed}]: bad token {tok}")
            num = int(digits)
            if num < 1 or num > max_source:
                raise ValueError(
                    f"Citation [{trimmed}] references s{num} outside s1..s{max_source}"
                )
            return num

        if len(pieces) == 1:
            n = parse_one(pieces[0])
            if n not in out:
                out.append(n)
        elif len(pieces) == 2:
            a = parse_one(pieces[0])
            b = parse_one(pieces[1])
            if b < a:
                raise ValueError(f"Citation [{trimmed}] has reversed range s{a}-s{b}")
            if b - a > 500:
                raise ValueError(f"Citation [{trimmed}] range is too wide")
            for n in range(a, b + 1):
                if n not in out:
                    out.append(n)
        else:
            raise ValueError(f"Invalid citation [{trimmed}]")
    if not out:
        raise ValueError(f"Empty citation [{trimmed}]")
    return out


def try_scan_image(line, start):
    if start + 1 >= len(line) or line[start] != "!" or line[start + 1] != "[":
        return None
    i = start + 2
    escaped = False
    close_bracket = -1
    while i < len(line):
        ch = line[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if ch == "\\":
            escaped = True
            i += 1
            continue
        if ch == "\n":
            return None
        if ch == "]":
            close_bracket = i
            break
        i += 1
    if close_bracket < 0 or close_bracket + 1 >= len(line) or line[close_bracket + 1] != "(":
        return None
    i = close_bracket + 2
    escaped = False
    depth = 0
    close_paren = -1
    while i < len(line):
        ch = line[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if ch == "\\":
            escaped = True
            i += 1
            continue
        if ch == "\n":
            return None
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                close_paren = i
                break
            depth -= 1
        i += 1
    if close_paren < 0:
        return None
    raw_dest = line[close_bracket + 2 : close_paren].strip()
    dest = raw_dest[1:-1].strip() if raw_dest.startswith("<") and raw_dest.endswith(">") else raw_dest
    return close_paren + 1, dest


def validate_image_dest(dest, max_img, title):
    if max_img < 1:
        raise ValueError(f"Note 「{title}」 references image 「{dest}」 but this batch has no EPUB figures")
    m = re.match(r"^(?:(?:\./)?images/)?img(\d+)(?:\.[a-z0-9]+)?$", dest, re.IGNORECASE)
    if not m:
        raise ValueError(
            f"Note 「{title}」 has invalid image link 「{dest}」; only img1..img{max_img} are allowed"
        )
    num = int(m.group(1))
    if num < 1 or num > max_img:
        raise ValueError(f"Note 「{title}」 references img{num} outside img1..img{max_img}")


def try_scan_citation(line, start, max_source):
    if line[start] != "[":
        return None
    close = line.find("]", start + 1)
    if close < 0:
        return None
    inner = line[start + 1 : close]
    if "[" in inner or "\n" in inner:
        return None
    if not looks_like_citation(inner):
        return None
    return close + 1, parse_citation_spec(inner, max_source)


def check_markdown_contract(raw, max_source, max_img=0):
    normalized = raw.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    stripped = strip_outer_fence(normalized)
    lines = stripped.split("\n")
    if not any(l.strip() and not is_html_comment_only(l) for l in lines):
        return 0
    if max_source < 1:
        raise ValueError("No valid source sentences found in source.txt")

    blocks = []
    in_fence = None
    for idx, line in enumerate(lines, 1):
        if in_fence:
            if not blocks:
                raise ValueError(f"Line {idx}: unexpected content before first ##### heading")
            blocks[-1]["body"].append(line)
            fm = is_fence_marker(line)
            if fm and fm[0] == in_fence[0] and fm[1] >= in_fence[1] and all(c == in_fence[0] for c in line.strip()):
                in_fence = None
            continue
        fm = is_fence_marker(line)
        if fm:
            if not blocks:
                raise ValueError(f"Line {idx}: unexpected code block before first ##### heading")
            in_fence = fm
            blocks[-1]["body"].append(line)
            continue
        h = parse_heading(line)
        if h is not None:
            hashes, text = h
            if hashes not in (5, 6):
                raise ValueError(f"Line {idx}: only level-5 (#####) and level-6 (######) headings are allowed")
            blocks.append({"level": hashes, "heading": text, "body": []})
            continue
        if blocks:
            blocks[-1]["body"].append(line)
        elif line.strip() and not is_html_comment_only(line):
            raise ValueError(f"Line {idx}: unexpected preamble before first ##### heading")

    if not blocks:
        raise ValueError("No ##### atomic note headings found")

    has_l5 = False
    for blk in blocks:
        if blk["level"] == 5:
            parsed = split_title_topic(blk["heading"])
            if not parsed:
                raise ValueError(f"Level-5 heading missing 【所属笔记】: {blk['heading']}")
            title = parsed[0]
            has_l5 = True
        else:
            if not has_l5:
                raise ValueError(f"Level-6 heading must follow a level-5 ##### heading: {blk['heading']}")
            parsed = split_title_topic(blk["heading"])
            title = parsed[0] if parsed else blk["heading"].strip()
            if not title:
                raise ValueError("Empty level-6 heading")

        raw_body = "\n".join(blk["body"]).strip()
        if not raw_body:
            raise ValueError(f"Note 「{title}」 has empty body")

        clean = []
        clean_len = 0
        anchor_positions = []
        body_fence = None
        for li, line in enumerate(raw_body.split("\n")):
            if li > 0:
                clean.append("\n")
                clean_len += 1
            line_start = clean_len
            if body_fence:
                clean.append(line)
                clean_len += len(line)
                fm = is_fence_marker(line)
                if fm and fm[0] == body_fence[0] and fm[1] >= body_fence[1] and all(c == body_fence[0] for c in line.strip()):
                    body_fence = None
                continue
            fm = is_fence_marker(line)
            if fm:
                body_fence = fm
                clean.append(line)
                clean_len += len(line)
                continue

            buf = list(line)
            cursor = 0
            code_ticks = 0
            cur_line = []
            while cursor < len(buf):
                if buf[cursor] == "`":
                    ts = cursor
                    while cursor < len(buf) and buf[cursor] == "`":
                        cursor += 1
                    tl = cursor - ts
                    cur_line.append(line[ts:cursor])
                    if code_ticks == 0:
                        code_ticks = tl
                    elif code_ticks == tl:
                        code_ticks = 0
                    continue
                if code_ticks == 0 and buf[cursor] == "!" and cursor + 1 < len(buf) and buf[cursor + 1] == "[":
                    img_hit = try_scan_image(line, cursor)
                    if img_hit is not None:
                        img_end, img_dest = img_hit
                        validate_image_dest(img_dest, max_img, title)
                        cur_line.append(line[cursor:img_end])
                        cursor = img_end
                        continue
                if code_ticks == 0 and buf[cursor] == "[":
                    hit = try_scan_citation(line, cursor, max_source)
                    if hit is not None:
                        end_idx, _ = hit
                        while True:
                            probe = end_idx
                            while probe < len(buf) and buf[probe] in (" ", "\t"):
                                probe += 1
                            next_hit = (
                                try_scan_citation(line, probe, max_source)
                                if probe < len(buf) and buf[probe] == "["
                                else None
                            )
                            if next_hit is None:
                                break
                            end_idx = next_hit[0]
                        joined_line = "".join(cur_line).rstrip(" \t")
                        cur_line = [joined_line] if joined_line else []
                        prev_ch = joined_line[-1] if joined_line else ""
                        if prev_ch not in SENTENCE_END_PUNCT:
                            while end_idx < len(buf) and buf[end_idx] in TRAILING_PUNCT:
                                cur_line.append(buf[end_idx])
                                end_idx += 1
                        cur_text = "".join(cur_line)
                        total_before = "".join(clean) + cur_text
                        if not total_before.strip():
                            raise ValueError(f"Note 「{title}」 has a citation with no preceding text")
                        anchor_positions.append(line_start + len(cur_text))
                        if end_idx < len(buf) and buf[end_idx] == " ":
                            prev_c = cur_text[-1] if cur_text else ""
                            next_c = buf[end_idx + 1] if end_idx + 1 < len(buf) else ""
                            if next_c and (
                                ("\u3000" <= prev_c <= "\u9fff" or "\uff00" <= prev_c <= "\uffef")
                                or ("\u3000" <= next_c <= "\u9fff" or "\uff00" <= next_c <= "\uffef")
                            ):
                                end_idx += 1
                        cursor = end_idx
                        continue
                cur_line.append(buf[cursor])
                cursor += 1
            line_str = "".join(cur_line)
            clean.append(line_str)
            clean_len += len(line_str)

        clean_body = "".join(clean).rstrip()
        if not clean_body.strip():
            raise ValueError(f"Note 「{title}」 body is empty after stripping citations")
        if not anchor_positions:
            raise ValueError(f"Note 「{title}」 is missing [sN] source citations")
        for pos in anchor_positions:
            clamped = min(pos, len(clean_body))
            prefix = clean_body[:clamped]
            if not prefix.strip() or clean_body.find(prefix, 1) >= 0:
                raise ValueError(f"Note 「{title}」 has an ambiguous duplicated citation position")

    return len(blocks)


def check_json_contract(raw, sources):
    known = {item["id"] for item in sources}
    try:
        parsed = json.loads(raw.lstrip("\ufeff"))
    except Exception as err:
        raise ValueError("Invalid result.json: expected a JSON object with an items array") from err

    if (
        not isinstance(parsed, dict)
        or "items" not in parsed
        or not isinstance(parsed["items"], list)
        or set(parsed.keys()) != {"items"}
    ):
        raise ValueError("Invalid result.json: only the top-level items array is allowed")

    def resolve(value, label):
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"Summary item {label}: invalid sourceId")
        sid = value.strip()
        if sid in known:
            return sid
        raise ValueError(f"Summary item {label}: unknown sourceId {sid}")

    ids = {}
    for idx, item in enumerate(parsed["items"]):
        label = (
            item.get("id").strip()
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item.get("id").strip()
            else f"#{idx + 1}"
        )
        if not isinstance(item, dict):
            raise ValueError(f"Summary item {label}: expected an object")
        for field in FIELDS:
            if field not in item:
                raise ValueError(f"Summary item {label}: missing {field}")
        for field in item:
            if field not in FIELDS:
                raise ValueError(f"Summary item {label}: unknown field {field}")
        for field in ("id", "title", "body", "topicLabel"):
            if not isinstance(item[field], str) or not item[field].strip():
                raise ValueError(f"Summary item {label}: invalid {field}")
            item[field] = item[field].strip()
        if item["id"] in ids:
            raise ValueError(f"Summary item {label}: duplicate id {item['id']}")
        ids[item["id"]] = item
        if isinstance(item["level"], bool) or item["level"] not in (5, 6):
            raise ValueError(f"Summary item {label}: level must be 5 or 6")
        if item["parentItemId"] is not None and not isinstance(item["parentItemId"], str):
            raise ValueError(f"Summary item {label}: invalid parentItemId")
        if isinstance(item["parentItemId"], str):
            item["parentItemId"] = item["parentItemId"].strip() or None
        if not isinstance(item["relatedItemIds"], list) or any(not isinstance(x, str) for x in item["relatedItemIds"]):
            raise ValueError(f"Summary item {label}: invalid relatedItemIds")
        if not isinstance(item["sourceIds"], list) or len(item["sourceIds"]) == 0:
            raise ValueError(f"Summary item {label}: sourceIds must be nonempty")
        item["sourceIds"] = list(dict.fromkeys(resolve(x, label) for x in item["sourceIds"]))
        if not isinstance(item["citations"], list) or len(item["citations"]) == 0:
            raise ValueError(f"Summary item {label}: citations must be nonempty")
        positions = set()
        for cidx, cit in enumerate(item["citations"]):
            at = f"citations[{cidx}]"
            if not isinstance(cit, dict) or set(cit.keys()) != {"after", "sourceIds"}:
                raise ValueError(f"Summary item {label}: invalid {at}")
            if not isinstance(cit["after"], str) or not cit["after"].strip():
                raise ValueError(f"Summary item {label}: invalid {at}.after")
            start = item["body"].find(cit["after"])
            if start < 0 or item["body"].find(cit["after"], start + 1) >= 0:
                raise ValueError(f"Summary item {label}: {at}.after must match a unique sentence ending")
            end = start + len(cit["after"])
            if end in positions:
                raise ValueError(f"Summary item {label}: {at}.after has a duplicate citation position")
            positions.add(end)
            if not isinstance(cit["sourceIds"], list) or len(cit["sourceIds"]) == 0:
                raise ValueError(f"Summary item {label}: {at}.sourceIds must be nonempty")
            cit["sourceIds"] = list(dict.fromkeys(resolve(x, label) for x in cit["sourceIds"]))
            if any(sid not in item["sourceIds"] for sid in cit["sourceIds"]):
                raise ValueError(f"Summary item {label}: {at}.sourceIds must be a subset of item.sourceIds")

    for item in parsed["items"]:
        label = item["id"]
        if item["parentItemId"]:
            if item["parentItemId"] == label:
                raise ValueError(f"Summary item {label}: parentItemId cannot reference itself")
            parent = ids.get(item["parentItemId"])
            if not parent:
                raise ValueError(f"Summary item {label}: unknown parentItemId {item['parentItemId']}")
            if item["level"] != 6 or parent["level"] != 5:
                raise ValueError(f"Summary item {label}: parentItemId must link a level-6 item to a level-5 item")
        for rid in item["relatedItemIds"]:
            if rid not in ids:
                raise ValueError(f"Summary item {label}: unknown relatedItemId {rid}")

    return len(parsed["items"])


def read_batch_bounds(batch_dir):
    txt_path = os.path.join(batch_dir, "source.txt")
    if os.path.exists(txt_path):
        with open(txt_path, "r", encoding="utf-8-sig") as handle:
            raw = handle.read()
        s_nums = [int(m.group(1)) for m in re.finditer(r"\[s(\d+)\]", raw, re.IGNORECASE)]
        i_nums = [int(m.group(1)) for m in re.finditer(r"\[img(\d+)\]", raw, re.IGNORECASE)]
        return (max(s_nums) if s_nums else 0), (max(i_nums) if i_nums else 0)
    jsonl_path = os.path.join(batch_dir, "source.jsonl")
    if os.path.exists(jsonl_path):
        with open(jsonl_path, "r", encoding="utf-8-sig") as handle:
            return sum(1 for l in handle if l.strip()), 0
    raise ValueError(f"Missing source.txt in {batch_dir}")


def check_batch(batch_dir, result_file=None):
    if result_file:
        res_path = result_file
    else:
        md_path = os.path.join(batch_dir, "result.md")
        json_path = os.path.join(batch_dir, "result.json")
        res_path = md_path if os.path.exists(md_path) else (json_path if os.path.exists(json_path) else md_path)

    if not os.path.exists(res_path):
        raise ValueError(f"Missing result file: {res_path}")

    with open(res_path, "r", encoding="utf-8-sig") as handle:
        raw = handle.read()

    if raw.lstrip().startswith("{"):
        src_path = os.path.join(batch_dir, "source.jsonl")
        sources = []
        with open(src_path, "r", encoding="utf-8-sig") as handle:
            for idx, line in enumerate(handle, 1):
                stripped = line.strip()
                if not stripped:
                    continue
                obj = json.loads(stripped)
                if not isinstance(obj, dict) or not isinstance(obj.get("id"), str) or not obj["id"].strip():
                    raise ValueError(f"source.jsonl line {idx}: missing source id")
                sources.append(obj)
        return check_json_contract(raw, sources)

    max_source, max_img = read_batch_bounds(batch_dir)
    return check_markdown_contract(raw, max_source, max_img)


def main():
    root = os.path.dirname(os.path.abspath(__file__))
    if len(sys.argv) > 1:
        result_file = os.path.abspath(sys.argv[1])
        batch_dir = os.path.dirname(result_file)
        try:
            count = check_batch(batch_dir, result_file)
            print(f"VALID_SUMMARY_RESULT ({count} items)")
            return
        except Exception as err:
            print(str(err), file=sys.stderr)
            sys.exit(1)

    manifest_path = os.path.join(root, "MANIFEST.json")
    with open(manifest_path, "r", encoding="utf-8-sig") as handle:
        manifest = json.load(handle)

    failed = False
    checked = 0
    for batch in manifest.get("batches", []):
        if not batch.get("readyForManualRun"):
            continue
        bid = batch["batchId"]
        checked += 1
        try:
            count = check_batch(os.path.join(root, bid))
            print(f"{bid}: VALID_SUMMARY_RESULT ({count} items)")
        except Exception as err:
            print(f"{bid}: ERROR: {err}", file=sys.stderr)
            failed = True

    if failed or checked == 0:
        if checked == 0:
            print("No readyForManualRun batches found in MANIFEST.json", file=sys.stderr)
        sys.exit(1)
    print("ALL_BATCHES_VALID")


if __name__ == "__main__":
    main()
"###
    .to_string()
}

fn build_web_task_readme(
    book_title: &str,
    task: &SummaryTask,
    pending: &[(&SummaryBatch, String, usize, usize)],
) -> String {
    let result_zip = expected_web_result_zip_name(&task.id);
    let any_figures = pending.iter().any(|(_, _, _, fcnt)| *fcnt > 0);
    let batch_list = pending
        .iter()
        .map(|(b, ch, cnt, fcnt)| {
            if *fcnt > 0 {
                format!(
                    "   - `{}` · {}（{}，s1..s{}，img1..img{}）",
                    b.id, ch, b.kind, cnt, fcnt
                )
            } else {
                format!("   - `{}` · {}（{}，s1..s{}）", b.id, ch, b.kind, cnt)
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let batch_names = pending
        .iter()
        .map(|(b, _, _, _)| format!("`{}`", b.id))
        .collect::<Vec<_>>()
        .join("、");
    let result_files = pending
        .iter()
        .map(|(b, _, _, _)| format!("     - `{}/result.md`", b.id))
        .collect::<Vec<_>>()
        .join("\n");
    let figure_bullet = if any_figures {
        "\n     - **原书插图引用**：若本批 `source.txt` 含 `[img1]`..`[imgM]` 原书插图（对应图片在 `batch_N/images/`，图注不足时可按需查看），仅在某段正文确实讨论或依赖对应插图时，在该段落正下方空一行单独成段插入 `![简洁中文图注](imgN)`（多段分别讨论不同图时分别放在各自段落下方）；禁止编造原书不存在的图或使用外部链接。"
    } else {
        ""
    };
    let error_block = match task.error.as_deref() {
        Some(err) if !err.trim().is_empty() => format!(
            "\n## 上次导入的校验错误（请务必针对性修正）\n\n```\n{}\n```\n",
            err.trim()
        ),
        _ => String::new(),
    };

    format!(
        r#"# 《{book_title}》离线章节原子总结任务包（网页端执行指南）

任务 ID：`{task_id}`

## 执行步骤（请严格按顺序完成）

1. 先阅读根目录的 `SKILL.md`（原子笔记写作规则）和 `MANIFEST.json`，确认本轮待处理批次：
{batch_list}
2. **逐批处理**上述每个批次目录（{batch_names}）：
   - 完整阅读该批次目录下的 `source.txt`（每句带 `[s1]`、`[s2]`… 编号；若 `kind` 为 `chapterMerge`，同时完整阅读 `notes.md`）。禁止跳过原文、禁止联网、禁止补充书外事实。
   - 严格按 `SKILL.md` 直接输出**原生中文 Markdown 原子笔记**到对应的 `batch_N/result.md`（不加 JSON 壳、不加外层代码围栏、不输出前言或总结语）：
     - 五级主条目：`##### 标题【所属笔记】`；六级从属条目：`###### 子标题`（末尾不加 `【所属笔记】`）；正文自然空行分段。
     - **原文溯源角标**：在正文句末标点后标注来源句编号，如 `[s1]`、`[s2,s5]`、`[s2-s6]`。同一段内连续多句来源集合相同时只在该组最后一句标点后标一次；来源切换或换段后重新标注。每个笔记块至少包含一个有效角标，编号须全部取自本批 `source.txt`。{figure_bullet}
     - 若本批仅有版权页、目录页、空白或无实质知识，只写入 `<!-- EMPTY -->`。
3. **运行脚本强制自检**：
   - 在解压后的根目录运行：`python3 validate_result.py`（若环境支持 Node，也可在各批次目录运行 `node validate-result.cjs`）。
   - 若有任何报错，修正对应的 `batch_N/result.md`，**直到 `python3 validate_result.py` 输出 `ALL_BATCHES_VALID` 为止**。
4. **打包交付**：
   - 将通过校验的所有结果文件按原相对路径打包为一个可下载的 zip 文件，命名为：`{result_zip}`，包内包含：
{result_files}
   - 在回复中提供该 zip 文件的下载链接，并简述每批生成的条目数与校验结果。
{error_block}"#,
        task_id = task.id
    )
}

/// Packages a Gemini Web Task ZIP under `<data_dir>/exports/folio-task-<task_id>.zip`.
pub fn export_web_task_zip(
    data_dir: &Path,
    task: &SummaryTask,
    book_title: &str,
    chapter_titles: &HashMap<String, String>,
    all_sources: &[SourceBlock],
    skill_content: &str,
) -> Result<ExportWebZipPayload, String> {
    export_web_task_zip_with_figures(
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

/// Packages a Gemini Web Task ZIP including `[imgN]` figure markers and per-batch `images/` assets.
#[allow(clippy::too_many_arguments)]
pub fn export_web_task_zip_with_figures(
    data_dir: &Path,
    task: &SummaryTask,
    book_title: &str,
    chapter_titles: &HashMap<String, String>,
    all_sources: &[SourceBlock],
    all_figures: &[BookFigure],
    epub_abs: Option<&Path>,
    skill_content: &str,
) -> Result<ExportWebZipPayload, String> {
    validate_task_id(&task.id)?;

    struct WebBatchPayload {
        batch_id: String,
        source_txt: String,
        notes_md: Option<String>,
        batch_prompt: String,
        image_files: Vec<(String, Vec<u8>)>,
    }

    let mut pending: Vec<(&SummaryBatch, String, usize, usize)> = Vec::new();
    let mut batch_payloads: Vec<WebBatchPayload> = Vec::new();

    for batch in &task.batches {
        if !batch_is_executable(task, batch) {
            continue;
        }
        validate_batch_id(&batch.id)?;
        let ch_title = chapter_titles
            .get(&batch.chapter_id)
            .cloned()
            .unwrap_or_else(|| batch.chapter_id.clone());
        let (sources, notes) = batch_input_data(task, batch, all_sources)?;
        let batch_figures = select_figures_for_batch(batch, &sources, all_sources, all_figures);
        let (image_files, exported_map) = extract_batch_figure_payloads(epub_abs, &batch_figures);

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
        let notes_md = if batch.kind == "chapterMerge" || !notes.is_empty() {
            Some(format_notes_as_markdown_with_figures(
                &notes,
                &sources,
                &batch_figures,
            ))
        } else {
            None
        };
        let batch_err = task.error.as_deref().and_then(|err_text| {
            err_text
                .lines()
                .find(|l| l.starts_with(&format!("{}: ", batch.id)))
                .map(|l| &l[batch.id.len() + 2..])
        });
        let batch_prompt = build_batch_summary_prompt_with_figures(
            book_title,
            &batch.kind,
            &format!("\"./{}\"", batch.id),
            batch_err,
            batch_figures.len(),
        );

        pending.push((batch, ch_title, sources.len(), batch_figures.len()));
        batch_payloads.push(WebBatchPayload {
            batch_id: batch.id.clone(),
            source_txt,
            notes_md,
            batch_prompt,
            image_files,
        });
    }

    if pending.is_empty() {
        return Err("没有可导出的待执行总结批次".into());
    }

    let expected_result_zip = expected_web_result_zip_name(&task.id);
    let validator_py = build_manual_python_validator();
    let readme_web = build_web_task_readme(book_title, task, &pending);
    let short_prompt = build_web_task_short_prompt(&task.id, pending.len());

    let web_manifest = json!({
        "protocolVersion": 2,
        "bookId": task.book_id,
        "bookName": book_title,
        "bookHash": task.book_hash,
        "taskId": task.id,
        "channel": task.channel,
        "createdAt": task.created_at,
        "expectedResultZip": expected_result_zip,
        "batches": pending.iter().map(|(b, ch, cnt, fcnt)| json!({
            "batchId": b.id,
            "chapterId": b.chapter_id,
            "chapterTitle": ch,
            "kind": b.kind,
            "status": b.status,
            "inputBatchIds": b.input_batch_ids,
            "sourceCount": cnt,
            "figureCount": fcnt,
            "readyForManualRun": true,
            "sourceFile": format!("{}/source.txt", b.id),
            "resultFile": format!("{}/result.md", b.id),
        })).collect::<Vec<_>>(),
    });
    let manifest_str = serde_json::to_string_pretty(&web_manifest)
        .map_err(|e| format!("序列化 MANIFEST.json 失败: {e}"))?;

    let mut buffer = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut buffer);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let stored_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        let write_entry = |zip: &mut ZipWriter<&mut Cursor<Vec<u8>>>,
                           name: &str,
                           content: &str|
         -> Result<(), String> {
            zip.start_file(name, opts)
                .map_err(|e| format!("写入 ZIP 条目 {name} 失败: {e}"))?;
            zip.write_all(content.as_bytes())
                .map_err(|e| format!("写入 ZIP 内容 {name} 失败: {e}"))?;
            Ok(())
        };

        write_entry(&mut zip, "README.md", &readme_web)?;
        write_entry(&mut zip, "MANIFEST.json", &manifest_str)?;
        write_entry(&mut zip, "validate_result.py", &validator_py)?;
        write_entry(&mut zip, "SKILL.md", skill_content)?;
        write_entry(&mut zip, "PROMPT.md", &short_prompt)?;

        for bp in &batch_payloads {
            let bid = &bp.batch_id;
            write_entry(&mut zip, &format!("{bid}/source.txt"), &bp.source_txt)?;
            if let Some(ref notes) = bp.notes_md {
                write_entry(&mut zip, &format!("{bid}/notes.md"), notes)?;
            }
            write_entry(&mut zip, &format!("{bid}/SKILL.md"), skill_content)?;
            write_entry(&mut zip, &format!("{bid}/PROMPT.md"), &bp.batch_prompt)?;
            write_entry(
                &mut zip,
                &format!("{bid}/validate-result.cjs"),
                MANUAL_RESULT_VALIDATOR_JS,
            )?;
            for (fname, bytes) in &bp.image_files {
                let entry_name = format!("{bid}/images/{fname}");
                let img_opts = if fname.to_ascii_lowercase().ends_with(".svg") {
                    opts
                } else {
                    stored_opts
                };
                zip.start_file(&entry_name, img_opts)
                    .map_err(|e| format!("写入 ZIP 图片条目 {entry_name} 失败: {e}"))?;
                zip.write_all(bytes)
                    .map_err(|e| format!("写入 ZIP 图片内容 {entry_name} 失败: {e}"))?;
            }
        }

        zip.finish()
            .map_err(|e| format!("封包任务 ZIP 失败: {e}"))?;
    }

    let exports_dir = data_dir.join("exports");
    std::fs::create_dir_all(&exports_dir).map_err(|e| format!("创建导出目录失败: {e}"))?;
    let zip_path = exports_dir.join(web_task_zip_file_name(&task.id));
    atomic_write_bytes(&zip_path, buffer.get_ref())?;

    Ok(ExportWebZipPayload {
        task_id: task.id.clone(),
        zip_path: zip_path.to_string_lossy().to_string(),
        expected_result_zip_name: expected_result_zip,
        batch_count: pending.len(),
        short_prompt,
    })
}

/// Returns `(batch_id, is_direct, is_markdown)` for `batch_N/result.md` or legacy `batch_N/result.json`.
fn parse_batch_result_path(normalized: &str) -> Option<(String, bool, bool)> {
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts.len() == 2 {
        let lower_file = parts[1].to_ascii_lowercase();
        let is_md = lower_file == "result.md";
        let is_json = lower_file == "result.json";
        if (is_md || is_json) && validate_batch_id(&parts[0].to_ascii_lowercase()).is_ok() {
            return Some((parts[0].to_ascii_lowercase(), true, is_md));
        }
    }
    if parts.len() >= 3 {
        let lower_file = parts[parts.len() - 1].to_ascii_lowercase();
        let is_md = lower_file == "result.md";
        let is_json = lower_file == "result.json";
        if (is_md || is_json)
            && validate_batch_id(&parts[parts.len() - 2].to_ascii_lowercase()).is_ok()
        {
            return Some((parts[parts.len() - 2].to_ascii_lowercase(), false, is_md));
        }
    }
    None
}

/// Safely extracts `batch_id -> raw_result` (`result.md` preferred, legacy `result.json` supported)
/// from a result ZIP in memory with strict zip-slip, path-traversal, entry-count, and size bounds.
pub fn extract_batch_results_from_zip_bytes(
    bytes: &[u8],
    pending_batch_ids: &[String],
) -> Result<BTreeMap<String, String>, String> {
    if bytes.len() > MAX_RESULT_ZIP_BYTES {
        return Err("结果压缩包超过最大允许大小（50MB）".into());
    }

    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("无法解析结果 ZIP 压缩包: {e}"))?;

    if archive.len() > MAX_RESULT_ZIP_ENTRIES {
        return Err("结果压缩包内文件数量超出安全上限".into());
    }

    let pending_set: Option<HashSet<String>> = if pending_batch_ids.is_empty() {
        None
    } else {
        Some(
            pending_batch_ids
                .iter()
                .map(|id| id.to_ascii_lowercase())
                .collect(),
        )
    };

    let mut direct_md: BTreeMap<String, usize> = BTreeMap::new();
    let mut direct_json: BTreeMap<String, usize> = BTreeMap::new();
    let mut nested_md: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut nested_json: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut fallback_indices: Vec<(String, usize)> = Vec::new();

    for idx in 0..archive.len() {
        let entry = archive
            .by_index(idx)
            .map_err(|e| format!("读取 ZIP 条目失败: {e}"))?;
        if entry.is_dir() {
            continue;
        }

        let raw_name = entry.name().to_string();
        if raw_name.contains('\0') {
            return Err("压缩包包含非法空字节路径".into());
        }
        // Zip-slip guard: explicitly reject absolute paths, drive prefixes, and `..` segments
        let normalized_raw = raw_name.replace('\\', "/");
        if normalized_raw.starts_with('/')
            || (normalized_raw.len() >= 2
                && normalized_raw.as_bytes()[0].is_ascii_alphabetic()
                && normalized_raw.as_bytes()[1] == b':')
        {
            return Err(format!("压缩包包含越权绝对路径：{raw_name}"));
        }
        let segments: Vec<&str> = normalized_raw.split('/').collect();
        if segments.iter().any(|seg| *seg == ".." || seg.is_empty()) {
            if segments.contains(&"..") {
                return Err(format!("压缩包包含路径穿越条目：{raw_name}"));
            }
            continue;
        }
        if entry.enclosed_name().is_none() {
            return Err(format!("压缩包包含不安全路径条目：{raw_name}"));
        }

        if segments[0] == "__MACOSX"
            || segments
                .last()
                .map(|s| s.starts_with("._"))
                .unwrap_or(false)
        {
            continue;
        }

        if let Some((bid, is_direct, is_md)) = parse_batch_result_path(&normalized_raw) {
            if let Some(ref wanted) = pending_set {
                if !wanted.contains(&bid) {
                    continue;
                }
            }
            if is_direct {
                let target = if is_md { &mut direct_md } else { &mut direct_json };
                if target.contains_key(&bid) {
                    let ext = if is_md { "md" } else { "json" };
                    return Err(format!("压缩包中存在重复的 {bid}/result.{ext}"));
                }
                target.insert(bid, idx);
            } else {
                let target = if is_md { &mut nested_md } else { &mut nested_json };
                target.entry(bid).or_default().push(idx);
            }
            continue;
        }

        let base = segments.last().copied().unwrap_or("").to_ascii_lowercase();
        if base == "result.md"
            || base == "result.json"
            || (base.ends_with(".md")
                && !matches!(
                    base.as_str(),
                    "readme.md" | "skill.md" | "prompt.md" | "notes.md"
                ))
            || (base.ends_with(".json")
                && !matches!(
                    base.as_str(),
                    "manifest.json" | "schema.json" | "notes.json"
                ))
        {
            fallback_indices.push((base, idx));
        }
    }

    let mut chosen: BTreeMap<String, usize> = BTreeMap::new();
    // Priority: direct result.md > direct result.json > nested result.md > nested result.json
    for (bid, list) in nested_json {
        if direct_md.contains_key(&bid) || direct_json.contains_key(&bid) || nested_md.contains_key(&bid) {
            continue;
        }
        if list.len() > 1 {
            return Err(format!("压缩包中存在多个同名批次结果 {bid}/result.json"));
        }
        chosen.insert(bid, list[0]);
    }
    for (bid, list) in nested_md {
        if direct_md.contains_key(&bid) || direct_json.contains_key(&bid) {
            continue;
        }
        if list.len() > 1 {
            return Err(format!("压缩包中存在多个同名批次结果 {bid}/result.md"));
        }
        chosen.insert(bid, list[0]);
    }
    for (bid, idx) in direct_json {
        if !direct_md.contains_key(&bid) {
            chosen.insert(bid, idx);
        }
    }
    for (bid, idx) in direct_md {
        chosen.insert(bid, idx);
    }

    if chosen.is_empty() && pending_batch_ids.len() == 1 {
        let exact_md: Vec<usize> = fallback_indices
            .iter()
            .filter(|(name, _)| name == "result.md")
            .map(|(_, idx)| *idx)
            .collect();
        let exact_json: Vec<usize> = fallback_indices
            .iter()
            .filter(|(name, _)| name == "result.json")
            .map(|(_, idx)| *idx)
            .collect();
        if exact_md.len() > 1 {
            return Err(format!(
                "压缩包中存在多个 result.md，无法唯一对应 {}",
                pending_batch_ids[0]
            ));
        }
        if exact_md.len() == 1 {
            chosen.insert(pending_batch_ids[0].clone(), exact_md[0]);
        } else if exact_json.len() > 1 {
            return Err(format!(
                "压缩包中存在多个 result.json，无法唯一对应 {}",
                pending_batch_ids[0]
            ));
        } else if exact_json.len() == 1 {
            chosen.insert(pending_batch_ids[0].clone(), exact_json[0]);
        } else if fallback_indices.len() == 1 {
            chosen.insert(pending_batch_ids[0].clone(), fallback_indices[0].1);
        }
    }

    if chosen.is_empty() {
        return Err("压缩包内未找到任何有效的批次 result.md / result.json 文件".into());
    }

    let mut total_bytes = 0usize;
    let mut results: BTreeMap<String, String> = BTreeMap::new();

    for (batch_id, idx) in chosen {
        let entry = archive
            .by_index(idx)
            .map_err(|e| format!("读取批次 {batch_id} 结果失败: {e}"))?;
        if entry.size() as usize > MAX_RESULT_ENTRY_BYTES {
            return Err(format!("批次 {batch_id} 结果文件超过最大允许体积"));
        }
        let mut buf = Vec::new();
        let mut limited = entry.take(MAX_RESULT_ENTRY_BYTES as u64 + 1);
        limited
            .read_to_end(&mut buf)
            .map_err(|e| format!("解压批次 {batch_id} 结果失败: {e}"))?;
        if buf.len() > MAX_RESULT_ENTRY_BYTES {
            return Err(format!("批次 {batch_id} 结果文件解压体积超过安全上限"));
        }
        total_bytes = total_bytes.saturating_add(buf.len());
        if total_bytes > MAX_TOTAL_EXTRACTED_BYTES {
            return Err("结果压缩包累计解压体积超过安全上限".into());
        }
        let text = String::from_utf8(buf)
            .map_err(|_| format!("批次 {batch_id} 结果文件不是合法 UTF-8 编码"))?;
        results.insert(batch_id, text);
    }

    Ok(results)
}

#[derive(Debug, Clone, Copy)]
pub struct BatchImportOptions {
    /// Keep `task.status` as `"running"` while live background polling commits finished batches.
    pub keep_running_status: bool,
    /// Ignore invalid/half-written batch files instead of recording errors or failing the task.
    pub ignore_invalid_batches: bool,
    /// Rewrite normalized `result.json` back into workspace and refresh workspace manifest/notes.
    pub sync_workspace_files: bool,
    /// Allow re-importing a batch already marked `"ready"` when explicitly present in `batch_map`
    /// (used at session end if the AI revised `result.md` after an earlier live-poll import).
    pub overwrite_ready_batches: bool,
}

impl BatchImportOptions {
    pub const fn final_import() -> Self {
        Self {
            keep_running_status: false,
            ignore_invalid_batches: false,
            sync_workspace_files: true,
            overwrite_ready_batches: false,
        }
    }

    pub const fn window_finalize_import() -> Self {
        Self {
            keep_running_status: true,
            ignore_invalid_batches: false,
            sync_workspace_files: true,
            overwrite_ready_batches: true,
        }
    }

    pub const fn live_incremental() -> Self {
        Self {
            keep_running_status: true,
            ignore_invalid_batches: true,
            sync_workspace_files: false,
            overwrite_ready_batches: false,
        }
    }

    pub const fn recovery_import() -> Self {
        Self {
            keep_running_status: false,
            ignore_invalid_batches: true,
            sync_workspace_files: false,
            overwrite_ready_batches: false,
        }
    }
}

/// Validates and imports a map of `batch_id -> raw_json` for a given task into SQLite,
/// committing completed chapters atomically into `summary_items` and `summary_items_fts`.
pub fn import_batch_map_into_db(
    conn: &mut Connection,
    data_dir: &Path,
    book_id: &str,
    task_id: &str,
    batch_map: &BTreeMap<String, String>,
) -> Result<ImportSummaryReport, String> {
    import_batch_map_into_db_with_options(
        conn,
        data_dir,
        book_id,
        task_id,
        batch_map,
        BatchImportOptions::final_import(),
    )
}

/// Validates and imports a map of `batch_id -> raw_json` with configurable status/error/workspace
/// persistence semantics (used by live incremental polling, crash/stop recovery, and final import).
pub fn import_batch_map_into_db_with_options(
    conn: &mut Connection,
    data_dir: &Path,
    book_id: &str,
    task_id: &str,
    batch_map: &BTreeMap<String, String>,
    options: BatchImportOptions,
) -> Result<ImportSummaryReport, String> {
    validate_task_id(task_id)?;
    let mut task = load_summary_task(conn, task_id)?
        .ok_or_else(|| format!("未找到总结任务：{task_id}"))?;
    if task.book_id != book_id {
        return Err("任务与当前书籍不匹配".into());
    }
    if task.status == "outdated" {
        return Err("该总结任务已过期，请重新生成".into());
    }

    let _ = ensure_book_figures_indexed(conn, data_dir, book_id);
    let all_sources = load_source_blocks_for_chapters(conn, book_id, &task.chapter_ids)?;
    let all_figures = load_book_figures(conn, book_id, None).unwrap_or_default();
    let mut imported_batch_ids: Vec<String> = Vec::new();
    let mut errors: Vec<BatchImportError> = Vec::new();

    // Preserve previous batch diagnostics for still-pending batches
    let mut diagnostics: BTreeMap<String, String> = BTreeMap::new();
    if let Some(ref prev_err) = task.error {
        for line in prev_err.lines() {
            if let Some((bid, msg)) = line.split_once(": ") {
                if task
                    .batches
                    .iter()
                    .any(|b| b.id == bid && b.status != "ready")
                {
                    diagnostics.insert(bid.to_string(), msg.to_string());
                }
            }
        }
    }

    let batch_count = task.batches.len();
    for i in 0..batch_count {
        let batch_id = task.batches[i].id.clone();
        let Some(raw_json) = batch_map
            .get(&batch_id)
            .or_else(|| batch_map.get(&batch_id.to_ascii_lowercase()))
        else {
            continue;
        };

        let is_ready = task.batches[i].status == "ready";
        if is_ready {
            if !options.overwrite_ready_batches {
                continue;
            }
            let deps_ready = task.batches[i].input_batch_ids.iter().all(|req_id| {
                task.batches
                    .iter()
                    .find(|b| b.id == *req_id)
                    .map(|b| b.status == "ready")
                    .unwrap_or(false)
            });
            if !deps_ready {
                continue;
            }
        } else if !batch_is_executable(&task, &task.batches[i]) {
            continue;
        }

        let (batch_sources, _notes) = match batch_input_data(&task, &task.batches[i], &all_sources)
        {
            Ok(data) => data,
            Err(err) => {
                if !options.ignore_invalid_batches {
                    errors.push(BatchImportError {
                        batch_id: batch_id.clone(),
                        error: err.clone(),
                    });
                    diagnostics.insert(batch_id, err);
                }
                continue;
            }
        };

        let batch_figures =
            select_figures_for_batch(&task.batches[i], &batch_sources, &all_sources, &all_figures);
        let validation =
            validate_summary_batch_output_with_figures(raw_json, &batch_sources, &batch_figures);
        if !validation.ok {
            if !options.ignore_invalid_batches {
                let err_msg = validation
                    .error
                    .unwrap_or_else(|| "总结结果未通过严格校验".into());
                errors.push(BatchImportError {
                    batch_id: batch_id.clone(),
                    error: err_msg.clone(),
                });
                diagnostics.insert(batch_id, err_msg);
            }
            continue;
        }

        let chapter_id = task.batches[i].chapter_id.clone();
        let normalized_items = prefix_batch_items(&chapter_id, &batch_id, validation.items);

        // Write normalized result.json back into workspace when safe (skip during live AI turn)
        if options.sync_workspace_files {
            if let Some(ref ws_str) = task.workspace_path {
                let ws_path = Path::new(ws_str);
                if let Ok(real_ws) = validate_manual_task_workspace(ws_path) {
                    let target_result = real_ws.join(&batch_id).join("result.json");
                    if let Ok(pretty) =
                        serde_json::to_string_pretty(&json!({ "items": normalized_items }))
                    {
                        let _ = atomic_write_str(&target_result, &pretty);
                    }
                }
            }
        }

        task.batches[i].items = normalized_items;
        task.batches[i].status = "ready".into();
        diagnostics.remove(&batch_id);
        imported_batch_ids.push(batch_id);

        // If this was the final batch for `chapter_id` and all batches for `chapter_id` are ready,
        // atomically commit into SQLite `summary_items` + `summary_items_fts`.
        let chapter_all_ready = task
            .batches
            .iter()
            .filter(|b| b.chapter_id == chapter_id)
            .all(|b| b.status == "ready");
        let is_last_for_chapter = task
            .batches
            .iter()
            .rposition(|b| b.chapter_id == chapter_id)
            == Some(i);
        if chapter_all_ready && is_last_for_chapter {
            commit_chapter_summary_items(
                conn,
                book_id,
                &chapter_id,
                task_id,
                &task.batches[i].items,
            )?;
        }
    }

    let remaining_batches = task.batches.iter().filter(|b| b.status != "ready").count();

    if options.keep_running_status {
        if imported_batch_ids.is_empty() && errors.is_empty() {
            return Ok(ImportSummaryReport {
                task_id: task.id,
                imported_batch_ids,
                remaining_batches,
                errors,
            });
        }
        task.status = "running".into();
        task.updated_at = chrono::Utc::now().to_rfc3339();
        upsert_summary_task(conn, &task)?;
        return Ok(ImportSummaryReport {
            task_id: task.id,
            imported_batch_ids,
            remaining_batches,
            errors,
        });
    }

    let has_any_ready = task.batches.iter().any(|b| b.status == "ready");
    task.error = if diagnostics.is_empty() {
        None
    } else {
        Some(
            diagnostics
                .iter()
                .map(|(bid, err)| format!("{bid}: {err}"))
                .collect::<Vec<_>>()
                .join("\n"),
        )
    };
    task.status = if remaining_batches == 0 {
        "ready".into()
    } else if !errors.is_empty() && imported_batch_ids.is_empty() && !has_any_ready {
        "failed".into()
    } else {
        "pending".into()
    };
    task.updated_at = chrono::Utc::now().to_rfc3339();
    upsert_summary_task(conn, &task)?;

    // Refresh workspace files so newly unlocked `chapterMerge` batches have notes.json ready
    if options.sync_workspace_files
        && (!imported_batch_ids.is_empty() || !errors.is_empty())
        && remaining_batches > 0
    {
        if let Ok(seed) = load_book_summary_seed(conn, book_id, &task.chapter_ids) {
            let (skill_content, _) = load_atomic_notes_skill();
            let epub_abs = resolve_safe_subpath(data_dir, &seed.epub_path).ok();
            let _ = write_task_workspace_with_figures(
                data_dir,
                &task,
                &seed.book_title,
                &seed.chapter_titles,
                &seed.source_blocks,
                &seed.figures,
                epub_abs.as_deref(),
                &skill_content,
            );
        }
    }

    Ok(ImportSummaryReport {
        task_id: task.id,
        imported_batch_ids,
        remaining_batches,
        errors,
    })
}

/// Salvages any valid `batch_N/result.json` files already written in a task's workspace
/// (used on app startup recovery, cancellation, error fallback, and before resuming a task).
pub fn recover_workspace_results_for_task(
    conn: &mut Connection,
    data_dir: &Path,
    task: &SummaryTask,
) -> Result<ImportSummaryReport, String> {
    let remaining_now = task.batches.iter().filter(|b| b.status != "ready").count();
    let Some(ref ws_str) = task.workspace_path else {
        return Ok(ImportSummaryReport {
            task_id: task.id.clone(),
            imported_batch_ids: Vec::new(),
            remaining_batches: remaining_now,
            errors: Vec::new(),
        });
    };
    let ws_path = Path::new(ws_str);
    let Ok(batch_map) = scan_workspace_batch_results(ws_path, task) else {
        return Ok(ImportSummaryReport {
            task_id: task.id.clone(),
            imported_batch_ids: Vec::new(),
            remaining_batches: remaining_now,
            errors: Vec::new(),
        });
    };
    if batch_map.is_empty() {
        return Ok(ImportSummaryReport {
            task_id: task.id.clone(),
            imported_batch_ids: Vec::new(),
            remaining_batches: remaining_now,
            errors: Vec::new(),
        });
    }
    import_batch_map_into_db_with_options(
        conn,
        data_dir,
        &task.book_id,
        &task.id,
        &batch_map,
        BatchImportOptions::recovery_import(),
    )
}

/// Imports a result ZIP file on disk into SQLite for the specified book & task.
pub fn import_web_zip_file(
    conn: &mut Connection,
    data_dir: &Path,
    book_id: &str,
    task_id: &str,
    zip_path: &Path,
) -> Result<ImportSummaryReport, String> {
    if !zip_path.is_file() {
        return Err(format!("未找到结果 ZIP 文件：{}", zip_path.display()));
    }
    let meta = std::fs::metadata(zip_path).map_err(|e| format!("读取 ZIP 文件属性失败: {e}"))?;
    if meta.len() as usize > MAX_RESULT_ZIP_BYTES {
        return Err("结果 ZIP 文件体积超过最大限制（50MB）".into());
    }

    let task = load_summary_task(conn, task_id)?
        .ok_or_else(|| format!("未找到总结任务：{task_id}"))?;
    if task.book_id != book_id {
        return Err("任务与当前书籍不匹配".into());
    }
    let pending_batch_ids: Vec<String> = task
        .batches
        .iter()
        .filter(|b| batch_is_executable(&task, b))
        .map(|b| b.id.clone())
        .collect();

    let bytes = std::fs::read(zip_path).map_err(|e| format!("读取结果 ZIP 文件失败: {e}"))?;
    let batch_map = extract_batch_results_from_zip_bytes(&bytes, &pending_batch_ids)?;
    import_batch_map_into_db(conn, data_dir, book_id, task_id, &batch_map)
}

/// Resolves the preferred result file in a batch directory (`result.md` first, legacy `result.json` fallback).
pub fn resolve_batch_result_file(batch_dir: &Path) -> Option<PathBuf> {
    for name in ["result.md", "result.json"] {
        let path = batch_dir.join(name);
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            if meta.file_type().is_file()
                && !meta.file_type().is_symlink()
                && (meta.len() as usize) <= MAX_RESULT_ENTRY_BYTES
            {
                return Some(path);
            }
        }
    }
    None
}

/// Scans `batch_N/result.md` (with legacy `batch_N/result.json` fallback) inside a validated
/// task workspace directory for executable batches.
pub fn scan_workspace_batch_results(
    workspace_path: &Path,
    task: &SummaryTask,
) -> Result<BTreeMap<String, String>, String> {
    let real_ws = validate_manual_task_workspace(workspace_path)?;
    let mut results = BTreeMap::new();

    for batch in &task.batches {
        if !batch_is_executable(task, batch) {
            continue;
        }
        validate_batch_id(&batch.id)?;
        let Some(result_path) = resolve_batch_result_file(&real_ws.join(&batch.id)) else {
            continue;
        };
        if let Ok(content) = std::fs::read_to_string(&result_path) {
            results.insert(batch.id.clone(), content);
        }
    }

    Ok(results)
}
