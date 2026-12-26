import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { toastAdd, addImage, syncPersistedAttachments, captureViewportRectDataUrl, bridgeState } =
  vi.hoisted(() => ({
    toastAdd: vi.fn(),
    addImage: vi.fn(() => true),
    syncPersistedAttachments: vi.fn(async () => undefined),
    captureViewportRectDataUrl: vi.fn(),
    bridgeState: {
      current: null as null | {
        captureScreenshotDataUrl: ReturnType<typeof vi.fn>;
        captureViewportRectDataUrl: ReturnType<typeof vi.fn>;
      },
    },
  }));

vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: toastAdd },
}));

vi.mock("~/composerDraftStore", () => ({
  useComposerDraftStore: {
    getState: () => ({
      addImage,
      getComposerDraft: () => ({ persistedAttachments: [] }),
      syncPersistedAttachments,
    }),
  },
}));

vi.mock("~/lib/desktopSnapShot", () => ({
  dispatchSnapShotComposerFocus: vi.fn(),
}));

vi.mock("~/lib/imageCompression", () => ({
  dataUrlToFile: vi.fn(
    () => new File([new Uint8Array([1, 2, 3])], "preview.png", { type: "image/png" }),
  ),
  compressImageToByteLimit: vi.fn(async (file: File) => ({ ok: true, file, recompressed: false })),
  readFileAsDataUrl: vi.fn(async () => "data:image/png;base64,AQID"),
}));

vi.mock("../chat/composerAttachmentFiles", () => ({
  readComposerImageBytes: vi.fn(async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
}));

vi.mock("./previewBridge", () => ({
  get previewBridge() {
    return bridgeState.current;
  },
}));

import { captureBrowserPreviewToComposer } from "./capturePreviewToComposer";

const threadRef = {
  environmentId: "env-1" as EnvironmentId,
  threadId: "thread-1" as ThreadId,
};

describe("captureBrowserPreviewToComposer PDF visibility invariants", () => {
  beforeEach(() => {
    toastAdd.mockReset();
    addImage.mockReset().mockReturnValue(true);
    syncPersistedAttachments.mockReset().mockResolvedValue(undefined);
    captureViewportRectDataUrl.mockReset();
    bridgeState.current = null;
  });

  it("refuses to silently attach page 1 in a web browser without desktop viewport capture", async () => {
    await captureBrowserPreviewToComposer({
      threadRef,
      isServerTab: true,
      runtimeTabId: "tab-pdf",
      getServerCanvas: () => null,
      getServerViewportRect: () => ({ x: 10, y: 20, width: 400, height: 500 }),
      pdfUrl: "http://127.0.0.1:3773/api/assets/report.pdf",
      label: "report.pdf",
    });

    expect(addImage).not.toHaveBeenCalled();
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
      }),
    );
  });

  it("captures the currently visible PDF viewport rect on desktop without attaching when hidden", async () => {
    captureViewportRectDataUrl.mockResolvedValue({
      dataUrl: "data:image/png;base64,PAGE2",
      mimeType: "image/png",
      width: 400,
      height: 500,
    });
    bridgeState.current = {
      captureScreenshotDataUrl: vi.fn(),
      captureViewportRectDataUrl,
    };

    // Hidden / zero-sized viewport refuses cleanly without attaching.
    await captureBrowserPreviewToComposer({
      threadRef,
      isServerTab: true,
      runtimeTabId: "tab-pdf",
      getServerCanvas: () => null,
      getServerViewportRect: () => null,
      pdfUrl: "http://127.0.0.1:3773/api/assets/report.pdf",
      label: "report.pdf",
    });
    expect(captureViewportRectDataUrl).not.toHaveBeenCalled();
    expect(addImage).not.toHaveBeenCalled();

    // Visible viewport captures the exact on-screen rect.
    const rect = { x: 50, y: 24, width: 620, height: 680 };
    await captureBrowserPreviewToComposer({
      threadRef,
      isServerTab: true,
      runtimeTabId: "tab-pdf",
      getServerCanvas: () => null,
      getServerViewportRect: () => rect,
      pdfUrl: "http://127.0.0.1:3773/api/assets/report.pdf",
      label: "report.pdf",
    });
    expect(captureViewportRectDataUrl).toHaveBeenCalledExactlyOnceWith(rect);
    expect(addImage).toHaveBeenCalledOnce();
    expect(syncPersistedAttachments).toHaveBeenCalledOnce();
  });
});
