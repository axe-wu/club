import type { CommandId, OrchestrationV2ServerCommand, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";

export type ClubTaskCommand = Extract<
  OrchestrationV2ServerCommand,
  { type: "thread.settle" | "thread.unsettle" | "thread.archive" | "thread.unarchive" }
>;

export function isClubTaskCommand(
  command: OrchestrationV2ServerCommand,
): command is ClubTaskCommand {
  return (
    command.type === "thread.settle" ||
    command.type === "thread.unsettle" ||
    command.type === "thread.archive" ||
    command.type === "thread.unarchive"
  );
}

export const ClubTaskLifecycle = Context.Reference<{
  readonly threadId: ThreadId;
  readonly agentId: string | undefined;
} | null>("t3/club/ClubTaskLifecycle", { defaultValue: () => null });

/** 仅由服务端内部唤醒路径提供，防止外部消息伪造 `clubInternalWake` 上下文。 */
export const ClubInternalWakeInput = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
    }
  | undefined
>("t3/club/ClubInternalWakeInput", { defaultValue: () => undefined });
