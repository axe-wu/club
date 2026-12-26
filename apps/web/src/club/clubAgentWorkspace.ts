import {
  CLUB_AGENT_NO_PROJECT_VALUE,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
  findClubAgentProject,
  isClubAgentNoProject,
} from "@t3tools/client-runtime/club-agent-workspace";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export {
  CLUB_AGENT_NO_PROJECT_VALUE,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
  findClubAgentProject,
  isClubAgentNoProject,
};

/** A `msg()` descriptor: resolve it with `useMessages()` or `m()` where it renders. */
export const CLUB_AGENT_NO_PROJECT_LABEL = msg("No project");
const CLUB_AGENT_NO_PROJECT_DESCRIPTION = msg("Don't bind a local project directory");

export function buildClubSetupWorkspaceOptions(
  input: {
    readonly supportsNoProject: boolean;
    readonly workspaceProject:
      | Pick<EnvironmentProject, "id" | "title" | "workspaceRoot">
      | undefined;
    readonly currentProjects: ReadonlyArray<
      Pick<EnvironmentProject, "id" | "title" | "workspaceRoot">
    >;
    readonly hasFolderPicker: boolean;
  },
  resolve: MessageResolver = m,
): Array<{ readonly label: string; readonly description: string; readonly value: string }> {
  return [
    ...(input.supportsNoProject
      ? [
          {
            label: resolve(CLUB_AGENT_NO_PROJECT_LABEL),
            description: resolve(CLUB_AGENT_NO_PROJECT_DESCRIPTION),
            value: CLUB_AGENT_NO_PROJECT_VALUE,
          },
        ]
      : []),
    ...(input.workspaceProject
      ? [
          {
            label: resolve(msg("Default directory")),
            description: input.workspaceProject.workspaceRoot,
            value: input.workspaceProject.id,
          },
        ]
      : []),
    ...(input.hasFolderPicker
      ? [
          {
            label: resolve(msg("Browse local directory…")),
            description: "",
            value: "pick-directory",
          },
        ]
      : input.currentProjects
          .filter((project) => project.id !== input.workspaceProject?.id)
          .map((project) => ({
            label: project.title,
            description: project.workspaceRoot,
            value: project.id,
          }))),
  ];
}
