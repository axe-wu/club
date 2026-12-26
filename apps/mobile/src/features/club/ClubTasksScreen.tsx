import { useOutreachTaskTitle } from "./useOutreachProfile";
import { LegendList } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadShell, type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CLUB_HUB_TASK_RELATION_MESSAGES,
  clubHubTaskRelation,
  collectClubLocalRuntimePendingApprovals,
  collectClubTaskSearchParticipantNames,
  collectOwnedClubAgentIds,
  extractClubHubTaskRoomId,
  filterPersonalClubHubTasks,
  formatClubHubRoomTaskCode,
  formatClubTaskCode,
  resolveClubHubTaskCardParticipants,
  resolveClubHubTaskStatus,
  resolveLocalClubHubTaskMeta,
  type ClubTaskCardParticipant,
  type LocalClubHubTaskMeta,
} from "@t3tools/client-runtime/club-hub-tasks";
import { hubTaskPermissions } from "@t3tools/client-runtime/club-hub-collab";
import {
  clubTaskAbandonConfirm,
  CLUB_TASK_ACTION_LABELS,
  CLUB_TASK_STATUS_LABELS,
} from "@t3tools/client-runtime/club-task-labels";
import {
  isClubHubTaskUnread,
  isClubLocalTaskUnread,
  isInitiatedClubHubTaskCompletedUnread,
  resolveClubHubTaskActivityTimestamp,
  resolveClubHubTaskOpenTarget,
  resolveClubLocalTaskActivityTimestamp,
} from "@t3tools/client-runtime/club-task-presentation";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type HubLocalRoomSummary,
} from "@t3tools/contracts";
import { formatClubThreadMessagePreview } from "@t3tools/shared/clubMessagePreview";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { memo, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type ScrollViewProps,
} from "react-native";
import { usePaneRole } from "../../components/ui/Pane";
import { ClubNativeText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { m, type MessageResolver } from "../../i18n/messages";
import { Menu } from "../../components/ui/Menu";
import { SearchField, searchFieldHeight } from "../../components/ui/SearchField";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useBarInset } from "../../components/ui/useBarInset";
import { useNowMinuteMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import { isWorkspaceCatalogPending } from "../../state/workspaceModel";
import { useArchivedThreadSnapshots } from "../archive/useArchivedThreadSnapshots";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "../home/home-route-visibility";
import { ThreadUndoNotice } from "../home/ThreadUndoNotice";
import { useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { useThreadListActions } from "../home/useThreadListActions";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { formatClubDisplayTime } from "../threads/messageTimestamp";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import { ClubAvatar } from "./ClubAvatarView";
import { ClubCompactTabHeader } from "./ClubCompactTabHeader";
import { ClubHubTaskCodePill } from "./ClubHubTaskCodePill";
import { useOwnedClubRuntimeFilter } from "./useOwnedClubRuntimeFilter";
import { useClubGlobalConnectionLabel } from "./clubConnectionStatus";
import { clubCompactTabHeaderOptions } from "./clubHeader";
import {
  completeClubHubTask,
  markClubHubRoomRead,
  setClubHubTaskStatus,
  useClubHubActiveStreamRoomIds,
  useClubHubKnownUserNames,
  useClubHubPendingApprovals,
  useClubHubRoomIndicators,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubClient";
import {
  ClubInboxSwipeable,
  useClubSwipeableGroup,
  type ClubInboxSwipeAction,
  type ClubSwipeableController,
} from "./ClubInboxSwipeable";
import { getCurrentClubSession } from "./clubAccountAuth";
import {
  CLUB_LATER_SNOOZE_UNTIL,
  clubHubTaskDisplayStatus,
  clubTaskDisplayStatus,
  clubTaskParticipantKey,
  clubTaskSegment,
  clubTaskStatusKey,
  collectClubTaskParticipantsMap,
  buildClubTaskRows,
  isClubTaskLaterSnoozed,
  isTopLevelClubTask,
  resolveClubLocalTaskAgents,
  resolveClubTaskActiveStartedAt,
  resolveClubTaskAttentionParticipant,
  resolveClubTaskWaitingStartedAt,
  stripClubMarkdownPreview,
  type ClubTaskCardAgent,
  type ClubTaskDisplayStatus,
  type ClubTaskSegment,
  type ClubTaskStatusKey,
  type ClubTaskStatusTone,
} from "./clubTaskPresentation";
import { ClubTaskStatusIcon } from "./ClubTaskStatusIcon";
import { useClubMobilePalette } from "./clubTheme";

const segments = [
  { key: "following", title: msg("Following", { $context: "task list tab" }) },
  { key: "later", title: msg("Later", { $context: "task list tab" }) },
  { key: "completed", title: msg("Completed", { $context: "task list tab" }) },
] as const;

type DisplayStatusKey = ClubTaskDisplayStatus["key"];

// 筛选项按状态键匹配，标题取自共享状态标签表，保证筛选文案与卡片上的状态一致。
function statusFilter<const Id extends string>(id: Id, keys: readonly DisplayStatusKey[]) {
  return { id, keys };
}

const allStatuses = { id: "all", keys: null } as const;

// Titles resolve at render so a language switch updates the filter menu.
function taskFilterTitle(
  filter: { readonly keys: readonly DisplayStatusKey[] | null },
  resolve: MessageResolver,
): string {
  if (filter.keys === null) return resolve(msg("All statuses"));
  return [...new Set(filter.keys.map((key) => resolve(CLUB_TASK_STATUS_LABELS[key])))].join(" / ");
}

function resolveTaskActionLabels(resolve: MessageResolver) {
  return {
    accept: resolve(CLUB_TASK_ACTION_LABELS.accept),
    reopen: resolve(CLUB_TASK_ACTION_LABELS.reopen),
    abandon: resolve(CLUB_TASK_ACTION_LABELS.abandon),
    snooze: resolve(CLUB_TASK_ACTION_LABELS.snooze),
    unsnooze: resolve(CLUB_TASK_ACTION_LABELS.unsnooze),
  };
}
const activeFilters = [
  allStatuses,
  statusFilter("running", ["preparing", "working"]),
  statusFilter("waiting", ["waiting"]),
  statusFilter("approval", ["approval"]),
  statusFilter("input", ["input", "request"]),
  statusFilter("replied", ["replied"]),
  statusFilter("failed", ["failed"]),
  statusFilter("blocked", ["limited", "auth-refresh"]),
] as const;
const completedFilters = [
  allStatuses,
  statusFilter("done", ["done"]),
  statusFilter("closed", ["closed"]),
] as const;
type TaskFilter = (typeof activeFilters | typeof completedFilters)[number]["id"];
type StatusTone = ClubTaskStatusTone;

type ClubTaskRow =
  | {
      readonly kind: "local";
      readonly key: string;
      readonly thread: EnvironmentThreadShell;
      readonly hubTask: LocalClubHubTaskMeta | null;
      readonly hubRoom: HubLocalRoomSummary | null;
      readonly participants: ReadonlyArray<EnvironmentThreadShell> | undefined;
      readonly segment: ClubTaskSegment;
      readonly statusKey: ClubTaskStatusKey;
      readonly displayStatusKey: DisplayStatusKey | null;
      readonly statusTone: StatusTone | null;
      readonly statusLabel: string | null;
      readonly summary: string;
      readonly agents: readonly ClubTaskCardAgent[];
      readonly cardParticipants: readonly ClubTaskCardParticipant[];
      readonly timestamp: string;
    }
  | {
      readonly kind: "hub";
      readonly key: string;
      readonly room: HubLocalRoomSummary;
      readonly segment: ClubTaskSegment;
      readonly displayStatusKey: DisplayStatusKey;
      readonly statusTone: StatusTone | null;
      readonly statusLabel: string | null;
      readonly summary: string;
      readonly cardParticipants: readonly ClubTaskCardParticipant[];
      readonly timestamp: string;
    };

function taskTimestamp(
  task: EnvironmentThreadShell,
  rowSegment: ClubTaskSegment,
  hubRoom: HubLocalRoomSummary | null,
) {
  if (rowSegment === "completed") {
    return (
      (task.settledOverride === "settled" ? task.settledAt : task.archivedAt) ?? task.createdAt
    );
  }
  return resolveClubLocalTaskActivityTimestamp(task, hubRoom);
}

function TasksScrollView(props: ScrollViewProps) {
  const palette = useClubMobilePalette();
  return <NativeScrollView {...props} style={[props.style, { backgroundColor: palette.canvas }]} />;
}

function renderTasksScrollView(props: ScrollViewProps) {
  return <TasksScrollView {...props} />;
}

function TaskElapsed(props: {
  readonly task: EnvironmentThreadShell;
  readonly participants?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const status = clubTaskDisplayStatus(props.task, { participants: props.participants });
  const isRunning = status?.tone === "statusRunning";
  const now = useVisibleSecondClock(props.visible && isRunning);
  const startedAt =
    status?.key === "waiting"
      ? resolveClubTaskWaitingStartedAt(props.task, props.participants)
      : (resolveClubTaskActiveStartedAt(props.task, props.participants) ??
        props.task.latestRun?.startedAt);
  if (!startedAt || !isRunning) return null;
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  const minutes = Math.floor(seconds / 60);
  const elapsed =
    seconds < 60
      ? gt("{seconds}s", { seconds })
      : minutes < 60
        ? gt("{minutes} min", { minutes })
        : gt("{hours} h {minutes} min", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  return <Text style={[styles.meta, { color: palette.statusRunning }]}>{` · ${elapsed}`}</Text>;
}

export function ClubTasksScreen() {
  const gt = useGT();
  const messages = useMessages();
  const palette = useClubMobilePalette();
  const barInset = useBarInset();
  const paneRole = usePaneRole();
  const selectDetail = useSelectWorkspaceDetail();
  const visible = useHomeRouteVisible();
  const threads = useAtomValueWhileVisible(environmentThreadShells.threadShellsAtom, visible);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const hubRooms = useClubHubRooms();
  const hubPendingApprovals = useClubHubPendingApprovals();
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const hubActiveStreamRoomIds = useClubHubActiveStreamRoomIds();
  const hubUserId = useClubHubState().userId;
  const hubRoomNames = useMemo(
    () => new Map(hubRooms.map((room) => [room.id, room.name])),
    [hubRooms],
  );
  const hubRoomIndicators = useClubHubRoomIndicators();
  const { environments, state } = useWorkspaceState();
  const writableEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const ownedEnvironments = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const ownedAgentIds = useMemo(
    () => collectOwnedClubAgentIds(configs, ownedEnvironments),
    [configs, ownedEnvironments],
  );
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    archiveThread,
    unarchiveThread,
  } = useThreadListActions();
  const retryEnvironment = useRetryEnvironment();
  const [segment, setSegment] = useState<ClubTaskSegment>("following");
  const [filter, setFilter] = useState<TaskFilter>("all");
  const filters = segment === "completed" ? completedFilters : activeFilters;
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [holding, setHolding] = useState<readonly ClubTaskRow[] | null>(null);

  const enabledEnvironmentIds = useMemo(
    () => environments.filter((entry) => entry.isEnabled).map((entry) => entry.environmentId),
    [environments],
  );
  const connectedEnvironmentIds = useMemo(
    () =>
      new Set(
        environments
          .filter((entry) => entry.isEnabled && entry.connectionState === "connected")
          .map((entry) => entry.environmentId),
      ),
    [environments],
  );
  const archived = useArchivedThreadSnapshots(
    segment === "completed" && visible ? enabledEnvironmentIds : [],
  );
  const nowMs = useNowMinuteMs();

  const allRows = useMemo<readonly ClubTaskRow[]>(() => {
    const localMap = new Map(
      threads.map((thread) => [scopedThreadKey(thread.environmentId, thread.id), thread]),
    );
    for (const entry of archived.snapshots) {
      for (const source of entry.snapshot.threads) {
        const thread = scopeThreadShell(entry.environmentId, source);
        const key = scopedThreadKey(thread.environmentId, thread.id);
        if (!localMap.has(key)) localMap.set(key, thread);
      }
    }

    const allLocalThreads = [...localMap.values()];
    const participantsByKey = collectClubTaskParticipantsMap(allLocalThreads);
    const isListedLocalTask = (thread: (typeof allLocalThreads)[number]) =>
      isTopLevelClubTask(thread);
    const coveredHubRoomIds = new Set<string>();
    for (const thread of allLocalThreads) {
      if (!isListedLocalTask(thread)) continue;
      const coveredHubRoomId = extractClubHubTaskRoomId(thread);
      if (coveredHubRoomId) coveredHubRoomIds.add(coveredHubRoomId);
    }
    const pendingApprovalsByTaskRoomId = new Map<string, number>();
    for (const approval of hubPendingApprovals) {
      if (approval.status !== "pending" || !approval.taskRoomId) continue;
      pendingApprovalsByTaskRoomId.set(
        approval.taskRoomId,
        (pendingApprovalsByTaskRoomId.get(approval.taskRoomId) ?? 0) + 1,
      );
    }
    const localRuntimeApprovals = collectClubLocalRuntimePendingApprovals(
      allLocalThreads,
      undefined,
      ownedRuntimeFilter,
    );
    for (const [roomId, count] of localRuntimeApprovals.pendingCountByRoomId) {
      pendingApprovalsByTaskRoomId.set(
        roomId,
        (pendingApprovalsByTaskRoomId.get(roomId) ?? 0) + count,
      );
    }
    const hubRoomsById = new Map(hubRooms.map((room) => [room.id, room]));
    const sessionUser = getCurrentClubSession()?.user ?? null;
    const fallbackOwner = sessionUser
      ? { id: sessionUser.id, name: sessionUser.name, avatarUrl: sessionUser.avatarUrl ?? null }
      : null;
    const localRow = (thread: (typeof allLocalThreads)[number]): ClubTaskRow | null => {
      if (!isListedLocalTask(thread)) return null;
      const hubTask = resolveLocalClubHubTaskMeta({
        thread,
        hubRoomsById,
        currentUserId: hubUserId,
        ownedAgentIds,
      });
      const hubRoom = hubTask ? (hubRoomsById.get(hubTask.hubRoomId) ?? null) : null;
      const participants = participantsByKey.get(
        clubTaskParticipantKey(thread.environmentId, thread.id),
      );
      const rowSegment = clubTaskSegment(thread, { participants });
      const statusKey = clubTaskStatusKey(thread, participants);
      const status = clubTaskDisplayStatus(thread, { segment: rowSegment, participants });
      const agents = resolveClubLocalTaskAgents(
        thread,
        allLocalThreads,
        configs.get(thread.environmentId)?.settings.clubAgents,
      );
      const cardParticipants: readonly ClubTaskCardParticipant[] = hubRoom
        ? resolveClubHubTaskCardParticipants({
            room: hubRoom,
            localAgents: agents.map((agent) => ({
              agentId: agent.agentId,
              name: agent.name,
              avatarUrl: agent.avatarUrl,
            })),
            fallbackOwner,
            resolve: messages,
          })
        : agents.map((agent, index) => ({
            key: `agent:${agent.agentId}`,
            kind: "agent" as const,
            id: agent.agentId,
            name: agent.name,
            avatarUrl: agent.avatarUrl,
            role: index === 0 ? ("primary" as const) : ("collaborator" as const),
          }));
      return {
        kind: "local",
        key: `local:${scopedThreadKey(thread.environmentId, thread.id)}`,
        thread,
        hubTask,
        hubRoom,
        participants,
        segment: rowSegment,
        statusKey,
        displayStatusKey: status?.key ?? null,
        statusTone: status?.tone ?? null,
        statusLabel: status?.label ?? null,
        summary: formatClubThreadMessagePreview(thread.source.latestVisibleMessage),
        agents,
        cardParticipants,
        timestamp: taskTimestamp(thread, rowSegment, hubRoom),
      };
    };

    const personalHubTasks = filterPersonalClubHubTasks({
      hubRooms,
      currentUserId: hubUserId,
      ownedAgentIds,
      pendingApprovals: hubPendingApprovals,
      coveredRoomIds: coveredHubRoomIds,
    });
    const hubRow = (room: (typeof personalHubTasks)[number]): ClubTaskRow => {
      const resolved = resolveClubHubTaskStatus({
        room,
        pendingApprovalsCount: pendingApprovalsByTaskRoomId.get(room.id) ?? 0,
        hasActiveStreams: hubActiveStreamRoomIds.has(room.id),
      });
      const segmentForHub: ClubTaskSegment =
        resolved.key === "done" || resolved.key === "closed" ? "completed" : "following";
      const hubStatus = clubHubTaskDisplayStatus(resolved);
      const cardParticipants = resolveClubHubTaskCardParticipants({
        room,
        fallbackOwner,
        resolve: messages,
      });
      return {
        kind: "hub",
        key: `hub:${room.id}`,
        room,
        segment: segmentForHub,
        displayStatusKey: hubStatus.key,
        statusTone: hubStatus.tone,
        statusLabel: hubStatus.label,
        summary: stripClubMarkdownPreview(
          room.lastMessage ? room.lastMessage.text : (room.description ?? ""),
        ),
        cardParticipants,
        timestamp: resolveClubHubTaskActivityTimestamp(room),
      };
    };

    // 本地与群任务合并为按最近动态倒序的行，排序规则与桌面端共用。
    return buildClubTaskRows({
      localTasks: allLocalThreads,
      localRow,
      hubTasks: personalHubTasks,
      hubRow,
    });
  }, [
    threads,
    archived.snapshots,
    configs,
    hubRooms,
    hubPendingApprovals,
    hubActiveStreamRoomIds,
    hubUserId,
    ownedRuntimeFilter,
    ownedAgentIds,
    messages,
  ]);

  const counts = useMemo(
    () => ({
      following: allRows.filter((row) => row.segment === "following").length,
      later: allRows.filter((row) => row.segment === "later").length,
    }),
    [allRows],
  );

  const completedUnread = useMemo(
    () =>
      allRows.some((row) => {
        if (row.segment !== "completed") return false;
        if (row.kind === "hub") {
          return isInitiatedClubHubTaskCompletedUnread(row.room, hubUserId);
        }
        return (
          row.hubRoom !== null &&
          row.thread.archivedAt === null &&
          isInitiatedClubHubTaskCompletedUnread(row.hubRoom, hubUserId)
        );
      }),
    [allRows, hubUserId],
  );

  const search = query.trim().toLocaleLowerCase();
  const userNames = useClubHubKnownUserNames(search.length > 0);
  const matching = useMemo(() => {
    return allRows.filter((row) => {
      if (row.segment !== segment) return false;
      if (filter !== "all") {
        const keys = filters.find((item) => item.id === filter)?.keys;
        if (!keys || row.displayStatusKey === null || !keys.includes(row.displayStatusKey)) {
          return false;
        }
      }
      if (!search) return true;
      if (row.kind === "hub") {
        const preview = row.room.lastMessage?.text ?? "";
        const number = row.room.taskNumber;
        const groupName = row.room.parentRoomId
          ? (hubRoomNames.get(row.room.parentRoomId) ?? "")
          : "";
        const taskCode = formatClubHubRoomTaskCode(row.room) ?? "";
        // 群短码与群内序号（如 CLUB-16）不再展示，仍可搜索。
        const keyedCode =
          row.room.taskKey && row.room.groupTaskSeq != null
            ? `${row.room.taskKey}-${row.room.groupTaskSeq}`
            : "";
        const prevCodes = (row.room.previousTaskKeys ?? []).map((key) =>
          row.room.groupTaskSeq != null ? `${key}-${row.room.groupTaskSeq}` : key,
        );
        return [
          row.room.id,
          row.room.name ?? "",
          row.room.description ?? "",
          preview,
          "群任务",
          taskCode,
          keyedCode,
          ...prevCodes,
          groupName,
          ...collectClubTaskSearchParticipantNames({
            cardParticipants: row.cardParticipants,
            hubRoom: row.room,
          }),
          number === null ? "" : `#${number}`,
          number === null ? "" : `群任务 #${number}`,
          number === null ? "" : `群${number}`,
        ].some((value) => value.toLocaleLowerCase().includes(search));
      }
      const outreach = row.thread.club?.kind === "task" ? row.thread.club.outreach : undefined;
      return [
        row.thread.id,
        row.thread.title,
        outreach && outreach.targetName === outreach.targetUserId
          ? userNames?.get(outreach.targetUserId)
          : undefined,
        ...collectClubTaskSearchParticipantNames({
          cardParticipants: row.cardParticipants,
          hubRoom: row.hubRoom,
          localAgentNames: row.agents.map((agent) => agent.name),
        }),
        row.thread.source.taskNumber?.toString(),
        row.thread.source.taskNumber ? `MY-${row.thread.source.taskNumber}` : undefined,
        formatClubTaskCode("local", row.thread.source.taskNumber) ?? undefined,
        row.thread.source.taskNumber ? `任务 #${row.thread.source.taskNumber}` : undefined,
        row.hubTask?.taskKey && row.hubTask.groupTaskSeq
          ? `${row.hubTask.taskKey}-${row.hubTask.groupTaskSeq}`
          : undefined,
        row.hubTask ? "群任务" : undefined,
        row.hubTask?.taskCode ?? undefined,
        row.hubTask?.hubRoomId ?? undefined,
        row.hubTask?.taskNumber === undefined
          ? undefined
          : (formatClubTaskCode("group", row.hubTask.taskNumber) ?? undefined),
        row.hubTask?.taskNumber === undefined ? undefined : `群任务 #${row.hubTask.taskNumber}`,
        row.hubTask?.taskNumber === undefined ? undefined : `群${row.hubTask.taskNumber}`,
        row.hubTask?.groupName ?? undefined,
        row.thread.source.latestVisibleMessage?.text,
      ].some((value) => value?.toLocaleLowerCase().includes(search));
    });
  }, [allRows, segment, filter, filters, search, hubRoomNames, userNames]);

  const swipeableGroup = useClubSwipeableGroup({ visible });

  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScrollBeginDrag: () => {
      swipeableGroup.close();
      setHolding(matching);
    },
    onScroll: () => {
      swipeableGroup.close();
    },
  });
  const displayed = swipeEnabled ? matching : (holding ?? matching);
  const initialLoading =
    state.isLoadingConnections ||
    (!state.hasLoadedShellSnapshot && isWorkspaceCatalogPending(state)) ||
    (segment === "completed" && archived.isLoading && displayed.length === 0);

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    if (segment === "completed") archived.refresh();
    await Promise.allSettled(
      enabledEnvironmentIds.map(async (environmentId) => retryEnvironment(environmentId)),
    );
    setRefreshing(false);
  };

  const openLocalTask = (thread: EnvironmentThreadShell) => {
    if (swipeableGroup.consumeRowPressSuppression()) return;
    swipeableGroup.close();
    const linkedHubRoomId = extractClubHubTaskRoomId(thread);
    if (linkedHubRoomId !== null) {
      const linkedHubRoom = hubRooms.find((room) => room.id === linkedHubRoomId);
      if (linkedHubRoom && linkedHubRoom.unreadCount > 0 && linkedHubRoom.lastSeq > 0) {
        markClubHubRoomRead(linkedHubRoom.id, linkedHubRoom.lastSeq);
      }
    }
    selectDetail({
      name: "Thread",
      params: { environmentId: thread.environmentId, threadId: thread.id },
    });
  };
  const openHubTask = (room: HubLocalRoomSummary) => {
    if (swipeableGroup.consumeRowPressSuppression()) return;
    swipeableGroup.close();
    const target = resolveClubHubTaskOpenTarget({
      room,
      localThreads: threads,
      viewerUserId: hubUserId,
    });
    if (target.kind === "local-thread") {
      openLocalTask(target.thread);
      return;
    }
    selectDetail({ name: "ClubHubRoom", params: { roomId: room.id } });
  };
  const localTaskActions: ClubLocalTaskActions = {
    settle: (thread) => void settleThread(thread),
    unsettle: (thread) => void unsettleThread(thread),
    snooze: (thread) => void snoozeThread(thread, CLUB_LATER_SNOOZE_UNTIL),
    unsnooze: (thread) => void unsnoozeThread(thread),
    abandon: (thread) => confirmAbandonTask(() => void archiveThread(thread)),
    unarchive: (thread) => void unarchiveThread(thread),
  };

  const segmentButtons = (
    <View style={[styles.segments, { borderBottomColor: palette.hair }]}>
      {/* Fits all three segments in default sidebar/phone widths; scrolls only for very long locales. */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[
          styles.segmentsContent,
          paneRole === "sidebar" ? styles.segmentsContentSidebar : null,
        ]}
      >
        {segments.map((item) => (
          <Pressable
            key={item.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: segment === item.key }}
            onPress={() => {
              swipeableGroup.close();
              setHolding(null);
              if (segment !== item.key) setFilter("all");
              setSegment(item.key);
            }}
            style={[
              styles.segment,
              { borderBottomColor: segment === item.key ? palette.ink : "transparent" },
            ]}
          >
            <View style={styles.segmentLabelRow}>
              <Text
                numberOfLines={1}
                style={[
                  styles.segmentText,
                  paneRole === "sidebar" ? styles.segmentTextSidebar : null,
                  { color: segment === item.key ? palette.ink : palette.muted },
                ]}
              >
                {messages(item.title)}
                {item.key !== "completed" ? ` ${counts[item.key]}` : ""}
              </Text>
              {item.key === "completed" && completedUnread ? (
                <View
                  accessibilityLabel={gt("Has unread results")}
                  style={[styles.segmentUnreadDot, { backgroundColor: palette.unread }]}
                />
              ) : null}
            </View>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );

  const { scale: controlScale } = useAndroidControlSizing();
  const roundActionSize = searchFieldHeight(controlScale);
  const inCompactHeader = Platform.OS === "android" || paneRole === "sidebar";
  const filterButton = (
    <Menu
      actions={filters.map((item) => ({
        id: item.id,
        title: taskFilterTitle(item, messages),
        state: item.id === filter ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) => {
        const chosen = filters.find((item) => item.id === nativeEvent.event);
        if (chosen) {
          swipeableGroup.close();
          setHolding(null);
          setFilter(chosen.id);
        }
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Filter tasks")}
        accessibilityValue={{
          text: taskFilterTitle(
            filters.find((item) => item.id === filter) ?? allStatuses,
            messages,
          ),
        }}
        hitSlop={
          inCompactHeader && roundActionSize < (Platform.OS === "android" ? 48 : 44)
            ? Math.ceil(((Platform.OS === "android" ? 48 : 44) - roundActionSize) / 2)
            : undefined
        }
        style={[
          styles.filterButton,
          inCompactHeader
            ? [
                styles.roundHeaderButton,
                {
                  width: roundActionSize,
                  height: roundActionSize,
                  minWidth: roundActionSize,
                  minHeight: roundActionSize,
                  backgroundColor: palette.surfaceRaised,
                },
              ]
            : null,
        ]}
      >
        <SymbolView
          name={
            filter === "all"
              ? "line.3.horizontal.decrease"
              : "line.3.horizontal.decrease.circle.fill"
          }
          size={17}
          tintColor={palette.ink}
        />
      </Pressable>
    </Menu>
  );

  const connectionStatusLabel = useClubGlobalConnectionLabel();
  return (
    <View
      onTouchStart={swipeableGroup.handleContainerTouchStart}
      style={[styles.screen, { backgroundColor: palette.canvas }]}
    >
      <NativeStackScreenOptions
        optionsVersion={[palette.canvas, palette.ink, connectionStatusLabel, segment, filter, gt]}
        options={clubCompactTabHeaderOptions({
          identifier: "club-tasks-title",
          title: gt("Tasks"),
          statusLabel: connectionStatusLabel,
          palette,
          rightItems: () =>
            segment === "later"
              ? []
              : [{ type: "custom", identifier: "club-task-filter", element: filterButton }],
        })}
      />
      <ClubCompactTabHeader
        title={gt("Tasks")}
        statusLabel={connectionStatusLabel}
        palette={palette}
        right={segment === "later" ? null : filterButton}
      />
      <View
        style={[
          styles.stickyHeader,
          {
            // The in-tree header (Android, or the iOS split sidebar) already clears the status bar.
            paddingTop: Platform.OS === "android" || paneRole === "sidebar" ? 0 : barInset,
            backgroundColor: palette.canvas,
          },
        ]}
      >
        {segmentButtons}
        <SearchField
          autoFocus={false}
          className="mb-3 w-full"
          accessibilityLabel={gt("Search tasks")}
          placeholder={gt("Search tasks")}
          value={query}
          onChangeText={(value) => {
            setHolding(null);
            setQuery(value);
          }}
        />
      </View>
      <LegendList
        testID="club-ios-tasks"
        style={styles.listFlex}
        data={displayed}
        keyExtractor={(item) => item.key}
        estimatedItemSize={120}
        renderScrollComponent={renderTasksScrollView}
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.list}
        refreshing={refreshing}
        onRefresh={state.hasConnections ? () => void refresh() : undefined}
        {...scrollGateHandlers}
        ListEmptyComponent={
          initialLoading ? (
            <View
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel={gt("Syncing tasks")}
            >
              {[0, 1, 2, 3, 4, 5].map((index) => (
                <View
                  key={index}
                  style={[styles.card, styles.skeletonCard, { backgroundColor: palette.canvas }]}
                >
                  <View
                    style={[
                      styles.skeletonLine,
                      { width: "60%", backgroundColor: palette.surfaceRaised },
                    ]}
                  />
                  <View
                    style={[
                      styles.skeletonLine,
                      { width: "90%", backgroundColor: palette.surfaceRaised },
                    ]}
                  />
                  <View
                    style={[
                      styles.skeletonLine,
                      { width: "38%", backgroundColor: palette.surfaceRaised },
                    ]}
                  />
                </View>
              ))}
            </View>
          ) : (
            <View style={styles.empty}>
              <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                {query.trim() || filter !== "all"
                  ? gt("No tasks match the filter")
                  : segment === "completed"
                    ? gt("No completed tasks yet")
                    : segment === "later"
                      ? gt("No tasks set for later")
                      : gt("No tasks you're following")}
              </Text>
              {archived.error && segment === "completed" ? (
                <Text style={[styles.secondary, { color: palette.statusFailed }]}>
                  <T>Couldn't load past tasks right now</T>
                </Text>
              ) : null}
              {archived.error && segment === "completed" ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={archived.refresh}
                  style={styles.retryButton}
                >
                  <Text style={[styles.secondary, { color: palette.statusRunning }]}>
                    <T>Retry</T>
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )
        }
        renderItem={({ item, index }) => {
          const time = formatClubDisplayTime(item.timestamp, nowMs, "stamp");
          const previous = segment === "completed" ? displayed[index - 1] : undefined;
          const dateLabel =
            segment === "completed" &&
            (!previous ||
              new Date(previous.timestamp).toDateString() !==
                new Date(item.timestamp).toDateString())
              ? formatClubDisplayTime(item.timestamp, nowMs, "day")
              : null;

          if (item.kind === "hub") {
            const room = item.room;
            const indicator = hubRoomIndicators.get(room.id);
            return (
              <ClubHubTaskCard
                room={room}
                displayStatusKey={item.displayStatusKey}
                statusTone={item.statusTone}
                statusLabel={item.statusLabel}
                summary={item.summary}
                cardParticipants={item.cardParticipants}
                ownedAgentIds={ownedAgentIds}
                time={time}
                dateLabel={dateLabel}
                unread={isClubHubTaskUnread(room, {
                  currentUserId: hubUserId,
                  hasPendingApproval: indicator?.hasPendingApproval,
                })}
                groupName={room.parentRoomId ? (hubRoomNames.get(room.parentRoomId) ?? null) : null}
                hubUserId={hubUserId}
                visible={visible}
                swipeEnabled={swipeEnabled}
                swipeableGroup={swipeableGroup}
                onOpen={openHubTask}
              />
            );
          }

          const thread = item.thread;
          const canOperate =
            connectedEnvironmentIds.has(thread.environmentId) &&
            writableEnvironments.has(thread.environmentId);
          return (
            <ClubLocalTaskCard
              thread={thread}
              hubTask={item.hubTask}
              hubRoom={item.hubRoom}
              currentUserId={hubUserId}
              participants={item.participants}
              displayStatusKey={item.displayStatusKey}
              statusTone={item.statusTone}
              statusLabel={item.statusLabel}
              summary={item.summary}
              agents={item.agents}
              cardParticipants={item.cardParticipants}
              time={time}
              dateLabel={dateLabel}
              segment={segment}
              canOperate={canOperate}
              visible={visible}
              swipeEnabled={swipeEnabled}
              swipeableGroup={swipeableGroup}
              onOpen={openLocalTask}
              actions={localTaskActions}
            />
          );
        }}
      />
      <ThreadUndoNotice visible={visible} />
    </View>
  );
}

export interface ClubTaskCardFaceParticipant {
  readonly key: string;
  readonly kind: "user" | "agent";
  readonly environmentId: EnvironmentThreadShell["environmentId"] | null;
  readonly avatarId: string;
  readonly avatarUrl: string | null | undefined;
  readonly name: string;
}

/** 没有可用操作时不挂长按菜单，避免弹出空菜单。 */
function OptionalMenu(props: ComponentProps<typeof Menu>) {
  return props.actions.length > 0 ? <Menu {...props} /> : props.children;
}

const MAX_CARD_PARTICIPANTS = 3;

/** 所有废弃入口共用同一确认文案（与任务详情页一致）。 */
function confirmAbandonTask(onConfirm: () => void) {
  Dialog.confirm({ ...clubTaskAbandonConfirm(m), destructive: true, onConfirm });
}

/** 群任务状态写入失败时与群任务房内一致的错误提示。 */
function alertHubTaskFailure(title: string) {
  return (error: unknown) =>
    Dialog.alert(title, error instanceof Error ? error.message : m(msg("Try again later.")));
}

interface ClubTaskCardSwipeProps {
  readonly time: string;
  readonly dateLabel: string | null;
  readonly visible: boolean;
  readonly swipeEnabled: boolean;
  readonly swipeableGroup: ClubSwipeableController;
}

function ClubTaskDateHeader(props: { readonly label: string | null }) {
  const palette = useClubMobilePalette();
  if (!props.label) return null;
  return <Text style={[styles.date, { color: palette.muted }]}>{props.label}</Text>;
}

export function ClubTaskStatusLine(props: {
  readonly statusKey: DisplayStatusKey | null;
  readonly statusTone: StatusTone | null;
  readonly statusLabel: string | null;
  readonly active: boolean;
  readonly children?: ReactNode;
}) {
  const palette = useClubMobilePalette();
  if (!props.statusKey || !props.statusLabel || !props.statusTone) return null;
  return (
    <>
      <ClubTaskStatusIcon
        statusKey={props.statusKey}
        color={palette[props.statusTone]}
        size={13}
        active={props.active}
      />
      <Text style={[styles.status, { color: palette[props.statusTone] }]}>{props.statusLabel}</Text>
      {props.children}
    </>
  );
}

const ClubHubTaskCard = memo(function ClubHubTaskCard(
  props: ClubTaskCardSwipeProps & {
    readonly room: HubLocalRoomSummary;
    readonly displayStatusKey: DisplayStatusKey;
    readonly statusTone: StatusTone | null;
    readonly statusLabel: string | null;
    readonly summary: string;
    readonly cardParticipants: readonly ClubTaskCardParticipant[];
    readonly ownedAgentIds: ReadonlySet<string>;
    readonly unread: boolean;
    readonly groupName: string | null;
    readonly hubUserId: string | null;
    readonly onOpen: (room: HubLocalRoomSummary) => void;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const actionLabels = resolveTaskActionLabels(messages);
  const palette = useClubMobilePalette();
  const { room, hubUserId, ownedAgentIds, groupName, summary, unread, onOpen } = props;
  const relation = clubHubTaskRelation(room, hubUserId, ownedAgentIds);
  // 滑动与长按只展示当前用户有权执行的操作：发起方与负责 Agent 的 Owner 方同权。
  const taskActions = hubTaskPermissions(room, room.assigneeOwnerUserId, hubUserId);
  const acceptTask = () =>
    void completeClubHubTask(room.id).catch(alertHubTaskFailure(gt("Acceptance failed")));
  const reopenTask = () =>
    void setClubHubTaskStatus({
      roomId: room.id,
      taskStatus: "open",
      ...(room.taskStatus ? { expectedStatus: room.taskStatus } : {}),
    }).catch(alertHubTaskFailure(gt("Couldn't update task status")));
  const closeTask = () =>
    confirmAbandonTask(
      () =>
        void setClubHubTaskStatus({
          roomId: room.id,
          taskStatus: "closed",
          expectedStatus: "open",
        }).catch(alertHubTaskFailure(gt("Couldn't update task status"))),
    );
  const leftAction: ClubInboxSwipeAction | null = taskActions.accept
    ? {
        accessibilityLabel: gt("{action} {name}", { action: actionLabels.accept, name: room.name }),
        label: actionLabels.accept,
        icon: "checkmark",
        tone: "done",
        onPress: acceptTask,
      }
    : taskActions.reopen
      ? {
          accessibilityLabel: gt("{action} {name}", {
            action: actionLabels.reopen,
            name: room.name,
          }),
          label: actionLabels.reopen,
          icon: "arrow.uturn.backward",
          tone: "pin",
          onPress: reopenTask,
        }
      : null;
  const rightActions: ClubInboxSwipeAction[] = taskActions.close
    ? [
        {
          accessibilityLabel: gt("{action} {name}", {
            action: actionLabels.abandon,
            name: room.name,
          }),
          label: actionLabels.abandon,
          icon: "xmark",
          tone: "delete",
          onPress: closeTask,
        },
      ]
    : [];
  const taskCode = formatClubHubRoomTaskCode(room, messages);
  const menuActions = [
    ...(taskCode
      ? [
          {
            id: "copy-hub-task-code",
            title: gt("Copy code ({code})", { code: taskCode }),
            image: "number",
          },
        ]
      : []),
    { id: "copy-hub-task-id", title: gt("Copy task ID"), image: "doc.on.doc" },
    ...(taskActions.accept
      ? [{ id: "accept-hub-task", title: actionLabels.accept, image: "checkmark" }]
      : []),
    ...(taskActions.reopen
      ? [
          {
            id: "reopen-hub-task",
            title: actionLabels.reopen,
            image: "arrow.uturn.backward",
          },
        ]
      : []),
    ...(taskActions.close
      ? [
          {
            id: "close-hub-task",
            title: actionLabels.abandon,
            image: "xmark.circle",
            attributes: { destructive: true as const },
          },
        ]
      : []),
  ];
  const visibleParticipants = props.cardParticipants.slice(0, MAX_CARD_PARTICIPANTS);
  const relationLabel =
    relation === "assist" ? messages(CLUB_HUB_TASK_RELATION_MESSAGES.assist) : null;
  const groupLabel = groupName ?? null;
  const hasStatus = Boolean(props.displayStatusKey && props.statusLabel && props.statusTone);
  return (
    <View>
      <ClubTaskDateHeader label={props.dateLabel} />
      <ClubInboxSwipeable
        variant="row"
        enabled={props.swipeEnabled && (leftAction !== null || rightActions.length > 0)}
        resetKey={`hub:${room.id}:${room.taskStatus ?? "open"}`}
        surfaceColor={palette.canvas}
        leftAction={leftAction}
        rightActions={rightActions}
        swipeableGroup={props.swipeableGroup}
      >
        <OptionalMenu
          shouldOpenOnLongPress
          actions={menuActions}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "copy-hub-task-code" && taskCode)
              copyTextWithHaptic(taskCode);
            else if (nativeEvent.event === "copy-hub-task-id") copyTextWithHaptic(room.id);
            else if (nativeEvent.event === "accept-hub-task") acceptTask();
            else if (nativeEvent.event === "reopen-hub-task") reopenTask();
            else if (nativeEvent.event === "close-hub-task") closeTask();
          }}
        >
          <ClubTaskCardFace
            isHubTask
            taskNumber={room.taskNumber}
            taskCode={taskCode}
            title={room.name ?? gt("Task")}
            relationLabel={relationLabel}
            relationTone={relation === "assist" ? "waiting" : "neutral"}
            unread={unread}
            summary={summary}
            hasStatus={hasStatus}
            status={
              <ClubTaskStatusLine
                statusKey={props.displayStatusKey}
                statusTone={props.statusTone}
                statusLabel={props.statusLabel}
                active={props.visible}
              />
            }
            sourceLabel={groupLabel}
            time={props.time}
            participants={visibleParticipants.map((participant) => ({
              key: participant.key,
              kind: participant.kind,
              environmentId: null,
              avatarId: participant.id,
              avatarUrl: participant.avatarUrl,
              name: participant.name,
            }))}
            extraParticipantCount={Math.max(
              0,
              props.cardParticipants.length - visibleParticipants.length,
            )}
            accessibilityLabel={[
              room.taskNumber
                ? gt("Group task number {number}", { number: room.taskNumber })
                : gt("Group task"),
              unread ? gt("Unread") : gt("Read", { $context: "message state, already read" }),
              room.name,
              relationLabel,
              groupLabel,
              summary,
              props.statusLabel,
              ...props.cardParticipants.map((participant) => participant.name),
              props.time,
            ]
              .filter(Boolean)
              .join(gt(", ", { $context: "separator between accessibility label parts" }))}
            onPress={() => onOpen(room)}
          />
        </OptionalMenu>
      </ClubInboxSwipeable>
    </View>
  );
});

interface ClubLocalTaskActions {
  readonly settle: (thread: EnvironmentThreadShell) => void;
  readonly unsettle: (thread: EnvironmentThreadShell) => void;
  readonly snooze: (thread: EnvironmentThreadShell) => void;
  readonly unsnooze: (thread: EnvironmentThreadShell) => void;
  readonly abandon: (thread: EnvironmentThreadShell) => void;
  readonly unarchive: (thread: EnvironmentThreadShell) => void;
}

const ClubLocalTaskCard = memo(function ClubLocalTaskCard(
  props: ClubTaskCardSwipeProps & {
    readonly thread: EnvironmentThreadShell;
    readonly hubTask: LocalClubHubTaskMeta | null;
    readonly hubRoom: HubLocalRoomSummary | null;
    readonly currentUserId: string | null;
    readonly participants: ReadonlyArray<EnvironmentThreadShell> | undefined;
    readonly displayStatusKey: DisplayStatusKey | null;
    readonly statusTone: StatusTone | null;
    readonly statusLabel: string | null;
    readonly summary: string;
    readonly agents: readonly ClubTaskCardAgent[];
    readonly cardParticipants: readonly ClubTaskCardParticipant[];
    readonly segment: ClubTaskSegment;
    readonly canOperate: boolean;
    readonly onOpen: (thread: EnvironmentThreadShell) => void;
    readonly actions: ClubLocalTaskActions;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const actionLabels = resolveTaskActionLabels(messages);
  const palette = useClubMobilePalette();
  const { thread, participants, canOperate, actions, summary, onOpen } = props;
  const title = useOutreachTaskTitle(thread);
  const visibleParticipants = props.cardParticipants.slice(0, MAX_CARD_PARTICIPANTS);
  const extraParticipantCount = Math.max(
    0,
    props.cardParticipants.length - visibleParticipants.length,
  );
  const hasStatus = Boolean(props.displayStatusKey && props.statusLabel && props.statusTone);
  const isHubTask = props.hubTask !== null;
  const taskCode = isHubTask
    ? (props.hubTask?.taskCode ?? formatClubTaskCode("group", props.hubTask?.taskNumber, messages))
    : formatClubTaskCode("local", thread.source.taskNumber, messages);
  const attentionParticipant = resolveClubTaskAttentionParticipant(thread, participants);
  const attentionAgentId = attentionParticipant?.club?.agentId;
  const attentionAgentName = attentionParticipant
    ? ((attentionAgentId
        ? props.agents.find((agent) => agent.agentId === attentionAgentId)?.name
        : undefined) ??
      attentionParticipant.title ??
      null)
    : null;
  const sourceLabel = isHubTask
    ? attentionAgentName && props.hubTask?.groupName
      ? `${attentionAgentName} · ${props.hubTask.groupName}`
      : (attentionAgentName ?? props.hubTask?.groupName ?? null)
    : (attentionAgentName ?? props.agents[0]?.name ?? null);
  const unread = isClubLocalTaskUnread(thread, participants, {
    hubRoom: props.hubRoom,
    currentUserId: props.currentUserId,
  });
  const pinned = thread.pinnedAt !== null;
  const archivedTask = thread.archivedAt !== null;
  const accepted = thread.settledOverride === "settled";
  const snoozed = isClubTaskLaterSnoozed(thread);
  const canAccept = canOperate && !archivedTask;

  const leftAction: ClubInboxSwipeAction | null = !canOperate
    ? null
    : archivedTask || accepted
      ? {
          accessibilityLabel: gt("{action} {name}", {
            action: actionLabels.reopen,
            name: title,
          }),
          label: actionLabels.reopen,
          icon: "arrow.uturn.backward",
          tone: "pin",
          onPress: () => (archivedTask ? actions.unarchive(thread) : actions.unsettle(thread)),
        }
      : snoozed
        ? {
            accessibilityLabel: gt("{action} {name}", {
              action: actionLabels.unsnooze,
              name: title,
            }),
            label: gt("Follow"),
            icon: "bell.badge",
            tone: "pin",
            onPress: () => actions.unsnooze(thread),
          }
        : {
            accessibilityLabel: gt("{action} {name}", {
              action: actionLabels.accept,
              name: title,
            }),
            label: actionLabels.accept,
            icon: "checkmark",
            tone: "done",
            onPress: () => actions.settle(thread),
          };

  const rightActions: ClubInboxSwipeAction[] =
    canOperate && !archivedTask && !accepted
      ? [
          ...(!snoozed
            ? [
                {
                  accessibilityLabel: gt("{action} {name}", {
                    action: actionLabels.snooze,
                    name: title,
                  }),
                  label: actionLabels.snooze,
                  icon: "clock" as const,
                  tone: "later" as const,
                  onPress: () => actions.snooze(thread),
                },
              ]
            : []),
          {
            accessibilityLabel: gt("{action} {name}", {
              action: actionLabels.abandon,
              name: title,
            }),
            label: actionLabels.abandon,
            icon: "xmark" as const,
            tone: "delete" as const,
            onPress: () => actions.abandon(thread),
          },
        ]
      : [];

  const menuActions = [
    ...(canAccept
      ? [
          accepted
            ? {
                id: "unsettle",
                title: actionLabels.reopen,
                image: "arrow.uturn.backward",
              }
            : { id: "settle", title: actionLabels.accept, image: "checkmark" },
        ]
      : []),
    ...(canOperate && !archivedTask && !accepted
      ? [
          {
            id: "toggle-later",
            title: snoozed ? actionLabels.unsnooze : actionLabels.snooze,
            image: snoozed ? "bell" : "clock",
          },
          {
            id: "close-task",
            title: actionLabels.abandon,
            image: "xmark.circle",
            attributes: { destructive: true },
          },
        ]
      : []),
    ...(canOperate && archivedTask
      ? [
          {
            id: "reopen-task",
            title: actionLabels.reopen,
            image: "arrow.uturn.backward",
          },
        ]
      : []),
    ...(taskCode
      ? [
          {
            id: "copy-code",
            title: gt("Copy code ({code})", { code: taskCode }),
            image: "number",
          },
        ]
      : []),
    {
      id: "copy-id",
      title:
        isHubTask && props.hubTask?.hubRoomId
          ? gt("Copy task ID")
          : gt("Copy thread ID", { $context: "Club task menu" }),
      image: "doc.on.doc",
    },
    { id: "copy", title: gt("Copy link"), image: "link" },
  ];

  return (
    <View>
      <ClubTaskDateHeader label={props.dateLabel} />
      <ClubInboxSwipeable
        variant="row"
        enabled={props.swipeEnabled && canOperate}
        resetKey={`local:${thread.environmentId}:${thread.id}:${props.segment}:${archivedTask ? "a" : "0"}:${accepted ? "s" : "0"}:${snoozed ? "z" : "0"}`}
        surfaceColor={pinned ? palette.pinnedRow : palette.canvas}
        leftAction={leftAction}
        rightActions={rightActions}
        swipeableGroup={props.swipeableGroup}
      >
        <Menu
          shouldOpenOnLongPress
          actions={menuActions}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "copy-code") {
              if (taskCode) copyTextWithHaptic(taskCode);
            } else if (nativeEvent.event === "copy-id") {
              copyTextWithHaptic(
                isHubTask && props.hubTask?.hubRoomId ? props.hubTask.hubRoomId : thread.id,
              );
            } else if (nativeEvent.event === "copy") {
              copyTextWithHaptic(
                hostedThreadLink({ environmentId: thread.environmentId, threadId: thread.id }),
              );
            } else if (nativeEvent.event === "settle" && canAccept) {
              actions.settle(thread);
            } else if (nativeEvent.event === "unsettle" && canAccept) {
              actions.unsettle(thread);
            } else if (nativeEvent.event === "toggle-later" && canOperate) {
              if (snoozed) actions.unsnooze(thread);
              else actions.snooze(thread);
            } else if (nativeEvent.event === "close-task" && canOperate) {
              actions.abandon(thread);
            } else if (nativeEvent.event === "reopen-task" && canOperate) {
              actions.unarchive(thread);
            }
          }}
        >
          <ClubTaskCardFace
            isHubTask={isHubTask}
            pinned={pinned}
            taskNumber={
              isHubTask ? (props.hubTask?.taskNumber ?? null) : (thread.source.taskNumber ?? null)
            }
            taskCode={taskCode}
            title={title}
            relationLabel={
              props.hubTask?.relation === "assist"
                ? messages(CLUB_HUB_TASK_RELATION_MESSAGES.assist)
                : null
            }
            relationTone={props.hubTask?.relation === "assist" ? "waiting" : "neutral"}
            unread={unread}
            summary={summary}
            hasStatus={hasStatus}
            status={
              <ClubTaskStatusLine
                statusKey={props.displayStatusKey}
                statusTone={props.statusTone}
                statusLabel={props.statusLabel}
                active={props.visible}
              >
                <TaskElapsed task={thread} participants={participants} visible={props.visible} />
              </ClubTaskStatusLine>
            }
            sourceLabel={sourceLabel}
            time={props.time}
            participants={visibleParticipants.map((participant) => ({
              key: participant.key,
              kind: participant.kind,
              environmentId: participant.kind === "agent" ? thread.environmentId : null,
              avatarId: participant.id,
              avatarUrl: participant.avatarUrl,
              name: participant.name,
            }))}
            extraParticipantCount={extraParticipantCount}
            accessibilityLabel={[
              props.hubTask
                ? props.hubTask.taskNumber !== undefined
                  ? gt("Group task number {number}", { number: props.hubTask.taskNumber })
                  : gt("Group task")
                : thread.source.taskNumber
                  ? gt("Task number {number}", { number: thread.source.taskNumber })
                  : gt("Task"),
              unread ? gt("Unread") : null,
              title,
              props.hubTask?.relation === "assist"
                ? messages(CLUB_HUB_TASK_RELATION_MESSAGES.assist)
                : null,
              sourceLabel,
              summary,
              props.statusLabel,
              ...props.cardParticipants.map((participant) => participant.name),
              props.time,
            ]
              .filter(Boolean)
              .join(gt(", ", { $context: "separator between accessibility label parts" }))}
            onPress={() => onOpen(thread)}
          />
        </Menu>
      </ClubInboxSwipeable>
    </View>
  );
});

/** 本地任务与群任务共用的行外观：编号徽标、标题、预览、状态、来源、时间与协同头像并排。 */
export function ClubTaskCardFace(props: {
  readonly isHubTask: boolean;
  readonly pinned?: boolean;
  readonly surfaceColor?: string;
  /** 本地任务编号或群任务的兜底 Hub taskNumber。 */
  readonly taskNumber: number | null;
  /** 已格式化的权威编号（如 `CLUB-16`），优先于 taskNumber 展示。 */
  readonly taskCode?: string | null;
  readonly title: string;
  readonly relationLabel?: string | null;
  /** 「协办」用等待色浅底、「我发起」用中性灰，对齐桌面端 warning / secondary。 */
  readonly relationTone?: "waiting" | "neutral";
  readonly unread: boolean;
  readonly summary: string;
  readonly hasStatus: boolean;
  readonly status: ReactNode;
  /** 群任务显示群名，私聊任务显示私聊 Agent 名，群内上下文可省略。 */
  readonly sourceLabel?: string | null;
  readonly time: string;
  readonly participants: readonly ClubTaskCardFaceParticipant[];
  readonly extraParticipantCount: number;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const palette = useClubMobilePalette();
  const { unread } = props;
  const taskCode =
    props.taskCode?.trim() ||
    formatClubTaskCode(props.isHubTask ? "group" : "local", props.taskNumber, messages);
  const baseBackgroundColor = props.pinned
    ? palette.pinnedRow
    : (props.surfaceColor ?? palette.canvas);
  const hasFoot =
    props.hasStatus ||
    Boolean(props.sourceLabel) ||
    props.participants.length > 0 ||
    Boolean(props.time);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: pressed ? palette.surfaceOverlay : baseBackgroundColor,
        },
      ]}
    >
      {() => (
        <>
          <View style={styles.titleLine}>
            {/* 编号标签内联在标题开头，标题折行从行首开始，不缩进。 */}
            <Text
              numberOfLines={2}
              style={[
                styles.title,
                {
                  color: unread ? palette.ink : palette.muted,
                  fontWeight: unread ? "600" : "500",
                },
              ]}
            >
              {props.isHubTask ? (
                <ClubHubTaskCodePill code={taskCode ?? gt("Group task")} inlineInText />
              ) : taskCode !== null ? (
                <View style={[styles.numberPill, { backgroundColor: palette.taskBadgeBg }]}>
                  <Text style={[styles.hubNumberText, { color: palette.taskBadgeInk }]}>
                    {taskCode}
                  </Text>
                </View>
              ) : null}
              {props.isHubTask || taskCode !== null ? " " : null}
              {props.title}
            </Text>
            {props.relationLabel ? (
              <View
                style={[
                  styles.relationBadge,
                  {
                    backgroundColor:
                      props.relationTone === "waiting"
                        ? palette.statusWaitingBg
                        : palette.surfaceRaised,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.number,
                    {
                      color:
                        props.relationTone === "waiting" ? palette.statusWaiting : palette.muted,
                    },
                  ]}
                >
                  {props.relationLabel}
                </Text>
              </View>
            ) : null}
          </View>
          {props.summary ? (
            <Text
              numberOfLines={2}
              style={[
                styles.secondary,
                { color: unread ? palette.body : palette.muted, opacity: unread ? 1 : 0.85 },
              ]}
            >
              {props.summary}
            </Text>
          ) : null}
          {hasFoot ? (
            <View style={styles.foot}>
              <View style={styles.source}>
                {props.status}
                {props.sourceLabel ? (
                  <Text
                    numberOfLines={1}
                    style={[styles.meta, styles.group, { color: palette.muted }]}
                  >
                    {props.hasStatus ? `· ${props.sourceLabel}` : props.sourceLabel}
                  </Text>
                ) : null}
              </View>
              <View style={styles.footRight}>
                {props.time ? (
                  <Text
                    style={[
                      styles.meta,
                      styles.time,
                      { color: palette.muted, fontVariant: ["tabular-nums"] },
                    ]}
                  >
                    {props.time}
                  </Text>
                ) : null}
                {props.participants.length > 0 ? (
                  <View style={styles.avatarRow}>
                    {props.participants.map((participant) => (
                      <ClubAvatar
                        key={participant.key}
                        environmentId={participant.environmentId}
                        avatarId={participant.avatarId}
                        avatarUrl={participant.avatarUrl}
                        name={participant.name}
                        size={22}
                        fontSize={10}
                      />
                    ))}
                    {props.extraParticipantCount > 0 ? (
                      <View
                        style={[
                          styles.avatarOverflow,
                          {
                            backgroundColor: palette.surfaceRaised,
                          },
                        ]}
                      >
                        <Text style={[styles.avatarOverflowText, { color: palette.muted }]}>
                          {`+${props.extraParticipantCount}`}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </View>
          ) : null}
        </>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  stickyHeader: { paddingHorizontal: 16, zIndex: 2 },
  listFlex: { flex: 1 },
  list: { paddingBottom: 92 },
  skeletonCard: { minHeight: 112, justifyContent: "space-between" },
  skeletonLine: { height: 12, borderRadius: 6 },
  retryButton: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  date: {
    fontSize: CLUB_FONT_SIZE.label,
    lineHeight: 18,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  segments: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    marginBottom: 12,
  },
  segmentsContent: { flexDirection: "row", gap: 20 },
  segmentsContentSidebar: { flexGrow: 1, justifyContent: "space-between", gap: 10 },
  segment: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    justifyContent: "center",
    borderBottomWidth: 2,
  },
  segmentLabelRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  segmentUnreadDot: { width: 6, height: 6, borderRadius: 3 },
  segmentText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  segmentTextSidebar: { fontSize: CLUB_FONT_SIZE.label },
  filterButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    minWidth: Platform.OS === "android" ? 48 : 44,
    justifyContent: "center",
    alignItems: "center",
  },
  roundHeaderButton: { borderRadius: 9999 },
  card: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 4,
  },
  titleLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  title: { flex: 1, minWidth: 0, fontSize: CLUB_FONT_SIZE.body, lineHeight: 22, fontWeight: "600" },
  secondary: { fontSize: CLUB_FONT_SIZE.footnote, lineHeight: 20 },
  meta: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16 },
  time: { flexShrink: 0 },
  group: { flexShrink: 1, minWidth: 0 },
  relationBadge: {
    borderRadius: 999,
    overflow: "hidden",
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    flexShrink: 0,
  },
  number: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  numberPill: {
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    transform: [{ translateY: 2 }],
  },
  hubNumberText: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  foot: { marginTop: 8, flexDirection: "row", alignItems: "center", gap: 8 },
  footRight: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  source: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 },
  avatarRow: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  avatarOverflow: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarOverflowText: {
    fontSize: CLUB_FONT_SIZE.micro,
    lineHeight: 14,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  status: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16, fontWeight: "600" },
  empty: { minHeight: 220, justifyContent: "center", alignItems: "center", gap: 8 },
  emptyTitle: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 22, fontWeight: "600" },
});
