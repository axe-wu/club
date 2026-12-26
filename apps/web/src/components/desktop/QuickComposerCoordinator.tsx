import { uploadBytes } from "../../lib/uploadBytes";
import { readEffectiveZoom } from "../../club/clubZoomMode";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  deletePendingAttachmentUpload,
  runAttachmentUploadCycle,
} from "@t3tools/client-runtime/state/attachments";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  ChatAttachmentId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isProviderSendTurnSupportedImageMimeType,
  MessageId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
  type ChatAttachment,
  type EnvironmentId,
  type QuickComposerAttachmentInput,
  type QuickComposerHostSendRequest,
  type QuickComposerHostSendResponse,
  type QuickComposerOwnAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { clubAgentHasWorkspace } from "../../club/clubAgentWorkspace";
import { dispatchClubNotificationNavigation } from "../../club/clubNotificationNavigation";
import { isElectron } from "../../env";
import { useScratchProject } from "../../hooks/useScratchProject";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { attachmentEnvironment } from "../../state/attachments";
import {
  readServerConfigs,
  readThreadShell,
  readThreadShells,
  useQuietThreadShells,
  useServerConfigs,
} from "../../state/entities";
import {
  readEnvironment,
  useConnectedEnvironmentIds,
  useEnvironments,
} from "../../state/environments";
import {
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentsWithScope,
} from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function deriveTaskTitle(text: string, fallback: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return fallback;
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
}

async function uploadQuickComposerAttachments(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<QuickComposerAttachmentInput>,
  checkRecipient: () => void,
): Promise<ReadonlyArray<ChatAttachment>> {
  if (attachments.length === 0) return [];
  const uploaded: ChatAttachment[] = [];

  try {
    for (const attachment of attachments) {
      checkRecipient();
      if (!attachment.dataBase64) {
        throw new Error(
          m(msg("Attachment {name} is missing its payload."), { name: attachment.name }),
        );
      }
      const bytes = base64ToBytes(attachment.dataBase64);
      const mimeType = (attachment.mimeType || "application/octet-stream").toLowerCase();
      const isSupportedImage =
        attachment.kind === "image" &&
        isProviderSendTurnSupportedImageMimeType(mimeType) &&
        bytes.byteLength <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
      if (bytes.byteLength === 0) {
        throw new Error(m(msg("Empty file {name} cannot be uploaded."), { name: attachment.name }));
      }

      const cycleResult = await Effect.runPromise(
        runAttachmentUploadCycle({
          registry: appAtomRegistry,
          createUploadUrl: attachmentEnvironment.createUploadUrl,
          remove: attachmentEnvironment.remove,
          environmentId,
          upload: {
            ...(isSupportedImage ? {} : { type: "file" as const }),
            name: attachment.name,
            mimeType,
            sizeBytes: bytes.byteLength,
          },
          resolveUploadUrl: (relativeUrl) => {
            const connection = readPreparedConnection(environmentId);
            return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
          },
          transport: (url) =>
            Effect.tryPromise({
              try: (signal) =>
                uploadBytes({
                  url,
                  file: new Blob([bytes]),
                  mimeType,
                  signal,
                }),
              catch: attachmentUploadError,
            }),
        }),
      );

      if (cycleResult.status !== "uploaded") {
        const reason =
          cycleResult.error instanceof Error
            ? cycleResult.error.message
            : m(msg("Could not upload attachment."));
        throw new Error(reason);
      }

      const attachmentId = ChatAttachmentId.make(cycleResult.attachmentId);
      if (isSupportedImage) {
        uploaded.push({
          type: "image",
          ...(attachment.source ? { source: attachment.source } : {}),
          id: attachmentId,
          name: attachment.name,
          mimeType,
          sizeBytes: bytes.byteLength,
        });
      } else {
        uploaded.push({
          type: "file",
          id: attachmentId,
          name: attachment.name,
          mimeType,
          sizeBytes: bytes.byteLength,
        });
      }
    }

    return uploaded;
  } catch (error) {
    for (const item of uploaded) {
      if (item.id)
        deletePendingAttachmentUpload({
          registry: appAtomRegistry,
          remove: attachmentEnvironment.remove,
          environmentId,
          attachmentId: item.id,
        });
    }
    throw error;
  }
}

export function QuickComposerCoordinator() {
  const gt = useGT();
  const quickComposer = isElectron ? window.desktopBridge?.quickComposer : undefined;
  const configs = useServerConfigs();
  const threads = useQuietThreadShells();
  const connected = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const owned = useEnvironmentsWithScope(
    [...configs.keys()].map((environmentId) => ({ environmentId })),
    AuthSettingsWriteScope,
  );
  const operable = useEnvironmentsWithScope(
    [...configs.keys()].map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const lastPublishedSignatureRef = useRef<string>("");
  const sendQueueRef = useRef(Promise.resolve());

  const connectedSet = new Set(connected);
  const dmLastActive = new Map<string, number>();
  for (const thread of threads) {
    if (thread.club?.kind !== "dm" || thread.deletedAt || thread.linkOrigin !== null) continue;
    const key = `${thread.environmentId}:${thread.club.agentId}`;
    const ms = Date.parse(thread.updatedAt);
    if (Number.isFinite(ms) && ms > (dmLastActive.get(key) ?? 0)) {
      dmLastActive.set(key, ms);
    }
  }

  const ownAgents: QuickComposerOwnAgent[] = [];
  for (const [environmentId, config] of configs) {
    if (
      !owned.has(environmentId) ||
      !operable.has(environmentId) ||
      !connectedSet.has(environmentId)
    ) {
      continue;
    }
    const environmentLabel = environments.find(
      (item) => item.environmentId === environmentId,
    )?.label;
    const supportsNoProject = scratchWorkspaceRootFor(environmentId) !== null;
    for (const [agentId, agent] of Object.entries(config.settings.clubAgents)) {
      const lastActiveAtMs = dmLastActive.get(`${environmentId}:${agentId}`);
      const ready = Boolean(
        agent.modelSelection && clubAgentHasWorkspace(agent, supportsNoProject),
      );
      ownAgents.push({
        environmentId,
        agentId,
        name: agent.name,
        avatarUrl: agent.avatarUrl ?? null,
        ...(environmentLabel ? { environmentLabel } : {}),
        ...(lastActiveAtMs !== undefined ? { lastActiveAtMs } : {}),
        ready,
      });
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the desktop's own-agent roster to the main process Quick Composer cache
  useEffect(() => {
    if (!quickComposer) return;
    const signature = JSON.stringify(ownAgents);
    if (signature === lastPublishedSignatureRef.current) return;
    lastPublishedSignatureRef.current = signature;
    void quickComposer.publishOwnAgents(ownAgents).catch(() => undefined);
  }, [ownAgents, quickComposer]);

  const handleHostSend = useEffectEvent(
    async (request: QuickComposerHostSendRequest): Promise<QuickComposerHostSendResponse> => {
      try {
        const { environmentId, agentId } = request;
        const readReadyAgent = () => {
          const config = readServerConfigs().get(environmentId);
          const phase = readEnvironment(environmentId)?.connection.phase;
          const live = config?.settings.clubAgents[agentId];
          if (
            !live?.modelSelection ||
            phase !== "connected" ||
            !readEnvironmentScope(environmentId, AuthSettingsWriteScope) ||
            !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
            !clubAgentHasWorkspace(live, availableScratchWorkspaceRoot(phase, config) !== null)
          ) {
            throw new Error(gt("This Agent is no longer available."));
          }
          return {
            name: live.name,
            defaultProjectId: live.defaultProjectId,
            modelSelection: live.modelSelection,
          };
        };
        let agent = readReadyAgent();
        const dmRef = {
          environmentId: request.environmentId,
          threadId: ThreadId.make(request.agentId),
        };
        const canonicalDm = readThreadShell(dmRef);
        const matchesAgentDm = (thread: NonNullable<typeof canonicalDm>) =>
          thread.environmentId === request.environmentId &&
          thread.club?.kind === "dm" &&
          thread.club.agentId === request.agentId &&
          thread.deletedAt === null &&
          thread.linkOrigin === null;
        const existingDm =
          canonicalDm && matchesAgentDm(canonicalDm)
            ? canonicalDm
            : readThreadShells().find(matchesAgentDm);

        const zoom = readEffectiveZoom();
        const focused =
          zoom.enabled && zoom.environmentId === request.environmentId ? zoom.projectId : null;
        if (zoom.enabled && request.action !== "dm" && !focused)
          return {
            requestId: request.requestId,
            ok: false,
            error: gt("Couldn't create a task for {name}.", { name: agent.name }),
          };
        let projectId = existingDm?.projectId ?? agent.defaultProjectId;
        if (projectId === null) {
          const scratch = await openScratchProject(
            request.environmentId,
            gt("Couldn't start a session without a project"),
          );
          if (!scratch) {
            return {
              requestId: request.requestId,
              ok: false,
              error: gt("Couldn't open a workspace for this Agent."),
            };
          }
          projectId = scratch.id;
        }

        const attachments = await uploadQuickComposerAttachments(
          request.environmentId,
          request.attachments,
          readReadyAgent,
        );
        agent = readReadyAgent();
        const createdAt = new Date().toISOString();
        const text = request.text.trim();
        // Derive deterministic business IDs from the retry-stable idempotencyKey so retries after
        // timeout or main-window close replay the original command receipt instead of duplicating.
        const retryKey = request.idempotencyKey ?? request.requestId;
        const commandId = CommandId.make(`qc:${retryKey}`);
        const messageId = MessageId.make(`qc-msg:${retryKey}`);

        if (request.action === "dm") {
          const targetThreadId =
            existingDm?.id ??
            (canonicalDm ? ThreadId.make(`qc-dm:${retryKey}`) : ThreadId.make(request.agentId));
          const needsCreate = !existingDm;
          const result = await startTurn({
            environmentId: request.environmentId,
            input: {
              commandId,
              threadId: targetThreadId,
              message: {
                messageId,
                role: "user",
                text,
                attachments: [...attachments],
                ...(focused
                  ? { context: { version: 1, records: [], clubZoomProjectId: focused } }
                  : {}),
              },
              modelSelection: existingDm?.modelSelection ?? agent.modelSelection,
              runtimeMode: existingDm?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
              interactionMode: existingDm?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
              dispatchMode: "auto",
              ...(needsCreate
                ? {
                    bootstrap: {
                      createThread: {
                        projectId,
                        title: agent.name,
                        modelSelection: agent.modelSelection,
                        runtimeMode: DEFAULT_RUNTIME_MODE,
                        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                        branch: null,
                        worktreePath: null,
                        club: { kind: "dm" as const, agentId: request.agentId },
                        createdAt,
                      },
                    },
                  }
                : {}),
              createdAt,
            },
          });

          if (result._tag !== "Success") {
            return {
              requestId: request.requestId,
              ok: false,
              error: gt("Couldn't send the message to {name}.", { name: agent.name }),
            };
          }
          return {
            requestId: request.requestId,
            ok: true,
            navigationTarget: {
              kind: "thread",
              environmentId: request.environmentId,
              threadId: targetThreadId,
            },
            title: gt("Sent to {name}", { name: agent.name }),
            body: text || gt("Sent attachments"),
          };
        }

        let sourceId = existingDm?.id;
        if (focused && focused !== projectId && !sourceId) {
          sourceId = canonicalDm ? ThreadId.make(`qc-dm:${retryKey}`) : dmRef.threadId;
          const created = await createThread({
            environmentId: request.environmentId,
            input: {
              threadId: sourceId,
              title: agent.name,
              projectId,
              modelSelection: agent.modelSelection,
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
              club: { kind: "dm", agentId: request.agentId },
            },
          });
          if (created._tag !== "Success")
            return {
              requestId: request.requestId,
              ok: false,
              error: gt("Couldn't create a task for {name}.", { name: agent.name }),
            };
          agent = readReadyAgent();
        }
        const taskThreadId = ThreadId.make(`qc-task:${retryKey}`);
        const taskTitle = deriveTaskTitle(
          text,
          gt("New task", { $context: "default title of a new task thread" }),
        );
        const result = await startTurn({
          environmentId: request.environmentId,
          input: {
            commandId,
            threadId: taskThreadId,
            message: {
              messageId,
              role: "user",
              text,
              attachments: [...attachments],
            },
            titleSeed: taskTitle,
            modelSelection: existingDm?.modelSelection ?? agent.modelSelection,
            runtimeMode: existingDm?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
            interactionMode: existingDm?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
            bootstrap: {
              createThread: {
                projectId: focused ?? projectId,
                title: taskTitle,
                modelSelection: existingDm?.modelSelection ?? agent.modelSelection,
                runtimeMode: existingDm?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
                interactionMode: existingDm?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
                branch: focused && focused !== projectId ? null : (existingDm?.branch ?? null),
                worktreePath:
                  focused && focused !== projectId ? null : (existingDm?.worktreePath ?? null),
                club: {
                  kind: "task" as const,
                  ...(focused && focused !== projectId ? { zoomProjectChoice: true as const } : {}),
                  agentId: request.agentId,
                  ...(sourceId ? { sourceThreadId: sourceId } : {}),
                },
                createdAt,
              },
            },
            createdAt,
          },
        });

        if (result._tag !== "Success") {
          return {
            requestId: request.requestId,
            ok: false,
            error: gt("Couldn't create a task for {name}.", { name: agent.name }),
          };
        }
        return {
          requestId: request.requestId,
          ok: true,
          navigationTarget: {
            kind: "thread",
            environmentId: request.environmentId,
            threadId: taskThreadId,
          },
          title: gt("Task created for {name}", { name: agent.name }),
          body: taskTitle,
        };
      } catch (error) {
        return {
          requestId: request.requestId,
          ok: false,
          error: error instanceof Error ? error.message : gt("Could not send the message."),
        };
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers main-window send and navigation listeners with the desktop Quick Composer host
  useEffect(() => {
    if (!quickComposer) return;
    let active = true;
    const unsubscribeRequest = quickComposer.onHostSendRequest((request) => {
      sendQueueRef.current = sendQueueRef.current.then(async () => {
        const response = await handleHostSend(request);
        await quickComposer.completeHostSend(response);
      });
      sendQueueRef.current = sendQueueRef.current.catch(() => undefined);
    });
    const unsubscribeNavigate = quickComposer.onNavigate((target) => {
      dispatchClubNotificationNavigation(target);
    });
    queueMicrotask(() => {
      if (active) void quickComposer.setHostReady(true).catch(() => undefined);
    });
    return () => {
      active = false;
      void quickComposer.setHostReady(false).catch(() => undefined);
      unsubscribeRequest();
      unsubscribeNavigate();
    };
  }, [quickComposer]);

  return null;
}
