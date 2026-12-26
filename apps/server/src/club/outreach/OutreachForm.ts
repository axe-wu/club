import {
  HUB_OUTREACH_MAX_TTL_MS,
  HUB_OUTREACH_MAX_TURNS,
  HUB_OUTREACH_MIN_TTL_MS,
  type ClubConfirmOutreachValues,
  type ClubOutreachTargetKind,
  type ModelSelection,
  type OrchestrationV2ClubOutreachForm,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";

/** 默认轻量档位，避免简单沟通显得过重；确认卡与外派进行中均支持自定义调整。 */
const OUTREACH_MAX_TURNS_OPTIONS: ReadonlyArray<number> = [3, 5, 8, 15];
const OUTREACH_LEGACY_TTL_HOURS_OPTIONS: ReadonlyArray<number> = [1, 2, 24];
const OUTREACH_DEFAULT_MAX_TURNS = 5;
const OUTREACH_MIN_TTL_MINUTES = Math.ceil(HUB_OUTREACH_MIN_TTL_MS / 60_000);
const OUTREACH_MAX_TTL_MINUTES = Math.floor(HUB_OUTREACH_MAX_TTL_MS / 60_000);
const OUTREACH_TTL_MINUTE_STEP = 5;
const OUTREACH_DEFAULT_TTL_MINUTES = 60;
const GOAL_MAX_CHARS = 2000;
const OPENING_MAX_CHARS = 4000;

export function outreachFormTtlMinutes(
  form: Pick<OrchestrationV2ClubOutreachForm, "ttlMinutes" | "ttlHours">,
): number {
  const candidate = form.ttlMinutes ?? form.ttlHours * 60;
  return Math.min(OUTREACH_MAX_TTL_MINUTES, Math.max(OUTREACH_MIN_TTL_MINUTES, candidate));
}

export function formatOutreachDurationZh(totalMinutes: number): string {
  const clamped = Math.max(1, Math.round(totalMinutes));
  const hours = Math.floor(clamped / 60);
  const minutes = clamped % 60;
  if (hours > 0 && minutes > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (hours > 0) return `${hours} 小时`;
  return `${minutes} 分钟`;
}

type OutreachModelChoice = OrchestrationV2ClubOutreachForm["models"][number];

/** The runtime's text-capable models with the effort choices of the recipe's effort option. */
export function outreachModelChoices(
  models: ReadonlyArray<ServerProviderModel>,
  effortOptionId: string,
): ReadonlyArray<OutreachModelChoice> {
  return models
    .filter((model) => model.supportsTextGeneration !== false)
    .map((model) => {
      const descriptor = model.capabilities?.optionDescriptors?.find(
        (candidate) => candidate.id === effortOptionId && candidate.type === "select",
      );
      const efforts =
        descriptor?.type === "select"
          ? descriptor.options.map(({ id, label }) => ({ id, label }))
          : [];
      return {
        id: model.slug,
        label: model.name,
        ...(efforts.length > 0 ? { efforts } : {}),
      };
    });
}

const pickEffort = (
  choice: OutreachModelChoice | undefined,
  preferred: ReadonlyArray<string | undefined>,
) => {
  const efforts = choice?.efforts ?? [];
  return preferred.find((id) => id !== undefined && efforts.some((effort) => effort.id === id));
};

export interface BuildOutreachFormInput {
  readonly targetKind?: ClubOutreachTargetKind | undefined;
  readonly targetUserId: string;
  readonly targetAgentId?: string | undefined;
  readonly targetOwnerName?: string | undefined;
  readonly targetName: string;
  readonly targetAccount?: string | undefined;
  readonly targetCandidates?: OrchestrationV2ClubOutreachForm["targetCandidates"];
  readonly goal: string;
  readonly openingText: string;
  readonly maxTurns?: number | undefined;
  readonly ttlMinutes?: number | undefined;
  readonly ttlHours?: number | undefined;
  readonly models: ReadonlyArray<OutreachModelChoice>;
  /** The agent's own model; outreach defaults to it at low effort. */
  readonly currentModel: string;
  readonly lowEffort: string | undefined;
}

const candidateKey = (candidate: {
  readonly targetKind?: ClubOutreachTargetKind | undefined;
  readonly userId: string;
  readonly agentId?: string | undefined;
}) => `${candidate.targetKind ?? "person"}:${candidate.agentId ?? candidate.userId}`;

export function buildOutreachForm(input: BuildOutreachFormInput): OrchestrationV2ClubOutreachForm {
  const models =
    input.models.length > 0
      ? input.models
      : [{ id: input.currentModel, label: input.currentModel }];
  const choice = models.find((model) => model.id === input.currentModel) ?? models[0]!;
  const effort = pickEffort(choice, [input.lowEffort]);
  const selectedKey = candidateKey({
    targetKind: input.targetKind,
    userId: input.targetUserId,
    agentId: input.targetAgentId,
  });
  const candidates = (input.targetCandidates ?? []).filter(
    (candidate) => candidateKey(candidate) !== selectedKey,
  );
  const maxTurns =
    input.maxTurns !== undefined &&
    Number.isInteger(input.maxTurns) &&
    input.maxTurns >= 1 &&
    input.maxTurns <= HUB_OUTREACH_MAX_TURNS
      ? input.maxTurns
      : OUTREACH_DEFAULT_MAX_TURNS;
  const maxTurnsOptions = OUTREACH_MAX_TURNS_OPTIONS.includes(maxTurns)
    ? OUTREACH_MAX_TURNS_OPTIONS
    : [...OUTREACH_MAX_TURNS_OPTIONS, maxTurns].toSorted((a, b) => a - b);
  const rawTtlMinutes =
    input.ttlMinutes ?? (input.ttlHours !== undefined ? input.ttlHours * 60 : undefined);
  const snappedTtlMinutes =
    rawTtlMinutes !== undefined &&
    Number.isInteger(rawTtlMinutes) &&
    rawTtlMinutes >= OUTREACH_MIN_TTL_MINUTES &&
    rawTtlMinutes <= OUTREACH_MAX_TTL_MINUTES
      ? Math.min(
          OUTREACH_MAX_TTL_MINUTES,
          Math.max(
            OUTREACH_MIN_TTL_MINUTES,
            Math.round(rawTtlMinutes / OUTREACH_TTL_MINUTE_STEP) * OUTREACH_TTL_MINUTE_STEP,
          ),
        )
      : OUTREACH_DEFAULT_TTL_MINUTES;
  const ttlMinutes = snappedTtlMinutes;
  const ttlHours = Math.max(1, Math.round(ttlMinutes / 60));
  return {
    ...(input.targetKind ? { targetKind: input.targetKind } : {}),
    targetUserId: input.targetUserId,
    ...(input.targetAgentId ? { targetAgentId: input.targetAgentId } : {}),
    ...(input.targetOwnerName ? { targetOwnerName: input.targetOwnerName } : {}),
    targetName: input.targetName,
    ...(input.targetAccount ? { targetAccount: input.targetAccount } : {}),
    ...(candidates.length > 0 ? { targetCandidates: candidates } : {}),
    goal: input.goal.trim(),
    openingText: input.openingText.trim(),
    maxTurns,
    maxTurnsOptions,
    ttlMinutes,
    ttlHours,
    ttlHoursOptions: OUTREACH_LEGACY_TTL_HOURS_OPTIONS,
    model: choice.id,
    models,
    ...(effort === undefined ? {} : { effort }),
  };
}

export type ApplyOutreachValuesResult =
  | { readonly ok: true; readonly form: OrchestrationV2ClubOutreachForm }
  | { readonly ok: false; readonly message: string };

/**
 * Applies the Owner's edits from the card. Every value must come from the card's own choices, so a
 * forged answer cannot pick another runtime, an unlisted colleague or an out-of-range budget.
 */
export function applyOutreachValues(
  form: OrchestrationV2ClubOutreachForm,
  values: ClubConfirmOutreachValues | undefined,
  lowEffort: string | undefined,
): ApplyOutreachValuesResult {
  if (values === undefined) return { ok: true, form };
  const fail = (message: string): ApplyOutreachValuesResult => ({ ok: false, message });

  let targetKind = form.targetKind;
  let targetUserId = form.targetUserId;
  let targetAgentId = form.targetAgentId;
  let targetOwnerName = form.targetOwnerName;
  let targetName = form.targetName;
  let targetAccount = form.targetAccount;
  const requestedChanged =
    (values.targetUserId !== undefined && values.targetUserId !== form.targetUserId) ||
    (values.targetAgentId !== undefined && values.targetAgentId !== form.targetAgentId) ||
    (values.targetKind !== undefined && values.targetKind !== (form.targetKind ?? "person"));
  if (requestedChanged) {
    const candidate = form.targetCandidates?.find((item) => {
      if (values.targetAgentId !== undefined) {
        return item.agentId === values.targetAgentId;
      }
      if (values.targetKind !== undefined && (item.targetKind ?? "person") !== values.targetKind) {
        return false;
      }
      return item.userId === values.targetUserId;
    });
    if (!candidate) return fail("只能在卡片列出的候选对象里选择外派目标。");
    targetKind = candidate.targetKind;
    targetUserId = candidate.userId;
    targetAgentId = candidate.agentId;
    targetOwnerName = candidate.ownerName;
    targetName = candidate.name;
    targetAccount = candidate.account;
  }

  const goal = values.goal?.trim() ?? form.goal;
  if (!goal) return fail("请填写外派目标。");
  if (Array.from(goal).length > GOAL_MAX_CHARS)
    return fail(`外派目标不能超过 ${GOAL_MAX_CHARS} 字。`);
  const openingText = values.openingText?.trim() ?? form.openingText;
  if (!openingText) return fail("请填写开场白。");
  if (Array.from(openingText).length > OPENING_MAX_CHARS) {
    return fail(`开场白不能超过 ${OPENING_MAX_CHARS} 字。`);
  }

  const maxTurns = values.maxTurns ?? form.maxTurns;
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > HUB_OUTREACH_MAX_TURNS) {
    return fail(`对话轮次需在 1 到 ${HUB_OUTREACH_MAX_TURNS} 之间。`);
  }
  const ttlMinutes =
    values.ttlMinutes !== undefined
      ? values.ttlMinutes
      : values.ttlHours !== undefined
        ? values.ttlHours * 60
        : outreachFormTtlMinutes(form);
  if (
    !Number.isInteger(ttlMinutes) ||
    ttlMinutes < OUTREACH_MIN_TTL_MINUTES ||
    ttlMinutes > OUTREACH_MAX_TTL_MINUTES
  ) {
    return fail(
      `时限需在 ${OUTREACH_MIN_TTL_MINUTES} 分钟到 ${OUTREACH_MAX_TTL_MINUTES / 60} 小时之间。`,
    );
  }
  const ttlHours = Math.max(1, Math.round(ttlMinutes / 60));

  const model = values.model ?? form.model;
  const choice = form.models.find(({ id }) => id === model);
  if (!choice) return fail("只能选择该 Agent 运行程序里的模型。");
  let effort: string | undefined;
  if (values.effort !== undefined) {
    effort = pickEffort(choice, [values.effort]);
    if (effort === undefined) return fail("该模型不支持所选的思考深度。");
  } else {
    effort = pickEffort(choice, [form.effort, lowEffort]);
  }

  const nextSelectedKey = candidateKey({
    targetKind,
    userId: targetUserId,
    agentId: targetAgentId,
  });
  const prevSelectedKey = candidateKey({
    targetKind: form.targetKind,
    userId: form.targetUserId,
    agentId: form.targetAgentId,
  });
  const candidates = [
    ...(form.targetCandidates ?? []),
    ...(nextSelectedKey === prevSelectedKey
      ? []
      : [
          {
            ...(form.targetKind ? { targetKind: form.targetKind } : {}),
            userId: form.targetUserId,
            ...(form.targetAgentId ? { agentId: form.targetAgentId } : {}),
            ...(form.targetOwnerName ? { ownerName: form.targetOwnerName } : {}),
            name: form.targetName,
            ...(form.targetAccount ? { account: form.targetAccount } : {}),
          },
        ]),
  ].filter((candidate) => candidateKey(candidate) !== nextSelectedKey);
  const {
    targetCandidates: _previous,
    targetAccount: _account,
    targetKind: _kind,
    targetAgentId: _agentId,
    targetOwnerName: _ownerName,
    effort: _effort,
    ...rest
  } = form;
  return {
    ok: true,
    form: {
      ...rest,
      ...(targetKind ? { targetKind } : {}),
      targetUserId,
      ...(targetAgentId ? { targetAgentId } : {}),
      ...(targetOwnerName ? { targetOwnerName } : {}),
      targetName,
      ...(targetAccount ? { targetAccount } : {}),
      ...(candidates.length > 0 ? { targetCandidates: candidates } : {}),
      goal,
      openingText,
      maxTurns,
      ttlMinutes,
      ttlHours,
      model,
      ...(effort === undefined ? {} : { effort }),
    },
  };
}

export function outreachFormModelSelection(input: {
  readonly instanceId: ProviderInstanceId;
  readonly form: OrchestrationV2ClubOutreachForm;
  readonly effortOptionId: string | undefined;
}): ModelSelection {
  const { form, effortOptionId } = input;
  return createModelSelection(
    input.instanceId,
    form.model,
    effortOptionId !== undefined && form.effort !== undefined
      ? [{ id: effortOptionId, value: form.effort }]
      : null,
  );
}
