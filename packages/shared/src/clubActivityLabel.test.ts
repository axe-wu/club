import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { setClubDisplayLanguage } from "./clubDisplayLanguage.ts";
import {
  isInternalClubToolIdentifier,
  localizeClubWorkSummary,
  sanitizeClubWorkLabel,
} from "./clubActivityLabel.ts";

describe("clubActivityLabel", () => {
  it("recognizes raw internal thread:mcp and uuid tool identifiers", () => {
    expect(isInternalClubToolIdentifier("thread:mcp:084a9d9c-9cb8-46b1-a2e6-17bad30041")).toBe(
      true,
    );
    expect(isInternalClubToolIdentifier("084a9d9c-9cb8-46b1-a2e6-17bad3004123")).toBe(true);
    expect(isInternalClubToolIdentifier("Read ThreadFeed.tsx")).toBe(false);
  });

  it("replaces raw thread:mcp identifiers with human-readable Chinese labels", () => {
    expect(sanitizeClubWorkLabel("thread:mcp:084a9d9c-9cb8-46b1-a2e6-17bad30041")).toBe(
      "后台工具协作",
    );
    expect(sanitizeClubWorkLabel("Running thread:mcp:084a9d9c-9cb8-46b1-a2e6-17bad30041")).toBe(
      "正在运行 后台工具协作",
    );
  });

  it("preserves user commands, file paths, and titles containing T3 strings", () => {
    expect(sanitizeClubWorkLabel('git log --grep="T3 Code"')).toBe('git log --grep="T3 Code"');
    expect(sanitizeClubWorkLabel('Running git log --grep="T3 Code"')).toBe(
      '正在运行 git log --grep="T3 Code"',
    );
    expect(sanitizeClubWorkLabel("docs/T3 thread.md")).toBe("docs/T3 thread.md");
    expect(sanitizeClubWorkLabel("Read docs/T3 thread.md")).toBe("已读取 docs/T3 thread.md");
  });

  it("sanitizes raw mcp_club and legacy mcp_t3-code tool identifiers without leaking server prefixes", () => {
    expect(sanitizeClubWorkLabel("Run mcp_club_club_memory_read")).toBe("已读取 Club 记忆");
    expect(sanitizeClubWorkLabel("mcp_club_club_memory_read")).toBe("已读取 Club 记忆");
    expect(sanitizeClubWorkLabel("mcp__club__club_memory_read")).toBe("已读取 Club 记忆");
    expect(sanitizeClubWorkLabel("mcp__club-direct__t3_thread_wait")).toBe("等待 Club 会话");
    expect(sanitizeClubWorkLabel("mcp__club-direct__t3_thread_wait completed")).toBe(
      "已等待 Club 会话",
    );
    expect(sanitizeClubWorkLabel("Run mcp_club_future_tool")).toBe("future_tool");
    expect(sanitizeClubWorkLabel("mcp_club_future_tool")).toBe("future_tool");
    expect(sanitizeClubWorkLabel("mcp__club__future_tool")).toBe("future_tool");
    expect(sanitizeClubWorkLabel("Running mcp_club_future_tool")).toBe("正在运行 future_tool");
    expect(sanitizeClubWorkLabel("Run mcp_t3-code_club_memory_read")).toBe("已读取 Club 记忆");
    expect(sanitizeClubWorkLabel("mcp_t3-code_club_memory_read")).toBe("已读取 Club 记忆");
    expect(sanitizeClubWorkLabel("mcp__t3-code__club_memory_read")).toBe("已读取 Club 记忆");
    expect(sanitizeClubWorkLabel("Run mcp_t3-code_future_tool")).toBe("future_tool");
    expect(sanitizeClubWorkLabel("mcp_t3-code_future_tool")).toBe("future_tool");
    expect(sanitizeClubWorkLabel("mcp__t3-code__future_tool")).toBe("future_tool");
    expect(sanitizeClubWorkLabel("Running mcp_t3-code_future_tool")).toBe("正在运行 future_tool");
    expect(sanitizeClubWorkLabel("mcp__club_foo__bar")).toBe("mcp__club_foo__bar");
    expect(sanitizeClubWorkLabel("Running mcp__club_foo__bar")).toBe("正在运行 mcp__club_foo__bar");
    expect(sanitizeClubWorkLabel("T3 Code restarted and resumed this turn")).toBe(
      "Club 重启后已自动恢复本轮任务",
    );
    expect(sanitizeClubWorkLabel("Club restarted and stopped background work")).toBe(
      "Club 重启后已停止后台任务",
    );
  });
});

describe("clubActivityLabel outside a Chinese UI", () => {
  it("keeps upstream labels and only hides internal ids", () => {
    setClubDisplayLanguage({ chinese: false, resolve: mFallback });
    try {
      expect(sanitizeClubWorkLabel("Read 3 files")).toBe("Read 3 files");
      expect(localizeClubWorkSummary("Read 3 files, ran 2 commands")).toBe(
        "Read 3 files, ran 2 commands",
      );
      expect(sanitizeClubWorkLabel("thread:mcp:084a9d9c-9cb8-46b1-a2e6-17bad30041")).toBe(
        "Background tool",
      );
      expect(sanitizeClubWorkLabel("T3 Code restarted and resumed this turn")).toBe(
        "Club restarted and resumed this turn",
      );
      expect(sanitizeClubWorkLabel("T3 Code restarted and stopped background work")).toBe(
        "Club restarted and stopped background work",
      );
    } finally {
      setClubDisplayLanguage({ chinese: true, resolve: mFallback });
    }
  });
});
