import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { Link, useLocation } from "@tanstack/react-router";
import { DownloadIcon, ExternalLinkIcon, RotateCwIcon, SettingsIcon } from "lucide-react";
import { T, msg, useGT, useMessages } from "gt-react";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { requestConfirmDialog } from "../confirmDialog";
import { Button, InlineButton } from "../components/ui/button";
import { openDesktopManualDownloadPage } from "../components/desktopUpdate.toast";
import { downloadLocalUpdate, installLocalUpdate } from "../components/sidebar/SidebarUpdatePill";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../components/ui/popover";
import { isElectron } from "../env";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { observeVisibleAnimation } from "../lib/visibleAnimation";
import { m } from "../i18n/messages";
import { ensureLocalApi } from "../localApi";
import { useDesktopUpdateState } from "../state/desktopUpdate";
import { readQuietThreadShells } from "../state/entities";
import {
  buildClubUpdateConfirmMessage,
  resolveClubAccountUpdateView,
} from "./ClubAccountMenu.logic";

const ignoredUpdateVersionSchema = Schema.NullOr(Schema.String);
const ignoredUpdateVersionKey = "club:ignored-app-update-version";

let installConfirmInFlight = false;

export function ClubAccountMenu({ onNavigate }: { onNavigate?: () => void }) {
  const settingsOpen = useLocation({
    select: (location) =>
      (location.pathname.startsWith("/settings") &&
        location.pathname !== "/settings/scheduled-tasks") ||
      location.pathname === "/usage",
  });
  const gear = <SettingsIcon className="size-(--club-icon-size)" />;
  const [ignoredVersion, setIgnoredVersion] = useLocalStorage(
    ignoredUpdateVersionKey,
    null,
    ignoredUpdateVersionSchema,
  );
  const state = useDesktopUpdateState();
  const messages = useMessages();
  const gt = useGT();
  const [installing, setInstalling] = useState(false);

  const view = resolveClubAccountUpdateView(state, messages);
  const updateVersion = view.version;
  const pressed = settingsOpen ? "" : undefined;
  const isManualReinstall = view.mode === "manual-reinstall" && Boolean(view.manualReinstallUrl);

  if (
    !isElectron ||
    view.mode === "none" ||
    (!isManualReinstall && (!updateVersion || updateVersion === ignoredVersion))
  ) {
    return (
      <Button
        render={<Link to="/settings" />}
        variant="ghost"
        size="icon-lg"
        data-club-rail-action
        data-club-account=""
        aria-label={gt("Settings")}
        aria-current={settingsOpen ? "page" : undefined}
        data-pressed={pressed}
        onClick={onNavigate}
      >
        {gear}
      </Button>
    );
  }

  const promptInstallUpdate = async (version: string | null) => {
    const bridge = window.desktopBridge;
    if (!bridge || installConfirmInFlight) return;
    installConfirmInFlight = true;
    try {
      const runningTaskCount = readQuietThreadShells().filter(
        (thread) => !thread.deletedAt && threadRuntimeIsActive(thread.runtime),
      ).length;
      const message = buildClubUpdateConfirmMessage({
        version,
        runningTaskCount,
      });
      const confirmed =
        (await requestConfirmDialog(message, {
          initialFocus: "confirm",
          labels: { cancel: m(msg("Cancel")), confirm: m(msg("Confirm")) },
        })) ?? (await ensureLocalApi().dialogs.confirm(message, { initialFocus: "confirm" }));
      if (!confirmed) return;
      setInstalling(true);
      await installLocalUpdate(bridge, undefined, version ?? undefined);
    } finally {
      installConfirmInFlight = false;
      setInstalling(false);
    }
  };

  const handleDownloadAndUpdate = async () => {
    const bridge = window.desktopBridge;
    if (!bridge) return;
    const completed = await downloadLocalUpdate(bridge, { notifyDownloaded: false });
    if (!completed) return;
    const latestState = await bridge.getUpdateState().catch(() => null);
    const readyVersion =
      latestState?.downloadedVersion ?? latestState?.availableVersion ?? updateVersion;
    await promptInstallUpdate(readyVersion);
  };

  const UpdateIcon =
    view.mode === "install" ? RotateCwIcon : isManualReinstall ? ExternalLinkIcon : DownloadIcon;

  return (
    <Popover key={updateVersion ?? view.mode}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-lg"
            data-club-rail-action
            data-club-account=""
            data-pressed={pressed}
            aria-label={view.ariaLabel}
          />
        }
      >
        <span className="club-account-update" aria-hidden="true">
          <span ref={observeVisibleAnimation} className="club-account-update-faces" data-update="">
            <span className="club-account-update-face">{gear}</span>
            <span className="club-account-update-face club-account-update-back">
              <UpdateIcon className="size-(--club-icon-size)" strokeWidth={2.4} />
            </span>
          </span>
          <span className="club-account-update-dot" />
        </span>
      </PopoverTrigger>
      <PopoverPopup side="right" align="end" padding="none">
        <div className="flex w-max min-w-56 max-w-[min(18rem,calc(100vw-3rem))] flex-col p-1.5">
          {view.mode === "manual-reinstall" && view.manualReinstallUrl ? (
            <div className="flex items-center justify-between gap-3 px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <PopoverTitle>
                  <span className="leading-tight text-warning-foreground">{view.statusTag}</span>
                </PopoverTitle>
                {view.manualReinstallHost ? (
                  <p className="mt-1 truncate text-2xs leading-tight text-muted-foreground">
                    {view.manualReinstallHost}
                  </p>
                ) : null}
              </div>
              <PopoverClose
                render={<Button size="xs-pill" variant="warning-outline" className="shrink-0" />}
                onClick={() =>
                  void openDesktopManualDownloadPage(window.desktopBridge, view.manualReinstallUrl!)
                }
              >
                {view.buttonLabel}
                <ExternalLinkIcon className="size-3" />
              </PopoverClose>
            </div>
          ) : view.mode === "download" ? (
            <div className="flex items-center justify-between gap-3 px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <PopoverTitle>
                  {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Product name and version number, same in every language. */}
                  {updateVersion ? `Club ${updateVersion}` : "Club"}
                </PopoverTitle>
                <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs leading-tight text-muted-foreground">
                  <span>{view.statusTag}</span>
                  <span aria-hidden="true" className="opacity-45">
                    ·
                  </span>
                  <PopoverClose
                    render={<InlineButton tone="muted" />}
                    onClick={() => setIgnoredVersion(updateVersion)}
                  >
                    <T>Ignore</T>
                  </PopoverClose>
                </div>
              </div>
              <PopoverClose
                render={<Button size="xs-pill" className="shrink-0" />}
                onClick={() => void handleDownloadAndUpdate()}
              >
                {view.buttonLabel}
              </PopoverClose>
            </div>
          ) : view.mode === "install" ? (
            <div className="flex items-center justify-between gap-3 px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <PopoverTitle>
                  {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Product name and version number, same in every language. */}
                  {updateVersion ? `Club ${updateVersion}` : "Club"}
                </PopoverTitle>
                <p className="mt-1 text-2xs leading-tight text-muted-foreground">
                  {view.statusTag}
                </p>
              </div>
              <PopoverClose
                render={<Button size="xs-pill" className="shrink-0" disabled={installing} />}
                onClick={() => void promptInstallUpdate(updateVersion)}
              >
                {installing ? gt("Updating…") : view.buttonLabel}
              </PopoverClose>
            </div>
          ) : (
            <div className="px-2 py-1.5" aria-label={view.buttonLabel}>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <PopoverTitle>
                    {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Product name and version number, same in every language. */}
                    {updateVersion ? `Club ${updateVersion}` : "Club"}
                  </PopoverTitle>
                  <p className="mt-1 text-2xs leading-tight text-muted-foreground">
                    {typeof view.downloadPercent === "number" ? view.statusTag : view.buttonLabel}
                  </p>
                </div>
                {typeof view.downloadPercent === "number" ? (
                  <span className="shrink-0 text-xs font-semibold text-primary tabular-nums">
                    {view.downloadPercent}%
                  </span>
                ) : null}
              </div>
              <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-border/60">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-200"
                  style={{
                    width:
                      typeof view.downloadPercent === "number"
                        ? `${Math.max(4, Math.min(100, view.downloadPercent))}%`
                        : "35%",
                  }}
                />
              </div>
            </div>
          )}

          <div className="my-1 border-t border-border/60" />
          <PopoverClose
            nativeButton={false}
            render={
              <Button
                size="sm"
                variant="ghost"
                className="w-full justify-start px-2 text-muted-foreground hover:text-foreground"
                render={<Link to="/settings" />}
              />
            }
            onClick={onNavigate}
          >
            <SettingsIcon className="size-3.5" />
            <T>Settings</T>
          </PopoverClose>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
