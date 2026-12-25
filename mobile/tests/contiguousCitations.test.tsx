import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MobileSnapshotSource } from "../shared/contracts";
import {
  buildMobileSourceOrderMap,
  centerHighlightedSpanInMobileScrollContainer,
  splitMobileHighlightRuns,
} from "../web/src/components/citationPeek";
import {
  buildCitationAnchoredText,
  groupContiguousMobileSourceIds,
  MarkdownWithCitations,
} from "../web/src/components/MarkdownCitations";
import { selectSurroundingSources } from "../web/src/core";

function makeMobileSource(
  id: string,
  blockIndex: number,
  sentenceIndex: number,
  textQuote: string,
  chapterIndex = 0,
  spineHref = "ch1.xhtml",
): MobileSnapshotSource {
  return {
    id,
    bookHash: "h1",
    spineHref,
    chapterIndex,
    chapterTitle: "第一章",
    logicalChapterTitle: "第一章",
    blockIndex,
    sentenceIndex,
    occurrence: 0,
    xpath: `/html[1]/body[1]/p[${blockIndex + 1}]`,
    textQuote,
  };
}

describe("mobile contiguous citation merging and multi-block highlight spans", () => {
  it("merges contiguous same-paragraph and cross-paragraph mobile citations into a single link", () => {
    const sources: MobileSnapshotSource[] = [
      makeMobileSource("m0", 0, 0, "首句。"),
      makeMobileSource("m1", 1, 0, "段二句一。"),
      makeMobileSource("m2", 1, 1, "段二句二。"),
      // Intentional blockIndex gap (block 2 skipped)
      makeMobileSource("m3", 3, 0, "段三句一。"),
      makeMobileSource("m4", 3, 1, "段三句二。"),
      makeMobileSource("m5", 4, 0, "段四句一。"),
      makeMobileSource("m_ch2", 0, 0, "第二章。 ", 1, "ch2.xhtml"),
    ];

    const orderMap = buildMobileSourceOrderMap(sources);
    expect(groupContiguousMobileSourceIds(["m4", "m1", "m2", "m3", "m_ch2"], orderMap)).toEqual([
      ["m1", "m2", "m3", "m4"],
      ["m_ch2"],
    ]);

    const res = buildCitationAnchoredText(
      "整段总结来自连续四句。",
      [{ after: "来自连续四句。", sourceIds: ["m1", "m2", "m3", "m4"] }],
      orderMap,
    );
    expect(res.anchors).toHaveLength(1);
    expect(res.anchors[0].badges).toEqual([
      { num: 1, sourceId: "m1", sourceIds: ["m1", "m2", "m3", "m4"] },
    ]);

    const html = renderToStaticMarkup(
      <MarkdownWithCitations
        body="整段总结来自连续四句。"
        citations={[{ after: "来自连续四句。", sourceIds: ["m1", "m2", "m3", "m4"] }]}
        sourceOrder={orderMap}
        onCiteClick={() => {}}
      />,
    );
    expect(html).toContain('data-source-id="m1"');
    expect(html).toContain('data-source-ids="m1,m2,m3,m4"');
    expect(html.match(/class="m-cite-btn/g)).toHaveLength(1);
  });

  it("groups consecutive mobile highlight blocks, expands span window, and centers span scroll", () => {
    const chapterSources: MobileSnapshotSource[] = Array.from({ length: 20 }, (_, i) =>
      makeMobileSource(`ms_${i}`, Math.floor(i / 2), i % 2, `第 ${i} 句。`),
    );

    const window = selectSurroundingSources(chapterSources, 4, 2, 13);
    const ids = window.map((s) => s.id);
    for (let i = 4; i <= 13; i += 1) {
      expect(ids).toContain(`ms_${i}`);
    }
    expect(ids).toContain("ms_2");
    expect(ids).toContain("ms_15");

    const runs = splitMobileHighlightRuns(
      chapterSources.slice(0, 4),
      new Set(["ms_1", "ms_2"]),
    );
    expect(runs.map((r) => [r.highlighted, r.blocks.map((b) => b.id)])).toEqual([
      [false, ["ms_0"]],
      [true, ["ms_1", "ms_2"]],
      [false, ["ms_3"]],
    ]);

    const container = {
      scrollTop: 50,
      clientHeight: 400,
      scrollHeight: 1500,
      getBoundingClientRect: () => ({ top: 20 }),
    } as unknown as HTMLElement;
    const first = { getBoundingClientRect: () => ({ top: 320, bottom: 380 }) } as unknown as HTMLElement;
    const last = { getBoundingClientRect: () => ({ top: 400, bottom: 460 }) } as unknown as HTMLElement;
    centerHighlightedSpanInMobileScrollContainer(container, [first, last]);
    // spanOffsetTop = (320 - 20) + 50 = 350, spanHeight = 140 <= 312 -> 350 - (400 - 140)/2 = 220
    expect(container.scrollTop).toBe(220);
  });
});
