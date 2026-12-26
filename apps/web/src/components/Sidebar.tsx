import { clubMemberDirectoryScope } from "@t3tools/client-runtime/club-member-directory";
import {
  changeClubTaskStatus,
  collectClubLocalRuntimePendingApprovals,
  collectClubTaskSearchParticipantNames,
  collectOwnedClubAgentIds,
  extractClubHubTaskRoomId,
  filterPersonalClubHubTasks,
  formatClubHubRoomTaskCode,
  formatClubTaskCode,
  hubRoomDisplayName,
  resolveLocalClubHubTaskMeta,
} from "@t3tools/client-runtime/club-hub-tasks";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, msg, useGT, useMessages } from "gt-react";
import { m } from "../i18n/messages";
import { ClubAccountContext } from "../club/ClubAccountContext";
import { ClubAgentInboxRows } from "../club/ClubAgentSetup";
import { ClubInboxEmptyState } from "../club/ClubConversationDialogs";
import { ClubGroupInboxRow } from "../club/ClubGroupConversation";
import { ClubPublicRoomResults } from "../club/ClubPublicRoomResults";
import { ClubInboxSearchResultRow } from "../club/ClubInboxSearchResultRow";
import { useOwnedClubRuntimeFilter } from "../club/useOwnedClubRuntimeFilter";
import { openClubHubTask, SortableClubHubTaskCard } from "../club/ClubTaskList";
import {
  setClubHubRoomPrefs,
  setClubHubTaskStatus,
  useClubHubActiveStreamRoomIds,
  useClubHubApprovals,
  useClubHubHasSession,
  useClubHubOffline,
  useClubHubRooms,
  useClubHubRoomsLoaded,
  useClubHubState,
} from "../club/clubHubStore";
import { resolveLocalGroupAvatarMembers } from "@t3tools/client-runtime/club-local-group";
import { ClubTaskTabs } from "../club/ClubTaskTabs";
import { useClubZoomMode } from "../club/clubZoomMode";
import {
  isZoomAllowedHubRoom,
  matchesZoomTaskScope,
  resolveZoomProject,
} from "../club/clubZoomMode.logic";
import { useZoomSelectableProjects } from "../club/ClubZoomProjectPicker";
import { useClubArchivedTasks } from "../club/useClubArchivedTasks";
import { useOpenClubAgentDm } from "../club/useOpenClubAgentDm";
import { resolveClubThreadTitle } from "@t3tools/shared/clubThreadTitle";
import { formatClubDisplayTime } from "@t3tools/shared/clubDisplayTime";
import {
  buildClubTaskRows,
  CLUB_LATER_SNOOZE_UNTIL,
  clubTaskFeedbackAt,
  clubTaskFinishedAt,
  clubTaskParticipantKey,
  clubTaskSegment,
  clubTaskVisibleMessage,
  collectClubTaskParticipantsMap,
  compareClubTaskRowsDesc,
  compareClubTaskTimestampsDesc,
  isClubTaskUnstarted,
  isInitiatedClubHubTaskCompletedUnread,
  isTopLevelClubTask,
  resolveClubHubTaskActivityTimestamp,
  resolveClubTaskAttentionParticipant,
  type ClubTaskSegment,
} from "../club/clubTaskState";
import { attachSidebarTree } from "../lib/sidebarTree";
import { applyClubTaskFinishExit, useClubWorkspaceLayout } from "../club/ClubWorkspaceLayout";
import { isClubThreadHidden, useUiStateStore } from "../uiStateStore";
import * as DateTime from "effect/DateTime";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import {
  DndContext,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  asLaunchingThread,
  createInboxReturnTracker,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  nextShownOrder,
  type EnvironmentThreadSearchMatch,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  resolveListedAncestorThreadRef,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";

import { ChevronDownIcon } from "lucide-react";
import {
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { type AnyRouter, useRouter } from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  projectGroupsSpanEnvironments,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  useAcknowledgeThreadWoke,
  useThreadActions,
} from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useNowMinute, useNowMinuteMs } from "../hooks/useNowMinute";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readThreadShell,
  useDelegatedUnderParent,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { cn } from "~/lib/utils";
import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  canMarkThreadUnread,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";
import {
  applySidebarThreadDrop,
  filterSidebarV2VisibleThreads,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  firstValidTimestampMs,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarThreadDrop,
  resolveAdjacentThreadId,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarThreadSection,
  resolveSidebarReorderableThreadKeys,
  searchSidebarThreads,
  shouldNavigateAfterThreadPark,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  useSnoozeWakeClock,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  type SidebarListItem,
  type SidebarSection,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import { type SidebarRouteReveal, useActiveRowReveal } from "./sidebar/routeReveal";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { SidebarContent, SidebarGroup, useSidebarMobile } from "./ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import { ClubMembersList } from "../club/ClubMembersList";
import {
  filterClubSidebarThreads,
  orderClubInboxSearchResults,
  resolveClubSidebarActiveThreadKey,
  resolveClubSidebarPanel,
  searchClubInbox,
  type ClubInboxSearchResult,
} from "../club/clubSidebarMode";
import { TooltipProvider } from "./ui/tooltip";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../composerDraftStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  SidebarSearchResultRow,
  SortableClubInboxRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import { SidebarDragBoundary, SidebarSectionPlaceholder } from "./sidebar/SidebarListMarkers";
import { SidebarDraftBlock } from "./sidebar/SidebarDraftBlock";

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Rows call the strategy only while dragging, so between drags one fixed strategy keeps them still.
const IDLE_SORTING_STRATEGY = () => null;

// Resolve providers per environment because default instance ids collide across environments.
const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_SERVER_MATCH_MAP: ReadonlyMap<string, EnvironmentThreadSearchMatch> = new Map();

const SETTLED_TAIL_INITIAL_COUNT = 10;
const SETTLED_TAIL_PAGE_COUNT = 25;

const inboxReturns = createInboxReturnTracker();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // Snooze wakes, the queued-turn grace and the Working shelf's exit grace depend
  // on the clock, so the minute tick, the precise snooze-wake tick and the inbox
  // tracker's expiry version are inputs: a new key repartitions.
  readonly clockKey: string;
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function sortClubActiveTasks(
  tasks: readonly EnvironmentThreadShell[],
  timestampOf: (task: EnvironmentThreadShell) => string = clubTaskFeedbackAt,
): EnvironmentThreadShell[] {
  return [...tasks].sort(
    (left, right) =>
      compareClubTaskTimestampsDesc(timestampOf(left), timestampOf(right)) ||
      threadShellKey(right).localeCompare(threadShellKey(left)),
  );
}

function partitionClubThreads(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly sortActive: (threads: readonly EnvironmentThreadShell[]) => EnvironmentThreadShell[];
}) {
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  for (const thread of input.threads) {
    const key = threadShellKey(thread);
    if (input.optimisticDrop?.key === key) {
      const projected = applySidebarThreadDrop(
        thread,
        input.optimisticDrop.section,
        input.optimisticDrop.occurredAt,
        input.optimisticDrop.assignedKeys.get(key),
      );
      (input.optimisticDrop.section === "pinned" ? pinned : active).push(projected);
    } else {
      (thread.pinnedAt !== null ? pinned : active).push(thread);
    }
  }
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive = input.sortActive(active);
  return {
    pinnedThreads:
      input.optimisticDrop?.section !== "pinned" || input.optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: input.optimisticDrop.order,
            getId: threadShellKey,
          }),
    activeThreads:
      input.optimisticDrop?.section !== "active" || input.optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: input.optimisticDrop.order,
            getId: threadShellKey,
          }),
  };
}

const NO_DRAGGED_ORDER: readonly string[] = [];
const NO_DRAGGED_ORDERS: {
  readonly settledOrder: readonly string[];
  readonly activeOrder: readonly string[] | undefined;
} = { settledOrder: NO_DRAGGED_ORDER, activeOrder: undefined };

function resolveDraggedOrders(input: {
  readonly drag: { readonly activeKey: string; readonly occurredAt: string };
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
}): typeof NO_DRAGGED_ORDERS {
  const { drag, threadByKey, settledThreads, activeThreads, workingShelfEnabled } = input;
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDERS;
  const others = (list: readonly EnvironmentThreadShell[]) =>
    list.filter((candidate) => threadShellKey(candidate) !== drag.activeKey);
  return {
    settledOrder: sortSettledThreads([
      ...others(settledThreads),
      applySidebarThreadDrop(thread, "settled", drag.occurredAt),
    ]).map(threadShellKey),
    activeOrder: workingShelfEnabled
      ? sortInboxThreadsByReturn(
          [...others(activeThreads), applySidebarThreadDrop(thread, "active", drag.occurredAt)],
          inboxReturns.returnedAt,
        ).map(threadShellKey)
      : undefined,
  };
}

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs.
function useSidebarThreads(input: {
  readonly projectScopeKey: string | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
}) {
  const {
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads,
    delegatedUnderParent,
    routeRowThreadKey,
  } = input;
  const workingShelfEnabled = useClientSettings((s) => s.sidebarWorkingShelfEnabled);
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  const nowMinute = useNowMinute();
  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeClock = useSnoozeWakeClock(threads);
  const [settledTail, setSettledTail] = useState({
    scopeKey: projectScopeKey,
    count: SETTLED_TAIL_INITIAL_COUNT,
  });
  if (settledTail.scopeKey !== projectScopeKey) {
    setSettledTail({ scopeKey: projectScopeKey, count: SETTLED_TAIL_INITIAL_COUNT });
  }
  const settledVisibleCount =
    settledTail.scopeKey === projectScopeKey ? settledTail.count : SETTLED_TAIL_INITIAL_COUNT;

  const partition = partitionSidebarThreads({
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend: false,
    clockKey: `${nowMinute}:${snoozeWakeClock}:${inboxReturnsVersion}`,
  });

  const { pinnedThreads, activeThreads, workingThreads, snoozedThreads, settledThreads } =
    partition;
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes([...serverConfigs.keys()], scopedProjectKeys),
    expanded: true,
    visibleCount: settledVisibleCount,
  });
  const listedSettledThreads = settledThreads.filter(olderSettledShelf.isListed);
  useOlderSettledShelfGrowth(olderSettledShelf, listedSettledThreads);
  const settledCount =
    settledThreads.length + olderSettledShelf.unloadedCount(partition.visibleThreads);
  const visibleSettledThreads = (() => {
    const visible = listedSettledThreads.slice(0, settledVisibleCount);
    if (
      routeRowThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === routeRowThreadKey)
    ) {
      const routeThread = settledThreads.find(
        (thread) => threadShellKey(thread) === routeRowThreadKey,
      );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible.length === settledThreads.length ? settledThreads : visible;
  })();
  const renderedSettledThreads = visibleSettledThreads;
  const visibleSnoozedThreads = snoozedThreads;
  const visibleWorkingThreads = workingThreads;
  const orderedThreads = [
    ...pinnedThreads,
    ...activeThreads,
    ...visibleWorkingThreads,
    ...visibleSnoozedThreads,
    ...renderedSettledThreads,
  ];
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [pinnedThreads, "pinned"],
    [activeThreads, "active"],
    [workingThreads, "working"],
    [snoozedThreads, "snoozed"],
    [settledThreads, "settled"],
  ] as const) {
    for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
  }
  return {
    ...partition,
    threads,
    workingShelfEnabled,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
    showMoreSettled: () =>
      setSettledTail((current) => ({
        scopeKey: current.scopeKey,
        count: current.count + SETTLED_TAIL_PAGE_COUNT,
      })),
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
    snoozedThreadKeys: new Set(snoozedThreads.map(threadShellKey)),
    sectionByThreadKey,
    pinnedKeys: pinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    pinnedKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
    ),
    activeKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
    ),
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend,
  } = input;
  const preciseNow = new Date().toISOString();
  const visible = filterSidebarV2VisibleThreads(threads, scopedProjectKeys, delegatedUnderParent);
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: visible,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  for (const thread of visible) {
    const configLoaded = serverConfigs.has(thread.environmentId);
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (optimisticDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(
        optimisticDrop.clearsSnooze
          ? projected
          : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
      );
    } else {
      const section = resolveSidebarThreadSection({
        snoozed: configLoaded && effectiveSnoozed(thread, { now: preciseNow }),
        settled: configLoaded && thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "snoozed"
        ? snoozed
        : section === "settled"
          ? settled
          : section === "pinned"
            ? pinned
            : inbox(thread)
      ).push(thread);
    }
  }
  // Availability gates dragging only; sorting must stay consistent across clients.
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive = sortActiveBySend
    ? sortWorkingThreadsBySend(active)
    : workingShelfEnabled
      ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
      : sortThreadsForSidebar(active);
  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    workingThreads: sortWorkingThreadsBySend(working),
    snoozedThreads: snoozed.toSorted(
      (left, right) =>
        firstValidTimestampMs(left.snoozedUntil ?? null) -
        firstValidTimestampMs(right.snoozedUntil ?? null),
    ),
    settledThreads: sortSettledThreads(settled),
    visibleThreads: visible,
    snoozeNow: preciseNow,
  };
}

/** The sidebar's scope per environment: the scoped projects there, or every project. */
function olderSettledScopes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  scopedProjectKeys: ReadonlySet<string> | null,
): ReadonlyArray<OlderSettledScope> {
  if (scopedProjectKeys === null) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId) => {
    const prefix = `${environmentId}:`;
    const projectIds = [...scopedProjectKeys].flatMap((key) =>
      key.startsWith(prefix) ? [ProjectId.make(key.slice(prefix.length))] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly now: string;
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, now } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection = effectiveSnoozed(thread, { now })
    ? "snoozed"
    : thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    if (
      canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
    ) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups() {
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useServerConfigs();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjects.map(
        (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
      ),
    ),
  );
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
  };
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  return threads.every((thread) =>
    readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  if (canOperateThreads(threads)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

const SIDEBAR_DRAG_DISTANCE = 6;

// dnd-kit's 20% edge zone at full speed runs the list away while the pointer rests near the bottom.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const gt = useGT();
  const resolveRoomText = useMessages();
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
  } = useSidebarLookups();
  const delegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy path"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy branch"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy thread ID"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const newThreadContext = useHandleNewThread();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  // Hold dropped rows until server placement is confirmed; block another pickup from replacing the hold.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [localTaskSegment, setLocalTaskSegment] = useState<ClubTaskSegment>("following");
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const dragLabelOffsetRef = useRef(0);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const prevZoomMotionScopeRef = useRef<string | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    readonly contextDrag: boolean;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const dragScrollRef = useRef<{ readonly viewport: Element; readonly top: number } | null>(null);
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  const projectScopeKey = null;
  const scopedProjectKeys: ReadonlySet<string> | null = null;
  const clubLayout = useClubWorkspaceLayout();
  const taskSegment = clubLayout?.taskSegment ?? localTaskSegment;
  const setTaskSegment = (segment: ClubTaskSegment) => {
    if (clubLayout) {
      clubLayout.setTaskSegment(segment);
      if (segment === "insights") clubLayout.clearSelectedTask();
    } else {
      setLocalTaskSegment(segment);
    }
  };
  const clubTaskMode = clubLayout?.navigationMode === "tasks";
  const clubMembersMode = clubLayout?.navigationMode === "members";
  const clubInboxMode = clubLayout !== null && clubLayout.navigationMode === "messages";
  const zoomMode = useClubZoomMode();
  const zoomSelectableProjects = useZoomSelectableProjects();
  const zoomProject = resolveZoomProject(zoomSelectableProjects, zoomMode);
  const [zoomSearchOpen, setZoomSearchOpen] = useState(false);
  if (!zoomMode.enabled && zoomSearchOpen) {
    setZoomSearchOpen(false);
    setThreadSearchQuery("");
    setSearchHighlightKey(null);
  }
  const clubAccount = use(ClubAccountContext);
  const openClubAgentDm = useOpenClubAgentDm();
  const hubState = useClubHubState();
  const hasHubSession = useClubHubHasSession();
  const hubRooms = useClubHubRooms();
  const hubOffline = useClubHubOffline();
  const hubRoomsLoaded = useClubHubRoomsLoaded();
  const activeStreamRoomIds = useClubHubActiveStreamRoomIds();
  const taskNowMs = useNowMinuteMs();
  const hubApprovals = useClubHubApprovals();
  const ownedEnvironmentIds = useEnvironmentsWithScope(
    [...serverConfigs.keys()].map((environmentId) => ({ environmentId })),
    AuthSettingsWriteScope,
  );
  const ownedClubAgentIds = collectOwnedClubAgentIds(serverConfigs, ownedEnvironmentIds);
  const hiddenClubThreads = useUiStateStore((state) => state.hiddenClubThreads);
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const allThreads = useQuietThreadShells(isSearchingThreads);
  const pendingHubApprovalsByAgentId = new Map<string, Array<(typeof hubApprovals)[number]>>();
  const pendingHubApprovalsByRoomId = new Map<string, number>();
  const pendingHubApprovalsByTaskRoomId = new Map<string, number>();
  if (!zoomMode.enabled) {
    for (const approval of hubApprovals) {
      if (approval.status !== "pending") continue;
      const list = pendingHubApprovalsByAgentId.get(approval.agentId);
      if (list) list.push(approval);
      else pendingHubApprovalsByAgentId.set(approval.agentId, [approval]);
      pendingHubApprovalsByRoomId.set(
        approval.roomId,
        (pendingHubApprovalsByRoomId.get(approval.roomId) ?? 0) + 1,
      );
      if (approval.taskRoomId) {
        pendingHubApprovalsByTaskRoomId.set(
          approval.taskRoomId,
          (pendingHubApprovalsByTaskRoomId.get(approval.taskRoomId) ?? 0) + 1,
        );
      }
    }
    const localRuntimeApprovals = collectClubLocalRuntimePendingApprovals(
      allThreads,
      hubRooms,
      ownedRuntimeFilter,
    );
    for (const [roomId, count] of localRuntimeApprovals.pendingCountByRoomId) {
      pendingHubApprovalsByRoomId.set(
        roomId,
        (pendingHubApprovalsByRoomId.get(roomId) ?? 0) + count,
      );
      pendingHubApprovalsByTaskRoomId.set(
        roomId,
        (pendingHubApprovalsByTaskRoomId.get(roomId) ?? 0) + count,
      );
    }
  }
  const rawClubThreads = clubLayout
    ? filterClubSidebarThreads(allThreads, clubLayout.navigationMode)
    : allThreads;
  const threads =
    clubTaskMode && zoomMode.enabled
      ? rawClubThreads.filter((thread) => matchesZoomTaskScope(thread, zoomProject))
      : rawClubThreads;
  const isInboxThreadHidden = (thread: EnvironmentThreadShell) => {
    const key = threadShellKey(thread);
    const message = thread.source.latestVisibleMessage;
    return isClubThreadHidden(
      hiddenClubThreads?.[key],
      message
        ? {
            messageId: message.id,
            createdAt: DateTime.formatIso(message.createdAt ?? message.updatedAt),
          }
        : undefined,
    );
  };
  const inboxThreads = clubInboxMode
    ? threads.filter((thread) => {
        const agentId = thread.club?.kind === "dm" ? thread.club.agentId : undefined;
        if (agentId && (pendingHubApprovalsByAgentId.get(agentId)?.length ?? 0) > 0) {
          return true;
        }
        return !isInboxThreadHidden(thread);
      })
    : [];
  const inboxMessageAt = (thread: EnvironmentThreadShell) => {
    const baseAt = thread.source.latestVisibleMessage
      ? DateTime.toEpochMillis(
          thread.source.latestVisibleMessage.createdAt ??
            thread.source.latestVisibleMessage.updatedAt,
        )
      : Date.parse(thread.createdAt);
    const agentId = thread.club?.kind === "dm" ? thread.club.agentId : undefined;
    const approvals = agentId ? pendingHubApprovalsByAgentId.get(agentId) : undefined;
    if (!approvals || approvals.length === 0) return baseAt;
    let latest = baseAt;
    for (const approval of approvals) {
      const createdAt = Date.parse(approval.createdAt);
      if (Number.isFinite(createdAt) && createdAt > latest) latest = createdAt;
    }
    return latest;
  };
  const inboxName = (thread: EnvironmentThreadShell) =>
    resolveClubThreadTitle(thread, serverConfigs.get(thread.environmentId)?.settings.clubAgents);
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const routeRowThreadKey =
    clubLayout?.navigationMode === "tasks" && clubLayout.selectedTaskRef
      ? scopedThreadKey(clubLayout.selectedTaskRef)
      : routeThreadRef === null
        ? null
        : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  const activeRowThreadKey = resolveClubSidebarActiveThreadKey({
    navigationMode: clubLayout?.navigationMode ?? null,
    activeGroupId: clubLayout?.activeGroupId ?? null,
    routeRowThreadKey,
  });
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;

  const revealActiveRow = useActiveRowReveal(routeReveal, activeRowThreadKey, routeKeyInPlace);
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const scratchMachineLabelFor = (
    thread: Pick<SidebarThreadSummary, "environmentId" | "projectId">,
  ) => {
    if (!showProjectEnvironments) return null;
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (
      !project ||
      !isScratchProject(project, serverConfigs.get(thread.environmentId)?.scratchWorkspaceRoot)
    ) {
      return null;
    }
    return environmentLabelById.get(thread.environmentId) ?? null;
  };
  const threadSearch = useThreadSearch(
    connectedEnvironmentIds,
    clubMembersMode ? "" : threadSearchQuery,
    {},
  );
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    if (clubLayout) return 0;
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (!composerDraftHasUserContent(store.draftsByThreadKey[draftKey])) {
        continue;
      }
      count += 1;
    }
    return count;
  });

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );

  const {
    workingShelfEnabled,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    searchableThreads,
    settledVisibleCount,
    olderSettledShelf,
    hiddenSettledCount,
    showMoreSettled,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: nativeOrderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
  } = useSidebarThreads({
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads: listedThreads,
    delegatedUnderParent,
    routeRowThreadKey,
  });
  const showTaskHistory = clubTaskMode && taskSegment === "completed";
  const archive = useClubArchivedTasks(showTaskHistory ? connectedEnvironmentIds : []);
  const archivedTasks = new Map(
    archive.tasks
      .filter(
        (thread) =>
          !threadByKey.has(threadShellKey(thread)) &&
          (!zoomMode.enabled || matchesZoomTaskScope(thread, zoomProject)),
      )
      .map((thread) => [threadShellKey(thread), thread] as const),
  );
  const taskMembership = showTaskHistory ? threads.map(threadShellKey).sort().join("\n") : null;
  const archiveMembershipRef = useRef<string | null>(null);
  const refreshTaskArchive = useStableCallback(archive.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 远端归档事件把任务移出实时列表，刷新正在查看的历史。
  useEffect(() => {
    if (
      taskMembership !== null &&
      archiveMembershipRef.current !== null &&
      archiveMembershipRef.current !== taskMembership
    )
      refreshTaskArchive();
    archiveMembershipRef.current = taskMembership;
  }, [taskMembership, refreshTaskArchive]);
  const clubTaskParticipantsByKey = clubTaskMode
    ? collectClubTaskParticipantsMap(allThreads)
    : null;
  const hubRoomsById = new Map(hubRooms.map((room) => [room.id, room]));
  const taskHubRoom = (thread: EnvironmentThreadShell) => {
    const roomId = extractClubHubTaskRoomId(thread);
    return roomId ? (hubRoomsById.get(roomId) ?? null) : null;
  };
  const taskActivityAt = (thread: EnvironmentThreadShell) =>
    clubTaskFeedbackAt(thread, taskHubRoom(thread));
  const taskSections = { following: [], later: [], completed: [], insights: [] } as Record<
    ClubTaskSegment,
    EnvironmentThreadShell[]
  >;
  if (clubTaskMode) {
    taskSections.completed.push(...archivedTasks.values());
    for (const thread of searchableThreads) {
      const participants = clubTaskParticipantsByKey?.get(
        clubTaskParticipantKey(thread.environmentId, thread.id),
      );
      const segment = clubTaskSegment(thread, { now: snoozeNow, participants });
      if (
        segment === "following" &&
        isClubThreadHidden(
          hiddenClubThreads?.[threadShellKey(thread)],
          clubTaskVisibleMessage(thread),
        )
      )
        continue;
      taskSections[segment].push(thread);
    }
    for (const section of [taskSections.following, taskSections.later]) {
      section.sort(
        (left, right) =>
          compareClubTaskTimestampsDesc(taskActivityAt(left), taskActivityAt(right)) ||
          threadShellKey(right).localeCompare(threadShellKey(left)),
      );
    }
  }
  const clubInboxPartition = clubInboxMode
    ? partitionClubThreads({
        threads: inboxThreads,
        optimisticDrop,
        sortActive: (list) =>
          list.toSorted(
            (left, right) =>
              inboxMessageAt(right) - inboxMessageAt(left) ||
              inboxName(left).localeCompare(inboxName(right), "zh-CN"),
          ),
      })
    : { pinnedThreads: [], activeThreads: [] };
  const clubInboxPinnedThreads = clubInboxPartition.pinnedThreads;
  const clubInboxActiveThreads = clubInboxPartition.activeThreads;
  const clubInboxActiveRows = clubInboxMode
    ? [
        ...clubInboxActiveThreads.map((thread) => ({
          kind: "dm" as const,
          key: threadShellKey(thread),
          at: inboxMessageAt(thread),
          name: inboxName(thread),
          thread,
        })),
        ...(!hasHubSession
          ? []
          : hubRooms
              // 移出列表的会话不显示；有新消息时 Hub 会取消移出（免打扰的只有 @ 本人才取消）。
              // Zoom 模式下仅放行「成员仅含本人与自有 Agent 的私密 Hub 群」。
              .filter(
                (room) =>
                  room.kind !== "task" &&
                  room.hidden !== true &&
                  (!zoomMode.enabled || isZoomAllowedHubRoom(room, hubState.userId)),
              )
              .map((room) => ({
                kind: "group" as const,
                key: `club-group:${room.id}`,
                at: room.lastMessage
                  ? Date.parse(room.lastMessage.createdAt)
                  : Date.parse(room.updatedAt),
                name: hubRoomDisplayName(room, room.members, hubState.userId, resolveRoomText),
                room,
              }))),
      ].sort((a, b) => b.at - a.at || a.name.localeCompare(b.name, "zh-CN"))
    : [];
  const clubInboxGroupByKey = new Map(
    clubInboxActiveRows.flatMap((entry) =>
      entry.kind === "group" ? [[entry.key, entry.room] as const] : [],
    ),
  );
  const clubInboxThreads = [...clubInboxPinnedThreads, ...clubInboxActiveThreads];
  const clubTaskDragEnabled = clubTaskMode && taskSegment === "following";
  const allLocalTasksForHubDedup = clubTaskMode
    ? [...allThreads, ...archivedTasks.values()].filter(isTopLevelClubTask)
    : [];
  const hubRoomNameById = new Map(hubRooms.map((room) => [room.id, room.name]));
  const hubTaskRooms =
    clubTaskMode && !zoomMode.enabled
      ? filterPersonalClubHubTasks({
          hubRooms,
          currentUserId: hubState.userId,
          ownedAgentIds: ownedClubAgentIds,
          pendingApprovals: hubApprovals,
          localThreads: allLocalTasksForHubDedup,
        })
      : [];
  const compareHubTaskRecency = (
    left: (typeof hubTaskRooms)[number],
    right: (typeof hubTaskRooms)[number],
  ) =>
    compareClubTaskTimestampsDesc(
      resolveClubHubTaskActivityTimestamp(left),
      resolveClubHubTaskActivityTimestamp(right),
    ) || right.id.localeCompare(left.id);
  const hubTaskFollowing = hubTaskRooms
    .filter((room) => room.taskStatus !== "done" && room.taskStatus !== "closed")
    .toSorted(compareHubTaskRecency);
  const hubTaskCompleted = hubTaskRooms
    .filter((room) => room.taskStatus === "done" || room.taskStatus === "closed")
    .toSorted(compareHubTaskRecency);
  const activeSegmentHubTasks =
    taskSegment === "following"
      ? hubTaskFollowing
      : taskSegment === "completed"
        ? hubTaskCompleted
        : [];
  const hubTaskByKey = new Map<string, (typeof hubTaskRooms)[number]>(
    activeSegmentHubTasks.map((room) => [`club-hub-task:${room.id}`, room] as const),
  );
  const clubTaskPartition = clubTaskDragEnabled
    ? partitionClubThreads({
        threads: taskSections[taskSegment],
        optimisticDrop,
        sortActive: (list) => sortClubActiveTasks(list, taskActivityAt),
      })
    : { pinnedThreads: [], activeThreads: [] };
  const clubTaskFollowingRows = clubTaskDragEnabled
    ? buildClubTaskRows({
        localTasks: clubTaskPartition.activeThreads,
        localRow: (thread) => ({
          kind: "local" as const,
          key: threadShellKey(thread),
          timestamp: taskActivityAt(thread),
        }),
        hubTasks: hubTaskFollowing,
        hubRow: (room) => ({
          kind: "hub" as const,
          key: `club-hub-task:${room.id}`,
          timestamp: resolveClubHubTaskActivityTimestamp(room),
        }),
      })
    : [];
  const taskRows =
    taskSegment === "completed"
      ? [...renderedSettledThreads, ...archivedTasks.values()].sort(
          (left, right) =>
            compareClubTaskTimestampsDesc(clubTaskFinishedAt(left), clubTaskFinishedAt(right)) ||
            threadShellKey(right).localeCompare(threadShellKey(left)),
        )
      : clubTaskDragEnabled
        ? [...clubTaskPartition.pinnedThreads, ...clubTaskPartition.activeThreads]
        : taskSections[taskSegment];
  const dragPinnedKeys = clubInboxMode
    ? clubInboxPinnedThreads.map(threadShellKey)
    : clubTaskDragEnabled
      ? clubTaskPartition.pinnedThreads.map(threadShellKey)
      : pinnedKeys;
  const dragActiveKeys = clubInboxMode
    ? clubInboxActiveThreads.map(threadShellKey)
    : clubTaskDragEnabled
      ? clubTaskPartition.activeThreads.map(threadShellKey)
      : activeKeys;
  const dragSectionByKey = clubInboxMode
    ? new Map<string, SidebarSection>([
        ...clubInboxPinnedThreads.map((thread) => [threadShellKey(thread), "pinned"] as const),
        ...clubInboxActiveThreads.map((thread) => [threadShellKey(thread), "active"] as const),
      ])
    : clubTaskDragEnabled
      ? new Map<string, SidebarSection>([
          ...clubTaskPartition.pinnedThreads.map(
            (thread) => [threadShellKey(thread), "pinned"] as const,
          ),
          ...clubTaskPartition.activeThreads.map(
            (thread) => [threadShellKey(thread), "active"] as const,
          ),
        ])
      : sectionByThreadKey;
  const dragActiveTimeOrdered = clubInboxMode || clubTaskDragEnabled ? true : workingShelfEnabled;
  const dragSupportsSettlement = (environmentId: EnvironmentId) =>
    clubLayout !== null ? false : serverConfigs.has(environmentId);
  const taskSearchKeys = new Set(taskSections[taskSegment].map(threadShellKey));
  const taskHubMeta = (thread: EnvironmentThreadShell) =>
    resolveLocalClubHubTaskMeta({
      thread,
      hubRoomsById,
      currentUserId: hubState.userId,
      ownedAgentIds: ownedClubAgentIds,
      resolve: resolveRoomText,
    });
  const taskAgentName = (thread: EnvironmentThreadShell) => {
    const id = thread.club?.agentId;
    return id ? serverConfigs.get(thread.environmentId)?.settings.clubAgents[id]?.name : undefined;
  };
  const taskSourceLabel = (
    thread: EnvironmentThreadShell,
    participants?: ReadonlyArray<EnvironmentThreadShell>,
  ) => {
    const attentionParticipant = resolveClubTaskAttentionParticipant(thread, participants);
    const attentionAgentName = attentionParticipant
      ? (taskAgentName(attentionParticipant) ?? attentionParticipant.title)
      : undefined;
    const hubMeta = taskHubMeta(thread);
    if (hubMeta !== null) {
      if (attentionAgentName && hubMeta.groupName) {
        return `${attentionAgentName} · ${hubMeta.groupName}`;
      }
      return attentionAgentName ?? hubMeta.groupName ?? undefined;
    }
    if (attentionAgentName) return attentionAgentName;
    const agentName = taskAgentName(thread);
    if (agentName) return agentName;
    const sourceId = thread.club?.kind === "task" ? thread.club.sourceThreadId : undefined;
    const source =
      sourceId === undefined
        ? undefined
        : readThreadShell(scopeThreadRef(thread.environmentId, sourceId));
    return source?.club?.kind === "dm" ? undefined : source?.title;
  };
  const orderedThreadKeys = clubMembersMode
    ? []
    : clubTaskMode
      ? taskRows.map(threadShellKey)
      : clubInboxMode
        ? clubInboxThreads.map(threadShellKey)
        : nativeOrderedThreadKeys;

  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // already shown keep their places while slower environments answer.
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchableThreads.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread ? threadSearchSubject(thread, null) : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder =
    clubMembersMode || clubInboxMode || !isSearchingThreads
      ? null
      : nextShownOrder(
          shownMessageOrder,
          threadSearch.query,
          [...serverMatchByKey.keys()],
          Number.POSITIVE_INFINITY,
        );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    clubMembersMode || clubInboxMode
      ? { titleMatches: [], contentMatches: [] }
      : searchSidebarThreads(
          searchableThreads,
          threadSearchQuery,
          new Set(messageOrder?.keys ?? []),
        );
  const fallbackHubOwner =
    hubState.userId && clubAccount ? { id: hubState.userId, name: clubAccount.name } : null;
  const taskLocalMatches =
    clubTaskMode && isSearchingThreads
      ? taskSections[taskSegment].filter((thread) => {
          const hubMeta = taskHubMeta(thread);
          const hubRoom = hubMeta ? (hubRoomsById.get(hubMeta.hubRoomId) ?? null) : null;
          const localParticipants = clubTaskParticipantsByKey?.get(
            clubTaskParticipantKey(thread.environmentId, thread.id),
          );
          const participantNames = collectClubTaskSearchParticipantNames({
            hubRoom,
            localAgentNames: [
              taskAgentName(thread),
              ...(localParticipants?.map(taskAgentName) ?? []),
            ],
            fallbackOwner: fallbackHubOwner,
          }).join(" ");
          const hubTerms = hubMeta
            ? [
                "群任务",
                hubMeta.taskCode ?? "",
                // 群短码与群内序号（如 CLUB-16）不再展示，仍可搜索。
                hubMeta.taskKey && hubMeta.groupTaskSeq
                  ? `${hubMeta.taskKey}-${hubMeta.groupTaskSeq}`
                  : "",
                hubMeta.hubRoomId,
                ...(hubRoom?.previousTaskKeys?.map((key) =>
                  hubMeta.groupTaskSeq ? `${key}-${hubMeta.groupTaskSeq}` : key,
                ) ?? []),
                hubMeta.taskNumber === undefined
                  ? ""
                  : `${formatClubTaskCode("group", hubMeta.taskNumber) ?? ""} 群任务 #${hubMeta.taskNumber} 群#${hubMeta.taskNumber} 群${hubMeta.taskNumber} #${hubMeta.taskNumber}`,
              ].join(" ")
            : "";
          const localNumberTerms =
            thread.source.taskNumber != null
              ? `任务 #${thread.source.taskNumber} #${thread.source.taskNumber} MY-${thread.source.taskNumber}`
              : "";
          return foldSearchQuery(
            `${thread.title} ${thread.id} ${formatClubTaskCode("local", thread.source.taskNumber, resolveRoomText) ?? ""} ${localNumberTerms} ${hubTerms} ${participantNames} ${taskSourceLabel(thread) ?? ""}`,
          ).includes(foldSearchQuery(threadSearchQuery));
        })
      : [];
  const taskHubSearchResults =
    clubTaskMode && isSearchingThreads
      ? activeSegmentHubTasks.filter((room) => {
          const parentRoom = room.parentRoomId ? hubRoomsById.get(room.parentRoomId) : undefined;
          const groupName = parentRoom?.name ?? "";
          const taskCode = formatClubHubRoomTaskCode(room, resolveRoomText) ?? "";
          const taskKey = room.taskKey ?? parentRoom?.taskKey;
          const keyedCode =
            taskKey && room.groupTaskSeq != null ? `${taskKey}-${room.groupTaskSeq}` : "";
          const previousCodes = (room.previousTaskKeys ?? parentRoom?.previousTaskKeys ?? [])
            .map((key) => (room.groupTaskSeq != null ? `${key}-${room.groupTaskSeq}` : key))
            .join(" ");
          const memberNames = collectClubTaskSearchParticipantNames({
            hubRoom: room,
            fallbackOwner: fallbackHubOwner,
          }).join(" ");
          const hubNumberTerms =
            room.taskNumber != null
              ? `群任务 #${room.taskNumber} #${room.taskNumber} 群#${room.taskNumber} 群${room.taskNumber}`
              : "";
          return foldSearchQuery(
            `${room.name ?? ""} ${room.id} ${taskCode} ${keyedCode} ${previousCodes} ${hubNumberTerms} 群任务 ${groupName} ${memberNames} ${room.lastMessage?.text ?? ""}`,
          ).includes(foldSearchQuery(threadSearchQuery));
        })
      : [];
  const threadSearchResults =
    clubMembersMode || clubInboxMode
      ? []
      : clubTaskMode
        ? [
            ...new Map(
              [...threadTitleResults, ...taskLocalMatches, ...threadContentResults]
                .filter((thread) => taskSearchKeys.has(threadShellKey(thread)))
                .map((thread) => [threadShellKey(thread), thread] as const),
            ).values(),
          ]
        : [...threadTitleResults, ...threadContentResults];
  const foldedSearchQuery = foldSearchQuery(threadSearchQuery);
  const currentQueryServerMatchByKey =
    foldSearchQuery(threadSearch.query) === foldedSearchQuery
      ? serverMatchByKey
      : EMPTY_SERVER_MATCH_MAP;
  const rawClubInboxSearchResults = (() => {
    if (!clubInboxMode || !isSearchingThreads) return [];
    const agentsByEnvironment = new Map(
      [...serverConfigs].map(
        ([environmentId, config]) => [environmentId, config.settings.clubAgents] as const,
      ),
    );
    const hiddenInboxThreadKeys = new Set<string>();
    for (const thread of searchableThreads) {
      if (isInboxThreadHidden(thread)) {
        hiddenInboxThreadKeys.add(threadShellKey(thread));
      }
    }
    return searchClubInbox({
      query: threadSearchQuery,
      threads: searchableThreads,
      settledThreadKeys,
      hiddenThreadKeys: hiddenInboxThreadKeys,
      agentsByEnvironment,
      ownedEnvironmentIds,
      hubRooms: !hasHubSession
        ? []
        : zoomMode.enabled
          ? hubRooms.filter((room) => isZoomAllowedHubRoom(room, hubState.userId))
          : hubRooms,
      currentUserId: hubState.userId,
      serverMatchByKey: currentQueryServerMatchByKey,
      inboxMessageAt,
      resolveRoomName: (room) =>
        hubRoomDisplayName(room, room.members, hubState.userId, resolveRoomText),
    });
  })();
  // 与原生搜索保持一致：同一查询下已展示的结果位置固定，异步到达的服务端正文命中追加在后，避免回车目标突变。
  const [shownInboxOrder, setShownInboxOrder] = useState<ShownOrder | null>(null);
  const inboxOrder =
    clubInboxMode && isSearchingThreads
      ? nextShownOrder(
          shownInboxOrder,
          foldedSearchQuery,
          rawClubInboxSearchResults.map((entry) => entry.key),
          Number.POSITIVE_INFINITY,
        )
      : null;
  if (inboxOrder !== shownInboxOrder) setShownInboxOrder(inboxOrder);
  const clubInboxSearchResults =
    clubInboxMode && inboxOrder !== null
      ? orderClubInboxSearchResults(rawClubInboxSearchResults, inboxOrder.keys)
      : rawClubInboxSearchResults;
  const publicRoomQuery = threadSearchQuery.trim();
  const publicRoomScope =
    !zoomMode.enabled && !hubOffline ? clubMemberDirectoryScope(hubState.url, hubState.userId) : "";
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const threadSearchResultKeys = clubInboxMode
    ? clubInboxSearchResults.map((entry) => entry.key)
    : threadSearchResults.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      );
  const searchResultCount = clubInboxMode
    ? clubInboxSearchResults.length
    : threadSearchResults.length;

  // The highlight follows its thread, so rows that arrive late do not move
  // it under Enter; a new query starts at the top.
  const activeSearchResultIndex = Math.max(
    0,
    searchHighlightKey === null ? 0 : threadSearchResultKeys.indexOf(searchHighlightKey),
  );
  const setActiveSearchResultIndex = (index: number | ((index: number) => number)) =>
    setSearchHighlightKey(
      threadSearchResultKeys[
        typeof index === "function" ? index(activeSearchResultIndex) : index
      ] ?? null,
    );
  const moveSearchHighlight = (step: 1 | -1) => {
    const count = threadSearchResultKeys.length;
    if (count === 0) return;
    setActiveSearchResultIndex((activeSearchResultIndex + step + count) % count);
  };

  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  // Read changing maps/sets through refs so streamed events preserve row callbacks.
  const threadByKeyRef = useRef(threadByKey);
  const archivedTasksRef = useRef(archivedTasks);
  const settledThreadKeysRef = useRef(settledThreadKeys);
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, threadKey] of orderedThreadKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(threadKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    if (
      clubLayout &&
      (readThreadShell(threadRef)?.club?.kind === "task" ||
        archivedTasks.has(scopedThreadKey(threadRef)))
    ) {
      clubLayout.selectTask(threadRef);
      if (clubTaskMode && isMobile) setOpenMobile(false);
      return Promise.resolve();
    }
    clubLayout?.closeGroup();
    useUiStateStore.getState().restoreClubThread(scopedThreadKey(threadRef));
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    setSelectionAnchor(scopedThreadKey(threadRef));
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const handleThreadFileDrop = async (threadRef: ScopedThreadRef, files: File[]) => {
    const dropId = queuePendingFileDrop({ threadRef, files });
    const landedBefore =
      router.buildLocation({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }).pathname === router.state.location.pathname;
    if (landedBefore) return;

    try {
      await navigateToThread(threadRef);
      const landed =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (!landed) clearPendingFileDrop(dropId);
    } catch {
      clearPendingFileDrop(dropId);
    }
  };

  const navigateToDraft = (draftId: DraftId) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  const clearThreadSearch = () => {
    setZoomSearchOpen(false);
    setThreadSearchQuery("");
    setSearchHighlightKey(null);
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    clearThreadSearch();
    navigateToThread(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  };
  const selectClubInboxSearchResult = (entry: ClubInboxSearchResult<EnvironmentThreadShell>) => {
    if (entry.kind === "thread") {
      const ref = scopeThreadRef(entry.thread.environmentId, entry.thread.id);
      const match = entry.searchMatch;
      const query = threadSearch.query;
      clearThreadSearch();
      void navigateToThread(ref);
      if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
      return;
    }
    if (entry.kind === "hubRoom") {
      clearThreadSearch();
      if (entry.room.hidden === true) {
        void setClubHubRoomPrefs({ roomId: entry.room.id, hidden: false }).catch(() => {});
      }
      clubLayout?.openGroup(entry.room.id);
      if (isMobile) setOpenMobile(false);
      return;
    }
    clearThreadSearch();
    void openClubAgentDm(entry.environmentId, entry.agentId, entry.agent, {
      resumeSetup: true,
      onOpen: () => {
        clubLayout?.closeGroup();
        if (isMobile) setOpenMobile(false);
      },
    });
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && isSearchingThreads) {
      event.preventDefault();
      event.stopPropagation();
      clearThreadSearch();
      return;
    }
    if (threadSearchResultKeys.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSearchHighlight(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSearchHighlight(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (clubInboxMode) {
        const entry = clubInboxSearchResults[activeSearchResultIndex];
        if (entry) selectClubInboxSearchResult(entry);
        return;
      }
      const result = threadSearchResults[activeSearchResultIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt("Thread title cannot be empty") });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to rename thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedThreadKeysRef.current);
      return;
    }
    if (isTrailingDoubleClick(event.detail)) {
      return;
    }
    navigateToThread(threadRef);
  };
  const handleThreadClickStable = useStableCallback(handleThreadClick);

  // Snapshot navigation before partition mutation; background parks use a null plan.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const currentIndex = orderedKeys.indexOf(threadKey);
    const nextCardKey =
      currentIndex === -1
        ? null
        : ([...orderedKeys.slice(currentIndex + 1), ...orderedKeys.slice(0, currentIndex)].find(
            (key) => !settledKeys.has(key) && !snoozedKeys.has(key) && !coParkingKeys?.has(key),
          ) ?? null);
    const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
    return nextThread
      ? () => navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id))
      : shell
        ? () => void handleNewThread(scopeProjectRef(shell.environmentId, shell.projectId))
        : () => void router.navigate({ to: "/" });
  };

  const attemptSettle = (
    threadRef: ScopedThreadRef,
    opts: { coSettlingKeys?: ReadonlySet<string> } = {},
  ) => {
    void (async () => {
      const threadKey = scopedThreadKey(threadRef);
      if (settlingThreadKeysRef.current.has(threadKey)) return;
      settlingThreadKeysRef.current.add(threadKey);
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      const result = await settleThread(threadRef);
      settlingThreadKeysRef.current.delete(threadKey);
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to settle thread"),
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      }
    })();
  };
  const attemptSettleStable = useStableCallback(attemptSettle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettleStable), [attemptSettleStable]);
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to un-settle thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to wake thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    motion.update(false);
    const shiftGuard = createSidebarShiftGuard(node);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. The compiler memoizes this callback
      // with no deps (it reads only refs), so the cleanup runs only on unmount.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  const attachTreeRef = (node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  };

  // Folder rows only drag out to the composer; folders own their order, so nothing drops in the list.
  const isContextDrag = dragState?.contextDrag === true || dragState?.activeSection === "working";
  const dragTargetSection = isContextDrag ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    dragScrollRef.current = null;
    endThreadContextDrag();
    if (started) {
      listMotionRef.current?.release();
      setDragState(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    const keys = selected.has(key) ? [...selected] : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (scroll && scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  const moveThreadContextDrag = (point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    setDragState((current) =>
      current === null || current.contextDrag === contextDrag
        ? current
        : { ...current, contextDrag },
    );
    if (!contextDrag) {
      endThreadContextDrag();
      return false;
    }
    restoreDragScroll();
    const threads = contextDragThreads();
    const threadRef = parseScopedThreadKey(contextDragKeyRef.current ?? "");
    const title = (threadRef && readThreadShell(threadRef)?.title.trim()) || gt("Thread");
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  };
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    if (!pointerOutsideThreadList(point)) return false;
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach: attachDragSensor,
    onFinish: finishThreadDrag,
    onMove: moveThreadContextDrag,
    onDrop: dropThreadContextDrag,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  const sectionByThreadKeyRef = useRef(sectionByThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = orderedThreadKeys;
    threadByKeyRef.current = threadByKey;
    archivedTasksRef.current = archivedTasks;
    settledThreadKeysRef.current = settledThreadKeys;
    snoozedThreadKeysRef.current = snoozedThreadKeys;
    sectionByThreadKeyRef.current = sectionByThreadKey;
  });
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  // Release during render when server state catches up so canonical order appears in the same frame.
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys: dragPinnedKeys,
      activeKeys: dragActiveKeys,
      now: snoozeNow,
    })
  ) {
    setOptimisticDrop(null);
  }
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to pin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnpin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to unpin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const removeClubConversation = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const thread = readThreadShell(threadRef);
      const api = readLocalApi();
      if (!thread || !api) return;
      const name = resolveClubThreadTitle(
        thread,
        serverConfigs.get(thread.environmentId)?.settings.clubAgents,
      );
      const decision = await settlePromise(() =>
        api.dialogs.confirm(gt('Remove the direct chat with "{name}" from the list?', { name })),
      );
      if (decision._tag === "Failure" || !decision.value) return;
      const message = readThreadShell(threadRef)?.source.latestVisibleMessage;
      useUiStateStore.getState().hideClubThread(scopedThreadKey(threadRef), {
        messageId: message?.id ?? "",
        createdAt: message ? DateTime.formatIso(message.createdAt ?? message.updatedAt) : "",
      });
    })();
  };

  const dismissClubTask = (thread: EnvironmentThreadShell) => {
    const key = threadShellKey(thread);
    useUiStateStore
      .getState()
      .hideClubThread(key, clubTaskVisibleMessage(thread) ?? { messageId: "", createdAt: "" });
    const toast = toastManager.add({
      title: gt("Unfollowed"),
      actionProps: {
        children: gt("Undo"),
        onClick: () => {
          useUiStateStore.getState().restoreClubThread(key);
          toastManager.close(toast);
        },
      },
    });
  };

  const openClubInboxMenu = (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
    void (async () => {
      const api = readLocalApi();
      const thread = readThreadShell(threadRef);
      if (!api || !thread) return;
      const canOperate = readEnvironmentScope(
        threadRef.environmentId,
        AuthOrchestrationOperateScope,
      );
      const pinned = thread.pinnedAt !== null;
      const selected = await settlePromise(() =>
        api.contextMenu.show(
          [
            { id: "pin", label: pinned ? gt("Unpin") : gt("Pin"), disabled: !canOperate },
            {
              id: "unread",
              label: gt("Mark unread"),
              disabled: !canOperate || !canMarkThreadUnread(thread),
            },
            { id: "remove", label: gt("Remove from list") },
          ],
          position,
        ),
      );
      if (selected._tag === "Failure" || selected.value === null) return;
      if (selected.value === "pin") (pinned ? attemptUnpin : attemptPin)(threadRef);
      if (selected.value === "unread") markThreadUnread(threadRef);
      if (selected.value === "remove") removeClubConversation(threadRef);
    })();
  };

  const handleThreadDragStart = (event: DragStartEvent) => {
    const activeKey = String(event.active.id);
    contextDragKeyRef.current = activeKey;
    const activeSection = dragSectionByKey.get(activeKey);
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    dragScrollRef.current = viewport ? { viewport, top: viewport.scrollTop } : null;
    const header = list?.querySelector<HTMLElement>('[data-testid="sidebar-pinned-header"]');
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      dragLabelOffsetRef.current =
        header.getBoundingClientRect().top - listRect.top + SIDEBAR_DRAG_LABEL_HEIGHT * scale;
    } else {
      dragLabelOffsetRef.current = 0;
    }
    setDragState({
      activeKey,
      activeSection,
      targetSection: activeSection,
      contextDrag: false,
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
    });
  };
  const sidebarListItemsFresh = ((): readonly SidebarListItem[] => {
    if (clubMembersMode) return [];
    if (clubTaskDragEnabled) {
      if (clubTaskPartition.pinnedThreads.length + clubTaskFollowingRows.length === 0) {
        return [];
      }
      return [
        { kind: "marker", marker: "pinned-header" },
        ...clubTaskPartition.pinnedThreads.map((thread) => ({
          kind: "thread" as const,
          key: threadShellKey(thread),
          section: "pinned" as const,
        })),
        { kind: "marker", marker: "pinned-divider" },
        { kind: "marker", marker: "active-placeholder" },
        ...clubTaskFollowingRows.map((entry) => ({
          kind: "thread" as const,
          key: entry.key,
          section: "active" as const,
        })),
      ];
    }
    if (clubTaskMode) {
      if (taskSegment !== "completed" || hubTaskCompleted.length === 0) {
        return taskRows.map((thread) => ({
          kind: "thread" as const,
          key: threadShellKey(thread),
          section: sectionByThreadKey.get(threadShellKey(thread)) ?? ("active" as const),
        }));
      }
      return buildClubTaskRows({
        localTasks: taskRows,
        localRow: (thread) => {
          const key = threadShellKey(thread);
          return {
            key,
            timestamp: clubTaskFinishedAt(thread),
            item: {
              kind: "thread" as const,
              key,
              section: sectionByThreadKey.get(key) ?? ("active" as const),
            },
          };
        },
        hubTasks: hubTaskCompleted,
        hubRow: (room) => {
          const key = `club-hub-task:${room.id}`;
          return {
            key,
            timestamp: resolveClubHubTaskActivityTimestamp(room),
            item: {
              kind: "thread" as const,
              key,
              section: "active" as const,
            },
          };
        },
      }).map(({ item }) => item);
    }
    if (clubInboxMode) {
      if (clubInboxPinnedThreads.length + clubInboxActiveRows.length === 0) {
        return [];
      }
      return [
        { kind: "marker", marker: "pinned-header" },
        ...clubInboxPinnedThreads.map((thread) => ({
          kind: "thread" as const,
          key: threadShellKey(thread),
          section: "pinned" as const,
        })),
        { kind: "marker", marker: "pinned-divider" },
        { kind: "marker", marker: "active-placeholder" },
        ...clubInboxActiveRows.map((entry) => ({
          kind: "thread" as const,
          key: entry.key,
          section: "active" as const,
        })),
      ];
    }
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return { kind: "thread", key, section };
      });
    const items = [
      ...rowsOf(pinnedThreads, "pinned"),
      ...rowsOf(activeThreads, "active"),
      ...rowsOf(visibleWorkingThreads, "working"),
      ...rowsOf(visibleSnoozedThreads, "snoozed"),
      ...rowsOf(renderedSettledThreads, "settled"),
    ];
    return items;
  })();
  // Preserve the list while streamed updates leave order unchanged to retain row memoization.
  const sidebarListItemsKey = sidebarListItemsFresh
    .map((item) => (item.kind === "thread" ? item.section + ":" + item.key : item.marker))
    .join("\n");
  const [sidebarListItemsState, setSidebarListItems] = useState(sidebarListItemsFresh);
  const [sidebarListItemsKeyState, setSidebarListItemsKeyState] = useState(sidebarListItemsKey);
  let sidebarListItems = sidebarListItemsState;
  if (sidebarListItemsKeyState !== sidebarListItemsKey) {
    setSidebarListItemsKeyState(sidebarListItemsKey);
    setSidebarListItems(sidebarListItemsFresh);
    // Update the local list too; threadByKey already omits rows moved into collapsed shelves.
    sidebarListItems = sidebarListItemsFresh;
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some((item) => item.kind === "thread" && item.key === dragState.activeKey)
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  const zoomMotionScope = zoomMode.enabled
    ? `on:${zoomProject?.environmentId ?? ""}:${zoomProject?.id ?? ""}`
    : "off";
  // Only order, section, or draft changes need layout reads and motion.
  const listMotionLayoutKey = [
    sidebarListItemsKey,
    visibleDraftSessionCount,
    routeDraftIdForRows ?? "",
    zoomMotionScope,
  ].join("\0");
  const listMotionAnimate =
    dragState === null && sidebarListItems.length + visibleDraftSessionCount > 0;
  // Cache on all fields so layout-key or Zoom-scope changes trigger the effect even when animate is unchanged.
  const listMotionPass = {
    layoutKey: listMotionLayoutKey,
    animate: listMotionAnimate,
    zoomMotionScope,
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows after each layout-affecting commit
  useLayoutEffect(() => {
    const zoomScopeChanged =
      prevZoomMotionScopeRef.current !== null &&
      prevZoomMotionScopeRef.current !== listMotionPass.zoomMotionScope;
    prevZoomMotionScopeRef.current = listMotionPass.zoomMotionScope;
    const suppressMotion =
      zoomScopeChanged || document.documentElement.hasAttribute("data-club-zoom-switching");
    shiftGuardRef.current?.update();
    listMotionRef.current?.update(listMotionPass.animate && !suppressMotion);
  }, [listMotionPass]);
  const handleThreadDragOver = (event: DragOverEvent) => {
    const target = event.over
      ? resolveSidebarDropTarget(sidebarListItems, String(event.active.id), String(event.over.id))
      : null;
    setDragState((current) =>
      current === null || current.activeKey !== String(event.active.id)
        ? current
        : { ...current, targetSection: target?.section ?? null },
    );
  };
  const sortableIds = sidebarListItems.map(sidebarListItemId);
  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const { settledOrder: draggedSettledOrder, activeOrder: draggedActiveOrder } =
    dragState === null
      ? NO_DRAGGED_ORDERS
      : clubInboxMode
        ? {
            settledOrder: NO_DRAGGED_ORDER,
            activeOrder: (() => {
              const dragged = threadByKey.get(dragState.activeKey);
              const entries = [
                ...clubInboxActiveRows
                  .filter((entry) => entry.key !== dragState.activeKey)
                  .map((entry) => ({ key: entry.key, at: entry.at, name: entry.name })),
                ...(dragged
                  ? [
                      {
                        key: dragState.activeKey,
                        at: inboxMessageAt(dragged),
                        name: inboxName(dragged),
                      },
                    ]
                  : []),
              ];
              return entries
                .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name, "zh-CN"))
                .map((entry) => entry.key);
            })(),
          }
        : clubTaskDragEnabled
          ? {
              settledOrder: NO_DRAGGED_ORDER,
              activeOrder: (() => {
                const dragged = threadByKey.get(dragState.activeKey);
                const entries = [
                  ...clubTaskFollowingRows
                    .filter((entry) => entry.key !== dragState.activeKey)
                    .map((entry) => ({ key: entry.key, timestamp: entry.timestamp })),
                  ...(dragged
                    ? [{ key: dragState.activeKey, timestamp: taskActivityAt(dragged) }]
                    : []),
                ];
                return entries.toSorted(compareClubTaskRowsDesc).map((entry) => entry.key);
              })(),
            }
          : resolveDraggedOrders({
              drag: dragState,
              threadByKey,
              settledThreads,
              activeThreads,
              workingShelfEnabled,
            });
  const sidebarSortingStrategy =
    dragState !== null
      ? createSidebarSortingStrategy({
          items: sidebarListItems,
          enabled: !isContextDrag,
          boundaryLabelHeight: SIDEBAR_DRAG_LABEL_HEIGHT,
          ...(clubInboxMode || clubTaskDragEnabled ? { slimHeight: 36 } : {}),
          rowGap: clubInboxMode ? 0 : 1,
          settledOrder: draggedSettledOrder,
          ...(draggedActiveOrder === undefined ? {} : { activeOrder: draggedActiveOrder }),
          settledExpanded: true,
          settledVisibleCount,
          routeThreadKey: routeRowThreadKey,
          snoozedThreadCount: snoozedThreads.length,
        })
      : IDLE_SORTING_STRATEGY;
  const draggedThreadKey = dragState?.activeKey;
  const draggedFromSection = dragState?.activeSection;
  const dragActivationY = dragState?.activationY;
  const dndCollisionDetection = (() => {
    if (draggedThreadKey === undefined || draggedFromSection === undefined)
      return createSidebarCollisionDetection(() => true);
    const source = threadByKey.get(draggedThreadKey);
    if (source === undefined) return createSidebarCollisionDetection(() => false);
    return createSidebarCollisionDetection(
      (id) => {
        const target = resolveSidebarDropTarget(sidebarListItems, draggedThreadKey, id);
        if (target === null) return false;
        return (
          planSidebarThreadDrop({
            activeKey: draggedThreadKey,
            activeSection: draggedFromSection,
            activePinned: source.pinnedAt != null,
            activeSettled: source.settledOverride === "settled",
            supportsSettlement: dragSupportsSettlement(source.environmentId),
            target,
            pinnedOrder: dragPinnedKeys,
            pinnedKeysById,
            reorderableKeys: draggableThreadKeys,
            activeOrder: dragActiveKeys,
            activeKeysById,
            activeReorderableKeys: activeReorderableThreadKeys,
            activeTimeOrdered: dragActiveTimeOrdered,
          }).kind !== "none"
        );
      },
      {
        items: sidebarListItems,
        activationY: dragActivationY ?? null,
      },
    );
  })();
  const handleThreadDragEnd = (event: DragEndEvent) => {
    const activeKey = String(event.active.id);
    const activeSection = dragSectionByKey.get(activeKey);
    const target =
      event.over === null
        ? null
        : resolveSidebarDropTarget(sidebarListItems, activeKey, String(event.over.id));
    const activeThread = threadByKey.get(activeKey);
    if (activeSection === undefined || target === null || activeThread === undefined) return;
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection,
      activePinned: activeThread.pinnedAt != null,
      activeSettled: activeThread.settledOverride === "settled",
      supportsSettlement: dragSupportsSettlement(activeThread.environmentId),
      target,
      pinnedOrder: dragPinnedKeys,
      pinnedKeysById,
      reorderableKeys: draggableThreadKeys,
      activeOrder: dragActiveKeys,
      activeKeysById,
      activeReorderableKeys: activeReorderableThreadKeys,
      activeTimeOrdered: dragActiveTimeOrdered,
    });
    if (plan.kind === "none") return;
    if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [thread] : [];
        }),
      )
    )
      return;
    const drop = {
      key: activeKey,
      sourceSection: activeSection,
      section: target.section,
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order: plan.kind === "settle" ? null : plan.order,
      keysAtDrop: target.section === "active" ? activeKeysById : pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current === drop ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          settlingThreadKeysRef.current.add(activeKey);
          const navigateAfterSettle = planForwardNavigation(activeKey);
          const settled = await run(settleThread(threadRef), gt("Failed to settle thread")).finally(
            () => settlingThreadKeysRef.current.delete(activeKey),
          );
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          return;
        }
        case "move-active":
          if (plan.unpin && !(await run(unpinThread(threadRef), gt("Failed to unpin thread"))))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), gt("Failed to un-settle thread")))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), gt("Failed to wake thread"))))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              gt("Failed to pin thread"),
            ))
          )
            return;
          break;
        case "reorder-pinned":
          break;
      }
      const keyWrites = plan.kind === "pin" ? plan.extraAssignments : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = threadByKey.get(assignment.id);
        if (thread === undefined) continue;
        if (
          !(await run(
            (plan.kind === "move-active" ? reorderActiveThread : reorderPinnedThread)(
              scopeThreadRef(thread.environmentId, thread.id),
              assignment.orderKey,
            ),
            plan.kind === "move-active"
              ? gt("Failed to reorder active threads")
              : gt("Failed to reorder pinned threads"),
          ))
        )
          return;
      }
    })();
  };
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (snoozingThreadKeysRef.current.has(threadKey)) {
      return { status: "skipped" } as const;
    }
    snoozingThreadKeysRef.current.add(threadKey);
    const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
    const result = await snoozeThread(threadRef, preset.snoozedUntil);
    snoozingThreadKeysRef.current.delete(threadKey);
    if (result._tag === "Failure") {
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterSnooze?.();
    }
    return { status: "success" } as const;
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to snooze thread"),
              description: thrownErrorMessage(outcome.error, m) ?? gt("An error occurred."),
            }),
          );
          return;
        }
      })();
    },
  );

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const readSidebarThread = (threadKey: string) =>
        threadByKeyRef.current.get(threadKey) ??
        archivedTasksRef.current.get(threadKey) ??
        searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
      const threadKeys = selectedThreadKeys.filter(
        (threadKey) => readSidebarThread(threadKey) !== undefined,
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = readSidebarThread(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.archivedAt === null && thread.settledOverride !== "settled",
      );
      const selectionNowIso = selectionNow.toISOString();
      const clubTaskSelection =
        clubTaskMode && selectedThreads.every((thread) => thread.club?.kind === "task");
      const clubLaterEligible = clubTaskSelection
        ? selectedThreads.filter(
            (thread) =>
              serverConfigs.has(thread.environmentId) &&
              thread.settledOverride !== "settled" &&
              thread.archivedAt === null &&
              !isClubTaskUnstarted(thread),
          )
        : [];
      const clubSnoozedSelected = clubLaterEligible.filter((thread) =>
        effectiveSnoozed(thread, { now: selectionNowIso }),
      );
      const clubCanLaterSelected = clubLaterEligible.filter(
        (thread) =>
          !effectiveSnoozed(thread, { now: selectionNowIso }) &&
          canSnooze(thread, { now: selectionNowIso }),
      );
      const canSnoozeSelection =
        !clubLayout &&
        selectedThreads.every(
          (thread) =>
            serverConfigs.has(thread.environmentId) && canSnooze(thread, { now: selectionNowIso }),
        );
      const titleRegenerationThreads = selectedThreads.filter(
        (thread) => thread.archivedAt === null && serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) =>
          thread.archivedAt === null &&
          serverConfigs.has(thread.environmentId) &&
          thread.pinnedAt != null,
      );
      const markUnreadTargets = selectedThreads.filter((thread) => canMarkThreadUnread(thread));
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      // Presets sync across environments, so the first selected thread's stand for all.
      const menuOpenedAt = new Date();
      const snoozePresets = resolveSnoozePresets(
        menuOpenedAt,
        timestampFormat,
        selectedThreads[0]!.environmentId,
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(unpinMenuItem
              ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
              : []),
            ...(!clubInboxMode
              ? [
                  {
                    id: "settle",
                    label: clubTaskSelection
                      ? gt("Accept ({count})", { count })
                      : gt("Settle ({count})", { count }),
                    disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads),
                  },
                ]
              : []),
            ...(clubCanLaterSelected.length > 0
              ? [
                  {
                    id: "snooze:later",
                    label: gt("Snooze ({length})", { length: clubCanLaterSelected.length }),
                    disabled: !canOperateThreads(clubCanLaterSelected),
                  },
                ]
              : []),
            ...(clubSnoozedSelected.length > 0
              ? [
                  {
                    id: "unsnooze",
                    label: gt("Move back to following ({length})", {
                      length: clubSnoozedSelected.length,
                    }),
                    disabled: !canOperateThreads(clubSnoozedSelected),
                  },
                ]
              : []),
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: gt("Snooze ({count})", { count }),
                    disabled: !canOperateThreads(selectedThreads),
                    children: [
                      ...snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}`,
                        label: preset.label,
                        detail: preset.whenLabel,
                        disabled: !canOperateThreads(selectedThreads),
                      })),
                      {
                        id: "snooze:custom",
                        label: gt("Custom…"),
                        separatorBefore: snoozePresets.length > 0,
                        disabled: !canOperateThreads(selectedThreads),
                      },
                    ],
                  },
                ]
              : []),
            ...(titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : []),
            {
              id: "mark-unread",
              label: gt("Mark unread ({length})", { length: markUnreadTargets.length }),
              ...(markUnreadTargets.length === 0 ? { disabled: true } : {}),
            },
            {
              id: "delete",
              label: gt("Delete ({count})", { count }),
              destructive: true,
              disabled: !canOperateThreads(selectedThreads),
            },
          ],
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "snooze:later"
            ? clubCanLaterSelected
            : clicked.value === "unsnooze"
              ? clubSnoozedSelected
              : clicked.value === "regenerate-title"
                ? regeneratableTitleThreads
                : clicked.value === "settle"
                  ? settlingThreads.flatMap((thread) => {
                      const current = threadByKeyRef.current.get(
                        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                      );
                      return current && current.settledOverride !== "settled" ? [current] : [];
                    })
                  : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (clicked.value !== "mark-unread" && !checkThreadOperations(actionTargets)) return;
      if (clicked.value === "unsnooze") {
        clearSelection();
        for (const thread of clubSnoozedSelected) {
          attemptUnsnooze(scopeThreadRef(thread.environmentId, thread.id));
        }
        return;
      }
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:later"
            ? { snoozedUntil: CLUB_LATER_SNOOZE_UNTIL }
            : clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  selectedThreads[0]!.environmentId,
                );
        if (preset) {
          const snoozeTargets =
            clicked.value === "snooze:later" ? clubCanLaterSelected : selectedThreads;
          const coSnoozingKeys = new Set(snoozeTargets.map(threadShellKey));
          clearSelection();
          const outcomes = await Promise.all(
            snoozeTargets.map(async (thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
              return { outcome, threadRef };
            }),
          );
          const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
            outcome.status === "success" ? [threadRef] : [],
          );
          const failures = outcomes.flatMap(({ outcome }) =>
            outcome.status === "failure" ? [outcome.error] : [],
          );

          if (failures.length > 0) {
            const firstError = failures[0];
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title:
                  snoozedThreadRefs.length > 0
                    ? gt(
                        "{count, plural, one {Failed to snooze {count} thread} other {Failed to snooze {count} threads}}",
                        { count: failures.length },
                      )
                    : gt("Failed to snooze threads"),
                description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
              }),
            );
          }
        }
        return;
      }
      if (clicked.value === "unpin") {
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const thread of markUnreadTargets) {
          markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt("{count, plural, one {Delete {count} thread?} other {Delete {count} threads?}}", {
                count,
              }),
              gt("This permanently clears conversation history for these threads."),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = readSidebarThread(threadKey);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = readSidebarThread(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to delete threads"),
            description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          if (archivedTasksRef.current.has(threadKey)) return true;
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems({
              hasPath: Boolean(workspacePath),
              hasBranch: Boolean(session.branch),
              hasProject: projectGroup != null,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // The menu may outlive draft promotion; discarding then would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // Search results are not selectable rows, so they always act on their own thread.
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        const thread =
          threadByKeyRef.current.get(threadKey) ??
          archivedTasksRef.current.get(threadKey) ??
          searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
        if (!thread) return;
        const isArchived = thread.archivedAt != null;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const supportsAutoSettleOptOut =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadAutoSettleOptOut === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
        );
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const isClubDm = thread.club?.kind === "dm";
        const threadTitle = resolveClubThreadTitle(
          thread,
          serverConfigs.get(thread.environmentId)?.settings.clubAgents,
        );
        const menuHubMeta = thread.club?.kind === "task" ? taskHubMeta(thread) : null;
        const menuTaskCode =
          menuHubMeta?.taskCode ??
          (thread.club?.kind === "task"
            ? formatClubTaskCode("local", thread.source.taskNumber, resolveRoomText)
            : null);
        const menuHubRoomId =
          menuHubMeta?.hubRoomId ??
          (thread.club?.kind === "task" ? extractClubHubTaskRoomId(thread) : null);
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildThreadActionMenuItems({
              canOperate: readEnvironmentScope(
                threadRef.environmentId,
                AuthOrchestrationOperateScope,
              ),
              branch: thread.branch ?? null,
              projectFilter: null,
              isPinned,
              isSettled,
              autoSettleEnabled: thread.autoSettleDisabledAt == null,
              isSnoozed,
              canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
              isRegeneratingTitle,
              isRunning: thread.club?.kind !== "task" && !threadRuntimeCanArchive(thread.runtime),
              isArchived,
              clubTask: thread.club?.kind === "task",
              taskCode: menuTaskCode,
              hubRoomId: menuHubRoomId,
              canMarkUnread: canMarkThreadUnread(thread),
              canRename: !fromSearch && !isClubDm,
              canShareWithGuest:
                !isArchived && appAtomRegistry.get(canShareWithGuestAtom(threadRef.environmentId)),
              canTurnIntoProject: !isArchived && canTurnThreadIntoProject(threadRef),
              supports: {
                settlement: configLoaded && !isArchived && thread.club?.kind !== "task",
                autoSettleOptOut:
                  supportsAutoSettleOptOut && !isArchived && thread.club === undefined,
                snooze:
                  configLoaded &&
                  !isArchived &&
                  (thread.club?.kind !== "task" || (!isSettled && !isClubTaskUnstarted(thread))),
                pinning: configLoaded && !isArchived,
                titleRegeneration: configLoaded && !isArchived && !isClubDm,
              },
              snoozePresets,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (threadActionRequiresOperate(clicked.value) && !checkThreadOperations([thread])) return;
        if (clicked.value === "snooze:later") {
          attemptSnooze(threadRef, { snoozedUntil: CLUB_LATER_SNOOZE_UNTIL });
          return;
        }
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch": {
            const result = await settlePromise(() =>
              handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not create thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt("Project created"),
                description: threadTitle,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not turn thread into a project"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to update auto-settle"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast([
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ]);
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Path unavailable"),
                  description: gt("This thread does not have a workspace path to copy."),
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, threadTitle, configuredHostedAppUrl(), m),
            );
            return;
          case "copy-task-code":
            if (menuTaskCode) {
              void navigator.clipboard.writeText(menuTaskCode).then(
                () =>
                  toastManager.add(
                    stackedThreadToast({
                      type: "success",
                      title: gt("Task code copied"),
                      description: menuTaskCode,
                    }),
                  ),
                () =>
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title: gt("Couldn't copy task code"),
                    }),
                  ),
              );
            }
            return;
          case "copy-hub-room-id":
            if (menuHubRoomId) {
              void navigator.clipboard.writeText(menuHubRoomId).then(
                () =>
                  toastManager.add(
                    stackedThreadToast({
                      type: "success",
                      title: gt("Task room ID copied"),
                      description: menuHubRoomId,
                    }),
                  ),
                () =>
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title: gt("Couldn't copy task room ID"),
                    }),
                  ),
              );
            }
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            if (confirmThreadArchive || thread.club?.kind === "task") {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  thread.club?.kind === "task"
                    ? thread.settledOverride === "settled"
                      ? gt('Archive task "{title}"?', { title: thread.title })
                      : gt('Discard task "{title}"?', { title: thread.title })
                    : gt('Archive thread "{title}"?', { title: threadTitle }),
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const change = await changeClubTaskStatus({
              hubRoomId: thread.club?.kind === "task" ? extractClubHubTaskRoomId(thread) : null,
              action: "archive",
              settled: thread.settledOverride === "settled",
              writeHub: setClubHubTaskStatus,
              writeLocal: () =>
                archiveThread(threadRef, {
                  onArchived: () => {
                    didArchive = true;
                  },
                }),
            });
            if (change.kind === "hub-failed") {
              toastManager.add({
                type: "error",
                title: gt("Couldn't update group task status"),
                description:
                  change.error instanceof Error
                    ? change.error.message
                    : gt("Please try again later."),
              });
              return;
            }
            const result = change.local;
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: didArchive
                    ? gt("Thread archived, but navigation failed")
                    : gt("Failed to archive thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            if (
              result._tag === "Success" &&
              thread.club?.kind === "task" &&
              clubLayout?.selectedTaskRef !== null &&
              clubLayout?.selectedTaskRef !== undefined &&
              scopedThreadKey(clubLayout.selectedTaskRef) === scopedThreadKey(threadRef)
            ) {
              applyClubTaskFinishExit(clubLayout, {
                sidePanel: clubLayout.navigationMode !== "tasks",
                isMobile,
                openMobileSidebar: () => setOpenMobile(true),
              });
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    gt('Delete thread "{title}"?', { title: threadTitle }),
                    gt("This permanently clears conversation history for this thread."),
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to delete thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        matchCommand: (candidate) =>
          threadTraversalDirectionFromCommand(candidate) !== null ||
          threadJumpIndexFromCommand(candidate) !== null,
        readContext: () => threadShortcutContext(routeThreadRef),
      });
      const navigateToThreadKey = (targetThreadKey: string | null) => {
        if (!targetThreadKey) return false;
        const targetThread = threadByKey.get(targetThreadKey) ?? archivedTasks.get(targetThreadKey);
        if (!targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToThreadKey(
          resolveAdjacentThreadId({
            threadIds: orderedThreadKeys,
            currentThreadId: routeRowThreadKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToThreadKey(orderedThreadKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    archivedTasks,
    keybindings,
    navigateToThread,
    orderedThreadKeys,
    routeRowThreadKey,
    routeThreadRef,
    threadByKey,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const clubSidebarPanel = resolveClubSidebarPanel({
    navigationMode: clubLayout?.navigationMode ?? null,
    isSearchingThreads,
    taskSegment,
  });

  return (
    <SidebarFolderDrop>
      <SidebarChromeHeader
        isElectron={isElectron}
        taskMode={clubTaskMode}
        membersMode={clubMembersMode}
        zoomMode={zoomMode.enabled}
        zoomSearchOpen={zoomSearchOpen || isSearchingThreads}
        onToggleZoomSearch={() => {
          if (zoomSearchOpen || isSearchingThreads) {
            clearThreadSearch();
          } else {
            setZoomSearchOpen(true);
            requestAnimationFrame(() => threadSearchInputRef.current?.focus());
          }
        }}
      />
      <SidebarContent
        ref={sidebarContentRef}
        className="min-h-full"
        fixedHeader={
          <SidebarGroup
            className="z-[1]"
            data-club-task-header={clubTaskMode ? "" : undefined}
            data-club-message-header={clubInboxMode || clubMembersMode ? "" : undefined}
          >
            <SidebarThreadHeader
              taskMode={clubTaskMode}
              membersMode={clubMembersMode}
              zoomMode={zoomMode.enabled}
              zoomSearchOpen={zoomSearchOpen}
              onCloseZoomSearch={() => {
                clearThreadSearch();
              }}
              searchInputRef={threadSearchInputRef}
              searchQuery={threadSearchQuery}
              onSearchQueryChange={(value) => {
                setThreadSearchQuery(value);
                setSearchHighlightKey(null);
              }}
              onSearchKeyDown={handleThreadSearchKeyDown}
              isSearching={isSearchingThreads}
              searchResultCount={searchResultCount}
              activeSearchResultIndex={activeSearchResultIndex}
              onClearSearch={clearThreadSearch}
            />
            {clubTaskMode ? (
              <ClubTaskTabs
                segment={taskSegment}
                counts={{
                  following: taskSections.following.length + hubTaskFollowing.length,
                  later: taskSections.later.length,
                }}
                completedUnread={
                  hubTaskCompleted.some((room) =>
                    isInitiatedClubHubTaskCompletedUnread(room, hubState.userId),
                  ) ||
                  taskSections.completed.some((thread) => {
                    if (thread.archivedAt !== null || thread.settledOverride !== "settled") {
                      return false;
                    }
                    const meta = taskHubMeta(thread);
                    const room = meta ? (hubRoomsById.get(meta.hubRoomId) ?? null) : null;
                    return (
                      room !== null && isInitiatedClubHubTaskCompletedUnread(room, hubState.userId)
                    );
                  })
                }
                onChange={(segment) => {
                  setTaskSegment(segment);
                  setSearchHighlightKey(null);
                  sidebarContentRef.current
                    ?.closest('[data-slot="scroll-area-viewport"]')
                    ?.scrollTo(0, 0);
                }}
              />
            ) : null}
          </SidebarGroup>
        }
      >
        <SidebarGroup
          className="flex-1"
          data-club-message-list={clubInboxMode ? "" : undefined}
          data-club-task-list={clubTaskMode ? "" : undefined}
          data-club-members-panel={clubMembersMode ? "" : undefined}
          role={clubTaskMode ? "tabpanel" : "presentation"}
          aria-label={
            clubTaskMode ? gt("Task list") : clubMembersMode ? gt("Member list") : undefined
          }
        >
          {clubSidebarPanel === "members" ? (
            <ClubMembersList query={threadSearchQuery} />
          ) : clubSidebarPanel === "insights" ? (
            <p className="club-task-empty" role="status">
              <T>No insights yet</T>
            </p>
          ) : clubSidebarPanel === "search" ? (
            clubInboxMode ? (
              clubInboxSearchResults.length > 0 ? (
                <DndContext
                  sensors={dndSensors}
                  autoScroll={false}
                  onDragStart={(event) => {
                    contextDragKeyRef.current = String(event.active.id);
                  }}
                >
                  <ul
                    ref={searchResultsListRef}
                    id="sidebar-thread-search-results"
                    role="listbox"
                    aria-label={gt("Search conversations")}
                    className="flex flex-col"
                  >
                    {clubInboxSearchResults.map((entry, index) => {
                      const isLocalGroup =
                        entry.kind === "thread" && entry.thread.club?.kind === "group";
                      const clubAgents =
                        entry.kind === "thread"
                          ? serverConfigs.get(entry.thread.environmentId)?.settings.clubAgents
                          : undefined;
                      const agent =
                        entry.kind === "agent"
                          ? entry.agent
                          : entry.kind === "thread" && !isLocalGroup && entry.thread.club?.agentId
                            ? clubAgents?.[entry.thread.club.agentId]
                            : undefined;
                      const groupMembers =
                        entry.kind === "thread"
                          ? resolveLocalGroupAvatarMembers(entry.thread.club, clubAgents)
                          : undefined;
                      const providerEntry =
                        entry.kind === "agent"
                          ? entry.agent.modelSelection
                            ? providerEntriesByEnvironment
                                .get(entry.environmentId)
                                ?.get(entry.agent.modelSelection.instanceId)
                            : undefined
                          : entry.kind === "thread" && !isLocalGroup
                            ? providerEntriesByEnvironment
                                .get(entry.thread.environmentId)
                                ?.get(
                                  agent?.modelSelection?.instanceId ??
                                    entry.thread.runtime?.providerInstanceId ??
                                    entry.thread.modelSelection.instanceId,
                                )
                            : undefined;
                      const isRouteActive =
                        entry.kind === "thread"
                          ? activeRowThreadKey === entry.key
                          : entry.kind === "hubRoom"
                            ? clubLayout?.activeGroupId === entry.room.id
                            : false;
                      return (
                        <ClubInboxSearchResultRow
                          key={entry.key}
                          entry={entry}
                          currentUserId={hubState.userId}
                          agent={agent}
                          {...(groupMembers ? { groupMembers } : {})}
                          providerEntry={providerEntry}
                          isHighlighted={activeSearchResultIndex === index}
                          isRouteActive={isRouteActive}
                          resultId={threadSearchResultId(index)}
                          searchQuery={threadSearchQuery}
                          searchMatchQuery={threadSearch.query}
                          onHighlight={() => setActiveSearchResultIndex(index)}
                          onSelect={() => selectClubInboxSearchResult(entry)}
                          onContextMenu={
                            entry.kind === "thread"
                              ? (event) => {
                                  event.preventDefault();
                                  openClubInboxMenu(
                                    scopeThreadRef(entry.thread.environmentId, entry.thread.id),
                                    { x: event.clientX, y: event.clientY },
                                  );
                                }
                              : undefined
                          }
                        />
                      );
                    })}
                  </ul>
                </DndContext>
              ) : !publicRoomScope ? (
                <p
                  role="status"
                  className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
                >
                  {threadSearch.isPending ? gt("Searching…") : gt("No matching results")}
                </p>
              ) : null
            ) : threadSearchResults.length > 0 || taskHubSearchResults.length > 0 ? (
              <TooltipProvider
                key="sidebar-thread-search-tooltips-150"
                delay={150}
                closeDelay={0}
                timeout={400}
              >
                <DndContext
                  sensors={dndSensors}
                  autoScroll={false}
                  onDragStart={(event) => {
                    contextDragKeyRef.current = String(event.active.id);
                  }}
                >
                  <ul
                    ref={searchResultsListRef}
                    id="sidebar-thread-search-results"
                    role="listbox"
                    aria-label={gt("Thread search results")}
                    className="flex flex-col gap-px"
                  >
                    {taskHubSearchResults.map((room) => (
                      <SortableClubHubTaskCard
                        key={`club-hub-task:${room.id}`}
                        sortableId={`club-hub-task:${room.id}`}
                        task={room}
                        currentUserId={hubState.userId}
                        ownedAgentIds={ownedClubAgentIds}
                        groupName={
                          room.parentRoomId ? hubRoomNameById.get(room.parentRoomId) : null
                        }
                        pendingApprovalsCount={pendingHubApprovalsByTaskRoomId.get(room.id) ?? 0}
                        hasActiveStreams={activeStreamRoomIds.has(room.id)}
                        active={clubLayout?.selectedHubTaskId === room.id}
                        onOpen={() => {
                          openClubHubTask({
                            layout: clubLayout,
                            room,
                            localThreads: allLocalTasksForHubDedup,
                            viewerUserId: hubState.userId,
                          });
                          if (isMobile) setOpenMobile(false);
                        }}
                      />
                    ))}
                    {threadSearchResults.map((thread, index) => {
                      const threadKey = scopedThreadKey(
                        scopeThreadRef(thread.environmentId, thread.id),
                      );
                      return (
                        <SidebarSearchResultRow
                          isSettled={settledThreadKeys.has(threadKey)}
                          key={threadKey}
                          thread={thread}
                          project={
                            projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                          }
                          projectDisplayName={
                            projectDisplayNameByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            ) ?? null
                          }
                          environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                          environmentMachine={
                            environmentMachineById.get(thread.environmentId) ?? "server"
                          }
                          providerEntryByInstanceId={
                            providerEntriesByEnvironment.get(thread.environmentId) ??
                            EMPTY_PROVIDER_ENTRIES
                          }
                          isHighlighted={activeSearchResultIndex === index}
                          isRouteActive={activeRowThreadKey === threadKey}
                          resultId={threadSearchResultId(index)}
                          searchMatch={
                            threadSearchMatchByKey.get(
                              threadSearchMatchKey({
                                environmentId: thread.environmentId,
                                threadId: thread.id,
                              }),
                            ) ?? null
                          }
                          searchQuery={threadSearchQuery}
                          searchMatchQuery={threadSearch.query}
                          onHighlight={() => setActiveSearchResultIndex(index)}
                          onSelect={() => selectThreadSearchResult(thread)}
                          onContextMenu={handleSearchResultContextMenu}
                          onFileDropThreads={handleThreadFileDrop}
                        />
                      );
                    })}
                  </ul>
                </DndContext>
              </TooltipProvider>
            ) : (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                {clubTaskMode
                  ? threadSearch.isPending
                    ? gt("Searching…")
                    : gt("No matching tasks")
                  : threadSearch.isPending
                    ? gt("Searching thread messages…")
                    : gt("No threads found")}
              </p>
            )
          ) : (
            <>
              {clubInboxMode ? (
                <ClubAgentInboxRows
                  providers={providerEntriesByEnvironment}
                  empty={
                    hubState.status !== "connecting" &&
                    hubRoomsLoaded &&
                    !sidebarListItems.some((item) => item.kind === "thread") ? (
                      <ClubInboxEmptyState />
                    ) : null
                  }
                />
              ) : null}
              <TooltipProvider
                key="sidebar-thread-tooltips-150"
                delay={150}
                closeDelay={0}
                timeout={400}
              >
                <DndContext
                  sensors={dndSensors}
                  autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
                  collisionDetection={dndCollisionDetection}
                  modifiers={dndModifiers}
                  onDragStart={handleThreadDragStart}
                  onDragOver={handleThreadDragOver}
                  onDragEnd={handleThreadDragEnd}
                >
                  <SortableContext items={sortableIds} strategy={sidebarSortingStrategy}>
                    <ul
                      ref={attachTreeRef}
                      // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                      // controls.
                      role="presentation"
                      className={cn(
                        "relative flex flex-col",
                        !clubInboxMode && "gap-px",
                        sidebarListItems.length > 0 && "flex-1",
                        actionSweep !== null && "**:pointer-events-none",
                        // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                        // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                        dragState !== null &&
                          "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-30 after:h-px after:content-['']",
                      )}
                    >
                      {(() => {
                        const renderThreadRow = (
                          thread: EnvironmentThreadShell,
                          section: SidebarSection,
                        ) => {
                          const threadKey = scopedThreadKey(
                            scopeThreadRef(thread.environmentId, thread.id),
                          );
                          const jumpLabel = showJumpHints
                            ? (jumpLabelByKey.get(threadKey) ?? null)
                            : null;
                          if (clubInboxMode) {
                            const isLocalGroup = thread.club?.kind === "group";
                            const clubAgents = serverConfigs.get(thread.environmentId)?.settings
                              .clubAgents;
                            const agentId = thread.club?.agentId;
                            const agent =
                              !isLocalGroup && agentId ? clubAgents?.[agentId] : undefined;
                            const groupMembers = resolveLocalGroupAvatarMembers(
                              thread.club,
                              clubAgents,
                            );
                            const entries = providerEntriesByEnvironment.get(thread.environmentId);
                            const instanceId =
                              agent?.modelSelection?.instanceId ??
                              thread.runtime?.providerInstanceId ??
                              thread.modelSelection.instanceId;
                            return (
                              <SortableClubInboxRow
                                key={threadKey}
                                sortableId={threadKey}
                                contextDrag={isContextDrag}
                                sortableDisabled={
                                  section === "snoozed" ||
                                  !draggableThreadKeys.has(threadKey) ||
                                  optimisticDrop !== null
                                }
                                thread={thread}
                                agent={agent}
                                {...(groupMembers ? { groupMembers } : {})}
                                pendingApprovals={
                                  !isLocalGroup && agentId
                                    ? pendingHubApprovalsByAgentId.get(agentId)
                                    : undefined
                                }
                                providerEntry={isLocalGroup ? undefined : entries?.get(instanceId)}
                                active={activeRowThreadKey === threadKey}
                                jumpLabel={jumpLabel}
                                dropVerb={
                                  dragState?.activeKey === threadKey
                                    ? resolveSidebarDropVerb(
                                        dragState.activeSection,
                                        dragTargetSection,
                                      )
                                    : null
                                }
                                onOpen={handleThreadClickStable}
                                onPin={attemptPin}
                                onUnpin={attemptUnpin}
                                onRemove={removeClubConversation}
                                onContextMenu={openClubInboxMenu}
                              />
                            );
                          }
                          return (
                            <SortableThreadRow
                              key={threadKey}
                              sortableId={threadKey}
                              contextDrag={isContextDrag}
                              sortableDisabled={
                                section === "snoozed" ||
                                (clubTaskMode && !clubTaskDragEnabled) ||
                                renamingThreadKey === threadKey ||
                                !draggableThreadKeys.has(threadKey) ||
                                optimisticDrop !== null
                              }
                              thread={thread}
                              variant="card"
                              clubTaskCard={
                                clubTaskMode
                                  ? (() => {
                                      const hubTask = taskHubMeta(thread);
                                      const hubRoom = hubTask
                                        ? (hubRoomsById.get(hubTask.hubRoomId) ?? null)
                                        : null;
                                      const participants = clubTaskParticipantsByKey?.get(
                                        clubTaskParticipantKey(thread.environmentId, thread.id),
                                      );
                                      return {
                                        segment: taskSegment,
                                        source: taskSourceLabel(thread, participants),
                                        hubTask,
                                        hubRoom,
                                        currentUserId: hubState.userId,
                                        participants,
                                        date: formatClubDisplayTime(
                                          taskSegment === "completed"
                                            ? clubTaskFinishedAt(thread)
                                            : clubTaskFeedbackAt(thread, hubRoom),
                                          taskNowMs,
                                          taskSegment === "completed" ? "day" : "stamp",
                                        ),
                                        onDismiss:
                                          taskSegment === "following"
                                            ? () => dismissClubTask(thread)
                                            : undefined,
                                      };
                                    })()
                                  : undefined
                              }
                              variantAction={
                                section === "snoozed"
                                  ? "unsnooze"
                                  : section === "settled"
                                    ? "unsettle"
                                    : "settle"
                              }
                              settlementSupported={serverConfigs.has(thread.environmentId)}
                              snoozeSupported={serverConfigs.has(thread.environmentId)}
                              pinningSupported={serverConfigs.has(thread.environmentId)}
                              isPinned={thread.pinnedAt != null}
                              dropVerb={
                                dragState?.activeKey === threadKey
                                  ? resolveSidebarDropVerb(
                                      dragState.activeSection,
                                      dragTargetSection,
                                    )
                                  : null
                              }
                              dragOverPinned={
                                dragState?.activeKey === threadKey && dragTargetSection === "pinned"
                              }
                              sweepAction={
                                actionSweep?.keys.has(threadKey) ? actionSweep.action : null
                              }
                              snoozeWakeLabelText={
                                !clubTaskMode &&
                                section === "snoozed" &&
                                thread.snoozedUntil != null
                                  ? snoozeWakeLabel(thread.snoozedUntil, {
                                      now: new Date().toISOString(),
                                    })
                                  : null
                              }
                              wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                              isActive={activeRowThreadKey === threadKey}
                              revealRef={
                                activeRowThreadKey === threadKey ? revealActiveRow : undefined
                              }
                              isRouteThread={routeThreadKey === threadKey}
                              readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
                              jumpLabel={jumpLabel}
                              currentEnvironmentId={primaryEnvironmentId}
                              environmentLabel={
                                environmentLabelById.get(thread.environmentId) ?? null
                              }
                              environmentMachine={
                                environmentMachineById.get(thread.environmentId) ?? "server"
                              }
                              scratchMachineLabel={scratchMachineLabelFor(thread)}
                              project={
                                projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                                null
                              }
                              projectDisplayName={
                                projectDisplayNameByKey.get(
                                  `${thread.environmentId}:${thread.projectId}`,
                                ) ?? null
                              }
                              providerEntryByInstanceId={
                                providerEntriesByEnvironment.get(thread.environmentId) ??
                                EMPTY_PROVIDER_ENTRIES
                              }
                              timestampFormat={timestampFormat}
                              onThreadClick={handleThreadClickStable}
                              onThreadActivate={navigateToThread}
                              onStartRename={startThreadRename}
                              onRenameTitleChange={setRenamingTitle}
                              onCommitRename={commitThreadRename}
                              onCancelRename={cancelThreadRename}
                              isRenaming={renamingThreadKey === threadKey}
                              renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                              onContextMenu={handleThreadContextMenu}
                              onSettle={attemptSettleStable}
                              onActionSweepStart={startActionSweep}
                              onUnsettle={attemptUnsettle}
                              onSnooze={attemptSnooze}
                              onUnsnooze={attemptUnsnooze}
                              onUnpin={attemptUnpin}
                              onAcknowledgeWoke={acknowledgeWoke}
                              onFileDropThreads={handleThreadFileDrop}
                            />
                          );
                        };
                        const dragFromSection = isContextDrag
                          ? null
                          : (dragState?.activeSection ?? null);
                        const activeSectionLabel = clubTaskMode
                          ? taskSegment === "later"
                            ? gt("Later")
                            : gt("Following")
                          : gt("Active");
                        const activeSectionCount = clubInboxMode
                          ? clubInboxActiveRows.length
                          : clubTaskDragEnabled
                            ? clubTaskFollowingRows.length
                            : activeThreads.length;
                        const items: ReactNode[] = [];
                        if (!clubLayout) {
                          items.push(
                            <SidebarDraftBlock
                              key="draft-sessions"
                              scopedProjectKeys={scopedProjectKeys}
                              routeDraftId={routeDraftIdForRows}
                              onNavigateToDraft={navigateToDraft}
                              onDraftContextMenu={handleDraftContextMenu}
                            />,
                          );
                        }
                        for (const item of sidebarListItems) {
                          if (item.kind === "marker") {
                            switch (item.marker) {
                              case "pinned-header":
                                items.push(
                                  <SidebarDragBoundary
                                    key="pinned-header"
                                    marker="pinned-header"
                                    label={gt("Pinned")}
                                    visible={dragFromSection !== null}
                                    isDropTarget={dragTargetSection === "pinned"}
                                    compactGap={clubInboxMode}
                                  />,
                                );
                                break;
                              case "pinned-divider":
                                items.push(
                                  <SidebarDragBoundary
                                    key="pinned-divider"
                                    marker="pinned-divider"
                                    label={activeSectionLabel}
                                    visible={dragFromSection !== null}
                                    isDropTarget={dragTargetSection === "active"}
                                    compactGap={clubInboxMode}
                                  />,
                                );
                                break;
                              case "active-placeholder":
                                items.push(
                                  <SidebarSectionPlaceholder
                                    key="active-placeholder"
                                    marker="active-placeholder"
                                    label={activeSectionLabel}
                                    showHint={
                                      dragFromSection !== null &&
                                      (activeSectionCount === 0 ||
                                        (dragFromSection === "active" &&
                                          activeSectionCount === 1 &&
                                          dragTargetSection !== null &&
                                          dragTargetSection !== "active"))
                                    }
                                    isDropTarget={dragTargetSection === "active"}
                                    compactGap={clubInboxMode}
                                  />,
                                );
                                break;
                            }
                            continue;
                          }
                          if (clubInboxMode) {
                            const groupRoom = clubInboxGroupByKey.get(item.key);
                            if (groupRoom) {
                              items.push(
                                <ClubGroupInboxRow
                                  key={item.key}
                                  sortableId={item.key}
                                  room={groupRoom}
                                  currentUserId={hubState.userId}
                                  pendingApprovalCount={
                                    pendingHubApprovalsByRoomId.get(groupRoom.id) ?? 0
                                  }
                                />,
                              );
                              continue;
                            }
                          }
                          if (clubTaskMode) {
                            const hubTask = hubTaskByKey.get(item.key);
                            if (hubTask) {
                              items.push(
                                <SortableClubHubTaskCard
                                  key={item.key}
                                  sortableId={item.key}
                                  task={hubTask}
                                  currentUserId={hubState.userId}
                                  ownedAgentIds={ownedClubAgentIds}
                                  groupName={
                                    hubTask.parentRoomId
                                      ? hubRoomNameById.get(hubTask.parentRoomId)
                                      : null
                                  }
                                  pendingApprovalsCount={
                                    pendingHubApprovalsByTaskRoomId.get(hubTask.id) ?? 0
                                  }
                                  hasActiveStreams={activeStreamRoomIds.has(hubTask.id)}
                                  active={clubLayout?.selectedHubTaskId === hubTask.id}
                                  onOpen={() => {
                                    openClubHubTask({
                                      layout: clubLayout,
                                      room: hubTask,
                                      localThreads: allLocalTasksForHubDedup,
                                      viewerUserId: hubState.userId,
                                    });
                                    if (isMobile) setOpenMobile(false);
                                  }}
                                />,
                              );
                              continue;
                            }
                          }
                          const thread = threadByKey.get(item.key) ?? archivedTasks.get(item.key);
                          if (!thread) continue;
                          items.push(renderThreadRow(thread, item.section));
                        }
                        return items;
                      })()}
                      {showTaskHistory &&
                      archive.isLoading &&
                      taskRows.length + hubTaskByKey.size === 0 ? (
                        <li role="status" className="club-task-empty">
                          <T>Loading tasks…</T>
                        </li>
                      ) : null}
                      {showTaskHistory && archive.error ? (
                        <li className="club-task-empty">
                          <button type="button" onClick={archive.refresh}>
                            <T>Couldn't load task history. Retry</T>
                          </button>
                        </li>
                      ) : null}
                      {clubTaskMode &&
                      taskRows.length + hubTaskByKey.size === 0 &&
                      !(showTaskHistory && (archive.isLoading || archive.error)) &&
                      !(taskSegment === "completed" && hiddenSettledCount > 0) ? (
                        <li className="club-task-empty" role="status">
                          {taskSegment === "following"
                            ? gt("No tasks you're following")
                            : taskSegment === "completed"
                              ? gt("No completed tasks")
                              : gt("No snoozed tasks")}
                        </li>
                      ) : null}
                      {hiddenSettledCount > 0 &&
                      (!clubLayout || (clubTaskMode && taskSegment === "completed")) ? (
                        <li className="list-none">
                          <button
                            type="button"
                            data-sidebar-row="settled:more"
                            aria-disabled={olderSettledShelf.loading}
                            onClick={() => {
                              if (olderSettledShelf.loading) return;
                              olderSettledShelf.retry();
                              showMoreSettled();
                            }}
                            className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
                          >
                            {/* Plus means "add", so revealing more uses a chevron. */}
                            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                            {clubTaskMode
                              ? olderSettledShelf.loading
                                ? gt("Loading tasks…")
                                : olderSettledShelf.failed
                                  ? gt("Couldn't load. Retry")
                                  : gt("Load more tasks")
                              : olderSettledShelf.loading
                                ? gt("Loading")
                                : olderSettledShelf.failed
                                  ? gt("Could not load older threads. Retry")
                                  : gt("Show {value1} more", {
                                      value1: Math.min(hiddenSettledCount, SETTLED_TAIL_PAGE_COUNT),
                                    })}
                          </button>
                        </li>
                      ) : null}
                    </ul>
                  </SortableContext>
                </DndContext>
              </TooltipProvider>
            </>
          )}
          {clubSidebarPanel === "search" && clubInboxMode && publicRoomScope && publicRoomQuery ? (
            <ClubPublicRoomResults
              key={JSON.stringify([publicRoomScope, publicRoomQuery])}
              scope={publicRoomScope}
              query={publicRoomQuery}
              inbox={{
                roomIds: new Set(
                  clubInboxSearchResults.flatMap((entry) =>
                    entry.kind === "hubRoom" ? [entry.room.id] : [],
                  ),
                ),
                hasResults: clubInboxSearchResults.length > 0,
                searching: threadSearch.isPending,
              }}
              onOpen={(room) => {
                clearThreadSearch();
                if (hubRooms.find((joined) => joined.id === room.id)?.hidden) {
                  void setClubHubRoomPrefs({ roomId: room.id, hidden: false }).catch(() => {});
                }
                clubLayout?.openGroup(room.id);
                if (isMobile) setOpenMobile(false);
              }}
            />
          ) : null}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter />
    </SidebarFolderDrop>
  );
}
