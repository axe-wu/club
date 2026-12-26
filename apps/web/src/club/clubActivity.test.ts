import * as DateTime from "effect/DateTime";
import {
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveClubRunWorkEntries,
  formatClubLiveWorkLabel,
  selectClubLiveWorkEntry,
} from "./clubActivity";
import { activeRetryCountdownWindow } from "../components/chat/TimelineWorkGroupRows.logic";

const THREAD_ID = ThreadId.make("club-activity-thread");
const RUN_ID = RunId.make("club-activity-run");
const NOW = DateTime.makeUnsafe("2026-11-22T08:00:00.000Z");

function projectedItem(
  type: string,
  fields: Record<string, unknown>,
  position = 0,
): OrchestrationV2ProjectedTurnItem {
  const id = TurnItemId.make((fields.id as string | undefined) ?? `${type}-${position}`);
  return {
    position,
    sourceThreadId: THREAD_ID,
    sourceItemId: id,
    visibility: "local",
    item: {
      id,
      threadId: THREAD_ID,
      runId: RUN_ID,
      nodeId: null,
      status: "running",
      startedAt: NOW,
      updatedAt: NOW,
      completedAt: null,
      type,
      ...fields,
    },
  } as unknown as OrchestrationV2ProjectedTurnItem;
}

describe("clubActivity", () => {
  it("优先展示当前运行中的工具步骤，并将英文动词映射为中文", () => {
    const entries = deriveClubRunWorkEntries(
      [
        projectedItem("reasoning", {
          id: "thought-1",
          text: "**分析构建状态**\n先检查类型与测试。",
          status: "completed",
        }),
        projectedItem(
          "command_execution",
          {
            id: "cmd-1",
            input: "node scripts/check.mjs",
            status: "running",
          },
          1,
        ),
        projectedItem(
          "assistant_message",
          {
            id: "reply-1",
            messageId: "msg-1",
            text: "忽略正文",
            streaming: true,
          },
          2,
        ),
      ],
      RUN_ID,
    );

    expect(entries).toHaveLength(2);
    const live = selectClubLiveWorkEntry(entries, "running");
    expect(live?.entry.id).toBe("cmd-1");
    expect(live?.active).toBe(true);
    expect(formatClubLiveWorkLabel(live!.entry, undefined, live!.active)).toBe("正在运行 node");
  });

  it("仅有思考项时展示思考首行标题，无正文时回退到正在思考", () => {
    const withHeading = deriveClubRunWorkEntries(
      [
        projectedItem("reasoning", {
          id: "thought-heading",
          text: '**Initial hypothesis: new "adhesive compact"**\nMore details...',
          status: "running",
        }),
      ],
      RUN_ID,
    );
    const liveHeading = selectClubLiveWorkEntry(withHeading, "running");
    expect(formatClubLiveWorkLabel(liveHeading!.entry, undefined, true)).toBe(
      'Initial hypothesis: new "adhesive compact"',
    );

    const bare = deriveClubRunWorkEntries(
      [
        projectedItem("reasoning", {
          id: "thought-bare",
          text: "",
          status: "running",
        }),
      ],
      RUN_ID,
    );
    const liveBare = selectClubLiveWorkEntry(bare, "running");
    expect(formatClubLiveWorkLabel(liveBare!.entry, undefined, true)).toBe("Thinking…");
  });
  it("run 已结束时不再把滞留的 inProgress request_secret 视为活跃步骤", () => {
    const entries = deriveClubRunWorkEntries(
      [
        projectedItem("dynamic_tool", {
          id: "secret-tool",
          toolName: "mcp__t3-code__request_secret",
          status: "running",
        }),
        projectedItem(
          "command_execution",
          {
            id: "cmd-final",
            input: "pnpm test",
            status: "completed",
          },
          1,
        ),
      ],
      RUN_ID,
    );

    const completedLive = selectClubLiveWorkEntry(entries, "completed");
    expect(completedLive?.active).toBe(false);
    expect(completedLive?.entry.id).toBe("cmd-final");

    const runningLive = selectClubLiveWorkEntry(entries, "running");
    expect(runningLive?.active).toBe(true);
    expect(runningLive?.entry.id).toBe("secret-tool");
  });

  it("桌面 Club 过程条为运行中的重试项提供格式化标签与倒计时窗口，并在恢复后清除", () => {
    const updatedAt = DateTime.makeUnsafe("2026-06-20T00:00:05.000Z");
    const retryRow = projectedItem("error", {
      id: "retry-1",
      title: "Provider retry",
      status: "running",
      updatedAt,
      failure: {
        class: "provider_error",
        message: "Upstream gateway error (502 Bad Gateway).",
        code: "502",
        retryable: true,
      },
      retry: {
        attempt: 2,
        maxAttempts: 5,
        retryDelayMs: 3_500,
      },
    });
    const runningEntries = deriveClubRunWorkEntries([retryRow], RUN_ID);
    const live = selectClubLiveWorkEntry(runningEntries, "running");
    expect(formatClubLiveWorkLabel(live!.entry, undefined, live!.active)).toBe(
      "Retrying provider (2/5)",
    );
    expect(activeRetryCountdownWindow(live?.entry.projectedItem?.item)).toEqual({
      updatedAtMs: DateTime.toEpochMillis(updatedAt),
      retryDelayMs: 3_500,
    });

    const recoveredEntries = deriveClubRunWorkEntries(
      [{ ...retryRow, item: { ...retryRow.item, status: "completed" } }],
      RUN_ID,
    );
    const recoveredLive = selectClubLiveWorkEntry(recoveredEntries, "running");
    expect(activeRetryCountdownWindow(recoveredLive?.entry.projectedItem?.item)).toBeNull();
  });
});
