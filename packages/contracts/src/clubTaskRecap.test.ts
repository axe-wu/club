import { describe, expect, it } from "vite-plus/test";

import { buildClubTaskRecap, buildTaskRecapClientMsgId } from "./clubTaskRecap.ts";

describe("buildClubTaskRecap", () => {
  it("把最终回复按验证、交付、遗留归组，并补上回复附带的 PR", () => {
    const recap = buildClubTaskRecap({
      taskTitle: "修复导出日志",
      replyText: [
        "已修复导出日志缺字段的问题。另外顺手清理了旧配置。",
        "",
        "## 验证",
        "- 单测通过",
        "- SIT 手动导出 3 次正常",
        "",
        "**交付**",
        "- 改动见 PR",
        "",
        "遗留：",
        "1. 历史日志需要重新导出",
        "```",
        "pnpm test",
        "```",
      ].join("\n"),
      pullRequestUrls: ["https://github.com/org/repo/pull/7"],
    });
    expect(recap).toEqual({
      title: "修复导出日志",
      result: "已修复导出日志缺字段的问题。",
      verification: ["单测通过", "SIT 手动导出 3 次正常"],
      delivery: ["改动见 PR", "https://github.com/org/repo/pull/7"],
      remaining: ["历史日志需要重新导出"],
    });
  });

  it("未归组的标题可作结论，空回复回落到「任务已完成」", () => {
    expect(
      buildClubTaskRecap({ taskTitle: "导出日志", replyText: "## 已修复导出\n- 详情" }).result,
    ).toBe("已修复导出");
    expect(buildClubTaskRecap({ taskTitle: null, replyText: "" })).toEqual({
      title: "任务已完成",
      result: "任务已完成",
      verification: [],
      delivery: [],
      remaining: [],
    });
  });

  it("同一完成周期的回告编号确定，重开再完成换新", () => {
    const id = buildTaskRecapClientMsgId("task-1", "2026-11-22T06:00:00.000Z");
    expect(buildTaskRecapClientMsgId("task-1", "2026-11-22T06:00:00.000Z")).toBe(id);
    expect(buildTaskRecapClientMsgId("task-1", "2026-11-22T06:00:00.001Z")).not.toBe(id);
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  });
});
