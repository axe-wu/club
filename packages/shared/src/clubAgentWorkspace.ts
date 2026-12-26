import type { ClubAgent } from "@t3tools/contracts";

export const CLUB_AGENT_NO_PROJECT_VALUE = "__club_no_project__";

/** 区分未完成引导与已选无项目模式；服务端、Web、移动端共用同一判定。 */
export function clubAgentHasWorkspace(
  agent: Pick<ClubAgent, "defaultProjectId" | "setupStep">,
  supportsNoProject = true,
): boolean {
  if (agent.setupStep === "runtime" || agent.setupStep === "workspace") return false;
  if (agent.defaultProjectId !== null) return true;
  return supportsNoProject && (agent.setupStep === undefined || agent.setupStep === "done");
}
