import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../../../config.ts";
import * as DesktopBrowserChannel from "../../../preview/DesktopBrowserChannel.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopCaptureToolError, DesktopCaptureToolkit } from "./tools.ts";

const DESKTOP_CAPTURE_TIMEOUT = "15 seconds";

const desktopHostUnavailable = (message: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message,
  });

export const layer = McpToolAccess.toLayer(DesktopCaptureToolkit, {
  desktop_capture: McpToolAccess.readsAsOwnerDesktopCaller(
    Effect.fn("McpDesktopCapture.desktop_capture")(function* (params) {
      const desktop = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      if (!desktop.available) {
        return yield* desktopHostUnavailable(
          "Desktop screen capture is unavailable because no Club desktop app is connected to this server (for example, on a headless or remote server).",
        );
      }

      if (params.action === "list_windows") {
        const result = yield* desktop.requestClubAction(
          {
            kind: "desktop_screen_list",
            ...(params.triggerReauthorize !== undefined
              ? { triggerReauthorize: params.triggerReauthorize }
              : {}),
          },
          { timeout: DESKTOP_CAPTURE_TIMEOUT },
        );
        if (result.status === "desktop_screen_list") {
          return {
            action: "list_windows" as const,
            platform: result.platform,
            screens: result.screens,
            windows: result.windows,
          };
        }
        if (result.status === "desktop_screen_error") {
          return yield* new DesktopCaptureToolError({
            code: result.code,
            message: result.message,
            ...(result.reauthorizationPrompted !== undefined
              ? { reauthorizationPrompted: result.reauthorizationPrompted }
              : {}),
            ...(result.requiresRestart !== undefined
              ? { requiresRestart: result.requiresRestart }
              : {}),
          });
        }
        return yield* desktopHostUnavailable(
          "Desktop screen capture is currently unavailable because the Club desktop host did not respond.",
        );
      }

      const config = yield* ServerConfig.ServerConfig;
      const result = yield* desktop.requestClubAction(
        {
          kind: "desktop_screen_capture",
          outputDir: config.browserArtifactsDir,
          ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
          ...(params.appName !== undefined ? { appName: params.appName } : {}),
          ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
          ...(params.maxWidth !== undefined ? { maxWidth: params.maxWidth } : {}),
          ...(params.maxHeight !== undefined ? { maxHeight: params.maxHeight } : {}),
          ...(params.triggerReauthorize !== undefined
            ? { triggerReauthorize: params.triggerReauthorize }
            : {}),
        },
        { timeout: DESKTOP_CAPTURE_TIMEOUT },
      );

      if (result.status === "desktop_screen_capture") {
        return {
          action: "capture" as const,
          path: result.path,
          width: result.width,
          height: result.height,
          sizeBytes: result.sizeBytes,
          targetKind: result.targetKind,
          ...(result.windowId !== undefined ? { windowId: result.windowId } : {}),
          title: result.title,
          ...(result.appName !== undefined ? { appName: result.appName } : {}),
          ...(result.displayId !== undefined ? { displayId: result.displayId } : {}),
        };
      }
      if (result.status === "desktop_screen_error") {
        return yield* new DesktopCaptureToolError({
          code: result.code,
          message: result.message,
          ...(result.reauthorizationPrompted !== undefined
            ? { reauthorizationPrompted: result.reauthorizationPrompted }
            : {}),
          ...(result.requiresRestart !== undefined
            ? { requiresRestart: result.requiresRestart }
            : {}),
        });
      }
      return yield* desktopHostUnavailable(
        "Desktop screen capture is currently unavailable because the Club desktop host did not respond.",
      );
    }),
  ),
});
