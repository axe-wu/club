import { ipcRenderer } from "electron";

import {
  QUICK_COMPOSER_WINDOW_CLEAR_ERROR_CHANNEL,
  QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL,
  QUICK_COMPOSER_WINDOW_HIDE_CHANNEL,
  QUICK_COMPOSER_WINDOW_OPEN_SCREEN_SETTINGS_CHANNEL,
  QUICK_COMPOSER_WINDOW_PICK_FILES_CHANNEL,
  QUICK_COMPOSER_WINDOW_REAUTHORIZE_SCREEN_CHANNEL,
  QUICK_COMPOSER_WINDOW_RELAUNCH_APP_CHANNEL,
  QUICK_COMPOSER_WINDOW_RESIZE_CHANNEL,
  QUICK_COMPOSER_WINDOW_SNAPSHOT_CHANNEL,
  QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL,
  QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL,
  QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL,
} from "./ipc/channels.ts";
import type {
  QuickComposerDraftUpdate,
  QuickComposerPreloadBridge,
  QuickComposerSubmitInput,
  QuickComposerWindowSnapshot,
} from "./quickComposer/quickComposerProtocol.ts";
import { mountQuickComposerUi } from "./quickComposer/quickComposerUi.ts";

const bridge: QuickComposerPreloadBridge = {
  getSnapshot: () => ipcRenderer.invoke(QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL),
  onSnapshot: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown) => {
      if (typeof snapshot !== "object" || snapshot === null) return;
      listener(snapshot as QuickComposerWindowSnapshot);
    };
    ipcRenderer.on(QUICK_COMPOSER_WINDOW_SNAPSHOT_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(QUICK_COMPOSER_WINDOW_SNAPSHOT_CHANNEL, handler);
    };
  },
  submit: (input: QuickComposerSubmitInput) =>
    ipcRenderer.invoke(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL, input),
  updateDraft: (draft: QuickComposerDraftUpdate) => {
    ipcRenderer.send(QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL, draft);
  },
  clearError: () => {
    ipcRenderer.send(QUICK_COMPOSER_WINDOW_CLEAR_ERROR_CHANNEL);
  },
  hide: () => {
    ipcRenderer.send(QUICK_COMPOSER_WINDOW_HIDE_CHANNEL);
  },
  resize: (height: number) => {
    ipcRenderer.send(QUICK_COMPOSER_WINDOW_RESIZE_CHANNEL, height);
  },
  pickFiles: () => ipcRenderer.invoke(QUICK_COMPOSER_WINDOW_PICK_FILES_CHANNEL),
  startSnap: () => ipcRenderer.invoke(QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL),
  reauthorizeScreen: () => ipcRenderer.invoke(QUICK_COMPOSER_WINDOW_REAUTHORIZE_SCREEN_CHANNEL),
  openScreenSettings: () => ipcRenderer.invoke(QUICK_COMPOSER_WINDOW_OPEN_SCREEN_SETTINGS_CHANNEL),
  relaunchApp: () => ipcRenderer.invoke(QUICK_COMPOSER_WINDOW_RELAUNCH_APP_CHANNEL),
};

window.addEventListener("DOMContentLoaded", () => {
  mountQuickComposerUi(document, bridge);
});
