import {
  copyClubForwardEntries,
  formatClubForwardFallbackText,
  formatClubForwardedMessagesForAgent,
  formatClubForwardedMessagesText,
  prepareClubSkillForwardDeliverer,
  resolveClubForwardAttachments,
  resolveClubForwardTargetRoomId,
  runClubForwardBatch,
  type ClubForwardBatchResult,
  type ClubForwardMessageAttachmentRef,
  type ClubForwardMessagesPayload,
  type ClubForwardPayload,
  type ClubForwardResolvedAttachment,
  type ClubForwardTarget,
} from "@t3tools/client-runtime/club-forward";
import type {
  ChatAttachment,
  ClubSkillDeliverToAgentInput,
  ClubSkillDeliverToAgentResult,
  ClubSkillPackageInput,
  ClubSkillPackageResult,
  EnvironmentId,
} from "@t3tools/contracts";

import { uuidv4 } from "../../lib/uuid";
import {
  createClubHubRoom,
  sendClubHubAttachmentBytesMessage,
  sendClubHubMessage,
} from "./clubHubClient";

const createDmRoom = (peerUserId: string) => createClubHubRoom({ kind: "dm_human", peerUserId });

export interface ExecuteMobileClubForwardInput {
  readonly payload: ClubForwardPayload;
  readonly targets: ReadonlyArray<ClubForwardTarget>;
  readonly note: string;
  readonly failureMessage: string;
  readonly sourceUserName?: string | undefined;
  readonly packageSkill: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: ClubSkillPackageInput;
  }) => Promise<ClubSkillPackageResult>;
  readonly deliverSkillToAgent: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: ClubSkillDeliverToAgentInput;
  }) => Promise<ClubSkillDeliverToAgentResult>;
}

interface MessageForwardInput {
  readonly payload: ClubForwardMessagesPayload;
  readonly targets: readonly ClubForwardTarget[];
  readonly note: string;
  readonly failureMessage: string;
  readonly assertOwner: () => void;
  readonly readCopy: (ref: ClubForwardMessageAttachmentRef) => Promise<Uint8Array>;
  readonly authorizeAgent: (environmentId: EnvironmentId) => void;
  readonly uploadCopy: (
    environmentId: EnvironmentId,
    file: ClubForwardResolvedAttachment,
  ) => Promise<ChatAttachment>;
  readonly deliverMessageToAgent: (
    environmentId: EnvironmentId,
    agentId: string,
    text: string,
    attachments: ChatAttachment[],
  ) => Promise<void>;
}

export async function executeMobileClubForward(
  input: ExecuteMobileClubForwardInput | MessageForwardInput,
): Promise<ClubForwardBatchResult> {
  const { payload, targets, note } = input;
  const trimmedNote = note.trim();
  const formatError = (error: unknown) =>
    error instanceof Error ? error.message : input.failureMessage;

  let deliver: (target: ClubForwardTarget) => Promise<void>;
  if ("readCopy" in input) {
    const { assertOwner, payload } = input;
    const attachments = await resolveClubForwardAttachments({
      refs: payload.messages.flatMap((m) => m.attachments ?? []),
      loadBytes: input.readCopy,
      assertValid: assertOwner,
    });
    deliver = async (target) => {
      assertOwner();
      if (target.kind === "own_agent") {
        const uploaded = await copyClubForwardEntries({
          items: attachments.files,
          copy: (file) => input.uploadCopy(target.environmentId, file),
          assertValid: () => {
            assertOwner();
            input.authorizeAgent(target.environmentId);
          },
        });
        const missing = [...attachments.omittedNames, ...uploaded.omittedNames];
        await input.deliverMessageToAgent(
          target.environmentId,
          target.agentId,
          formatClubForwardedMessagesForAgent(payload, note, missing.length ? missing : undefined),
          [...uploaded.files],
        );
      } else {
        const roomId = await resolveClubForwardTargetRoomId(target, createDmRoom);
        assertOwner();
        const clientMsgId = uuidv4();
        const text = formatClubForwardedMessagesText(
          payload,
          note,
          attachments.hubOmittedNames.length ? attachments.hubOmittedNames : undefined,
        );
        if (attachments.hubFiles.length > 0) {
          await sendClubHubAttachmentBytesMessage({
            roomId,
            clientMsgId,
            text,
            files: [...attachments.hubFiles],
          });
        } else {
          await sendClubHubMessage({ roomId, clientMsgId, msgType: "text", body: { text } });
        }
      }
    };
  } else if (payload.kind === "skill") {
    deliver = await prepareClubSkillForwardDeliverer({
      payload,
      trimmedNote,
      sourceUserName: input.sourceUserName,
      packageSkill: input.packageSkill,
      deliverSkillToAgent: input.deliverSkillToAgent,
      createDmRoom,
      sendHubSkillArchive: ({ roomId, text, skillShare, archiveName, archiveBytes }) =>
        sendClubHubAttachmentBytesMessage({
          roomId,
          clientMsgId: uuidv4(),
          text,
          skillShare,
          files: [{ name: archiveName, mimeType: "application/zip", bytes: archiveBytes }],
        }),
    });
  } else {
    const text = formatClubForwardFallbackText(payload, trimmedNote);
    deliver = async (target) => {
      if (target.kind === "own_agent") throw new Error("暂不支持直接向 Agent 转发该类型内容");
      const roomId = await resolveClubForwardTargetRoomId(target, createDmRoom);
      await sendClubHubMessage({ roomId, clientMsgId: uuidv4(), msgType: "text", body: { text } });
    };
  }
  return runClubForwardBatch(targets, deliver, formatError);
}
