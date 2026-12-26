import type { ComponentProps, ReactNode, Ref } from "react";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { ComposerSurface } from "./ComposerSurface";

export function ChatConversationSurface({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background",
        className,
      )}
      {...props}
    />
  );
}
export function ChatConversationColumn({
  maximizedAway = false,
  ...props
}: ComponentProps<"div"> & { maximizedAway?: boolean }) {
  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-x-hidden",
        maximizedAway ? "w-0 flex-none" : "flex-1",
      )}
      data-chat-column-maximized-away={maximizedAway ? "true" : "false"}
      data-chat-column
      inert={maximizedAway}
      {...props}
    />
  );
}
export function ChatConversationHeader({
  reserveNativeControls = false,
  titleOnly = false,
  ...props
}: ComponentProps<"header"> & { reserveNativeControls?: boolean; titleOnly?: boolean }) {
  return (
    <header
      data-chat-header
      data-club-content-toolbar=""
      data-club-title-only={titleOnly ? "" : undefined}
      className={cn(
        "relative bg-background [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
        isElectron
          ? cn(
              "drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center px-3 sm:px-5",
              reserveNativeControls && "wco:pr-(--workspace-native-controls-inset)",
            )
          : "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
      )}
      {...props}
    />
  );
}
export function ChatComposerOverlay({
  children,
  laneRef,
  anchorRef,
  anchorStyle,
  ...props
}: ComponentProps<"div"> & {
  laneRef?: Ref<HTMLDivElement>;
  anchorRef?: Ref<HTMLDivElement>;
  anchorStyle?: ComponentProps<"div">["style"];
}) {
  return (
    <div
      data-chat-composer-overlay="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2"
      {...props}
    >
      <div ref={laneRef} className="chat-composer-lane w-full">
        <div
          data-chat-composer-stack="true"
          className="group/composer-stack pointer-events-auto relative z-10 w-full"
        >
          <div ref={anchorRef} className="relative z-10" style={anchorStyle}>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
export function ChatComposerFrame({
  before,
  fullWidth = false,
  children,
  ...props
}: ComponentProps<typeof ComposerSurface.Host> & { before?: ReactNode; fullWidth?: boolean }) {
  return (
    <>
      {before}
      <div className="relative">
        <ComposerSurface.Shell className={fullWidth ? "max-w-none" : undefined}>
          <ComposerSurface.Host {...props}>
            <div className="relative z-10">{children}</div>
          </ComposerSurface.Host>
        </ComposerSurface.Shell>
      </div>
      <div
        aria-hidden
        className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
      />
    </>
  );
}

export function ChatConversationBody({ hidden = false, ...props }: ComponentProps<"div">) {
  return (
    <div className={cn("relative min-h-0 min-w-0 flex-1", hidden ? "hidden" : "flex")} {...props} />
  );
}
