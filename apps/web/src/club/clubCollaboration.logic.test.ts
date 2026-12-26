import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type ClubAgent,
  type ClubTurnDelivery,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";
import {
  collectClubActivityDeliveries,
  partitionClubUserDeliveries,
  resolveClubActivityRun,
  resolveClubInjectedInput,
  resolveClubInjectedSourceText,
  resolveClubInterruptTargets,
  resolveClubTaskMembers,
  shouldShowClubTimelineStatusRow,
} from "./clubCollaboration.logic";

const ENV_ID = EnvironmentId.make("env-local");

const agent = (name: string, avatarUrl = ""): ClubAgent => ({
  name,
  avatarUrl,
  description: "",
  defaultProjectId: null,
  modelSelection: null,
});

const shell = (overrides: {
  id: string;
  title?: string;
  createdAt?: string;
  deletedAt?: string | null;
  archivedAt?: string | null;
  working?: boolean;
  club?: EnvironmentThreadShell["club"];
}): EnvironmentThreadShell =>
  ({
    id: ThreadId.make(overrides.id),
    environmentId: ENV_ID,
    title: overrides.title ?? overrides.id,
    createdAt: overrides.createdAt ?? "2026-11-25T10:00:00.000Z",
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    club: overrides.club,
    runtime: overrides.working ? { status: "running" } : { status: "idle" },
  }) as unknown as EnvironmentThreadShell;

const delivery = (
  agentId: string,
  threadId: string,
  publicProjection = true,
): ClubTurnDelivery => ({
  agentId,
  threadId: ThreadId.make(threadId),
  messageId: MessageId.make(`msg:${agentId}`),
  ...(publicProjection ? { publicProjection: true } : {}),
});

describe("clubCollaboration.logic", () => {
  it("L1 单人任务不展示行内接收条；带同伴开局（clubPublication）与用户多点名不重复挂状态卡", () => {
    const primary = delivery("kobe", "task-1", false);
    const companion = delivery("xiaoa", "club-participant:task-1:xiaoa", true);

    expect(
      partitionClubUserDeliveries({
        deliveries: [primary],
        primaryAgentId: "kobe",
        skipInlineStrip: false,
      }),
    ).toEqual({ inlineStrip: [], belowRow: [primary] });

    // 开局带同伴（clubPublication，发话者为 kobe）：行内只展示被点名的同伴，主责保留普通回退路径，不重复挂同伴状态卡。
    expect(
      partitionClubUserDeliveries({
        deliveries: [primary, companion],
        primaryAgentId: "kobe",
        senderAgentId: "kobe",
        skipInlineStrip: false,
      }),
    ).toEqual({ inlineStrip: [companion], belowRow: [primary] });

    // 用户直接点名多位 Agent：行内展示全部接收对象，行下不再重复渲染公开投影状态卡。
    expect(
      partitionClubUserDeliveries({
        deliveries: [primary, companion],
        primaryAgentId: "kobe",
        skipInlineStrip: false,
      }),
    ).toEqual({ inlineStrip: [primary, companion], belowRow: [] });

    // 加入协作透明提示跳过用户侧行内接收条。
    expect(
      partitionClubUserDeliveries({
        deliveries: [companion],
        primaryAgentId: "kobe",
        skipInlineStrip: true,
      }),
    ).toEqual({ inlineStrip: [], belowRow: [companion] });

    // 非公开投影的历史回退投递仍保留行下渲染入口。
    const legacyCompanion = delivery("xiaoa", "club-participant:task-1:xiaoa", false);
    expect(
      partitionClubUserDeliveries({
        deliveries: [primary, legacyCompanion],
        primaryAgentId: "kobe",
        skipInlineStrip: false,
      }),
    ).toEqual({ inlineStrip: [primary, legacyCompanion], belowRow: [legacyCompanion] });

    // 协作者中途公开派活给主责时，行内条应展示主责接收对象且不重复挂载行下状态卡。
    expect(
      partitionClubUserDeliveries({
        deliveries: [primary],
        primaryAgentId: "kobe",
        senderAgentId: "xiaoa",
        skipInlineStrip: false,
      }),
    ).toEqual({ inlineStrip: [primary], belowRow: [] });

    // 主责中途公开派活给同伴时，行内条只展示目标同伴且不重复挂载行下状态卡。
    expect(
      partitionClubUserDeliveries({
        deliveries: [companion],
        primaryAgentId: "kobe",
        senderAgentId: "kobe",
        skipInlineStrip: false,
      }),
    ).toEqual({ inlineStrip: [companion], belowRow: [] });
  });

  it("resolveClubInterruptTargets 收集主责与并行运行中的协作者线程，跳过空闲/已删/其他任务", () => {
    const task = shell({
      id: "task-1",
      working: true,
      club: { kind: "task", agentId: "ajiang" },
    });
    const runningPeer = shell({
      id: "club-participant:task-1:kobe",
      working: true,
      club: { kind: "participant", agentId: "kobe", sourceThreadId: ThreadId.make("task-1") },
    });
    const idlePeer = shell({
      id: "club-participant:task-1:alice",
      working: false,
      club: { kind: "participant", agentId: "alice", sourceThreadId: ThreadId.make("task-1") },
    });
    const deletedPeer = shell({
      id: "club-participant:task-1:deleted",
      working: true,
      deletedAt: "2026-11-25T10:05:00.000Z",
      club: { kind: "participant", agentId: "deleted", sourceThreadId: ThreadId.make("task-1") },
    });
    const otherTaskPeer = shell({
      id: "club-participant:task-2:bob",
      working: true,
      club: { kind: "participant", agentId: "bob", sourceThreadId: ThreadId.make("task-2") },
    });

    // 主责与协作者并行运行时，全部纳入中断目标且主责排首位。
    expect(
      resolveClubInterruptTargets({
        task,
        canInterruptPrimary: true,
        allThreads: [task, runningPeer, idlePeer, deletedPeer, otherTaskPeer],
      }),
    ).toEqual([ThreadId.make("task-1"), ThreadId.make("club-participant:task-1:kobe")]);

    // 主责空闲、仅协作者在跑时，仍可一键停止运行中的协作者。
    expect(
      resolveClubInterruptTargets({
        task,
        canInterruptPrimary: false,
        allThreads: [task, runningPeer, idlePeer],
      }),
    ).toEqual([ThreadId.make("club-participant:task-1:kobe")]);

    // 非 Club 任务仅按主责自身中断能力返回。
    const dm = shell({ id: "dm-1", working: true, club: { kind: "dm", agentId: "ajiang" } });
    expect(
      resolveClubInterruptTargets({
        task: dm,
        canInterruptPrimary: true,
        allThreads: [dm, runningPeer],
      }),
    ).toEqual([ThreadId.make("dm-1")]);
  });

  it("resolveClubTaskMembers 始终保留原主责首位，并按创建时间附加协作者与独立运行态", () => {
    const task = shell({
      id: "task-1",
      title: "主任务",
      working: false,
      club: { kind: "task", agentId: "ajiang" },
    });
    const kobe = shell({
      id: "club-participant:task-1:kobe",
      title: "Kobe",
      createdAt: "2026-11-25T10:02:00.000Z",
      working: true,
      club: { kind: "participant", agentId: "kobe", sourceThreadId: ThreadId.make("task-1") },
    });
    const early = shell({
      id: "club-participant:task-1:alice",
      title: "Alice",
      createdAt: "2026-11-25T10:01:00.000Z",
      working: false,
      club: { kind: "participant", agentId: "alice", sourceThreadId: ThreadId.make("task-1") },
    });
    const deleted = shell({
      id: "club-participant:task-1:deleted",
      title: "Deleted",
      deletedAt: "2026-11-25T10:03:00.000Z",
      club: { kind: "participant", agentId: "deleted", sourceThreadId: ThreadId.make("task-1") },
    });
    const otherTaskPeer = shell({
      id: "club-participant:task-2:bob",
      title: "Bob",
      club: { kind: "participant", agentId: "bob", sourceThreadId: ThreadId.make("task-2") },
    });

    const members = resolveClubTaskMembers({
      task,
      allThreads: [task, kobe, early, deleted, otherTaskPeer],
      clubAgents: {
        ajiang: agent("A酱", "/a.png"),
        kobe: agent("Kobe", "/k.png"),
        alice: agent("Alice", "/al.png"),
      },
    });

    expect(members.map((m) => [m.agentId, m.role, m.running, m.name])).toEqual([
      ["ajiang", "primary", false, "A酱"],
      ["alice", "collaborator", false, "Alice"],
      ["kobe", "collaborator", true, "Kobe"],
    ]);
  });

  it("页尾过程气泡保底纳入主责线程、合并协作者投递去重，并在二次加入无新提示消息时从 participant 会话发现协作者", () => {
    const taskId = ThreadId.make("task-1");
    const participant = shell({
      id: "club-participant:task-1:kobe",
      club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
    });
    expect(
      collectClubActivityDeliveries({
        rowDeliveries: [],
        environmentId: ENV_ID,
        taskThreadId: taskId,
        allThreads: [participant],
      }),
    ).toEqual([
      expect.objectContaining({
        agentId: "kobe",
        threadId: ThreadId.make("club-participant:task-1:kobe"),
        publicProjection: true,
      }),
    ]);

    const primaryThreadId = ThreadId.make("task-15");
    const companion = delivery("xiaoa", "club-participant:task-15:xiaoa", true);

    // 协作者唤醒主责时，消息流里没有主责 delivery，页尾仍需保底挂载主责线程以驱动其活动气泡。
    expect(
      collectClubActivityDeliveries({
        primaryAgentId: "kobe",
        rowDeliveries: [companion],
        environmentId: ENV_ID,
        taskThreadId: primaryThreadId,
        allThreads: [],
      }),
    ).toEqual([
      {
        agentId: "kobe",
        threadId: primaryThreadId,
        messageId: MessageId.make("club-primary-activity:task-15"),
      },
      companion,
    ]);

    // 可见消息中已有主责 delivery 时，复用原条目去重且保持主责首位。
    const explicitPrimary = delivery("kobe", "task-15", false);
    expect(
      collectClubActivityDeliveries({
        primaryAgentId: "kobe",
        rowDeliveries: [companion, explicitPrimary],
        environmentId: ENV_ID,
        taskThreadId: primaryThreadId,
        allThreads: [],
      }),
    ).toEqual([explicitPrimary, companion]);
  });

  it("仅在页尾过程气泡接管活动轮次时隐藏原生 work-live，避免多轮/无 runId 重复并放行审批卡", () => {
    const activeRunId = RunId.make("run:active");
    const newerRunId = RunId.make("run:newer");
    const otherRunId = RunId.make("run:other");
    const queuedRunId = RunId.make("run:queued");
    const run = (id: RunId, status: OrchestrationV2Run["status"]) =>
      ({ id, status }) as unknown as OrchestrationV2Run;

    expect(
      resolveClubActivityRun([run(queuedRunId, "queued"), run(activeRunId, "running")])?.id,
    ).toBe(activeRunId);
    expect(
      resolveClubActivityRun([run(activeRunId, "waiting"), run(newerRunId, "running")])?.id,
    ).toBe(newerRunId);
    expect(
      resolveClubActivityRun([run(otherRunId, "completed"), run(queuedRunId, "queued")])?.id,
    ).toBe(queuedRunId);
    expect(resolveClubActivityRun([run(otherRunId, "completed")])).toBeUndefined();

    const base = {
      compacting: false,
      isCompacting: false,
      isPreparingWorktree: false,
      primaryActivityRunId: activeRunId,
      activeRunIds: new Set([activeRunId, newerRunId]),
    };

    expect(shouldShowClubTimelineStatusRow({ ...base, kind: "thinking" })).toBe(false);
    expect(shouldShowClubTimelineStatusRow({ ...base, kind: "assistant-meta" })).toBe(false);
    expect(
      shouldShowClubTimelineStatusRow({ ...base, kind: "work-live", rowRunId: activeRunId }),
    ).toBe(false);
    // 底部主责气泡已存在时，runless 或活跃工具切换不再叠加原生蓝点胶囊
    expect(shouldShowClubTimelineStatusRow({ ...base, kind: "work-live", rowRunId: null })).toBe(
      false,
    );
    expect(
      shouldShowClubTimelineStatusRow({
        ...base,
        kind: "work-live",
        rowRunId: otherRunId,
        rowActive: true,
      }),
    ).toBe(false);
    expect(
      shouldShowClubTimelineStatusRow({ ...base, kind: "work-live", rowRunId: newerRunId }),
    ).toBe(false);
    // 审批卡必须放行，不能被过滤吞掉
    expect(
      shouldShowClubTimelineStatusRow({
        ...base,
        kind: "work-live",
        rowRunId: activeRunId,
        rowActive: true,
        isPendingApproval: true,
      }),
    ).toBe(true);
    // 底部无主责活动气泡时仍保留原生提示作为兜底
    expect(
      shouldShowClubTimelineStatusRow({
        ...base,
        kind: "work-live",
        rowRunId: activeRunId,
        primaryActivityRunId: undefined,
      }),
    ).toBe(true);
    expect(
      shouldShowClubTimelineStatusRow({ ...base, kind: "work-live", rowRunId: otherRunId }),
    ).toBe(true);
    expect(shouldShowClubTimelineStatusRow({ ...base, kind: "working" })).toBe(false);
    expect(shouldShowClubTimelineStatusRow({ ...base, kind: "working", compacting: true })).toBe(
      true,
    );
    expect(
      shouldShowClubTimelineStatusRow({ ...base, kind: "working", isPreparingWorktree: true }),
    ).toBe(true);
    expect(shouldShowClubTimelineStatusRow({ ...base, kind: "turn-fold" })).toBe(true);
  });

  it("在协作者会话中定位公开分工与公开发言触发回复的注入原文", () => {
    const taskId = ThreadId.make("task-1");
    const participant = {
      kind: "participant" as const,
      agentId: "helper",
      sourceThreadId: taskId,
    };
    const context = {
      version: 1 as const,
      records: [],
      clubAgentInput: {
        senderName: "主责",
        publicReply: true,
        publicMessageId: MessageId.make("msg-public"),
        requiresReply: true,
      },
    };
    // 缺 publicItemId 时（dispatch 或历史 reply 记录）回退到 club-input:<publicMessageId>。
    expect(resolveClubInjectedInput({ text: "", context, club: participant })).toEqual({
      senderName: "主责",
      source: { threadId: taskId, itemId: "club-input:msg-public" },
    });
    // 服务端记录了 publicItemId 时（如 reply 对应的 assistant_message），直接指向真实 turn_item_id。
    expect(
      resolveClubInjectedInput({
        text: "",
        context: {
          version: 1,
          records: [],
          clubAgentInput: {
            ...context.clubAgentInput,
            publicItemId: TurnItemId.make("club-public-reply:assistant-1"),
          },
        },
        club: participant,
      }),
    ).toEqual({
      senderName: "主责",
      source: { threadId: taskId, itemId: "club-public-reply:assistant-1" },
    });
    // 原文提取同时支持 dispatch(user_message) 与 reply(assistant_message)，拒绝其他 item 类型。
    expect(
      resolveClubInjectedSourceText({
        type: "user_message",
        text: "请先完成 A 部分",
      } as OrchestrationV2TurnItem),
    ).toBe("请先完成 A 部分");
    expect(
      resolveClubInjectedSourceText({
        type: "assistant_message",
        text: "请帮我审计这段改动",
      } as OrchestrationV2TurnItem),
    ).toBe("请帮我审计这段改动");
    expect(
      resolveClubInjectedSourceText({
        type: "reasoning",
        text: "内部思考",
      } as OrchestrationV2TurnItem),
    ).toBeUndefined();
    // 自带正文的定向投递直接展示正文，不再回查任务线程。
    expect(resolveClubInjectedInput({ text: "请补测试", context, club: participant })).toEqual({
      senderName: "主责",
      source: null,
    });
    expect(
      resolveClubInjectedInput({
        text: "",
        context: { version: 1, records: [] },
        club: participant,
      }),
    ).toBeNull();
  });
});
