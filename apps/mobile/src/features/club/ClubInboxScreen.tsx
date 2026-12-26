import { searchClubInbox } from "@t3tools/client-runtime/club-inbox-search";
import { clubMemberDirectoryScope } from "@t3tools/client-runtime/club-member-directory";
import {
  isActiveLocalGroupClub,
  resolveLocalGroupAvatarMembers,
} from "@t3tools/client-runtime/club-local-group";
import {
  collectClubLocalRuntimePendingApprovals,
  hubRoomDisplayName,
} from "@t3tools/client-runtime/club-hub-tasks";
import {
  clubAgentDmOwnerLabel,
  clubCustodyRemainingLabel,
  resolveClubHubDmPeer,
} from "@t3tools/client-runtime/club-hub-outreach";
import { LegendList } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type ClubAgent,
  type EnvironmentId,
  type HubLocalRoomSummary,
} from "@t3tools/contracts";
import { formatClubThreadMessagePreview } from "@t3tools/shared/clubMessagePreview";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";
import { memo, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, View, type ScrollViewProps } from "react-native";
import { usePaneRole } from "../../components/ui/Pane";
import { ClubNativeText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { SearchField, searchFieldHeight } from "../../components/ui/SearchField";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { steadyNavigationThreadShellsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { isWorkspaceCatalogPending } from "../../state/workspaceModel";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "../home/home-route-visibility";
import { ThreadUndoNotice } from "../home/ThreadUndoNotice";
import { useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { useThreadListActions } from "../home/useThreadListActions";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { formatClubDisplayTime } from "../threads/messageTimestamp";
import {
  ClubAddAgentModal,
  ClubAddGroupModal,
  ClubDirectMessageModal,
  ClubPublicRoomResults,
} from "./ClubConversationModals";
import { useOwnedClubRuntimeFilter } from "./useOwnedClubRuntimeFilter";
import { useClubEnvironmentUpdateOverview } from "./clubDesktopUpdates";
import { ClubCompactTabHeader } from "./ClubCompactTabHeader";
import { useClubGlobalConnectionLabel } from "./clubConnectionStatus";
import { clubCompactTabHeaderOptions } from "./clubHeader";
import {
  clubHubOutreaches,
  markClubHubRoomRead,
  setClubHubRoomPrefs,
  useClubHubAllApprovals,
  useClubHubCustody,
  useClubHubRoomIndicators,
  useClubHubRooms,
} from "./clubHubClient";
import {
  hideClubHubRoom,
  isClubHubRoomHidden,
  toggleClubHubRoomPinned,
  useClubHubInboxPrefs,
} from "./clubHubInboxPrefs";
import { type ClubGroupAvatarMember } from "./ClubGroupAvatar";
import { ClubInboxRow } from "./ClubInboxRow";
import {
  ClubInboxSwipeable,
  useClubSwipeableGroup,
  type ClubInboxSwipeAction,
  type ClubSwipeableController,
} from "./ClubInboxSwipeable";
import { isClubThreadApprovalPending } from "./clubNotificationBadge";
import { connectClubComputerPairingUrl, readClubSavedEnvironments } from "./clubAccountAutoConnect";
import { presentClubAuthOutcome } from "./clubAccountAlert";
import { useClubAccountAuth } from "./clubAccountAuth";
import { stripClubMarkdownPreview } from "./clubTaskPresentation";
import { clubMobileRadius, clubMobileSpacing, useClubMobilePalette } from "./clubTheme";

const titleOrder = new Intl.Collator("zh-CN");
const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_SERVER_MATCHES: ReadonlyMap<string, never> = new Map<string, never>();
const skeletonWidths = [
  [0.42, 0.78],
  [0.28, 0.62],
  [0.5, 0.7],
  [0.34, 0.84],
  [0.46, 0.56],
  [0.3, 0.74],
] as const;

type ClubInboxEntry =
  | {
      readonly kind: "draft-agent";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly agentId: string;
      readonly agent: ClubAgent;
      readonly sortTime: string;
      readonly pinned: boolean;
      readonly title: string;
    }
  | {
      readonly kind: "dm";
      readonly key: string;
      readonly thread: EnvironmentThreadShell;
      readonly sortTime: string;
      readonly pinned: boolean;
      readonly title: string;
      readonly preview: string;
    }
  | {
      readonly kind: "local-group";
      readonly key: string;
      readonly thread: EnvironmentThreadShell;
      readonly sortTime: string;
      readonly pinned: boolean;
      readonly title: string;
      readonly preview: string;
      readonly groupMembers: readonly ClubGroupAvatarMember[];
    }
  | {
      readonly kind: "hub-room";
      readonly key: string;
      readonly room: HubLocalRoomSummary;
      readonly sortTime: string;
      readonly pinned: boolean;
      readonly title: string;
      readonly preview: string;
      readonly peerAvatarId: string;
      readonly peerAvatarUrl: string | null;
      /** 外派私聊：同事看到「某某的代理」。 */
      readonly agentOwnerLabel?: string;
    };

function lastMessageTime(thread: EnvironmentThreadShell) {
  const message = thread.source.latestVisibleMessage;
  return message ? DateTime.formatIso(message.createdAt ?? message.updatedAt) : thread.createdAt;
}

function compareInboxEntries(left: ClubInboxEntry, right: ClubInboxEntry) {
  if (left.kind === "draft-agent" && right.kind !== "draft-agent") return -1;
  if (right.kind === "draft-agent" && left.kind !== "draft-agent") return 1;
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  if (left.kind === "dm" && right.kind === "dm") {
    const byPin = (right.thread.pinnedAt ?? "").localeCompare(left.thread.pinnedAt ?? "");
    if (byPin !== 0) return byPin;
  }
  const byTime = right.sortTime.localeCompare(left.sortTime);
  if (byTime !== 0) return byTime;
  return titleOrder.compare(left.title, right.title);
}

function ClubInboxScrollView(props: ScrollViewProps) {
  const { canvas } = useClubMobilePalette();
  return <NativeScrollView {...props} style={[props.style, { backgroundColor: canvas }]} />;
}

function renderClubInboxScrollView(props: ScrollViewProps) {
  return <ClubInboxScrollView {...props} />;
}

export function ClubInboxScreen() {
  const gt = useGT();
  const resolveText = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const palette = useClubMobilePalette();
  const visible = useHomeRouteVisible();
  const threadShells = useAtomValueWhileVisible(steadyNavigationThreadShellsAtom, visible);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const hubRooms = useClubHubRooms();
  const hubRoomIndicators = useClubHubRoomIndicators();
  const hubAllApprovals = useClubHubAllApprovals();
  const { environments, state } = useWorkspaceState();
  const updateOverview = useClubEnvironmentUpdateOverview();
  const writableEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const settingsWritableEnvironments = useEnvironmentsWithScope(
    environments,
    AuthSettingsWriteScope,
  );
  const retryEnvironment = useRetryEnvironment();
  const clubAccount = useClubAccountAuth();
  const currentUserId = clubAccount.session?.user.id ?? null;
  const directoryScope = clubMemberDirectoryScope(clubAccount.session?.hubUrl, currentUserId);
  const { pinThread, unpinThread } = useThreadListActions();
  const visit = useAtomCommand(threadEnvironment.visit);
  const deleteThreadCommand = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const nowMs = useNowMinuteMs();
  const custody = useClubHubCustody();
  const custodyActive = custody?.active === true;
  const custodyRemaining =
    custodyActive && custody
      ? clubCustodyRemainingLabel(custody.expiresAt, nowMs, resolveText)
      : null;
  const openCustodyDialog = () => {
    if (!custody || !custodyActive) return;
    Dialog.alert(
      gt("{agent} on duty · {remaining}", {
        agent: custody.agentName,
        remaining: custodyRemaining ?? "",
      }),
      custody.greeting,
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("End custody"),
          style: "destructive",
          onPress: () => {
            void clubHubOutreaches.custodyStop().catch((error: unknown) => {
              Dialog.alert(
                gt("Couldn't stop custody"),
                error instanceof Error ? error.message : gt("Please try again later"),
              );
            });
          },
        },
      ],
    );
  };

  const { pinnedHubRoomIds, hiddenHubRoomSeqs } = useClubHubInboxPrefs();

  const enabledEnvironmentIds = useMemo(
    () =>
      new Set(environments.filter((entry) => entry.isEnabled).map((entry) => entry.environmentId)),
    [environments],
  );
  const connectedEnvironmentIds = useMemo(
    () =>
      new Set(
        environments
          .filter((entry) => entry.connectionState === "connected")
          .map((entry) => entry.environmentId),
      ),
    [environments],
  );

  const pendingDirectAgentApprovalIds = useMemo(() => {
    const ids = new Set<string>();
    for (const approval of hubAllApprovals) {
      if (approval.status !== "pending") continue;
      if (currentUserId !== null && approval.ownerUserId !== currentUserId) continue;
      if (approval.outreach !== undefined || approval.kind === "direct_dm") {
        ids.add(approval.agentId);
      }
    }
    return ids;
  }, [hubAllApprovals, currentUserId]);

  const confirmDeleteDmThread = (thread: EnvironmentThreadShell, title: string) => {
    Dialog.confirm({
      title: gt("Delete chat “{title}”?", { title }),
      message: gt(
        "This removes the direct chat from your inbox. The Agent profile stays in your contacts.",
      ),
      confirmText: gt("Delete"),
      cancelText: gt("Cancel"),
      destructive: true,
      onConfirm: () => {
        void deleteThreadCommand({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        }).then((result) => {
          if (result._tag !== "Success") {
            Dialog.alert(gt("Delete failed"), gt("Couldn’t delete this chat. Try again later."));
          }
        });
      },
    });
  };

  const confirmDeleteDraftAgent = (environmentId: EnvironmentId, agentId: string, name: string) => {
    Dialog.confirm({
      title: gt("Delete draft “{name}”?", { name }),
      message: gt("This clears the unfinished Agent setup draft."),
      confirmText: gt("Delete"),
      cancelText: gt("Cancel"),
      destructive: true,
      onConfirm: () => {
        void updateSettings({
          environmentId,
          input: { patch: { clubAgents: { [agentId]: null } } },
        }).then((result) => {
          if (result._tag !== "Success") {
            Dialog.alert(
              gt("Delete failed"),
              gt("Couldn’t delete the Agent draft. Try again later."),
            );
          }
        });
      },
    });
  };

  const confirmHideHubRoom = (room: HubLocalRoomSummary, title: string) => {
    Dialog.confirm({
      title: gt("Remove “{title}” from the list?", { title }),
      message: gt(
        "This only removes it from the chat list. You stay in the group and nothing is deleted; it comes back when there’s a new message.",
      ),
      confirmText: gt("Remove"),
      cancelText: gt("Cancel"),
      destructive: true,
      onConfirm: () => {
        hideClubHubRoom(room.id, room.lastSeq);
        void setClubHubRoomPrefs({ roomId: room.id, hidden: true }).catch(() =>
          Dialog.alert(
            gt("Sync failed"),
            gt("Removed on this device, but other devices aren’t synced yet. Try again later."),
          ),
        );
      },
    });
  };

  const swipeableGroup = useClubSwipeableGroup({ visible });
  const openDraftAgent = (environmentId: EnvironmentId, agentId: string) => {
    if (swipeableGroup.consumeRowPressSuppression()) return;
    swipeableGroup.close();
    selectDetail({ name: "ClubAgentSetup", params: { environmentId, agentId } });
  };
  const openHubRoom = (roomId: string) => {
    if (swipeableGroup.consumeRowPressSuppression()) return;
    swipeableGroup.close();
    selectDetail({ name: "ClubHubRoom", params: { roomId } });
  };
  const openDmThread = (thread: EnvironmentThreadShell) => {
    if (swipeableGroup.consumeRowPressSuppression()) return;
    swipeableGroup.close();
    selectDetail({
      name: "Thread",
      params: { environmentId: thread.environmentId, threadId: thread.id },
    });
  };
  const toggleDmPinned = (thread: EnvironmentThreadShell) =>
    thread.pinnedAt ? unpinThread(thread) : pinThread(thread);
  const markDmRead = (thread: EnvironmentThreadShell) =>
    void visit({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, visitedAt: new Date().toISOString() },
    });

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [heldRows, setHeldRows] = useState<readonly ClubInboxEntry[] | null>(null);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [addGroupOpen, setAddGroupOpen] = useState(false);
  const [directMessageOpen, setDirectMessageOpen] = useState(false);

  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const pendingLocalRuntimeRoomIds = useMemo(
    () =>
      collectClubLocalRuntimePendingApprovals(threadShells, hubRooms, ownedRuntimeFilter)
        .pendingCountByRoomId,
    [hubRooms, ownedRuntimeFilter, threadShells],
  );

  const inbox = useMemo<readonly ClubInboxEntry[]>(() => {
    const trimmedQuery = query.trim();
    const toDmEntry = (thread: EnvironmentThreadShell, title: string): ClubInboxEntry => ({
      kind: "dm",
      key: `dm:${scopedThreadKey(thread.environmentId, thread.id)}`,
      thread,
      sortTime: lastMessageTime(thread),
      pinned: thread.pinnedAt !== null,
      title,
      preview: formatClubThreadMessagePreview(thread.source.latestVisibleMessage),
    });
    const toAgentEntry = (
      environmentId: EnvironmentId,
      agentId: string,
      agent: ClubAgent,
    ): ClubInboxEntry => ({
      kind: "draft-agent",
      key: `draft:${environmentId}:${agentId}`,
      environmentId,
      agentId,
      agent,
      sortTime: "",
      pinned: false,
      title: agent.name,
    });
    const toLocalGroupEntry = (
      thread: EnvironmentThreadShell,
      preview?: string,
    ): ClubInboxEntry => ({
      kind: "local-group",
      key: `local-group:${scopedThreadKey(thread.environmentId, thread.id)}`,
      thread,
      sortTime: lastMessageTime(thread),
      pinned: thread.pinnedAt !== null,
      title: thread.title,
      preview: preview ?? formatClubThreadMessagePreview(thread.source.latestVisibleMessage),
      groupMembers:
        resolveLocalGroupAvatarMembers(
          thread.club,
          configs.get(thread.environmentId)?.settings.clubAgents,
        ) ?? [],
    });
    const resolveRoomTitle = (room: HubLocalRoomSummary) =>
      hubRoomDisplayName(room, room.members, currentUserId, resolveText);
    const toHubEntry = (
      room: HubLocalRoomSummary,
      title: string,
      previewOverride?: string,
    ): ClubInboxEntry => {
      const isGroup = room.kind === "group";
      const peerMember = isGroup
        ? undefined
        : resolveClubHubDmPeer(room, room.members, currentUserId);
      const agentOwnerLabel =
        room.kind === "dm_agent" && peerMember
          ? clubAgentDmOwnerLabel(peerMember.ownerName, resolveText)
          : undefined;
      const body = room.lastMessage?.text ? stripClubMarkdownPreview(room.lastMessage.text) : "";
      const defaultPreview = room.lastMessage
        ? isGroup && room.lastMessage.senderName
          ? `${room.lastMessage.senderName}: ${body}`
          : body
        : isGroup
          ? room.description ||
            gt("{count, plural, one {{count} member} other {{count} members}}", {
              count: room.memberCount,
            })
          : gt("Tap to start chatting");
      return {
        kind: "hub-room",
        key: `hub:${room.id}`,
        room,
        sortTime: room.lastMessage?.createdAt ?? room.updatedAt ?? room.createdAt,
        pinned: pinnedHubRoomIds[room.id] === true,
        title,
        preview: previewOverride ?? defaultPreview,
        peerAvatarId: peerMember?.actorId ?? room.id,
        peerAvatarUrl: peerMember?.avatarUrl ?? null,
        ...(agentOwnerLabel === undefined ? {} : { agentOwnerLabel }),
      };
    };

    if (trimmedQuery.length > 0) {
      const agentsByEnvironment = new Map<EnvironmentId, Readonly<Record<string, ClubAgent>>>();
      for (const [envId, config] of configs.entries()) {
        if (enabledEnvironmentIds.has(envId))
          agentsByEnvironment.set(envId, config.settings.clubAgents);
      }
      return searchClubInbox({
        query: trimmedQuery,
        threads: threadShells.filter((t) => !t.archivedAt && !t.deletedAt),
        settledThreadKeys: EMPTY_STRING_SET,
        agentsByEnvironment,
        ownedEnvironmentIds: settingsWritableEnvironments,
        hubRooms,
        currentUserId,
        serverMatchByKey: EMPTY_SERVER_MATCHES,
        inboxMessageAt: (thread) => Date.parse(lastMessageTime(thread)),
        resolveRoomName: resolveRoomTitle,
        threadMessagePreview: (thread) => thread.source.latestVisibleMessage?.text ?? "",
      }).map((result) => {
        if (result.kind === "agent")
          return toAgentEntry(result.environmentId, result.agentId, result.agent);
        const memberPreview =
          result.matchReason === "member" && result.matchedMembers.length > 0
            ? result.matchedMembers.join("、")
            : undefined;
        if (result.kind === "hubRoom") return toHubEntry(result.room, result.title, memberPreview);
        return isActiveLocalGroupClub(result.thread.club)
          ? toLocalGroupEntry(result.thread, memberPreview)
          : toDmEntry(result.thread, result.title);
      });
    }

    const entries: ClubInboxEntry[] = [];
    const dmKeys = new Set<string>();
    for (const thread of threadShells) {
      if (thread.archivedAt || thread.deletedAt) continue;
      if (thread.club?.kind === "dm") {
        if (thread.club.agentId) dmKeys.add(`${thread.environmentId}:${thread.club.agentId}`);
        const agent = configs.get(thread.environmentId)?.settings.clubAgents[
          thread.club.agentId ?? ""
        ];
        entries.push(toDmEntry(thread, agent?.name ?? thread.title));
      } else if (isActiveLocalGroupClub(thread.club)) {
        entries.push(toLocalGroupEntry(thread));
      }
    }
    for (const [envId, config] of configs.entries()) {
      if (!enabledEnvironmentIds.has(envId)) continue;
      for (const [agentId, agent] of Object.entries(config.settings.clubAgents)) {
        if (agent.setupStep && agent.setupStep !== "done" && !dmKeys.has(`${envId}:${agentId}`)) {
          entries.push(toAgentEntry(envId, agentId, agent));
        }
      }
    }
    for (const room of hubRooms) {
      if (room.kind !== "group" && room.kind !== "dm_human" && room.kind !== "dm_agent") continue;
      if (room.hidden || isClubHubRoomHidden(room.id, room.lastSeq, hiddenHubRoomSeqs)) continue;
      entries.push(toHubEntry(room, resolveRoomTitle(room)));
    }
    return entries.sort(compareInboxEntries);
  }, [
    threadShells,
    configs,
    enabledEnvironmentIds,
    settingsWritableEnvironments,
    hubRooms,
    currentUserId,
    query,
    pinnedHubRoomIds,
    hiddenHubRoomSeqs,
    gt,
    resolveText,
  ]);

  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScrollBeginDrag: () => {
      swipeableGroup.close();
      setHeldRows(inbox);
    },
    onScroll: () => {
      swipeableGroup.close();
    },
  });
  const publicRoomQuery = query.trim();
  const searchPublicRooms =
    visible && searchOpen && publicRoomQuery !== "" && directoryScope !== "";
  const displayed = swipeEnabled || publicRoomQuery ? inbox : (heldRows ?? inbox);
  const initialLoading =
    state.isLoadingConnections ||
    (!state.hasLoadedShellSnapshot && isWorkspaceCatalogPending(state));
  const cannotConnect =
    state.connectionError !== null ||
    state.shellSnapshotError !== null ||
    state.connectionState === "offline" ||
    state.connectionState === "unsupported";

  const openConnections = () => navigation.dispatch(StackActions.push("SettingsEnvironments"));

  const handleClubSignIn = async () => {
    const outcome = await clubAccount.signInAndConnect(
      readClubSavedEnvironments,
      connectClubComputerPairingUrl,
    );
    presentClubAuthOutcome(outcome);
  };

  const handleSyncClubComputers = async () => {
    const outcome = await clubAccount.refreshComputers(
      readClubSavedEnvironments,
      connectClubComputerPairingUrl,
    );
    if (outcome.error) {
      Dialog.alert(gt("Couldn’t sync machines"), outcome.error);
    } else if (outcome.connected === 0 && outcome.total === 0) {
      Dialog.alert(
        gt("No online machines found"),
        gt("Sign in to Club on your machine with the same Club account first."),
      );
    }
  };

  const refreshConnections = async () => {
    if (refreshing) return;
    setRefreshing(true);
    if (clubAccount.session) {
      await clubAccount.refreshComputers(readClubSavedEnvironments, connectClubComputerPairingUrl);
    }
    await Promise.allSettled(
      environments
        .filter((entry) => entry.isEnabled)
        .map(async (entry) => retryEnvironment(entry.environmentId)),
    );
    setRefreshing(false);
  };

  const connectionStatusLabel = useClubGlobalConnectionLabel();
  const computerConnected = environments.some(
    (entry) => entry.isEnabled && entry.connectionState === "connected",
  );
  const hasUpdateAttention =
    updateOverview.incompatibleCount > 0 ||
    updateOverview.waitingForIdleCount > 0 ||
    updateOverview.upgradableCount > 0;
  const computerColor =
    updateOverview.incompatibleCount > 0
      ? palette.statusFailed
      : updateOverview.waitingForIdleCount > 0 || updateOverview.upgradableCount > 0
        ? palette.statusWaiting
        : computerConnected
          ? palette.statusDone
          : cannotConnect
            ? palette.statusFailed
            : palette.statusWaiting;
  const computerAccessibilityLabel =
    updateOverview.incompatibleCount > 0
      ? gt("View machines, a machine needs an upgrade")
      : updateOverview.waitingForIdleCount > 0
        ? gt("View machines, an update is waiting for a restart")
        : updateOverview.upgradableCount > 0
          ? gt("View machines, an update is available")
          : gt("View machines");

  const paneRole = usePaneRole();
  const { scale: controlScale } = useAndroidControlSizing();
  const roundAddSize = searchFieldHeight(controlScale);
  const inCompactHeader = Platform.OS === "android" || paneRole === "sidebar";
  const toolActions = (
    <View style={styles.headerActions}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={computerAccessibilityLabel}
        onPress={openConnections}
        style={styles.toolbarAction}
      >
        <SymbolView name="desktopcomputer" size={17} tintColor={palette.ink} />
        {(state.hasConnections || hasUpdateAttention) && !state.isLoadingConnections ? (
          <View
            style={[
              styles.computerDot,
              { backgroundColor: computerColor, borderColor: palette.canvas },
            ]}
          />
        ) : null}
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={searchOpen ? gt("Cancel search") : gt("Search")}
        onPress={() => {
          setQuery("");
          setHeldRows(null);
          setSearchOpen(!searchOpen);
        }}
        style={styles.toolbarAction}
      >
        <SymbolView
          name={searchOpen ? "xmark" : "magnifyingglass"}
          size={17}
          tintColor={palette.ink}
        />
      </Pressable>
    </View>
  );
  const headerActions = (
    <View style={styles.headerActions}>
      {toolActions}
      <Menu
        actions={[
          { id: "add-agent", title: gt("Add Agent"), image: "person.badge.plus" },
          ...(clubAccount.session
            ? [{ id: "direct-message", title: gt("New direct message"), image: "bubble.left" }]
            : []),
          { id: "create-group", title: gt("New group chat"), image: "person.2" },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "add-agent") {
            setAddAgentOpen(true);
          } else if (nativeEvent.event === "direct-message") {
            setDirectMessageOpen(true);
          } else if (nativeEvent.event === "create-group") {
            setAddGroupOpen(true);
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("New")}
          style={[
            styles.toolbarAction,
            inCompactHeader
              ? [
                  styles.roundAddButton,
                  {
                    width: roundAddSize,
                    height: roundAddSize,
                    minWidth: roundAddSize,
                    minHeight: roundAddSize,
                    backgroundColor: palette.surfaceRaised,
                  },
                ]
              : null,
          ]}
        >
          <SymbolView name="plus" size={17} tintColor={palette.ink} />
        </Pressable>
      </Menu>
    </View>
  );

  return (
    <View
      onTouchStart={swipeableGroup.handleContainerTouchStart}
      style={[styles.screen, { backgroundColor: palette.canvas }]}
    >
      <NativeStackScreenOptions
        optionsVersion={[
          palette.canvas,
          palette.ink,
          connectionStatusLabel,
          searchOpen,
          computerColor,
          computerAccessibilityLabel,
          hasUpdateAttention,
          state.hasConnections,
          state.isLoadingConnections,
          gt,
        ]}
        options={clubCompactTabHeaderOptions({
          identifier: "club-inbox-title",
          title: gt("Inbox"),
          statusLabel: connectionStatusLabel,
          palette,
          rightItems: () => [
            {
              type: "menu",
              identifier: "club-inbox-add",
              label: "",
              accessibilityLabel: gt("New"),
              icon: { type: "sfSymbol", name: "plus" },
              menu: {
                items: [
                  {
                    type: "action",
                    label: gt("Add Agent"),
                    icon: { type: "sfSymbol", name: "person.badge.plus" },
                    onPress: () => setAddAgentOpen(true),
                  },
                  ...(clubAccount.session
                    ? [
                        {
                          type: "action" as const,
                          label: gt("New direct message"),
                          icon: { type: "sfSymbol" as const, name: "bubble.left" as const },
                          onPress: () => setDirectMessageOpen(true),
                        },
                      ]
                    : []),
                  {
                    type: "action",
                    label: gt("New group chat"),
                    icon: { type: "sfSymbol", name: "person.2" },
                    onPress: () => setAddGroupOpen(true),
                  },
                ],
              },
            },
            { type: "spacing", spacing: 8 },
            { type: "custom", identifier: "club-inbox-tools", element: toolActions },
          ],
        })}
      />
      <ClubCompactTabHeader
        title={gt("Inbox")}
        statusLabel={connectionStatusLabel}
        palette={palette}
        right={headerActions}
      />
      {custodyActive && custody ? (
        <Pressable
          accessibilityRole="button"
          onPress={openCustodyDialog}
          style={[
            styles.custodyBar,
            {
              backgroundColor: palette.surfaceRaised,
              borderColor: palette.statusWaiting,
            },
          ]}
        >
          <View style={styles.custodyBarLeft}>
            <View style={[styles.custodyDot, { backgroundColor: palette.statusWaiting }]} />
            <Text
              numberOfLines={1}
              style={[styles.custodyBarText, { color: palette.statusWaiting }]}
            >
              {gt("{agent} on duty · {remaining}", {
                agent: custody.agentName,
                remaining: custodyRemaining ?? "",
              })}
            </Text>
          </View>
          <Text style={[styles.custodyBarAction, { color: palette.statusWaiting }]}>
            {gt("End custody")}
          </Text>
        </Pressable>
      ) : null}
      <LegendList
        testID="club-ios-inbox"
        data={displayed}
        keyExtractor={(item) => item.key}
        estimatedItemSize={79}
        renderScrollComponent={renderClubInboxScrollView}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.list}
        refreshing={refreshing}
        onRefresh={
          state.hasConnections || clubAccount.session ? () => void refreshConnections() : undefined
        }
        {...scrollGateHandlers}
        ListHeaderComponent={
          searchOpen ? (
            <View style={styles.toolbar}>
              <SearchField
                accessibilityLabel={gt("Search chats")}
                autoFocus
                placeholder={gt("Search chats")}
                value={query}
                onChangeText={(value) => {
                  setHeldRows(null);
                  setQuery(value);
                }}
              />
            </View>
          ) : null
        }
        ListFooterComponent={
          searchPublicRooms ? (
            <ClubPublicRoomResults
              key={JSON.stringify([directoryScope, publicRoomQuery])}
              scope={directoryScope}
              query={publicRoomQuery}
              inbox={{
                roomIds: new Set(
                  displayed.flatMap((entry) => (entry.kind === "hub-room" ? [entry.room.id] : [])),
                ),
                hasResults: displayed.length > 0,
              }}
              onOpen={(room) => {
                swipeableGroup.close();
                setHeldRows(null);
                setQuery("");
                setSearchOpen(false);
                selectDetail({ name: "ClubHubRoom", params: { roomId: room.id } });
              }}
            />
          ) : null
        }
        ListEmptyComponent={
          searchPublicRooms ? null : initialLoading ? (
            <View accessible accessibilityRole="progressbar" accessibilityLabel={gt("Syncing")}>
              {skeletonWidths.map(([title, detail]) => (
                <View key={title} style={styles.skeletonRow}>
                  <View
                    style={[styles.skeletonAvatar, { backgroundColor: palette.surfaceRaised }]}
                  />
                  <View style={styles.skeletonCopy}>
                    <View style={styles.skeletonLine}>
                      <View
                        style={[
                          styles.skeletonBlock,
                          { width: `${title * 100}%`, backgroundColor: palette.surfaceRaised },
                        ]}
                      />
                      <View
                        style={[
                          styles.skeletonBlock,
                          { width: 28, backgroundColor: palette.surfaceRaised },
                        ]}
                      />
                    </View>
                    <View
                      style={[
                        styles.skeletonBlock,
                        { width: `${detail * 100}%`, backgroundColor: palette.surfaceRaised },
                      ]}
                    />
                  </View>
                </View>
              ))}
            </View>
          ) : (
            <View style={styles.empty}>
              <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                {query.trim()
                  ? gt("No chats found")
                  : !state.hasConnections
                    ? gt("No machines linked yet")
                    : cannotConnect
                      ? gt("Can’t reach your machines right now")
                      : gt("No chats yet")}
              </Text>
              {!query.trim() && (!state.hasConnections || cannotConnect) ? (
                <View style={styles.emptyActions}>
                  {clubAccount.hubUrl && !clubAccount.session ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={clubAccount.busy}
                      onPress={() => void handleClubSignIn()}
                      style={[
                        styles.primaryEmptyAction,
                        { backgroundColor: palette.statusRunning },
                      ]}
                    >
                      <Text style={[styles.primaryEmptyLabel, { color: palette.onStatus }]}>
                        {clubAccount.busy ? gt("Signing in to Club…") : gt("Sign in with Club")}
                      </Text>
                    </Pressable>
                  ) : null}
                  {clubAccount.session && (!state.hasConnections || cannotConnect) ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={clubAccount.busy}
                      onPress={() => void handleSyncClubComputers()}
                      style={[
                        styles.primaryEmptyAction,
                        { backgroundColor: palette.statusRunning },
                      ]}
                    >
                      <Text style={[styles.primaryEmptyLabel, { color: palette.onStatus }]}>
                        {clubAccount.busy ? gt("Syncing machines…") : gt("Sync machines")}
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    onPress={openConnections}
                    style={styles.toolbarAction}
                  >
                    <Text style={[styles.toolbarLabel, { color: palette.statusRunning }]}>
                      <T>View machines</T>
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          )
        }
        renderItem={({ item }) => {
          if (item.kind === "draft-agent") {
            const isDraft = Boolean(item.agent.setupStep && item.agent.setupStep !== "done");
            return (
              <ClubInboxDraftEntry
                environmentId={item.environmentId}
                agentId={item.agentId}
                name={item.agent.name}
                avatarUrl={item.agent.avatarUrl ?? null}
                preview={isDraft ? undefined : item.agent.description.trim()}
                canDelete={isDraft && settingsWritableEnvironments.has(item.environmentId)}
                swipeEnabled={swipeEnabled}
                swipeableGroup={swipeableGroup}
                onOpen={(envId, id) => {
                  if (isDraft) {
                    openDraftAgent(envId, id);
                    return;
                  }
                  if (swipeableGroup.consumeRowPressSuppression()) return;
                  swipeableGroup.close();
                  selectDetail({
                    name: "ClubAgentProfile",
                    params: { environmentId: envId, agentId: id },
                  });
                }}
                onDelete={confirmDeleteDraftAgent}
              />
            );
          }

          if (item.kind === "hub-room") {
            const indicator = hubRoomIndicators.get(item.room.id);
            const isCustodyHandled =
              item.room.kind === "dm_human" &&
              item.room.outreach?.mode === "custody" &&
              item.room.outreach.open &&
              item.room.outreach.ownerUserId === clubAccount.session?.user.id;
            const custodyPreview = isCustodyHandled
              ? `[${gt("{agent} is handling", {
                  agent: item.room.outreach?.agentName ?? gt("Assistant"),
                })}] ${item.preview}`
              : item.preview;
            return (
              <ClubInboxHubEntry
                room={item.room}
                title={item.title}
                preview={custodyPreview}
                pinned={item.pinned}
                peerAvatarId={item.peerAvatarId}
                peerAvatarUrl={item.peerAvatarUrl}
                agentOwnerLabel={item.agentOwnerLabel}
                time={formatClubDisplayTime(item.sortTime, nowMs, "stamp")}
                pendingApproval={
                  indicator?.hasPendingApproval === true ||
                  pendingLocalRuntimeRoomIds.has(item.room.id)
                }
                mentioned={indicator?.hasUnreadMention === true}
                swipeEnabled={swipeEnabled}
                swipeableGroup={swipeableGroup}
                onOpen={openHubRoom}
                onHide={confirmHideHubRoom}
              />
            );
          }

          const thread = item.thread;
          const isLocalGroup = item.kind === "local-group";
          const agent =
            !isLocalGroup && thread.club?.kind === "dm"
              ? configs.get(thread.environmentId)?.settings.clubAgents[thread.club.agentId ?? ""]
              : undefined;
          const connected = connectedEnvironmentIds.has(thread.environmentId);
          const isCustodyAgentDm =
            !isLocalGroup &&
            custodyActive &&
            custody !== null &&
            thread.club?.kind === "dm" &&
            thread.club.agentId === custody.agentId;
          const dmPreview = isCustodyAgentDm
            ? gt("On duty · {remaining}", { remaining: custodyRemaining ?? "" })
            : item.preview;
          const hasHubAgentApproval =
            !isLocalGroup &&
            thread.club?.kind === "dm" &&
            thread.club.agentId !== undefined &&
            pendingDirectAgentApprovalIds.has(thread.club.agentId);
          return (
            <ClubInboxDmEntry
              thread={thread}
              title={item.title}
              avatarUrl={agent?.avatarUrl ?? null}
              isGroup={isLocalGroup}
              groupMembers={isLocalGroup ? item.groupMembers : undefined}
              preview={dmPreview}
              time={formatClubDisplayTime(item.sortTime, nowMs, "stamp")}
              connected={connected}
              canOperate={connected && writableEnvironments.has(thread.environmentId)}
              hasHubApproval={hasHubAgentApproval}
              swipeEnabled={swipeEnabled}
              swipeableGroup={swipeableGroup}
              onOpen={openDmThread}
              onTogglePinned={toggleDmPinned}
              onMarkRead={markDmRead}
              onDelete={confirmDeleteDmThread}
            />
          );
        }}
      />

      <ClubAddAgentModal
        visible={addAgentOpen}
        onClose={() => setAddAgentOpen(false)}
        onOpenComputers={() => {
          setAddAgentOpen(false);
          openConnections();
        }}
        onCreated={(environmentId, agentId) => {
          setAddAgentOpen(false);
          selectDetail({ name: "ClubAgentSetup", params: { environmentId, agentId } });
        }}
      />

      <ClubAddGroupModal
        key={`group:${directoryScope}`}
        visible={addGroupOpen}
        onClose={() => setAddGroupOpen(false)}
        onSignInClub={() => {
          setAddGroupOpen(false);
          void handleClubSignIn();
        }}
        onOpenRoom={(room) => {
          setAddGroupOpen(false);
          selectDetail({ name: "ClubHubRoom", params: { roomId: room.id } });
        }}
      />

      <ClubDirectMessageModal
        key={`dm:${directoryScope}`}
        visible={directMessageOpen}
        onClose={() => setDirectMessageOpen(false)}
        onSignInClub={() => {
          setDirectMessageOpen(false);
          void handleClubSignIn();
        }}
        onOpenRoom={(room) => {
          setDirectMessageOpen(false);
          selectDetail({ name: "ClubHubRoom", params: { roomId: room.id } });
        }}
      />

      <ThreadUndoNotice visible={visible} />
    </View>
  );
}

interface ClubInboxEntrySwipeProps {
  readonly swipeEnabled: boolean;
  readonly swipeableGroup: ClubSwipeableController;
}

// 行组件只接收稳定的数据与回调，保证 ClubInboxRow 的 memo 在列表重渲时生效。
const ClubInboxDraftEntry = memo(function ClubInboxDraftEntry(
  props: ClubInboxEntrySwipeProps & {
    readonly environmentId: EnvironmentId;
    readonly agentId: string;
    readonly name: string;
    readonly avatarUrl: string | null;
    readonly preview?: string | undefined;
    readonly canDelete: boolean;
    readonly onOpen: (environmentId: EnvironmentId, agentId: string) => void;
    readonly onDelete: (environmentId: EnvironmentId, agentId: string, name: string) => void;
  },
) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const { environmentId, agentId, name, onOpen, onDelete } = props;
  const open = () => onOpen(environmentId, agentId);
  const rightActions: ClubInboxSwipeAction[] = props.canDelete
    ? [
        {
          accessibilityLabel: gt("Delete draft {name}", { name }),
          label: gt("Delete"),
          icon: "trash",
          tone: "delete",
          onPress: () => onDelete(environmentId, agentId, name),
        },
      ]
    : [];
  return (
    <ClubInboxSwipeable
      enabled={props.swipeEnabled && props.canDelete}
      resetKey={`draft:${environmentId}:${agentId}`}
      surfaceColor={palette.canvas}
      swipeableGroup={props.swipeableGroup}
      rightActions={rightActions}
    >
      <ClubInboxRow
        title={name}
        avatarId={agentId}
        avatarUrl={props.avatarUrl}
        avatarEnvironmentId={environmentId}
        preview={props.preview ?? gt("Continue setting up the Agent")}
        time=""
        unreadCount={0}
        pinned={false}
        isWorking={false}
        isOnline={false}
        isAgent
        onPress={open}
      />
    </ClubInboxSwipeable>
  );
});

const ClubInboxHubEntry = memo(function ClubInboxHubEntry(
  props: ClubInboxEntrySwipeProps & {
    readonly room: HubLocalRoomSummary;
    readonly title: string;
    readonly preview: string;
    readonly pinned: boolean;
    readonly peerAvatarId: string;
    readonly peerAvatarUrl: string | null;
    readonly agentOwnerLabel?: string | undefined;
    readonly time: string;
    readonly pendingApproval: boolean;
    readonly mentioned: boolean;
    readonly onOpen: (roomId: string) => void;
    readonly onHide: (room: HubLocalRoomSummary, title: string) => void;
  },
) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const { room, title, pinned, onOpen, onHide } = props;
  const openRoom = () => onOpen(room.id);
  const togglePinned = () => toggleClubHubRoomPinned(room.id);
  const markRoomRead =
    room.unreadCount > 0 && room.lastSeq > 0
      ? () => markClubHubRoomRead(room.id, room.lastSeq)
      : undefined;
  const toggleMuted = () =>
    void setClubHubRoomPrefs({ roomId: room.id, muted: !room.muted }).catch(() =>
      Dialog.alert(
        gt("Couldn’t save setting"),
        gt("The mute setting wasn’t saved. Try again later."),
      ),
    );
  const rightActions: ClubInboxSwipeAction[] = [
    {
      accessibilityLabel: room.muted
        ? gt("Unmute {name}", { name: title })
        : gt("Mute notifications for {name}", { name: title }),
      label: room.muted ? gt("Unmute") : gt("Mute", { $context: "verb, silence notifications" }),
      icon: room.muted ? "bell" : "bell.slash",
      tone: "later",
      onPress: toggleMuted,
    },
    {
      accessibilityLabel: gt("Remove {name} from the list", { name: title }),
      label: gt("Remove"),
      icon: "minus.circle",
      tone: "delete",
      onPress: () => onHide(room, title),
    },
  ];
  return (
    <ClubInboxSwipeable
      enabled={props.swipeEnabled}
      resetKey={`hub:${room.id}:${pinned ? "1" : "0"}`}
      surfaceColor={pinned ? palette.pinnedRow : palette.canvas}
      swipeableGroup={props.swipeableGroup}
      leftAction={{
        accessibilityLabel: pinned ? gt("Unpin") : gt("Pin"),
        label: pinned ? gt("Unpin") : gt("Pin"),
        icon: pinned ? "pin.slash" : "pin",
        tone: "pin",
        onPress: togglePinned,
      }}
      rightActions={rightActions}
    >
      <ClubInboxRow
        title={title}
        avatarId={props.peerAvatarId}
        avatarUrl={props.peerAvatarUrl}
        avatarEnvironmentId={undefined}
        isGroup={room.kind === "group"}
        groupMembers={room.kind === "group" ? room.members : undefined}
        preview={props.preview}
        time={props.time}
        unreadCount={room.unreadCount}
        pinned={pinned}
        isWorking={false}
        isOnline={false}
        isAgent={props.agentOwnerLabel !== undefined}
        subtitle={props.agentOwnerLabel}
        pendingApproval={props.pendingApproval}
        mentioned={props.mentioned}
        onApprovalPress={openRoom}
        onPress={openRoom}
        onTogglePinned={togglePinned}
        onMarkRead={markRoomRead}
        muted={room.muted === true}
        onToggleMuted={toggleMuted}
        onRemove={() => onHide(room, title)}
      />
    </ClubInboxSwipeable>
  );
});

const ClubInboxDmEntry = memo(function ClubInboxDmEntry(
  props: ClubInboxEntrySwipeProps & {
    readonly thread: EnvironmentThreadShell;
    readonly title: string;
    readonly avatarUrl: string | null;
    readonly isGroup?: boolean | undefined;
    readonly groupMembers?: readonly ClubGroupAvatarMember[] | undefined;
    readonly preview: string;
    readonly time: string;
    readonly connected: boolean;
    readonly canOperate: boolean;
    readonly hasHubApproval?: boolean | undefined;
    readonly onOpen: (thread: EnvironmentThreadShell) => void;
    readonly onTogglePinned: (thread: EnvironmentThreadShell) => void;
    readonly onMarkRead: (thread: EnvironmentThreadShell) => void;
    readonly onDelete: (thread: EnvironmentThreadShell, title: string) => void;
  },
) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const { thread, title, connected, canOperate, onOpen, onTogglePinned, onMarkRead, onDelete } =
    props;
  const open = () => onOpen(thread);
  const togglePinned = () => onTogglePinned(thread);
  const markRead = () => onMarkRead(thread);
  const unreadCount = thread.unreadMessageCount ?? 0;
  const pinned = thread.pinnedAt !== null;
  const rightActions: ClubInboxSwipeAction[] = canOperate
    ? [
        {
          accessibilityLabel: gt("Delete chat {name}", { name: title }),
          label: gt("Delete"),
          icon: "trash",
          tone: "delete",
          onPress: () => onDelete(thread, title),
        },
      ]
    : [];
  return (
    <ClubInboxSwipeable
      enabled={props.swipeEnabled && canOperate}
      resetKey={`dm:${thread.environmentId}:${thread.id}:${pinned ? "1" : "0"}`}
      surfaceColor={pinned ? palette.pinnedRow : palette.canvas}
      swipeableGroup={props.swipeableGroup}
      leftAction={
        canOperate
          ? {
              accessibilityLabel: pinned ? gt("Unpin") : gt("Pin"),
              label: pinned ? gt("Unpin") : gt("Pin"),
              icon: pinned ? "pin.slash" : "pin",
              tone: "pin",
              onPress: togglePinned,
            }
          : null
      }
      rightActions={rightActions}
    >
      <ClubInboxRow
        title={title}
        avatarId={thread.club?.agentId ?? thread.id}
        avatarUrl={props.avatarUrl}
        avatarEnvironmentId={thread.environmentId}
        isGroup={props.isGroup === true}
        groupMembers={props.groupMembers}
        isAgent={props.isGroup !== true}
        preview={props.preview}
        time={props.time}
        unreadCount={unreadCount}
        pinned={pinned}
        isWorking={connected && thread.runtime?.status === "running"}
        isOnline={props.isGroup === true ? false : connected}
        runtime={props.isGroup === true ? undefined : thread.runtime?.providerName}
        pendingApproval={isClubThreadApprovalPending(thread) || props.hasHubApproval === true}
        pendingReply={thread.hasPendingUserInput}
        onApprovalPress={open}
        onReplyPress={open}
        onPress={open}
        onTogglePinned={canOperate ? togglePinned : undefined}
        onMarkRead={connected && unreadCount > 0 ? markRead : undefined}
      />
    </ClubInboxSwipeable>
  );
});

const styles = StyleSheet.create({
  screen: { flex: 1 },
  custodyBar: {
    marginHorizontal: clubMobileSpacing.page,
    marginTop: 8,
    marginBottom: 2,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  custodyBarLeft: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 },
  custodyDot: { width: 8, height: 8, borderRadius: 4 },
  custodyBarText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600", flexShrink: 1 },
  custodyBarAction: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  list: { paddingBottom: 92 },
  headerActions: { flexDirection: "row", alignItems: "center" },
  computerDot: {
    position: "absolute",
    width: 9,
    height: 9,
    borderRadius: 4.5,
    borderWidth: 1.5,
    right: 10,
    top: 9,
  },
  toolbar: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: clubMobileSpacing.page,
  },
  toolbarAction: {
    minWidth: 44,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    justifyContent: "center",
  },
  roundAddButton: {
    borderRadius: clubMobileRadius.pill,
  },
  toolbarLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "500" },
  empty: { minHeight: 220, padding: 24, alignItems: "center", justifyContent: "center", gap: 12 },
  emptyTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  emptyActions: { alignItems: "center", gap: 6, marginTop: 4 },
  primaryEmptyAction: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  primaryEmptyLabel: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  skeletonRow: {
    height: 79,
    paddingHorizontal: clubMobileSpacing.page,
    flexDirection: "row",
    alignItems: "center",
    gap: 13,
  },
  skeletonAvatar: { width: 46, height: 46, borderRadius: 23 },
  skeletonCopy: { flex: 1, gap: 8 },
  skeletonLine: { flexDirection: "row", justifyContent: "space-between" },
  skeletonBlock: { height: 12, borderRadius: 6 },
});
