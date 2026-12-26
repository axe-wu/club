import type { ClubAgent, ModelSelection } from "@t3tools/contracts";
import { shouldHideClubComposerModelPicker } from "@t3tools/shared/clubComposerMentions";

export type ClubTaskComposerModelTarget =
  | { readonly kind: "hidden" }
  | {
      readonly kind: "thread";
      readonly modelSelection: ModelSelection;
      readonly lockedProviderInstanceId: ModelSelection["instanceId"];
    };

/**
 * 解析 Club 任务/私聊输入框的模型选择器目标：
 * - 任务中只要包含任意非主责协作者（单选协作者或多选含协作者）：隐藏模型选择器；
 * - 私聊、单人任务、未 `@` 他人或仅选主责 Agent：保持当前线程模型并锁定为主 Agent 所属 runtime。
 */
export function resolveClubTaskComposerModelTarget(input: {
  readonly clubTaskMentionsEnabled: boolean;
  readonly shownClubRecipients: ReadonlyArray<string>;
  readonly primaryClubAgentId: string | undefined;
  readonly threadAgentId: string | undefined;
  readonly clubAgents: Readonly<Record<string, Pick<ClubAgent, "modelSelection">>> | undefined;
  readonly threadModelSelection: ModelSelection;
}): ClubTaskComposerModelTarget {
  if (
    shouldHideClubComposerModelPicker({
      clubTaskMentionsEnabled: input.clubTaskMentionsEnabled,
      recipients: input.shownClubRecipients,
      primaryAgentId: input.primaryClubAgentId,
    })
  ) {
    return { kind: "hidden" };
  }

  const lockedInstanceId =
    (input.threadAgentId
      ? input.clubAgents?.[input.threadAgentId]?.modelSelection?.instanceId
      : undefined) ?? input.threadModelSelection.instanceId;
  return {
    kind: "thread",
    modelSelection: input.threadModelSelection,
    lockedProviderInstanceId: lockedInstanceId,
  };
}
