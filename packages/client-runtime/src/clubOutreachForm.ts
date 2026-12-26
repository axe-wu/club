import type {
  ClubConfirmOutreachValues,
  ClubOutreachTargetKind,
  OrchestrationV2ClubOutreachForm,
} from "@t3tools/contracts";

/** What the Owner can change on the outreach card before sending the agent out. */
export interface ClubOutreachDraft {
  readonly targetKind: ClubOutreachTargetKind;
  readonly targetUserId: string;
  readonly targetAgentId?: string | undefined;
  readonly goal: string;
  readonly openingText: string;
  readonly maxTurns: number;
  readonly ttlMinutes: number;
  readonly model: string;
  readonly effort: string | undefined;
}

function clubOutreachFormTtlMinutes(
  form: Pick<OrchestrationV2ClubOutreachForm, "ttlMinutes" | "ttlHours">,
): number {
  return form.ttlMinutes ?? form.ttlHours * 60;
}

export function clubOutreachDraftFromForm(
  form: OrchestrationV2ClubOutreachForm,
): ClubOutreachDraft {
  return {
    targetKind: form.targetKind ?? "person",
    targetUserId: form.targetUserId,
    ...(form.targetAgentId ? { targetAgentId: form.targetAgentId } : {}),
    goal: form.goal,
    openingText: form.openingText,
    maxTurns: form.maxTurns,
    ttlMinutes: clubOutreachFormTtlMinutes(form),
    model: form.model,
    effort: form.effort,
  };
}

interface ClubOutreachTargetChoice {
  readonly key: string;
  readonly targetKind: ClubOutreachTargetKind;
  readonly userId: string;
  readonly agentId?: string | undefined;
  readonly name: string;
  readonly account?: string | undefined;
  readonly ownerName?: string | undefined;
}

export function clubOutreachTargetChoiceKey(choice: {
  readonly targetKind?: ClubOutreachTargetKind | undefined;
  readonly userId: string;
  readonly agentId?: string | undefined;
}): string {
  return `${choice.targetKind ?? "person"}:${choice.agentId ?? choice.userId}`;
}

/** The suggested target first, then the other matches the agent found. */
export function clubOutreachTargetChoices(
  form: OrchestrationV2ClubOutreachForm,
): ReadonlyArray<ClubOutreachTargetChoice> {
  const primaryKind: ClubOutreachTargetKind = form.targetKind ?? "person";
  const primary: ClubOutreachTargetChoice = {
    key: clubOutreachTargetChoiceKey({
      targetKind: primaryKind,
      userId: form.targetUserId,
      agentId: form.targetAgentId,
    }),
    targetKind: primaryKind,
    userId: form.targetUserId,
    ...(form.targetAgentId ? { agentId: form.targetAgentId } : {}),
    name: form.targetName,
    ...(form.targetAccount ? { account: form.targetAccount } : {}),
    ...(form.targetOwnerName ? { ownerName: form.targetOwnerName } : {}),
  };
  const rest: ClubOutreachTargetChoice[] = (form.targetCandidates ?? [])
    .map((candidate) => {
      const targetKind: ClubOutreachTargetKind = candidate.targetKind ?? "person";
      return {
        key: clubOutreachTargetChoiceKey({
          targetKind,
          userId: candidate.userId,
          agentId: candidate.agentId,
        }),
        targetKind,
        userId: candidate.userId,
        ...(candidate.agentId ? { agentId: candidate.agentId } : {}),
        name: candidate.name,
        ...(candidate.account ? { account: candidate.account } : {}),
        ...(candidate.ownerName ? { ownerName: candidate.ownerName } : {}),
      };
    })
    .filter((candidate) => candidate.key !== primary.key);
  return [primary, ...rest];
}

export function clubOutreachEffortChoices(
  form: OrchestrationV2ClubOutreachForm,
  model: string,
): ReadonlyArray<{ readonly id: string; readonly label: string }> {
  return form.models.find((choice) => choice.id === model)?.efforts ?? [];
}

/**
 * Switching the model keeps the chosen depth when the new model offers it, otherwise falls back to
 * the card's depth or the model's first (lowest) level.
 */
export function clubOutreachEffortForModel(
  form: OrchestrationV2ClubOutreachForm,
  model: string,
  current: string | undefined,
): string | undefined {
  const efforts = clubOutreachEffortChoices(form, model);
  const keep = [current, form.effort].find(
    (id) => id !== undefined && efforts.some((effort) => effort.id === id),
  );
  return keep ?? efforts[0]?.id;
}

/** Only the fields the Owner changed, trimmed; the server keeps the card's value for the rest. */
export function clubOutreachValuesFromDraft(
  form: OrchestrationV2ClubOutreachForm,
  draft: ClubOutreachDraft,
): ClubConfirmOutreachValues {
  const goal = draft.goal.trim();
  const openingText = draft.openingText.trim();
  const baseTtlMinutes = clubOutreachFormTtlMinutes(form);
  const initialKey = clubOutreachTargetChoiceKey({
    targetKind: form.targetKind ?? "person",
    userId: form.targetUserId,
    agentId: form.targetAgentId,
  });
  const currentKey = clubOutreachTargetChoiceKey({
    targetKind: draft.targetKind,
    userId: draft.targetUserId,
    agentId: draft.targetAgentId,
  });
  const initialKind = form.targetKind ?? "person";
  return {
    ...(currentKey !== initialKey
      ? {
          ...(draft.targetKind !== initialKind ? { targetKind: draft.targetKind } : {}),
          targetUserId: draft.targetUserId,
          ...(draft.targetAgentId ? { targetAgentId: draft.targetAgentId } : {}),
        }
      : {}),
    ...(goal && goal !== form.goal ? { goal } : {}),
    ...(openingText && openingText !== form.openingText ? { openingText } : {}),
    ...(draft.maxTurns !== form.maxTurns ? { maxTurns: draft.maxTurns } : {}),
    ...(draft.ttlMinutes !== baseTtlMinutes ? { ttlMinutes: draft.ttlMinutes } : {}),
    ...(draft.model !== form.model ? { model: draft.model } : {}),
    ...(draft.effort !== undefined && draft.effort !== form.effort ? { effort: draft.effort } : {}),
  };
}
