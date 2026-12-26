import {
  type ClubAgent,
  type CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

export const matchesClubDirectMessage = (
  thread: Pick<OrchestrationV2ThreadShell, "club" | "deletedAt" | "linkOrigin">,
  agentId: string,
) =>
  thread.club?.kind === "dm" &&
  thread.club.agentId === agentId &&
  thread.deletedAt === null &&
  thread.linkOrigin === undefined;

export const resolveClubAgentModelSelection = (
  configuredSelection: ModelSelection,
  dmSelection: ModelSelection | null | undefined,
): ModelSelection =>
  dmSelection?.instanceId === configuredSelection.instanceId ? dmSelection : configuredSelection;

export const clubParticipantThreadId = (threadId: ThreadId, agentId: string) =>
  ThreadId.make(`club-participant:${encodeURIComponent(threadId)}:${encodeURIComponent(agentId)}`);

export const clubReplyInputId = (messageId: MessageId, agentId: string) =>
  MessageId.make(`club-reply:${encodeURIComponent(messageId)}:${encodeURIComponent(agentId)}`);

const replyPrefixes = ["[[club-ask:", "[[club-to:"] as const;
const trimClubTarget = (target: string) =>
  target
    .trim()
    .replace(/^[@＠]/u, "")
    .trim();
const normalizeClubName = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function resolveClubAgent(
  agents: Readonly<Record<string, ClubAgent>>,
  selfId: string,
  target: string,
) {
  const key = trimClubTarget(target);
  const name = normalizeClubName(key);
  if (!name) return undefined;
  const matches = Object.hasOwn(agents, key)
    ? [key]
    : Object.keys(agents).filter((id) => normalizeClubName(agents[id]!.name) === name);
  const [id] = matches;
  if (matches.length !== 1 || id === undefined || id === selfId) return undefined;
  return { id, agent: agents[id]! };
}

export function resolveClubCompanion(
  agents: Readonly<Record<string, ClubAgent>>,
  selfId: string,
  target: string,
) {
  const match = resolveClubAgent(agents, selfId, target);
  if (!match) return undefined;
  const { id, agent } = match;
  const modelSelection = agent.modelSelection;
  return modelSelection ? { id, modelSelection } : undefined;
}

export function readClubReply(text: string, streaming: boolean) {
  const reply = text.trimStart();
  if (streaming && replyPrefixes.some((prefix) => prefix.startsWith(reply)))
    return { text: "", recipients: [], requiresReply: false };
  const prefix = replyPrefixes.find((candidate) => reply.startsWith(candidate));
  if (!prefix) return { text, recipients: undefined, requiresReply: false };
  const end = reply.indexOf("\n");
  if (end === -1) return { text: streaming ? "" : text, recipients: [], requiresReply: false };
  const header = reply.slice(prefix.length, end).trimEnd();
  if (!header.endsWith("]]")) return { text, recipients: [], requiresReply: false };
  const recipients = [
    ...new Set(
      header
        .slice(0, -2)
        .split(",")
        .map(trimClubTarget)
        .filter((target) => /^[^[\]\p{Cc}\p{Zl}\p{Zp}]{1,128}$/u.test(target)),
    ),
  ];
  if (recipients.length === 0) return { text, recipients, requiresReply: false };
  return { text: reply.slice(end + 1), recipients, requiresReply: prefix === "[[club-ask:" };
}

export const CLUB_AGENT_MESSAGE_TOOL = "club_message_agent";
/** 由本机 MCP 工具或持久投递提供，普通消息命令不能附带这项授权。 */
export const ClubAgentMessageInput = Context.Reference<
  | ({
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly agentId: string;
    } & (
      | {
          readonly action: "reply";
          readonly publicMessageId: MessageId;
          readonly requiresReply: boolean;
        }
      | {
          readonly action: "join";
          readonly runId: RunId;
          readonly authorize: import("effect/Effect").Effect<boolean>;
        }
      | {
          readonly action: "dispatch";
          readonly runId: RunId;
          readonly requiresReply: boolean;
        }
      | {
          readonly action: "publish";
          readonly runId: RunId;
        }
      | {
          readonly action: "send";
          readonly runId: RunId;
          readonly requiresReply: boolean;
          readonly note: string;
          readonly finish?: boolean;
        }
    ))
  | undefined
>("t3/club/ClubAgentMessageInput", { defaultValue: () => undefined });
