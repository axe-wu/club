import type {
  ChatAttachment,
  CheckpointId,
  IssueTrackerKind,
  MessageId,
  OrchestrationV2PlanArtifact,
  ProjectId,
  RunId,
  ThreadId,
  ThreadIssueLink,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clubUntrackedDeliverableDirectories,
  formatClubCompactTokens,
  latestReadyCheckpointTurnCount,
  selectClubHubRoomDeliverables,
  selectClubThreadDeliverables,
} from "./clubDeliverables.ts";

function makePr(overrides: Partial<ThreadPullRequestLink> = {}): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "axe-wu/club",
    number: 2583 as ThreadPullRequestLink["number"],
    url: "https://github.com/axe-wu/club/pull/2583",
    source: "created",
    linkedAt: "2026-11-25T05:00:00.000Z",
    stack: null,
    snapshot: {
      state: "open",
      title: "部署 Club 3.0 UAT 并接通 iOS 配对",
      headBranch: "codex/club-next-ios",
      baseBranch: "test3.0",
      isDraft: false,
      updatedAt: "2026-11-25T05:00:00.000Z",
      syncedAt: "2026-11-25T05:05:00.000Z",
      additions: 402,
      deletions: 97,
      changedFiles: 23,
      checksState: "failing",
      reviewDecision: null,
      mergeability: "mergeable",
      rebaseRequired: true,
    },
    ...overrides,
  };
}

function makeBaseThread(overrides: Record<string, unknown> = {}) {
  return {
    id: "thread-1" as ThreadId,
    title: "测试任务",
    branch: "codex/club-next-ios",
    worktreePath: "/tmp/wt",
    pullRequests: [],
    issues: [],
    status: "completed" as const,
    settledAt: null,
    archivedAt: null,
    pendingRuntimeRequest: null,
    ...overrides,
  };
}

describe("formatClubCompactTokens", () => {
  it("formats compact token numbers consistently", () => {
    expect(formatClubCompactTokens(0)).toBe("0");
    expect(formatClubCompactTokens(850)).toBe("850");
    expect(formatClubCompactTokens(14_500)).toBe("14.5K");
    expect(formatClubCompactTokens(148_600)).toBe("149K");
    expect(formatClubCompactTokens(1_250_000)).toBe("1.25M");
  });
});

describe("selectClubThreadDeliverables", () => {
  it("研发任务准确汇总 PR 状态、文件/行数统计与缺失项，且绝不被本地脏文件覆盖 PR 指标", () => {
    const openPr = makePr();
    const mergedPr = makePr({
      number: 2598 as ThreadPullRequestLink["number"],
      url: "https://github.com/axe-wu/club/pull/2598",
      snapshot: {
        ...openPr.snapshot!,
        state: "merged",
        title: "试点上线前全局去 T3 化",
        additions: 120,
        deletions: 30,
        changedFiles: 33,
        checksState: "passing",
        rebaseRequired: false,
      },
    });
    const issue: ThreadIssueLink = {
      tracker: "github" as IssueTrackerKind,
      host: "github.com",
      scope: "axe-wu/club",
      projectId: "proj-1" as ProjectId,
      key: "axe-wu/club#2576",
      displayKey: "#2576",
      title: "Club 3.0 改造总进度",
      url: "https://github.com/axe-wu/club/issues/2576",
      source: "manual",
      linkedAt: "2026-11-25T04:00:00.000Z",
    };

    const view = selectClubThreadDeliverables({
      thread: makeBaseThread({
        worktreePath: null,
        pullRequests: [mergedPr, openPr],
        issues: [issue],
      }),
      projection: {
        messages: [],
        plans: [],
        checkpoints: [],
        runtimeRequests: [],
        visibleTurnItems: [],
        providerTurns: [
          {
            status: "completed",
            startedAt: "2026-11-25T05:00:00.000Z" as never,
            completedAt: "2026-11-25T05:02:30.000Z" as never,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 10_000,
              cachedInputTokens: 6_000,
              outputTokens: 2_500,
              hasSubagents: false,
            },
          },
        ],
      },
      // 主工作区残留 4 个无关脏文件：有 PR 时绝不可污染 PR 文件数或混入 diff 行
      gitStatus: {
        workingTree: {
          files: [
            { path: "a.txt", insertions: 0, deletions: 0 },
            { path: "b.txt", insertions: 0, deletions: 0 },
            { path: "c.txt", insertions: 0, deletions: 0 },
            { path: "d.txt", insertions: 0, deletions: 0 },
          ],
        },
      },
    });

    expect(view.pullRequests.map((p) => p.number)).toEqual([2583, 2598]);
    expect(view.prStats).toEqual({
      total: 2,
      open: 1,
      draft: 0,
      merged: 1,
      closed: 0,
      changedFiles: 56,
      additions: 522,
      deletions: 127,
      hasDiffStats: true,
    });
    expect(view.localDiff).toBeNull();
    expect(view.tokenStats).toEqual({
      totalTokens: 12_500,
      inputTokens: 10_000,
      cachedInputTokens: 6_000,
      outputTokens: 2_500,
      turns: 1,
      durationMs: 150_000,
      partial: false,
    });
    // PR 不在 attachments 里重复出现；linked issue 放附件列表而非缺失项
    expect(view.attachments.map((item) => item.kind)).toEqual(["issue"]);
    expect(view.remainingIssues.map((item) => item.id)).toEqual([
      "pr-checks:axe-wu/club:2583",
      "pr-conflict:axe-wu/club:2583",
    ]);
    expect(view.remainingIssues.map((issue) => issue.action.type)).toEqual([
      "open-pr",
      "send-prompt",
    ]);
    expect(view.empty).toBe(false);
  });

  it("非研发任务无 PR 统计，聚合附件列表、本地改动与未完成计划项", () => {
    const pptAttachment: ChatAttachment = {
      type: "file",
      id: "att-ppt-1",
      name: "Club3.0_交付物方案评审.pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      sizeBytes: 2_200_000,
    };
    const proposedPlan = {
      id: "plan-1",
      threadId: "thread-1",
      runId: null,
      nodeId: "node-1",
      kind: "proposed_plan",
      markdown: "# 双端交付物改造方案\n\n细节说明",
      createdAt: "2026-11-25T05:00:00.000Z",
      updatedAt: "2026-11-25T05:00:00.000Z",
    } as unknown as OrchestrationV2PlanArtifact;
    const todoPlan = {
      id: "plan-2",
      threadId: "thread-1",
      runId: null,
      nodeId: "node-2",
      kind: "todo_list",
      steps: [
        { id: "s1", text: "完成现状盘点", status: "completed" },
        { id: "s2", text: "确认移动端入口形态", status: "pending" },
      ],
      createdAt: "2026-11-25T05:01:00.000Z",
      updatedAt: "2026-11-25T05:01:00.000Z",
    } as unknown as OrchestrationV2PlanArtifact;

    const view = selectClubThreadDeliverables({
      thread: makeBaseThread({ branch: null, worktreePath: null }),
      projection: {
        messages: [
          {
            id: "msg-1" as MessageId,
            attachments: [pptAttachment],
            createdAt: "2026-11-25T05:02:00.000Z" as never,
          },
        ],
        plans: [proposedPlan, todoPlan],
        checkpoints: [
          {
            id: "cp-1" as CheckpointId,
            status: "ready",
            appRunOrdinal: 1,
            runId: "run-1" as RunId,
            files: [
              { path: "docs/deliverables-notes.md", kind: "added", additions: 30, deletions: 0 },
              { path: "README.md", kind: "modified", additions: 2, deletions: 1 },
            ],
          },
        ],
        runtimeRequests: [],
        visibleTurnItems: [
          {
            item: {
              type: "tool_call",
              toolName: "mcp__t3-code__html_render",
              output: {
                htmlRender: {
                  attachmentId: "att-html-1",
                  title: "Club 3.0 交付物双端 Demo",
                  height: 700,
                },
              },
            } as never,
          },
        ],
      },
      // 共享主仓上的无关脏文件绝不可混入本任务的本地改动统计。
      gitStatus: {
        workingTree: {
          files: [{ path: "stray-main-repo-file.ts", insertions: 999, deletions: 10 }],
        },
      },
    });

    expect(view.prStats).toBeNull();
    expect(view.localDiff).toEqual({ fileCount: 2, additions: 32, deletions: 1 });
    expect(view.tokenStats).toBeNull();
    expect(
      view.attachments.some(
        (item) => item.kind === "html" && item.title === "Club 3.0 交付物双端 Demo",
      ),
    ).toBe(true);
    expect(view.attachments.some((item) => item.kind === "attachment" && item.tag === "PPTX")).toBe(
      true,
    );
    expect(
      view.attachments.some((item) => item.kind === "plan" && item.title === "双端交付物改造方案"),
    ).toBe(true);
    expect(
      view.attachments.some(
        (item) =>
          item.kind === "workspace-file" && item.relativePath === "docs/deliverables-notes.md",
      ),
    ).toBe(true);
    expect(
      view.attachments.some(
        (item) => item.kind === "workspace-file" && item.relativePath === "README.md",
      ),
    ).toBe(false);
    expect(view.remainingIssues).toHaveLength(1);
    expect(view.remainingIssues[0]?.action.type).toBe("create-task");
  });

  it("非代码任务：展开新建输出目录、过滤 Agent 记忆文件、用户输入排在产出物之后", () => {
    const inputDocx: ChatAttachment = {
      type: "file",
      id: "att-input-docx",
      name: "指标平台语义层建设规范V2.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: 482_400,
    };
    const input = {
      thread: makeBaseThread({ branch: null, worktreePath: "/tmp/wt-non-code" }),
      projection: {
        messages: [
          {
            id: "msg-user" as MessageId,
            role: "user" as const,
            attachments: [inputDocx],
            createdAt: "2026-12-08T05:00:00.000Z" as never,
          },
        ],
        plans: [],
        checkpoints: [],
        runtimeRequests: [],
      },
      gitStatus: {
        workingTree: {
          files: [
            { path: "MEMORY.md", insertions: 0, deletions: 0 },
            { path: "semantic-layer-deck/", insertions: 0, deletions: 0 },
            { path: ".claude/", insertions: 0, deletions: 0 },
          ],
        },
      },
    };

    expect(clubUntrackedDeliverableDirectories(input)).toEqual(["semantic-layer-deck"]);

    const view = selectClubThreadDeliverables({
      ...input,
      untrackedDirectoryFiles: [
        "semantic-layer-deck/index.html",
        "semantic-layer-deck/assets/cover.png",
        "semantic-layer-deck/notes.txt",
        "elsewhere/stray.html",
      ],
    });

    expect(view.attachments.map((item) => item.kind)).toEqual([
      "diff",
      "workspace-file",
      "workspace-file",
      "attachment",
    ]);
    expect(view.attachments.slice(1).map((item) => item.title)).toEqual([
      "index.html",
      "cover.png",
      "指标平台语义层建设规范V2.docx",
    ]);
  });

  it("存在待确认提问时收入缺失项并引导回对话", () => {
    const view = selectClubThreadDeliverables({
      thread: makeBaseThread({
        branch: null,
        pendingRuntimeRequest: {
          id: "req-1",
          kind: "user_input",
          createdAt: "2026-11-25T05:00:00.000Z",
        },
      }),
    });

    expect(view.remainingIssues[0]?.id).toBe("pending-runtime-request");
    expect(view.remainingIssues[0]?.action.type).toBe("go-chat");
  });

  it("空任务返回 empty=true 且无缺失项", () => {
    const view = selectClubThreadDeliverables({
      thread: makeBaseThread({ branch: null, worktreePath: null, status: "running" }),
    });

    expect(view.empty).toBe(true);
    expect(view.pullRequests).toEqual([]);
    expect(view.attachments).toEqual([]);
    expect(view.remainingIssues).toEqual([]);
  });

  it("已废弃任务视为终态：不展示缺失项", () => {
    const archivedPlain = selectClubThreadDeliverables({
      thread: makeBaseThread({
        branch: null,
        worktreePath: null,
        archivedAt: "2026-11-25T06:00:00.000Z",
        pendingRuntimeRequest: {
          id: "req-archived",
          kind: "user_input",
          createdAt: "2026-11-25T05:00:00.000Z",
        },
      }),
    });
    expect(archivedPlain.empty).toBe(true);
    expect(archivedPlain.remainingIssues).toEqual([]);

    const archivedWithPr = selectClubThreadDeliverables({
      thread: makeBaseThread({
        pullRequests: [makePr()],
        archivedAt: "2026-11-25T06:00:00.000Z",
      }),
    });
    expect(archivedWithPr.pullRequests).toHaveLength(1);
    expect(archivedWithPr.remainingIssues).toEqual([]);
  });

  it("PR 统计排除已关闭（closed）未合入 PR 的文件与增删行数，保留有效 PR 净统计", () => {
    const mergedPr = makePr({
      number: 101 as ThreadPullRequestLink["number"],
      snapshot: {
        ...makePr().snapshot!,
        state: "merged",
        changedFiles: 4,
        additions: 50,
        deletions: 12,
      },
    });
    const closedPr = makePr({
      number: 102 as ThreadPullRequestLink["number"],
      snapshot: {
        ...makePr().snapshot!,
        state: "closed",
        changedFiles: 99,
        additions: 2000,
        deletions: 800,
      },
    });
    const mixed = selectClubThreadDeliverables({
      thread: makeBaseThread({ pullRequests: [mergedPr, closedPr] }),
    });
    expect(mixed.prStats).toEqual({
      total: 2,
      open: 0,
      draft: 0,
      merged: 1,
      closed: 1,
      changedFiles: 4,
      additions: 50,
      deletions: 12,
      hasDiffStats: true,
    });

    const onlyClosed = selectClubThreadDeliverables({
      thread: makeBaseThread({ pullRequests: [closedPr] }),
    });
    expect(onlyClosed.prStats).toEqual({
      total: 1,
      open: 0,
      draft: 0,
      merged: 0,
      closed: 1,
      changedFiles: 0,
      additions: 0,
      deletions: 0,
      hasDiffStats: false,
    });
  });

  it("无 PR 本地统计按净 diff 计算：不跨轮 += 虚高、撤回文件归零、共享主仓不混入外部脏文件", () => {
    const checkpoints = [
      {
        id: "cp-1" as CheckpointId,
        status: "ready" as const,
        appRunOrdinal: 1,
        runId: "run-1" as RunId,
        files: [
          { path: "src/app.ts", kind: "modified", additions: 100, deletions: 0 },
          { path: "src/reverted.ts", kind: "added", additions: 40, deletions: 0 },
        ],
      },
      {
        id: "cp-2" as CheckpointId,
        status: "ready" as const,
        appRunOrdinal: 2,
        runId: "run-2" as RunId,
        files: [
          { path: "src/app.ts", kind: "modified", additions: 5, deletions: 80 },
          { path: "src/reverted.ts", kind: "deleted", additions: 0, deletions: 40 },
        ],
      },
    ];
    expect(latestReadyCheckpointTurnCount(checkpoints)).toBe(2);

    const sharedNet = selectClubThreadDeliverables({
      thread: makeBaseThread({ worktreePath: null }),
      projection: { checkpoints },
      fullThreadDiffStats: {
        fileCount: 250,
        additions: 757,
        deletions: 251,
        files: [
          { path: "a/foo.ts", additions: 10, deletions: 2 },
          { path: "src/app.ts", additions: 3, deletions: 1 },
        ],
      },
      gitStatus: {
        workingTree: {
          files: [{ path: "main-repo-dirty.txt", insertions: 500, deletions: 100 }],
        },
      },
    });
    // 直接采用服务端 numstat 净统计（不受 200 文件截断影响），且共享主仓不混入 workingTree 脏文件。
    expect(sharedNet.localDiff).toEqual({ fileCount: 250, additions: 757, deletions: 251 });

    // 全部撤回时净改动归零，localDiff 为 null（即便隔离工作树相对中间提交 HEAD 仍有未提交撤回 diff，也绝不混口径）。
    const revertedNet = selectClubThreadDeliverables({
      thread: makeBaseThread({ worktreePath: "/tmp/wt-reverted" }),
      projection: { checkpoints },
      fullThreadDiffStats: { fileCount: 0, additions: 0, deletions: 0, files: [] },
      gitStatus: {
        workingTree: {
          files: [{ path: "src/app.ts", insertions: 0, deletions: 1 }],
        },
      },
    });
    expect(revertedNet.localDiff).toBeNull();

    // 未加载服务端净统计时的兜底：也不跨轮 += 累加，且共享主仓绝不读取 workingTree。
    const fallbackShared = selectClubThreadDeliverables({
      thread: makeBaseThread({ worktreePath: null }),
      projection: { checkpoints },
      gitStatus: {
        workingTree: {
          files: [{ path: "main-repo-dirty.txt", insertions: 500, deletions: 100 }],
        },
      },
    });
    expect(fallbackShared.localDiff).toEqual({ fileCount: 2, additions: 5, deletions: 120 });
  });
});

describe("selectClubHubRoomDeliverables", () => {
  const snapshot = (state: "open" | "merged", checksState: "passing" | "failing") => ({
    state,
    title: "修复登录",
    headBranch: "fix/login",
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-12-04T00:00:00.000Z",
    changedFiles: 12,
    additions: 88,
    deletions: 14,
    checksState,
  });
  const pr = (number: number, snap: ReturnType<typeof snapshot> | null) => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    snapshot: snap,
  });

  it("从 Agent 回复里汇总 PR 列表、PR 统计与附件列表（PR 不重复进附件）", () => {
    const view = selectClubHubRoomDeliverables({
      taskStatus: "open",
      messages: [
        {
          id: "m1",
          senderKind: "agent",
          body: {
            text: "已提 PR",
            pullRequests: [pr(7, snapshot("open", "failing"))],
            plan: { markdown: "# 旧方案" },
          },
        },
        {
          id: "m2",
          senderKind: "user",
          body: { text: "伪造", pullRequests: [pr(9, null)], plan: { markdown: "# 不算" } },
          attachments: [
            { id: "a1", name: "需求.pdf", mimeType: "application/pdf", sizeBytes: 2048 },
          ],
        },
        {
          id: "m3",
          senderKind: "agent",
          body: {
            text: "修好了",
            pullRequests: [pr(7, snapshot("open", "passing")), { number: "bad" }],
            plan: { markdown: "# 新方案\n\n步骤" },
          },
        },
      ],
    });
    expect(view.pullRequests.map((item) => item.number)).toEqual([7]);
    expect(view.prStats).toEqual({
      total: 1,
      open: 1,
      draft: 0,
      merged: 0,
      closed: 0,
      changedFiles: 12,
      additions: 88,
      deletions: 14,
      hasDiffStats: true,
    });
    expect(view.attachments.map((item) => [item.kind, item.title])).toEqual([
      ["plan", "新方案"],
      ["attachment", "需求.pdf"],
    ]);
    expect(view.remainingIssues).toEqual([]);
    expect(view.tokenStats).toBeNull();

    const emptyView = selectClubHubRoomDeliverables({
      taskStatus: "open",
      messages: [{ id: "m1", senderKind: "agent", body: { text: "好的" } }],
    });
    expect(emptyView.empty).toBe(true);

    const zeroDiffView = selectClubHubRoomDeliverables({
      taskStatus: "open",
      messages: [
        {
          id: "m1",
          senderKind: "agent",
          body: {
            text: "空 PR",
            pullRequests: [
              pr(5, {
                ...snapshot("open", "passing"),
                changedFiles: 0,
                additions: 0,
                deletions: 0,
              }),
            ],
          },
        },
      ],
    });
    expect(zeroDiffView.prStats?.total).toBe(1);
    expect(zeroDiffView.prStats?.hasDiffStats).toBe(false);
  });

  it("群任务的 CI、冲突和审查阻塞项只能打开 PR", () => {
    const blocked = {
      ...snapshot("open", "failing"),
      mergeability: "conflicting",
      reviewDecision: "changes-requested",
    };
    const view = selectClubHubRoomDeliverables({
      taskStatus: "open",
      messages: [
        {
          id: "m1",
          senderKind: "agent",
          body: { text: "x", pullRequests: [pr(3, blocked)] },
        },
      ],
    });
    expect(view.remainingIssues.map(({ severity }) => severity)).toEqual(["fail", "warn", "fail"]);
    for (const issue of view.remainingIssues) {
      expect(issue.action).toEqual({ type: "open-url", url: "https://github.com/acme/app/pull/3" });
    }
  });

  it("提取 html_render 交互页面并去重对应截图，过期后回退到截图", () => {
    const screenshot = {
      id: "shot-1",
      name: "看板.png",
      mimeType: "image/png",
      sizeBytes: 4096,
    };
    const report = {
      id: "doc-1",
      name: "汇总.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 12000,
    };
    const messages = [
      {
        id: "m1",
        senderKind: "agent" as const,
        body: {
          text: "见看板与报表",
          htmlRenders: [
            {
              title: "经营看板",
              nodeId: "node-1",
              assetPath: "/api/assets/tok.sig/board.html",
              expiresAt: 5_000,
              screenshotName: "看板.png",
            },
          ],
        },
        attachments: [screenshot, report],
      },
    ];
    const liveView = selectClubHubRoomDeliverables({
      taskStatus: "open",
      messages,
      hubUrl: "https://hub.example.com",
      now: 2_000,
    });
    expect(liveView.attachments).toMatchObject([
      {
        kind: "html",
        title: "经营看板",
        url: "https://hub.example.com/api/hub/relay/node-1/api/assets/tok.sig/board.html",
        screenshot,
      },
      {
        kind: "attachment",
        title: "汇总.xlsx",
      },
    ]);

    const expiredView = selectClubHubRoomDeliverables({
      taskStatus: "open",
      messages,
      hubUrl: "https://hub.example.com",
      now: 6_000,
    });
    expect(expiredView.attachments).toMatchObject([
      {
        kind: "html",
        title: "经营看板",
        url: null,
        screenshot,
      },
      {
        kind: "attachment",
        title: "汇总.xlsx",
      },
    ]);
  });
});
