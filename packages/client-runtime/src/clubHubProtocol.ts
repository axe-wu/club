import {
  ClubMemoryResult,
  HubAddMemberResult,
  HubAddMembersResult,
  HubAgent,
  type HubAgentSearchInput,
  HubAgentListResult,
  HubDecideAgentApprovalResult,
  type HubMemoryPutResult,
  HubMemoryVersionConflictResult,
  HubPushPreferencesResult,
  HubRemoveRoomMemberInput,
  HubRevokeTaskGrantResult,
  HubRoomDirectoryResult,
  HubRoomInput,
  HubRoomListResult,
  HubRoomMemoryRequestResult,
  HubRoomMemoryRequestsResult,
  HubRoomMessagesResult,
  HubRoomPrefs,
  HubRoomResult,
  type HubSearchInput,
  HubSendMessageResult,
  HubServerFrame,
  HubToggleReactionResult,
  HubUser,
  HubUserListResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** Pre-compiled Hub response & frame decoders shared across Desktop, Web, and Mobile. */
export const clubHubDecoders = {
  serverFrame: Schema.decodeUnknownSync(Schema.fromJsonString(HubServerFrame)),
  sendMessageResult: Schema.decodeUnknownSync(HubSendMessageResult),
  user: Schema.decodeUnknownSync(HubUser),
  userList: Schema.decodeUnknownSync(HubUserListResult),
  agentList: Schema.decodeUnknownSync(HubAgentListResult),
  agent: Schema.decodeUnknownSync(HubAgent),
  roomPrefs: Schema.decodeUnknownSync(HubRoomPrefs),
  roomList: Schema.decodeUnknownSync(HubRoomListResult),
  roomResult: Schema.decodeUnknownSync(HubRoomResult),
  roomDirectory: Schema.decodeUnknownSync(HubRoomDirectoryResult),
  roomMessages: Schema.decodeUnknownSync(HubRoomMessagesResult),
  addMember: Schema.decodeUnknownSync(HubAddMemberResult),
  addMembers: Schema.decodeUnknownSync(HubAddMembersResult),
  toggleReaction: Schema.decodeUnknownSync(HubToggleReactionResult),
  decideApproval: Schema.decodeUnknownSync(HubDecideAgentApprovalResult),
  revokeTaskGrant: Schema.decodeUnknownSync(HubRevokeTaskGrantResult),
  pushPreferences: Schema.decodeUnknownSync(HubPushPreferencesResult),
  memoryResult: Schema.decodeUnknownSync(ClubMemoryResult),
  memoryConflict: Schema.decodeUnknownSync(HubMemoryVersionConflictResult),
  roomMemoryRequests: Schema.decodeUnknownSync(HubRoomMemoryRequestsResult),
  roomMemoryRequest: Schema.decodeUnknownSync(HubRoomMemoryRequestResult),
  removeRoomMember: Schema.decodeUnknownSync(HubRemoveRoomMemberInput),
  roomInput: Schema.decodeUnknownSync(HubRoomInput),
} as const;

export function decodeClubMemoryPutPayload(status: number, payload: unknown): HubMemoryPutResult {
  return status === 409
    ? clubHubDecoders.memoryConflict(payload)
    : clubHubDecoders.memoryResult(payload);
}

function buildClubHubQuery(
  path: string,
  params: Record<string, string | number | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${path}?${qs}` : path;
}

export function buildClubHubSearchQuery(
  path: string,
  { q, limit, owner }: HubAgentSearchInput,
  extra?: { readonly view?: "joined" | "public" | undefined; readonly kind?: "group" | undefined },
): string {
  return buildClubHubQuery(path, {
    q,
    limit,
    owner: owner === "me" ? owner : undefined,
    view: extra?.view,
    kind: extra?.kind,
  });
}

/** Canonical relative Hub API paths shared across Desktop, Web, and Mobile. */
export const clubHubPaths = {
  rooms: "rooms",
  ownerMemory: "owner-memory",
  pushPreferences: "push/preferences",
  room: (roomId: string) => `rooms/${roomId}`,
  roomJoin: (roomId: string) => `rooms/${roomId}/join`,
  roomStatus: (roomId: string) => `rooms/${roomId}/status`,
  roomTakeover: (roomId: string) => `rooms/${roomId}/takeover`,
  roomReactions: (roomId: string) => `rooms/${roomId}/reactions`,
  roomApproval: (roomId: string, approvalId: string) => `rooms/${roomId}/approvals/${approvalId}`,
  roomGrantRevoke: (roomId: string) => `rooms/${roomId}/grant/revoke`,
  roomMembers: (roomId: string) => `rooms/${roomId}/members`,
  roomMembersBatch: (roomId: string) => `rooms/${roomId}/members/batch`,
  roomMember: (roomId: string, actorKind: "user" | "agent", actorId: string) =>
    `rooms/${roomId}/members/${actorKind}/${actorId}`,
  roomPrefs: (roomId: string) => `rooms/${roomId}/prefs`,
  roomMessages: (roomId: string, params?: { readonly before?: number; readonly limit?: number }) =>
    params ? buildClubHubQuery(`rooms/${roomId}/messages`, params) : `rooms/${roomId}/messages`,
  roomAttachmentMessages: (roomId: string) => `rooms/${roomId}/attachment-messages`,
  roomAttachment: (roomId: string, attachmentId: string, variant?: "thumbnail") =>
    buildClubHubQuery(`rooms/${roomId}/attachments/${attachmentId}`, { variant }),
  roomMemory: (roomId: string) => `rooms/${roomId}/memory`,
  roomMemoryRequests: (roomId: string) => `rooms/${roomId}/memory-requests`,
  roomMemoryRequest: (roomId: string, requestId: string) =>
    `rooms/${roomId}/memory-requests/${requestId}`,
  agentCollaboration: (agentId: string) => `agents/${agentId}/collaboration`,
  usersSearch: (input: HubSearchInput) => buildClubHubSearchQuery("users", input),
  agentsSearch: (input: HubAgentSearchInput) => buildClubHubSearchQuery("agents", input),
  publicRooms: (input: HubSearchInput) =>
    buildClubHubSearchQuery("rooms", input, { view: "public" }),
} as const;
