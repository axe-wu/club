import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createOlderSettledThreadAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import { createSteadyShellAtoms } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  createClubTaskParticipantPendingCardsAtom,
  createClubTaskParticipantUserInputsAtom,
} from "../features/club/clubParticipantPending";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "./pending-thread-creation";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { threadOutboxManager } from "./thread-outbox";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
);
export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime, {
  snapshotWindow: "compact",
});
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});
/** Counts the app's returns from the background; `App.tsx` adds them. */
export const foregroundReturnsAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-foreground-returns"),
);
/**
 * `flag` is true from the first mount of `mount` until its last unmount. The registry drops an
 * unmounted atom one task later, so a view that hands over to another in one commit keeps it true.
 */
function mountedFlag(label: string) {
  const flag = Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(label));
  const mount = Atom.make((get) => {
    const { registry } = get;
    registry.set(flag, true);
    // `get` is closed before finalizers run, so it cannot clear the flag.
    get.addFinalizer(() => registry.set(flag, false));
    return null;
  }).pipe(Atom.withLabel(`${label}-mount`));
  return { flag, mount };
}
const threadListOnScreen = mountedFlag("mobile-thread-list-on-screen");
const liveThreadRowView = mountedFlag("mobile-live-thread-row-view");
const noViewAtom = Atom.make(null).pipe(Atom.keepAlive, Atom.withLabel("mobile-no-view"));
const steadyShellsOnScreenAtom = Atom.make(
  (get) => get(threadListOnScreen.flag) && !get(liveThreadRowView.flag),
).pipe(Atom.withLabel("mobile-steady-shells-on-screen"));

/** Tells steady shells a thread list is visible, so catch-ups batch instead of jumping. */
export function useThreadListOnScreen(onScreen: boolean) {
  useAtomMount(onScreen ? threadListOnScreen.mount : noViewAtom);
}

/** Tells steady shells a sheet that plans moves from rows is open, so rows show live. */
export function useLiveThreadRows() {
  useAtomMount(liveThreadRowView.mount);
}

const steadyShells = createSteadyShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  rowActionsAtom: threadEnvironment.rowActionsAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  foregroundAtom: foregroundReturnsAtom,
  onScreenAtom: steadyShellsOnScreenAtom,
});
/**
 * The threads that lists arrange. Rows wait while their environment catches up, so a list
 * changes once when environments connect, or in two updates for environments that miss it,
 * not once per environment. Requests and removals do not wait.
 */
export const steadyShellsHoldingAtom = steadyShells.holdingAtom;
/** Environments whose listed rows may be out of date, after a short delay; see client-runtime. */
export const staleThreadRowEnvironmentIdsAtom = steadyShells.staleRowEnvironmentIdsAtom;
/** The same, for hosts checking in rather than retrying: the header's syncing status. */
export const syncingThreadsEnvironmentIdsAtom = steadyShells.syncingEnvironmentIdsAtom;
/** The environment's socket has not answered since the app came back. */
export const unconfirmedEnvironmentAtom = steadyShells.unconfirmedAtom;

/** Shows every environment's latest rows now, for an action that plans from the list. */
export function showLatestThreadRows() {
  appAtomRegistry.update(steadyShells.latestRequestsAtom, (count) => count + 1);
}

const steadyNavigationShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: steadyShells.snapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});
export const steadyNavigationThreadShellsAtom = steadyNavigationShells.navigationThreadShellsAtom;
/** Search lists read the live rows, so a match that arrives while searching shows. */
export const searchThreadShellsAtom = environmentThreadShells.liveNavigationThreadShellsAtom;
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
export const clubTaskParticipantUserInputsAtom = createClubTaskParticipantUserInputsAtom({
  visibleThreadShellsAtom: environmentThreadShells.visibleThreadShellsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
export const clubTaskParticipantPendingCardsAtom = createClubTaskParticipantPendingCardsAtom({
  visibleThreadShellsAtom: environmentThreadShells.visibleThreadShellsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
  quietThreadAtom: environmentThreadDetails.quietThreadAtom,
});

// Long enough for the opened screen to subscribe; its subscription keeps the thread after this.
const OPENING_THREAD_HOLD_MS = 3_000;
let pendingOpeningHold: {
  readonly release: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
} | null = null;

function releasePendingOpeningHold() {
  if (pendingOpeningHold === null) return;
  const current = pendingOpeningHold;
  pendingOpeningHold = null;
  clearTimeout(current.timer);
  current.release();
}

/**
 * Starts loading a thread being opened before its screen renders and subscribes, which
 * otherwise waits for navigation to commit. Switching to a different thread immediately
 * releases any previous unmounted hold so its in-flight snapshot does not block the relay.
 */
export function startOpeningEnvironmentThread(environmentId: EnvironmentId, threadId: ThreadId) {
  // A thread whose creation is still queued would load as not found and stay deleted;
  // the opened screen loads it once creation is delivered.
  const threadKey = scopedThreadKey(environmentId, threadId);
  const { detailRef } = selectThreadCreationDetail({
    threadRef: { environmentId, threadId },
    threadKey,
    queuedMessagesByThreadKey: appAtomRegistry.get(
      threadOutboxManager.queuedMessagesByThreadKeyAtom,
    ),
    outcomes: appAtomRegistry.get(pendingThreadCreationOutcomesAtom),
  });
  if (detailRef === null) return;
  if (pendingOpeningHold !== null) {
    releasePendingOpeningHold();
  }
  const release = appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
  const timer = setTimeout(() => {
    if (pendingOpeningHold?.timer === timer) {
      pendingOpeningHold = null;
    }
    release();
  }, OPENING_THREAD_HOLD_MS);
  pendingOpeningHold = { release, timer };
}

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("mobile-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = AsyncResult.getOrElse(
    result,
    () => EMPTY_ENVIRONMENT_THREAD_STATE,
  ) as EnvironmentThreadState;
  return state;
}
