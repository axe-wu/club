import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
  findClubAgentProject,
  isClubAgentNoProject,
} from "./clubAgentWorkspace";

const envId = EnvironmentId.make("env-local");
const otherEnvId = EnvironmentId.make("env-remote");
const scratchRoot = "/Users/dev/.club/scratch";

const projects = [
  {
    environmentId: envId,
    id: ProjectId.make("proj-scratch"),
    title: "Scratch",
    workspaceRoot: scratchRoot,
  },
  {
    environmentId: envId,
    id: ProjectId.make("proj-club"),
    title: "club",
    workspaceRoot: "/Users/dev/cod/club",
  },
  {
    environmentId: otherEnvId,
    id: ProjectId.make("proj-other"),
    title: "other",
    workspaceRoot: "/srv/other",
  },
] as const;

describe("clubAgentWorkspace", () => {
  it("区分引导未完成、已绑定项目与已就绪的无项目 Agent", () => {
    expect(clubAgentHasWorkspace({ defaultProjectId: null, setupStep: "runtime" }, true)).toBe(
      false,
    );
    expect(clubAgentHasWorkspace({ defaultProjectId: null, setupStep: "workspace" }, true)).toBe(
      false,
    );
    expect(clubAgentHasWorkspace({ defaultProjectId: null, setupStep: "name" }, true)).toBe(false);
    expect(clubAgentHasWorkspace({ defaultProjectId: null, setupStep: "duty" }, true)).toBe(false);
    expect(clubAgentHasWorkspace({ defaultProjectId: null, setupStep: "done" }, true)).toBe(true);
    expect(clubAgentHasWorkspace({ defaultProjectId: null, setupStep: undefined }, true)).toBe(
      true,
    );
    expect(clubAgentHasWorkspace({ defaultProjectId: null, setupStep: "done" }, false)).toBe(false);
    expect(
      clubAgentHasWorkspace(
        { defaultProjectId: ProjectId.make("proj-club"), setupStep: "done" },
        false,
      ),
    ).toBe(true);
  });

  it("过滤受管无项目工作区，避免在选择器中重复暴露", () => {
    const selectable = filterSelectableClubProjects(projects, envId, scratchRoot);
    expect(selectable.map((item) => item.id)).toEqual([ProjectId.make("proj-club")]);

    expect(
      findClubAgentProject(projects, envId, ProjectId.make("proj-scratch"), scratchRoot),
    ).toBeUndefined();
    expect(findClubAgentProject(projects, envId, null, scratchRoot)).toBeUndefined();
    expect(
      findClubAgentProject(projects, envId, ProjectId.make("proj-club"), scratchRoot)?.title,
    ).toBe("club");
  });

  it("识别无项目状态与受管 scratch 绑定", () => {
    expect(isClubAgentNoProject({ defaultProjectId: null }, undefined, scratchRoot)).toBe(true);
    expect(
      isClubAgentNoProject(
        { defaultProjectId: ProjectId.make("proj-scratch") },
        projects[0],
        scratchRoot,
      ),
    ).toBe(true);
    expect(
      isClubAgentNoProject(
        { defaultProjectId: ProjectId.make("proj-club") },
        projects[1],
        scratchRoot,
      ),
    ).toBe(false);
  });
});
