import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canSyncClubProfile,
  EMPTY_CLUB_TASK_NAVIGATION,
  pushClubTask,
  resolveClubFilePreviewTarget,
  resolveClubHubTaskOpenAction,
  resolveClubParentOpen,
  resolveClubTaskBack,
  resolveClubTaskFinishExit,
  resolveClubWorkspaceView,
  resolveSubagentParentRef,
  scopeClubTaskList,
  selectClubTask,
  shouldOpenClubProfile,
} from "./clubWorkspaceLayout.logic";

const envId = EnvironmentId.make("env-1");
const remoteEnvId = EnvironmentId.make("env-2");
const dmA = scopeThreadRef(envId, ThreadId.make("dm-a"));
const dmAClone = scopeThreadRef(envId, ThreadId.make("dm-a"));
const dmB = scopeThreadRef(envId, ThreadId.make("dm-b"));
const taskParent = scopeThreadRef(envId, ThreadId.make("task-parent"));
const taskOther = scopeThreadRef(envId, ThreadId.make("task-other"));
const subagentA = scopeThreadRef(envId, ThreadId.make("subagent-a"));
const subagentB = scopeThreadRef(envId, ThreadId.make("subagent-b"));
const remoteParent = scopeThreadRef(remoteEnvId, ThreadId.make("remote-parent"));

describe("resolveClubWorkspaceView", () => {
  const baseView = {
    pathname: "/env-1/dm-a",
    modalOpen: false,
    pendingAgent: false,
    navigationMode: "messages" as const,
    activeGroupId: null as string | null,
    activeClubConversation: true,
  };

  it("按前景模式、模态页、并排预览与工具路由决定主区与右侧栏挂载", () => {
    const cases: ReadonlyArray<
      readonly [
        Partial<Parameters<typeof resolveClubWorkspaceView>[0]>,
        ReturnType<typeof resolveClubWorkspaceView>,
      ]
    > = [
      [
        { navigationMode: "tasks" },
        { main: "tasks", showTaskPanel: false, mountModalOnlyRoute: false },
      ],
      [
        { navigationMode: "tasks", hasActiveFile: true },
        { main: "tasks", showTaskPanel: true, mountModalOnlyRoute: false },
      ],
      [
        { pathname: "/settings", modalOpen: true, navigationMode: "tasks" },
        { main: "tasks", showTaskPanel: false, mountModalOnlyRoute: true },
      ],
      [
        { pathname: "/settings/general", modalOpen: true, navigationMode: "tasks" },
        { main: "tasks", showTaskPanel: false, mountModalOnlyRoute: true },
      ],
      [
        { pathname: "/settings/providers", modalOpen: true, navigationMode: "tasks" },
        { main: "tasks", showTaskPanel: false, mountModalOnlyRoute: true },
      ],
      [
        { pathname: "/usage", modalOpen: true, navigationMode: "tasks" },
        { main: "tasks", showTaskPanel: false, mountModalOnlyRoute: true },
      ],
      [{}, { main: "route", showTaskPanel: true, mountModalOnlyRoute: false }],
      [
        { pathname: "/settings/general", modalOpen: true },
        { main: "route", showTaskPanel: true, mountModalOnlyRoute: false },
      ],
      [
        { pathname: "/usage", modalOpen: true },
        { main: "route", showTaskPanel: true, mountModalOnlyRoute: false },
      ],
      [
        { pathname: "/settings/general", modalOpen: true, activeGroupId: "group-1" },
        { main: "group", showTaskPanel: true, mountModalOnlyRoute: true },
      ],
      [
        { pathname: "/usage", modalOpen: true, navigationMode: "members" },
        { main: "members", showTaskPanel: false, mountModalOnlyRoute: true },
      ],
      [
        { pathname: "/settings/general", modalOpen: true, activeClubConversation: false },
        { main: "messages-empty", showTaskPanel: false, mountModalOnlyRoute: true },
      ],
      [
        { pathname: "/settings/providers", modalOpen: true, pendingAgent: true },
        { main: "route", showTaskPanel: false, mountModalOnlyRoute: false },
      ],
      [
        { pathname: "/pull-requests", navigationMode: "tasks", activeClubConversation: false },
        { main: "utility", showTaskPanel: false, mountModalOnlyRoute: false },
      ],
      [
        { pathname: "/issues", navigationMode: "tasks", activeClubConversation: false },
        { main: "utility", showTaskPanel: false, mountModalOnlyRoute: false },
      ],
      [
        { pathname: "/projects/proj-1", navigationMode: "tasks", activeClubConversation: false },
        { main: "utility", showTaskPanel: false, mountModalOnlyRoute: false },
      ],
    ];
    for (const [overrides, expected] of cases) {
      expect(resolveClubWorkspaceView({ ...baseView, ...overrides })).toEqual(expected);
    }
  });
});

describe("resolveClubFilePreviewTarget", () => {
  const baseInput = {
    main: "route" as const,
    modalOpen: false,
    pendingAgent: false,
    navigationMode: "messages" as const,
    taskOpen: false,
    selectedTaskRef: null,
    selectedHubTaskId: null,
    activePullRequestOpen: false,
    inSidePanel: false,
    isNarrowViewport: false,
  };

  it("右侧槽空闲时在 Club 右侧栏并排打开（任务页、私聊、群聊、含仅展开资料槽）", () => {
    expect(
      resolveClubFilePreviewTarget({
        ...baseInput,
        main: "tasks",
        navigationMode: "tasks",
        selectedTaskRef: taskParent,
      }),
    ).toBe("club-panel");

    expect(
      resolveClubFilePreviewTarget({
        ...baseInput,
        main: "tasks",
        navigationMode: "tasks",
        selectedHubTaskId: "hub-task-1",
      }),
    ).toBe("club-panel");

    expect(resolveClubFilePreviewTarget(baseInput)).toBe("club-panel");
    expect(resolveClubFilePreviewTarget({ ...baseInput, taskOpen: true })).toBe("club-panel");
    expect(resolveClubFilePreviewTarget({ ...baseInput, main: "group" })).toBe("club-panel");
    expect(resolveClubFilePreviewTarget({ ...baseInput, main: "group", taskOpen: true })).toBe(
      "club-panel",
    );
    expect(
      resolveClubFilePreviewTarget({
        ...baseInput,
        taskOpen: true,
        selectedTaskRef: taskParent,
        activeFileOpen: true,
      }),
    ).toBe("club-panel");
  });

  it("右侧槽被任务或 PR 占用、点击来自右侧栏内部、或窄屏时一律走居中弹窗", () => {
    expect(
      resolveClubFilePreviewTarget({
        ...baseInput,
        main: "group",
        taskOpen: true,
        selectedHubTaskId: "hub-task-1",
      }),
    ).toBe("dialog");

    expect(
      resolveClubFilePreviewTarget({
        ...baseInput,
        main: "route",
        taskOpen: true,
        selectedTaskRef: taskParent,
      }),
    ).toBe("dialog");

    expect(resolveClubFilePreviewTarget({ ...baseInput, inSidePanel: true })).toBe("dialog");
    expect(resolveClubFilePreviewTarget({ ...baseInput, isNarrowViewport: true })).toBe("dialog");
    expect(resolveClubFilePreviewTarget({ ...baseInput, activePullRequestOpen: true })).toBe(
      "dialog",
    );
    expect(resolveClubFilePreviewTarget({ ...baseInput, activeDiffOpen: true })).toBe("dialog");
    expect(
      resolveClubFilePreviewTarget({ ...baseInput, main: "members", navigationMode: "members" }),
    ).toBe("dialog");
    expect(resolveClubFilePreviewTarget({ ...baseInput, main: "messages-empty" })).toBe("dialog");
  });
});

describe("canSyncClubProfile & shouldOpenClubProfile", () => {
  it("仅在前台消息模式且非群聊、非内嵌、非模态背景时允许同步 Agent 资料", () => {
    const base = {
      embedded: false,
      backgroundThread: false,
      navigationMode: "messages" as const,
      activeGroupId: null as string | null,
    };
    expect(canSyncClubProfile(base)).toBe(true);
    for (const denied of [
      { backgroundThread: true },
      { embedded: true },
      { navigationMode: "tasks" as const },
      { activeGroupId: "group-1" },
    ]) {
      expect(canSyncClubProfile({ ...base, ...denied })).toBe(false);
    }
  });

  it("同一 DM 重挂或开关设置后返回时不重新打开/覆盖右侧栏，仅在切换到不同 DM 时更新", () => {
    expect(
      shouldOpenClubProfile({
        navigationMode: "messages",
        activeGroupId: null,
        currentProfileRef: null,
        nextProfileRef: dmA,
      }),
    ).toBe(true);

    // Same DM (new ref object) — must NOT overwrite taskOpen / selectedTaskRef / activePullRequest
    expect(
      shouldOpenClubProfile({
        navigationMode: "messages",
        activeGroupId: null,
        currentProfileRef: dmA,
        nextProfileRef: dmAClone,
      }),
    ).toBe(false);

    // Switching to another DM — opens the new agent's profile
    expect(
      shouldOpenClubProfile({
        navigationMode: "messages",
        activeGroupId: null,
        currentProfileRef: dmA,
        nextProfileRef: dmB,
      }),
    ).toBe(true);

    // Non-messages mode or active group — never clobbers task/group workspace state
    expect(
      shouldOpenClubProfile({
        navigationMode: "tasks",
        activeGroupId: null,
        currentProfileRef: null,
        nextProfileRef: dmA,
      }),
    ).toBe(false);

    expect(
      shouldOpenClubProfile({
        navigationMode: "messages",
        activeGroupId: "group-1",
        currentProfileRef: null,
        nextProfileRef: dmA,
      }),
    ).toBe(false);
  });
});

describe("Club task subagent return stack and parent fallback", () => {
  it("父任务进入多层 subagent 后按栈逐级返回，最终才清空到空态", () => {
    const onParent = selectClubTask(EMPTY_CLUB_TASK_NAVIGATION, taskParent);
    expect(onParent).toEqual({ selectedTaskRef: taskParent, returnStack: [] });

    const onSubA = pushClubTask(onParent, subagentA);
    expect(onSubA).toEqual({ selectedTaskRef: subagentA, returnStack: [taskParent] });

    const onSubB = pushClubTask(onSubA, subagentB);
    expect(onSubB).toEqual({
      selectedTaskRef: subagentB,
      returnStack: [taskParent, subagentA],
    });

    // 从最深层返回到 subagentA
    const backToSubA = resolveClubTaskBack(onSubB, {
      parentRef: subagentA,
      parentIsDm: false,
      profileRef: null,
      sidePanel: false,
    });
    expect(backToSubA).toEqual({
      kind: "select-task",
      nextState: { selectedTaskRef: subagentA, returnStack: [taskParent] },
    });

    // 再返回到父任务 taskParent
    const backToParent = resolveClubTaskBack(
      backToSubA.kind === "select-task" ? backToSubA.nextState : EMPTY_CLUB_TASK_NAVIGATION,
      {
        parentRef: taskParent,
        parentIsDm: false,
        profileRef: null,
        sidePanel: false,
      },
    );
    expect(backToParent).toEqual({
      kind: "select-task",
      nextState: { selectedTaskRef: taskParent, returnStack: [] },
    });

    // 在父任务上再点返回，恢复到原有清空任务行为
    const backToEmpty = resolveClubTaskBack(
      backToParent.kind === "select-task" ? backToParent.nextState : EMPTY_CLUB_TASK_NAVIGATION,
      {
        parentRef: null,
        parentIsDm: false,
        profileRef: null,
        sidePanel: false,
      },
    );
    expect(backToEmpty).toEqual({ kind: "clear-task" });
  });

  it("重复跳回栈中祖先或从列表切新任务时正确维护返回栈", () => {
    const stacked = pushClubTask(
      pushClubTask(selectClubTask(EMPTY_CLUB_TASK_NAVIGATION, taskParent), subagentA),
      subagentB,
    );

    // 跳回栈中的 taskParent 时直接截断，不产生环
    expect(pushClubTask(stacked, taskParent)).toEqual({
      selectedTaskRef: taskParent,
      returnStack: [],
    });

    // 点击当前相同任务保持原栈不变
    expect(selectClubTask(stacked, scopeThreadRef(envId, ThreadId.make("subagent-b")))).toBe(
      stacked,
    );

    // 从任务列表切换其它根任务时清空旧返回栈
    expect(selectClubTask(stacked, taskOther)).toEqual({
      selectedTaskRef: taskOther,
      returnStack: [],
    });
  });

  it("无返回栈直接处于 subagent 时按 parentThreadId / delegatedFrom 退回父会话", () => {
    const directSubagent = selectClubTask(EMPTY_CLUB_TASK_NAVIGATION, subagentA);

    const localParent = resolveSubagentParentRef(
      {
        environmentId: envId,
        lineage: { parentThreadId: taskParent.threadId, relationshipToParent: "subagent" },
      },
      false,
    );
    expect(localParent).toEqual(taskParent);

    expect(
      resolveClubTaskBack(directSubagent, {
        parentRef: localParent,
        parentIsDm: false,
        profileRef: null,
        sidePanel: false,
      }),
    ).toEqual({
      kind: "select-task",
      nextState: { selectedTaskRef: taskParent, returnStack: [] },
    });

    const delegatedParent = resolveSubagentParentRef(
      {
        environmentId: envId,
        lineage: { parentThreadId: null, relationshipToParent: null },
        delegatedFrom: { environmentId: remoteEnvId, threadId: remoteParent.threadId },
      },
      true,
    );
    expect(delegatedParent).toEqual(remoteParent);
    expect(
      resolveSubagentParentRef(
        {
          environmentId: envId,
          lineage: { parentThreadId: null, relationshipToParent: null },
          delegatedFrom: { environmentId: remoteEnvId, threadId: remoteParent.threadId },
        },
        false,
      ),
    ).toBeNull();
  });

  it("私聊右侧栏与群聊右侧栏的返回及「隶属于」点击行为保持一致", () => {
    // DM 右侧栏：DM -> taskParent -> subagentA，返回应先回 taskParent，再回 Agent 资料
    const inDmPanel = pushClubTask(
      selectClubTask(EMPTY_CLUB_TASK_NAVIGATION, taskParent),
      subagentA,
    );
    expect(
      resolveClubTaskBack(inDmPanel, {
        parentRef: taskParent,
        parentIsDm: false,
        profileRef: dmA,
        sidePanel: true,
      }),
    ).toEqual({
      kind: "select-task",
      nextState: { selectedTaskRef: taskParent, returnStack: [] },
    });

    // 点击顶部「隶属于 · taskParent」同样弹出栈并回到 taskParent
    expect(
      resolveClubParentOpen(inDmPanel, {
        parentRef: taskParent,
        parentIsDm: false,
        profileRef: dmA,
        sidePanel: true,
      }),
    ).toEqual({
      kind: "select-task",
      nextState: { selectedTaskRef: taskParent, returnStack: [] },
    });

    const dmSubagent = selectClubTask(EMPTY_CLUB_TASK_NAVIGATION, subagentA);
    expect(
      resolveClubTaskBack(dmSubagent, {
        parentRef: dmA,
        parentIsDm: true,
        profileRef: dmA,
        sidePanel: true,
      }),
    ).toEqual({ kind: "clear-task" });

    expect(
      resolveClubTaskBack(dmSubagent, {
        parentRef: dmA,
        parentIsDm: true,
        profileRef: null,
        sidePanel: false,
      }),
    ).toEqual({ kind: "open-dm", targetRef: dmA });

    // 群聊右侧栏（无 profileRef）：根任务无返回按钮，进入 subagent 后可返回父任务
    const groupTask = selectClubTask(EMPTY_CLUB_TASK_NAVIGATION, taskParent);
    expect(
      resolveClubTaskBack(groupTask, {
        parentRef: null,
        parentIsDm: false,
        profileRef: null,
        sidePanel: true,
      }),
    ).toEqual({ kind: "none" });
    expect(
      resolveClubTaskBack(pushClubTask(groupTask, subagentA), {
        parentRef: taskParent,
        parentIsDm: false,
        profileRef: null,
        sidePanel: true,
      }),
    ).toEqual({
      kind: "select-task",
      nextState: { selectedTaskRef: taskParent, returnStack: [] },
    });
  });
});

describe("resolveClubHubTaskOpenAction", () => {
  const hub = { kind: "hub", primaryThreadMissing: false } as const;
  const local = { kind: "local-thread", thread: "primary" } as const;

  it("群聊内打开群任务时留在群聊，任务在右侧任务区展开（含本机主线程任务）", () => {
    for (const target of [hub, local]) {
      expect(
        resolveClubHubTaskOpenAction({ target, navigationMode: "messages", fromGroup: true }),
      ).toEqual({ kind: "side-panel" });
    }
  });

  it("群外入口保持原路由：本机主线程优先，任务页进任务区，其余进群任务房", () => {
    expect(
      resolveClubHubTaskOpenAction({ target: local, navigationMode: "messages", fromGroup: false }),
    ).toEqual({ kind: "local-thread", thread: "primary" });
    expect(
      resolveClubHubTaskOpenAction({ target: local, navigationMode: "tasks", fromGroup: true }),
    ).toEqual({ kind: "local-thread", thread: "primary" });
    expect(
      resolveClubHubTaskOpenAction({ target: hub, navigationMode: "tasks", fromGroup: false }),
    ).toEqual({ kind: "side-panel" });
    expect(
      resolveClubHubTaskOpenAction({ target: hub, navigationMode: "messages", fromGroup: false }),
    ).toEqual({ kind: "main" });
  });
});

describe("scopeClubTaskList", () => {
  const me = "u-me";
  const other = "u-other";
  const rooms = [
    { id: "g1", kind: "group", ownerUserId: other, parentRoomId: null },
    { id: "t1", kind: "task", ownerUserId: me, parentRoomId: "g1" },
    {
      id: "t2",
      kind: "task",
      ownerUserId: other,
      parentRoomId: "g1",
      members: [{ actorKind: "user" as const, actorId: me }],
    },
    { id: "t3", kind: "task", ownerUserId: me, parentRoomId: "g2" },
    {
      id: "t4",
      kind: "task",
      ownerUserId: other,
      parentRoomId: "g1",
      assigneeOwnerUserId: me,
    },
    {
      id: "t5",
      kind: "task",
      ownerUserId: other,
      parentRoomId: "g2",
      assigneeAgentId: "agent-other",
    },
    {
      id: "t6",
      kind: "task",
      ownerUserId: other,
      parentRoomId: "g2",
      memberAgentOwnerUserIds: [me],
    },
  ];
  const locals = [
    { id: "local-plain", room: null },
    { id: "local-t1", room: "t1" },
    { id: "local-t3", room: "t3" },
  ];
  const base = {
    localTasks: locals,
    hubRooms: rooms,
    localHubRoomId: (task: (typeof locals)[number]) => task.room,
    currentUserId: me,
  };

  it("群聊右侧只列本群全部群任务（含他人发起），本机已接管的本群任务以本地行出现且不重复", () => {
    const scoped = scopeClubTaskList({ ...base, groupId: "g1", includeHubTasks: true });
    expect(scoped.localTasks.map((task) => task.id)).toEqual(["local-t1"]);
    expect(scoped.hubTasks.map((room) => room.id)).toEqual(["t2", "t4"]);
  });

  it("全局面板列出全部本地任务，并仅列出与当前用户相关的群任务；会话内列表不含群任务", () => {
    const global = scopeClubTaskList({
      ...base,
      groupId: null,
      includeHubTasks: true,
      pendingApprovals: [{ roomId: "g2", taskRoomId: "t5", ownerUserId: me, status: "pending" }],
    });
    expect(global.localTasks).toHaveLength(3);
    expect(global.hubTasks.map((room) => room.id)).toEqual(["t4", "t5", "t6"]);
    expect(scopeClubTaskList({ ...base, groupId: null, includeHubTasks: false }).hubTasks).toEqual(
      [],
    );
  });
});

describe("resolveClubTaskFinishExit", () => {
  it("按导航模式、抽屉态与窄屏决定完成/废弃后的退出动作", () => {
    const cases: ReadonlyArray<
      readonly [
        Parameters<typeof resolveClubTaskFinishExit>[0],
        ReturnType<typeof resolveClubTaskFinishExit>,
      ]
    > = [
      [
        { navigationMode: "tasks", sidePanel: false, isMobile: false },
        { kind: "clear-task", openMobileList: false },
      ],
      [
        { navigationMode: "tasks", sidePanel: false, isMobile: true },
        { kind: "clear-task", openMobileList: true },
      ],
      [
        { navigationMode: "messages", sidePanel: true, isMobile: false, parentGroupId: "group-1" },
        { kind: "close-side-panel" },
      ],
      [
        { navigationMode: "messages", sidePanel: false, isMobile: false, parentGroupId: "group-1" },
        { kind: "open-group", groupId: "group-1" },
      ],
    ];
    for (const [input, expected] of cases) {
      expect(resolveClubTaskFinishExit(input)).toEqual(expected);
    }
  });
});
