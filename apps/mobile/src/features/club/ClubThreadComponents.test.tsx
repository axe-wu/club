import { EnvironmentId, MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: ({ children, style }: { children?: ReactNode; style?: Record<string, unknown> }) => (
    <div data-style={style ? JSON.stringify(style) : undefined}>{children}</div>
  ),
  ScrollView: ({ children, style }: { children?: ReactNode; style?: Record<string, unknown> }) => (
    <div data-scroll-view="true" data-style={style ? JSON.stringify(style) : undefined}>
      {children}
    </div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: vi.fn() }),
  },
  Linking: {
    openURL: vi.fn().mockResolvedValue(undefined),
  },
  StyleSheet: {
    hairlineWidth: 1,
    create: <T,>(styles: T) => styles,
  },
}));

vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
}));

vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(),
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));

vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => <div data-menu="true">{children}</div>,
}));

vi.mock("../../lib/copyTextWithHaptic", () => ({
  copyTextWithHaptic: vi.fn(),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    style,
    numberOfLines,
  }: {
    children?: ReactNode;
    style?: Record<string, unknown>;
    numberOfLines?: number;
  }) => (
    <span
      data-number-of-lines={numberOfLines !== undefined ? String(numberOfLines) : undefined}
      data-text-style={style ? JSON.stringify(style) : undefined}
    >
      {children}
    </span>
  ),
}));

vi.mock("../../lib/uuid", () => ({
  uuidv4: () => "00000000-0000-4000-8000-000000000001",
}));

vi.mock("../../components/ui/Dialog", () => ({
  alert: vi.fn(),
}));

vi.mock("./ClubAvatarView", () => ({
  ClubAvatar: ({ name, size }: { name: string; size: number }) => (
    <span data-avatar-name={name} data-avatar-size={String(size)} />
  ),
}));

vi.mock("../threads/AssistantMarkdown", () => ({
  ClubStandaloneMarkdownContent: ({ markdown }: { markdown: string }) => (
    <div data-club-markdown="true">{markdown}</div>
  ),
}));

const {
  atomValues,
  visibleThreadShellsAtomToken,
  threadShellAtoms,
  quietThreadAtoms,
  timelineVisibleTurnItemsAtoms,
  interruptTurnSpy,
  forkFromRunSpy,
} = vi.hoisted(() => ({
  atomValues: new Map<unknown, unknown>(),
  visibleThreadShellsAtomToken: Symbol("visibleThreadShellsAtom"),
  threadShellAtoms: new Map<string, symbol>(),
  quietThreadAtoms: new Map<string, symbol>(),
  timelineVisibleTurnItemsAtoms: new Map<string, symbol>(),
  interruptTurnSpy: vi.fn().mockResolvedValue({ _tag: "Success", value: undefined }),
  forkFromRunSpy: vi.fn().mockResolvedValue({ _tag: "Success", value: undefined }),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => atomValues.get(atom),
}));

vi.mock("../../state/queries", () => ({
  useClubPrivateNote: () => ({ data: undefined, isPending: false }),
}));

vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    quietThreadAtom: (ref: { environmentId: string; threadId: string }) => {
      const key = `${ref.environmentId}:${ref.threadId}`;
      let token = quietThreadAtoms.get(key);
      if (!token) {
        token = Symbol(`quiet:${key}`);
        quietThreadAtoms.set(key, token);
      }
      return token;
    },
    timelineVisibleTurnItemsAtom: (ref: { environmentId: string; threadId: string }) => {
      const key = `${ref.environmentId}:${ref.threadId}`;
      let token = timelineVisibleTurnItemsAtoms.get(key);
      if (!token) {
        token = Symbol(`liveItems:${key}`);
        timelineVisibleTurnItemsAtoms.set(key, token);
      }
      return token;
    },
  },
  environmentThreadShells: {
    visibleThreadShellsAtom: visibleThreadShellsAtomToken,
    threadShellAtom: (ref: { environmentId: string; threadId: string }) => {
      const key = `${ref.environmentId}:${ref.threadId}`;
      let token = threadShellAtoms.get(key);
      if (!token) {
        token = Symbol(key);
        threadShellAtoms.set(key, token);
      }
      return token;
    },
  },
  threadEnvironment: {
    forkFromRun: "forkFromRun",
    interruptTurn: "interruptTurn",
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: unknown) => (cmd === "interruptTurn" ? interruptTurnSpy : forkFromRunSpy),
}));

vi.mock("../../state/v2-item-support", () => ({
  useV2ItemSupport: () => ({ providerSession: undefined }),
}));

const selectDetailSpy = vi.fn();
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => selectDetailSpy,
}));

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  ClubActiveParticipantsFooter,
  ClubDeliveryChip,
  resolveClubInlineDeliveries,
} from "./ClubThreadComponents";
import type { ClubMobilePalette } from "./clubTheme";

const testPalette: ClubMobilePalette = {
  canvas: "#FBFAF7",
  surface: "#FFFDFA",
  surfaceSoft: "#F3F1EA",
  surfaceRaised: "#ECEAE3",
  surfaceOverlay: "rgba(29, 37, 32, 0.06)",
  ink: "#1D2520",
  body: "#4E5952",
  muted: "#6B746D",
  hair: "#E5E2DA",
  statusDone: "#35684D",
  statusRunning: "#267899",
  statusRunningBg: "rgba(38, 120, 153, 0.10)",
  statusRunningBorder: "rgba(38, 120, 153, 0.24)",
  statusWaiting: "#9A6119",
  statusWaitingBg: "#FFEFD6",
  statusFailed: "#CE3F37",
  taskBadgeBg: "#E4F5FF",
  taskBadgeInk: "#2C70AC",
  hubTaskBadgeBg: "#F3F1EA",
  hubTaskBadgeBorder: "#E5E2DA",
  hubTaskBadgeInk: "#242C27",
  pinnedRow: "#F4F4F1",
  onStatus: "#FFFFFF",
  unread: "#2C7FD6",
  shadow: "#1C1917",
  humanBubble: "#E4ECED",
  humanBubbleBorder: "rgba(38, 120, 153, 0.20)",
  agentBubble: "#F4F3F0",
  agentBubbleBorder: "#E5E2DA",
};

describe("ClubThreadComponents (方案 A)", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("matches ClubDeliveryChip status by delivery.messageId and avoids lighting up historical deliveries", () => {
    atomValues.clear();
    selectDetailSpy.mockClear();
    const envId = EnvironmentId.make("env-1");
    const participantThreadId = ThreadId.make("club-participant:task-1:kobe");
    const quietToken = Symbol("chip-quiet-thread");
    quietThreadAtoms.set(`${envId}:${participantThreadId}`, quietToken);
    atomValues.set(quietToken, {
      environmentId: envId,
      projection: {
        runs: [
          {
            id: RunId.make("run-kobe-old"),
            userMessageId: MessageId.make("msg-old"),
            status: "completed",
          },
          {
            id: RunId.make("run-kobe-live"),
            userMessageId: MessageId.make("msg-live"),
            status: "running",
          },
          {
            id: RunId.make("run-kobe-queued"),
            userMessageId: MessageId.make("msg-queued"),
            status: "queued",
          },
        ],
        visibleTurnItems: [],
      },
    });
    const clubAgents = {
      kobe: {
        name: "Kobe",
        avatarUrl: "/kobe.png",
        description: "",
        defaultProjectId: null,
        modelSelection: null,
      },
      ajiang: {
        name: "A酱",
        avatarUrl: "/ajiang.png",
        description: "",
        defaultProjectId: null,
        modelSelection: null,
      },
    };

    // 1. 用户发出的运行中投递只亮状态，不提供进入协作者过程线程的入口
    act(() => {
      root.render(
        <ClubDeliveryChip
          environmentId={envId}
          senderName="吴桐"
          delivery={{
            agentId: "kobe",
            threadId: participantThreadId,
            messageId: MessageId.make("msg-live"),
          }}
          clubAgents={clubAgents}
          palette={testPalette}
        />,
      );
    });

    expect(container.textContent).toBe("吴桐 → Kobe");
    expect(container.querySelector("button")).toBeNull();

    // 2. 历史已完成投递：按 delivery.messageId 匹配，不误套用同一线程更新一轮的排队/失败状态
    act(() => {
      root.render(
        <ClubDeliveryChip
          environmentId={envId}
          senderName="吴桐"
          delivery={{
            agentId: "kobe",
            threadId: participantThreadId,
            messageId: MessageId.make("msg-old"),
          }}
          clubAgents={clubAgents}
          palette={testPalette}
        />,
      );
    });
    expect(container.textContent).toBe("吴桐 → Kobe");

    // 3. 排队投递使用无歧义的「待处理」文案，且省略 senderName 时保持「→ 目标」
    act(() => {
      root.render(
        <ClubDeliveryChip
          environmentId={envId}
          delivery={{
            agentId: "kobe",
            threadId: participantThreadId,
            messageId: MessageId.make("msg-queued"),
          }}
          clubAgents={clubAgents}
          palette={testPalette}
        />,
      );
    });
    expect(container.textContent).toBe("→ Kobe · Pending");

    // 4. resolveClubInlineDeliveries 过滤发话者自身，对齐桌面端
    const kickoffDeliveries = [
      { agentId: "kobe", threadId: ThreadId.make("task-1"), messageId: MessageId.make("m-kobe") },
      { agentId: "ajiang", threadId: participantThreadId, messageId: MessageId.make("m-ajiang") },
    ];
    expect(
      resolveClubInlineDeliveries({
        deliveries: kickoffDeliveries,
        primaryAgentId: "kobe",
        senderAgentId: "kobe",
      }),
    ).toEqual([kickoffDeliveries[1]]);
    expect(
      resolveClubInlineDeliveries({
        deliveries: [kickoffDeliveries[0]!],
        primaryAgentId: "kobe",
      }),
    ).toEqual([]);
    expect(
      resolveClubInlineDeliveries({
        deliveries: kickoffDeliveries,
        primaryAgentId: "kobe",
      }),
    ).toEqual(kickoffDeliveries);
  });

  it("renders unified single-line process bars for primary and collaborator agents with live steps and targeted stop", async () => {
    atomValues.clear();
    selectDetailSpy.mockClear();
    interruptTurnSpy.mockClear();
    const envId = EnvironmentId.make("env-1");
    const taskThreadId = ThreadId.make("task-1");
    const kobeThreadId = ThreadId.make("club-participant:task-1:kobe");
    const queuedThreadId = ThreadId.make("club-participant:task-1:nova");
    const idleThreadId = ThreadId.make("club-participant:task-1:idle");
    const now = DateTime.makeUnsafe("2026-11-25T14:50:00.000Z");

    const makeShell = (
      id: ThreadId,
      agentId: string,
      runtimeState: "running" | "idle",
      latestRunStatus: "running" | "queued" | "completed",
      kind: "task" | "participant" = "participant",
      createdAt = "2026-11-25T14:40:00.000Z",
    ) =>
      ({
        id,
        environmentId: envId,
        title: agentId,
        createdAt,
        deletedAt: null,
        archivedAt: null,
        club:
          kind === "task"
            ? { kind: "task", agentId }
            : { kind: "participant", agentId, sourceThreadId: taskThreadId },
        runtime:
          runtimeState === "running"
            ? { status: "running", activeRunId: RunId.make(`run-${agentId}`) }
            : { status: "idle", activeRunId: null },
        latestRun: { runId: RunId.make(`run-${agentId}`), status: latestRunStatus },
      }) as unknown as EnvironmentThreadShell;

    const primaryShell = makeShell(taskThreadId, "ajiang", "running", "running", "task");
    const primaryShellToken = Symbol("primary-shell");
    threadShellAtoms.set(`${envId}:${taskThreadId}`, primaryShellToken);
    atomValues.set(primaryShellToken, primaryShell);

    const primaryQuietToken = Symbol("primary-quiet");
    quietThreadAtoms.set(`${envId}:${taskThreadId}`, primaryQuietToken);
    atomValues.set(primaryQuietToken, {
      environmentId: envId,
      projection: {
        runs: [{ id: RunId.make("run-ajiang"), status: "running" }],
        visibleTurnItems: [
          {
            position: 1,
            visibility: "local",
            sourceThreadId: taskThreadId,
            sourceItemId: TurnItemId.make("item-p-cmd"),
            item: {
              id: TurnItemId.make("item-p-cmd"),
              threadId: taskThreadId,
              runId: RunId.make("run-ajiang"),
              nodeId: null,
              type: "command_execution",
              status: "running",
              input: "rg ingress apps/",
              output: "",
              startedAt: now,
              updatedAt: now,
            },
          },
        ],
      },
    });

    const kobeQuietToken = Symbol("kobe-quiet");
    quietThreadAtoms.set(`${envId}:${kobeThreadId}`, kobeQuietToken);
    atomValues.set(kobeQuietToken, {
      environmentId: envId,
      projection: {
        runs: [{ id: RunId.make("run-kobe"), status: "running" }],
        visibleTurnItems: [
          {
            position: 1,
            visibility: "local",
            sourceThreadId: kobeThreadId,
            sourceItemId: TurnItemId.make("item-k-reason"),
            // quietThreadAtom 会剥离 reasoning.text，应触发按需订阅 timelineVisibleTurnItemsAtom
            item: {
              id: TurnItemId.make("item-k-reason"),
              threadId: kobeThreadId,
              runId: RunId.make("run-kobe"),
              nodeId: null,
              type: "reasoning",
              status: "completed",
              startedAt: now,
            },
          },
          {
            position: 2,
            visibility: "local",
            sourceThreadId: kobeThreadId,
            sourceItemId: TurnItemId.make("item-k-cmd"),
            item: {
              id: TurnItemId.make("item-k-cmd"),
              threadId: kobeThreadId,
              runId: RunId.make("run-kobe"),
              nodeId: null,
              type: "command_execution",
              status: "running",
              input: "kubectl get ingress -A",
              output: "",
              startedAt: now,
              updatedAt: now,
            },
          },
        ],
      },
    });

    const kobeLiveItemsToken = Symbol("kobe-live");
    timelineVisibleTurnItemsAtoms.set(`${envId}:${kobeThreadId}`, kobeLiveItemsToken);
    atomValues.set(kobeLiveItemsToken, [
      {
        position: 1,
        visibility: "local",
        sourceThreadId: kobeThreadId,
        sourceItemId: TurnItemId.make("item-k-reason"),
        item: {
          id: TurnItemId.make("item-k-reason"),
          threadId: kobeThreadId,
          runId: RunId.make("run-kobe"),
          nodeId: null,
          type: "reasoning",
          status: "completed",
          text: "**核对路由前缀**\n检查集群 ingress 配置",
          startedAt: now,
          updatedAt: now,
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: kobeThreadId,
        sourceItemId: TurnItemId.make("item-k-cmd"),
        item: {
          id: TurnItemId.make("item-k-cmd"),
          threadId: kobeThreadId,
          runId: RunId.make("run-kobe"),
          nodeId: null,
          type: "command_execution",
          status: "running",
          input: "kubectl get ingress -A",
          output: "",
          startedAt: now,
          updatedAt: now,
        },
      },
    ]);

    atomValues.set(visibleThreadShellsAtomToken, [
      makeShell(
        kobeThreadId,
        "kobe",
        "running",
        "running",
        "participant",
        "2026-11-25T14:41:00.000Z",
      ),
      makeShell(
        queuedThreadId,
        "nova",
        "idle",
        "queued",
        "participant",
        "2026-11-25T14:42:00.000Z",
      ),
      makeShell(
        idleThreadId,
        "idle-bot",
        "idle",
        "completed",
        "participant",
        "2026-11-25T14:43:00.000Z",
      ),
    ]);

    act(() => {
      root.render(
        <ClubActiveParticipantsFooter
          environmentId={envId}
          threadId={taskThreadId}
          primaryAgentId="ajiang"
          canOperateThread
          clubAgents={{
            ajiang: {
              name: "A酱",
              avatarUrl: "/ajiang.png",
              description: "",
              defaultProjectId: null,
              modelSelection: null,
            },
            kobe: {
              name: "Kobe",
              avatarUrl: "/kobe.png",
              description: "",
              defaultProjectId: null,
              modelSelection: null,
            },
            nova: {
              name: "Nova",
              avatarUrl: "/nova.png",
              description: "",
              defaultProjectId: null,
              modelSelection: null,
            },
          }}
          palette={testPalette}
        />,
      );
    });

    // 主责与本人自有协作者均展示头像与实时步骤明细
    expect(container.querySelector('[data-avatar-name="A酱"]')).not.toBeNull();
    expect(container.querySelector('[data-avatar-name="Kobe"]')).not.toBeNull();
    expect(container.querySelector('[data-avatar-name="Nova"]')).not.toBeNull();
    expect(container.textContent).toContain("rg");
    expect(container.textContent).toContain("kubectl");
    expect(container.textContent).not.toContain("idle-bot");

    // 本人自有协作者过程条同样允许原地展开步骤明细
    expect(container.querySelector('button[aria-label^="Expand Kobe"]')).not.toBeNull();

    // 点击主责过程条原地展开当前步骤明细（不跳页）
    selectDetailSpy.mockClear();
    const expandPrimaryBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Expand A酱\'s run details"]',
    );
    expect(expandPrimaryBtn).not.toBeNull();
    act(() => {
      expandPrimaryBtn?.click();
    });
    expect(selectDetailSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-scroll-view="true"]')?.textContent).toContain("rg");

    // 并行时主责与运行中协作者均可独立定向停止，排队中协作者无停止按钮
    const stopPrimaryBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop A酱"]',
    );
    const stopKobeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop Kobe"]',
    );
    expect(stopPrimaryBtn).not.toBeNull();
    expect(stopKobeBtn).not.toBeNull();
    expect(container.querySelector('button[aria-label="Stop Nova"]')).toBeNull();

    await act(async () => {
      stopKobeBtn?.click();
    });
    expect(interruptTurnSpy).toHaveBeenCalledWith({
      environmentId: envId,
      input: { threadId: kobeThreadId },
    });

    await act(async () => {
      stopPrimaryBtn?.click();
    });
    expect(interruptTurnSpy).toHaveBeenCalledWith({
      environmentId: envId,
      input: { threadId: taskThreadId },
    });

    // 单主责执行时省略内联停止按钮，避免与底部输入框停止按钮重复
    atomValues.clear();
    const soloThreadId = ThreadId.make("task-solo");
    const soloShellToken = Symbol("solo-primary-shell");
    threadShellAtoms.set(`${envId}:${soloThreadId}`, soloShellToken);
    atomValues.set(soloShellToken, makeShell(soloThreadId, "kobe", "running", "running", "task"));
    atomValues.set(visibleThreadShellsAtomToken, []);

    act(() => {
      root.render(
        <ClubActiveParticipantsFooter
          environmentId={envId}
          threadId={soloThreadId}
          primaryAgentId="kobe"
          canOperateThread
          clubAgents={{
            kobe: {
              name: "Kobe",
              avatarUrl: "/kobe.png",
              description: "",
              defaultProjectId: null,
              modelSelection: null,
            },
          }}
          palette={testPalette}
        />,
      );
    });
    expect(container.querySelector('[data-avatar-name="Kobe"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Stop Kobe"]')).toBeNull();

    // 协作者存在待审批请求时支持点击触发聚焦处理回调
    atomValues.clear();
    const pendingTaskId = ThreadId.make("task-pending-approve");
    const pendingKobeId = ThreadId.make("club-participant:task-pending-approve:kobe");
    const onPressPendingParticipant = vi.fn();
    atomValues.set(visibleThreadShellsAtomToken, [
      {
        id: pendingKobeId,
        environmentId: envId,
        title: "Kobe",
        createdAt: "2026-10-01T10:00:00.000Z",
        deletedAt: null,
        archivedAt: null,
        hasPendingApprovals: true,
        hasPendingUserInput: false,
        club: { kind: "participant", agentId: "kobe", sourceThreadId: pendingTaskId },
        runtime: { status: "running", activeRunId: RunId.make("run-kobe-approve") },
        latestRun: { runId: RunId.make("run-kobe-approve"), status: "waiting" },
      },
    ]);

    act(() => {
      root.render(
        <ClubActiveParticipantsFooter
          environmentId={envId}
          threadId={pendingTaskId}
          primaryAgentId="boss"
          canOperateThread
          onPressPendingParticipant={onPressPendingParticipant}
          clubAgents={{
            kobe: {
              name: "Kobe",
              avatarUrl: "/kobe.png",
              description: "",
              defaultProjectId: null,
              modelSelection: null,
            },
          }}
          palette={testPalette}
        />,
      );
    });
    const actionBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Handle Kobe\'s pending approval or confirmation"]',
    );
    expect(actionBtn).not.toBeNull();
    act(() => {
      actionBtn?.click();
    });
    expect(onPressPendingParticipant).toHaveBeenCalledWith(pendingKobeId);
  });
});
