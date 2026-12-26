import {
  clubOutreachEffortForModel,
  clubOutreachValuesFromDraft as changedOutreachValues,
  type ClubOutreachDraft,
} from "@t3tools/client-runtime/club-outreach-form";
import type {
  ClubConfirmOutreachValues,
  OrchestrationV2ClubOutreachForm,
} from "@t3tools/contracts";

export function selectClubOutreachModel(
  form: OrchestrationV2ClubOutreachForm,
  draft: ClubOutreachDraft,
  model: string,
): ClubOutreachDraft {
  return { ...draft, model, effort: clubOutreachEffortForModel(form, model, draft.effort) };
}

// Mobile compares trimmed defaults and explicitly carries the effort when changing models.
export function clubOutreachValuesFromDraft(
  form: OrchestrationV2ClubOutreachForm,
  draft: ClubOutreachDraft,
): ClubConfirmOutreachValues {
  return {
    ...changedOutreachValues(
      { ...form, goal: form.goal.trim(), openingText: form.openingText.trim() },
      draft,
    ),
    ...(draft.effort !== undefined && draft.model !== form.model ? { effort: draft.effort } : {}),
  };
}

export type ClubOutreachDraftProblem = "goal" | "openingText" | null;

export function clubOutreachDraftProblem(draft: ClubOutreachDraft): ClubOutreachDraftProblem {
  if (!draft.goal.trim()) return "goal";
  if (!draft.openingText.trim()) return "openingText";
  return null;
}
