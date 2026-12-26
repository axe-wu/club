import {
  DesktopQuickComposerShortcutAvailability,
  DesktopQuickComposerState,
  QuickComposerHostSendResponse,
  QuickComposerOwnAgent,
  QuickComposerShortcut,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopQuickComposer from "../../quickComposer/DesktopQuickComposer.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getQuickComposerState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.QUICK_COMPOSER_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopQuickComposerState,
  handler: Effect.fn("desktop.ipc.quickComposer.getState")(function* () {
    return yield* (yield* DesktopQuickComposer.DesktopQuickComposer).state;
  }),
});

export const checkQuickComposerShortcut = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.QUICK_COMPOSER_CHECK_SHORTCUT_CHANNEL,
  payload: QuickComposerShortcut,
  result: DesktopQuickComposerShortcutAvailability,
  handler: Effect.fn("desktop.ipc.quickComposer.checkShortcut")(function* (shortcut) {
    return yield* (yield* DesktopQuickComposer.DesktopQuickComposer).checkShortcut(shortcut);
  }),
});

export const setQuickComposerShortcutSuppressed = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.QUICK_COMPOSER_SET_SHORTCUT_SUPPRESSED_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.quickComposer.setShortcutSuppressed")(function* (suppressed) {
    yield* (yield* DesktopQuickComposer.DesktopQuickComposer).setShortcutSuppressed(suppressed);
  }),
});

export const openQuickComposer = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.QUICK_COMPOSER_OPEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.quickComposer.open")(function* () {
    yield* (yield* DesktopQuickComposer.DesktopQuickComposer).open;
  }),
});

export const publishQuickComposerOwnAgents = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.QUICK_COMPOSER_PUBLISH_OWN_AGENTS_CHANNEL,
  payload: Schema.Array(QuickComposerOwnAgent),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.quickComposer.publishOwnAgents")(function* (agents) {
    yield* (yield* DesktopQuickComposer.DesktopQuickComposer).publishOwnAgents(agents);
  }),
});

export const setQuickComposerHostReady = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.QUICK_COMPOSER_SET_HOST_READY_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.quickComposer.setHostReady")(function* (ready) {
    yield* (yield* DesktopQuickComposer.DesktopQuickComposer).setHostReady(ready);
  }),
});

export const completeQuickComposerHostSend = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.QUICK_COMPOSER_COMPLETE_HOST_SEND_CHANNEL,
  payload: QuickComposerHostSendResponse,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.quickComposer.completeHostSend")(function* (response) {
    yield* (yield* DesktopQuickComposer.DesktopQuickComposer).completeHostSend(response);
  }),
});
