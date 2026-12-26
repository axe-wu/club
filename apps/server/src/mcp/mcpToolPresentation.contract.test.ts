// @effect-diagnostics nodeBuiltinImport:off -- 校验 toolkits 目录与已注册 MCP 工具展示表保持一致。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import { describe, expect, it } from "vite-plus/test";

import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { ClubToolkit } from "./toolkits/club/tools.ts";
import { DesktopCaptureToolkit } from "./toolkits/desktopCapture/tools.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

const REGISTERED_TOOLKITS = {
  attachment: [AttachmentToolkit],
  club: [ClubToolkit],
  desktopCapture: [DesktopCaptureToolkit],
  device: [DeviceStandardToolkit, DeviceScreenshotToolkit],
  environment: [EnvironmentToolkit],
  html: [HtmlPreviewToolkit, HtmlRenderToolkit],
  issues: [IssuesToolkit],
  message: [MessageToolkit],
  orchestrator: [OrchestratorToolkit],
  preview: [PreviewStandardToolkit, PreviewSnapshotToolkit],
  previewControls: [PreviewControlsToolkit],
  project: [ProjectToolkit],
  pullRequests: [PullRequestsToolkit],
  theme: [ThemeToolkit],
  thread: [ThreadToolkit],
  toolSearch: [ToolSearchToolkit],
  worktree: [WorktreeToolkit],
} as const;

// 内部延迟加载检索元工具不走 T3_MCP_TOOLS 用户文案表。
const EXEMPT_MCP_TOOLS: ReadonlySet<string> = new Set(["tool_search"]);

describe("MCP tool presentation contract", () => {
  it("covers every toolkit directory under apps/server/src/mcp/toolkits", () => {
    const toolkitsDir = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "toolkits",
    );
    const directories = NodeFS.readdirSync(toolkitsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted();
    expect(directories).toEqual(Object.keys(REGISTERED_TOOLKITS).toSorted());
  });

  it("registers every MCP toolkit tool in T3_MCP_TOOL_NAMES unless explicitly exempt", () => {
    const missing: Array<string> = [];
    for (const toolkits of Object.values(REGISTERED_TOOLKITS)) {
      for (const toolkit of toolkits) {
        for (const name of Object.keys(toolkit.tools)) {
          if (!EXEMPT_MCP_TOOLS.has(name) && !T3_MCP_TOOL_NAMES.has(name)) {
            missing.push(name);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
