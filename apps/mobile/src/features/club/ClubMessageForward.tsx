import { useAtomValue } from "@effect/atom-react";
import { pendingMessageForward } from "./clubMessageForwardRequest";
import { getCurrentClubSession } from "./clubAccountAuth";
import { useGT } from "gt-react-native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ClubForwardMessageAttachmentRef,
  type ClubForwardMessagesPayload,
} from "@t3tools/client-runtime/club-forward";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";
import { appAtomRegistry } from "../../state/atom-registry";
import { refreshAssetUrl } from "../../state/assets";
import { readEnvironmentScope } from "../../state/session";
import { environmentServerConfigsAtom } from "../../state/server";
import { projectEnvironment } from "../../state/projects";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { runtime } from "../../lib/runtime";
import { uploadComposerAttachment, uploadedReference } from "../../lib/attachmentUpload";
import { uuidv4 } from "../../lib/uuid";
import { waitForThreadShell } from "../threads/threadForkNavigation";
import { ClubForwardModal } from "./ClubForwardModal";
import { readClubHubAttachment } from "./clubHubClient";
import { executeMobileClubForward } from "./clubForwardExecutor";

async function readCopy(ref: ClubForwardMessageAttachmentRef, failure: () => Error) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    if (ref.source === "hub")
      return await readClubHubAttachment(
        { roomId: ref.roomId, attachmentId: ref.attachmentId },
        signal,
      );
    const url = await refreshAssetUrl(
      ref.environmentId,
      { _tag: "attachment", attachmentId: ref.attachmentId },
      signal,
    );
    if (!url) throw failure();
    const response = await fetch(url, { signal });
    if (!response.ok) throw failure();
    return new Uint8Array(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function uploadCopy(
  environmentId: EnvironmentId,
  file: { name: string; mimeType: string; bytes: Uint8Array },
) {
  const { File, Paths } = await import("expo-file-system");
  const tmp = new File(Paths.cache, "forward-" + uuidv4());
  try {
    tmp.create();
    await tmp.write(file.bytes);
    const base = {
      id: uuidv4(),
      fileUri: tmp.uri,
      name: file.name,
      sizeBytes: file.bytes.byteLength,
    };
    const mime = imageMimeType(file);
    const attachment = mime
      ? { ...base, type: "image" as const, mimeType: mime, previewUri: tmp.uri }
      : { ...base, type: "file" as const, mimeType: file.mimeType };
    const id = await runtime.runPromise(uploadComposerAttachment(environmentId, attachment));
    return uploadedReference(attachment, id);
  } finally {
    if (tmp.exists) tmp.delete();
  }
}

export function ClubMessageForwardHost() {
  const request = useAtomValue(pendingMessageForward);
  return request && request.owner === getCurrentClubSession()?.user.id ? (
    <ForwardSheet {...request} />
  ) : null;
}

function ForwardSheet({ payload, owner }: { payload: ClubForwardMessagesPayload; owner: string }) {
  const gt = useGT();
  const start = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const create = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const scratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const failure = () => new Error(gt("Couldn't forward"));
  function assertOwner() {
    if (getCurrentClubSession()?.user.id !== owner) throw failure();
  }
  function authorizeAgent(environmentId: EnvironmentId) {
    assertOwner();
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    )
      throw new Error(gt("No permission"));
  }
  async function getDm(environmentId: EnvironmentId, agentId: string) {
    authorizeAgent(environmentId);
    const find = () =>
      appAtomRegistry
        .get(environmentThreadShells.threadShellsAtom)
        .find(
          (t) =>
            t.environmentId === environmentId &&
            t.club?.kind === "dm" &&
            t.club.agentId === agentId &&
            t.deletedAt === null &&
            t.linkOrigin === null,
        );
    const dm = find();
    if (dm) return dm;
    const agent = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings
      .clubAgents[agentId];
    if (!agent?.modelSelection) throw failure();
    let projectId = agent.defaultProjectId;
    if (projectId === null) {
      const opened = await scratch({ environmentId, input: {} });
      if (opened._tag !== "Success") throw failure();
      projectId = opened.value.id;
    }
    const threadId = ThreadId.make(agentId);
    assertOwner();
    const result = await create({
      environmentId,
      input: {
        threadId,
        projectId,
        title: agent.name,
        modelSelection: agent.modelSelection,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        club: { kind: "dm", agentId },
      },
    });
    if (result._tag !== "Success") throw failure();
    await waitForThreadShell(scopeThreadRef(environmentId, threadId));
    const created = find();
    if (!created) throw failure();
    return created;
  }
  return (
    <ClubForwardModal
      visible
      payload={payload}
      onClose={() => appAtomRegistry.set(pendingMessageForward, null)}
      onSend={({ targets, note }) =>
        executeMobileClubForward({
          payload,
          targets,
          note,
          assertOwner,
          failureMessage: failure().message,
          authorizeAgent,
          readCopy: (ref) => readCopy(ref, failure),
          uploadCopy,
          deliverMessageToAgent: async (environmentId, agentId, text, attachments) => {
            const dm = await getDm(environmentId, agentId);
            assertOwner();
            const result = await start({
              environmentId,
              input: {
                threadId: dm.id,
                message: { messageId: MessageId.make(uuidv4()), role: "user", text, attachments },
                runtimeMode: dm.runtimeMode,
                interactionMode: dm.interactionMode,
                dispatchMode: "queue",
              },
            });
            if (result._tag !== "Success") throw failure();
          },
        })
      }
    />
  );
}
