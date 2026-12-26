import type { HubRoomAttachment } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { FilePreviewSource } from "../../components/ui/FilePreviewModal.types";

const harness = vi.hoisted(() => {
  let reconnectEpoch = 0;
  const listeners = new Set<() => void>();
  let fileSeq = 0;
  return {
    readAttachment:
      vi.fn<
        (
          input: { roomId: string; attachmentId: string; variant?: "thumbnail" },
          signal: AbortSignal,
        ) => Promise<Uint8Array>
      >(),
    lastImageOnError: null as (() => void) | null,
    get reconnectEpoch() {
      return reconnectEpoch;
    },
    triggerReconnect() {
      reconnectEpoch += 1;
      for (const l of listeners) l();
    },
    subscribeReconnect(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    nextFileUri(name: string) {
      fileSeq += 1;
      return `file:///cache/mock-${fileSeq}-${name}`;
    },
    reset() {
      reconnectEpoch = 0;
      fileSeq = 0;
      this.lastImageOnError = null;
      this.readAttachment.mockReset();
    },
  };
});

vi.mock("gt-react-native", () => ({
  useGT: () => (text: string, vars?: Record<string, string>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "") : text,
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: { push: vi.fn() },
  useNavigation: () => ({ dispatch: vi.fn() }),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => <span data-spinner="true" />,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({
    children,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
  }) => <div aria-label={accessibilityLabel}>{children}</div>,
}));

vi.mock("expo-image", () => ({
  Image: ({ source, onError }: { source: { uri: string }; onError?: () => void }) => {
    harness.lastImageOnError = onError ?? null;
    return <img alt="hub-image" src={source.uri} />;
  },
}));

vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span data-loading="true" />,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => <span data-symbol="true" />,
}));
vi.mock("./ClubText", () => ({
  ClubText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: vi.fn(),
}));
vi.mock("../../components/ui/NativePresentation", () => ({
  PresentationSource: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../threads/ZoomableImagePressable", () => ({
  ZoomableImagePressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../threads/ThreadMarkdownVideo", () => ({
  ThreadMarkdownVideo: () => <div data-video="true" />,
}));
vi.mock("./clubTheme", () => ({
  useClubMobilePalette: () => ({
    surfaceRaised: "#f5f5f5",
    hair: "#dddddd",
    muted: "#666666",
    ink: "#111111",
  }),
}));
vi.mock("../../lib/attachmentDownload", () => ({
  openAttachmentInViewer: vi.fn(),
  shareGeneratedAttachment: vi.fn(),
  writeGeneratedAttachmentFile: vi.fn(async ({ attachment }: { attachment: { name: string } }) => ({
    uri: harness.nextFileUri(attachment.name),
    dispose: vi.fn(),
    share: vi.fn(),
  })),
}));
vi.mock("./clubHubClient", () => ({
  readClubHubAttachment: (
    input: { roomId: string; attachmentId: string; variant?: "thumbnail" },
    signal: AbortSignal,
  ) => harness.readAttachment(input, signal),
  useClubHubReconnectEpoch: () =>
    useSyncExternalStore(
      (l) => harness.subscribeReconnect(l),
      () => harness.reconnectEpoch,
      () => 0,
    ),
}));

import { ClubHubMessageAttachments } from "./ClubHubRoomAttachments";
import { clearMobileRoomAttachmentCaches } from "./clubHubImageCache";

afterEach(() => {
  clearMobileRoomAttachmentCaches();
  harness.reset();
});

describe("ClubHubMessageAttachments mobile invariants", () => {
  it("loads thumbnail first, evicts & auto-retries once on decode error, auto-reloads on reconnect, and resolves full-res original in hubPreview", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let offlineAttempts = 0;
    harness.readAttachment.mockImplementation(async ({ attachmentId, variant }) => {
      if (attachmentId === "att-offline") {
        offlineAttempts += 1;
        if (offlineAttempts === 1) {
          const err = new Error("offline");
          Object.assign(err, { status: 404 });
          throw err;
        }
      }
      return variant === "thumbnail"
        ? new Uint8Array([0xff, 0xd8, 0xff])
        : new Uint8Array([137, 80, 78, 71]);
    });

    const previews: FilePreviewSource[] = [];
    const attachments: HubRoomAttachment[] = [
      {
        id: "att-hero",
        name: "hero.png",
        mimeType: "image/png",
        sizeBytes: 200_000,
        hasThumbnail: true,
        width: 1200,
        height: 800,
      },
      {
        id: "att-offline",
        name: "retry.png",
        mimeType: "image/png",
        sizeBytes: 10_000,
      },
    ];

    const container = document.createElement("div");
    const root = createRoot(container);
    await using _root = { [Symbol.asyncDispose]: () => act(async () => root.unmount()) };

    await act(async () => {
      root.render(
        <ClubHubMessageAttachments
          roomId="room-m"
          attachments={attachments}
          hasText={false}
          onPressPreviewImage={(source) => previews.push(source)}
        />,
      );
    });

    // Thumbnail requested for att-hero (hasThumbnail: true); original for historical att-offline.
    await vi.waitFor(() => {
      expect(harness.readAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          roomId: "room-m",
          attachmentId: "att-hero",
          variant: "thumbnail",
        }),
        expect.any(AbortSignal),
      );
    });
    expect(
      harness.readAttachment.mock.calls.some(
        ([arg]) => arg.attachmentId === "att-offline" && arg.variant === undefined,
      ),
    ).toBe(true);

    // Clicking att-hero opens hubPreview with cached thumbnail fallbackUri and resolves original on demand.
    const previewButton = container.querySelector(
      'button[aria-label="Preview hero.png"]',
    ) as HTMLButtonElement;
    expect(previewButton).not.toBeNull();
    await act(async () => {
      previewButton.click();
    });
    expect(previews).toHaveLength(1);
    const opened = previews[0]!;
    expect("hubPreview" in opened && opened.hubPreview.fallbackUri).toContain("att-hero.jpg");
    if ("hubPreview" in opened) {
      const resolved = await opened.hubPreview.resolve(new AbortController().signal);
      expect(resolved.uri).toContain("hero.png");
      expect(
        harness.readAttachment.mock.calls.some(
          ([arg]) => arg.attachmentId === "att-hero" && arg.variant === undefined,
        ),
      ).toBe(true);
      resolved.dispose?.();
    }

    // Reconnect automatically reloads the failed att-offline tile without manual click.
    await vi.waitFor(() => {
      expect(container.querySelector('button[aria-label="Reload retry.png"]')).not.toBeNull();
    });
    await act(async () => {
      harness.triggerReconnect();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('button[aria-label="Preview retry.png"]')).not.toBeNull();
    });

    // Decode error on rendered image invalidates cache and auto-retries once.
    const callsBeforeError = harness.readAttachment.mock.calls.length;
    expect(harness.lastImageOnError).not.toBeNull();
    await act(async () => {
      harness.lastImageOnError?.();
    });
    await vi.waitFor(() => {
      expect(harness.readAttachment.mock.calls.length).toBeGreaterThan(callsBeforeError);
    });
  });
});
