import { describe, expect, it } from "vite-plus/test";

import {
  DELIVERABLE_ANNOTATION_SCRIPT_BODY,
  deliverableAnnotationStartMessage,
  readDeliverableAnnotationTarget,
} from "./deliverableAnnotation.ts";
import { FILE_PREVIEW_SCROLL_SCRIPT, injectHtmlRenderBootstrap } from "./htmlRender.ts";

const target = (params: unknown) => ({
  jsonrpc: "2.0",
  method: "t3/notifications/deliverable-annotation-target",
  params,
});

describe("deliverable annotation bridge", () => {
  it("ships a parseable script that cannot close its own script element", () => {
    expect(() => new Function(DELIVERABLE_ANNOTATION_SCRIPT_BODY)).not.toThrow();
    expect(DELIVERABLE_ANNOTATION_SCRIPT_BODY).not.toMatch(/<\/script/i);
    expect(FILE_PREVIEW_SCROLL_SCRIPT).toContain(DELIVERABLE_ANNOTATION_SCRIPT_BODY);
    expect(injectHtmlRenderBootstrap("<p>hi</p>")).toContain(DELIVERABLE_ANNOTATION_SCRIPT_BODY);
  });

  it("reads a picked element and clips what the page sends", () => {
    const parsed = readDeliverableAnnotationTarget(
      target({
        kind: "element",
        rect: { x: 1, y: 2, width: 3, height: 4 },
        elements: [
          {
            tagName: "h1",
            selector: "h1#t",
            text: "x".repeat(900),
            html: "<h1>",
            rect: { x: 1, y: 2, width: 3, height: 4 },
          },
          {
            tagName: "",
            selector: "",
            text: "",
            html: "",
            rect: { x: 0, y: 0, width: 1, height: 1 },
          },
        ],
      }),
    );
    expect(parsed?.kind).toBe("element");
    expect(parsed?.elements).toHaveLength(1);
    expect(parsed?.elements[0]?.text).toHaveLength(400);
  });

  it("ignores other messages and malformed targets", () => {
    expect(readDeliverableAnnotationTarget(deliverableAnnotationStartMessage())).toBeUndefined();
    expect(
      readDeliverableAnnotationTarget(
        target({ kind: "stroke", rect: { x: 0, y: 0, width: 1, height: 1 } }),
      ),
    ).toBeUndefined();
    expect(
      readDeliverableAnnotationTarget(
        target({ kind: "region", rect: { x: "0", y: 0, width: 1, height: 1 } }),
      ),
    ).toBeUndefined();
    expect(readDeliverableAnnotationTarget(null)).toBeUndefined();
  });
});
