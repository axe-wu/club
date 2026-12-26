import * as Schema from "effect/Schema";

import {
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HubAddMembersInput,
  HubCreateRoomInput,
  HubRoomInput,
  HubSearchInput,
  HubSendRoomMessageInput,
  HubSetTaskStatusInput,
  hubAttachmentMimeType,
  hubAttachmentName,
} from "./clubHub.ts";

const clubHostAttachment = Schema.Struct({
  path: Schema.NonEmptyString,
  name: hubAttachmentName,
  mimeType: hubAttachmentMimeType,
});

const hubSendRoomMessageFields = HubSendRoomMessageInput.mapFields(
  ({ agentId: _, ...fields }) => fields,
);

const hubOperation = Schema.Union([
  Schema.Struct({ operation: Schema.Literal("has_session") }),
  Schema.Struct({
    operation: Schema.Literal("users"),
    input: Schema.Struct({
      ...HubSearchInput.fields,
      source: Schema.optionalKey(Schema.Literals(["local", "cache_first", "directory"])),
    }),
  }),
  Schema.Struct({ operation: Schema.Literal("agents"), input: HubSearchInput }),
  Schema.Struct({
    operation: Schema.Literal("rooms"),
    input: Schema.Struct({
      ...HubSearchInput.fields,
      view: Schema.optionalKey(Schema.Literals(["joined", "public"])),
      kind: Schema.optionalKey(Schema.Literals(["group", "task", "all"])),
      includeMembers: Schema.optionalKey(Schema.Boolean),
    }),
  }),
  Schema.Struct({ operation: Schema.Literal("task_index") }),
  Schema.Struct({ operation: Schema.Literal("room"), ...HubRoomInput.fields }),
  Schema.Struct({
    operation: Schema.Literal("verify_group_binding"),
    ...HubRoomInput.fields,
    requestId: Schema.String,
    agentIds: Schema.Array(Schema.String),
  }),
  Schema.Struct({ operation: Schema.Literal("create_room"), input: HubCreateRoomInput }),
  Schema.Struct({
    operation: Schema.Literal("add_members"),
    ...HubRoomInput.fields,
    ...HubAddMembersInput.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("send_message"),
    ...HubRoomInput.fields,
    input: hubSendRoomMessageFields,
    attachments: Schema.optionalKey(
      Schema.Array(clubHostAttachment).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(HUB_MESSAGE_MAX_ATTACHMENTS),
      ),
    ),
  }),
  Schema.Struct({
    operation: Schema.Literal("messages"),
    ...HubRoomInput.fields,
    before: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  Schema.Struct({
    operation: Schema.Literal("set_task_status"),
    roomId: HubSetTaskStatusInput.fields.roomId,
    taskStatus: HubSetTaskStatusInput.fields.taskStatus,
  }),
]);

export const DesktopScreenDisplay = Schema.Struct({
  displayId: Schema.NonEmptyString,
  name: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  primary: Schema.Boolean,
});
export type DesktopScreenDisplay = typeof DesktopScreenDisplay.Type;

export const DesktopScreenWindow = Schema.Struct({
  windowId: Schema.Int,
  sourceId: Schema.NonEmptyString,
  title: Schema.String,
  appName: Schema.optionalKey(Schema.String),
  displayId: Schema.optionalKey(Schema.String),
});
export type DesktopScreenWindow = typeof DesktopScreenWindow.Type;

export const DesktopScreenCaptureErrorCode = Schema.Literals([
  "screen_recording_permission_required",
  "window_not_found",
  "display_not_found",
  "capture_failed",
  "unsupported_platform",
]);
export type DesktopScreenCaptureErrorCode = typeof DesktopScreenCaptureErrorCode.Type;

export const ClubToolHostAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("dm_task_owner_session") }),
  Schema.Struct({
    kind: Schema.Literal("hub_delegation_token"),
    resource: Schema.NonEmptyString,
    scope: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({
    kind: Schema.Literal("open_dm"),
    agentId: Schema.NonEmptyString,
    targetAgentId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("handoff_dm_task"),
    agentId: Schema.NonEmptyString,
    targetAgentId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("hub"),
    agentId: Schema.NonEmptyString,
    request: hubOperation,
  }),
  Schema.Struct({
    kind: Schema.Literal("desktop_screen_list"),
    triggerReauthorize: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("desktop_screen_capture"),
    windowId: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    appName: Schema.optionalKey(Schema.NonEmptyString),
    displayId: Schema.optionalKey(Schema.NonEmptyString),
    maxWidth: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 3840 })),
    ),
    maxHeight: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 240, maximum: 2160 })),
    ),
    outputDir: Schema.NonEmptyString,
    triggerReauthorize: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ClubToolHostAction = typeof ClubToolHostAction.Type;

export const ClubToolHostResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("hub_token"), token: Schema.NonEmptyString }),
  Schema.Struct({
    status: Schema.Literal("approved"),
    ownerSession: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({ status: Schema.Literal("hub_result"), data: Schema.Json }),
  Schema.Struct({
    status: Schema.Literal("hub_error"),
    httpStatus: Schema.Int,
    message: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("desktop_screen_list"),
    platform: Schema.String,
    screens: Schema.Array(DesktopScreenDisplay),
    windows: Schema.Array(DesktopScreenWindow),
  }),
  Schema.Struct({
    status: Schema.Literal("desktop_screen_capture"),
    path: Schema.NonEmptyString,
    width: Schema.Int,
    height: Schema.Int,
    sizeBytes: Schema.Int,
    targetKind: Schema.Literals(["window", "screen"]),
    windowId: Schema.optionalKey(Schema.Int),
    title: Schema.String,
    appName: Schema.optionalKey(Schema.String),
    displayId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("desktop_screen_error"),
    code: DesktopScreenCaptureErrorCode,
    message: Schema.String,
    reauthorizationPrompted: Schema.optionalKey(Schema.Boolean),
    requiresRestart: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
]);
export type ClubToolHostResult = typeof ClubToolHostResult.Type;
