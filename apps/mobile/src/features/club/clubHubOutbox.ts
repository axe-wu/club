import type { HubLocalMessage, HubSendMessageInput } from "@t3tools/contracts";

import { writeFileAtomically } from "../../lib/atomic-file";

const CLUB_HUB_OUTBOX_DIRECTORY = "club-hub-outbox";

export type HubOutboxDeliveryPhase =
  | "queued"
  | "preparing"
  | "in_flight"
  | "canceling"
  | "retrying";

export interface HubOutboxEntry {
  readonly hubUrl: string;
  readonly userId: string;
  readonly roomId: string;
  readonly clientMsgId: string;
  readonly msgType: HubSendMessageInput["msgType"];
  readonly body: HubSendMessageInput["body"];
  readonly replyToSeq: number | null;
  readonly mentions: HubLocalMessage["mentions"];
  readonly createdAt: string;
  /** 仅在磁盘持久化确认写入后置为 true，避免写入前重连绕过保护。 */
  readonly everSent: boolean;
  /** 超时核对仍未确认时置为 true：保留磁盘记录不丢消息，暂停自动发送并等待用户手动重试或删除。 */
  readonly needsManualRetry?: boolean;
  readonly lastError?: string;
}

export interface HubOutboxRuntimeMeta {
  readonly phase: HubOutboxDeliveryPhase;
  readonly everSent: boolean;
  readonly sentAtMs: number | null;
}

export interface ClubHubOutboxStorage {
  readonly load: (scope: {
    readonly hubUrl: string;
    readonly userId: string;
  }) => Promise<ReadonlyArray<HubOutboxEntry>>;
  readonly write: (entry: HubOutboxEntry) => Promise<void>;
  readonly remove: (scope: {
    readonly hubUrl: string;
    readonly userId: string;
    readonly clientMsgId: string;
  }) => Promise<void>;
}

function accountNamespace(hubUrl: string, userId: string): string {
  return encodeURIComponent(`${hubUrl.replace(/\/+$/, "")}::${userId}`);
}

function entryFileName(clientMsgId: string): string {
  return `${encodeURIComponent(clientMsgId)}.json`;
}

async function getAccountDirectory(hubUrl: string, userId: string) {
  const { Directory, Paths } = await import("expo-file-system");
  const directory = new Directory(
    Paths.document,
    CLUB_HUB_OUTBOX_DIRECTORY,
    accountNamespace(hubUrl, userId),
  );
  directory.create({ idempotent: true, intermediates: true });
  return directory;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeEntry(raw: unknown): HubOutboxEntry | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.hubUrl !== "string" ||
    typeof raw.userId !== "string" ||
    typeof raw.roomId !== "string" ||
    typeof raw.clientMsgId !== "string" ||
    typeof raw.msgType !== "string" ||
    typeof raw.createdAt !== "string"
  ) {
    return null;
  }
  const replyToSeq =
    raw.replyToSeq === null || typeof raw.replyToSeq === "number" ? raw.replyToSeq : null;
  const mentions = Array.isArray(raw.mentions) ? (raw.mentions as HubLocalMessage["mentions"]) : [];
  return {
    hubUrl: raw.hubUrl,
    userId: raw.userId,
    roomId: raw.roomId,
    clientMsgId: raw.clientMsgId,
    msgType: raw.msgType as HubSendMessageInput["msgType"],
    body: raw.body as HubSendMessageInput["body"],
    replyToSeq,
    mentions,
    createdAt: raw.createdAt,
    everSent: raw.everSent === true,
    ...(raw.needsManualRetry === true ? { needsManualRetry: true } : {}),
    ...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
  };
}

export const expoClubHubOutboxStorage: ClubHubOutboxStorage = {
  load: async ({ hubUrl, userId }) => {
    try {
      const { File } = await import("expo-file-system");
      const directory = await getAccountDirectory(hubUrl, userId);
      const loaded: HubOutboxEntry[] = [];
      for (const item of directory.list()) {
        if (!(item instanceof File) || !item.name.endsWith(".json")) continue;
        try {
          const parsed = decodeEntry(JSON.parse(await item.text()) as unknown);
          if (parsed && parsed.hubUrl === hubUrl && parsed.userId === userId) {
            loaded.push(parsed);
          }
        } catch {
          // 跳过损坏文件，避免阻断整个发件箱恢复。
        }
      }
      loaded.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      return loaded;
    } catch {
      return [];
    }
  },
  write: async (entry) => {
    const { File } = await import("expo-file-system");
    const directory = await getAccountDirectory(entry.hubUrl, entry.userId);
    const file = new File(directory, entryFileName(entry.clientMsgId));
    await writeFileAtomically(file, JSON.stringify(entry));
  },
  remove: async ({ hubUrl, userId, clientMsgId }) => {
    const { File } = await import("expo-file-system");
    const directory = await getAccountDirectory(hubUrl, userId);
    const file = new File(directory, entryFileName(clientMsgId));
    if (file.exists) {
      file.delete();
    }
  },
};

export function optimisticMessageFromOutboxEntry(entry: HubOutboxEntry): HubLocalMessage {
  return {
    id: `local:${entry.clientMsgId}`,
    roomId: entry.roomId,
    seq: null,
    clientMsgId: entry.clientMsgId,
    senderKind: "user",
    senderId: entry.userId,
    msgType: entry.msgType,
    body: entry.body,
    replyToSeq: entry.replyToSeq,
    mentions: [...entry.mentions],
    createdAt: entry.createdAt,
    state: entry.needsManualRetry ? "failed" : "pending",
    ...(entry.needsManualRetry && entry.lastError ? { error: entry.lastError } : {}),
  };
}
