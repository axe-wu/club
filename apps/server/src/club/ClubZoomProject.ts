import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";

// Capture the services while constructing the provider layer. Turn callbacks run in the worker context.
export const makeZoomProjectContext = Effect.gen(function* () {
  const managed = yield* Effect.serviceOption(ManagedProjectFolders);
  const projects = Option.getOrUndefined(yield* Effect.serviceOption(ProjectService));
  return Effect.fn("ClubZoomProject.context")(function* (id: ProjectId) {
    if (!projects || (Option.isSome(managed) && (yield* managed.value.isScratchProject(id))))
      return "";
    const project = yield* projects.getById(id).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return "";
    const clean = (value: string) => value.replace(/[\r\n\]\u2028\u2029]/gu, " ");
    return `[Club Zoom 目标专注仓库为 ${clean(project.value.title)}（${clean(project.value.workspaceRoot)}，projectId=${clean(id)}）。在此仓建个人任务直接调用 club_task_create，省略 projectId，无需查项目。当前对话默认工作目录仍在原仓，如需操作目标仓请使用绝对路径或建单执行。]`;
  });
});
