import {
  resolveClubMachineAction,
  resolveClubMachineStatus,
} from "@t3tools/client-runtime/club-machine-card";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { EllipsisIcon, PowerIcon } from "lucide-react";
import { T, msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { environmentCatalog } from "~/connection/catalog";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { CLUB_MACHINE_DOT_CLASS, ConnectionStatusDot } from "../ConnectionStatusDot";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { EnvironmentRow } from "./EnvironmentRow";
import {
  clubMachineActionLabel,
  clubMachineStatusText,
} from "@t3tools/client-runtime/club-machine-card";

// Toggling local execution relaunches desktop, so the row reflects startup state.
export function LocalMachineRow({
  environment,
  canDisable,
}: {
  readonly environment: EnvironmentPresentation | null;
  /** Local execution can only be switched off while another machine can run agents. */
  readonly canDisable: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const localMachineLabel = gt("This machine");
  const setEnabled = window.desktopBridge?.setLocalEnvironmentEnabled;
  const [enabled] = useState(() => !isLocalEnvironmentDisabled());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const phase = environment?.connection.phase ?? "connecting";
  const status = resolveClubMachineStatus({ enabled, phase });
  const action = resolveClubMachineAction({
    enabled,
    phase,
    update: { kind: "unknown", targetVersion: null },
    canMaintain: false,
    updateFailed: false,
  });
  const version = environment?.serverConfig?.environment.serverVersion;

  const applyChange = async () => {
    if (!setEnabled) return;
    setIsUpdating(true);
    setError(null);
    try {
      await setEnabled(!enabled);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? (thrownErrorMessage(cause, m) ?? cause.message)
          : m(msg("Couldn't change this machine's settings")),
      );
      setIsUpdating(false);
    }
  };

  return (
    <>
      <EnvironmentRow
        kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
        label={localMachineLabel}
        dimmed={!enabled}
        subtitle={
          <span className="flex min-w-0 items-center gap-1.5" role="status">
            <ConnectionStatusDot dotClassName={CLUB_MACHINE_DOT_CLASS[status.dot]} />
            <span className="min-w-0 truncate">
              {[clubMachineStatusText(status.kind, messages), version ? `v${version}` : null]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        }
      >
        {action?.kind === "enable" && setEnabled ? (
          <Button size="xs" variant="outline" onClick={() => setConfirmOpen(true)}>
            {clubMachineActionLabel(action, messages)}
          </Button>
        ) : action?.kind === "reconnect" && environment ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void retryNow(environment.environmentId)}
          >
            {clubMachineActionLabel(action, messages)}
          </Button>
        ) : null}
        {enabled && canDisable && setEnabled ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt("More actions for {label}", { label: localMachineLabel })}
                />
              }
            >
              <EllipsisIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setConfirmOpen(true)}>
                <PowerIcon />
                {gt("Stop running agents on this machine…")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </EnvironmentRow>
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (isUpdating) return;
          setConfirmOpen(open);
          if (!open) setError(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {enabled ? gt("Turn off local execution?") : gt("Turn on local execution?")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {enabled
                ? gt(
                    "Club will restart, and agents and terminals running on this machine will stop. Other devices won't be able to connect to this machine. Projects, history, and remote machines are kept.",
                  )
                : gt("Club will restart and resume running agents on this machine.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p className="px-6 pb-4 text-sm text-destructive">{error}</p> : null}
          <AlertDialogFooter>
            <AlertDialogClose disabled={isUpdating} render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={enabled ? "destructive" : "default"}
              disabled={isUpdating}
              onClick={() => void applyChange()}
            >
              {isUpdating ? (
                <>
                  <Spinner size="sm" />
                  <T>Restarting…</T>
                </>
              ) : enabled ? (
                gt("Turn off and restart")
              ) : (
                gt("Turn on and restart")
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
