import type { HubRoomWithMembers } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { prepareClubQuery, scoreClubCandidatePrepared } from "@t3tools/shared/clubPinyin";

import { resolveJoinedGroupTarget } from "./ClubTargetResolver.ts";
import {
  matchesClubTaskKeyword,
  matchesPreparedClubTaskFilter,
  prepareClubTaskFilter,
  type ClubQueryTaskItem,
} from "./ClubTaskQuery.ts";

describe("Club target resolver & task query hot-path performance invariants", () => {
  it("prepared fuzzy search resolves Chinese, pinyin, and typo queries across 500 groups", () => {
    const groups: HubRoomWithMembers[] = Array.from({ length: 500 }, (_, i) => ({
      id: `grp-${i}`,
      kind: "group" as const,
      visibility: "private" as const,
      name: `示例数字技术产品研发讨论组-${i}号频道`,
      description: `本群用于日常迭代需求对齐、线上故障排查、灰度发布验收与跨端架构评审记录以及每周复盘会议纪要存档编号${i}`,
      parentRoomId: null,
      sourceSeq: null,
      ownerUserId: "u1",
      assigneeAgentId: null,
      taskKey: `DEV${i}`,
      taskNumber: null,
      taskStatus: null,
      lastSeq: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    }));

    const exact = resolveJoinedGroupTarget("示例数字技术产品研发讨论组-42号频道", groups);
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      expect(exact.room.id).toBe("grp-42");
    }

    const ascii = scoreClubCandidatePrepared(prepareClubQuery("dev0"), groups[0]!.name!, [
      groups[0]!.taskKey ?? undefined,
    ]);
    expect(ascii).not.toBeNull();
    expect(ascii!.score).toBeGreaterThan(0);

    const typo = scoreClubCandidatePrepared(prepareClubQuery("研发讨沦"), groups[0]!.name!, [
      groups[0]!.description ?? undefined,
    ]);
    expect(typo).not.toBeNull();
    expect(typo!.score).toBeGreaterThan(0);
  });

  it("prepared task filter matches expected tasks across 5,000 tasks", () => {
    const tasks: ClubQueryTaskItem[] = Array.from({ length: 5000 }, (_, i) => ({
      kind: i % 2 === 0 ? "group" : "dm",
      taskNumber: i + 1,
      ...(i % 2 === 0 ? { groupTaskSeq: i + 1, taskKey: `CLUB${i % 10}` } : {}),
      taskCode: i % 2 === 0 ? `CLUB${i % 10}-${i + 1}` : `MY-${i + 1}`,
      title: `任务 ${i} 发布灰度验收文档整理与回归测试`,
      segment: i % 3 === 0 ? "following" : i % 3 === 1 ? "later" : "completed",
      status: i % 3 === 2 ? "done" : "idle",
      relation: i % 4 === 0 ? "mine" : "assist",
      pendingApproval: i % 25 === 0,
      ...(i % 2 === 0
        ? {
            roomId: `room-${i}`,
            parentGroupId: `grp-${i % 10}`,
            parentGroupName: `研发协作群 ${i % 10}`,
          }
        : {}),
      agentId: `agent-${i % 20}`,
      agentName: `助手${i % 20}`,
      tags: ["群任务", "关注中", `部门${i % 5}`, "研发部"],
      settled: i % 3 === 2,
      archived: false,
      canFollowUp: true,
      canJoin: false,
      updatedAt: "2026-12-01T00:00:00.000Z",
      updatedAtMs: 1_764_547_200_000 + i * 1000,
      searchText: `任务 ${i} 发布灰度验收文档整理与回归测试 研发协作群 ${i % 10} 助手${i % 20} CLUB${i % 10}-${i + 1}`,
    }));

    const prepared = prepareClubTaskFilter({
      groupFilter: "CLUB0",
      tags: ["关注中", "研发部"],
      query: "发布 验收 文档",
    });
    let matched = 0;
    for (const task of tasks) {
      if (matchesPreparedClubTaskFilter(task, prepared)) {
        matched++;
      }
    }
    expect(matched).toBe(167);
    expect(matchesPreparedClubTaskFilter(tasks[0]!, prepared)).toBe(true);
    expect(matchesClubTaskKeyword(tasks[0]!, "发布 验收 文档")).toBe(true);
  });
});
