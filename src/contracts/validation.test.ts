import { describe, expect, it } from "vitest";
import { validateSummaryPayload } from "./validation";

describe("validateSummaryPayload", () => {
  const known = new Set(["src_a1b2c3d4_0_1_0_0123456789", "src_a1b2c3d4_0_2_0_abcdef0123"]);

  it("accepts a valid card payload with unique inline citations", () => {
    const raw = JSON.stringify({
      items: [
        {
          id: "card_1",
          title: "去杠杆需要通缩与通胀平衡",
          body: "利率触及零下限时常规降息失效。需要结合货币化对冲通缩。",
          level: 5,
          topicLabel: "宏观机制",
          parentItemId: null,
          sourceIds: ["src_a1b2c3d4_0_1_0_0123456789", "src_a1b2c3d4_0_2_0_abcdef0123"],
          relatedItemIds: [],
          citations: [
            { after: "常规降息失效。", sourceIds: ["src_a1b2c3d4_0_1_0_0123456789"] },
            { after: "货币化对冲通缩。", sourceIds: ["src_a1b2c3d4_0_2_0_abcdef0123"] },
          ],
        },
      ],
    });
    const res = validateSummaryPayload(raw, known);
    expect(res.ok).toBe(true);
    expect(res.items).toHaveLength(1);
  });

  it("rejects cards missing citations or containing unknown sourceIds", () => {
    const raw = JSON.stringify({
      items: [
        {
          id: "card_bad",
          title: "测试",
          body: "正文。",
          level: 5,
          topicLabel: "主题",
          parentItemId: null,
          sourceIds: ["src_unknown"],
          relatedItemIds: [],
          citations: [{ after: "正文。", sourceIds: ["src_unknown"] }],
        },
      ],
    });
    const res = validateSummaryPayload(raw, known);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("未知 sourceId");
  });
});
