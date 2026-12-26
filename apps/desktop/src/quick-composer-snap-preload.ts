import { ipcRenderer } from "electron";

import {
  QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL,
  QUICK_COMPOSER_SNAP_CANCEL_CHANNEL,
  QUICK_COMPOSER_SNAP_CONFIRM_CHANNEL,
  QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL,
  QUICK_COMPOSER_SNAP_HOVER_CHANNEL,
  QUICK_COMPOSER_SNAP_PROBE_CHANNEL,
} from "./ipc/channels.ts";
import { mountQuickComposerSnapOverlayUi } from "./quickComposer/quickComposerSnapOverlayUi.ts";
import type {
  SnapOverlayExternalHoverUpdate,
  SnapOverlayPreloadBridge,
  SnapOverlaySelection,
  SnapRect,
} from "./quickComposer/snapPickerProtocol.ts";

const bridge: SnapOverlayPreloadBridge = {
  getInit: () => ipcRenderer.invoke(QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL),
  probePoint: (screenX: number, screenY: number) =>
    ipcRenderer.invoke(QUICK_COMPOSER_SNAP_PROBE_CHANNEL, { x: screenX, y: screenY }),
  onHover: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, update: unknown) => {
      if (typeof update !== "object" || update === null) return;
      listener(update as SnapOverlayExternalHoverUpdate);
    };
    ipcRenderer.on(QUICK_COMPOSER_SNAP_HOVER_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(QUICK_COMPOSER_SNAP_HOVER_CHANNEL, handler);
    };
  },
  onBoundsChange: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, bounds: unknown) => {
      if (typeof bounds !== "object" || bounds === null) return;
      listener(bounds as SnapRect);
    };
    ipcRenderer.on(QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL, handler);
    };
  },
  confirmSelection: (selection: SnapOverlaySelection) => {
    ipcRenderer.send(QUICK_COMPOSER_SNAP_CONFIRM_CHANNEL, selection);
  },
  cancel: (action) => {
    ipcRenderer.send(QUICK_COMPOSER_SNAP_CANCEL_CHANNEL, action);
  },
};

window.addEventListener("DOMContentLoaded", () => {
  mountQuickComposerSnapOverlayUi(document, bridge);
});
