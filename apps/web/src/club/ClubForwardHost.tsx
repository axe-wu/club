import { uploadBytes } from "../lib/uploadBytes";
import type {
  ClubForwardMessageAttachmentRef,
  ClubForwardPayload,
} from "@t3tools/client-runtime/club-forward";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import { runAttachmentUploadCycle } from "@t3tools/client-runtime/state/attachments";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  ThreadId,
  type ChatAttachment,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg, useGT } from "gt-react";

import { resolveAssetUrl } from "../assets/assetUrls";
import { toastManager } from "../components/ui/toast";
import { useScratchProject } from "../hooks/useScratchProject";
import { m } from "../i18n/messages";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { attachmentEnvironment } from "../state/attachments";
import { clubSkillsEnvironment, unwrapClubSkillCommandResult } from "../state/clubSkills";
import {
  readThreadShell,
  readThreadShells,
  useServerConfigs,
  waitForThreadShell,
} from "../state/entities";
import { readPreparedConnection } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { clubAgentHasWorkspace } from "./clubAgentWorkspace";
import { ClubForwardDialog } from "./ClubForwardDialog";
import { executeClubForward, type ClubForwardResolvedFile } from "./clubForwardExecutor";
import { closeClubForward, useClubForwardPayload } from "./clubForwardStore";
import { readClubHubAttachment, useClubHubState } from "./clubHubStore";

const FORWARD_ASSET_FETCH_TIMEOUT_MS = 60_000;

function isSupportedImageMimeType(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.some((candidate) => candidate === lower);
}

async function uploadForwardedFileToEnvironment(
  environmentId: EnvironmentId,
  file: ClubForwardResolvedFile,
): Promise<ChatAttachment | null> {
  const mimeType = file.mimeType || "application/octet-stream";
  const isImage = isSupportedImageMimeType(mimeType);
  const uploadInput = {
    ...(isImage ? {} : { type: "file" as const }),
    name: file.name,
    mimeType: isImage ? mimeType.toLowerCase() : mimeType,
    sizeBytes: file.data.byteLength,
  };
  const result = await Effect.runPromise(
    runAttachmentUploadCycle({
      registry: appAtomRegistry,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      environmentId,
      upload: uploadInput,
      resolveUploadUrl: (relativeUrl) => {
        const connection = readPreparedConnection(environmentId);
        return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
      },
      transport: (url) =>
        Effect.tryPromise({
          try: (signal) =>
            uploadBytes({
              url,
              file: new Blob([new Uint8Array(file.data)]),
              mimeType: uploadInput.mimeType,
              signal,
            }),
          catch: attachmentUploadError,
        }),
    }),
  );
  if (result.status !== "uploaded") return null;
  return isImage
    ? {
        type: "image",
        id: result.attachmentId,
        name: file.name,
        mimeType: uploadInput.mimeType,
        sizeBytes: file.data.byteLength,
      }
    : {
        type: "file",
        id: result.attachmentId,
        name: file.name,
        mimeType: uploadInput.mimeType,
        sizeBytes: file.data.byteLength,
      };
}

function ClubForwardHostActive({ payload }: { readonly payload: ClubForwardPayload }) {
  const gt = useGT();
  const hubState = useClubHubState();
  const serverConfigs = useServerConfigs();
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const createThread = useOrchestrationCommand(threadEnvironment.create);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const packageSkill = useAtomCommand(clubSkillsEnvironment.packageSkill);
  const deliverSkillToAgent = useAtomCommand(clubSkillsEnvironment.deliverSkillToAgent);

  const loadAttachmentBytes = async (
    ref: ClubForwardMessageAttachmentRef,
  ): Promise<Uint8Array | null> => {
    if (ref.source === "hub") {
      return readClubHubAttachment({
        roomId: ref.roomId,
        attachmentId: ref.attachmentId,
      });
    }
    const connection = readPreparedConnection(ref.environmentId);
    if (!connection) return null;
    const urlResult = await createAssetUrl({
      environmentId: ref.environmentId,
      input: {
        resource: {
          _tag: "attachment",
          attachmentId: ref.attachmentId,
        },
      },
    });
    if (urlResult._tag !== "Success") return null;
    const resolved = resolveAssetUrl(connection.httpBaseUrl, urlResult.value.relativeUrl);
    if (!resolved) return null;
    const response = await fetch(resolved, {
      signal: AbortSignal.timeout(FORWARD_ASSET_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  };

  const deliverMessageToAgent = async ({
    environmentId,
    agentId,
    text,
    files,
  }: {
    readonly environmentId: EnvironmentId;
    readonly agentId: string;
    readonly text: string;
    readonly files?: ReadonlyArray<ClubForwardResolvedFile> | undefined;
  }) => {
    const canonicalRef = scopeThreadRef(environmentId, ThreadId.make(agentId));
    const canonical = readThreadShell(canonicalRef);
    const matchesAgent = (thread: NonNullable<typeof canonical>) =>
      thread.environmentId === environmentId &&
      thread.club?.kind === "dm" &&
      thread.club.agentId === agentId &&
      thread.deletedAt === null &&
      thread.linkOrigin === null;
    let targetThread =
      canonical && matchesAgent(canonical) ? canonical : readThreadShells().find(matchesAgent);

    if (!targetThread) {
      const agent = serverConfigs.get(environmentId)?.settings.clubAgents[agentId];
      const supportsNoProject = scratchWorkspaceRootFor(environmentId) !== null;
      if (!agent?.modelSelection || !clubAgentHasWorkspace(agent, supportsNoProject)) {
        throw new Error(gt("Finish setting up the Agent first"));
      }
      let projectId = agent.defaultProjectId;
      if (projectId === null) {
        const scratchProject = await openScratchProject(
          environmentId,
          m(msg("Couldn't open the Agent DM without a project")),
        );
        if (!scratchProject) {
          throw new Error(gt("Couldn't open the Agent DM without a project"));
        }
        projectId = scratchProject.id;
      }
      const created = await createThread({
        environmentId,
        input: {
          threadId: canonicalRef.threadId,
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
      if (created._tag !== "Success") {
        throw new Error(gt("Couldn't open the Agent DM"));
      }
      const appeared = await waitForThreadShell(canonicalRef);
      targetThread = appeared ? (readThreadShell(canonicalRef) ?? undefined) : undefined;
      if (!targetThread) {
        throw new Error(gt("Couldn't open the Agent DM"));
      }
    }

    const uploadedAttachments: ChatAttachment[] = [];
    const failedFileNames: string[] = [];
    if (files && files.length > 0) {
      for (const file of files) {
        try {
          const uploaded = await uploadForwardedFileToEnvironment(environmentId, file);
          if (uploaded) uploadedAttachments.push(uploaded);
          else failedFileNames.push(file.name);
        } catch {
          failedFileNames.push(file.name);
        }
      }
    }
    const finalText =
      failedFileNames.length > 0
        ? `${text}\n\n[Attachments not transferred: ${failedFileNames.join(", ")}]`
        : text;

    const result = await startTurn({
      environmentId,
      input: {
        threadId: targetThread.id,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: finalText,
          attachments: uploadedAttachments,
        },
        runtimeMode: targetThread.runtimeMode,
        interactionMode: targetThread.interactionMode,
        dispatchMode: "queue",
      },
    });
    if (result._tag !== "Success") {
      throw new Error(gt("Couldn't send message to the Agent"));
    }
  };

  return (
    <ClubForwardDialog
      open
      onOpenChange={(open) => {
        if (!open) closeClubForward();
      }}
      payload={payload}
      renderPreviewDetail={(activePayload) => {
        if (activePayload.kind !== "messages") return null;
        return (
          <div className="space-y-2">
            {activePayload.sourceTitle ? (
              <div className="text-2xs font-medium text-muted-foreground">
                {activePayload.sourceTitle}
              </div>
            ) : null}
            {activePayload.messages.map((entry) => {
              const fileNames =
                entry.attachments?.map((att) => att.name) ?? entry.attachmentNames ?? [];
              return (
                <div key={entry.id} className="space-y-1">
                  <div className="font-medium text-foreground">{entry.senderName}</div>
                  {entry.text ? (
                    <p className="whitespace-pre-wrap break-words leading-relaxed">{entry.text}</p>
                  ) : null}
                  {fileNames.length > 0 ? (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {fileNames.map((name) => (
                        <span
                          key={name}
                          className="rounded border border-border/70 bg-background/80 px-1.5 py-0.5 text-2xs text-foreground/85"
                        >
                          {name}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        );
      }}
      onSend={async ({ targets, note, payload: nextPayload }) => {
        const result = await executeClubForward({
          payload: nextPayload,
          targets,
          note,
          sourceUserName: hubState.account,
          packageSkill: async (args) => unwrapClubSkillCommandResult(await packageSkill(args)),
          deliverSkillToAgent: async (args) =>
            unwrapClubSkillCommandResult(await deliverSkillToAgent(args)),
          deliverMessageToAgent,
          loadAttachmentBytes,
        });
        if (result.succeeded.length > 0 && result.failed.length === 0) {
          toastManager.add({
            type: "success",
            title: gt("Forwarded to {count} recipient(s)", {
              count: result.succeeded.length,
            }),
          });
        }
        return result;
      }}
    />
  );
}

/**
 * Single lazy-mounted Forward dialog host at the workspace root.
 * When closed (`payload === null`), renders nothing and adds zero overhead to message rows.
 */
export function ClubForwardHost() {
  const payload = useClubForwardPayload();
  if (payload === null) return null;
  return <ClubForwardHostActive payload={payload} />;
}
