import type { OrchestrationV2ClubOutreachForm } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clubOutreachDraftFromForm,
  clubOutreachEffortForModel,
  clubOutreachTargetChoices,
  clubOutreachValuesFromDraft,
} from "./clubOutreachForm.ts";

const form: OrchestrationV2ClubOutreachForm = {
  targetUserId: "u-wu",
  targetName: "吴桐",
  targetAccount: "wutong",
  targetCandidates: [
    { userId: "u-wu", name: "吴桐", account: "wutong" },
    { userId: "u-wu2", name: "吴桐", account: "wutong2" },
  ],
  goal: "约周五评审",
  openingText: "你好，我是杜小宇的代理。",
  maxTurns: 15,
  maxTurnsOptions: [8, 15, 30],
  ttlHours: 24,
  ttlHoursOptions: [2, 24, 72],
  model: "gpt-5.4",
  models: [
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      efforts: [
        { id: "low", label: "低" },
        { id: "high", label: "高" },
      ],
    },
    { id: "gpt-5.4-mini", label: "GPT-5.4 mini", efforts: [{ id: "medium", label: "中" }] },
    { id: "plain", label: "Plain" },
  ],
  effort: "low",
};

describe("clubOutreachForm", () => {
  it("sends nothing when unchanged and emits only changed trimmed fields", () => {
    const initial = clubOutreachDraftFromForm(form);
    expect(clubOutreachValuesFromDraft(form, initial)).toEqual({});

    expect(
      clubOutreachValuesFromDraft(form, {
        ...initial,
        targetUserId: "u-wu2",
        goal: "  约周五评审  ",
        openingText: " 嗨 ",
        maxTurns: 8,
        ttlMinutes: 90,
        model: "gpt-5.4-mini",
        effort: "medium",
      }),
    ).toEqual({
      targetUserId: "u-wu2",
      openingText: "嗨",
      maxTurns: 8,
      ttlMinutes: 90,
      model: "gpt-5.4-mini",
      effort: "medium",
    });
  });

  it("lists the suggested colleague first and deduplicates repeated primary candidates", () => {
    expect(clubOutreachTargetChoices(form)).toEqual([
      {
        key: "person:u-wu",
        targetKind: "person",
        userId: "u-wu",
        name: "吴桐",
        account: "wutong",
      },
      {
        key: "person:u-wu2",
        targetKind: "person",
        userId: "u-wu2",
        name: "吴桐",
        account: "wutong2",
      },
    ]);
  });

  it("keeps a valid thinking depth across model switches and falls back to default or first level", () => {
    expect(clubOutreachEffortForModel(form, "gpt-5.4", "high")).toBe("high");
    expect(clubOutreachEffortForModel(form, "gpt-5.4-mini", "high")).toBe("medium");
    expect(clubOutreachEffortForModel(form, "plain", "high")).toBeUndefined();
    expect(clubOutreachEffortForModel(form, "gpt-5.4", undefined)).toBe("low");
  });
});
