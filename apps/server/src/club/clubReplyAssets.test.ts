import type {
  HubReplyExtras,
  HubReplyPullRequest,
  OrchestrationV2PlanArtifact,
  OrchestrationV2TurnItem,
  RunId,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  containsDeliverableSecretContent,
  deliverableFileMimeType,
  extractReplyParts,
  hasSensitiveDeliverablePath,
  isSensitiveDeliverableName,
  makeReplyPullRequestTracker,
  REPLY_PULL_REQUEST_REFRESH_EVERY,
  replyExtras,
  replyPullRequestsFingerprint,
  replyActivity,
  rewriteLocalReferences,
} from "./clubReplyAssets.ts";

const HOME = "/Users/owner";

describe("rewriteLocalReferences", () => {
  it("取出本机图片，本机文件链接只留链接文字，主目录路径换成 ~，网络链接不动", () => {
    const { text, images, files } = rewriteLocalReferences(
      [
        "结果见图 ![趋势图](/Users/owner/work/chart.png) 和 ![](<~/shots/a b.jpg>)",
        "设计稿 [agent-lease-design.md](/Users/owner/repo/docs/agent-lease-design.md:12)",
        "附件 [报告](file:///Users/owner/out/report.pdf)",
        "PR [#12](https://github.com/x/y/pull/12) 与图 ![logo](https://example.com/a.png)",
        "日志在 `/Users/owner/.club/logs/run.log`",
        "非图片 ![数据](/Users/owner/data.csv)",
      ].join("\n"),
      HOME,
    );
    expect(images).toEqual([
      { path: "/Users/owner/work/chart.png", name: "chart.png" },
      { path: "/Users/owner/shots/a b.jpg", name: "a b.jpg" },
    ]);
    expect(files).toEqual([
      { path: "/Users/owner/data.csv", name: "data.csv" },
      { path: "/Users/owner/repo/docs/agent-lease-design.md", name: "agent-lease-design.md" },
      { path: "/Users/owner/out/report.pdf", name: "report.pdf" },
    ]);
    expect(text).toContain("结果见图  和 \n");
    expect(text).toContain("设计稿 agent-lease-design.md\n");
    expect(text).toContain("附件 报告\n");
    expect(text).toContain(
      "PR [#12](https://github.com/x/y/pull/12) 与图 ![logo](https://example.com/a.png)",
    );
    expect(text).toContain("日志在 `~/.club/logs/run.log`");
    expect(text).toContain("非图片 数据");
    expect(text).not.toContain("/Users/owner");
  });
});

describe("deliverableFileMimeType & isSensitiveDeliverableName", () => {
  it("识别常见非图片交付文件格式并拒绝敏感文件名", () => {
    expect(deliverableFileMimeType("/w/Q4汇报.pptx")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(deliverableFileMimeType("/w/台账.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(deliverableFileMimeType("/w/方案.pdf")).toBe("application/pdf");
    expect(deliverableFileMimeType("/w/说明.docx")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(deliverableFileMimeType("/w/demo.mp4")).toBe("video/mp4");
    expect(deliverableFileMimeType("/w/index.ts")).toBeUndefined();
    expect(deliverableFileMimeType("/w/service-account.json")).toBeUndefined();
    expect(deliverableFileMimeType("/w/appsettings.json")).toBeUndefined();
    expect(deliverableFileMimeType("/w/export.csv")).toBeUndefined();
    expect(deliverableFileMimeType("/w/notes.txt")).toBeUndefined();
    expect(deliverableFileMimeType("/w/bundle.zip")).toBeUndefined();

    expect(isSensitiveDeliverableName("Q4汇报.pptx")).toBe(false);
    expect(isSensitiveDeliverableName("api_secret.pdf")).toBe(true);
    expect(isSensitiveDeliverableName("service-account.md")).toBe(true);
    expect(isSensitiveDeliverableName("gcp-apikey.md")).toBe(true);
    expect(isSensitiveDeliverableName("my-token.json")).toBe(true);
    expect(isSensitiveDeliverableName(".env.production")).toBe(true);
    expect(isSensitiveDeliverableName("id_ed25519")).toBe(true);
    expect(hasSensitiveDeliverablePath("reports/Q4汇报.pptx")).toBe(false);
    expect(hasSensitiveDeliverablePath("secrets/report.pdf")).toBe(true);
    expect(hasSensitiveDeliverablePath("creds/summary.pdf")).toBe(true);
    expect(hasSensitiveDeliverablePath(".git/config.txt")).toBe(true);

    const enc = new TextEncoder();
    expect(containsDeliverableSecretContent("text/markdown", enc.encode("# 正常文档"))).toBe(false);
    expect(
      containsDeliverableSecretContent(
        "text/markdown",
        enc.encode("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"),
      ),
    ).toBe(true);
    expect(
      containsDeliverableSecretContent("text/markdown", enc.encode("key=AKIAIOSFODNN7EXAMPLE")),
    ).toBe(true);
  });
});

describe("extractReplyParts", () => {
  const base = { id: "i", threadId: "t", runId: "r", createdAt: "", updatedAt: "" } as const;
  it("并入 send_to_user 内容并收集 html_render 画面", () => {
    const items = [
      {
        ...base,
        type: "dynamic_tool",
        toolName: "mcp__t3-code__send_to_user",
        input: {},
        output: { sentMessage: "这是方案草稿" },
      },
      {
        ...base,
        type: "dynamic_tool",
        toolName: "mcp__t3-code__html_render",
        input: {},
        output: { htmlRender: { attachmentId: "t-abc-html", title: "样式稿", height: 400 } },
      },
      {
        ...base,
        type: "assistant_message",
        phase: "final_answer",
        messageId: "m",
        text: "已完成",
        streaming: false,
      },
    ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>;
    expect(extractReplyParts(items)).toEqual({
      text: "这是方案草稿\n\n已完成",
      htmlRenders: [{ attachmentId: "t-abc-html", title: "样式稿" }],
    });
  });

  it("提取成功调用的 club_message_agent publish/dispatch 正文并按 messageId 去重，忽略 send/失败/非 Club 工具；支持排除 assistant_message", () => {
    const items = [
      {
        ...base,
        status: "completed",
        type: "dynamic_tool",
        toolName: "club.club_message_agent",
        input: { action: "send", target: "kobe", note: "私下说明", requiresReply: true },
        output: { messageId: "msg:send-1", target: "Kobe" },
      },
      {
        ...base,
        status: "completed",
        type: "dynamic_tool",
        toolName: "mcp__club__club_message_agent",
        input: { action: "publish", text: "公开结论：问题已修复。" },
        output: {
          content: [{ type: "text", text: JSON.stringify({ messageId: "msg:pub-1" }) }],
          structuredContent: { messageId: "msg:pub-1" },
        },
      },
      {
        // 幂等重试返回同一 messageId，不重复拼接
        ...base,
        status: "completed",
        type: "dynamic_tool",
        toolName: "club_message_agent",
        input: { action: "publish", text: "公开结论：问题已修复。" },
        output: { messageId: "msg:pub-1" },
      },
      {
        ...base,
        status: "completed",
        type: "dynamic_tool",
        toolName: "club_message_agent",
        input: { action: "dispatch", targets: ["kobe"], text: "请 Kobe 审计本次改动。" },
        output: { messageId: "msg:dispatch-1" },
      },
      {
        // 失败调用、未完成调用、错误输出、无 messageId 输出与非 Club 工具均不提取
        ...base,
        status: "failed",
        type: "dynamic_tool",
        toolName: "club_message_agent",
        input: { action: "publish", text: "不应出现：failed" },
        output: { messageId: "msg:fail-status" },
      },
      {
        ...base,
        status: "completed",
        type: "dynamic_tool",
        toolName: "club_message_agent",
        input: { action: "publish", text: "不应出现：isError" },
        output: { isError: true, error: "普通公开发言请直接输出正文。" },
      },
      {
        ...base,
        status: "completed",
        type: "dynamic_tool",
        toolName: "club_message_agent",
        input: { action: "publish", text: "不应出现：无 messageId" },
        output: "Error: tool rejected",
      },
      {
        ...base,
        status: "completed",
        type: "dynamic_tool",
        toolName: "mcp__other__club_message_agent",
        input: { action: "publish", text: "不应出现：非 Club 工具" },
        output: { messageId: "msg:other-1" },
      },
      {
        ...base,
        status: "completed",
        type: "assistant_message",
        phase: "final_answer",
        messageId: "m-assistant",
        text: "仅私下可见的回复",
        streaming: false,
      },
    ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>;

    expect(extractReplyParts(items)).toEqual({
      text: "公开结论：问题已修复。\n\n请 Kobe 审计本次改动。\n\n仅私下可见的回复",
      htmlRenders: [],
    });
    expect(extractReplyParts(items, { excludeAssistantMessages: true })).toEqual({
      text: "公开结论：问题已修复。\n\n请 Kobe 审计本次改动。",
      htmlRenders: [],
    });
  });
});

describe("replyExtras", () => {
  const runId = "run-2" as RunId;
  const link = (
    number: number,
    linkedAt: string,
    extra: Partial<ThreadPullRequestLink> = {},
  ): ThreadPullRequestLink => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "agent",
    linkedAt,
    snapshot: null,
    stack: null,
    ...extra,
  });
  const plan = (id: string, planRunId: string, markdown: string) =>
    ({
      id,
      threadId: "t",
      runId: planRunId,
      nodeId: "n",
      status: "active",
      kind: "proposed_plan",
      markdown,
    }) as unknown as OrchestrationV2PlanArtifact;

  it("带上线程 PR，本轮新关联的标 linkedInReply；隐藏的与非 http 链接丢弃", () => {
    const extras = replyExtras({
      pullRequests: [
        link(1, "2026-12-01T00:00:00.000Z"),
        link(2, "2026-12-04T10:00:00.000Z"),
        link(3, "2026-12-04T10:00:00.000Z", { source: "stack-dismissed" }),
        link(4, "2026-12-04T10:00:00.000Z", { url: "javascript:alert(1)" }),
      ],
      plans: [],
      runId,
      runRequestedAtMs: Date.parse("2026-12-04T09:00:00.000Z"),
      homeDir: HOME,
    });
    expect(extras.plan).toBeUndefined();
    expect(
      extras.pullRequests?.map(({ number, linkedInReply }) => [number, linkedInReply]),
    ).toEqual([
      [2, true],
      [1, undefined],
    ]);
  });

  it("只取本轮最新方案，并改写本机路径", () => {
    const extras = replyExtras({
      pullRequests: [],
      plans: [
        plan("p1", "run-1", "# 旧方案"),
        plan("p2", runId, "# 方案一"),
        plan(
          "p3",
          runId,
          "# 方案二\n\n改 [设计](/Users/owner/repo/design.md) 与 /Users/owner/repo/a.ts",
        ),
      ],
      runId,
      runRequestedAtMs: 0,
      homeDir: HOME,
    });
    expect(extras.pullRequests).toBeUndefined();
    expect(extras.plan?.markdown).toBe("# 方案二\n\n改 设计 与 ~/repo/a.ts");
    expect(
      replyExtras({ pullRequests: [], plans: [], runId, runRequestedAtMs: 0, homeDir: HOME }),
    ).toEqual({});
  });
});

describe("makeReplyPullRequestTracker", () => {
  const pr = (
    number: number,
    title: string,
    options: { linkedInReply?: true; syncedAt?: string } = {},
  ): HubReplyPullRequest => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    snapshot: {
      state: "open",
      title,
      headBranch: `feature-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-12-04T10:00:00.000Z",
      syncedAt: options.syncedAt ?? "2026-12-04T10:00:00.000Z",
    } as HubReplyPullRequest["snapshot"],
    ...(options.linkedInReply ? { linkedInReply: true as const } : {}),
  });
  const extras = (...pullRequests: HubReplyPullRequest[]): HubReplyExtras => ({ pullRequests });
  const send = (
    tracker: ReturnType<typeof makeReplyPullRequestTracker>,
    key: string,
    input: HubReplyExtras,
  ) => {
    const selected = tracker.select(key, input);
    tracker.record(key, selected.fingerprint, selected.omitted);
    return selected.extras.pullRequests?.map((item) => item.number) ?? null;
  };

  it("PR 集合与快照没变时省略，变化后重新全量带上", () => {
    const tracker = makeReplyPullRequestTracker();
    expect(send(tracker, "room:a", extras(pr(1, "a"), pr(2, "b")))).toEqual([1, 2]);
    // 顺序不同、只刷新了同步时间都不算变化
    expect(send(tracker, "room:a", extras(pr(2, "b"), pr(1, "a")))).toBeNull();
    expect(
      send(
        tracker,
        "room:a",
        extras(pr(1, "a", { syncedAt: "2026-12-05T00:00:00.000Z" }), pr(2, "b")),
      ),
    ).toBeNull();
    // 快照变了
    expect(send(tracker, "room:a", extras(pr(1, "a2"), pr(2, "b")))).toEqual([1, 2]);
    // 集合变了
    expect(send(tracker, "room:a", extras(pr(1, "a2")))).toEqual([1]);
    // 其他房间各自独立
    expect(send(tracker, "room:b", extras(pr(1, "a2")))).toEqual([1]);
  });

  it("本轮新关联的卡片总是带上，且 linkedInReply 不计入指纹", () => {
    const tracker = makeReplyPullRequestTracker();
    expect(send(tracker, "k", extras(pr(1, "a", { linkedInReply: true })))).toEqual([1]);
    expect(send(tracker, "k", extras(pr(1, "a")))).toBeNull();
    expect(send(tracker, "k", extras(pr(1, "a", { linkedInReply: true })))).toEqual([1]);
    expect(replyPullRequestsFingerprint([pr(1, "a", { linkedInReply: true })])).toBe(
      replyPullRequestsFingerprint([pr(1, "a")]),
    );
  });

  it("未记录发出成功时不省略；连续省略满上限后重带一次", () => {
    const tracker = makeReplyPullRequestTracker();
    expect(tracker.select("k", extras(pr(1, "a"))).omitted).toBe(false);
    expect(tracker.select("k", extras(pr(1, "a"))).omitted).toBe(false);
    expect(send(tracker, "k", extras(pr(1, "a")))).toEqual([1]);
    for (let index = 0; index < REPLY_PULL_REQUEST_REFRESH_EVERY; index += 1) {
      expect(send(tracker, "k", extras(pr(1, "a")))).toBeNull();
    }
    expect(send(tracker, "k", extras(pr(1, "a")))).toEqual([1]);
    expect(send(tracker, "k", extras(pr(1, "a")))).toBeNull();
  });

  it("没有 PR 时原样返回；超出容量淘汰最旧的键", () => {
    const tracker = makeReplyPullRequestTracker(1);
    expect(tracker.select("k", { plan: { markdown: "x" } }).extras).toEqual({
      plan: { markdown: "x" },
    });
    send(tracker, "a", extras(pr(1, "a")));
    send(tracker, "b", extras(pr(1, "a")));
    expect(send(tracker, "a", extras(pr(1, "a")))).toEqual([1]);
  });
});

describe("replyActivity", () => {
  const base = {
    threadId: "thread-1",
    runId: "run-1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
  const item = (id: string, fields: Record<string, unknown>) =>
    ({ ...base, id, ...fields }) as unknown as OrchestrationV2TurnItem;

  it("只给最新清单、计数与公开网页，不带命令与路径", () => {
    const activity = replyActivity({
      turnItems: [
        item("t1", {
          type: "todo_list",
          planId: "p",
          steps: [{ id: "a", text: "旧", status: "pending" }],
        }),
        item("f1", { type: "file_change", fileName: "src/a.ts" }),
        item("f2", { type: "file_change", fileName: "src/a.ts" }),
        item("f3", { type: "file_change", fileName: "src/b.ts" }),
        item("c1", { type: "command_execution", input: "export TOKEN=secret && vp test" }),
        item("c2", { type: "command_execution", input: "tail -f log", monitor: true }),
        item("w1", {
          type: "web_search",
          results: [
            { title: "Effect 文档", url: "https://effect.website/docs" },
            { url: "https://effect.website/docs" },
            { title: "本机", url: "file:///Users/owner/secret.txt" },
          ],
        }),
        item("t2", {
          type: "todo_list",
          planId: "p",
          steps: [
            { id: "a", text: "读 /Users/owner/repo/README.md", status: "completed" },
            { id: "b", text: "写实现", status: "running" },
          ],
        }),
      ],
      durationMs: 65_000,
      homeDir: HOME,
    });
    expect(activity).toEqual({
      progress: {
        steps: [
          { text: "读 ~/repo/README.md", status: "completed" },
          { text: "写实现", status: "running" },
        ],
      },
      summary: { durationMs: 65_000, filesChanged: 2, commands: 1, webSearches: 1 },
      sources: [{ title: "Effect 文档", url: "https://effect.website/docs" }],
    });
    expect(JSON.stringify(activity)).not.toContain("TOKEN");
    expect(replyActivity({ turnItems: [], durationMs: 1000, homeDir: HOME })).toEqual({});
  });
});
