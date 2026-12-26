import {
  captureDeviceScreenshot,
  DeviceScreenshotError,
} from "@t3tools/client-runtime/device/screenshot";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  type DesktopPreviewViewportRect,
  type DeviceHostSummary,
  type DevicePlatform,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import {
  type ComposerImageAttachment,
  type PersistedComposerImageAttachment,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { dispatchSnapShotComposerFocus } from "~/lib/desktopSnapShot";
import { compressImageToByteLimit, dataUrlToFile, readFileAsDataUrl } from "~/lib/imageCompression";
import { randomUUID } from "~/lib/utils";
import { refreshDeviceHubAccess } from "~/state/device";

import { readComposerImageBytes } from "../chat/composerAttachmentFiles";
import { previewBridge } from "./previewBridge";

const isDeviceScreenshotError = Schema.is(DeviceScreenshotError);

export type AttachPreviewCaptureResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly message: string };

export async function canvasToPngBlob(
  canvas: HTMLCanvasElement,
  rotationDegrees: 0 | 90 | -90 | 180 = 0,
): Promise<Blob | null> {
  if (canvas.width <= 0 || canvas.height <= 0) return null;
  let targetCanvas = canvas;
  if (rotationDegrees !== 0) {
    const sideways = rotationDegrees === 90 || rotationDegrees === -90;
    const rotated = document.createElement("canvas");
    rotated.width = sideways ? canvas.height : canvas.width;
    rotated.height = sideways ? canvas.width : canvas.height;
    const context = rotated.getContext("2d");
    if (!context) return null;
    context.translate(rotated.width / 2, rotated.height / 2);
    context.rotate((rotationDegrees * Math.PI) / 180);
    context.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    targetCanvas = rotated;
  }
  return new Promise<Blob | null>((resolve) => {
    try {
      targetCanvas.toBlob((blob) => resolve(blob), "image/png");
    } catch {
      resolve(null);
    }
  });
}

function sanitizeFileStem(label: string): string {
  const stem = label
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return stem || "preview";
}

/** Compresses and attaches a captured preview frame to the thread composer and focuses it. */
async function attachPreviewCaptureToComposer(input: {
  readonly threadRef: ScopedThreadRef;
  readonly source:
    | { readonly kind: "blob"; readonly blob: Blob }
    | { readonly kind: "dataUrl"; readonly dataUrl: string };
  readonly label: string;
}): Promise<AttachPreviewCaptureResult> {
  const fileName = `${sanitizeFileStem(input.label)}-${Date.now()}.png`;
  const rawFile =
    input.source.kind === "blob"
      ? new File([input.source.blob], fileName, {
          type: input.source.blob.type || "image/png",
        })
      : dataUrlToFile(input.source.dataUrl, fileName, "image/png");

  if (rawFile.size <= 0) {
    return { ok: false, message: m(msg("Could not capture the current preview frame.")) };
  }

  const compressed = await compressImageToByteLimit(rawFile, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
  if (!compressed.ok) {
    return { ok: false, message: m(msg("The captured preview is too large to attach.")) };
  }

  const file = compressed.file;
  await readComposerImageBytes(file);
  const dataUrl =
    input.source.kind === "dataUrl" && !compressed.recompressed
      ? input.source.dataUrl
      : await readFileAsDataUrl(file);

  const id = `preview-capture-${randomUUID()}`;
  const image: ComposerImageAttachment = {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: dataUrl,
    file,
  };

  const store = useComposerDraftStore.getState();
  const added = store.addImage(input.threadRef, image);
  if (!added) {
    return {
      ok: false,
      message: m(msg("Remove an attachment, then try capturing again.")),
    };
  }

  const persisted: PersistedComposerImageAttachment = {
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    dataUrl,
  };
  const existing =
    store
      .getComposerDraft(input.threadRef)
      ?.persistedAttachments.filter((attachment) => attachment.id !== id) ?? [];
  await store.syncPersistedAttachments(input.threadRef, [...existing, persisted]);
  dispatchSnapShotComposerFocus();
  return { ok: true, id };
}

const waitForCleanPaint = () =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame !== "function") {
      resolve();
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

export async function captureBrowserPreviewToComposer(input: {
  readonly threadRef: ScopedThreadRef;
  readonly isServerTab: boolean;
  readonly runtimeTabId: string;
  readonly getServerCanvas: () => HTMLCanvasElement | null;
  readonly getServerViewportRect?: () => DesktopPreviewViewportRect | null;
  readonly pdfUrl?: string | null;
  readonly label: string;
}): Promise<void> {
  try {
    let source:
      | { readonly kind: "blob"; readonly blob: Blob }
      | { readonly kind: "dataUrl"; readonly dataUrl: string }
      | null = null;
    if (input.isServerTab) {
      if (input.pdfUrl) {
        if (!previewBridge) {
          toastManager.add({
            type: "error",
            title: m(msg("Cannot capture the current PDF view in a web browser")),
            description: m(
              msg(
                "Use the Club desktop app or take a system screenshot to capture the visible page.",
              ),
            ),
          });
          return;
        }
        await waitForCleanPaint();
        const rect = input.getServerViewportRect?.() ?? null;
        if (!rect || rect.width < 4 || rect.height < 4) {
          toastManager.add({
            type: "error",
            title: m(msg("PDF preview is not currently visible")),
          });
          return;
        }
        const captured = await previewBridge.captureViewportRectDataUrl(rect);
        source = { kind: "dataUrl", dataUrl: captured.dataUrl };
      } else {
        const canvas = input.getServerCanvas();
        const blob = canvas ? await canvasToPngBlob(canvas) : null;
        if (blob) source = { kind: "blob", blob };
      }
    } else if (previewBridge) {
      const captured = await previewBridge.captureScreenshotDataUrl(input.runtimeTabId);
      source = { kind: "dataUrl", dataUrl: captured.dataUrl };
    }
    if (!source) {
      toastManager.add({ type: "error", title: m(msg("Preview frame is not ready yet")) });
      return;
    }
    const result = await attachPreviewCaptureToComposer({
      threadRef: input.threadRef,
      source,
      label: input.label,
    });
    if (result.ok) {
      toastManager.add({
        type: "success",
        title: m(msg("Added preview screenshot to composer")),
      });
    } else {
      toastManager.add({ type: "error", title: result.message });
    }
  } catch (error) {
    toastManager.add({
      type: "error",
      title: m(msg("Unable to capture preview screenshot")),
      description: thrownErrorMessage(error, m) ?? undefined,
    });
  }
}

export async function captureDevicePreviewToComposer(input: {
  readonly threadRef: ScopedThreadRef;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly hostKind: DeviceHostSummary["kind"] | undefined;
  readonly access: DeviceHubAccess | null;
  readonly captureLiveCanvas: () => Promise<Blob | null>;
}): Promise<void> {
  try {
    let blob = await input.captureLiveCanvas();
    if (!blob && input.access && input.hostKind !== "simlock") {
      blob = await captureDeviceScreenshot(
        { access: input.access, platform: input.platform, deviceId: input.deviceId },
        new AbortController().signal,
      ).catch((cause: unknown) => {
        if (isDeviceScreenshotError(cause) && cause.status === 401) {
          refreshDeviceHubAccess(input.threadRef.environmentId);
        }
        throw cause;
      });
    }
    if (!blob) {
      toastManager.add({ type: "error", title: m(msg("Simulator screen is not ready yet")) });
      return;
    }
    const result = await attachPreviewCaptureToComposer({
      threadRef: input.threadRef,
      source: { kind: "blob", blob },
      label: input.deviceName,
    });
    if (result.ok) {
      toastManager.add({
        type: "success",
        title: m(msg("Added simulator screenshot to composer")),
      });
    } else {
      toastManager.add({ type: "error", title: result.message });
    }
  } catch (error) {
    toastManager.add({
      type: "error",
      title: m(msg("Unable to capture simulator screenshot")),
      description: thrownErrorMessage(error, m) ?? undefined,
    });
  }
}
