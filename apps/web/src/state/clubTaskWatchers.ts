import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type ClubTaskWatcherItem,
  type ClubTaskWatchersListInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

const EMPTY_WATCHERS: ReadonlyArray<ClubTaskWatcherItem> = [];
const emptyWatchersAtom = Atom.make(
  AsyncResult.initial<{ readonly watchers: ReadonlyArray<ClubTaskWatcherItem> }>(),
);

export const clubTaskWatchersEnvironment = {
  subscribe: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "club:task-watchers:live",
    tag: WS_METHODS.clubSubscribeTaskWatchers,
  }),
  cancel: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club:task-watchers:cancel",
    tag: WS_METHODS.clubCancelTaskWatcher,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, input.kind, input.id, input.taskThreadId ?? null]),
    },
  }),
};

export function useClubTaskWatchers(
  environmentId: EnvironmentId | null,
  input: ClubTaskWatchersListInput,
): {
  readonly watchers: ReadonlyArray<ClubTaskWatcherItem>;
  readonly loading: boolean;
  readonly error: boolean;
  readonly available: boolean;
} {
  const hasTarget = input.threadId !== undefined || input.hubRoomId !== undefined;
  const enabled = environmentId !== null && hasTarget;
  const result = useAtomValue(
    enabled ? clubTaskWatchersEnvironment.subscribe({ environmentId, input }) : emptyWatchersAtom,
  );
  if (!enabled) {
    return { watchers: EMPTY_WATCHERS, loading: false, error: false, available: !hasTarget };
  }
  if (AsyncResult.isSuccess(result)) {
    return { watchers: result.value.watchers, loading: false, error: false, available: true };
  }
  if (AsyncResult.isWaiting(result) || AsyncResult.isInitial(result)) {
    return { watchers: EMPTY_WATCHERS, loading: true, error: false, available: true };
  }
  return { watchers: EMPTY_WATCHERS, loading: false, error: true, available: true };
}
