import {
  describeClubSkillShareCard,
  installClubSharedSkill,
  resolveClubSkillInstallEnvironment,
  type ClubSkillInstallOutcome,
} from "@t3tools/client-runtime/club-skills";
import {
  AuthSettingsWriteScope,
  type ClubSkillConflictResolution,
  type HubRoomAttachment,
  type HubSkillShareCard,
} from "@t3tools/contracts";
import { CheckIcon, DownloadIcon, Loader2Icon, WrenchIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { toastManager } from "../components/ui/toast";
import { formatBytes } from "../lib/formatBytes";
import { clubSkillsEnvironment, unwrapClubSkillCommandResult } from "../state/clubSkills";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { formatClubHubError } from "./ClubGroupMemberPicker";
import { readClubHubAttachment } from "./clubHubStore";

type ConflictState = Extract<ClubSkillInstallOutcome, { readonly kind: "conflict" }>;

export function ClubSkillShareCard({
  roomId,
  card,
  attachment,
}: {
  readonly roomId: string;
  readonly card: HubSkillShareCard;
  readonly attachment: HubRoomAttachment | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const writableIds = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const installSkill = useAtomCommand(clubSkillsEnvironment.installSkill);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);

  const [installing, setInstalling] = useState(false);
  const [installedSlug, setInstalledSlug] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);

  const runInstall = async (retry?: {
    readonly conflictResolution: ClubSkillConflictResolution;
    readonly customSlug?: string;
  }) => {
    if (installing) return;
    const connectedSet = new Set(connectedIds);
    const environmentId = retry
      ? conflict!.environmentId
      : resolveClubSkillInstallEnvironment(
          environments.map((e) => ({
            environmentId: e.environmentId,
            enabled: e.entry.enabled,
            connected: connectedSet.has(e.environmentId),
            writable: writableIds.has(e.environmentId),
          })),
          primaryEnvironmentId,
        );
    setInstalling(true);
    try {
      const outcome = await installClubSharedSkill({
        card,
        environmentId,
        ...(retry
          ? { archiveBase64: conflict!.archiveBase64, ...retry }
          : {
              hasAttachment: attachment !== null,
              readAttachmentBytes: () =>
                readClubHubAttachment({ roomId, attachmentId: attachment!.id }),
            }),
        installSkill: async (args) => unwrapClubSkillCommandResult(await installSkill(args)),
        refreshProviders: (envId) =>
          refreshProviders({ environmentId: envId, input: { fresh: true } }),
        formatError: formatClubHubError,
        resolve,
      });
      if (outcome.kind === "conflict") return setConflict(outcome);
      setConflict(null);
      if (outcome.kind === "skipped")
        return toastManager.add({ type: "info", title: outcome.title });
      if (outcome.kind === "error") {
        return toastManager.add({ type: "error", title: outcome.description ?? outcome.title });
      }
      setInstalledSlug(outcome.kind === "installed" ? outcome.slug : null);
      toastManager.add({
        type: outcome.kind === "installed" ? "success" : "warning",
        title: outcome.title,
        description: outcome.description,
      });
    } finally {
      setInstalling(false);
    }
  };

  const presentation = describeClubSkillShareCard(card, formatBytes, resolve);

  return (
    <>
      <div
        data-club-skill-share-card={card.skillName}
        className="mt-1.5 flex w-[min(320px,100%)] flex-col gap-2 rounded-xl border border-border/80 bg-card/90 p-3 text-left shadow-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
              <WrenchIcon className="size-3.5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-foreground">
                {presentation.title}
              </div>
              <div className="truncate text-2xs text-muted-foreground">{presentation.metaText}</div>
            </div>
          </div>
        </div>

        {card.description ? (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {card.description}
          </p>
        ) : null}

        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
          <span className="min-w-0 truncate text-2xs text-muted-foreground">
            {presentation.footerText}
          </span>
          <Button
            type="button"
            size="xs"
            variant={installedSlug ? "outline" : "default"}
            disabled={installing || !attachment}
            data-club-skill-install=""
            onClick={() => void runInstall()}
          >
            {installing ? (
              <>
                <Loader2Icon className="size-3 animate-spin" />
                {gt("Installing…")}
              </>
            ) : installedSlug ? (
              <>
                <CheckIcon className="size-3" />
                {gt("Installed")}
              </>
            ) : (
              <>
                <DownloadIcon className="size-3" />
                {gt("Install")}
              </>
            )}
          </Button>
        </div>
      </div>

      <Dialog
        open={conflict !== null}
        onOpenChange={(next) => (!next ? setConflict(null) : undefined)}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{conflict?.title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>{conflict?.description}</p>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={installing}
              onClick={() => void runInstall({ conflictResolution: "skip" })}
            >
              {conflict?.skipLabel}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={installing}
              onClick={() =>
                void runInstall({
                  conflictResolution: "rename",
                  ...(conflict?.suggestedSlug ? { customSlug: conflict.suggestedSlug } : {}),
                })
              }
            >
              {conflict?.renameLabel}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={installing}
              onClick={() => void runInstall({ conflictResolution: "overwrite" })}
            >
              {conflict?.overwriteLabel}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
