import {
  CLUB_AGENT_NO_PROJECT_VALUE,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
  findClubAgentProject as findClubAgentProjectOrUndefined,
  isClubAgentNoProject,
} from "@t3tools/client-runtime/club-agent-workspace";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { msg } from "gt-react-native";

export {
  CLUB_AGENT_NO_PROJECT_VALUE,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
  isClubAgentNoProject,
};

/** `msg()` descriptors; resolve where they render so a language switch updates them. */
export const CLUB_AGENT_NO_PROJECT_MESSAGE = msg("No project");
export const CLUB_AGENT_NO_PROJECT_DESCRIPTION_MESSAGE = msg("Not tied to a local project folder");

export function findClubAgentProject<
  T extends Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot">,
>(
  projects: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  defaultProjectId: ProjectId | null | undefined,
  scratchWorkspaceRoot: string | null | undefined,
): T | null {
  return (
    findClubAgentProjectOrUndefined(
      projects,
      environmentId,
      defaultProjectId,
      scratchWorkspaceRoot,
    ) ?? null
  );
}
