import { describe, expect, it } from "vite-plus/test";

import {
  clubHubMessagePreviewText as previewText,
  clubHubPreviewLabels,
} from "./clubHubMessagePreview.ts";

const labels = clubHubPreviewLabels();
const clubHubMessagePreviewText = (message: Parameters<typeof previewText>[0]) =>
  previewText(message, labels);

const image = { id: "a1", name: "photo.png", mimeType: "image/png", sizeBytes: 10 };
const file = { id: "a2", name: "方案.pdf", mimeType: "application/pdf", sizeBytes: 20 };

describe("clubHubMessagePreviewText", () => {
  it("extracts text, falls back to attachment tags when empty, and never leaks raw structured JSON", () => {
    expect(clubHubMessagePreviewText({ body: "你好" })).toBe("你好");
    expect(clubHubMessagePreviewText({ body: { text: "收到", taskNumber: 3 } })).toBe("收到");
    expect(clubHubMessagePreviewText({ body: "看看这个", attachments: [image] })).toBe("看看这个");
    expect(clubHubMessagePreviewText({ body: "", attachments: [image] })).toBe("[Image]");
    expect(clubHubMessagePreviewText({ body: { text: " " }, attachments: [file] })).toBe(
      "[Attachment] 方案.pdf",
    );
    expect(clubHubMessagePreviewText({ body: "", attachments: [image, file] })).toBe(
      "[Image] [Attachment] 方案.pdf",
    );
    expect(clubHubMessagePreviewText({ body: { kind: "task_card", seq: 4 } })).toBe("");
    expect(clubHubMessagePreviewText({ body: null })).toBe("");
  });
});
