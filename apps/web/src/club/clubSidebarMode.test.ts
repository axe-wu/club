import type {
  ClubAgent,
  EnvironmentId,
  HubLocalRoomSummary,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  threadSearchMatchKey,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import { describe, expect, it } from "vite-plus/test";

import {
  filterClubSidebarThreads,
  orderClubInboxSearchResults,
  resolveClubSidebarPanel,
  searchClubInbox,
  type ClubInboxSearchThreadInput,
} from "./clubSidebarMode";

describe("resolveClubSidebarPanel", () => {
  it("按导航模式与搜索/洞察态互斥选择侧栏面板", () => {
    const cases: ReadonlyArray<
      readonly [
        Parameters<typeof resolveClubSidebarPanel>[0],
        ReturnType<typeof resolveClubSidebarPanel>,
      ]
    > = [
      [
        { navigationMode: "members", isSearchingThreads: false, taskSegment: "following" },
        "members",
      ],
      [
        { navigationMode: "members", isSearchingThreads: true, taskSegment: "following" },
        "members",
      ],
      [
        { navigationMode: "members", isSearchingThreads: false, taskSegment: "insights" },
        "members",
      ],
      [
        { navigationMode: "messages", isSearchingThreads: false, taskSegment: "insights" },
        "threads",
      ],
      [
        { navigationMode: "messages", isSearchingThreads: true, taskSegment: "following" },
        "search",
      ],
      [{ navigationMode: "tasks", isSearchingThreads: false, taskSegment: "insights" }, "insights"],
      [{ navigationMode: "tasks", isSearchingThreads: true, taskSegment: "insights" }, "insights"],
      [{ navigationMode: "tasks", isSearchingThreads: true, taskSegment: "following" }, "search"],
      [{ navigationMode: "tasks", isSearchingThreads: false, taskSegment: "following" }, "threads"],
    ];
    for (const [input, expected] of cases) {
      expect(resolveClubSidebarPanel(input)).toBe(expected);
    }
  });
});

describe("filterClubSidebarThreads", () => {
  const rootLineage = { relationshipToParent: null };
  const dm = {
    id: "dm-1",
    club: { kind: "dm" as const, agentId: "a" },
    delegatedFrom: null,
    deletedAt: null,
    lineage: rootLineage,
  };
  const localGroup = {
    id: "club-local-group:1",
    club: { kind: "group" as const, agentId: "a", memberAgentIds: ["a", "b"] },
    delegatedFrom: null,
    deletedAt: null,
    lineage: rootLineage,
  };
  const task = {
    id: "task-1",
    club: { kind: "task" as const, agentId: "a" },
    delegatedFrom: null,
    deletedAt: null,
    lineage: rootLineage,
  };
  const watch = {
    id: "watch-1",
    club: { kind: "watch" as const, agentId: "a", scheduledTaskId: "sched-1" as never },
    delegatedFrom: null,
    deletedAt: null,
    lineage: rootLineage,
  };
  const threads = [dm, localGroup, task, watch];

  it("按导航模式分发线程：成员返回空、消息返回本地 dm/group、任务返回顶层 task", () => {
    expect(filterClubSidebarThreads(threads, "members")).toEqual([]);
    expect(filterClubSidebarThreads(threads, "messages")).toEqual([dm, localGroup]);
    expect(filterClubSidebarThreads(threads, "tasks")).toEqual([task]);
  });
});

describe("searchClubInbox", () => {
  const envId = "env-local" as EnvironmentId;
  const remoteEnvId = "env-remote" as EnvironmentId;
  const defaultModel = {
    instanceId: "inst-1",
    model: "claude-sonnet-4",
  } as unknown as NonNullable<ClubAgent["modelSelection"]>;

  const makeAgent = (name: string, overrides: Partial<ClubAgent> = {}): ClubAgent => ({
    name,
    description: "",
    defaultProjectId: null as ProjectId | null,
    modelSelection: defaultModel,
    ...overrides,
  });

  const makeThread = (
    id: string,
    title: string,
    club: ClubInboxSearchThreadInput["club"],
    createdAt: string,
    overrides: Partial<ClubInboxSearchThreadInput> = {},
  ): ClubInboxSearchThreadInput => ({
    environmentId: envId,
    id: id as ThreadId,
    title,
    createdAt,
    linkOrigin: null,
    club,
    ...overrides,
  });

  const makeHubRoom = (
    overrides: Partial<HubLocalRoomSummary> & Pick<HubLocalRoomSummary, "id" | "kind">,
  ): HubLocalRoomSummary => ({
    name: null,
    description: null,
    parentRoomId: null,
    sourceSeq: null,
    assigneeAgentId: null,
    taskNumber: null,
    taskStatus: null,
    lastSeq: 0,
    visibility: "private",
    ownerUserId: "u-self",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    lastReadSeq: 0,
    unreadCount: 0,
    memberCount: 2,
    members: [],
    lastMessage: null,
    ...overrides,
  });

  const makeServerMatch = (
    threadId: string,
    snippet: string,
    source: "user" | "assistant" = "assistant",
  ): EnvironmentThreadSearchMatch => ({
    environmentId: envId,
    threadId: threadId as ThreadId,
    projectId: "proj-1" as ProjectId,
    snippet,
    source,
    messageCreatedAt: "2026-12-20T10:00:00.000Z",
  });

  const runSearch = (
    query: string,
    overrides: Partial<Parameters<typeof searchClubInbox>[0]> = {},
  ) =>
    searchClubInbox({
      query,
      threads: [],
      settledThreadKeys: new Set(),
      hiddenThreadKeys: new Set(),
      agentsByEnvironment: new Map(),
      ownedEnvironmentIds: new Set([envId]),
      hubRooms: [],
      currentUserId: "u-self",
      serverMatchByKey: new Map(),
      inboxMessageAt: (thread) => Date.parse(thread.createdAt),
      resolveRoomName: (room) => {
        if (room.kind === "dm_human") {
          return (
            room.members.find((m) => m.actorKind === "user" && m.actorId !== "u-self")?.name ??
            "Direct message"
          );
        }
        if (room.kind === "dm_agent") {
          return room.members.find((m) => m.actorKind === "agent")?.name ?? "Direct message";
        }
        return room.name ?? "Group chat";
      },
      ...overrides,
    });

  it("本地 Agent DM 按当前 agent.name（含拼音）、thread.title 和消息内容匹配，并按主/活跃线程去重", () => {
    const agentsByEnvironment = new Map([
      [
        envId,
        {
          "agent-a": makeAgent("前端架构师"),
          "agent-b": makeAgent("未开聊助手"),
          "agent-broken": makeAgent("残缺助手", { modelSelection: null }),
        },
      ],
      [remoteEnvId, { "agent-remote": makeAgent("远端助手") }],
    ]);
    const canonicalDm = makeThread(
      "agent-a",
      "旧昵称A酱",
      { kind: "dm", agentId: "agent-a" },
      "2026-12-20T10:00:00.000Z",
    );
    const oldSettledDm = makeThread(
      "legacy-dm-1",
      "旧昵称A酱",
      { kind: "dm", agentId: "agent-a" },
      "2026-12-21T10:00:00.000Z",
    );
    const oldHiddenDm = makeThread(
      "legacy-dm-2",
      "老会话标题",
      { kind: "dm", agentId: "agent-a" },
      "2026-12-19T10:00:00.000Z",
    );
    const settledKeys = new Set([`${envId}:legacy-dm-1`]);
    const hiddenKeys = new Set([`${envId}:legacy-dm-2`]);
    const threads = [oldSettledDm, oldHiddenDm, canonicalDm];

    // 按改名后的当前 agent.name 搜：合并三条同 agentId 历史线程，只出一条活跃规范主线程
    const byCurrentName = runSearch("前端架构师", {
      threads,
      settledThreadKeys: settledKeys,
      hiddenThreadKeys: hiddenKeys,
      agentsByEnvironment,
    });
    expect(byCurrentName.map((r) => ({ kind: r.kind, key: r.key, title: r.title }))).toEqual([
      { kind: "thread", key: `${envId}:agent-a`, title: "前端架构师" },
    ]);

    // 拼音命中当前 agent.name
    expect(
      runSearch("qianduan", {
        threads,
        settledThreadKeys: settledKeys,
        agentsByEnvironment,
      }).map((r) => r.key),
    ).toEqual([`${envId}:agent-a`]);

    // 按旧 thread.title 仍可命中对应线程
    expect(
      runSearch("老会话标题", {
        threads,
        settledThreadKeys: settledKeys,
        hiddenThreadKeys: hiddenKeys,
        agentsByEnvironment,
      }).map((r) => r.key),
    ).toEqual([`${envId}:legacy-dm-2`]);

    // 仅旧线程命中服务端消息内容时，仍返回该线程并携带 searchMatch
    const contentMatch = makeServerMatch("legacy-dm-2", "排查 nginx 502 错误");
    const byContent = runSearch("nginx", {
      threads,
      settledThreadKeys: settledKeys,
      hiddenThreadKeys: hiddenKeys,
      agentsByEnvironment,
      serverMatchByKey: new Map([[threadSearchMatchKey(contentMatch), contentMatch]]),
    });
    expect(byContent).toHaveLength(1);
    expect(byContent[0]).toMatchObject({
      kind: "thread",
      key: `${envId}:legacy-dm-2`,
      matchReason: "content",
      searchMatch: contentMatch,
    });

    // 名字已命中时不挂 searchMatch（避免点进 DM 触发旧消息查找）
    const byNameWithServerHit = runSearch("前端架构师", {
      threads,
      settledThreadKeys: settledKeys,
      agentsByEnvironment,
      serverMatchByKey: new Map([
        [
          threadSearchMatchKey({ environmentId: envId, threadId: "agent-a" as ThreadId }),
          makeServerMatch("agent-a", "前端架构师方案"),
        ],
      ]),
    });
    expect(byNameWithServerHit).toHaveLength(1);
    expect(byNameWithServerHit[0]).toMatchObject({
      kind: "thread",
      key: `${envId}:agent-a`,
      matchReason: "name",
      searchMatch: null,
    });

    // 未建本地线程的自有已配置 Agent 名称命中时直达，非 owned 环境和无模型无 setupStep 的不出现
    const virtualAgent = runSearch("助手", {
      threads,
      agentsByEnvironment,
    });
    expect(virtualAgent.map((r) => ({ kind: r.kind, key: r.key, title: r.title }))).toEqual([
      { kind: "agent", key: `club-agent:${envId}:agent-b`, title: "未开聊助手" },
    ]);
  });

  it("本地多 Agent 群按群名、成员名和消息内容匹配", () => {
    const agentsByEnvironment = new Map([
      [
        envId,
        {
          "agent-1": makeAgent("策划小美"),
          "agent-2": makeAgent("研发老王"),
        },
      ],
    ]);
    const localGroup = makeThread(
      "club-local-group:g1",
      "版本发布作战室",
      { kind: "group", agentId: "agent-1", memberAgentIds: ["agent-1", "agent-2"] },
      "2026-12-20T12:00:00.000Z",
    );
    const mergedLocalGroup = makeThread(
      "club-local-group:g2",
      "版本发布作战室",
      {
        kind: "group",
        agentId: "agent-1",
        memberAgentIds: ["agent-1", "agent-2"],
        hubRoomId: "hub-room-g2",
      },
      "2026-12-20T12:05:00.000Z",
    );

    expect(
      runSearch("作战室", { threads: [localGroup, mergedLocalGroup], agentsByEnvironment }).map(
        (r) => ({
          key: r.key,
          matchReason: r.matchReason,
        }),
      ),
    ).toEqual([{ key: `${envId}:club-local-group:g1`, matchReason: "name" }]);

    // 搜成员名命中（同时带回未建线程的 agent-2，群在 member 层）
    const byMember = runSearch("研发老王", { threads: [localGroup], agentsByEnvironment });
    expect(byMember.map((r) => ({ kind: r.kind, key: r.key, matchReason: r.matchReason }))).toEqual(
      [
        { kind: "agent", key: `club-agent:${envId}:agent-2`, matchReason: "name" },
        { kind: "thread", key: `${envId}:club-local-group:g1`, matchReason: "member" },
      ],
    );

    // 搜消息内容命中
    const match = makeServerMatch("club-local-group:g1", "回滚灰度配置");
    const byContent = runSearch("灰度配置", {
      threads: [localGroup],
      agentsByEnvironment,
      serverMatchByKey: new Map([[threadSearchMatchKey(match), match]]),
    });
    expect(byContent[0]).toMatchObject({
      kind: "thread",
      key: `${envId}:club-local-group:g1`,
      matchReason: "content",
      searchMatch: match,
    });
  });

  it("Hub 房间纳入 dm_human、dm_agent、group（含 hidden 历史会话）并排除 task 房", () => {
    const hubRooms: HubLocalRoomSummary[] = [
      makeHubRoom({
        id: "room-dm-human",
        kind: "dm_human",
        hidden: true,
        updatedAt: "2026-12-18T10:00:00.000Z",
        members: [
          { actorKind: "user", actorId: "u-self", name: "我自己", avatarUrl: null },
          { actorKind: "user", actorId: "u-colleague", name: "张伟", avatarUrl: null },
        ],
        lastMessage: {
          text: "**方案**已发你邮箱",
          senderName: "张伟",
          createdAt: "2026-12-19T08:00:00.000Z",
        },
      }),
      makeHubRoom({
        id: "room-dm-agent",
        kind: "dm_agent",
        updatedAt: "2026-12-20T08:00:00.000Z",
        members: [
          { actorKind: "user", actorId: "u-self", name: "我自己", avatarUrl: null },
          {
            actorKind: "agent",
            actorId: "ext-agent-1",
            name: "测试专员Bot",
            avatarUrl: null,
            ownerName: "李敏",
          },
        ],
        lastMessage: {
          text: "回归报告已完成",
          senderName: "测试专员Bot",
          createdAt: "2026-12-20T09:00:00.000Z",
        },
      }),
      makeHubRoom({
        id: "room-group",
        kind: "group",
        name: "架构评审群",
        updatedAt: "2026-12-21T08:00:00.000Z",
        members: [
          { actorKind: "user", actorId: "u-self", name: "我自己", avatarUrl: null },
          { actorKind: "user", actorId: "u-wang", name: "王芳", avatarUrl: null },
        ],
        lastMessage: {
          text: "明天评审性能指标",
          senderName: "王芳",
          createdAt: "2026-12-21T09:00:00.000Z",
        },
      }),
      makeHubRoom({
        id: "room-task",
        kind: "task",
        name: "架构评审群任务",
        updatedAt: "2026-12-22T08:00:00.000Z",
        members: [{ actorKind: "user", actorId: "u-wang", name: "王芳", avatarUrl: null }],
        lastMessage: {
          text: "任务进度更新",
          senderName: "王芳",
          createdAt: "2026-12-22T08:00:00.000Z",
        },
      }),
    ];

    // hidden 的 dm_human 可被姓名和拼音搜到
    expect(runSearch("zhangwei", { hubRooms }).map((r) => r.key)).toEqual([
      "club-group:room-dm-human",
    ]);

    // dm_agent 可按 Agent 名与 Owner 姓名搜到
    expect(runSearch("测试专员", { hubRooms }).map((r) => r.key)).toEqual([
      "club-group:room-dm-agent",
    ]);
    expect(
      runSearch("李敏", { hubRooms }).map((r) => ({ key: r.key, matchReason: r.matchReason })),
    ).toEqual([{ key: "club-group:room-dm-agent", matchReason: "member" }]);

    // 联机群按群名、成员名、lastMessage.text 命中，且排除 task 房与自己姓名误命中
    expect(runSearch("架构评审", { hubRooms }).map((r) => r.key)).toEqual([
      "club-group:room-group",
    ]);
    expect(runSearch("王芳", { hubRooms }).map((r) => r.key)).toEqual(["club-group:room-group"]);
    expect(
      runSearch("方案已发", { hubRooms }).map((r) => ({ key: r.key, matchReason: r.matchReason })),
    ).toEqual([{ key: "club-group:room-dm-human", matchReason: "content" }]);
    expect(runSearch("我自己", { hubRooms })).toEqual([]);
  });

  it("混合结果按 name（精确 > 前缀 > 其余，同级按活跃时间降序）> member > content 排序", () => {
    const agentsByEnvironment = new Map([
      [
        envId,
        {
          "a-exact": makeAgent("设计"),
          "a-prefix-old": makeAgent("设计系统"),
          "a-sub": makeAgent("产品设计"),
          "a-content": makeAgent("运维助手"),
        },
      ],
    ]);
    const threads = [
      makeThread("a-exact", "设计", { kind: "dm", agentId: "a-exact" }, "2026-12-10T00:00:00.000Z"),
      makeThread(
        "a-prefix-old",
        "设计系统",
        { kind: "dm", agentId: "a-prefix-old" },
        "2026-12-11T00:00:00.000Z",
      ),
      makeThread("a-sub", "产品设计", { kind: "dm", agentId: "a-sub" }, "2026-12-22T00:00:00.000Z"),
      makeThread(
        "a-content",
        "运维助手",
        { kind: "dm", agentId: "a-content" },
        "2026-12-23T00:00:00.000Z",
      ),
    ];
    const hubRooms = [
      makeHubRoom({
        id: "hub-prefix-new",
        kind: "group",
        name: "设计评审群",
        updatedAt: "2026-12-21T00:00:00.000Z",
      }),
      makeHubRoom({
        id: "hub-member",
        kind: "group",
        name: "全员频道",
        updatedAt: "2026-12-23T01:00:00.000Z",
        members: [{ actorKind: "user", actorId: "u-2", name: "设计总监", avatarUrl: null }],
      }),
    ];
    const results = runSearch("设计", {
      threads,
      agentsByEnvironment,
      hubRooms,
      serverMatchByKey: new Map([
        [
          threadSearchMatchKey({ environmentId: envId, threadId: "a-content" as ThreadId }),
          makeServerMatch("a-content", "讨论设计规范"),
        ],
      ]),
    });

    expect(results.map((r) => r.key)).toEqual([
      `${envId}:a-exact`, // name: exact
      "club-group:hub-prefix-new", // name: prefix (newer)
      `${envId}:a-prefix-old`, // name: prefix (older)
      `${envId}:a-sub`, // name: substring
      "club-group:hub-member", // member
      `${envId}:a-content`, // content
    ]);
  });

  it("大群（成员超过 9 人）优先按完整 memberNames 匹配第 10 位及群内 Agent", () => {
    const bigGroup = makeHubRoom({
      id: "room-big-group",
      kind: "group",
      name: "全员项目群",
      memberCount: 11,
      members: Array.from({ length: 9 }, (_, index) => ({
        actorKind: "user" as const,
        actorId: `u-${index + 1}`,
        name: `成员${index + 1}`,
        avatarUrl: null,
      })),
      memberNames: [
        ...Array.from({ length: 8 }, (_, index) => `成员${index + 2}`),
        "张伟",
        "部署机器人",
      ],
    });

    expect(
      runSearch("张伟", { hubRooms: [bigGroup] }).map((r) => ({
        key: r.key,
        matchReason: r.matchReason,
        matchedMembers: r.matchedMembers,
      })),
    ).toEqual([
      {
        key: "club-group:room-big-group",
        matchReason: "member",
        matchedMembers: ["张伟"],
      },
    ]);
    expect(runSearch("部署机器人", { hubRooms: [bigGroup] }).map((r) => r.key)).toEqual([
      "club-group:room-big-group",
    ]);
  });

  it("orderClubInboxSearchResults 按已有 key 保序并把新到达项追加在后", () => {
    const first = makeHubRoom({ id: "room-a", kind: "group", name: "群 A" });
    const second = makeHubRoom({ id: "room-b", kind: "group", name: "群 B" });
    const results = runSearch("群", { hubRooms: [first, second] });
    expect(
      orderClubInboxSearchResults(results, ["club-group:room-b", "club-group:missing"]).map(
        (r) => r.key,
      ),
    ).toEqual(["club-group:room-b", "club-group:room-a"]);
  });

  it("无服务端全文命中时支持通过 threadMessagePreview 匹配本地会话最新消息", () => {
    const dm = makeThread(
      "agent-a",
      "A酱",
      { kind: "dm", agentId: "agent-a" },
      "2026-12-01T00:00:00Z",
    );
    const results = runSearch("灰度 发布", {
      threads: [dm],
      agentsByEnvironment: new Map([[envId, { "agent-a": makeAgent("A酱") }]]),
      threadMessagePreview: () => "今晚准备灰度发布 v3.1",
    });
    expect(results.map((r) => ({ key: r.key, matchReason: r.matchReason }))).toEqual([
      { key: `${envId}:agent-a`, matchReason: "content" },
    ]);
  });

  it("只读环境（不在 ownedEnvironmentIds）不返回尚无私聊的 Agent，已有私聊仍可搜到", () => {
    const readonlyEnv = "env-readonly" as EnvironmentId;
    const writableEnv = "env-writable" as EnvironmentId;
    const dm = {
      ...makeThread(
        "agent-existing",
        "架构师",
        { kind: "dm", agentId: "agent-existing" },
        "2026-12-01T00:00:00Z",
      ),
      environmentId: readonlyEnv,
    };
    const results = runSearch("架构", {
      threads: [dm],
      agentsByEnvironment: new Map([
        [
          readonlyEnv,
          { "agent-existing": makeAgent("架构师"), "agent-nodm": makeAgent("架构助手") },
        ],
        [writableEnv, { "agent-writable": makeAgent("架构专家") }],
      ]),
      ownedEnvironmentIds: new Set([writableEnv]),
    });
    expect(results.map((r) => r.key)).toEqual([
      `${readonlyEnv}:agent-existing`,
      `club-agent:${writableEnv}:agent-writable`,
    ]);
  });
});
