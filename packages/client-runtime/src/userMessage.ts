import { displaySecretAttachments } from "@t3tools/shared/clubMessagePreview";
import {
  type ChatAttachment,
  type ChatFileAttachment,
  type OrchestrationMessageContext,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2UserMessageInputIntent,
  ScheduledTaskId,
} from "@t3tools/contracts";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import { msg } from "gt-i18n";

/** The working row while T3 Code's own compaction runs. */
export const IDLE_COMPACTING_LABELS = {
  beforeCacheExpires: msg("Compacting before the cache expires…"),
  onReturn: msg("Compacting…"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

/** Leads the finished compaction's token counts, in place of "Context compacted". */
export const IDLE_COMPACTION_TITLES = {
  beforeCacheExpires: msg("Auto-compacted before cache expiry"),
  onReturn: msg("Context compacted before sending"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

const LEGACY_AUTOMATION_PREFIX = /^\[Triggered by schedule task: [^\r\n]+\]\r?\n\r?\n/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:(.+):\d+:(?:scheduled|manual)$/;
const LEGACY_AGENT_SENDER_PREFIX =
  /^\[T3 Code: the agent in T3 thread "[^"\r\n]+"(?: on linked environment "[^"\r\n]+")? sent this message, not the user\.\](?:\r?\n\r?\n|$)/;

export function resolveUserMessageFileCards(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}): ReadonlyArray<ChatFileAttachment> | null {
  const files = message.attachments.filter(
    (attachment): attachment is ChatFileAttachment =>
      attachment.type === "file" &&
      imageMimeType(attachment) === null &&
      videoMimeType(attachment) === null &&
      filePreviewKind(attachment) !== "audio",
  );
  if (files.length === 0 || files.length !== message.attachments.length) return null;
  const fileIds = new Set(files.map((file) => file.id));
  const remaining = replaceComposerContextReferences(message.text, (reference) => {
    const record = message.context?.records.find((item) => item.contextId === reference.contextId);
    return reference.kind === "file" &&
      record?.kind === "file" &&
      "attachmentId" in record &&
      fileIds.has(record.attachmentId)
      ? ""
      : reference.label || reference.kind;
  });
  return remaining.trim() === "" ? files : null;
}

type HubSender = {
  readonly name: string;
  readonly id?: string;
  readonly kind?: "user" | "agent" | "system";
  readonly avatarUrl?: string;
  readonly roomId?: string;
  readonly seq?: number;
};

const LEGACY_HUB_WRAPPER =
  /^当前 Agent：[^\r\n]+\r?\n(?:Agent 说明：[\s\S]*?\r?\n)?(?:Club 房间：|Club 私聊：)/;
const LEGACY_HUB_CURRENT_MESSAGE = /^当前消息（([^\r\n]+)）：\r?\n/gm;

export function resolveUserMessagePresentation(message: {
  readonly id?: string;
  readonly role: string;
  readonly text: string;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly context?:
    | Pick<
        OrchestrationMessageContext,
        "guest" | "clubHubInput" | "clubUntrustedTrigger" | "clubMemoryInput"
      >
    | undefined;
}): {
  readonly text: string;
  readonly attribution: "automation" | "agent" | "t3code" | "guest" | "hub_peer" | null;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
  /** Set when `attribution` is "guest". */
  readonly guestName?: string;
  readonly hubSender?: HubSender;
} {
  if (message.role !== "user") {
    return { text: message.text, attribution: null, scheduledTaskId: undefined };
  }
  const hubInput = message.context?.clubHubInput;
  if (hubInput) {
    return {
      text: hubInput.text,
      attribution: hubInput.isOwner ? null : "hub_peer",
      scheduledTaskId: undefined,
      hubSender: {
        name: hubInput.senderName,
        id: hubInput.senderId,
        kind: hubInput.senderKind,
        roomId: hubInput.roomId,
        ...(hubInput.senderAvatarUrl ? { avatarUrl: hubInput.senderAvatarUrl } : {}),
        ...(hubInput.seq === undefined ? {} : { seq: hubInput.seq }),
      },
    };
  }
  if (
    message.creationSource === "server" &&
    message.id?.startsWith("club-hub:") &&
    LEGACY_HUB_WRAPPER.test(message.text)
  ) {
    const matches = [...message.text.matchAll(LEGACY_HUB_CURRENT_MESSAGE)];
    if (matches.length === 1) {
      const [match] = matches;
      const isOwner =
        message.context?.clubUntrustedTrigger !== true &&
        message.context?.clubMemoryInput?.ownerScopeId !== undefined;
      return {
        text: message.text.slice(match!.index + match![0].length),
        attribution: isOwner ? null : "hub_peer",
        scheduledTaskId: undefined,
        hubSender: { name: match![1]! },
      };
    }
  }
  // The stored text names the guest for the agent; people see the guest's own words.
  const guest = message.context?.guest;
  if (guest !== undefined) {
    return {
      text: guest.text,
      attribution: "guest",
      scheduledTaskId: undefined,
      guestName: guest.name,
    };
  }
  if (message.scheduledTaskId !== undefined) {
    return {
      text: message.text,
      attribution: "automation",
      scheduledTaskId: message.scheduledTaskId,
    };
  }
  const legacyPrefix = LEGACY_AUTOMATION_PREFIX.exec(message.text);
  const legacyTaskId = legacyPrefix
    ? LEGACY_AUTOMATION_MESSAGE_ID.exec(message.id ?? "")?.[1]
    : undefined;
  if (legacyPrefix !== null && (legacyTaskId !== undefined || message.createdBy === "agent")) {
    return {
      text: message.text.slice(legacyPrefix[0].length),
      attribution: "automation",
      scheduledTaskId: legacyTaskId === undefined ? undefined : ScheduledTaskId.make(legacyTaskId),
    };
  }
  const strippedAgentPrefix =
    message.createdBy === "agent"
      ? message.text.replace(LEGACY_AGENT_SENDER_PREFIX, "")
      : displaySecretAttachments(message.text);
  return {
    // The agent needs words to start a turn; people sent only the attachments.
    text: isAttachmentOnlyBootstrapPrompt(strippedAgentPrefix) ? "" : strippedAgentPrefix,
    attribution:
      message.createdBy !== "agent"
        ? null
        : message.creationSource === "server"
          ? "t3code"
          : "agent",
    scheduledTaskId: undefined,
  };
}

type GroupableUserMessage = Parameters<typeof resolveUserMessagePresentation>[0] & {
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
};

export function resolveUserMessageGrouping(
  message: GroupableUserMessage | undefined,
  previous: GroupableUserMessage | undefined,
  next: GroupableUserMessage | undefined,
) {
  const isOwnMessage = (value: GroupableUserMessage | undefined) =>
    value?.role === "user" && resolveUserMessagePresentation(value).attribution === null;
  const isSteer = (value: GroupableUserMessage | undefined) =>
    value?.inputIntent === "steer" || value?.inputIntent === "promoted_queued_to_steer";
  const groupedWithPrevious = isOwnMessage(message) && isOwnMessage(previous);
  return {
    groupedWithPrevious,
    groupedWithNext: isOwnMessage(message) && isOwnMessage(next),
    continuesSteer: groupedWithPrevious && isSteer(message) && isSteer(previous),
  };
}
