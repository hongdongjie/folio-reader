import type { SummaryCitation } from "./domain";

export interface RawSummaryItemCandidate {
  id: string;
  title: string;
  body: string;
  level: 5 | 6;
  topicLabel: string;
  parentItemId: string | null;
  sourceIds: string[];
  relatedItemIds: string[];
  citations: SummaryCitation[];
}

export interface SummaryValidationResult {
  ok: boolean;
  items: RawSummaryItemCandidate[];
  error?: string;
}

const REQUIRED_FIELDS = [
  "id",
  "title",
  "body",
  "level",
  "topicLabel",
  "parentItemId",
  "sourceIds",
  "relatedItemIds",
  "citations",
] as const;

/**
 * Validates summary output JSON strictly against Folio/Koodo citation contract:
 * - top-level object with exact key `items`
 * - non-empty `sourceIds` and `citations` on every card
 * - every `citation.after` uniquely matches a position in `body` with no duplicate end offsets
 * - every cited sourceId exists in the chapter's known `sourceIds`
 */
export function validateSummaryPayload(
  rawJson: string,
  knownSourceIds: ReadonlySet<string>,
): SummaryValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, items: [], error: "结果不是合法 JSON 对象" };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    !Array.isArray((parsed as { items?: unknown }).items)
  ) {
    return { ok: false, items: [], error: "顶层必须且仅包含 items 数组" };
  }

  const rawItems = (parsed as { items: unknown[] }).items;
  const seenIds = new Set<string>();
  const validated: RawSummaryItemCandidate[] = [];

  for (let i = 0; i < rawItems.length; i++) {
    const entry = rawItems[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, items: [], error: `第 ${i + 1} 条卡片不是对象` };
    }
    const obj = entry as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (const f of REQUIRED_FIELDS) {
      if (!(f in obj)) return { ok: false, items: [], error: `卡片 #${i + 1} 缺少字段 ${f}` };
    }
    for (const k of keys) {
      if (!(REQUIRED_FIELDS as readonly string[]).includes(k)) {
        return { ok: false, items: [], error: `卡片 #${i + 1} 包含未知字段 ${k}` };
      }
    }

    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    const body = typeof obj.body === "string" ? obj.body.trim() : "";
    const topicLabel = typeof obj.topicLabel === "string" ? obj.topicLabel.trim() : "";
    if (!id || !title || !body || !topicLabel) {
      return { ok: false, items: [], error: `卡片 #${i + 1} 的 id/title/body/topicLabel 不能为空` };
    }
    if (seenIds.has(id)) {
      return { ok: false, items: [], error: `存在重复卡片 id：${id}` };
    }
    seenIds.add(id);

    if (obj.level !== 5 && obj.level !== 6) {
      return { ok: false, items: [], error: `卡片 ${id} 的 level 必须为 5 或 6` };
    }

    const parentItemId =
      obj.parentItemId === null
        ? null
        : typeof obj.parentItemId === "string"
          ? obj.parentItemId.trim() || null
          : undefined;
    if (parentItemId === undefined) {
      return { ok: false, items: [], error: `卡片 ${id} 的 parentItemId 无效` };
    }

    if (!Array.isArray(obj.relatedItemIds) || obj.relatedItemIds.some((x) => typeof x !== "string")) {
      return { ok: false, items: [], error: `卡片 ${id} 的 relatedItemIds 必须为字符串数组` };
    }

    if (!Array.isArray(obj.sourceIds) || obj.sourceIds.length === 0) {
      return { ok: false, items: [], error: `卡片 ${id} 的 sourceIds 不能为空` };
    }
    const sourceIds: string[] = [];
    for (const rawSid of obj.sourceIds) {
      if (typeof rawSid !== "string" || !knownSourceIds.has(rawSid.trim())) {
        return { ok: false, items: [], error: `卡片 ${id} 包含未知 sourceId：${String(rawSid)}` };
      }
      const sid = rawSid.trim();
      if (!sourceIds.includes(sid)) sourceIds.push(sid);
    }

    if (!Array.isArray(obj.citations) || obj.citations.length === 0) {
      return { ok: false, items: [], error: `卡片 ${id} 的 citations 不能为空` };
    }
    const seenEnds = new Set<number>();
    const citations: SummaryCitation[] = [];
    for (let c = 0; c < obj.citations.length; c++) {
      const cit = obj.citations[c] as Record<string, unknown>;
      if (
        !cit ||
        typeof cit !== "object" ||
        typeof cit.after !== "string" ||
        !cit.after.trim() ||
        !Array.isArray(cit.sourceIds) ||
        cit.sourceIds.length === 0
      ) {
        return { ok: false, items: [], error: `卡片 ${id} 的 citations[${c}] 格式无效` };
      }
      const start = body.indexOf(cit.after);
      if (start < 0 || body.indexOf(cit.after, start + 1) >= 0) {
        return { ok: false, items: [], error: `卡片 ${id} 的 citations[${c}].after 未唯一命中正文` };
      }
      const end = start + cit.after.length;
      if (seenEnds.has(end)) {
        return { ok: false, items: [], error: `卡片 ${id} 的 citations[${c}] 锚点位置重复` };
      }
      seenEnds.add(end);

      const citSids: string[] = [];
      for (const sid of cit.sourceIds) {
        if (typeof sid !== "string" || !sourceIds.includes(sid.trim())) {
          return { ok: false, items: [], error: `卡片 ${id} 的 citations[${c}] 引用了卡片外的 sourceId` };
        }
        const trimmed = sid.trim();
        if (!citSids.includes(trimmed)) citSids.push(trimmed);
      }
      citations.push({ after: cit.after, sourceIds: citSids });
    }

    validated.push({
      id,
      title,
      body,
      level: obj.level,
      topicLabel,
      parentItemId,
      sourceIds,
      relatedItemIds: obj.relatedItemIds as string[],
      citations,
    });
  }

  return { ok: true, items: validated };
}
