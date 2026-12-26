import { T, Var, useGT, msg } from "gt-react";
import { CheckIcon, CopyIcon, PlusIcon, RefreshCwIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { formatClubHubError } from "~/club/ClubGroupMemberPicker";
import { useClubHubState } from "~/club/clubHubStore";
import {
  createWebClubComputerEnrollment,
  refreshWebClubComputers,
  useWebClubComputerSyncState,
} from "~/club/webClubComputers";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  buildHeadlessMachineConnectCommand,
  DEFAULT_CLUB_DOWNLOAD_URL,
  TARGET_MACHINE_SYSTEMS,
  type TargetMachineSystem,
} from "./AddMachineDialog.logic";

interface EnrollmentSnapshot {
  readonly requestKey: string;
  readonly sessionScope: string;
  readonly enrollment: {
    readonly code: string;
    readonly expiresAt: string;
    readonly hubUrl: string;
  } | null;
  readonly error: string | null;
}

const EMPTY_ENROLLMENT_SNAPSHOT: EnrollmentSnapshot = {
  requestKey: "",
  sessionScope: "",
  enrollment: null,
  error: null,
};

function formatExpiryTime(iso: string): string | null {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function AddMachineDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const hubState = useClubHubState();
  const computerSync = useWebClubComputerSyncState();

  const [prevOpen, setPrevOpen] = useState(open);
  const [system, setSystem] = useState<TargetMachineSystem>("Linux");
  const [requestNonce, setRequestNonce] = useState(open ? 1 : 0);
  const [snapshot, setSnapshot] = useState<EnrollmentSnapshot>(EMPTY_ENROLLMENT_SNAPSHOT);
  const [expiredCode, setExpiredCode] = useState<string | null>(null);
  const [copyError, setCopyError] = useState(false);

  // Sync open/close transitions uniformly whether driven by DialogTrigger or a controlled prop.
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setCopyError(false);
      setExpiredCode(null);
      setSnapshot(EMPTY_ENROLLMENT_SNAPSHOT);
      setRequestNonce((current) => current + 1);
    } else {
      setSystem("Linux");
      setExpiredCode(null);
      setSnapshot(EMPTY_ENROLLMENT_SNAPSHOT);
      setCopyError(false);
    }
  }

  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "machine command",
      unavailableMessage: msg("Clipboard is unavailable."),
      failureMessage: msg("Failed to copy. Select the text and copy manually."),
    },
    onCopy: () => setCopyError(false),
    onError: () => setCopyError(true),
  });

  const sessionScope =
    hubState.status === "connected" && hubState.userId && hubState.url
      ? `${hubState.url}:${hubState.userId}`
      : null;
  const activeNonce = open ? Math.max(1, requestNonce) : 0;
  const requestKey = open && sessionScope !== null ? `${sessionScope}:${activeNonce}` : "";
  const isLoading = requestKey !== "" && snapshot.requestKey !== requestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- issues a fresh single-use enrollment command on open, Hub session change, or regenerate
  useEffect(() => {
    if (!requestKey || !sessionScope || !hubState.url) return;
    const issuedHubUrl = hubState.url;
    let cancelled = false;
    void createWebClubComputerEnrollment()
      .then((issued) => {
        if (cancelled) return;
        setExpiredCode(null);
        setSnapshot({
          requestKey,
          sessionScope,
          enrollment: {
            code: issued.code,
            expiresAt: issued.expiresAt,
            hubUrl: issuedHubUrl,
          },
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = formatClubHubError(
          error,
          gt("Could not generate a one-time connect command."),
        );
        setSnapshot((current) => ({
          requestKey,
          sessionScope,
          enrollment: current.sessionScope === sessionScope ? current.enrollment : null,
          error: message,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [requestKey, sessionScope, hubState.url, gt]);

  const activeEnrollment =
    open && sessionScope !== null && snapshot.sessionScope === sessionScope
      ? snapshot.enrollment
      : null;
  const activeError =
    open && requestKey !== "" && snapshot.requestKey === requestKey ? snapshot.error : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a single timer to mark the issued one-time code expired
  useEffect(() => {
    if (!activeEnrollment) return;
    const expiresAtMs = Date.parse(activeEnrollment.expiresAt);
    if (Number.isNaN(expiresAtMs)) return;
    const delayMs = Math.max(0, expiresAtMs - Date.now());
    const timer = window.setTimeout(() => {
      setExpiredCode(activeEnrollment.code);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeEnrollment]);

  const isExpired = activeEnrollment !== null && expiredCode === activeEnrollment.code;

  const regenerateCommand = () => {
    setCopyError(false);
    setExpiredCode(null);
    setRequestNonce((current) => Math.max(1, current) + 1);
  };

  const command = activeEnrollment
    ? buildHeadlessMachineConnectCommand({
        system,
        hubUrl: activeEnrollment.hubUrl,
        enrollCode: activeEnrollment.code,
      })
    : null;

  const expiryLabel = activeEnrollment ? formatExpiryTime(activeEnrollment.expiresAt) : null;

  const onlineHubComputerCount = computerSync.computers.filter(
    (computer) => computer.status === "online",
  ).length;

  const statusText = computerSync.syncing
    ? gt("Checking online machines…")
    : computerSync.error
      ? computerSync.error
      : computerSync.enabled && onlineHubComputerCount > 0
        ? gt(
            "{count, plural, one {{count} online machine on your account} other {{count} online machines on your account}}",
            { count: onlineHubComputerCount },
          )
        : gt("Online machines connect automatically.");

  const hubConnecting = hubState.status === "connecting";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <DialogTrigger
              render={
                <Button size="xs" variant="ghost-muted" aria-label={gt("Add machine")}>
                  <PlusIcon className="size-3" />
                  <span>{gt("Add machine")}</span>
                </Button>
              }
            />
          }
        />
        <TooltipPopup side="top">{gt("Add machine")}</TooltipPopup>
      </Tooltip>
      <DialogPopup className="max-h-[80dvh] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{gt("Add machine")}</DialogTitle>
          <DialogDescription>
            {gt(
              "Run a one-time command to connect a headless machine directly to your Club account, with no manual pairing needed.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs font-medium text-muted-foreground">
                <T>Target platform</T>
              </span>
              <ToggleGroup
                value={[system]}
                aria-label={gt("Target platform")}
                className="shrink-0"
                onValueChange={(next) => {
                  const chosen = next[0] as TargetMachineSystem | undefined;
                  if (chosen) {
                    setSystem(chosen);
                    setCopyError(false);
                  }
                }}
              >
                {TARGET_MACHINE_SYSTEMS.map((option) => (
                  <Toggle key={option} value={option}>
                    {option}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>

            <div className="space-y-3 rounded-lg border border-border/70 bg-muted/25 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 text-xs leading-relaxed text-muted-foreground">
                  {system === "Windows" ? (
                    <T>Run this one-time command in PowerShell on the target machine.</T>
                  ) : (
                    <T>Run this one-time command in a terminal on the target machine.</T>
                  )}
                </p>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  className="shrink-0"
                  disabled={isLoading || sessionScope === null}
                  onClick={regenerateCommand}
                >
                  <RotateCwIcon
                    aria-hidden="true"
                    className={cn("size-3", isLoading && "animate-spin")}
                  />
                  {gt("Regenerate")}
                </Button>
              </div>

              <div className="flex min-h-[4.5rem] items-center rounded-md border border-border/60 bg-background px-3 py-2.5">
                {command ? (
                  <pre
                    className={cn(
                      "w-full overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-foreground transition-opacity",
                      (isLoading || isExpired) && "opacity-50",
                    )}
                  >
                    <code>{command}</code>
                  </pre>
                ) : activeError ? (
                  <div className="flex w-full items-center justify-between gap-3">
                    <p role="alert" className="min-w-0 text-xs text-destructive">
                      {activeError}
                    </p>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="shrink-0"
                      onClick={regenerateCommand}
                    >
                      {gt("Retry")}
                    </Button>
                  </div>
                ) : sessionScope === null ? (
                  <span className="text-xs text-muted-foreground">
                    {hubConnecting
                      ? gt("Connecting to Club Hub…")
                      : gt("Sign in to Club Hub to generate a machine connect command.")}
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {gt("Generating one-time command…")}
                  </span>
                )}
              </div>

              {command && activeError ? (
                <div className="flex items-center justify-between gap-3">
                  <p role="alert" className="min-w-0 text-xs text-destructive">
                    {activeError}
                  </p>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="shrink-0"
                    onClick={regenerateCommand}
                  >
                    {gt("Retry")}
                  </Button>
                </div>
              ) : null}

              <div className="flex min-h-5 items-center justify-between gap-2 text-2xs leading-relaxed">
                {isExpired ? (
                  <span role="alert" className="min-w-0 text-destructive">
                    {gt("This command has expired. Click Regenerate to create a new one.")}
                  </span>
                ) : (
                  <span className="min-w-0 truncate text-muted-foreground">
                    {expiryLabel
                      ? gt("Single-use · expires at {time} · requires Node.js 22.16+", {
                          time: expiryLabel,
                        })
                      : gt("Single-use · requires Node.js 22.16+")}
                  </span>
                )}
              </div>
            </div>

            <p className="text-2xs leading-relaxed text-muted-foreground">
              <T>
                Using a desktop computer with a graphical interface? Install Club from{" "}
                <span className="font-mono text-foreground">
                  <Var>{DEFAULT_CLUB_DOWNLOAD_URL}</Var>
                </span>{" "}
                and sign in with the same Club account instead.
              </T>
            </p>

            {copyError ? (
              <p role="alert" className="text-xs text-destructive">
                {gt("Failed to copy. Select the text and copy manually.")}
              </p>
            ) : null}

            <div className="flex min-h-8 items-center justify-between gap-3 pt-0.5">
              <div
                className={cn(
                  "min-w-0 flex-1 truncate text-xs",
                  computerSync.error ? "text-destructive" : "text-muted-foreground",
                )}
              >
                <span>{statusText}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {computerSync.enabled ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={computerSync.syncing}
                    onClick={() => void refreshWebClubComputers({ force: true })}
                  >
                    <RefreshCwIcon
                      aria-hidden="true"
                      className={cn("size-3.5", computerSync.syncing && "animate-spin")}
                    />
                    {gt("Refresh")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  disabled={!command || isExpired}
                  onClick={() => {
                    if (command && !isExpired) copyToClipboard(command);
                  }}
                >
                  {isCopied ? (
                    <CheckIcon aria-hidden="true" className="size-3.5" />
                  ) : (
                    <CopyIcon aria-hidden="true" className="size-3.5" />
                  )}
                  {isCopied ? gt("Copied") : gt("Copy command")}
                </Button>
              </div>
            </div>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
