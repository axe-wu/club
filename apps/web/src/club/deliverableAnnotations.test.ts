import { describe, expect, it } from "vite-plus/test";

import { deliverableAnnotationPage, deliverableAnnotationPayload } from "./deliverableAnnotations";

describe("deliverable annotations", () => {
  it("resolves absolute workspace paths and converts region notes onto the preview annotation payload", () => {
    expect(
      deliverableAnnotationPage({
        cwd: "/work/task/",
        relativePath: "deck/index.html",
        name: "index.html",
      }),
    ).toEqual({ url: "/work/task/deck/index.html", title: "index.html" });
    expect(deliverableAnnotationPage({ cwd: null, name: "封面图.png" })).toEqual({
      url: "封面图.png",
      title: "封面图.png",
    });

    const payload = deliverableAnnotationPayload(
      { url: "/work/deck/index.html", title: "index.html" },
      {
        id: "note-1",
        comment: "柱状图换成横向对比",
        screenshot: null,
        target: {
          kind: "region",
          rect: { x: 10.4, y: 60.6, width: 390, height: 240 },
          elements: [
            {
              tagName: "div",
              selector: "div.chart",
              text: "柱状图",
              html: '<div class="chart">柱状图</div>',
              rect: { x: 20, y: 85, width: 560, height: 200 },
            },
          ],
        },
      },
      "2026-12-09T00:00:00.000Z",
    );
    expect(payload).toMatchObject({
      id: "note-1",
      pageUrl: "/work/deck/index.html",
      comment: "柱状图换成横向对比",
      regions: [{ id: "note-1:region", rect: { x: 10, y: 61, width: 390, height: 240 } }],
      strokes: [],
      styleChanges: [],
    });
    expect(payload.elements[0]?.element).toMatchObject({
      tagName: "div",
      selector: "div.chart",
      htmlPreview: '<div class="chart">柱状图</div>',
      pageUrl: "/work/deck/index.html",
    });
  });
});
