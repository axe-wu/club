import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  presentThreadShell,
  scopeProject,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const archivedThreadShellAtomFamily = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    if (ref === null) return null;
    const snapshot = get(archivedSnapshotAtom(ref.environmentId));
    const entry =
      snapshot._tag === "Success"
        ? snapshot.value.threads.find((thread) => thread.id === ref.threadId)
        : undefined;
    return entry ? presentThreadShell(ref.environmentId, entry) : null;
  }).pipe(Atom.withLabel(`web:archived-thread-shell:${key}`));
});

export function archivedThreadShellAtom(ref: ScopedThreadRef) {
  return archivedThreadShellAtomFamily(scopedThreadKey(ref));
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

function readArchivedSnapshot(environmentId: EnvironmentId) {
  return AsyncResult.getOrElse(
    appAtomRegistry.get(archivedSnapshotAtom(environmentId)),
    () => null,
  );
}

export function readArchivedThreadShell(target: ScopedThreadRef): EnvironmentThreadShell | null {
  const snapshot = readArchivedSnapshot(target.environmentId);
  const thread = snapshot?.threads.find((entry) => entry.id === target.threadId);
  return thread ? presentThreadShell(target.environmentId, thread) : null;
}

export function readArchivedThreadShells(
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentThreadShell> {
  const snapshot = readArchivedSnapshot(environmentId);
  return snapshot
    ? snapshot.threads.map((thread) => presentThreadShell(environmentId, thread))
    : [];
}

export function readArchivedProject(ref: ScopedProjectRef): EnvironmentProject | null {
  const snapshot = readArchivedSnapshot(ref.environmentId);
  const project = snapshot?.projects.find((entry) => entry.id === ref.projectId);
  return project ? scopeProject(ref.environmentId, project) : null;
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  };

  return {
    ...result,
    refresh,
  };
}
