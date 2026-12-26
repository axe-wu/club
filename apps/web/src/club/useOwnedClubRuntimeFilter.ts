import {
  collectOwnedClubAgentIds,
  type ClubLocalRuntimeApprovalOwnershipFilter,
} from "@t3tools/client-runtime/club-hub-tasks";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts";

import { useServerConfigs } from "../state/entities";
import { useEnvironmentsWithScope } from "../state/session";

/**
 * 统一解析当前用户同时具备环境管理权（SettingsWrite）与线程操作权（OrchestrationOperate）的本机环境与自有 Agent，
 * 供桌面端角标、列表、导航栏与群聊内联审批卡共用，确保在订阅审批详情之前彻底隔离非 Owner 环境。
 */
export function useOwnedClubRuntimeFilter(): ClubLocalRuntimeApprovalOwnershipFilter & {
  readonly ownedEnvironmentIds: ReadonlySet<string>;
  readonly ownedAgentIds: ReadonlySet<string>;
} {
  const serverConfigs = useServerConfigs();
  const environmentRefs = [...serverConfigs.keys()].map((environmentId) => ({ environmentId }));
  const settingsOwned = useEnvironmentsWithScope(environmentRefs, AuthSettingsWriteScope);
  const operable = useEnvironmentsWithScope(environmentRefs, AuthOrchestrationOperateScope);
  const ownedEnvironmentIds = new Set(
    [...settingsOwned].filter((environmentId) => operable.has(environmentId)),
  );
  const ownedAgentIds = collectOwnedClubAgentIds(serverConfigs, ownedEnvironmentIds);
  return { ownedEnvironmentIds, ownedAgentIds };
}
