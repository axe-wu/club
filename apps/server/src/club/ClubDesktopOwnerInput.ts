import {
  AuthOrchestrationOperateScope,
  type AuthClientSession,
  type CommandId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import type { ServerConfig } from "../config.ts";
import type { DesktopBrowserChannel } from "../preview/DesktopBrowserChannel.ts";

export interface ClubOwnerInputReceipt {
  readonly commandId: CommandId;
  readonly agentId: string;
  readonly ownerSession?: string;
  readonly isCurrent: Effect.Effect<boolean>;
}

export const ClubDesktopOwnerInput = Context.Reference<ClubOwnerInputReceipt | undefined>(
  "t3/club/ClubDesktopOwnerInput",
  { defaultValue: () => undefined },
);

/** 本人已配对移动客户端在本地 Club 任务中发起的 `clubRecipients` 点名。 */
export const ClubMobileTaskMentionInput = Context.Reference<ClubOwnerInputReceipt | undefined>(
  "t3/club/ClubMobileTaskMentionInput",
  { defaultValue: () => undefined },
);

export function isLocalDesktopSession(
  config: Pick<ServerConfig["Service"], "mode">,
  session: Pick<AuthenticatedSession, "subject" | "method">,
  remoteAddress: string | undefined,
) {
  return (
    config.mode === "desktop" &&
    session.subject === "desktop-bootstrap" &&
    session.method === "bearer-access-token" &&
    (remoteAddress === "127.0.0.1" || remoteAddress === "::1")
  );
}

export function isDirectUserTriggerMessage(
  message: OrchestrationV2ThreadProjection["messages"][number] | undefined,
): boolean {
  return (
    message !== undefined &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined &&
    message.context?.clubUntrustedTrigger !== true &&
    message.notification === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined
  );
}

export function isUntrustedTriggerMessage(
  message: OrchestrationV2ThreadProjection["messages"][number] | undefined,
): boolean {
  return (
    message !== undefined &&
    (message.context?.guest !== undefined || message.context?.clubUntrustedTrigger === true)
  );
}

export function isBenignWakeMessage(
  message: OrchestrationV2ThreadProjection["messages"][number],
): boolean {
  return (
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.idleCompaction !== undefined ||
    message.context?.clubInternalWake !== undefined ||
    message.context?.clubCrossAgentNotice !== undefined
  );
}

export function canStampDesktopInput(
  command: OrchestrationV2ServerCommand,
  allowQueuedHubTask = false,
): command is Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }> {
  return (
    command.type === "message.dispatch" &&
    (command.dispatchMode.type === "start_immediately" ||
      command.dispatchMode.type === "steer_active" ||
      command.dispatchMode.type === "restart_active" ||
      ((command.clubRecipients !== undefined || allowQueuedHubTask) &&
        command.dispatchMode.type === "queue_after_active")) &&
    command.guestMessageId === undefined &&
    command.context?.guest === undefined &&
    command.senderThreadId === undefined &&
    command.linkedSender === undefined &&
    command.notification === undefined &&
    command.scheduledTaskId === undefined &&
    command.idleCompaction === undefined &&
    command.delegatedCompletion === undefined &&
    command.manualContinuationOfRunId === undefined &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.steerFollowUpOfRunId === undefined
  );
}

const PAIRED_MOBILE_SESSION_SUBJECTS = new Set([
  "one-time-token",
  "cloud-connect",
  "managed-relay-bootstrap",
]);

export function isPairedMobileSession(
  session: Pick<AuthenticatedSession, "sessionId" | "subject" | "method" | "scopes">,
  activeSession: Pick<AuthClientSession, "sessionId" | "subject" | "method" | "client"> | undefined,
): boolean {
  return (
    activeSession !== undefined &&
    activeSession.sessionId === session.sessionId &&
    activeSession.subject === session.subject &&
    activeSession.method === session.method &&
    session.scopes.includes(AuthOrchestrationOperateScope) &&
    PAIRED_MOBILE_SESSION_SUBJECTS.has(session.subject) &&
    (session.method === "dpop-access-token" || session.method === "bearer-access-token") &&
    (activeSession.client.deviceType === "mobile" || activeSession.client.deviceType === "tablet")
  );
}

/** 本人已配对移动客户端的直接输入，与桌面本人输入同权。 */
export function canStampMobileOwnerInput(
  command: OrchestrationV2ServerCommand,
): command is Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }> {
  return (
    canStampDesktopInput(command) &&
    command.creationSource === "mobile" &&
    (command.createdBy === undefined || command.createdBy === "user")
  );
}

export function canStampMobileTaskMention(
  command: OrchestrationV2ServerCommand,
): command is Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }> {
  return (
    canStampMobileOwnerInput(command) &&
    command.clubRecipients !== undefined &&
    command.clubRecipients.length > 0
  );
}

export function isPlainApprovalDecline(
  command: OrchestrationV2ServerCommand,
): command is Extract<OrchestrationV2ServerCommand, { type: "runtime-request.respond" }> {
  return (
    command.type === "runtime-request.respond" &&
    command.decision === "decline" &&
    command.feedback === undefined &&
    command.answers === undefined &&
    command.attachmentsByQuestionId === undefined
  );
}

export function localClubThreadAgent(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "club" | "id" | "archivedAt" | "deletedAt" | "linkOrigin" | "delegatedFrom" | "lineage"
  > | null,
) {
  if (
    !thread ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.linkOrigin ||
    thread.delegatedFrom ||
    thread.lineage.sideChat ||
    thread.lineage.relationshipToParent === "subagent"
  )
    return undefined;
  return thread.club?.kind === "dm" || thread.club?.kind === "task" || thread.club?.kind === "group"
    ? thread.club.agentId
    : undefined;
}

export const readOwnerSession = (host: DesktopBrowserChannel["Service"]) =>
  host.requestClubAction({ kind: "dm_task_owner_session" }, { timeout: "1 second" }).pipe(
    Effect.timeoutOption("1 second"),
    Effect.map((reply) =>
      Option.isSome(reply) && reply.value.status === "approved"
        ? reply.value.ownerSession
        : undefined,
    ),
  );
