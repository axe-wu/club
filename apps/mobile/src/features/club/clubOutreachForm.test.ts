import type { OrchestrationV2ClubOutreachForm } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { clubOutreachDraftFromForm } from "@t3tools/client-runtime/club-outreach-form";
import {
  clubOutreachDraftProblem,
  clubOutreachValuesFromDraft,
  selectClubOutreachModel,
} from "./clubOutreachForm";

const form: OrchestrationV2ClubOutreachForm = {
  targetUserId: "u-1",
  targetName: "吴桐",
  targetAccount: "wutong",
  targetCandidates: [],
  goal: " 约周五评审 ",
  openingText: " 你好 ",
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
    { id: "mini", label: "Mini", efforts: [{ id: "low", label: "低" }] },
  ],
  effort: "low",
};

describe("mobile clubOutreachForm", () => {
  it("enforces non-empty goal/openingText, compares trimmed defaults, and carries effort on model change", () => {
    const draft = clubOutreachDraftFromForm(form);
    expect(clubOutreachDraftProblem(draft)).toBeNull();
    expect(clubOutreachDraftProblem({ ...draft, goal: "   " })).toBe("goal");
    expect(clubOutreachDraftProblem({ ...draft, openingText: "  " })).toBe("openingText");

    expect(
      clubOutreachValuesFromDraft(form, { ...draft, goal: "约周五评审", openingText: "你好" }),
    ).toEqual({});

    // Even when effort value matches form.effort ("low"), switching models must carry effort explicitly.
    const mini = selectClubOutreachModel(form, draft, "mini");
    expect(clubOutreachValuesFromDraft(form, mini)).toEqual({ model: "mini", effort: "low" });
  });
});
