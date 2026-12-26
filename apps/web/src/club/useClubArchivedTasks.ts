import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";

import { useArchivedThreadSnapshots } from "../lib/archivedThreadsState";
import { useQuietThreadShell } from "../state/entities";
import { isTopLevelClubTask } from "./clubTaskState";

export function useClubArchivedTasks(environmentIds: readonly EnvironmentId[]) {
  const archive = useArchivedThreadSnapshots(environmentIds);
  const tasks = archive.snapshots.flatMap(({ environmentId, snapshot }) =>
    snapshot.threads
      .filter((thread) => isTopLevelClubTask(thread) && thread.archivedAt !== null)
      .map((thread) => presentThreadShell(environmentId, thread)),
  );
  return { ...archive, tasks };
}

export function useClubTaskShell(ref: ScopedThreadRef | null) {
  return useClubTaskShellState(ref).task;
}

export function useClubTaskShellState(ref: ScopedThreadRef | null) {
  const live = useQuietThreadShell(ref);
  const { tasks, isLoading } = useClubArchivedTasks(ref && !live ? [ref.environmentId] : []);
  const task =
    live ??
    (ref
      ? tasks.find(
          (task) =>
            scopedThreadKey(scopeThreadRef(task.environmentId, task.id)) === scopedThreadKey(ref),
        )
      : undefined) ??
    null;
  return { task, loading: ref !== null && !task && isLoading };
}
