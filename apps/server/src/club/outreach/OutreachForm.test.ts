import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  applyOutreachValues,
  buildOutreachForm,
  outreachFormModelSelection,
  outreachModelChoices,
} from "./OutreachForm.ts";

const models = [
  {
    id: "m-big",
    label: "Big",
    efforts: [
      { id: "low", label: "低" },
      { id: "high", label: "高" },
    ],
  },
  { id: "m-small", label: "Small" },
];

const form = buildOutreachForm({
  targetUserId: "u1",
  targetName: "吴桐",
  targetCandidates: [
    { userId: "u1", name: "吴桐" },
    { userId: "u2", name: "吴桐", account: "wx2" },
  ],
  goal: " 约评审 ",
  openingText: " 你好 ",
  maxTurns: 99,
  models,
  currentModel: "m-big",
  lowEffort: "low",
});

describe("outreach form", () => {
  it("defaults to the agent's model at low effort and the lightweight budget", () => {
    expect(form).toMatchObject({
      goal: "约评审",
      openingText: "你好",
      maxTurns: 5,
      ttlMinutes: 60,
      ttlHours: 1,
      model: "m-big",
      effort: "low",
      targetCandidates: [{ userId: "u2", name: "吴桐", account: "wx2" }],
    });
    expect(buildOutreachForm({ ...baseBuild(), models: [], currentModel: "m-x" }).models).toEqual([
      { id: "m-x", label: "m-x" },
    ]);
  });

  it("reads effort choices and drops models that cannot generate text", () => {
    expect(
      outreachModelChoices(
        [
          {
            slug: "a",
            name: "A",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                { id: "effort", label: "E", type: "select", options: [{ id: "low", label: "低" }] },
                { id: "fast", label: "F", type: "boolean" },
              ],
            },
          },
          {
            slug: "b",
            name: "B",
            isCustom: false,
            supportsTextGeneration: false,
            capabilities: null,
          },
          { slug: "c", name: "C", isCustom: false, capabilities: null },
        ],
        "effort",
      ),
    ).toEqual([
      { id: "a", label: "A", efforts: [{ id: "low", label: "低" }] },
      { id: "c", label: "C" },
    ]);
  });

  it("validates targets, models and budget bounds", () => {
    expect(applyOutreachValues(form, { targetUserId: "u9" }, "low")).toMatchObject({ ok: false });
    expect(applyOutreachValues(form, { maxTurns: 51 }, "low")).toMatchObject({ ok: false });
    expect(applyOutreachValues(form, { ttlMinutes: 3 }, "low")).toMatchObject({ ok: false });
    expect(applyOutreachValues(form, { ttlMinutes: 73 * 60 }, "low")).toMatchObject({ ok: false });
    expect(applyOutreachValues(form, { model: "other" }, "low")).toMatchObject({ ok: false });
    expect(applyOutreachValues(form, { model: "m-small", effort: "high" }, "low")).toMatchObject({
      ok: false,
    });
    expect(applyOutreachValues(form, { goal: "   " }, "low")).toMatchObject({ ok: false });
  });

  it("applies edits, swaps candidates and keeps effort valid for the chosen model", () => {
    const switched = applyOutreachValues(
      form,
      { targetUserId: "u2", model: "m-small", ttlMinutes: 90, maxTurns: 12 },
      "low",
    );
    expect(switched.ok).toBe(true);
    if (!switched.ok) return;
    expect(switched.form).toMatchObject({
      targetUserId: "u2",
      targetName: "吴桐",
      targetAccount: "wx2",
      targetCandidates: [{ userId: "u1", name: "吴桐" }],
      model: "m-small",
      maxTurns: 12,
      ttlMinutes: 90,
      ttlHours: 2,
    });
    expect(switched.form.effort).toBeUndefined();
    expect(
      outreachFormModelSelection({
        instanceId: ProviderInstanceId.make("codex"),
        form: switched.form,
        effortOptionId: "reasoningEffort",
      }),
    ).toEqual({ instanceId: "codex", model: "m-small" });
    const high = applyOutreachValues(form, { effort: "high" }, "low");
    expect(high.ok && high.form.effort).toBe("high");
    expect(applyOutreachValues(form, undefined, "low")).toEqual({ ok: true, form });
  });
});

function baseBuild() {
  return {
    targetUserId: "u1",
    targetName: "吴桐",
    goal: "g",
    openingText: "o",
    models,
    currentModel: "m-big",
    lowEffort: "low",
  };
}
