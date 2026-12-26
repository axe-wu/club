import type { ClubAgent, EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  CLUB_AGENT_NO_PROJECT_VALUE,
  clubAgentHasWorkspace,
} from "@t3tools/shared/clubAgentWorkspace";

import { isScratchProject } from "./state/projects.ts";
import type { EnvironmentProject } from "./state/shell.ts";

export { CLUB_AGENT_NO_PROJECT_VALUE, clubAgentHasWorkspace };

/** 过滤当前环境可供 Agent 绑定的真实项目，排除上游受管无项目工作区。 */
export function filterSelectableClubProjects<
  T extends Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot">,
>(
  projects: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  scratchWorkspaceRoot: string | null | undefined,
): T[] {
  return projects.filter(
    (project) =>
      project.environmentId === environmentId &&
      !isScratchProject(project, scratchWorkspaceRoot ?? null),
  );
}

/** 解析 Agent 绑定的真实项目；无项目或指向受管无项目工作区时返回 undefined。 */
export function findClubAgentProject<
  T extends Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot">,
>(
  projects: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  defaultProjectId: ProjectId | null | undefined,
  scratchWorkspaceRoot: string | null | undefined,
): T | undefined {
  if (!defaultProjectId) return undefined;
  const project = projects.find(
    (item) => item.environmentId === environmentId && item.id === defaultProjectId,
  );
  if (!project || isScratchProject(project, scratchWorkspaceRoot ?? null)) return undefined;
  return project;
}

export function isClubAgentNoProject(
  agent: Pick<ClubAgent, "defaultProjectId">,
  project: Pick<EnvironmentProject, "workspaceRoot"> | null | undefined,
  scratchWorkspaceRoot: string | null | undefined,
): boolean {
  return (
    agent.defaultProjectId === null ||
    (project != null && isScratchProject(project, scratchWorkspaceRoot ?? null))
  );
}
