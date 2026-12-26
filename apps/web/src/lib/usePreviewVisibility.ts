import { use, useSyncExternalStore } from "react";

import { BackgroundThreadContext, HiddenThreadContext } from "~/components/chat/backgroundThread";
import {
  getDocumentActivity,
  subscribeDocumentActivity,
  type DocumentActivity,
} from "./documentActivity";

export interface PreviewActivityState {
  /** True only when the preview is actually on screen (not hidden, minimized, backgrounded, or collapsed). */
  readonly active: boolean;
  /** True when the preview is visible on screen but the app window is unfocused (side-by-side viewing). */
  readonly unfocused: boolean;
}

export function resolvePreviewActivity(input: {
  readonly explicitVisible: boolean;
  readonly hiddenThread: boolean;
  readonly backgroundThread: boolean;
  readonly documentActivity: DocumentActivity;
}): PreviewActivityState {
  const active =
    input.explicitVisible &&
    !input.hiddenThread &&
    !input.backgroundThread &&
    input.documentActivity.visible;
  return {
    active,
    unfocused: active && !input.documentActivity.focused,
  };
}

/**
 * Unifies explicit visibility, Club hidden/background thread contexts, and window
 * visibility/focus into a single reactive state so streams pause immediately when
 * off-screen and throttle when unfocused.
 */
export function usePreviewActivity(explicitVisible: boolean): PreviewActivityState {
  const hiddenThread = use(HiddenThreadContext);
  const backgroundThread = use(BackgroundThreadContext);
  const documentActivity = useSyncExternalStore(
    subscribeDocumentActivity,
    getDocumentActivity,
    getDocumentActivity,
  );
  return resolvePreviewActivity({
    explicitVisible,
    hiddenThread,
    backgroundThread,
    documentActivity,
  });
}
