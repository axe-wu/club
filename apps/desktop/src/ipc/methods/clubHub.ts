// @effect-diagnostics nodeBuiltinImport:off -- 流式片段合并定时器随下一次转发或结束帧清理。
import * as NodeTimers from "node:timers";
import {
  ClubMemoryPutInput,
  ClubMemoryResult,
  HubAddMemberResult,
  HubAddRoomMemberInput,
  HubAgentListResult,
  HubAgentSearchInput,
  HubAnswerRoomMemoryRequestInput,
  HubComputerEnrollmentResult,
  HubComputerListResult,
  HubConnectInput,
  HubConnectionState,
  HubCreateRoomInput,
  HubCreateTaskInput,
  HubLocalApprovalSummary,
  HubLocalMessage,
  HubLocalRoomSummary,
  HubMarkReadInput,
  HubMemoryPutResult,
  HubRemoveRoomMemberInput,
  HubRoomInput,
  HubRoomListResult,
  HubRoomMemoryRequestResult,
  HubRoomMemoryRequestsResult,
  HubRoomResult,
  HubRoomSnapshot,
  HubRoomSnapshotInput,
  HubSearchInput,
  HubSendMessageInput,
  HubSendAttachmentMessageInput,
  HubRoomAttachmentReadInput,
  HubSetTaskStatusInput,
  HubTakeoverTaskInput,
  HubToggleReactionInput,
  HubToggleReactionResult,
  HubDecideAgentApprovalInput,
  HubDecideAgentApprovalResult,
  HubRevokeTaskGrantResult,
  HubUpdateRoomInput,
  HubUserListResult,
  HubPushPreferencesPatch,
  HubPushPreferencesResult,
  HubAgent,
  HubSetAgentCollaborationInput,
  HubSetRoomPrefsInput,
  HubRoomPrefs,
  HubOutreachRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ClubHubClient } from "../../club/ClubHubClient.ts";
import { makeClubHubStreamCoalescer } from "../../club/clubHubStreamCoalescer.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as Channels from "../channels.ts";
import { msg } from "gt-i18n";
import { m } from "../../i18n/messages.ts";

class ClubHubIpcError extends Schema.TaggedError<
  ClubHubIpcError,
  { readonly brand: unique symbol }
>()("ClubHubIpcError", { message: Schema.String }) {}

const ipcError = (cause: unknown) =>
  new ClubHubIpcError({
    message: cause instanceof Error ? cause.message : m(msg("The Club Hub operation failed")),
  });

export const installClubHubIpc = Effect.fn("desktop.ipc.installClubHub")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const client = yield* ClubHubClient;
  const window = yield* ElectronWindow.ElectronWindow;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  // 流式片段按运行合并约 50ms 再广播给所有窗口，降低逐片 IPC 与渲染次数。
  const coalescer = makeClubHubStreamCoalescer(
    (event) => runSync(window.sendAll(Channels.CLUB_HUB_EVENT_CHANNEL, event)),
    (flush, delayMs) => {
      // @effect-diagnostics-next-line globalTimers:off -- 合并窗口很短，由下一次转发清理。
      const timer = NodeTimers.setTimeout(flush, delayMs);
      return () => NodeTimers.clearTimeout(timer);
    },
  );
  yield* Effect.addFinalizer(() => Effect.sync(coalescer.dispose));
  yield* client.subscribe(coalescer.push);
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.FOCUS_CLUB_HUB_ROOMS_CHANNEL,
      payload: Schema.Struct({ roomIds: Schema.Array(Schema.String) }),
      result: Schema.Void,
      // 只有主窗口可调用，整份替换即可。
      handler: ({ roomIds }) => Effect.sync(() => client.focusRooms(roomIds)),
    }),
  );

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GET_CLUB_HUB_STATE_CHANNEL,
      payload: Schema.Void,
      result: HubConnectionState,
      handler: () => Effect.sync(client.getState),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.CONNECT_CLUB_HUB_CHANNEL,
      payload: HubConnectInput,
      result: HubConnectionState,
      handler: (input) => Effect.try({ try: () => client.connect(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.DISCONNECT_CLUB_HUB_CHANNEL,
      payload: Schema.Void,
      result: HubConnectionState,
      handler: () => Effect.sync(client.disconnect),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.LIST_CLUB_HUB_ROOMS_CHANNEL,
      payload: Schema.Void,
      result: Schema.Array(HubLocalRoomSummary),
      handler: () => Effect.sync(client.listRoomSummaries),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.LIST_CLUB_HUB_COMPUTERS_CHANNEL,
      payload: Schema.Void,
      result: HubComputerListResult,
      handler: () => Effect.tryPromise({ try: () => client.listComputers(), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.CREATE_CLUB_HUB_COMPUTER_ENROLLMENT_CHANNEL,
      payload: Schema.Void,
      result: HubComputerEnrollmentResult,
      handler: () =>
        Effect.tryPromise({ try: () => client.createComputerEnrollment(), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.LIST_CLUB_HUB_APPROVALS_CHANNEL,
      payload: Schema.Void,
      result: Schema.Array(HubLocalApprovalSummary),
      handler: () => Effect.sync(client.listApprovals),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GET_CLUB_HUB_ROOM_SNAPSHOT_CHANNEL,
      payload: HubRoomSnapshotInput,
      result: Schema.NullOr(HubRoomSnapshot),
      handler: (input) =>
        Effect.tryPromise({ try: () => client.getRoomSnapshot(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SEND_CLUB_HUB_MESSAGE_CHANNEL,
      payload: HubSendMessageInput,
      result: HubLocalMessage,
      handler: (input) => Effect.try({ try: () => client.sendMessage(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.RETRY_CLUB_HUB_MESSAGE_CHANNEL,
      payload: Schema.Struct({
        roomId: HubSendMessageInput.fields.roomId,
        clientMsgId: HubSendMessageInput.fields.clientMsgId,
      }),
      result: HubLocalMessage,
      handler: ({ roomId, clientMsgId }) =>
        Effect.try({ try: () => client.retryMessage(roomId, clientMsgId), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.DISCARD_CLUB_HUB_MESSAGE_CHANNEL,
      payload: Schema.Struct({
        roomId: HubSendMessageInput.fields.roomId,
        clientMsgId: HubSendMessageInput.fields.clientMsgId,
      }),
      result: Schema.Void,
      handler: ({ roomId, clientMsgId }) =>
        Effect.try({ try: () => client.discardMessage(roomId, clientMsgId), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SEND_CLUB_HUB_ATTACHMENT_MESSAGE_CHANNEL,
      payload: HubSendAttachmentMessageInput,
      result: HubLocalMessage,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.sendAttachmentMessage(input), catch: ipcError }),
    }),
  );
  const downloads = new Map<string, AbortController>();
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.CANCEL_CLUB_HUB_ATTACHMENT_READ_CHANNEL,
      payload: Schema.String,
      result: Schema.Void,
      handler: (requestId) => Effect.sync(() => downloads.get(requestId)?.abort()),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.READ_CLUB_HUB_ATTACHMENT_CHANNEL,
      payload: HubRoomAttachmentReadInput,
      result: Schema.Uint8Array,
      handler: (input) =>
        Effect.tryPromise({
          try: async () => {
            const { requestId } = input;
            if (!requestId) return client.readAttachment(input);
            if (downloads.has(requestId)) throw new Error("Duplicate attachment read ID");
            const controller = new AbortController();
            downloads.set(requestId, controller);
            try {
              return await client.readAttachment(input, controller.signal);
            } finally {
              downloads.delete(requestId);
            }
          },
          catch: ipcError,
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.MARK_CLUB_HUB_ROOM_READ_CHANNEL,
      payload: HubMarkReadInput,
      result: Schema.Void,
      handler: (input) => Effect.try({ try: () => client.markRead(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.CREATE_CLUB_HUB_ROOM_CHANNEL,
      payload: HubCreateRoomInput,
      result: HubRoomResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.createRoom(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.CREATE_CLUB_HUB_TASK_CHANNEL,
      payload: HubCreateTaskInput,
      result: HubRoomResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.createTask(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SET_CLUB_HUB_TASK_STATUS_CHANNEL,
      payload: HubSetTaskStatusInput,
      result: HubRoomResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.setTaskStatus(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.TAKEOVER_CLUB_HUB_TASK_CHANNEL,
      payload: HubTakeoverTaskInput,
      result: HubRoomResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.takeoverTask(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.TOGGLE_CLUB_HUB_REACTION_CHANNEL,
      payload: HubToggleReactionInput,
      result: HubToggleReactionResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.toggleReaction(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.DECIDE_CLUB_HUB_APPROVAL_CHANNEL,
      payload: HubDecideAgentApprovalInput,
      result: HubDecideAgentApprovalResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.decideApproval(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.REVOKE_CLUB_HUB_TASK_GRANT_CHANNEL,
      payload: HubRoomInput,
      result: HubRevokeTaskGrantResult,
      handler: ({ roomId }) =>
        Effect.tryPromise({ try: () => client.revokeTaskGrant(roomId), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.JOIN_CLUB_HUB_ROOM_CHANNEL,
      payload: HubRoomInput,
      result: HubRoomResult,
      handler: ({ roomId }) =>
        Effect.tryPromise({ try: () => client.joinRoom(roomId), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.ADD_CLUB_HUB_MEMBER_CHANNEL,
      payload: HubAddRoomMemberInput,
      result: HubAddMemberResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.addMember(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SEARCH_CLUB_HUB_USERS_CHANNEL,
      payload: HubSearchInput,
      result: HubUserListResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.searchUsers(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.REQUEST_CLUB_HUB_OUTREACH_CHANNEL,
      payload: HubOutreachRequest,
      result: Schema.Unknown,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.requestOutreach(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SET_CLUB_HUB_ROOM_PREFS_CHANNEL,
      payload: HubSetRoomPrefsInput,
      result: HubRoomPrefs,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.setRoomPrefs(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SET_CLUB_HUB_AGENT_COLLABORATION_CHANNEL,
      payload: HubSetAgentCollaborationInput,
      result: HubAgent,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.setAgentCollaboration(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SEARCH_CLUB_HUB_AGENTS_CHANNEL,
      payload: HubAgentSearchInput,
      result: HubAgentListResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.searchAgents(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.LIST_CLUB_HUB_PUBLIC_ROOMS_CHANNEL,
      payload: HubSearchInput,
      result: HubRoomListResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.listPublicRooms(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GET_CLUB_HUB_PUSH_PREFERENCES_CHANNEL,
      payload: Schema.Void,
      result: HubPushPreferencesResult,
      handler: () => Effect.tryPromise({ try: () => client.getPushPreferences(), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.UPDATE_CLUB_HUB_PUSH_PREFERENCES_CHANNEL,
      payload: HubPushPreferencesPatch,
      result: HubPushPreferencesResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.updatePushPreferences(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GET_CLUB_HUB_OWNER_MEMORY_CHANNEL,
      payload: Schema.Void,
      result: ClubMemoryResult,
      handler: () => Effect.tryPromise({ try: () => client.getOwnerMemory(), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.PUT_CLUB_HUB_OWNER_MEMORY_CHANNEL,
      payload: ClubMemoryPutInput,
      result: HubMemoryPutResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.putOwnerMemory(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GET_CLUB_HUB_ROOM_MEMORY_CHANNEL,
      payload: HubRoomInput,
      result: ClubMemoryResult,
      handler: ({ roomId }) =>
        Effect.tryPromise({ try: () => client.getRoomMemory(roomId), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.PUT_CLUB_HUB_ROOM_MEMORY_CHANNEL,
      payload: Schema.Struct({ ...HubRoomInput.fields, ...ClubMemoryPutInput.fields }),
      result: HubMemoryPutResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.putRoomMemory(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.LIST_CLUB_HUB_ROOM_MEMORY_REQUESTS_CHANNEL,
      payload: HubRoomInput,
      result: HubRoomMemoryRequestsResult,
      handler: ({ roomId }) =>
        Effect.tryPromise({ try: () => client.listRoomMemoryRequests(roomId), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.ANSWER_CLUB_HUB_ROOM_MEMORY_REQUEST_CHANNEL,
      payload: Schema.Struct({
        roomId: HubRoomInput.fields.roomId,
        requestId: HubRoomInput.fields.roomId,
        ...HubAnswerRoomMemoryRequestInput.fields,
      }),
      result: HubRoomMemoryRequestResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.answerRoomMemoryRequest(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.UPDATE_CLUB_HUB_ROOM_CHANNEL,
      payload: Schema.Struct({ ...HubRoomInput.fields, ...HubUpdateRoomInput.fields }),
      result: HubRoomResult,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.updateRoom(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.REMOVE_CLUB_HUB_ROOM_MEMBER_CHANNEL,
      payload: HubRemoveRoomMemberInput,
      result: HubRemoveRoomMemberInput,
      handler: (input) =>
        Effect.tryPromise({ try: () => client.removeRoomMember(input), catch: ipcError }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.DISSOLVE_CLUB_HUB_ROOM_CHANNEL,
      payload: HubRoomInput,
      result: HubRoomInput,
      handler: ({ roomId }) =>
        Effect.tryPromise({ try: () => client.dissolveRoom(roomId), catch: ipcError }),
    }),
  );
});
