import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { deriveClubDirectWorkRecords } from "./clubAgentWork.logic";

const ts = (iso: string) => DateTime.makeUnsafe(iso);

function makeProjection(input: {
  runs: ReadonlyArray<{
    id: string;
    userMessageId: string;
    startedAt: string;
    completedAt: string;
  }>;
  turnItems: ReadonlyArray<Record<string, unknown>>;
}) {
  return {
    messages: input.runs.map((run) => ({
      id: MessageId.make(run.userMessageId),
      role: "user" as const,
    })),
    runs: input.runs.map((run) => ({
      id: RunId.make(run.id),
      userMessageId: MessageId.make(run.userMessageId),
      status: "completed" as const,
      startedAt: ts(run.startedAt),
      workStartedAt: ts(run.startedAt),
      completedAt: ts(run.completedAt),
    })),
    turnItems: input.turnItems.map((item, idx) => ({
      id: TurnItemId.make(`item-${idx}`),
      threadId: ThreadId.make("dm-kobe"),
      status: "completed" as const,
      updatedAt: ts("2026-11-25T10:10:00.000Z"),
      ...item,
    })),
  } as unknown as Parameters<typeof deriveClubDirectWorkRecords>[0];
}

describe("deriveClubDirectWorkRecords", () => {
  it("不把 Codex 的普通命令行查询、网页检索或通用工具调用泄露为直接工作记录", () => {
    const projection = makeProjection({
      runs: [
        {
          id: "run-shell-qa",
          userMessageId: "msg-1",
          startedAt: "2026-11-25T10:11:00.000Z",
          completedAt: "2026-11-25T10:11:15.000Z",
        },
        {
          id: "run-search-qa",
          userMessageId: "msg-2",
          startedAt: "2026-11-25T10:12:00.000Z",
          completedAt: "2026-11-25T10:12:10.000Z",
        },
      ],
      turnItems: [
        {
          runId: RunId.make("run-shell-qa"),
          type: "command_execution",
          command: "git status --short",
          title: "git status",
        },
        {
          runId: RunId.make("run-search-qa"),
          type: "web_search",
          title: "Search docs",
        },
      ],
    });

    expect(deriveClubDirectWorkRecords(projection)).toEqual([]);
  });

  it("显式调用 club_work_title 或产生实质文件修改时正常收录，并排除已建任务的轮次", () => {
    const projection = makeProjection({
      runs: [
        {
          id: "run-titled",
          userMessageId: "msg-titled",
          startedAt: "2026-11-25T10:20:00.000Z",
          completedAt: "2026-11-25T10:21:00.000Z",
        },
        {
          id: "run-edit",
          userMessageId: "msg-edit",
          startedAt: "2026-11-25T10:22:00.000Z",
          completedAt: "2026-11-25T10:23:00.000Z",
        },
        {
          id: "run-task",
          userMessageId: "msg-task",
          startedAt: "2026-11-25T10:24:00.000Z",
          completedAt: "2026-11-25T10:25:00.000Z",
        },
      ],
      turnItems: [
        {
          runId: RunId.make("run-titled"),
          type: "command_execution",
          command: "npm run deploy",
          title: "npm run deploy",
        },
        {
          runId: RunId.make("run-titled"),
          type: "dynamic_tool",
          toolName: "club_work_title",
          input: { title: "同步 UAT 环境配置" },
        },
        {
          runId: RunId.make("run-edit"),
          type: "file_change",
          fileName: "apps/web/src/club/ClubAgentWork.tsx",
        },
        {
          runId: RunId.make("run-task"),
          type: "file_change",
          fileName: "README.md",
        },
        {
          runId: RunId.make("run-task"),
          type: "dynamic_tool",
          toolName: "club_task_create",
        },
      ],
    });

    const records = deriveClubDirectWorkRecords(projection);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      messageId: MessageId.make("msg-titled"),
      title: "同步 UAT 环境配置",
      icon: "command",
    });
    expect(records[1]).toMatchObject({
      messageId: MessageId.make("msg-edit"),
      title: "Update ClubAgentWork.tsx",
      icon: "edit",
    });
  });

  it("无 club_work_title 时按实际工具动作与关键参数自动归纳标题，并跳过未发出的确认拦截", () => {
    const projection = makeProjection({
      runs: [
        {
          id: "run-group-mention",
          userMessageId: "msg-group-mention",
          startedAt: "2026-11-25T10:30:00.000Z",
          completedAt: "2026-11-25T10:30:02.000Z",
        },
        {
          id: "run-dm-person",
          userMessageId: "msg-dm-person",
          startedAt: "2026-11-25T10:31:00.000Z",
          completedAt: "2026-11-25T10:31:02.000Z",
        },
        {
          id: "run-send-rejected",
          userMessageId: "msg-send-rejected",
          startedAt: "2026-11-25T10:32:00.000Z",
          completedAt: "2026-11-25T10:32:02.000Z",
        },
        {
          id: "run-multi-edit",
          userMessageId: "msg-multi-edit",
          startedAt: "2026-11-25T10:33:00.000Z",
          completedAt: "2026-11-25T10:33:05.000Z",
        },
        {
          id: "run-finish",
          userMessageId: "msg-finish",
          startedAt: "2026-11-25T10:34:00.000Z",
          completedAt: "2026-11-25T10:34:02.000Z",
        },
      ],
      turnItems: [
        {
          runId: RunId.make("run-group-mention"),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__club_send_message",
          input: {
            target: "group",
            group: "club开发群",
            mentionNames: ["乐迪"],
            text: "@乐迪 你好",
          },
          output: {
            status: "sent",
            target: "group",
            resolvedGroup: { id: "r-1", name: "club开发群" },
            resolvedMentions: [{ actorKind: "agent", actorId: "a-1", name: "Claude-乐迪" }],
          },
        },
        {
          runId: RunId.make("run-dm-person"),
          type: "dynamic_tool",
          toolName: "club_send_message",
          input: { target: "person", person: "张三", text: "明早开会" },
          output: JSON.stringify({
            status: "sent",
            target: "person",
            resolvedPerson: { id: "u-1", name: "张三", account: "zhangsan" },
          }),
        },
        {
          runId: RunId.make("run-send-rejected"),
          type: "dynamic_tool",
          toolName: "club_send_message",
          input: {
            target: "group",
            group: "club开发群",
            mentionNames: ["乐弟"],
            text: "@乐弟 你好",
          },
          output: { status: "needs_confirmation", sent: false, reason: "mention_not_found" },
        },
        {
          runId: RunId.make("run-multi-edit"),
          type: "file_change",
          fileName: "apps/server/src/a.ts",
        },
        {
          runId: RunId.make("run-multi-edit"),
          type: "file_change",
          fileName: "apps/server/src/b.ts",
        },
        {
          runId: RunId.make("run-finish"),
          type: "dynamic_tool",
          toolName: "club_task_finish",
          input: { action: "complete", taskNumber: 12 },
          output: { taskNumber: 12, status: "completed" },
        },
      ],
    });

    const records = deriveClubDirectWorkRecords(projection);
    expect(records).toEqual([
      expect.objectContaining({
        messageId: MessageId.make("msg-group-mention"),
        title: "@Claude-乐迪 in “club开发群”",
        icon: "message",
      }),
      expect.objectContaining({
        messageId: MessageId.make("msg-dm-person"),
        title: "DM 张三",
        icon: "message",
      }),
      expect.objectContaining({
        messageId: MessageId.make("msg-multi-edit"),
        title: "Update 2 files, including a.ts",
        icon: "edit",
      }),
      expect.objectContaining({
        messageId: MessageId.make("msg-finish"),
        title: "Accept task #12",
        icon: "done",
      }),
    ]);
  });

  it("ignores internal DM wake runs and club_task_track calls", () => {
    const base = makeProjection({
      runs: [
        {
          id: "run-wake",
          userMessageId: "msg-wake",
          startedAt: "2026-11-25T10:11:00.000Z",
          completedAt: "2026-11-25T10:11:05.000Z",
        },
        {
          id: "run-track",
          userMessageId: "msg-track",
          startedAt: "2026-11-25T10:12:00.000Z",
          completedAt: "2026-11-25T10:12:05.000Z",
        },
      ],
      turnItems: [
        {
          runId: RunId.make("run-wake"),
          type: "file_change",
          fileName: "ignored.ts",
        },
        {
          runId: RunId.make("run-track"),
          type: "dynamic_tool",
          toolName: "club_task_track",
        },
      ],
    });
    const projection = {
      ...base,
      messages: [
        {
          id: MessageId.make("msg-wake"),
          role: "user" as const,
          context: {
            version: 1 as const,
            records: [],
            clubInternalWake: { kind: "task_tracking" as const, trackingId: "track:1" },
          },
        },
        { id: MessageId.make("msg-track"), role: "user" as const },
      ],
    } as unknown as Parameters<typeof deriveClubDirectWorkRecords>[0];
    expect(deriveClubDirectWorkRecords(projection)).toEqual([]);
  });

  it("derives concise work titles for club_group_manage and skips needs_confirmation", () => {
    const projection = makeProjection({
      runs: [
        {
          id: "run-create",
          userMessageId: "msg-create",
          startedAt: "2026-11-25T10:40:00.000Z",
          completedAt: "2026-11-25T10:40:02.000Z",
        },
        {
          id: "run-invite",
          userMessageId: "msg-invite",
          startedAt: "2026-11-25T10:41:00.000Z",
          completedAt: "2026-11-25T10:41:02.000Z",
        },
        {
          id: "run-confirm",
          userMessageId: "msg-confirm",
          startedAt: "2026-11-25T10:42:00.000Z",
          completedAt: "2026-11-25T10:42:02.000Z",
        },
      ],
      turnItems: [
        {
          runId: RunId.make("run-create"),
          type: "dynamic_tool",
          toolName: "club_group_manage",
          input: { action: "create", name: "发布联调群" },
          output: { room: { id: "g1" } },
        },
        {
          runId: RunId.make("run-invite"),
          type: "dynamic_tool",
          toolName: "club_group_manage",
          input: {
            action: "add_members",
            group: "发布联调群",
            personNames: ["张三"],
            agentNames: ["小测"],
          },
          output: { members: [{}, {}] },
        },
        {
          runId: RunId.make("run-confirm"),
          type: "dynamic_tool",
          toolName: "club_group_manage",
          input: { action: "add_members", group: "发布联调群", personNames: ["张散"] },
          output: { status: "needs_confirmation", applied: false },
        },
      ],
    });
    expect(deriveClubDirectWorkRecords(projection)).toEqual([
      expect.objectContaining({
        messageId: MessageId.make("msg-create"),
        title: "Create group “发布联调群”",
        icon: "message",
      }),
      expect.objectContaining({
        messageId: MessageId.make("msg-invite"),
        title: "Invite 2 group members",
        icon: "tool",
      }),
    ]);
  });
});
