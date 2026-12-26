import {
  DesktopScreenCaptureErrorCode,
  DesktopScreenDisplay,
  DesktopScreenWindow,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DesktopBrowserChannel from "../../../preview/DesktopBrowserChannel.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export class DesktopCaptureToolError extends Schema.TaggedError<DesktopCaptureToolError>()(
  "DesktopCaptureToolError",
  {
    code: DesktopScreenCaptureErrorCode,
    message: Schema.String,
    reauthorizationPrompted: Schema.optionalKey(Schema.Boolean),
    requiresRestart: Schema.optionalKey(Schema.Boolean),
  },
) {}

const DesktopCaptureResult = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("list_windows"),
    platform: Schema.String,
    screens: Schema.Array(DesktopScreenDisplay),
    windows: Schema.Array(DesktopScreenWindow),
  }),
  Schema.Struct({
    action: Schema.Literal("capture"),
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
]);

const DesktopCaptureTool = Tool.make("desktop_capture", {
  description:
    "List desktop windows/displays or capture one to PNG via the Club desktop app (Owner sessions only). Read the returned path to inspect the image.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list_windows", "capture"]),
    windowId: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    appName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    displayId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    maxWidth: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 3840 })),
    ),
    maxHeight: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 240, maximum: 2160 })),
    ),
    triggerReauthorize: Schema.optionalKey(Schema.Boolean),
  }),
  success: DesktopCaptureResult,
  failure: Schema.Union([DesktopCaptureToolError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DesktopBrowserChannel.DesktopBrowserChannel,
    ServerConfig.ServerConfig,
  ],
})
  .annotate(Tool.Title, "Capture desktop")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DesktopCaptureToolkit = Toolkit.make(DesktopCaptureTool);
