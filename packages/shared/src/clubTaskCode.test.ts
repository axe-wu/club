import { describe, expect, it } from "vite-plus/test";

import {
  deriveClubGroupTaskKeyBase,
  formatClubHubTaskCode,
  formatClubHubTaskShortCode,
  formatClubTaskDisplayCode,
  generateClubGroupTaskKeyCandidate,
  normalizeClubGroupTaskKey,
  parseBareClubTaskNumber,
  parseClubTaskCodeQuery,
} from "./clubTaskCode.ts";

describe("clubTaskCode", () => {
  it("derives readable group task key bases from mixed and Chinese names", () => {
    expect(deriveClubGroupTaskKeyBase("club开发群")).toBe("CLUB");
    expect(deriveClubGroupTaskKeyBase("Example AI 讨论")).toBe("EXAMPLE");
    expect(deriveClubGroupTaskKeyBase("财务报销沟通群")).toBe("CWBX");
    expect(deriveClubGroupTaskKeyBase("产品研发群")).toBe("CPYF");
    expect(deriveClubGroupTaskKeyBase("研发")).toBe("YF");
    expect(deriveClubGroupTaskKeyBase("123!!!")).toBe("GRP");
    expect(deriveClubGroupTaskKeyBase("MY群")).toBe("GRP");
    expect(deriveClubGroupTaskKeyBase("LEASE 讨论")).toBe("GRP");
  });

  it("validates and normalizes group task keys while reserving MY and LEASE", () => {
    expect(normalizeClubGroupTaskKey(" club ")).toBe("CLUB");
    expect(normalizeClubGroupTaskKey("a1")).toBe("A1");
    expect(normalizeClubGroupTaskKey("MY")).toBeNull();
    expect(normalizeClubGroupTaskKey("lease")).toBeNull();
    expect(normalizeClubGroupTaskKey("1ABC")).toBeNull();
    expect(normalizeClubGroupTaskKey("ABCDEFG")).toBeNull();
    expect(normalizeClubGroupTaskKey("A")).toBeNull();
  });

  it("generates bounded collision suffixes within 6 characters", () => {
    expect(generateClubGroupTaskKeyCandidate("CLUB", 0)).toBe("CLUB");
    expect(generateClubGroupTaskKeyCandidate("CLUB", 1)).toBe("CLUB2");
    expect(generateClubGroupTaskKeyCandidate("ABCDEF", 1)).toBe("ABCDE2");
    expect(generateClubGroupTaskKeyCandidate("ABCDEF", 99)).toBe("ABC100");
  });

  it("formats display codes matching the UI (任务 #N / 群任务 #N)", () => {
    expect(formatClubTaskDisplayCode("local", 12)).toBe("任务 #12");
    expect(formatClubTaskDisplayCode("group", 34)).toBe("群任务 #34");
    for (const value of [undefined, null, 0, -1, 1.5]) {
      expect(formatClubTaskDisplayCode("group", value)).toBeNull();
    }
    expect(parseClubTaskCodeQuery("任务 #12")).toEqual({ kind: "dm", taskNumber: 12 });
    expect(parseClubTaskCodeQuery("群任务 #34")).toEqual({ kind: "hub_legacy", taskNumber: 34 });
  });

  it("formats short codes only when key and sequence exist", () => {
    expect(formatClubHubTaskShortCode({ taskKey: "CLUB", groupTaskSeq: 16, taskNumber: 42 })).toBe(
      "CLUB-16",
    );
    expect(formatClubHubTaskShortCode({ taskKey: null, groupTaskSeq: null, taskNumber: 16 })).toBe(
      null,
    );
  });

  it("formats Hub task codes with fallback to legacy 群#N", () => {
    expect(
      formatClubHubTaskCode({
        taskKey: "CLUB",
        groupTaskSeq: 16,
        taskNumber: 42,
        parentRoomId: "g1",
      }),
    ).toBe("CLUB-16");
    expect(
      formatClubHubTaskCode(
        { taskKey: null, groupTaskSeq: 3, taskNumber: 9, parentRoomId: "g1" },
        "OPS",
      ),
    ).toBe("OPS-3");
    expect(
      formatClubHubTaskCode({
        taskKey: "LEASE",
        groupTaskSeq: 2,
        taskNumber: 15,
        parentRoomId: null,
      }),
    ).toBe("LEASE-2");
    expect(formatClubHubTaskCode({ taskKey: null, groupTaskSeq: null, taskNumber: 16 })).toBe(
      "群#16",
    );
  });

  it("parses keyed, personal, legacy group, and bare number task code queries", () => {
    expect(parseClubTaskCodeQuery("CLUB-16")).toEqual({
      kind: "group_key",
      taskKey: "CLUB",
      groupTaskSeq: 16,
    });
    expect(parseClubTaskCodeQuery("club#16")).toEqual({
      kind: "group_key",
      taskKey: "CLUB",
      groupTaskSeq: 16,
    });
    expect(parseClubTaskCodeQuery("lease-4")).toEqual({
      kind: "group_key",
      taskKey: "LEASE",
      groupTaskSeq: 4,
    });
    expect(parseClubTaskCodeQuery("MY-135")).toEqual({ kind: "dm", taskNumber: 135 });
    expect(parseClubTaskCodeQuery("私#135")).toEqual({ kind: "dm", taskNumber: 135 });
    expect(parseClubTaskCodeQuery("群#16")).toEqual({ kind: "hub_legacy", taskNumber: 16 });
    expect(parseClubTaskCodeQuery("群16")).toEqual({ kind: "hub_legacy", taskNumber: 16 });
    expect(parseClubTaskCodeQuery("G-16")).toEqual({ kind: "hub_legacy", taskNumber: 16 });
    // 界面展示的编号「任务 #N」「群任务 #N」也能直接用于查找。
    expect(parseClubTaskCodeQuery("群任务 #16")).toEqual({ kind: "hub_legacy", taskNumber: 16 });
    expect(parseClubTaskCodeQuery("Group task #16")).toEqual({
      kind: "hub_legacy",
      taskNumber: 16,
    });
    expect(parseClubTaskCodeQuery("任务 #7")).toEqual({ kind: "dm", taskNumber: 7 });
    expect(parseClubTaskCodeQuery("Task #7")).toEqual({ kind: "dm", taskNumber: 7 });
    // 不带 # 的「任务 7」「群任务 16」不得被通用编号解析器吃掉，避免群发/读消息误把同名群路由到其他群任务。
    expect(parseClubTaskCodeQuery("任务 7")).toBeNull();
    expect(parseClubTaskCodeQuery("任务7")).toBeNull();
    expect(parseClubTaskCodeQuery("Task 7")).toBeNull();
    expect(parseClubTaskCodeQuery("群任务 16")).toBeNull();
    expect(parseClubTaskCodeQuery("#16")).toEqual({ kind: "ambiguous_number", taskNumber: 16 });
    expect(parseClubTaskCodeQuery("16")).toBeNull();
    expect(parseClubTaskCodeQuery("租借方案")).toBeNull();

    expect(parseBareClubTaskNumber("111")).toBe(111);
    expect(parseBareClubTaskNumber(" ４２ ")).toBe(42);
    for (const invalid of ["", "0", "-1", "#111", "111a", "CLUB-111", "99999999999999999999"]) {
      expect(parseBareClubTaskNumber(invalid)).toBeNull();
    }
  });
});
