import type { HubRoom, HubRoomMember } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyClubHubRoomPrefsSnapshot,
  applyClubHubStreamDelta,
  buildClubHubRoomCursors,
  clearClubHubAgentStreamsOnMessage,
  clubHubDeltaNeedsFollowUp,
  jitterClubHubReconnectDelay,
  makeClubHubRoomFocus,
  selectClubHubDisplayStreams,
  summarizeRoomMembers,
  withInheritedTaskMembers,
  type ClubHubAgentStream,
} from "./clubHubSync.ts";

const room = (id: string, overrides: Partial<HubRoom>): HubRoom =>
  ({ id, kind: "group", lastSeq: 5, taskStatus: null, ...overrides }) as HubRoom;

describe("buildClubHubRoomCursors", () => {
  it("只省略本地已追平的已结束任务房", () => {
    const tips: Record<string, number> = { group: 5, open: 5, done: 5, behind: 3, empty: 0 };
    const { cursors, omitted } = buildClubHubRoomCursors(
      [
        room("group", {}),
        room("open", { kind: "task", taskStatus: "open" }),
        room("done", { kind: "task", taskStatus: "done" }),
        room("behind", { kind: "task", taskStatus: "closed" }),
        room("empty", { kind: "task", taskStatus: "closed", lastSeq: 0 }),
      ],
      (item) => tips[item.id] ?? 0,
    );
    expect(cursors).toEqual({ group: 5, open: 5, behind: 3 });
    expect([...omitted].sort()).toEqual(["done", "empty"]);
  });
});

describe("sync delta", () => {
  it("follows a paginated delta or a new sequence in a room whose cursor was omitted", () => {
    const omitted = new Set(["done"]);
    const rooms = [room("done", {}), room("group", { lastSeq: 12 })];
    expect(clubHubDeltaNeedsFollowUp({ hasMore: false, rooms }, omitted, () => 5)).toBe(false);
    expect(clubHubDeltaNeedsFollowUp({ hasMore: false, rooms }, omitted, () => 4)).toBe(true);
    expect(clubHubDeltaNeedsFollowUp({ hasMore: true, rooms: [] }, omitted, () => 0)).toBe(true);
  });

  it("keeps old preferences when absent and invalidates cleared preferences on an empty snapshot", () => {
    const prefs = { roomId: "done", muted: true, hidden: false };
    const stored = new Map([[prefs.roomId, prefs]]);
    const touched = new Set<string>();
    applyClubHubRoomPrefsSnapshot(stored, undefined, touched);
    expect(stored.get("done")).toBe(prefs);
    expect(touched.size).toBe(0);

    applyClubHubRoomPrefsSnapshot(stored, [], touched);
    expect(stored.size).toBe(0);
    expect([...touched]).toEqual(["done"]);
  });
});

describe("jitterClubHubReconnectDelay", () => {
  it("落在退避值的后半区间", () => {
    expect(jitterClubHubReconnectDelay(1000, () => 0)).toBe(500);
    expect(jitterClubHubReconnectDelay(1000, () => 0.999)).toBe(1000);
  });
});

describe("withInheritedTaskMembers", () => {
  const member = (roomId: string, actorKind: "user" | "agent", actorId: string, joinedAt: string) =>
    ({ roomId, actorKind, actorId, lastReadSeq: 3, joinedAt }) satisfies HubRoomMember;
  const task = room("task", {
    kind: "task",
    parentRoomId: "group",
    createdAt: "2026-11-02T00:00:00.000Z",
  });
  const parent = [
    member("group", "user", "alice", "2026-11-01T00:00:00.000Z"),
    member("group", "user", "bob", "2026-11-03T00:00:00.000Z"),
    member("group", "agent", "helper", "2026-11-01T00:00:00.000Z"),
  ];

  it("用父群用户成员补全任务房，保留直属成员和本人已读", () => {
    const own = [
      member("task", "user", "alice", "2026-11-02T00:00:00.000Z"),
      member("task", "agent", "assignee", "2026-11-02T00:00:00.000Z"),
    ];
    expect(withInheritedTaskMembers(task, own, parent)).toEqual([
      ...own,
      {
        roomId: "task",
        actorKind: "user",
        actorId: "bob",
        lastReadSeq: 0,
        joinedAt: "2026-11-03T00:00:00.000Z",
      },
    ]);
  });

  it("列表摘要计数含继承成员，任务房优先保留发起人、主责与协同 Agent", () => {
    const own = [member("task", "agent", "assignee", "2026-11-02T00:00:00.000Z")];
    const summary = summarizeRoomMembers(task, own, parent, 2);
    expect(summary.count).toBe(3);
    expect(summary.preview.map(({ actorId }) => actorId)).toEqual(["assignee", "alice"]);

    const ownedTask = room("task-owned", {
      kind: "task",
      parentRoomId: "group",
      ownerUserId: "bob",
      assigneeAgentId: "assignee",
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    const largeParent = [
      ...Array.from({ length: 12 }, (_, index) =>
        member("group", "user", `u-${index + 1}`, "2026-11-01T00:00:00.000Z"),
      ),
      member("group", "user", "bob", "2026-11-03T00:00:00.000Z"),
    ];
    const prioritized = summarizeRoomMembers(
      ownedTask,
      [
        member("task-owned", "agent", "collab", "2026-11-02T00:00:00.000Z"),
        member("task-owned", "agent", "assignee", "2026-11-02T00:00:00.000Z"),
      ],
      largeParent,
      3,
    );
    expect(prioritized.count).toBe(15);
    expect(prioritized.preview.map(({ actorId }) => actorId)).toEqual([
      "bob",
      "assignee",
      "collab",
    ]);
  });

  it("非任务房原样返回", () => {
    const own = [member("group", "user", "alice", "2026-11-01T00:00:00.000Z")];
    expect(withInheritedTaskMembers(room("group", {}), own, parent)).toBe(own);
  });
});

describe("makeClubHubRoomFocus", () => {
  it("Hub 声明支持后才报告，集合不变不重发，断线后重新报告", () => {
    const sent: Array<ReadonlyArray<string>> = [];
    let writable = true;
    const focus = makeClubHubRoomFocus((frame) => {
      if (!writable) return false;
      sent.push(frame.roomIds);
      return true;
    });
    focus.setRooms(["b", "a", "a"]);
    focus.syncReceived({});
    expect(sent).toEqual([]);
    focus.syncReceived({ hubFeatures: ["roomFocus"] });
    expect(sent).toEqual([["a", "b"]]);
    focus.setRooms(["a", "b"]);
    focus.syncReceived({ hubFeatures: ["roomFocus"] });
    expect(sent).toHaveLength(1);
    writable = false;
    focus.setRooms([]);
    expect(sent).toHaveLength(1);
    writable = true;
    focus.syncReceived({ hubFeatures: ["roomFocus"] });
    expect(sent.at(-1)).toEqual([]);
    focus.reset();
    focus.setRooms(["c"]);
    expect(sent).toHaveLength(2);
    focus.syncReceived({ hubFeatures: ["roomFocus"] });
    expect(sent.at(-1)).toEqual(["c"]);
  });

  it("过滤空字符串与非法房间 ID，避免向 Hub 发送非法 room.focus 帧", () => {
    const sent: Array<ReadonlyArray<string>> = [];
    const focus = makeClubHubRoomFocus((frame) => {
      sent.push(frame.roomIds);
      return true;
    });
    focus.setRooms(["", "room-valid_1", "bad:room/id", ""]);
    focus.syncReceived({ hubFeatures: ["roomFocus"] });
    expect(sent).toEqual([["room-valid_1"]]);

    focus.setRooms([""]);
    expect(sent).toEqual([["room-valid_1"], []]);
  });
});

describe("applyClubHubStreamDelta & clearClubHubAgentStreamsOnMessage", () => {
  it("保留尾部且不从 UTF-16 代理对中间截断，并支持 snapshot 替换与 done 活跃检测", () => {
    const streams = new Map<string, Map<string, ClubHubAgentStream>>();

    const first = applyClubHubStreamDelta(
      streams,
      { roomId: "r1", runId: "run-1", agentId: "a1", delta: "a😀b", status: "thinking" },
      2,
    );
    expect(first).toEqual({ kind: "updated", isNew: true, statusChanged: true });
    // "a😀b" length is 4 (a + high + low + b); last 2 starts on low surrogate, so tail skips to "b"
    expect(streams.get("r1")?.get("run-1")?.text).toBe("b");
    expect(streams.get("r1")?.get("run-1")?.status).toBe("thinking");

    const replaced = applyClubHubStreamDelta(
      streams,
      { roomId: "r1", runId: "run-1", agentId: "a1", delta: "xy", snapshot: true },
      3,
    );
    expect(replaced).toEqual({ kind: "updated", isNew: false, statusChanged: false });
    expect(streams.get("r1")?.get("run-1")).toMatchObject({ text: "xy", status: "thinking" });

    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "bg_wait",
      agentId: "a1",
      delta: "",
      status: "waiting",
    });

    // 正式消息只清常规流，保留 bg_ 等待态。
    expect(clearClubHubAgentStreamsOnMessage(streams, "r1", "a1")).toBe(true);
    expect([...(streams.get("r1")?.keys() ?? [])]).toEqual(["bg_wait"]);

    // 同 Agent 仍有其他流时 agentStillStreaming=true；最后一个结束时为 false。
    applyClubHubStreamDelta(streams, { roomId: "r1", runId: "run-2", agentId: "a1", delta: "hi" });
    expect(
      applyClubHubStreamDelta(streams, {
        roomId: "r1",
        runId: "run-2",
        agentId: "a1",
        delta: "",
        done: true,
      }),
    ).toEqual({ kind: "done", deleted: true, agentStillStreaming: true });
    expect(
      applyClubHubStreamDelta(streams, {
        roomId: "r1",
        runId: "bg_wait",
        agentId: "a1",
        delta: "",
        done: true,
      }),
    ).toEqual({ kind: "done", deleted: true, agentStillStreaming: false });
  });

  it("同房间同 Agent 并存多流时：有正文流优先，纯状态流按最近更新展示，bg_ 审批态不被旧常规流遮挡", () => {
    const streams = new Map<string, Map<string, ClubHubAgentStream>>();
    const selectedStatus = () =>
      selectClubHubDisplayStreams([...(streams.get("r1")?.values() ?? [])]).map(
        (item) => `${item.runId}:${item.status ?? item.text}`,
      );

    // 连续四帧：常规流 running -> waiting，随后 bg_ 接管子代理并切入审批等待与恢复。
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_1",
      agentId: "a1",
      delta: "",
      status: "运行中…",
    });
    expect(selectedStatus()).toEqual(["run_1:运行中…"]);

    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_1",
      agentId: "a1",
      delta: "",
      status: "等待后台任务…",
    });
    expect(selectedStatus()).toEqual(["run_1:等待后台任务…"]);

    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "bg_run_1",
      agentId: "a1",
      delta: "",
      status: "子 Agent 工作中…",
    });
    expect(selectedStatus()).toEqual(["bg_run_1:子 Agent 工作中…"]);

    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "bg_run_1",
      agentId: "a1",
      delta: "",
      status: "等待 Owner 处理权限请求…",
    });
    expect(selectedStatus()).toEqual(["bg_run_1:等待 Owner 处理权限请求…"]);

    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "bg_run_1",
      agentId: "a1",
      delta: "",
      status: "子 Agent 工作中…",
    });
    expect(selectedStatus()).toEqual(["bg_run_1:子 Agent 工作中…"]);

    // 若新续跑流已经开始输出真实正文，即使 bg_ 状态帧后到也不遮挡正文输出。
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_2",
      agentId: "a1",
      delta: "已汇总结果",
    });
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "bg_run_1",
      agentId: "a1",
      delta: "",
      status: "等待后台任务…",
    });
    expect(selectedStatus()).toEqual(["run_2:已汇总结果"]);

    // 收尾清除所有流后为空。
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_1",
      agentId: "a1",
      delta: "",
      done: true,
    });
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "bg_run_1",
      agentId: "a1",
      delta: "",
      done: true,
    });
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_2",
      agentId: "a1",
      delta: "",
      done: true,
    });
    expect(selectedStatus()).toEqual([]);

    // 多 Agent 并发推流时，交替收到正文 delta 绝不翻转既有行顺序，避免气泡来回跳动。
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_a",
      agentId: "a1",
      delta: "第一句",
    });
    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_b",
      agentId: "a2",
      delta: "第二句",
    });
    expect(selectedStatus()).toEqual(["run_a:第一句", "run_b:第二句"]);

    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_a",
      agentId: "a1",
      delta: "继续",
    });
    expect(selectedStatus()).toEqual(["run_a:第一句继续", "run_b:第二句"]);

    applyClubHubStreamDelta(streams, {
      roomId: "r1",
      runId: "run_b",
      agentId: "a2",
      delta: "补充",
    });
    expect(selectedStatus()).toEqual(["run_a:第一句继续", "run_b:第二句补充"]);

    // 各 Agent 唯一时保持原引用不额外分配。
    const unique: ClubHubAgentStream[] = [
      { roomId: "r1", runId: "bg_run1", agentId: "a1", text: "", status: "等待后台任务…" },
      { roomId: "r1", runId: "run3", agentId: "a2", text: "hello" },
    ];
    expect(selectClubHubDisplayStreams(unique)).toBe(unique);
  });
});
