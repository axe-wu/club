import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PreviewCloseInput, ScopedThreadRef } from "@t3tools/contracts";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";

import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { rendersServerTabNatively } from "~/browser/previewRuntime";
import {
  closeServerPictureInPicture,
  openServerPictureInPicture,
  serverPictureInPictureKey,
  supportsServerPictureInPicture,
  useServerPictureInPictureKey,
} from "~/browser/serverPictureInPicture";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { readThreadPreviewState, useThreadPreviewState } from "~/previewStateStore";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

import { closePreviewSession } from "./closePreviewSession";
import { previewBridge } from "./previewBridge";

/**
 * Pops a browser tab into its own window: the desktop's native picture-in-picture window for
 * tabs it renders, or the browser's video picture-in-picture for streamed server tabs.
 */
export function usePreviewPopOut(
  threadRef: ScopedThreadRef,
  tabId: string,
  seed?: () => HTMLCanvasElement | null,
) {
  const gt = useGT();
  const previewState = useThreadPreviewState(threadRef);
  const snapshot = previewState.sessions[tabId] ?? null;
  const desktopOverlay = previewState.desktopByTabId[tabId] ?? null;
  const runtimeTabId = previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const serverTab =
    snapshot?.runtime === "server" &&
    !rendersServerTabNatively(threadRef.environmentId, primaryEnvironmentId, snapshot);
  const serverPoppedOut =
    useServerPictureInPictureKey() === serverPictureInPictureKey(threadRef.threadId, tabId);
  const pdfUrl =
    snapshot?.navStatus._tag === "Success"
      ? previewPdfAssetUrl(snapshot.navStatus.url, httpBaseUrl)
      : null;
  const poppedOut = serverTab ? serverPoppedOut : Boolean(desktopOverlay?.pictureInPicture);
  const available =
    snapshot !== null &&
    (serverTab
      ? poppedOut || (pdfUrl === null && supportsServerPictureInPicture())
      : previewBridge !== null);
  const disabled = !serverTab && !desktopOverlay?.hasWebContents;

  const toggle = async () => {
    try {
      if (serverTab) {
        if (serverPoppedOut) closeServerPictureInPicture();
        else await openServerPictureInPicture({ ...threadRef, tabId, seed: seed?.() ?? null });
      } else if (previewBridge) {
        const operation = desktopOverlay?.pictureInPicture
          ? previewBridge.pictureInPicture.close
          : previewBridge.pictureInPicture.open;
        await operation(runtimeTabId);
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: serverTab
          ? gt("Unable to pop out preview")
          : gt("Unable to update popped-out preview"),
        description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
      });
    }
  };

  return { available, poppedOut, disabled, toggle };
}

/**
 * Closes every browser tab of a thread and its floating preview. Popped-out windows close with
 * their tabs. Resolves with how many tabs could not be closed.
 */
export async function closeAllThreadPreviews<E>(input: {
  readonly threadRef: ScopedThreadRef;
  readonly closePreview: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewCloseInput;
  }) => Promise<AtomCommandResult<void, E>>;
}): Promise<number> {
  const miniPlayer = usePreviewMiniPlayerStore.getState();
  if (miniPlayer.byThreadKey[scopedThreadKey(input.threadRef)]?.source.kind === "browser") {
    miniPlayer.close(input.threadRef);
  }
  const sessions = Object.values(readThreadPreviewState(input.threadRef).sessions);
  const results = await Promise.all(
    sessions.map((snapshot) =>
      closePreviewSession({
        closePreview: input.closePreview,
        snapshot,
        tabId: snapshot.tabId,
        threadRef: input.threadRef,
      }),
    ),
  );
  return results.filter((result) => result._tag !== "Success").length;
}
