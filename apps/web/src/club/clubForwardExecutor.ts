import {
  formatClubForwardFallbackText,
  formatClubForwardedMessagesForAgent,
  formatClubForwardedMessagesText,
  prepareClubSkillForwardDeliverer,
  resolveClubForwardAttachments,
  resolveClubForwardTargetRoomId,
  runClubForwardBatch,
  type ClubForwardBatchResult,
  type ClubForwardMessageAttachmentRef,
  type ClubForwardPayload,
  type ClubForwardTarget,
} from "@t3tools/client-runtime/club-forward";
import type {
  ClubSkillDeliverToAgentInput,
  ClubSkillDeliverToAgentResult,
  ClubSkillPackageInput,
  ClubSkillPackageResult,
  EnvironmentId,
} from "@t3tools/contracts";

import { randomUUID } from "../lib/utils";
import { formatClubHubError } from "./ClubGroupMemberPicker";
import {
  createClubHubRoom,
  sendClubHubAttachmentMessage,
  sendClubHubMessage,
} from "./clubHubStore";

export interface ClubForwardResolvedFile {
  readonly name: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
}

const createDmRoom = (peerUserId: string) => createClubHubRoom({ kind: "dm_human", peerUserId });

export interface ExecuteClubForwardInput {
  readonly payload: ClubForwardPayload;
  readonly targets: ReadonlyArray<ClubForwardTarget>;
  readonly note: string;
  readonly sourceUserName?: string | undefined;
  readonly packageSkill: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: ClubSkillPackageInput;
  }) => Promise<ClubSkillPackageResult>;
  readonly deliverSkillToAgent: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: ClubSkillDeliverToAgentInput;
  }) => Promise<ClubSkillDeliverToAgentResult>;
  readonly deliverMessageToAgent?: (args: {
    readonly environmentId: EnvironmentId;
    readonly agentId: string;
    readonly text: string;
    readonly files?: ReadonlyArray<ClubForwardResolvedFile> | undefined;
  }) => Promise<void>;
  readonly loadAttachmentBytes?: (
    ref: ClubForwardMessageAttachmentRef,
  ) => Promise<Uint8Array | null>;
}

/**
 * Reusable forward dispatcher across Desktop/Web.
 * Supports Skill packages today and provides typed extension branches for messages
 * and personal task deliverables.
 */
export async function executeClubForward({
  payload,
  targets,
  note,
  sourceUserName,
  packageSkill,
  deliverSkillToAgent,
  deliverMessageToAgent,
  loadAttachmentBytes,
}: ExecuteClubForwardInput): Promise<ClubForwardBatchResult> {
  const trimmedNote = note.trim();
  const formatError = (error: unknown) => formatClubHubError(error, "发送失败");

  if (payload.kind === "skill") {
    const deliver = await prepareClubSkillForwardDeliverer({
      payload,
      trimmedNote,
      sourceUserName,
      packageSkill,
      deliverSkillToAgent,
      createDmRoom,
      sendHubSkillArchive: ({ roomId, text, skillShare, archiveName, archiveBytes }) =>
        sendClubHubAttachmentMessage({
          roomId,
          clientMsgId: randomUUID(),
          text,
          skillShare,
          files: [{ name: archiveName, mimeType: "application/zip", data: archiveBytes }],
        }),
    });
    return runClubForwardBatch(targets, deliver, formatError);
  }

  if (payload.kind === "messages") {
    const attachments = await resolveClubForwardAttachments({
      refs: payload.messages.flatMap((entry) => entry.attachments ?? []),
      loadBytes: loadAttachmentBytes,
    });
    const toResolvedFile = (file: (typeof attachments.files)[number]): ClubForwardResolvedFile => ({
      name: file.name,
      mimeType: file.mimeType,
      data: file.bytes,
    });
    const agentFiles = attachments.files.map(toResolvedFile);
    const hubFiles = attachments.hubFiles.map(toResolvedFile);
    const hubText = formatClubForwardedMessagesText(
      payload,
      trimmedNote,
      attachments.hubOmittedNames,
    );
    const agentText = formatClubForwardedMessagesForAgent(
      payload,
      trimmedNote,
      attachments.omittedNames,
    );

    return runClubForwardBatch(
      targets,
      async (target) => {
        if (target.kind === "own_agent") {
          if (!deliverMessageToAgent) {
            throw new Error("当前无法向该管家发送转发消息");
          }
          await deliverMessageToAgent({
            environmentId: target.environmentId,
            agentId: target.agentId,
            text: agentText,
            ...(agentFiles.length > 0 ? { files: agentFiles } : {}),
          });
          return;
        }
        const roomId = await resolveClubForwardTargetRoomId(target, createDmRoom);
        if (hubFiles.length > 0) {
          await sendClubHubAttachmentMessage({
            roomId,
            clientMsgId: randomUUID(),
            text: hubText,
            files: hubFiles,
          });
        } else {
          await sendClubHubMessage({
            roomId,
            clientMsgId: randomUUID(),
            msgType: "text",
            body: { text: hubText },
          });
        }
      },
      formatError,
    );
  }

  // Fallback text dispatch for deliverable payloads until dedicated cards are wired.
  const bodyText = formatClubForwardFallbackText(payload, trimmedNote);
  return runClubForwardBatch(
    targets,
    async (target) => {
      if (target.kind === "own_agent") {
        if (!deliverMessageToAgent) {
          throw new Error("暂不支持直接向 Agent 转发该类型内容");
        }
        await deliverMessageToAgent({
          environmentId: target.environmentId,
          agentId: target.agentId,
          text: bodyText,
        });
        return;
      }
      const roomId = await resolveClubForwardTargetRoomId(target, createDmRoom);
      await sendClubHubMessage({
        roomId,
        clientMsgId: randomUUID(),
        msgType: "text",
        body: { text: bodyText },
      });
    },
    formatError,
  );
}
