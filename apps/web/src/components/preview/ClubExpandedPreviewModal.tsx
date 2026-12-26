import type { DeviceStreamStatus } from "@t3tools/client-runtime/device/stream";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { AuthPreviewOperateScope } from "@t3tools/contracts";
import {
  isPreviewUrlNormalizationError,
  previewPdfAssetUrl,
  resolveAddressBarInput,
  resolveSearchUrlTemplate,
} from "@t3tools/shared/preview";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CameraIcon,
  ChevronLeftIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  GlobeIcon,
  HomeIcon,
  Minimize2Icon,
  PictureInPicture2Icon,
  PowerIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SmartphoneIcon,
  SquareIcon,
  SquareXIcon,
  XIcon,
} from "lucide-react";
import {
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { BrowserSurfaceSlot } from "~/browser/BrowserSurfaceSlot";
import { useRendersServerTabNatively } from "~/browser/previewRuntime";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { type ServerBrowserHandle, ServerBrowserSurface } from "~/browser/ServerBrowserSurface";
import type { ClubExpandedPreview } from "~/club/ClubWorkspaceLayout";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupInput } from "~/components/ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { getClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { usePreviewActivity } from "~/lib/usePreviewVisibility";
import { cn } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { readThreadPreviewState, useThreadPreviewState } from "~/previewStateStore";
import { useDeviceHubAccess, useDeviceState } from "~/state/device";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { DeviceStreamView, type DeviceStreamViewHandle } from "../device/DeviceStreamView";
import {
  captureBrowserPreviewToComposer,
  captureDevicePreviewToComposer,
} from "./capturePreviewToComposer";
import { closePreviewSession } from "./closePreviewSession";
import {
  clubBrowserTabLabel,
  nextClubBrowserTabIdAfterClose,
  shouldDismissExpandedClubBrowser,
} from "./clubBrowserPresentation";
import { useDevicePreviewCloseActions } from "./devicePreviewActions";
import { previewBridge } from "./previewBridge";
import { closeAllThreadPreviews, usePreviewPopOut } from "./previewWindowActions";
import { PreviewUnreachable } from "./PreviewUnreachable";
import { showPreviewPopup } from "./showPreviewPopup";

const MODAL_BACKDROP_Z_INDEX = 50;
const MODAL_WEBVIEW_Z_INDEX = 52;
const MIN_MODAL_WIDTH = 360;
const MIN_MODAL_HEIGHT = 320;
const MODAL_EDGE_MARGIN = 24;

type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const MODAL_RESIZE_HANDLES: ReadonlyArray<{
  readonly edge: ResizeEdge;
  readonly className: string;
}> = [
  { edge: "n", className: "inset-x-3 -top-1.5 h-3 cursor-ns-resize" },
  { edge: "s", className: "inset-x-3 -bottom-1.5 h-3 cursor-ns-resize" },
  { edge: "w", className: "inset-y-3 -left-1.5 w-3 cursor-ew-resize" },
  { edge: "e", className: "inset-y-3 -right-1.5 w-3 cursor-ew-resize" },
  { edge: "nw", className: "-left-2 -top-2 size-4 cursor-nwse-resize" },
  { edge: "ne", className: "-right-2 -top-2 size-4 cursor-nesw-resize" },
  { edge: "sw", className: "-bottom-2 -left-2 size-4 cursor-nesw-resize" },
  { edge: "se", className: "-bottom-2 -right-2 size-4 cursor-nwse-resize" },
];

const localApi = typeof window === "undefined" ? null : ensureLocalApi();

function initialModalSize(kind: ClubExpandedPreview["kind"]): {
  readonly width: number;
  readonly height: number;
} {
  if (typeof window === "undefined") {
    return kind === "device" ? { width: 460, height: 780 } : { width: 1080, height: 740 };
  }
  const maxWidth = Math.max(MIN_MODAL_WIDTH, window.innerWidth - MODAL_EDGE_MARGIN * 2);
  const maxHeight = Math.max(MIN_MODAL_HEIGHT, window.innerHeight - MODAL_EDGE_MARGIN * 2);
  if (kind === "device") {
    return {
      width: Math.min(480, Math.round(maxWidth * 0.72)),
      height: Math.min(820, Math.round(maxHeight * 0.88)),
    };
  }
  return {
    width: Math.min(1120, Math.round(maxWidth * 0.88)),
    height: Math.min(760, Math.round(maxHeight * 0.84)),
  };
}

export function ClubExpandedPreviewModal({
  preview,
  agentActive = false,
  onDismiss,
  onSelectBrowserTab,
}: {
  readonly preview: ClubExpandedPreview;
  readonly agentActive?: boolean;
  readonly onDismiss: () => void;
  readonly onSelectBrowserTab: (tabId: string) => void;
}) {
  if (preview.kind === "browser") {
    return (
      <ExpandedBrowserModal
        preview={preview}
        agentActive={agentActive}
        onDismiss={onDismiss}
        onSelectTab={onSelectBrowserTab}
      />
    );
  }
  return <ExpandedDeviceModal preview={preview} agentActive={agentActive} onDismiss={onDismiss} />;
}

function ExpandedModalShell({
  kind,
  label,
  agentActive,
  header,
  onMinimize,
  children,
}: {
  readonly kind: ClubExpandedPreview["kind"];
  readonly label: string;
  readonly agentActive: boolean;
  readonly header: ReactNode;
  readonly onMinimize: () => void;
  readonly children: (layoutVersion: string) => ReactNode;
}) {
  const [size, setSize] = useState(() => initialModalSize(kind));
  const [layoutSeq, setLayoutSeq] = useState(0);
  const dragRef = useRef<{
    readonly pointerId: number;
    readonly edge: ResizeEdge;
    readonly startX: number;
    readonly startY: number;
    readonly startWidth: number;
    readonly startHeight: number;
  } | null>(null);

  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    if (document.activeElement instanceof HTMLInputElement) return;
    event.preventDefault();
    onMinimize();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape minimizes the modal back to floating preview; window resize clamps modal dimensions
  useEffect(() => {
    const onResize = () => {
      const maxWidth = Math.max(MIN_MODAL_WIDTH, window.innerWidth - MODAL_EDGE_MARGIN * 2);
      const maxHeight = Math.max(MIN_MODAL_HEIGHT, window.innerHeight - MODAL_EDGE_MARGIN * 2);
      setSize((current) => ({
        width: Math.min(current.width, maxWidth),
        height: Math.min(current.height, maxHeight),
      }));
      setLayoutSeq((seq) => seq + 1);
    };
    window.addEventListener("keydown", handleEscape);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", handleEscape);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>, edge: ResizeEdge) => {
    if (event.button !== 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      edge,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: size.width,
      startHeight: size.height,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    // Modal stays centered, so edge dragging adjusts width/height symmetrically by 2x delta.
    const widthDelta = drag.edge.includes("e") ? dx * 2 : drag.edge.includes("w") ? -dx * 2 : 0;
    const heightDelta = drag.edge.includes("s") ? dy * 2 : drag.edge.includes("n") ? -dy * 2 : 0;
    const maxWidth = Math.max(MIN_MODAL_WIDTH, window.innerWidth - MODAL_EDGE_MARGIN * 2);
    const maxHeight = Math.max(MIN_MODAL_HEIGHT, window.innerHeight - MODAL_EDGE_MARGIN * 2);
    const nextWidth = Math.round(
      Math.min(maxWidth, Math.max(MIN_MODAL_WIDTH, drag.startWidth + widthDelta)),
    );
    const nextHeight = Math.round(
      Math.min(maxHeight, Math.max(MIN_MODAL_HEIGHT, drag.startHeight + heightDelta)),
    );
    setSize((current) =>
      current.width === nextWidth && current.height === nextHeight
        ? current
        : { width: nextWidth, height: nextHeight },
    );
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setLayoutSeq((seq) => seq + 1);
  };

  const layoutVersion = `${size.width}x${size.height}:${layoutSeq}`;

  return (
    <div
      className="fixed inset-0 flex items-center justify-center bg-black/35 p-6 backdrop-blur-xs"
      style={{ zIndex: MODAL_BACKDROP_Z_INDEX }}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onMinimize();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-club-expanded-preview={kind}
        className={cn(
          "relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border bg-background shadow-2xl/40",
          agentActive ? "border-primary/65 ring-2 ring-primary/35" : "border-border/90",
        )}
        style={{ width: size.width, height: size.height }}
      >
        <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border/80 bg-background/95 px-2.5">
          {header}
        </div>
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
          {children(layoutVersion)}
        </div>
        {MODAL_RESIZE_HANDLES.map(({ edge, className }) => (
          <div
            key={edge}
            role="presentation"
            data-expanded-preview-resize={edge}
            className={cn("absolute z-20 touch-none", className)}
            onPointerDown={(event) => beginResize(event, edge)}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onLostPointerCapture={endResize}
          />
        ))}
      </section>
    </div>
  );
}

function ExpandedBrowserModal({
  preview,
  agentActive,
  onDismiss,
  onSelectTab,
}: {
  readonly preview: Extract<ClubExpandedPreview, { kind: "browser" }>;
  readonly agentActive: boolean;
  readonly onDismiss: () => void;
  readonly onSelectTab: (tabId: string) => void;
}) {
  const gt = useGT();
  const { threadRef, tabId } = preview;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const previewState = useThreadPreviewState(threadRef);
  const snapshot = previewState.sessions[tabId] ?? null;
  const desktopOverlay = previewState.desktopByTabId[tabId] ?? null;
  const runtimeTabId = previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  const nativeServerTab = useRendersServerTabNatively(threadRef.environmentId, snapshot);
  const isServerTab = snapshot?.runtime === "server" && !nativeServerTab;
  const serverSurfaceRef = useRef<ServerBrowserHandle | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const [streamControl, setStreamControl] = useState<PreviewStreamControl | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [closingTabId, setClosingTabId] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [urlFocused, setUrlFocused] = useState(false);
  const { active: modalActive } = usePreviewActivity(true);

  const closing = closingTabId === tabId;
  const sessions = Object.values(previewState.sessions).filter(
    (session) => session.tabId === tabId || session.reveal !== false,
  );
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const popOut = usePreviewPopOut(
    threadRef,
    tabId,
    () => serverSurfaceRef.current?.canvas() ?? null,
  );

  const stale = shouldDismissExpandedClubBrowser({
    listLoaded: previewState.listLoaded,
    closing,
    sessions: previewState.sessions,
    tabId,
  });
  const dismissExpanded = useEffectEvent(onDismiss);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the expanded browser modal if its backing session closes externally
  useEffect(() => {
    if (!canOperate || stale) dismissExpanded();
  }, [canOperate, stale]);

  if (!canOperate || (!snapshot && !closing)) return null;

  const navStatus = desktopOverlay?.navStatus ?? snapshot?.navStatus ?? { _tag: "Idle" as const };
  const currentUrl = navStatus._tag === "Idle" ? "" : navStatus.url;
  const loading = desktopOverlay?.loading ?? navStatus._tag === "Loading";
  const canGoBack = desktopOverlay?.canGoBack ?? snapshot?.canGoBack ?? false;
  const canGoForward = desktopOverlay?.canGoForward ?? snapshot?.canGoForward ?? false;
  const loadFailed = navStatus._tag === "LoadFailed" ? navStatus : null;
  const pdfUrl =
    navStatus._tag === "Success" ? previewPdfAssetUrl(navStatus.url, httpBaseUrl) : null;
  const isAgentOperating =
    desktopOverlay?.controller === "agent" ||
    streamControl?.controller === "agent" ||
    (agentActive && snapshot?.automationOwner !== undefined);
  const title = clubBrowserTabLabel(snapshot, gt("Browser"));

  const minimize = () => {
    usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(tabId));
    onDismiss();
  };

  const navigate = (raw: string) => {
    try {
      const resolved = resolveAddressBarInput(raw, resolveSearchUrlTemplate(getClientSettings()));
      if (isServerTab) {
        serverSurfaceRef.current?.navigate(resolved);
      } else if (previewBridge) {
        void previewBridge.navigate(runtimeTabId, resolved);
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not open this address"),
        description: isPreviewUrlNormalizationError(error)
          ? gt("Enter an http or https URL.")
          : (thrownErrorMessage(error, m) ?? undefined),
      });
    }
  };

  const handleSubmitUrl = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = urlDraft.trim();
    if (!trimmed) return;
    navigate(trimmed);
    urlInputRef.current?.blur();
  };

  const goBack = () => {
    if (isServerTab) serverSurfaceRef.current?.history(-1);
    else void previewBridge?.goBack(runtimeTabId);
  };

  const goForward = () => {
    if (isServerTab) serverSurfaceRef.current?.history(1);
    else void previewBridge?.goForward(runtimeTabId);
  };

  const reloadOrStop = () => {
    if (loading) {
      if (isServerTab) serverSurfaceRef.current?.stopLoading();
      else void previewBridge?.stopLoading(runtimeTabId);
      return;
    }
    if (isServerTab) serverSurfaceRef.current?.reload();
    else void previewBridge?.refresh(runtimeTabId);
  };

  const captureToComposer = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      await captureBrowserPreviewToComposer({
        threadRef,
        isServerTab,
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

  const closeCurrentTab = async () => {
    if (!snapshot || closingTabId !== null) return;
    setClosingTabId(tabId);
    try {
      const result = await closePreviewSession({ closePreview, snapshot, tabId, threadRef });
      if (result._tag !== "Success") return;
      const live = readThreadPreviewState(threadRef).sessions;
      const nextTabId = nextClubBrowserTabIdAfterClose(
        sessions.filter((session) => session.tabId === tabId || live[session.tabId]),
        tabId,
      );
      if (nextTabId) onSelectTab(nextTabId);
      else onDismiss();
    } finally {
      setClosingTabId(null);
    }
  };

  const closeAll = () => {
    void closeAllThreadPreviews({ threadRef, closePreview }).then((failed) => {
      if (failed > 0) toastManager.add({ type: "error", title: gt("Unable to close all tabs") });
      else onDismiss();
    });
  };

  return (
    <ExpandedModalShell
      kind="browser"
      label={gt("Browser preview")}
      agentActive={isAgentOperating}
      onMinimize={minimize}
      header={
        <>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={!canGoBack}
                    aria-label={gt("Back", { $context: "browser navigation" })}
                    onClick={goBack}
                  />
                }
              >
                <ArrowLeftIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T context="browser navigation">Back</T>
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={!canGoForward}
                    aria-label={gt("Forward", { $context: "browser navigation" })}
                    onClick={goForward}
                  />
                }
              >
                <ArrowRightIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T context="browser navigation">Forward</T>
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={loading ? gt("Stop loading") : gt("Refresh")}
                    onClick={reloadOrStop}
                  />
                }
              >
                <RefreshIcon refreshing={loading} />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                {loading ? gt("Stop loading") : gt("Refresh")}
              </TooltipPopup>
            </Tooltip>
          </div>

          {sessions.length > 1 ? (
            <Menu>
              <MenuTrigger
                render={<Button variant="ghost-muted" size="xs" className="max-w-36 shrink-0" />}
              >
                <GlobeIcon className="size-3.5 shrink-0" />
                <span className="truncate">{`${sessions.length}`}</span>
              </MenuTrigger>
              <MenuPopup side="bottom" align="start" className="max-w-64">
                {sessions.map((session) => (
                  <MenuItem key={session.tabId} onClick={() => onSelectTab(session.tabId)}>
                    <GlobeIcon className="size-3.5 shrink-0" />
                    <span className={cn("truncate", session.tabId === tabId && "font-medium")}>
                      {clubBrowserTabLabel(session, gt("Browser"))}
                    </span>
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : null}

          <form onSubmit={handleSubmitUrl} className="min-w-0 flex-1">
            <InputGroup variant="ghost" className="h-7 w-full">
              <InputGroupInput
                ref={urlInputRef}
                value={urlFocused ? urlDraft : currentUrl}
                onChange={(event) => setUrlDraft(event.target.value)}
                onFocus={() => {
                  setUrlDraft(currentUrl);
                  setUrlFocused(true);
                  queueMicrotask(() => urlInputRef.current?.select());
                }}
                onBlur={() => setUrlFocused(false)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setUrlDraft(currentUrl);
                    urlInputRef.current?.blur();
                  }
                }}
                placeholder={gt("Enter URL")}
                aria-label={gt("URL")}
                spellCheck={false}
                size="sm"
              />
            </InputGroup>
          </form>

          {isAgentOperating ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    role="status"
                    aria-label={gt("Agent is operating this browser")}
                    className="flex size-5 shrink-0 items-center justify-center"
                  />
                }
              >
                <span className="size-2 rounded-full bg-primary motion-safe:animate-status-pulse" />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Agent is operating · Click page to take over</T>
              </TooltipPopup>
            </Tooltip>
          ) : null}

          <div className="flex shrink-0 items-center gap-0.5">
            {currentUrl ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt("Open in system browser")}
                      onClick={() =>
                        void localApi?.shell.openExternal(currentUrl).catch(() => undefined)
                      }
                    />
                  }
                >
                  <ExternalLinkIcon />
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  <T>Open in system browser</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Capture frame to composer")}
                    disabled={capturing}
                    onClick={() => void captureToComposer()}
                  />
                }
              >
                <CameraIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Capture to composer</T>
              </TooltipPopup>
            </Tooltip>
            {popOut.available ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant={popOut.poppedOut ? "secondary" : "ghost"}
                      size="icon-xs"
                      aria-label={
                        popOut.poppedOut
                          ? gt("Close popped-out preview")
                          : gt("Pop preview into separate window")
                      }
                      disabled={popOut.disabled}
                      onClick={() => void popOut.toggle()}
                    />
                  }
                >
                  <PictureInPicture2Icon />
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  {popOut.poppedOut ? gt("Close separate window") : gt("Pop into separate window")}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Minimize to floating preview")}
                    onClick={minimize}
                  />
                }
              >
                <Minimize2Icon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Minimize to floating preview</T>
              </TooltipPopup>
            </Tooltip>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Close preview options")}
                    title={gt("Close")}
                  />
                }
              >
                <XIcon />
              </MenuTrigger>
              <MenuPopup side="bottom" align="end" className="min-w-52">
                {isAgentOperating ? (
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
                <MenuItem onClick={onDismiss}>
                  <EyeOffIcon />
                  <T>Hide preview only</T>
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={() => void closeCurrentTab()}>
                  <XIcon />
                  <T>Close page</T>
                </MenuItem>
                <MenuItem variant="destructive" onClick={closeAll}>
                  <SquareXIcon />
                  <T>Close all browser tabs</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </>
      }
    >
      {(layoutVersion) =>
        isServerTab ? (
          <ServerBrowserSurface
            ref={serverSurfaceRef}
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            tabId={tabId}
            pdfUrl={pdfUrl}
            visible
            followSize
            interactive
            chrome="full"
            downsampleMode="expanded"
            onControl={setStreamControl}
            onPopup={(popupTabId) => showPreviewPopup(threadRef, popupTabId, "floating")}
            className="size-full"
          />
        ) : (
          <div className="relative size-full">
            <BrowserSurfaceSlot
              tabId={runtimeTabId}
              visible={modalActive && Boolean(desktopOverlay?.hasWebContents) && !loadFailed}
              zIndex={MODAL_WEBVIEW_Z_INDEX}
              layoutVersion={layoutVersion}
              className="absolute inset-0"
            />
            {loadFailed ? (
              <div className="absolute inset-0 z-10 overflow-hidden">
                <PreviewUnreachable
                  url={loadFailed.url}
                  code={loadFailed.code}
                  description={loadFailed.description}
                  onReload={() => void previewBridge?.refresh(runtimeTabId)}
                />
              </div>
            ) : !desktopOverlay?.hasWebContents ? (
              <div className="flex size-full items-center justify-center bg-muted text-sm text-muted-foreground">
                <T>Reconnecting preview…</T>
              </div>
            ) : null}
          </div>
        )
      }
    </ExpandedModalShell>
  );
}

function ExpandedDeviceModal({
  preview,
  agentActive,
  onDismiss,
}: {
  readonly preview: Extract<ClubExpandedPreview, { kind: "device" }>;
  readonly agentActive: boolean;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const { threadRef, hostId, deviceId, platform } = preview;
  const { state: deviceState, loaded } = useDeviceState(threadRef.environmentId);
  const access = useDeviceHubAccess(threadRef.environmentId, hostId);
  const deviceViewRef = useRef<DeviceStreamViewHandle | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [streamState, setStreamState] = useState<{
    readonly status: DeviceStreamStatus;
    readonly inputConnected: boolean;
  }>({ status: "connecting", inputConnected: false });

  const sessionExists = deviceState.sessions.some(
    (session) =>
      session.threadId === threadRef.threadId &&
      session.hostId === hostId &&
      session.deviceId === deviceId,
  );
  const dismissExpanded = useEffectEvent(onDismiss);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses expanded simulator modal once its backing device session ends
  useEffect(() => {
    if (loaded && !sessionExists) dismissExpanded();
  }, [loaded, sessionExists]);

  const device = deviceState.devices.find(
    (entry) => entry.hostId === hostId && entry.id === deviceId,
  );
  const host = deviceState.hosts.find((entry) => entry.id === hostId);
  const hostLabel = host?.label ?? gt("Device host");
  const deviceName = device?.name ?? preview.name;
  const runsHostCommands = host?.kind === "local" || host?.kind === "ssh";
  const inputDisabled = !streamState.inputConnected;

  const minimize = () => {
    usePreviewMiniPlayerStore.getState().open(threadRef, {
      kind: "device",
      hostId,
      deviceId,
      platform,
      name: deviceName,
    });
    onDismiss();
  };

  const captureToComposer = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      await captureDevicePreviewToComposer({
        threadRef,
        platform,
        deviceId,
        deviceName,
        hostKind: host?.kind,
        access,
        captureLiveCanvas: () => deviceViewRef.current?.capturePngBlob() ?? Promise.resolve(null),
      });
    } finally {
      setCapturing(false);
    }
  };

  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so an async device shutdown cannot dismiss a replaced modal
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const { endSession, powerOff } = useDevicePreviewCloseActions({
    threadRef,
    hostId,
    deviceId,
    platform,
    hostKind: host?.kind,
    onClosed: () => {
      if (mountedRef.current) onDismiss();
    },
  });

  return (
    <ExpandedModalShell
      kind="device"
      label={gt("Simulator preview")}
      agentActive={agentActive}
      onMinimize={minimize}
      header={
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs font-medium text-foreground">
            <SmartphoneIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{deviceName}</span>
            {agentActive ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      role="status"
                      aria-label={gt("Agent is operating this simulator")}
                      className="size-2 shrink-0 rounded-full bg-primary motion-safe:animate-status-pulse"
                    />
                  }
                />
                <TooltipPopup side="bottom">
                  <T>Agent is operating · Tap screen to interact directly</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={inputDisabled}
                    aria-label={gt("Home", { $context: "device home button" })}
                    onClick={() => deviceViewRef.current?.pressButton("home")}
                  />
                }
              >
                <HomeIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T context="device home button">Home</T>
              </TooltipPopup>
            </Tooltip>

            {platform === "android" ? (
              <>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={inputDisabled}
                        aria-label={gt("Back", { $context: "device back button" })}
                        onClick={() => deviceViewRef.current?.pressButton("back")}
                      />
                    }
                  >
                    <ChevronLeftIcon />
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">
                    <T context="device back button">Back</T>
                  </TooltipPopup>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={inputDisabled}
                        aria-label={gt("Recents", { $context: "Android recent apps button" })}
                        onClick={() => deviceViewRef.current?.pressButton("recents")}
                      />
                    }
                  >
                    <SquareIcon />
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">
                    <T context="Android recent apps button">Recents</T>
                  </TooltipPopup>
                </Tooltip>
              </>
            ) : host?.kind !== "simlock" ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      disabled={inputDisabled}
                      aria-label={gt("Rotate device")}
                      onClick={() => deviceViewRef.current?.rotate()}
                    />
                  }
                >
                  <RotateCwIcon />
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  <T>Rotate</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Reconnect video stream")}
                    onClick={() => deviceViewRef.current?.reconnect()}
                  />
                }
              >
                <RefreshCwIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Reconnect stream</T>
              </TooltipPopup>
            </Tooltip>

            <span aria-hidden className="mx-0.5 h-4 w-px bg-border/70" />

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Capture frame to composer")}
                    disabled={capturing}
                    onClick={() => void captureToComposer()}
                  />
                }
              >
                <CameraIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Capture to composer</T>
              </TooltipPopup>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Minimize to floating preview")}
                    onClick={minimize}
                  />
                }
              >
                <Minimize2Icon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Minimize to floating preview</T>
              </TooltipPopup>
            </Tooltip>

            <Menu>
              <MenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Close preview options")}
                    title={gt("Close")}
                  />
                }
              >
                <XIcon />
              </MenuTrigger>
              <MenuPopup side="bottom" align="end" className="min-w-52">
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
                <MenuItem onClick={onDismiss}>
                  <EyeOffIcon />
                  <T>Hide preview only</T>
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={endSession}>
                  <XIcon />
                  {host?.kind === "simlock" ? (
                    <T>Return device to pool</T>
                  ) : (
                    <T>End device session</T>
                  )}
                </MenuItem>
                {runsHostCommands ? (
                  <MenuItem variant="destructive" onClick={powerOff}>
                    <PowerIcon />
                    <T>Power off simulator</T>
                  </MenuItem>
                ) : null}
              </MenuPopup>
            </Menu>
          </div>
        </>
      }
    >
      {() => (
        <DeviceStreamView
          ref={deviceViewRef}
          environmentId={threadRef.environmentId}
          platform={platform}
          deviceId={deviceId}
          hostId={hostId}
          deviceName={deviceName}
          deviceDescription={`${hostLabel} · ${device?.version ?? platform}`}
          visible
          downsampleToDisplay={false}
          serveSimOnly={host?.kind === "simlock"}
          onStreamStateChange={setStreamState}
        />
      )}
    </ExpandedModalShell>
  );
}
