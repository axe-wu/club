import { useAtomValue } from "@effect/atom-react";
import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CameraIcon,
  EyeOffIcon,
  FileTextIcon,
  GlobeIcon,
  Maximize2Icon,
  Minimize2Icon,
  PanelRightIcon,
  PictureInPicture2,
  PowerIcon,
  SmartphoneIcon,
  SquareXIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { BrowserSurfaceSlot } from "~/browser/BrowserSurfaceSlot";
import {
  findActiveBrowserRecordingRuntimeTabId,
  useActiveBrowserRecordingTabIds,
} from "~/browser/browserRecording";
import type { BrowserViewportResizeDirection } from "~/browser/browserViewportLayout";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { type ServerBrowserHandle, ServerBrowserSurface } from "~/browser/ServerBrowserSurface";
import { ClubDeliverableMiniPreview } from "~/club/ClubDeliverableMiniPreview";
import { useClubTaskTabStore } from "~/club/clubTaskTabStore";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { usePreviewActivity } from "~/lib/usePreviewVisibility";
import { cn } from "~/lib/utils";
import {
  browserMiniPlayerSource,
  type PreviewMiniPlayerCorner,
  type PreviewMiniPlayerDeliverable,
  type PreviewMiniPlayerSize,
  type PreviewMiniPlayerSource,
  type PreviewMiniPlayerState,
  previewMiniPlayerSourceKey,
  usePreviewMiniPlayerStore,
} from "~/previewMiniPlayerStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { useDeviceHubAccess, useDeviceState } from "~/state/device";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import { useChatCanvas } from "../chat/ChatCanvasContext";
import { deviceStreamScreenAtom } from "../device/deviceStreamScreen";
import { DeviceStreamView, type DeviceStreamViewHandle } from "../device/DeviceStreamView";
import {
  captureBrowserPreviewToComposer,
  captureDevicePreviewToComposer,
} from "./capturePreviewToComposer";
import { closePreviewSession } from "./closePreviewSession";
import { clubBrowserTabLabel } from "./clubBrowserPresentation";
import { useDevicePreviewCloseActions } from "./devicePreviewActions";
import { previewBridge } from "./previewBridge";
import {
  type PreviewMiniPlayerGesture,
  settlePreviewMiniPlayerResize,
  stepPreviewMiniPlayerGesture,
} from "./previewMiniPlayerGesture";
import {
  DELIVERABLE_MINI_PLAYER_SOURCE_SIZE,
  PREVIEW_MINI_PLAYER_CORNER_RADIUS,
  PREVIEW_MINI_PLAYER_WEBVIEW_Z_INDEX,
  type PreviewMiniPlayerFrame,
  resolveDeviceMiniPlayerCornerRadius,
  resolveDeviceMiniPlayerSourceSize,
  resolveNearestPreviewMiniPlayerCorner,
  snapPreviewMiniPlayerToCorner,
} from "./previewMiniPlayerLayout";
import { closeAllThreadPreviews, usePreviewPopOut } from "./previewWindowActions";
import { PreviewUnreachable } from "./PreviewUnreachable";
import { showPreviewPopup } from "./showPreviewPopup";
import {
  miniPlayerDeviceViewId,
  streamedSourceKey,
  useBrowserMiniPlayerSource,
  useHeldSourceSize,
  useStreamedSourceSize,
} from "./threadPreviewMiniPlayerState";

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
  readonly workspaceMutationId?: string | null;
  readonly showOpenInPanel?: boolean;
  readonly agentActive?: boolean;
  readonly onExpandBrowser?: ((tabId: string) => void) | undefined;
  readonly onExpandDevice?:
    | ((source: Extract<PreviewMiniPlayerSource, { kind: "device" }>) => void)
    | undefined;
}

interface CloseOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly icon: ReactNode;
  readonly destructive?: boolean;
  readonly warnWhenAgentActive?: boolean;
  readonly onSelect: () => void;
}

const HOVER_HIDE_DELAY_MS = 180;
const frameCornerRadius = () => PREVIEW_MINI_PLAYER_CORNER_RADIUS;

const RESIZE_HANDLES: ReadonlyArray<{
  readonly direction: BrowserViewportResizeDirection;
  readonly className: string;
}> = [
  { direction: "north", className: "inset-x-0 -top-1.5 h-2.5 cursor-ns-resize" },
  { direction: "south", className: "inset-x-0 -bottom-1.5 h-2.5 cursor-ns-resize" },
  { direction: "west", className: "inset-y-0 -left-1.5 w-2.5 cursor-ew-resize" },
  { direction: "east", className: "inset-y-0 -right-1.5 w-2.5 cursor-ew-resize" },
  { direction: "northwest", className: "-left-2 -top-2 size-4 cursor-nwse-resize" },
  { direction: "northeast", className: "-right-2 -top-2 size-4 cursor-nesw-resize" },
  { direction: "southwest", className: "-bottom-2 -left-2 size-4 cursor-nesw-resize" },
  { direction: "southeast", className: "-bottom-2 -right-2 size-4 cursor-nwse-resize" },
];

const CORNER_BADGE_POSITION_CLASS: Record<PreviewMiniPlayerCorner, string> = {
  "top-left": "left-3 top-3",
  "top-right": "right-3 top-3",
  "bottom-left": "left-3 bottom-24",
  "bottom-right": "right-3 bottom-24",
};

export function ThreadPreviewMiniPlayer({
  threadRef,
  miniPlayer,
  workspaceMutationId = null,
  showOpenInPanel = true,
  agentActive = false,
  onExpandBrowser,
  onExpandDevice,
}: Props) {
  const { source } = miniPlayer;
  if (source.kind === "deliverable") {
    return (
      <DeliverableMiniPlayer
        key={previewMiniPlayerSourceKey(source)}
        threadRef={threadRef}
        deliverable={source.deliverable}
        miniPlayer={miniPlayer}
        workspaceMutationId={workspaceMutationId}
      />
    );
  }
  return source.kind === "browser" ? (
    <BrowserMiniPlayer
      key={source.tabId}
      threadRef={threadRef}
      tabId={source.tabId}
      miniPlayer={miniPlayer}
      showOpenInPanel={showOpenInPanel}
      agentActive={agentActive}
      onExpandBrowser={onExpandBrowser}
    />
  ) : (
    <DeviceMiniPlayer
      key={previewMiniPlayerSourceKey(source)}
      threadRef={threadRef}
      source={source}
      miniPlayer={miniPlayer}
      showOpenInPanel={showOpenInPanel}
      agentActive={agentActive}
      onExpandDevice={onExpandDevice}
    />
  );
}

function BrowserMiniPlayer({
  threadRef,
  tabId,
  miniPlayer,
  showOpenInPanel = true,
  agentActive = false,
  onExpandBrowser,
}: Props & { readonly tabId: string }) {
  const gt = useGT();
  const httpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const { serverEpoch, snapshot, desktopOverlay, serverTab, sourceSize } =
    useBrowserMiniPlayerSource(threadRef, tabId);
  const runtimeTabId = previewRuntimeTabId(threadRef, serverEpoch, tabId);
  const recordingTabIds = useActiveBrowserRecordingTabIds();
  const recording =
    recordingTabIds.has(runtimeTabId) ||
    findActiveBrowserRecordingRuntimeTabId(threadRef, tabId) !== null;
  const serverSurfaceRef = useRef<ServerBrowserHandle | null>(null);
  const [streamControl, setStreamControl] = useState<PreviewStreamControl | null>(null);
  const [capturing, setCapturing] = useState(false);
  const { active: viewportActive } = usePreviewActivity(!miniPlayer.collapsed);
  const popOut = usePreviewPopOut(
    threadRef,
    tabId,
    () => serverSurfaceRef.current?.canvas() ?? null,
  );
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const viewportKey = streamedSourceKey(
    threadRef,
    previewMiniPlayerSourceKey(browserMiniPlayerSource(tabId)),
  );

  const openInPanel = () => {
    usePreviewMiniPlayerStore.getState().close(threadRef);
    useRightPanelStore.getState().openBrowser(threadRef, tabId);
  };

  if (!snapshot) return null;

  const isAgentOperating =
    desktopOverlay?.controller === "agent" ||
    streamControl?.controller === "agent" ||
    (agentActive && snapshot.automationOwner !== undefined);
  const title = clubBrowserTabLabel(snapshot, gt("Browser"));
  const pdfUrl =
    snapshot.navStatus._tag === "Success"
      ? previewPdfAssetUrl(snapshot.navStatus.url, httpBaseUrl)
      : null;
  const loadFailed = snapshot.navStatus._tag === "LoadFailed" ? snapshot.navStatus : null;
  const { poppedOut } = popOut;

  const captureToComposer = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      await captureBrowserPreviewToComposer({
        threadRef,
        isServerTab: serverTab,
        runtimeTabId,
        getServerCanvas: () => serverSurfaceRef.current?.canvas() ?? null,
        getServerViewportRect: () => serverSurfaceRef.current?.viewportRect() ?? null,
        pdfUrl,
        label: title,
      });
    } finally {
      setCapturing(false);
    }
  };

  const closeCurrentTab = () => {
    usePreviewMiniPlayerStore.getState().close(threadRef);
    void closePreviewSession({ closePreview, snapshot, tabId, threadRef });
  };

  const closeAll = () => {
    usePreviewMiniPlayerStore.getState().close(threadRef);
    void closeAllThreadPreviews({ threadRef, closePreview }).then((failed) => {
      if (failed > 0) toastManager.add({ type: "error", title: gt("Unable to close all tabs") });
    });
  };

  const closeOptions: ReadonlyArray<CloseOption> = [
    {
      id: "hide-preview",
      label: gt("Hide preview only"),
      description: gt("Stops streaming while keeping the page open"),
      icon: <EyeOffIcon />,
      onSelect: () => usePreviewMiniPlayerStore.getState().close(threadRef),
    },
    {
      id: "close-tab",
      label: gt("Close page"),
      icon: <XIcon />,
      destructive: true,
      warnWhenAgentActive: true,
      onSelect: closeCurrentTab,
    },
    {
      id: "close-all",
      label: gt("Close all browser tabs"),
      icon: <SquareXIcon />,
      destructive: true,
      warnWhenAgentActive: true,
      onSelect: closeAll,
    },
  ];

  return (
    <MiniPlayerShell
      threadRef={threadRef}
      miniPlayer={miniPlayer}
      sourceSize={sourceSize}
      label={gt("Floating browser preview")}
      badgeTitle={title}
      badgeIcon={<GlobeIcon className="size-3.5 shrink-0" />}
      recording={recording}
      agentActive={isAgentOperating}
      capturing={capturing}
      onCapture={() => void captureToComposer()}
      onOpenInPanel={showOpenInPanel ? openInPanel : undefined}
      onExpand={onExpandBrowser ? () => onExpandBrowser(tabId) : undefined}
      closeOptions={closeOptions}
      pillActions={
        <>
          {serverTab && streamControl?.canOperate && streamControl.controller === "you" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="secondary"
                    size="icon-xs"
                    aria-label={gt("Release control")}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => serverSurfaceRef.current?.releaseControl()}
                  />
                }
              >
                <Undo2Icon />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Release control</T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {popOut.available ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={poppedOut ? "secondary" : "ghost"}
                    size="icon-xs"
                    aria-label={
                      poppedOut
                        ? gt("Close popped-out preview")
                        : gt("Pop preview into separate window")
                    }
                    disabled={popOut.disabled}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => void popOut.toggle()}
                  />
                }
              >
                <PictureInPicture2 />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {poppedOut ? gt("Close separate window") : gt("Pop into separate window")}
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </>
      }
    >
      {(frame) =>
        serverTab ? (
          <div
            className="pointer-events-auto absolute inset-0 overflow-hidden rounded-[inherit]"
            style={{ zIndex: PREVIEW_MINI_PLAYER_WEBVIEW_Z_INDEX }}
          >
            <ServerBrowserSurface
              ref={serverSurfaceRef}
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              tabId={tabId}
              pdfUrl={pdfUrl}
              visible={!miniPlayer.collapsed}
              followSize={false}
              interactive
              chrome="minimal"
              downsampleMode="floating"
              onControl={setStreamControl}
              onViewport={(viewport) =>
                useStreamedSourceSize.setState(
                  (state) =>
                    state?.key === viewportKey &&
                    state.viewport.width === viewport.width &&
                    state.viewport.height === viewport.height
                      ? state
                      : { key: viewportKey, viewport },
                  true,
                )
              }
              onPopup={(popupTabId) => showPreviewPopup(threadRef, popupTabId, "floating")}
              className="size-full"
            />
          </div>
        ) : (
          <>
            <BrowserSurfaceSlot
              tabId={runtimeTabId}
              visible={viewportActive && Boolean(desktopOverlay?.hasWebContents) && !loadFailed}
              cornerRadius={PREVIEW_MINI_PLAYER_CORNER_RADIUS}
              zIndex={PREVIEW_MINI_PLAYER_WEBVIEW_Z_INDEX}
              fitSourceContent
              layoutVersion={`${frame.x}:${frame.y}:${frame.width}x${frame.height}`}
              className="absolute inset-0"
            />
            {loadFailed ? (
              <div className="pointer-events-auto absolute inset-0 z-[48] overflow-hidden rounded-[inherit]">
                <PreviewUnreachable
                  url={loadFailed.url}
                  code={loadFailed.code}
                  description={loadFailed.description}
                  onReload={() => void previewBridge?.refresh(runtimeTabId)}
                />
              </div>
            ) : !desktopOverlay?.hasWebContents ? (
              <div className="pointer-events-none absolute inset-0 z-[49] flex items-center justify-center rounded-[inherit] bg-muted text-xs text-muted-foreground">
                <T>Reconnecting preview…</T>
              </div>
            ) : null}
          </>
        )
      }
    </MiniPlayerShell>
  );
}

function DeviceMiniPlayer({
  threadRef,
  source,
  miniPlayer,
  showOpenInPanel = true,
  agentActive = false,
  onExpandDevice,
}: Props & { readonly source: Extract<PreviewMiniPlayerSource, { kind: "device" }> }) {
  const gt = useGT();
  const { state: deviceState } = useDeviceState(threadRef.environmentId);
  const access = useDeviceHubAccess(threadRef.environmentId, source.hostId);
  const deviceViewRef = useRef<DeviceStreamViewHandle | null>(null);
  const [capturing, setCapturing] = useState(false);
  const viewId = miniPlayerDeviceViewId(threadRef, source);
  const screen = useAtomValue(deviceStreamScreenAtom(viewId));
  const sourceSize = resolveDeviceMiniPlayerSourceSize(source.platform, screen);
  const device = deviceState.devices.find(
    (entry) => entry.hostId === source.hostId && entry.id === source.deviceId,
  );
  const host = deviceState.hosts.find((entry) => entry.id === source.hostId);
  const hostLabel = host?.label ?? gt("Device host");
  const deviceName = device?.name ?? source.name;
  const runsHostCommands = host?.kind === "local" || host?.kind === "ssh";
  const { endSession, powerOff } = useDevicePreviewCloseActions({
    threadRef,
    hostId: source.hostId,
    deviceId: source.deviceId,
    platform: source.platform,
    hostKind: host?.kind,
    onClosed: () => usePreviewMiniPlayerStore.getState().close(threadRef, source),
  });
  const cornerRadius = (player: PreviewMiniPlayerSize) =>
    resolveDeviceMiniPlayerCornerRadius(source.platform, player);

  const openInPanel = () => {
    usePreviewMiniPlayerStore.getState().close(threadRef);
    useRightPanelStore.getState().openDevice(threadRef, {
      hostId: source.hostId,
      deviceId: source.deviceId,
      platform: source.platform,
      name: deviceName,
    });
  };

  const captureToComposer = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      await captureDevicePreviewToComposer({
        threadRef,
        platform: source.platform,
        deviceId: source.deviceId,
        deviceName,
        hostKind: host?.kind,
        access,
        captureLiveCanvas: () => deviceViewRef.current?.capturePngBlob() ?? Promise.resolve(null),
      });
    } finally {
      setCapturing(false);
    }
  };

  const closeOptions: ReadonlyArray<CloseOption> = [
    {
      id: "hide-preview",
      label: gt("Hide preview only"),
      description: gt("Stops video stream while keeping the simulator running"),
      icon: <EyeOffIcon />,
      onSelect: () => usePreviewMiniPlayerStore.getState().close(threadRef, source),
    },
    {
      id: "end-session",
      label: host?.kind === "simlock" ? gt("Return device to pool") : gt("End device session"),
      icon: <XIcon />,
      destructive: true,
      warnWhenAgentActive: true,
      onSelect: endSession,
    },
    ...(runsHostCommands
      ? [
          {
            id: "power-off",
            label: gt("Power off simulator"),
            icon: <PowerIcon />,
            destructive: true,
            warnWhenAgentActive: true,
            onSelect: powerOff,
          } satisfies CloseOption,
        ]
      : []),
  ];

  return (
    <MiniPlayerShell
      threadRef={threadRef}
      miniPlayer={miniPlayer}
      sourceSize={sourceSize}
      label={gt("Floating device preview")}
      badgeTitle={deviceName}
      badgeIcon={<SmartphoneIcon className="size-3.5 shrink-0" />}
      agentActive={agentActive}
      capturing={capturing}
      onCapture={() => void captureToComposer()}
      onOpenInPanel={showOpenInPanel ? openInPanel : undefined}
      onExpand={onExpandDevice ? () => onExpandDevice({ ...source, name: deviceName }) : undefined}
      closeOptions={closeOptions}
      cornerRadius={cornerRadius}
    >
      {() => (
        <div
          className="pointer-events-auto absolute inset-0 overflow-hidden rounded-[inherit]"
          style={{ zIndex: PREVIEW_MINI_PLAYER_WEBVIEW_Z_INDEX }}
        >
          <DeviceStreamView
            ref={deviceViewRef}
            environmentId={threadRef.environmentId}
            platform={source.platform}
            deviceId={source.deviceId}
            hostId={source.hostId}
            deviceName={deviceName}
            deviceDescription={`${hostLabel} · ${device?.version ?? source.platform}`}
            visible={!miniPlayer.collapsed}
            downsampleToDisplay
            viewId={viewId}
            serveSimOnly={host?.kind === "simlock"}
          />
        </div>
      )}
    </MiniPlayerShell>
  );
}

function DeliverableMiniPlayer({
  threadRef,
  deliverable,
  miniPlayer,
  workspaceMutationId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly deliverable: PreviewMiniPlayerDeliverable;
  readonly miniPlayer: PreviewMiniPlayerState;
  readonly workspaceMutationId: string | null;
}) {
  const gt = useGT();
  // Back to the full deliverables tab, opened on this deliverable.
  const expand = () => {
    usePreviewMiniPlayerStore.getState().close(threadRef);
    useClubTaskTabStore.getState().openDeliverable(threadRef, deliverable);
  };
  return (
    <MiniPlayerShell
      threadRef={threadRef}
      miniPlayer={miniPlayer}
      sourceSize={DELIVERABLE_MINI_PLAYER_SOURCE_SIZE}
      label={gt("Floating deliverable preview")}
      badgeTitle={gt("Preview")}
      badgeIcon={<FileTextIcon className="size-3.5 shrink-0" />}
      onExpand={expand}
    >
      {() => (
        <div
          className="pointer-events-auto absolute inset-0 overflow-hidden rounded-[inherit]"
          style={{ zIndex: PREVIEW_MINI_PLAYER_WEBVIEW_Z_INDEX }}
        >
          <ClubDeliverableMiniPreview
            threadRef={threadRef}
            deliverable={deliverable}
            workspaceMutationId={workspaceMutationId}
          />
        </div>
      )}
    </MiniPlayerShell>
  );
}

/** Match native clipping and DOM radii to align their separately composited edges. */
function MiniPlayerShell({
  threadRef,
  miniPlayer,
  sourceSize,
  label,
  badgeTitle,
  badgeIcon,
  onOpenInPanel,
  onExpand,
  onCapture,
  capturing = false,
  closeOptions,
  pillActions,
  recording = false,
  agentActive = false,
  cornerRadius = frameCornerRadius,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
  readonly sourceSize: PreviewMiniPlayerSize;
  readonly label: string;
  readonly badgeTitle: string;
  readonly badgeIcon: ReactNode;
  readonly onOpenInPanel?: (() => void) | undefined;
  readonly onExpand?: (() => void) | undefined;
  readonly onCapture?: (() => void) | undefined;
  readonly capturing?: boolean;
  readonly closeOptions?: ReadonlyArray<CloseOption> | undefined;
  readonly pillActions?: ReactNode;
  readonly recording?: boolean;
  readonly agentActive?: boolean;
  readonly cornerRadius?: (frame: PreviewMiniPlayerSize) => number;
  readonly children: (frame: PreviewMiniPlayerFrame) => ReactNode;
}) {
  const gt = useGT();
  const canvas = useChatCanvas();
  const gestureRef = useRef<PreviewMiniPlayerGesture | null>(null);
  const captureRef = useRef<HTMLElement | null>(null);
  const lastDragPositionRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const [hovered, setHovered] = useState(false);
  const [closeMenuOpen, setCloseMenuOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const leaveTimerRef = useRef<number | null>(null);

  const container = canvas?.container ?? null;
  const sourceKey = previewMiniPlayerSourceKey(miniPlayer.source);
  const heldSourceKey = streamedSourceKey(threadRef, sourceKey);
  const frame = canvas?.previewKey === sourceKey ? canvas.layout.frame : null;

  const radius = frame ? cornerRadius(frame) : PREVIEW_MINI_PLAYER_CORNER_RADIUS;

  const cancelHoverHide = () => {
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  const enterFrame = () => {
    cancelHoverHide();
    setHovered(true);
  };

  const leaveFrame = () => {
    cancelHoverHide();
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      setHovered(false);
    }, HOVER_HIDE_DELAY_MS);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the hover grace timer on unmount
  useEffect(
    () => () => {
      if (leaveTimerRef.current !== null) {
        window.clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
    },
    [],
  );

  const close = () => {
    usePreviewMiniPlayerStore.getState().close(threadRef);
  };

  const collapseToCorner = () => {
    const store = usePreviewMiniPlayerStore.getState();
    if (frame && container) {
      const nearestCorner = resolveNearestPreviewMiniPlayerCorner(frame, container);
      store.move(threadRef, sourceKey, { x: frame.x, y: frame.y }, nearestCorner);
    }
    setHovered(false);
    setCloseMenuOpen(false);
    store.setCollapsed(threadRef, true);
  };

  const pendingMoveFrameRef = useRef<number | null>(null);
  const pendingStepRef = useRef<
    | { readonly kind: "move"; readonly position: { readonly x: number; readonly y: number } }
    | { readonly kind: "resize"; readonly frame: PreviewMiniPlayerFrame }
    | null
  >(null);

  const flushPendingMiniPlayerMove = () => {
    if (pendingMoveFrameRef.current !== null) {
      cancelAnimationFrame(pendingMoveFrameRef.current);
      pendingMoveFrameRef.current = null;
    }
    const step = pendingStepRef.current;
    pendingStepRef.current = null;
    if (!step) return;
    const store = usePreviewMiniPlayerStore.getState();
    if (step.kind === "move") {
      lastDragPositionRef.current = step.position;
      store.move(threadRef, sourceKey, step.position);
      return;
    }
    store.resize(threadRef, sourceKey, step.frame.width, { x: step.frame.x, y: step.frame.y });
  };

  /** Every way a gesture stops comes through here; returns the gesture it ended. */
  const finishGesture = () => {
    if (pendingMoveFrameRef.current !== null) {
      cancelAnimationFrame(pendingMoveFrameRef.current);
      pendingMoveFrameRef.current = null;
    }
    pendingStepRef.current = null;
    const gesture = gestureRef.current;
    if (!gesture) return null;
    gestureRef.current = null;
    setDragging(false);
    const handle = captureRef.current;
    captureRef.current = null;
    if (handle?.hasPointerCapture(gesture.pointerId)) {
      handle.releasePointerCapture(gesture.pointerId);
    }
    if (gesture.direction === null) {
      const latestPos = lastDragPositionRef.current;
      lastDragPositionRef.current = null;
      if (gesture.moved && latestPos && container) {
        const snapped = snapPreviewMiniPlayerToCorner({
          position: latestPos,
          player: { width: gesture.frame.width, height: gesture.frame.height },
          container,
        });
        usePreviewMiniPlayerStore
          .getState()
          .move(threadRef, sourceKey, snapped.position, snapped.corner);
      }
      return gesture;
    }
    useHeldSourceSize.setState((state) => (state?.key === heldSourceKey ? null : state), true);
    const settled =
      frame && container
        ? settlePreviewMiniPlayerResize({
            frame,
            direction: gesture.direction,
            held: gesture.source,
            source: sourceSize,
            container,
          })
        : null;
    if (settled) {
      usePreviewMiniPlayerStore
        .getState()
        .resize(threadRef, sourceKey, settled.width, { x: settled.x, y: settled.y });
    }
    return gesture;
  };
  const endInterruptedGesture = useEffectEvent(() => {
    finishGesture();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window blur ends a gesture whose release went to another window, and unmount ends one in progress
  useEffect(() => {
    window.addEventListener("blur", endInterruptedGesture);
    return () => {
      window.removeEventListener("blur", endInterruptedGesture);
      useHeldSourceSize.setState((state) => (state?.key === heldSourceKey ? null : state), true);
    };
  }, [heldSourceKey]);

  const beginGesture = (
    event: ReactPointerEvent<HTMLElement>,
    direction: BrowserViewportResizeDirection | null,
  ) => {
    if (
      !frame ||
      event.button !== 0 ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    ) {
      return;
    }
    finishGesture();
    lastDragPositionRef.current = { x: frame.x, y: frame.y };
    setDragging(true);
    gestureRef.current = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      pointerX: event.clientX,
      pointerY: event.clientY,
      frame,
      direction,
      source: sourceSize,
      moved: false,
    };
    captureRef.current = event.currentTarget;
    if (direction !== null) {
      useHeldSourceSize.setState({ key: heldSourceKey, source: sourceSize }, true);
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || !container || gesture.pointerId !== event.pointerId) return;
    const step = stepPreviewMiniPlayerGesture(gesture, event, container);
    if (step.kind === "ignore") return;
    if (step.kind === "end") {
      flushPendingMiniPlayerMove();
      finishGesture();
      return;
    }
    if (!gesture.moved) gestureRef.current = { ...gesture, moved: true };
    pendingStepRef.current = step;
    if (pendingMoveFrameRef.current === null) {
      pendingMoveFrameRef.current = requestAnimationFrame(flushPendingMiniPlayerMove);
    }
  };

  const endGesture = (event: ReactPointerEvent<HTMLElement>) => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    if (event.type === "pointerup") {
      flushPendingMiniPlayerMove();
    }
    finishGesture();
  };

  const handleLostCapture = (event: ReactPointerEvent<HTMLElement>) => {
    if (
      gestureRef.current?.pointerId === event.pointerId &&
      captureRef.current === event.currentTarget
    ) {
      flushPendingMiniPlayerMove();
      finishGesture();
    }
  };

  // Collapsed corner badge: zero streaming/rendering while preserving session & quick restore.
  if (miniPlayer.collapsed) {
    return (
      <div className="pointer-events-none absolute inset-0 z-[49]">
        <div
          data-preview-mini-player-collapsed={sourceKey}
          className={cn(
            "group/badge pointer-events-auto absolute flex h-8 max-w-52 items-center gap-1.5 rounded-full border bg-popover/92 pl-2.5 pr-1.5 text-xs font-medium text-foreground shadow-lg/20 backdrop-blur-xl transition-all hover:border-border",
            agentActive ? "border-primary/60 ring-1 ring-primary/35" : "border-border/80",
            CORNER_BADGE_POSITION_CLASS[miniPlayer.corner],
          )}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            aria-label={gt("Restore {label}", { label: badgeTitle })}
            onClick={() => usePreviewMiniPlayerStore.getState().setCollapsed(threadRef, false)}
          >
            <span className="relative flex shrink-0 items-center justify-center text-muted-foreground">
              {badgeIcon}
              {recording ? (
                <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-destructive motion-safe:animate-status-pulse" />
              ) : agentActive ? (
                <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-primary motion-safe:animate-status-pulse" />
              ) : null}
            </span>
            <span className="truncate">{badgeTitle}</span>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            {onExpand ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt("Expand preview")}
                      onClick={onExpand}
                    />
                  }
                >
                  <Maximize2Icon />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <T>Expand preview</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <CloseControl
              options={closeOptions}
              agentActive={agentActive}
              onDirectClose={close}
              tooltipSide="top"
            />
          </div>
        </div>
      </div>
    );
  }

  const controlsVisible = !capturing && (hovered || closeMenuOpen || dragging);

  return (
    <div className="pointer-events-none absolute inset-0">
      {frame ? (
        <section
          aria-label={label}
          data-preview-mini-player={sourceKey}
          className="group/preview pointer-events-none absolute select-none"
          style={{
            left: frame.x,
            top: frame.y,
            width: frame.width,
            height: frame.height,
            borderRadius: radius,
          }}
          onPointerEnter={enterFrame}
          onPointerLeave={leaveFrame}
        >
          {/* Slightly expanded top-edge hover & drag buffer prevents flicker over native webviews. */}
          <div
            aria-hidden
            className="pointer-events-auto absolute -top-2.5 inset-x-0 z-[49] h-5 cursor-grab touch-none active:cursor-grabbing"
            onPointerEnter={enterFrame}
            onPointerLeave={leaveFrame}
            onPointerDown={(event) => beginGesture(event, null)}
            onPointerMove={handlePointerMove}
            onPointerUp={endGesture}
            onPointerCancel={endGesture}
            onLostPointerCapture={handleLostCapture}
          />

          {/* Zero-footprint top-edge frosted capsule control bar. */}
          <div
            data-preview-hover-capsule=""
            onPointerEnter={enterFrame}
            onPointerLeave={leaveFrame}
            onPointerDown={(event) => beginGesture(event, null)}
            onPointerMove={handlePointerMove}
            onPointerUp={endGesture}
            onPointerCancel={endGesture}
            onLostPointerCapture={handleLostCapture}
            className={cn(
              "absolute left-1/2 top-2 z-[49] flex h-8 max-w-[calc(100%-16px)] -translate-x-1/2 cursor-grab items-center gap-0.5 rounded-full border border-border/80 bg-popover/90 px-1 shadow-lg/20 backdrop-blur-xl transition-all duration-150 active:cursor-grabbing",
              controlsVisible
                ? "pointer-events-auto translate-y-0 opacity-100"
                : "pointer-events-none -translate-y-0.5 opacity-0 focus-within:pointer-events-auto focus-within:translate-y-0 focus-within:opacity-100",
            )}
          >
            {recording ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      role="status"
                      aria-label={gt("Recording preview")}
                      className="flex size-5 shrink-0 items-center justify-center"
                    />
                  }
                >
                  <span className="size-2 rounded-full bg-destructive motion-safe:animate-status-pulse" />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <T>Recording preview</T>
                </TooltipPopup>
              </Tooltip>
            ) : agentActive ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      role="status"
                      aria-label={gt("Agent is operating this preview")}
                      className="flex size-5 shrink-0 items-center justify-center"
                    />
                  }
                >
                  <span className="size-2 rounded-full bg-primary motion-safe:animate-status-pulse" />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <T>Agent is operating · Click to take over anytime</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}

            {onCapture ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt("Capture frame to composer")}
                      disabled={capturing}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={onCapture}
                    />
                  }
                >
                  <CameraIcon />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <T>Capture to composer</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}

            {onExpand ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt("Expand preview")}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={onExpand}
                    />
                  }
                >
                  <Maximize2Icon />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <T>Expand</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Collapse to corner")}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={collapseToCorner}
                  />
                }
              >
                <Minimize2Icon />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Collapse to corner</T>
              </TooltipPopup>
            </Tooltip>

            {onOpenInPanel ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt("Open preview in right panel")}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={onOpenInPanel}
                    />
                  }
                >
                  <PanelRightIcon />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <T>Open in right panel</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}

            {pillActions}

            <CloseControl
              options={closeOptions}
              agentActive={agentActive}
              onDirectClose={close}
              onOpenChange={setCloseMenuOpen}
              tooltipSide="top"
            />
          </div>

          <div className="absolute inset-0 z-[47] rounded-[inherit] bg-muted shadow-2xl/35" />
          {children(frame)}
          <div
            className={cn(
              "pointer-events-none absolute inset-0 z-[49] rounded-[inherit] transition-shadow",
              recording
                ? "ring-2 ring-inset ring-destructive/70"
                : agentActive
                  ? "ring-2 ring-inset ring-primary/65"
                  : "ring-1 ring-inset ring-border/80",
            )}
          />
          {RESIZE_HANDLES.map(({ direction, className }) => (
            <div
              key={direction}
              role="presentation"
              data-preview-mini-player-resize={direction}
              className={cn("pointer-events-auto absolute z-[49] touch-none", className)}
              onPointerEnter={enterFrame}
              onPointerLeave={leaveFrame}
              onPointerDown={(event) => beginGesture(event, direction)}
              onPointerMove={handlePointerMove}
              onPointerUp={endGesture}
              onPointerCancel={endGesture}
              onLostPointerCapture={handleLostCapture}
            />
          ))}
        </section>
      ) : null}
    </div>
  );
}

function CloseControl({
  options,
  agentActive,
  onDirectClose,
  onOpenChange,
  tooltipSide,
}: {
  readonly options?: ReadonlyArray<CloseOption> | undefined;
  readonly agentActive: boolean;
  readonly onDirectClose: () => void;
  readonly onOpenChange?: (open: boolean) => void;
  readonly tooltipSide: "top" | "bottom";
}) {
  const gt = useGT();
  if (!options || options.length === 0) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt("Close floating preview")}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={onDirectClose}
            />
          }
        >
          <XIcon />
        </TooltipTrigger>
        <TooltipPopup side={tooltipSide}>
          <T>Close floating preview</T>
        </TooltipPopup>
      </Tooltip>
    );
  }
  const safeOptions = options.filter((option) => !option.destructive);
  const destructiveOptions = options.filter((option) => option.destructive);

  return (
    <Menu onOpenChange={onOpenChange}>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Close preview options")}
            title={gt("Close")}
            onPointerDown={(event) => event.stopPropagation()}
          />
        }
      >
        <XIcon />
      </MenuTrigger>
      <MenuPopup side={tooltipSide} align="end" className="min-w-52">
        {agentActive ? (
          <>
            <div className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-warning-foreground">
              <AlertTriangleIcon className="size-3.5 shrink-0" />
              <span>
                <T>Agent is operating. Hiding preview keeps it running.</T>
              </span>
            </div>
            <MenuSeparator />
          </>
        ) : null}
        {safeOptions.map((option) => (
          <MenuItem key={option.id} onClick={option.onSelect}>
            {option.icon}
            <span className="flex min-w-0 flex-col">
              <span>{option.label}</span>
              {option.description ? (
                <span className="text-2xs text-muted-foreground">{option.description}</span>
              ) : null}
            </span>
          </MenuItem>
        ))}
        {destructiveOptions.length > 0 ? <MenuSeparator /> : null}
        {destructiveOptions.map((option) => (
          <MenuItem key={option.id} variant="destructive" onClick={option.onSelect}>
            {option.icon}
            <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <span>{option.label}</span>
              {agentActive && option.warnWhenAgentActive ? (
                <AlertTriangleIcon className="size-3 shrink-0" />
              ) : null}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
