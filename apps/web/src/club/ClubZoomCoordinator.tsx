import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentCatalog } from "../connection/catalog";
import { useConnectedEnvironmentIds } from "../state/environments";
import { useClubTaskShellState } from "./useClubArchivedTasks";
import {
  useAllEnvironmentShellsBootstrapped,
  useServerConfigs,
  useProjects,
} from "../state/entities";

import { useEffect } from "react";

import {
  useClubHubHasSession,
  useClubHubRooms,
  useClubHubRoomsLoaded,
  useClubHubState,
} from "./clubHubStore";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { setClubZoomProject, useClubZoomMode } from "./clubZoomMode";
import {
  isZoomAllowedHubRoom,
  resolveZoomProject,
  matchesZoomTaskView,
  zoomTaskOwnerId,
  shouldPreserveZoomSelection,
} from "./clubZoomMode.logic";
import { useZoomSelectableProjects } from "./ClubZoomProjectPicker";

export function ClubZoomCoordinator() {
  const layout = useClubWorkspaceLayout();
  const hasHubSession = useClubHubHasSession();
  const hubRooms = useClubHubRooms();
  const hubRoomsLoaded = useClubHubRoomsLoaded();
  const hubState = useClubHubState();
  const zoomMode = useClubZoomMode();
  const selectableProjects = useZoomSelectableProjects();
  const project = resolveZoomProject(selectableProjects, zoomMode);

  const { task, loading } = useClubTaskShellState(
    zoomMode.enabled ? (layout?.selectedTaskRef ?? null) : null,
  );
  const ownerId = task ? zoomTaskOwnerId(task) : null;
  const { task: owner, loading: ownerLoading } = useClubTaskShellState(
    task && ownerId ? scopeThreadRef(task.environmentId, ownerId) : null,
  );
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const connected = useConnectedEnvironmentIds();
  const configs = useServerConfigs(),
    projects = useProjects();
  const ready =
    useAllEnvironmentShellsBootstrapped() &&
    configs.size > 0 &&
    projects.every((p) => configs.has(p.environmentId));
  const preserve = shouldPreserveZoomSelection(
    zoomMode.environmentId,
    zoomMode.environmentId !== null && catalog.entries.has(zoomMode.environmentId),
    connected,
    configs,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 项目加载或删除后将持久化的 Zoom 项目 ID 校正到有效真实项目。
  useEffect(() => {
    if (
      ready &&
      catalog.isReady &&
      !preserve &&
      zoomMode.enabled &&
      ((project?.id ?? null) !== zoomMode.projectId ||
        (project?.environmentId ?? null) !== zoomMode.environmentId)
    ) {
      setClubZoomProject(project);
    }
  }, [ready, catalog.isReady, preserve, project, zoomMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 单机无 Hub 会话或进入 Zoom 专注态时退出被隐藏的 Members/Hub 群聊/群任务页面，避免停留在空白外部上下文。
  useEffect(() => {
    if (!layout) return;
    if (!hasHubSession) {
      if (layout.navigationMode === "members") {
        layout.setNavigationMode("messages");
      }
      if (layout.activeGroupId !== null) {
        layout.closeGroup();
      }
      if (layout.selectedHubTaskId !== null) {
        layout.clearSelectedTask();
      }
      return;
    }
    if (!zoomMode.enabled) return;
    if (layout.navigationMode === "members") {
      layout.setNavigationMode("tasks");
    }
    if (layout.activeGroupId !== null && hubRoomsLoaded) {
      const activeRoom = hubRooms.find((room) => room.id === layout.activeGroupId);
      if (!activeRoom || !isZoomAllowedHubRoom(activeRoom, hubState.userId)) {
        layout.closeGroup();
      }
    }
    if (
      layout.selectedHubTaskId !== null ||
      (ready &&
        layout.selectedTaskRef &&
        !loading &&
        !ownerLoading &&
        (!task || !matchesZoomTaskView(task, project, owner)))
    ) {
      layout.clearSelectedTask();
    }
  }, [
    hasHubSession,
    hubRooms,
    hubRoomsLoaded,
    hubState.userId,
    zoomMode.enabled,
    layout,
    ready,
    task,
    project,
    owner,
    loading,
    ownerLoading,
  ]);

  return null;
}
