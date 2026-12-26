import { useAtomValue } from "@effect/atom-react";
import {
  collectOwnedClubAgentIds,
  type ClubLocalRuntimeApprovalOwnershipFilter,
} from "@t3tools/client-runtime/club-hub-tasks";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts";
import { useMemo } from "react";

import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useWorkspaceState } from "../../state/workspace";

/**
 * 统一解析移动端当前用户同时具备环境管理权（SettingsWrite）与线程操作权（OrchestrationOperate）的本机环境与自有 Agent，
 * 供角标、消息页、任务页与群聊内联审批共用，确保角标与内容展示口径一致且前置隔离非 Owner 环境。
 */
export function useOwnedClubRuntimeFilter(): ClubLocalRuntimeApprovalOwnershipFilter & {
  readonly ownedEnvironmentIds: ReadonlySet<string>;
  readonly ownedAgentIds: ReadonlySet<string>;
} {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { environments } = useWorkspaceState();
  const settingsOwned = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  return useMemo(() => {
    const ownedEnvironmentIds = new Set(
      [...settingsOwned].filter((environmentId) => operable.has(environmentId)),
    );
    const ownedAgentIds = collectOwnedClubAgentIds(configs, ownedEnvironmentIds);
    return { ownedEnvironmentIds, ownedAgentIds };
  }, [configs, operable, settingsOwned]);
}
