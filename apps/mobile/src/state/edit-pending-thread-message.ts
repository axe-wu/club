import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import {
  filterClubMentionOptions,
  residualClubRecipients,
} from "@t3tools/shared/clubComposerMentions";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import {
  confirmThreadOutboxMessageQueued,
  threadOutboxRevision,
  type QueuedThreadMessage,
} from "./thread-outbox";
import { removeThreadOutboxMessage } from "./thread-outbox-removal";
import { environmentThreadShells } from "./threads";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  undoComposerDraftMerge,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  releaseEditingQueuedMessage,
} from "./use-thread-outbox";

export function resolveRestoredClubRecipients(input: {
  readonly environmentId: QueuedThreadMessage["environmentId"];
  readonly threadId: QueuedThreadMessage["threadId"];
  readonly text: string;
  readonly clubRecipients: ReadonlyArray<string> | undefined;
}): ReadonlyArray<string> {
  if (!input.clubRecipients || input.clubRecipients.length === 0) return [];
  const threadShell =
    appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .find((row) => row.environmentId === input.environmentId && row.id === input.threadId) ??
    null;
  const serverConfig =
    appAtomRegistry.get(environmentServerConfigsAtom).get(input.environmentId) ?? null;
  if (
    threadShell?.club?.kind !== "task" ||
    threadShell.archivedAt !== null ||
    threadShell.deletedAt !== null ||
    serverConfig === null
  ) {
    return [];
  }
  return residualClubRecipients(
    input.text,
    input.clubRecipients,
    filterClubMentionOptions(serverConfig.settings.clubAgents, threadShell.club.agentId),
  );
}

/** Take delivery ownership before any await; the durable draft then takes ownership of the files. */
export async function editPendingThreadMessage(message: QueuedThreadMessage): Promise<boolean> {
  if (
    message.creation ||
    appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[message.messageId] ||
    appAtomRegistry.get(editingQueuedMessageIdsAtom)[message.messageId]
  ) {
    return false;
  }
  holdEditingQueuedMessage(message.messageId);
  const draftKey = scopedThreadKey(message.environmentId, message.threadId);
  let rollback: {
    snapshot: ReturnType<typeof getComposerDraftSnapshot>;
    merged: ReturnType<typeof getComposerDraftSnapshot>;
  } | null = null;
  try {
    if (!(await confirmThreadOutboxMessageQueued(message))) return false;
    const revision = threadOutboxRevision(message.messageId);
    await waitForComposerDraftsLoaded();
    const snapshot = getComposerDraftSnapshot(draftKey);
    const attachmentIds = new Set(snapshot.attachments.map((attachment) => attachment.id));
    for (const attachment of message.attachments) attachmentIds.add(attachment.id);
    if (attachmentIds.size > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      throw new Error(m(msg("Remove attachments from the composer before editing this message.")));
    }
    const restoredClubRecipients = resolveRestoredClubRecipients({
      environmentId: message.environmentId,
      threadId: message.threadId,
      text: message.text,
      clubRecipients: message.clubRecipients,
    });
    let mergedBeforeWrite: ReturnType<typeof getComposerDraftSnapshot> | null = null;
    try {
      await mergeComposerDraftContent(
        draftKey,
        {
          text: message.text,
          context: message.context,
          attachments: message.attachments,
          ...(restoredClubRecipients.length > 0 ? { clubRecipients: restoredClubRecipients } : {}),
        },
        {
          onMerged: (merged) => {
            mergedBeforeWrite = merged;
          },
        },
      );
    } finally {
      rollback = {
        snapshot,
        merged: mergedBeforeWrite ?? getComposerDraftSnapshot(draftKey),
      };
    }
    const mergedAfterContent = mergedBeforeWrite ?? getComposerDraftSnapshot(draftKey);
    updateComposerDraftSettings(draftKey, {
      ...(message.modelSelection ? { modelSelection: message.modelSelection } : {}),
      ...(message.runtimeMode ? { runtimeMode: message.runtimeMode } : {}),
      ...(message.interactionMode ? { interactionMode: message.interactionMode } : {}),
    });
    const mergedAfterSettings = {
      ...mergedAfterContent,
      ...(message.modelSelection ? { modelSelection: message.modelSelection } : {}),
      ...(message.runtimeMode ? { runtimeMode: message.runtimeMode } : {}),
      ...(message.interactionMode ? { interactionMode: message.interactionMode } : {}),
    };
    rollback = { snapshot, merged: mergedAfterSettings };
    await flushComposerDrafts();
    if (!(await removeThreadOutboxMessage(message, revision))) return false;
    rollback = null;
    return true;
  } finally {
    try {
      if (rollback) await undoComposerDraftMerge(draftKey, rollback.snapshot, rollback.merged);
    } finally {
      releaseEditingQueuedMessage(message.messageId);
    }
  }
}
