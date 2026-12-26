import { SnapShotSource } from "./chatAttachment.ts";
import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { KeybindingShortcut } from "./keybindings.ts";

export const QuickComposerShortcut = KeybindingShortcut.check(
  Schema.makeFilter(
    (shortcut) =>
      shortcut.metaKey ||
      shortcut.ctrlKey ||
      shortcut.shiftKey ||
      shortcut.altKey ||
      shortcut.modKey ||
      "Quick Composer shortcut requires a modifier.",
  ),
);
export type QuickComposerShortcut = typeof QuickComposerShortcut.Type;

export const DEFAULT_QUICK_COMPOSER_SHORTCUT: QuickComposerShortcut = {
  key: " ",
  metaKey: false,
  ctrlKey: false,
  shiftKey: true,
  altKey: true,
  modKey: false,
};

export const QuickComposerAgentAction = Schema.Literals(["dm", "task"]);
export type QuickComposerAgentAction = typeof QuickComposerAgentAction.Type;

export const QuickComposerLastTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("own_agent"),
    environmentId: TrimmedNonEmptyString,
    agentId: TrimmedNonEmptyString,
    action: QuickComposerAgentAction,
  }),
  Schema.Struct({
    kind: Schema.Literal("hub_room"),
    roomId: TrimmedNonEmptyString,
  }),
]);
export type QuickComposerLastTarget = typeof QuickComposerLastTarget.Type;

export const DesktopQuickComposerState = Schema.Struct({
  enabled: Schema.Boolean,
  supported: Schema.Boolean,
  shortcut: QuickComposerShortcut,
  shortcutRegistered: Schema.Boolean,
  shortcutMessage: Schema.NullOr(Schema.String),
});
export type DesktopQuickComposerState = typeof DesktopQuickComposerState.Type;

export const DesktopQuickComposerShortcutAvailability = Schema.Struct({
  available: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export type DesktopQuickComposerShortcutAvailability =
  typeof DesktopQuickComposerShortcutAvailability.Type;

export const QuickComposerOwnAgent = Schema.Struct({
  environmentId: EnvironmentId,
  agentId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  avatarUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  environmentLabel: Schema.optionalKey(Schema.String),
  lastActiveAtMs: Schema.optionalKey(Schema.Number),
  ready: Schema.Boolean,
});
export type QuickComposerOwnAgent = typeof QuickComposerOwnAgent.Type;

export const QuickComposerTarget = Schema.Struct({
  kind: Schema.Literal("own_agent"),
  key: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  agentId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  avatarUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastActiveAtMs: Schema.optionalKey(Schema.Number),
  ready: Schema.Boolean,
});
export type QuickComposerTarget = typeof QuickComposerTarget.Type;

export const QuickComposerAttachmentInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  mimeType: Schema.String,
  sizeBytes: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  kind: Schema.Literals(["image", "file"]),
  // Quick captures never carry the full accessibility tree, text or app icon.
  source: Schema.optionalKey(
    Schema.Struct({
      kind: SnapShotSource.fields.kind,
      capturedAt: SnapShotSource.fields.capturedAt,
      appName: SnapShotSource.fields.appName,
      windowTitle: SnapShotSource.fields.windowTitle,
      club: SnapShotSource.fields.club,
    }),
  ),
  dataBase64: Schema.optionalKey(Schema.String),
  filePath: Schema.optionalKey(Schema.String),
  previewDataUrl: Schema.optionalKey(Schema.String),
});
export type QuickComposerAttachmentInput = typeof QuickComposerAttachmentInput.Type;

export const QuickComposerNavigationTarget = Schema.Struct({
  kind: Schema.Literal("thread"),
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type QuickComposerNavigationTarget = typeof QuickComposerNavigationTarget.Type;

export const QuickComposerHostSendRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  idempotencyKey: Schema.optionalKey(TrimmedNonEmptyString),
  environmentId: EnvironmentId,
  agentId: TrimmedNonEmptyString,
  action: QuickComposerAgentAction,
  text: Schema.String,
  attachments: Schema.Array(QuickComposerAttachmentInput),
});
export type QuickComposerHostSendRequest = typeof QuickComposerHostSendRequest.Type;

export const QuickComposerHostSendResponse = Schema.Union([
  Schema.Struct({
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(true),
    navigationTarget: QuickComposerNavigationTarget,
    title: Schema.String,
    body: Schema.String,
  }),
  Schema.Struct({
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(false),
    error: Schema.String,
  }),
]);
export type QuickComposerHostSendResponse = typeof QuickComposerHostSendResponse.Type;
