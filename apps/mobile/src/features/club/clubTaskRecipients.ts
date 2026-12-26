import type { ClubMentionOption } from "@t3tools/shared/clubComposerMentions";

/**
 * 推导当前 Club 任务顶部/输入区成员条中展示的 Agent 顺序：
 * 主责 Agent 始终排首位，其后依次为已创建的协作 participant，再补充尚未发过言但当前已选中的新拉入 Agent。
 */
export function deriveClubTaskMemberIds(input: {
  readonly primaryAgentId: string | undefined;
  readonly participantAgentIds: ReadonlyArray<string>;
  readonly selectedAgentIds: ReadonlyArray<string>;
  readonly options: ReadonlyArray<ClubMentionOption>;
}): ReadonlyArray<string> {
  const validIds = new Set(input.options.map(([id]) => id));
  const ordered: string[] = [];
  const push = (agentId: string | undefined) => {
    if (!agentId || !validIds.has(agentId) || ordered.includes(agentId)) return;
    ordered.push(agentId);
  };
  push(input.primaryAgentId);
  for (const id of input.participantAgentIds) push(id);
  for (const id of input.selectedAgentIds) push(id);
  return ordered;
}

/**
 * 单点成员胶囊切换到单一目标收件人（仅变更消息收件人，不变更任务负责人）：
 * - 切到非主责同伴：持久化 `[targetAgentId]`；
 * - 切回主责 Agent：清空显式覆盖（回落到默认主责），保持草稿干净。
 */
export function selectSingleClubRecipient(input: {
  readonly targetAgentId: string;
  readonly primaryAgentId: string | undefined;
  readonly validAgentIds: ReadonlySet<string>;
}): ReadonlyArray<string> {
  if (!input.validAgentIds.has(input.targetAgentId)) return [];
  if (input.targetAgentId === input.primaryAgentId) return [];
  return [input.targetAgentId];
}

/**
 * 从「+ 拉人」入口选中一名协作 Agent：
 * - 当前处于多人多选态时追加进去；
 * - 当前处于单人对话态（默认主责或单个同伴）时直接切换到这名新 Agent，方便立即继续跟 TA 对话。
 */
export function inviteClubRecipient(input: {
  readonly targetAgentId: string;
  readonly currentShown: ReadonlyArray<string>;
  readonly primaryAgentId: string | undefined;
  readonly validAgentIds: ReadonlySet<string>;
}): ReadonlyArray<string> {
  if (!input.validAgentIds.has(input.targetAgentId)) {
    return input.currentShown.filter((id) => input.validAgentIds.has(id));
  }
  const validCurrent = input.currentShown.filter((id) => input.validAgentIds.has(id));
  if (validCurrent.length > 1) {
    if (validCurrent.includes(input.targetAgentId)) return validCurrent;
    return [...validCurrent, input.targetAgentId];
  }
  return selectSingleClubRecipient({
    targetAgentId: input.targetAgentId,
    primaryAgentId: input.primaryAgentId,
    validAgentIds: input.validAgentIds,
  });
}

/**
 * 在多选模式（长按成员胶囊或 `@` 面板勾选）下切换指定 Agent 的选中状态：
 * - 若当前处于默认主责（无显式选择）且点选了一名同伴，则直接切到该同伴（避免被迫先取消主责）；
 * - 取消到只剩 0 人时自动回落到默认主责；
 * - 若结果仅剩主责一人，归一化为空数组（默认主责）。
 */
export function toggleClubRecipientMulti(input: {
  readonly agentId: string;
  readonly currentShown: ReadonlyArray<string>;
  readonly explicitSelected: ReadonlyArray<string>;
  readonly primaryAgentId: string | undefined;
  readonly validAgentIds: ReadonlySet<string>;
}): ReadonlyArray<string> {
  if (!input.validAgentIds.has(input.agentId)) {
    return input.explicitSelected.filter((id) => input.validAgentIds.has(id));
  }
  const isSelected = input.currentShown.includes(input.agentId);
  if (isSelected) {
    const remaining = input.currentShown.filter(
      (id) => id !== input.agentId && input.validAgentIds.has(id),
    );
    if (remaining.length === 0) return [];
    if (remaining.length === 1 && remaining[0] === input.primaryAgentId) return [];
    return remaining;
  }
  if (
    input.explicitSelected.length === 0 &&
    input.primaryAgentId !== undefined &&
    input.agentId !== input.primaryAgentId
  ) {
    return [input.agentId];
  }
  const next = [
    ...new Set([...input.currentShown.filter((id) => input.validAgentIds.has(id)), input.agentId]),
  ];
  if (next.length === 1 && next[0] === input.primaryAgentId) return [];
  return next;
}

/**
 * 发送消息后计算应保留在任务输入区的持久化收件人：
 * - 仅活跃 Club 任务保留收件人，发完后继续发给同一人，直到用户主动切换；
 * - 仅发给主责一人时归一化为空数组（默认主责）；
 * - 非任务（如私聊或已归档）返回 undefined（不保留）。
 */
export function resolvePersistedRecipientsAfterSend(input: {
  readonly clubTaskSupportsMentions: boolean;
  readonly combinedRecipients: ReadonlyArray<string>;
  readonly primaryAgentId: string | undefined;
  readonly validAgentIds: ReadonlySet<string>;
}): ReadonlyArray<string> | undefined {
  if (!input.clubTaskSupportsMentions) return undefined;
  const valid = [...new Set(input.combinedRecipients)].filter((id) => input.validAgentIds.has(id));
  if (valid.length === 0) return [];
  if (valid.length === 1 && valid[0] === input.primaryAgentId) return [];
  return valid;
}

/** Club 私聊与任务通过多 Agent 点名/显式任务移交协作，禁用 T3 原生跨运行时 Handoff。 */
export function suppressesNativeThreadHandoff(
  thread: { readonly club?: { readonly kind: string } | undefined } | null | undefined,
): boolean {
  return thread?.club !== undefined;
}
