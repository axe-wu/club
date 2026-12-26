import {
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clubHubAttachmentLimitMessage,
  isClubHubImageAttachment,
  isClubHubVideoAttachment,
  partitionClubHubAttachments,
  splitClubHubLiveHtml,
} from "./clubHubAttachments.ts";

describe("clubHubAttachments", () => {
  it("classifies raster images, videos, and files (keeping SVG/audio as files) and partitions preserving order", () => {
    expect(isClubHubImageAttachment({ name: "photo.png", mimeType: "image/png" })).toBe(true);
    expect(
      isClubHubImageAttachment({ name: "photo.jpg", mimeType: "image/jpeg; charset=binary" }),
    ).toBe(true);
    expect(isClubHubImageAttachment({ name: "anim.webp", mimeType: "image/webp" })).toBe(true);
    expect(isClubHubImageAttachment({ name: "loop.gif", mimeType: "image/gif" })).toBe(true);
    expect(isClubHubImageAttachment({ name: "live.heic", mimeType: "image/heic" })).toBe(true);
    expect(
      isClubHubImageAttachment({ name: "pasted.png", mimeType: "application/octet-stream" }),
    ).toBe(true);
    expect(isClubHubImageAttachment({ name: "vector.svg", mimeType: "image/svg+xml" })).toBe(false);
    expect(isClubHubImageAttachment({ name: "spec.pdf", mimeType: "application/pdf" })).toBe(false);
    expect(isClubHubImageAttachment({ name: "notes.txt", mimeType: "text/plain" })).toBe(false);

    expect(isClubHubVideoAttachment({ name: "clip.mp4", mimeType: "video/mp4" })).toBe(true);
    expect(
      isClubHubVideoAttachment({ name: "clip.MOV", mimeType: "application/octet-stream" }),
    ).toBe(true);
    expect(isClubHubVideoAttachment({ name: "screen.webm", mimeType: "" })).toBe(true);
    expect(isClubHubVideoAttachment({ name: "voice.webm", mimeType: "audio/webm" })).toBe(false);
    expect(isClubHubVideoAttachment({ name: "photo.png", mimeType: "image/png" })).toBe(false);
    expect(isClubHubVideoAttachment({ name: "notes.md", mimeType: "text/markdown" })).toBe(false);

    const a = { id: "1", name: "a.png", mimeType: "image/png", sizeBytes: 10 };
    const b = { id: "2", name: "b.pdf", mimeType: "application/pdf", sizeBytes: 20 };
    const c = { id: "3", name: "c.heic", mimeType: "image/heic", sizeBytes: 30 };
    const d = { id: "4", name: "icon.svg", mimeType: "image/svg+xml", sizeBytes: 40 };
    const e = { id: "5", name: "demo.mp4", mimeType: "video/mp4", sizeBytes: 50 };
    const f = { id: "6", name: "rec.mov", mimeType: "application/octet-stream", sizeBytes: 60 };
    expect(partitionClubHubAttachments([e, a, b, c, d, f])).toEqual({
      images: [a, c],
      videos: [e, f],
      files: [b, d],
    });
  });

  it("validates count, empty files, per-file size, and total size limits", () => {
    expect(clubHubAttachmentLimitMessage([{ sizeBytes: 100 }])).toBeNull();
    expect(clubHubAttachmentLimitMessage([{ sizeBytes: 15 * 1024 * 1024 }])).toBeNull();
    expect(
      clubHubAttachmentLimitMessage(
        Array.from({ length: HUB_MESSAGE_MAX_ATTACHMENTS }, () => ({ sizeBytes: 1024 })),
      ),
    ).toBeNull();
    expect(clubHubAttachmentLimitMessage([{ sizeBytes: 0 }])).not.toBeNull();
    expect(
      clubHubAttachmentLimitMessage([{ sizeBytes: HUB_MESSAGE_MAX_ATTACHMENT_BYTES + 1 }]),
    ).not.toBeNull();
    expect(
      clubHubAttachmentLimitMessage(
        Array.from({ length: HUB_MESSAGE_MAX_ATTACHMENTS + 1 }, () => ({ sizeBytes: 10 })),
      ),
    ).not.toBeNull();
    const halfTotal = HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES / 2;
    expect(
      clubHubAttachmentLimitMessage([{ sizeBytes: halfTotal }, { sizeBytes: halfTotal }]),
    ).toBeNull();
    expect(
      clubHubAttachmentLimitMessage([{ sizeBytes: halfTotal }, { sizeBytes: halfTotal + 1 }]),
    ).not.toBeNull();
  });
});

describe("splitClubHubLiveHtml", () => {
  it("opens live pages while grant holds, falls back to screenshot on expiry, and rejects paths outside /api/assets/", () => {
    const screenshot = {
      id: "a1",
      name: "Demo.png",
      mimeType: "image/png",
      sizeBytes: 10,
    } as never;
    const other = { id: "a2", name: "notes.png", mimeType: "image/png", sizeBytes: 10 } as never;
    const body = {
      text: "done",
      htmlRenders: [
        {
          title: "Demo",
          nodeId: "node-1",
          assetPath: "/api/assets/tok.sig/Demo.html",
          expiresAt: 2_000,
          screenshotName: "Demo.png",
        },
      ],
    };

    const live = splitClubHubLiveHtml({
      body,
      attachments: [screenshot, other],
      hubUrl: "https://hub.example/club/",
      now: 1_000,
    });
    expect(live.live).toEqual([
      {
        title: "Demo",
        url: "https://hub.example/club/api/hub/relay/node-1/api/assets/tok.sig/Demo.html",
        screenshot,
      },
    ]);
    expect(live.attachments).toEqual([other]);

    const expired = splitClubHubLiveHtml({
      body,
      attachments: [screenshot],
      hubUrl: "https://hub.example",
      now: 3_000,
    });
    expect(expired.live).toEqual([]);
    expect(expired.attachments).toEqual([screenshot]);

    const outside = splitClubHubLiveHtml({
      body: { htmlRenders: [{ ...body.htmlRenders[0], assetPath: "/api/orchestration/run" }] },
      attachments: [screenshot],
      hubUrl: "https://hub.example",
      now: 1_000,
    });
    expect(outside.live).toEqual([]);
  });
});
