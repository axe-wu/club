import type {
  CommandId,
  ModelSelection,
  OrchestrationV2ServerCommand,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";

/** 仅由已验证权限的服务设置，普通线程更新不能提供这项授权。 */
export class ClubTaskHandoff extends Context.Service<
  ClubTaskHandoff,
  {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly fromAgentId: string;
    readonly toAgentId: string;
    readonly sourceThreadId?: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly authorize: Effect.Effect<boolean>;
  }
>()("t3/club/ClubTaskHandoff") {}

export const handoffClubTaskThread = Effect.fn("ClubTasks.handoffThread")(function* <E>(
  dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, E>,
  authority: ClubTaskHandoff["Service"],
) {
  const receipt = yield* dispatch({
    type: "thread.metadata.update",
    commandId: authority.commandId,
    threadId: authority.threadId,
    club: {
      kind: "task",
      agentId: authority.toAgentId,
      ...(authority.sourceThreadId === undefined
        ? {}
        : { sourceThreadId: authority.sourceThreadId }),
    },
    ...(authority.modelSelection === undefined ? {} : { modelSelection: authority.modelSelection }),
  }).pipe(Effect.provideService(ClubTaskHandoff, authority));
  const changed = receipt.storedEvents.find(
    ({ event }) => event.type === "thread.metadata-updated",
  );
  if (
    changed?.event.type !== "thread.metadata-updated" ||
    changed.event.payload.club?.kind !== "task" ||
    changed.event.payload.club.sourceThreadId !== authority.sourceThreadId
  )
    return undefined;
  const agentId = changed.event.payload.club.agentId;
  return agentId === undefined ? undefined : { title: changed.event.payload.title, agentId };
});
