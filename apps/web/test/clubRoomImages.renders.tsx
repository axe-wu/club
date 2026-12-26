import "../src/index.css";
import type { HubRoomAttachment } from "@t3tools/contracts";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "./render";

import { ExpandedImageDialog } from "../src/components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../src/components/chat/ExpandedImagePreview";
import { ClubRoomMessageAttachments } from "../src/club/ClubRoomAttachments";
import { clearRoomAttachmentCaches } from "../src/club/clubRoomImageCache";

// Valid 4x4 red PNG bytes
const VALID_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 4, 0, 0, 0, 4, 8, 2, 0, 0,
  0, 38, 147, 9, 41, 0, 0, 0, 19, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 0, 194, 48, 1, 16, 0,
  0, 4, 196, 1, 249, 130, 158, 160, 155, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

const mockState = vi.hoisted(() => ({
  reconnectEpoch: 0,
  reconnectListeners: new Set<() => void>(),
  readAttachment:
    vi.fn<
      (
        input: { roomId: string; attachmentId: string; variant?: "thumbnail" },
        signal?: AbortSignal,
      ) => Promise<Uint8Array>
    >(),
}));

vi.mock("../src/club/clubHubStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/club/clubHubStore")>();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    readClubHubAttachment: (
      input: { roomId: string; attachmentId: string; variant?: "thumbnail" },
      signal?: AbortSignal,
    ) => mockState.readAttachment(input, signal),
    useClubHubReconnectEpoch: () =>
      useSyncExternalStore(
        (listener) => {
          mockState.reconnectListeners.add(listener);
          return () => mockState.reconnectListeners.delete(listener);
        },
        () => mockState.reconnectEpoch,
        () => 0,
      ),
  };
});

function triggerReconnect() {
  mockState.reconnectEpoch += 1;
  for (const listener of mockState.reconnectListeners) listener();
}

function PreviewHarness({
  roomId,
  attachments,
}: {
  roomId: string;
  attachments: readonly HubRoomAttachment[];
}) {
  const [expanded, setExpanded] = useState<ExpandedImagePreview | null>(null);
  return (
    <>
      <ClubRoomMessageAttachments
        roomId={roomId}
        attachments={attachments}
        hasText={false}
        onExpandImage={setExpanded}
      />
      {expanded ? (
        <ExpandedImageDialog preview={expanded} onClose={() => setExpanded(null)} />
      ) : null}
    </>
  );
}

afterEach(() => {
  clearRoomAttachmentCaches();
  mockState.readAttachment.mockReset();
});

describe("ClubRoomMessageAttachments browser invariants", () => {
  it("loads visible thumbnails first, keeps offscreen images deferred, and loads original when expanded", async () => {
    mockState.readAttachment.mockImplementation(async () => VALID_PNG);

    await using screen = await render(
      <div style={{ height: 320, overflowY: "auto" }}>
        <PreviewHarness
          roomId="room-vis"
          attachments={[
            {
              id: "att-thumb",
              name: "hero.png",
              mimeType: "image/png",
              sizeBytes: 20_000,
              hasThumbnail: true,
              width: 1200,
              height: 800,
            },
          ]}
        />
        <div style={{ height: 1200 }} />
        <ClubRoomMessageAttachments
          roomId="room-vis"
          attachments={[
            {
              id: "att-offscreen",
              name: "far.png",
              mimeType: "image/png",
              sizeBytes: 20_000,
              hasThumbnail: true,
            },
          ]}
          hasText={false}
          onExpandImage={() => {}}
        />
      </div>,
    );

    await vi.waitFor(() => {
      expect(mockState.readAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          roomId: "room-vis",
          attachmentId: "att-thumb",
          variant: "thumbnail",
        }),
        expect.any(AbortSignal),
      );
    });
    expect(
      mockState.readAttachment.mock.calls.some(([arg]) => arg.attachmentId === "att-offscreen"),
    ).toBe(false);

    // Click thumbnail -> ExpandedImageDialog loads full original (no variant: "thumbnail").
    const previewButton = await vi.waitFor(() => {
      const btn = screen.container.querySelector("button");
      expect(btn).not.toBeNull();
      return btn!;
    });
    previewButton.click();

    await vi.waitFor(() => {
      expect(
        mockState.readAttachment.mock.calls.some(
          ([arg]) => arg.attachmentId === "att-thumb" && arg.variant === undefined,
        ),
      ).toBe(true);
    });
  });

  it("evicts corrupted image cache on decode error and auto-retries once, then recovers on reconnect", async () => {
    let corruptCalls = 0;
    let offlineCalls = 0;
    mockState.readAttachment.mockImplementation(async ({ attachmentId }) => {
      if (attachmentId === "att-corrupt") {
        corruptCalls += 1;
        return corruptCalls === 1 ? new Uint8Array([1, 2, 3, 4]) : VALID_PNG;
      }
      offlineCalls += 1;
      if (offlineCalls === 1) {
        const error = new Error("offline");
        Object.assign(error, { status: 404 });
        throw error;
      }
      return VALID_PNG;
    });

    await using screen = await render(
      <div>
        <ClubRoomMessageAttachments
          roomId="room-recover"
          attachments={[
            { id: "att-corrupt", name: "corrupt.png", mimeType: "image/png", sizeBytes: 1024 },
          ]}
          hasText={false}
          onExpandImage={() => {}}
        />
        <ClubRoomMessageAttachments
          roomId="room-recover"
          attachments={[
            { id: "att-offline", name: "offline.png", mimeType: "image/png", sizeBytes: 1024 },
          ]}
          hasText={false}
          onExpandImage={() => {}}
        />
      </div>,
    );

    // Corrupt image automatically invalidates and retries once -> succeeds on second fetch.
    await vi.waitFor(() => expect(corruptCalls).toBe(2));
    await vi.waitFor(() => {
      const img = screen.container.querySelector(
        'img[alt="corrupt.png"]',
      ) as HTMLImageElement | null;
      expect(img?.complete && img.naturalWidth > 0).toBe(true);
    });

    // Offline image enters failed state (with Retry button), then auto-recovers on reconnect.
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("offline.png");
    });
    triggerReconnect();
    await vi.waitFor(() => {
      const img = screen.container.querySelector(
        'img[alt="offline.png"]',
      ) as HTMLImageElement | null;
      expect(img?.complete && img.naturalWidth > 0).toBe(true);
    });
  });
});
