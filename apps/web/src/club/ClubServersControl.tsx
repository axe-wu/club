import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  immediateThreadRelationships,
  deriveThreadRelationshipGraph,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  type DiscoveredLocalServer,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  ActivityIcon,
  AppWindowIcon,
  ExternalLinkIcon,
  GitForkIcon,
  GlobeIcon,
  LoaderCircleIcon,
  PowerIcon,
  ServerIcon,
  SmartphoneIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { type MouseEvent, useState } from "react";

import { resolveDiscoveredServerUrl } from "../browser/browserTargetResolver";
import { closePreviewSession } from "../components/preview/closePreviewSession";
import { openDiscoveredPort } from "../components/preview/openDiscoveredPort";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { ThreadRelationshipsPanel } from "../components/chat/ThreadRelationshipsControl";
import { ThreadServersPanel } from "../components/chat/ThreadServersPanel";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { ScrollArea } from "../components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { isMacPlatform } from "../lib/utils";
import { observeVisibleAnimation } from "../lib/visibleAnimation";
import { readLocalApi } from "../localApi";
import { useThreadDiscoveredPorts } from "../portDiscoveryState";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { useActivePreviewSessions, useThreadPreviewState } from "../previewStateStore";
import { deviceEnvironment, useDeviceState } from "../state/device";
import {
  readThreadShell,
  useQuietThreadShells,
  useServerConfigs,
  useQuietThreadProjection,
  useThreadRelationshipShells,
} from "../state/entities";
import { useEnvironment } from "../state/environments";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { previewEnvironment } from "../state/preview";
import { environmentProjects } from "../state/projects";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  type ClubRunningBrowserEntry,
  type ClubRunningDeviceEntry,
  type EnvironmentDeviceStateInput,
  collectEnvironmentConfiguredServerUrls,
  collectGlobalRunningBrowsers,
  collectGlobalRunningDevices,
  collectThreadRunningBrowsers,
  collectThreadRunningDevices,
  countClubRunningResources,
  formatDiscoveredServerSourceMeta,
  formatRunningBrowserMeta,
  formatRunningBrowserTitle,
  formatRunningDeviceMeta,
  isOwnedDiscoveredServer,
  resolveDeviceQuickCloseAction,
  resolveDeviceQuickCloseMode,
} from "./clubServers.logic";
import { applyClubTaskBackResolution, useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { resolveClubParentOpen, resolveSubagentParentRef } from "./clubWorkspaceLayout.logic";
import { ClubThreadPullRequestsButton } from "./ClubPullRequestsControl";

interface ConnectedServerEntry {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly server: DiscoveredLocalServer;
}

const connectedDiscoveredServersAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const projects = get(environmentProjects.projectsAtom);
  const items: ConnectedServerEntry[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    const configuredUrls = collectEnvironmentConfiguredServerUrls(projects, environmentId);
    const result = get(
      previewEnvironment.discoveredServers({
        environmentId,
        input: configuredUrls.length > 0 ? { configuredUrls } : {},
      }),
    );
    const servers = AsyncResult.isSuccess(result) ? result.value.servers : [];
    for (const server of servers) {
      items.push({
        environmentId,
        environmentLabel: presentation.entry.target.label,
        server,
      });
    }
  }
  return items;
}).pipe(Atom.withLabel("club:connected-discovered-servers"));

const connectedDeviceStatesAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const serverConfigs = get(environmentServerConfigsAtom);
  const items: EnvironmentDeviceStateInput[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    if (serverConfigs.get(environmentId)?.settings.enableDeviceSupport !== true) continue;
    const result = get(deviceEnvironment.state({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result)) continue;
    items.push({ environmentId, state: result.value });
  }
  return items;
}).pipe(Atom.withLabel("club:connected-device-states"));

function reportResourceActionFailure(title: string, error: unknown): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : String(error),
    }),
  );
}

function resolveThreadOwnerLabel(
  thread: ReturnType<typeof useQuietThreadShells>[number] | undefined,
  serverConfigs: ReturnType<typeof useServerConfigs>,
): string | null {
  if (!thread) return null;
  const agentId = thread.club?.agentId;
  const agentName = agentId
    ? serverConfigs.get(thread.environmentId)?.settings.clubAgents[agentId]?.name
    : undefined;
  return thread.club?.kind === "task"
    ? `${agentName ? `${agentName} · ` : ""}${thread.title}`
    : (agentName ?? thread.title);
}

function ClubBrowserResourceRow({
  entry,
  ownerLabel,
  showKind = true,
  onOpen,
  openTooltip,
}: {
  entry: ClubRunningBrowserEntry;
  ownerLabel: string | null;
  showKind?: boolean;
  onOpen: () => void;
  openTooltip: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const canClose = useAtomValue(previewEnvironment.close.permissionAtom(entry.environmentId));
  const closePreview = useAtomCommand(previewEnvironment.close, { reportFailure: false });
  const [closing, setClosing] = useState(false);

  const title = formatRunningBrowserTitle(entry.snapshot, resolve);
  const meta = formatRunningBrowserMeta(entry.snapshot, ownerLabel, resolve, { showKind });

  const close = async () => {
    if (closing || !canClose) return;
    setClosing(true);
    const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
    const result = await closePreviewSession({
      closePreview,
      snapshot: entry.snapshot,
      tabId: entry.tabId,
      threadRef,
    });
    setClosing(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportResourceActionFailure(
          gt("Couldn't close browser tab"),
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    const miniStore = usePreviewMiniPlayerStore.getState();
    const current = miniStore.byThreadKey[scopedThreadKey(threadRef)];
    if (current?.source.kind === "browser" && current.source.tabId === entry.tabId) {
      miniStore.close(threadRef, current.source);
    }
  };

  return (
    <li className="group flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-muted/60">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={onOpen}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        >
          <AppWindowIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-xs font-medium text-foreground">{title}</span>
            {meta ? <span className="truncate text-2xs text-muted-foreground">{meta}</span> : null}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="top">{openTooltip}</TooltipPopup>
      </Tooltip>
      {canClose ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-destructive"
                aria-label={gt("Close {name}", { name: title })}
                disabled={closing}
                onClick={() => void close()}
              />
            }
          >
            {closing ? (
              <LoaderCircleIcon
                ref={observeVisibleAnimation}
                className="size-3 motion-safe:visible-animate-spin"
              />
            ) : (
              <XIcon className="size-3" />
            )}
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Close page")}</TooltipPopup>
        </Tooltip>
      ) : null}
    </li>
  );
}

function ClubDeviceResourceRow({
  entry,
  scope,
  ownerLabel,
  onOpen,
  openTooltip,
}: {
  entry: ClubRunningDeviceEntry;
  scope: "global" | "thread";
  ownerLabel: string | null;
  onOpen: (() => void) | null;
  openTooltip?: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const canOperate = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  const closeDevice = useAtomCommand(deviceEnvironment.close, { reportFailure: false });
  const shutdownDevice = useAtomCommand(deviceEnvironment.shutdown, { reportFailure: false });
  const [closing, setClosing] = useState(false);

  const closeMode = resolveDeviceQuickCloseMode({
    physical: entry.physical,
    hostKind: entry.hostKind,
    sharedWithOtherThreads: entry.sharedWithOtherThreads,
  });
  const closeAction = resolveDeviceQuickCloseAction(entry, scope);
  const isSimlock = entry.hostKind === "simlock";
  const closeable =
    canOperate && (closeAction.kind !== "close-session" || closeAction.threadIds.length > 0);
  const meta = formatRunningDeviceMeta(
    entry,
    { showOwnership: scope === "global", ownerLabel },
    resolve,
  );
  const closeActionLabel =
    closeMode === "close-session"
      ? gt("End device session")
      : isSimlock
        ? gt("Return device to pool")
        : gt("Power off simulator");

  const closeFailureTitle =
    closeMode === "close-session"
      ? gt("Could not end device session")
      : isSimlock
        ? gt("Could not return device to pool")
        : gt("Could not power off simulator");

  const close = async () => {
    if (closing || !closeable) return;
    setClosing(true);
    try {
      if (closeAction.kind === "shutdown") {
        const result = await shutdownDevice({
          environmentId: entry.environmentId,
          input: {
            hostId: entry.hostId,
            deviceId: entry.deviceId,
            platform: entry.platform,
          },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            reportResourceActionFailure(closeFailureTitle, squashAtomCommandFailure(result));
          }
          return;
        }
      } else if (closeAction.kind === "close-if-unused") {
        const result = await closeDevice({
          environmentId: entry.environmentId,
          input: {
            threadId: closeAction.threadId,
            hostId: entry.hostId,
            deviceId: entry.deviceId,
            shutdownIfUnused: true,
          },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            reportResourceActionFailure(closeFailureTitle, squashAtomCommandFailure(result));
          }
          return;
        }
      } else {
        for (const threadId of closeAction.threadIds) {
          const result = await closeDevice({
            environmentId: entry.environmentId,
            input: {
              threadId,
              hostId: entry.hostId,
              deviceId: entry.deviceId,
              shutdown: false,
            },
          });
          if (result._tag === "Failure") {
            if (!isAtomCommandInterrupted(result)) {
              reportResourceActionFailure(closeFailureTitle, squashAtomCommandFailure(result));
            }
            return;
          }
        }
      }

      const miniStore = usePreviewMiniPlayerStore.getState();
      const closedThreadIds =
        closeAction.kind === "close-if-unused"
          ? [closeAction.threadId]
          : closeAction.kind === "close-session"
            ? closeAction.threadIds
            : entry.threadIds;
      for (const threadId of closedThreadIds) {
        const ref = scopeThreadRef(entry.environmentId, threadId);
        const current = miniStore.byThreadKey[scopedThreadKey(ref)];
        if (
          current?.source.kind === "device" &&
          current.source.hostId === entry.hostId &&
          current.source.deviceId === entry.deviceId
        ) {
          miniStore.close(ref, current.source);
        }
      }
    } finally {
      setClosing(false);
    }
  };

  const labelContent = (
    <>
      <SmartphoneIcon aria-hidden className="size-3.5 shrink-0 text-success" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-medium text-foreground">{entry.name}</span>
        <span className="truncate text-2xs text-muted-foreground">{meta}</span>
      </span>
    </>
  );

  return (
    <li className="group flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-muted/60">
      {onOpen ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={onOpen}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              />
            }
          >
            {labelContent}
          </TooltipTrigger>
          <TooltipPopup side="top">{openTooltip ?? gt("Open floating preview")}</TooltipPopup>
        </Tooltip>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2 text-left">{labelContent}</div>
      )}
      {closeable ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-destructive"
                aria-label={`${closeActionLabel}: ${entry.name}`}
                disabled={closing}
                onClick={() => void close()}
              />
            }
          >
            {closing ? (
              <LoaderCircleIcon
                ref={observeVisibleAnimation}
                className="size-3 motion-safe:visible-animate-spin"
              />
            ) : closeMode === "shutdown" ? (
              <PowerIcon className="size-3" />
            ) : (
              <XIcon className="size-3" />
            )}
          </TooltipTrigger>
          <TooltipPopup side="top">{closeActionLabel}</TooltipPopup>
        </Tooltip>
      ) : null}
    </li>
  );
}

/** 会话/任务顶栏：当前会话存在本地服务、内置浏览器标签或已绑定模拟器时显示。 */
function ClubThreadServersButton({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const [open, setOpen] = useState(false);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const servers = useThreadDiscoveredPorts({ environmentId, threadId });
  const previewState = useThreadPreviewState(threadRef);
  const deviceEnabled =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.settings.enableDeviceSupport ===
    true;
  const { state: deviceState } = useDeviceState(deviceEnabled ? environmentId : null);

  const browsers = collectThreadRunningBrowsers(environmentId, threadId, previewState.sessions);
  const devices = deviceEnabled
    ? collectThreadRunningDevices(environmentId, threadId, deviceState)
    : [];
  const totalCount = countClubRunningResources({
    servers: servers.length,
    browsers: browsers.length,
    devices: devices.length,
  });

  if (totalCount === 0) return null;

  const openBrowser = (entry: ClubRunningBrowserEntry) => {
    setOpen(false);
    if (
      layout?.expandedPreview &&
      !(
        layout.expandedPreview.kind === "browser" &&
        scopedThreadKey(layout.expandedPreview.threadRef) === scopedThreadKey(threadRef) &&
        layout.expandedPreview.tabId === entry.tabId
      )
    ) {
      layout.setExpandedPreview(null);
    }
    usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(entry.tabId));
  };

  const openDevice = (entry: ClubRunningDeviceEntry) => {
    setOpen(false);
    if (
      layout?.expandedPreview &&
      !(
        layout.expandedPreview.kind === "device" &&
        scopedThreadKey(layout.expandedPreview.threadRef) === scopedThreadKey(threadRef) &&
        layout.expandedPreview.hostId === entry.hostId &&
        layout.expandedPreview.deviceId === entry.deviceId
      )
    ) {
      layout.setExpandedPreview(null);
    }
    usePreviewMiniPlayerStore.getState().open(threadRef, {
      kind: "device",
      hostId: entry.hostId,
      deviceId: entry.deviceId,
      platform: entry.platform,
      name: entry.name,
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  size="sm-pill"
                  variant="ghost-muted"
                  className="[-webkit-app-region:no-drag]"
                  data-club-thread-servers=""
                  aria-label={gt(
                    "{count, plural, one {{count} running service} other {{count} running services}}",
                    { count: totalCount },
                  )}
                />
              }
            >
              <span aria-hidden className="inline-flex items-center gap-1">
                <ServerIcon className="size-3.5 shrink-0" />
                <span className="club-dot-done size-1.5 shrink-0 rounded-full" />
              </span>
              <span className="text-xs font-medium tabular-nums">{totalCount}</span>
            </PopoverTrigger>
          }
        />
        <TooltipPopup side="bottom">
          {gt("View local services, built-in browsers, and simulators for this thread")}
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" side="bottom" width="sm" className="w-72">
        <ThreadServersPanel environmentId={environmentId} threadId={threadId} />
        {browsers.length > 0 ? (
          <ThreadDetailsSection
            headingId="thread-details-browsers-heading"
            title={gt("Built-in browser")}
          >
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {browsers.map((entry) => (
                <ClubBrowserResourceRow
                  key={entry.tabId}
                  entry={entry}
                  ownerLabel={null}
                  showKind={false}
                  onOpen={() => openBrowser(entry)}
                  openTooltip={gt("Open floating preview")}
                />
              ))}
            </ul>
          </ThreadDetailsSection>
        ) : null}
        {devices.length > 0 ? (
          <ThreadDetailsSection headingId="thread-details-devices-heading" title={gt("Simulators")}>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {devices.map((entry) => (
                <ClubDeviceResourceRow
                  key={`${entry.hostId}:${entry.deviceId}`}
                  entry={entry}
                  scope="thread"
                  ownerLabel={null}
                  onOpen={() => openDevice(entry)}
                  openTooltip={gt("Open floating preview")}
                />
              ))}
            </ul>
          </ThreadDetailsSection>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

/** 会话/任务顶栏：仅当存在子任务、侧聊或父子血缘时显示，复用 T3 ThreadRelationshipsPanel。 */
function ClubThreadRelationsButton({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const shells = useThreadRelationshipShells(threadRef);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const currentThread =
    projection?.thread ?? shells.find((thread) => thread.id === threadId) ?? null;
  const delegatedEnvironment = useEnvironment(currentThread?.delegatedFrom?.environmentId ?? null);
  const parentRef = resolveSubagentParentRef(
    currentThread
      ? {
          environmentId,
          lineage: currentThread.lineage,
          delegatedFrom: currentThread.delegatedFrom,
        }
      : null,
    delegatedEnvironment !== null,
  );

  const graph = deriveThreadRelationshipGraph({
    threads: shells,
    projection: projection ?? null,
  });
  const immediate = immediateThreadRelationships(graph, threadId);
  const subagentCount = projection?.subagents.length ?? 0;
  const total = immediate.length + subagentCount;

  if (total === 0) return null;

  const handleOpenThread = layout
    ? (targetRef: ScopedThreadRef) => {
        setOpen(false);
        const targetShell = readThreadShell(targetRef);
        const isDm = targetShell?.club?.kind === "dm" || targetShell?.club?.kind === "group";
        const isParent =
          parentRef !== null && scopedThreadKey(parentRef) === scopedThreadKey(targetRef);
        if (isParent || isDm) {
          const resolution = resolveClubParentOpen(
            {
              selectedTaskRef: layout.selectedTaskRef,
              returnStack: layout.taskReturnStack,
            },
            {
              parentRef: targetRef,
              parentIsDm: isDm,
              profileRef: layout.profileRef,
              sidePanel: layout.navigationMode !== "tasks",
            },
          );
          applyClubTaskBackResolution(layout, resolution, (dmRef) => {
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(dmRef),
            });
          });
          return;
        }
        layout.pushTask(targetRef);
      }
    : undefined;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  size="sm-pill"
                  variant="ghost-muted"
                  className="[-webkit-app-region:no-drag]"
                  data-club-thread-relations=""
                  aria-label={gt(
                    "{count, plural, one {{count} related thread or subtask} other {{count} related threads or subtasks}}",
                    { count: total },
                  )}
                />
              }
            >
              <GitForkIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="text-xs font-medium tabular-nums">{total}</span>
            </PopoverTrigger>
          }
        />
        <TooltipPopup side="bottom">
          {gt("View related threads, subtasks, and context handoffs")}
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" side="bottom" width="sm" className="w-80">
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats
          onOpenThread={handleOpenThread}
        />
      </PopoverPopup>
    </Popover>
  );
}

/** DM 与任务顶栏共用的右上角上下文胶囊簇：统一位置、次级 ghost-muted 样式与弹窗方向。 */
export function ClubThreadContextActions({
  environmentId,
  threadId,
  showPullRequests = false,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  showPullRequests?: boolean | undefined;
}) {
  return (
    <>
      {showPullRequests ? (
        <ClubThreadPullRequestsButton environmentId={environmentId} threadId={threadId} />
      ) : null}
      <ClubThreadServersButton environmentId={environmentId} threadId={threadId} />
      <ClubThreadRelationsButton environmentId={environmentId} threadId={threadId} />
    </>
  );
}

function GlobalServerRow({
  entry,
  ownerLabel,
  ownerThreadId,
  onJumpToThread,
}: {
  entry: ConnectedServerEntry;
  ownerLabel: string | null;
  ownerThreadId: ThreadId | null;
  onJumpToThread: ((environmentId: EnvironmentId, threadId: ThreadId) => void) | null;
}) {
  const gt = useGT();
  const { environmentId, server } = entry;
  const canOpen = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const canStop = useAtomValue(previewEnvironment.stopLocalServer.permissionAtom(environmentId));
  const supportsStop =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.localServerStop === true;
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    label: "global club server stop",
  });
  const [stopping, setStopping] = useState(false);

  const stoppable =
    canStop && supportsStop && server.pid !== null && isOwnedDiscoveredServer(server);
  const externalClickLabel = isMacPlatform(navigator.platform) ? gt("⌘-click") : gt("Ctrl-click");

  const open = async (event: MouseEvent<HTMLElement>) => {
    if (event.button > 1) return;
    if (event.metaKey || event.ctrlKey || event.button === 1 || ownerThreadId === null) {
      event.preventDefault();
      const url = resolveDiscoveredServerUrl(environmentId, server.url);
      await readLocalApi()
        ?.shell.openExternal(url)
        .catch((error: unknown) =>
          reportResourceActionFailure(gt("Unable to open in browser"), error),
        );
      return;
    }
    const result = await openDiscoveredPort({
      threadRef: scopeThreadRef(environmentId, ownerThreadId),
      port: server,
      openPreview,
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportResourceActionFailure(gt("Unable to open preview"), squashAtomCommandFailure(result));
    }
  };

  const stop = async () => {
    if (server.pid === null || stopping) return;
    setStopping(true);
    const result = await stopServer({
      environmentId,
      input: { pid: server.pid, port: server.port },
    });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportResourceActionFailure(
        gt("Couldn't stop the service"),
        squashAtomCommandFailure(result),
      );
    }
  };

  const sourceMeta = formatDiscoveredServerSourceMeta(server, ownerLabel);

  return (
    <li className="group flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-muted/60">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              disabled={!canOpen && ownerThreadId !== null}
              onClick={(event) => void open(event)}
              onAuxClick={(event) => void open(event)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        >
          <GlobeIcon aria-hidden className="size-3.5 shrink-0 text-success" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-mono text-xs font-medium text-foreground">
              localhost:{server.port}
            </span>
            <span className="truncate text-2xs text-muted-foreground">{sourceMeta}</span>
          </span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {ownerThreadId
            ? gt("Click to open a preview; {shortcut} to open in the system browser", {
                shortcut: externalClickLabel,
              })
            : gt("Open in the system browser")}
        </TooltipPopup>
      </Tooltip>
      {ownerThreadId && onJumpToThread ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt("Go to the owning thread")}
                onClick={() => onJumpToThread(environmentId, ownerThreadId)}
              />
            }
          >
            <ExternalLinkIcon className="size-3" />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Go to the owning thread")}</TooltipPopup>
        </Tooltip>
      ) : null}
      {stoppable ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-destructive"
                aria-label={gt("Stop {address}", { address: `localhost:${server.port}` })}
                disabled={stopping}
                onClick={() => void stop()}
              />
            }
          >
            {stopping ? (
              <LoaderCircleIcon
                ref={observeVisibleAnimation}
                className="size-3 motion-safe:visible-animate-spin"
              />
            ) : (
              <SquareIcon className="size-3 fill-current" />
            )}
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Stop service")}</TooltipPopup>
        </Tooltip>
      ) : null}
    </li>
  );
}

/** 左侧导轨：汇总全部已连接环境正在运行的本地服务、内置浏览器与模拟器，支持查看、唤出、快速关停或直达资源诊断。 */
export function ClubGlobalServersButton() {
  const gt = useGT();
  const entries = useAtomValue(connectedDiscoveredServersAtom);
  const connectedEnvironmentIds = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  const activePreviewSessions = useActivePreviewSessions();
  const connectedDeviceStates = useAtomValue(connectedDeviceStatesAtom);
  const threads = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const layout = useClubWorkspaceLayout();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  const connectedEnvironmentIdSet = new Set(connectedEnvironmentIds);
  const browsers = collectGlobalRunningBrowsers(activePreviewSessions, connectedEnvironmentIdSet);
  const devices = collectGlobalRunningDevices(connectedDeviceStates);
  const totalCount = countClubRunningResources({
    servers: entries.length,
    browsers: browsers.length,
    devices: devices.length,
  });

  const threadByKey = new Map(
    threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread] as const),
  );

  const jumpToThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const thread = threadByKey.get(`${environmentId}:${threadId}`);
    setOpen(false);
    if (thread?.club?.kind === "task") {
      layout?.setNavigationMode("tasks");
      layout?.selectTask(scopeThreadRef(environmentId, threadId));
      return;
    }
    layout?.closeGroup();
    layout?.setNavigationMode("messages");
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const openBrowserFromGlobal = (entry: ClubRunningBrowserEntry) => {
    const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
    jumpToThread(entry.environmentId, entry.threadId);
    if (
      layout?.expandedPreview &&
      !(
        layout.expandedPreview.kind === "browser" &&
        scopedThreadKey(layout.expandedPreview.threadRef) === scopedThreadKey(threadRef) &&
        layout.expandedPreview.tabId === entry.tabId
      )
    ) {
      layout.setExpandedPreview(null);
    }
    usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(entry.tabId));
  };

  const openDeviceFromGlobal = (entry: ClubRunningDeviceEntry) => {
    if (entry.primaryThreadId === null) return;
    const threadRef = scopeThreadRef(entry.environmentId, entry.primaryThreadId);
    jumpToThread(entry.environmentId, entry.primaryThreadId);
    if (
      layout?.expandedPreview &&
      !(
        layout.expandedPreview.kind === "device" &&
        scopedThreadKey(layout.expandedPreview.threadRef) === scopedThreadKey(threadRef) &&
        layout.expandedPreview.hostId === entry.hostId &&
        layout.expandedPreview.deviceId === entry.deviceId
      )
    ) {
      layout.setExpandedPreview(null);
    }
    usePreviewMiniPlayerStore.getState().open(threadRef, {
      kind: "device",
      hostId: entry.hostId,
      deviceId: entry.deviceId,
      platform: entry.platform,
      name: entry.name,
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-lg"
                  data-club-rail-action="servers"
                  data-club-running-servers={totalCount}
                  aria-label={
                    totalCount > 0
                      ? gt("Running services ({count})", { count: totalCount })
                      : gt("Running services (none)")
                  }
                  className="relative"
                />
              }
            >
              <ServerIcon className="size-(--club-icon-size)" />
              {totalCount > 0 ? (
                <span
                  aria-hidden
                  className="absolute top-1 right-1 flex min-w-4 items-center justify-center rounded-full bg-success px-1 text-3xs leading-4 font-semibold text-white tabular-nums"
                >
                  {totalCount}
                </span>
              ) : null}
            </PopoverTrigger>
          }
        />
        <TooltipPopup side="right">
          {totalCount > 0
            ? gt("Running services ({count})", { count: totalCount })
            : gt("Running services")}
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" side="right" className="w-80">
        <div className="mb-1.5 flex items-center justify-between px-2 pt-1">
          <span className="text-xs font-semibold text-foreground">
            {totalCount > 0
              ? gt("Running services ({count})", {
                  count: totalCount,
                  $context: "panel heading",
                })
              : gt("Running services")}
          </span>
        </div>
        {totalCount === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-muted-foreground">
            {gt("No running local services, built-in browsers, or simulators were detected")}
          </p>
        ) : (
          <ScrollArea scrollFade className="max-h-[268px]">
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {entries.map((entry) => {
                const ownerThreadId =
                  entry.server.terminal?.threadId ?? entry.server.agent?.threadId ?? null;
                const ownerThread =
                  ownerThreadId !== null
                    ? threadByKey.get(`${entry.environmentId}:${ownerThreadId}`)
                    : undefined;
                const ownerLabel = resolveThreadOwnerLabel(ownerThread, serverConfigs);
                return (
                  <GlobalServerRow
                    key={`server:${entry.environmentId}:${entry.server.pid ?? "x"}:${entry.server.port}`}
                    entry={entry}
                    ownerLabel={ownerLabel}
                    ownerThreadId={ownerThreadId}
                    onJumpToThread={ownerThread ? jumpToThread : null}
                  />
                );
              })}
              {browsers.map((entry) => {
                const ownerThread = threadByKey.get(`${entry.environmentId}:${entry.threadId}`);
                const ownerLabel = resolveThreadOwnerLabel(ownerThread, serverConfigs);
                return (
                  <ClubBrowserResourceRow
                    key={`browser:${entry.environmentId}:${entry.threadId}:${entry.tabId}`}
                    entry={entry}
                    ownerLabel={ownerLabel}
                    onOpen={() => openBrowserFromGlobal(entry)}
                    openTooltip={gt("Go to the owning thread and open preview")}
                  />
                );
              })}
              {devices.map((entry) => {
                const ownerThread =
                  entry.primaryThreadId !== null
                    ? threadByKey.get(`${entry.environmentId}:${entry.primaryThreadId}`)
                    : undefined;
                const ownerLabel = resolveThreadOwnerLabel(ownerThread, serverConfigs);
                return (
                  <ClubDeviceResourceRow
                    key={`device:${entry.environmentId}:${entry.hostId}:${entry.deviceId}`}
                    entry={entry}
                    scope="global"
                    ownerLabel={ownerLabel}
                    onOpen={
                      entry.primaryThreadId !== null ? () => openDeviceFromGlobal(entry) : null
                    }
                    openTooltip={gt("Go to the owning thread and open preview")}
                  />
                );
              })}
            </ul>
          </ScrollArea>
        )}
        <div className="mt-1.5 border-t border-border/60 pt-1.5">
          <Button
            size="sm"
            variant="ghost-muted"
            className="w-full justify-start"
            onClick={() => {
              setOpen(false);
              void navigate({ to: "/settings/diagnostics" });
            }}
          >
            <ActivityIcon className="size-3.5" />
            {gt("View all processes and resource usage")}
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
