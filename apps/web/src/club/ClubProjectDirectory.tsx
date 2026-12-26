import {
  findExistingAddProject,
  resolveAddProjectPath,
} from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  inferProjectTitleFromPath,
  isScratchProject,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@t3tools/client-runtime/state/projects";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { getEnvironmentBrowsePlatform } from "../components/CommandPalette.logic";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { desktopLocalBackendId } from "../connection/desktopLocal";
import { readPrimaryEnvironmentTarget } from "../environments/primary/target";
import { newProjectId } from "../lib/utils";
import { readProjects, readServerConfigs } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { readEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { readLocalApi } from "../localApi";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { useEnvironmentQuery } from "../state/query";
import { resolveProjectPickerTarget } from "../wslPaths";

export function useClubProjectFolderPicker(environmentId: EnvironmentId) {
  const environment = useEnvironment(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const platform = getEnvironmentBrowsePlatform(environment?.serverConfig?.environment.platform.os);
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const desktopInstanceId = environment ? desktopLocalBackendId(environment.entry.target) : null;
  const primaryIsDesktopLocal =
    environmentId === primaryEnvironmentId &&
    readPrimaryEnvironmentTarget()?.source === "desktop-managed";
  const pickFolder =
    bridge && (primaryIsDesktopLocal || desktopInstanceId !== null)
      ? async (initialPath: string) => {
          const wslConfiguration =
            primaryIsDesktopLocal && platform === "Linux"
              ? await bridge.getWslState().catch(() => null)
              : null;
          const targetEnvironmentId = resolveProjectPickerTarget({
            browseEnvironmentId: environmentId,
            primaryEnvironmentId,
            desktopInstanceId,
            wslConfiguration,
          });
          return (
            (await readLocalApi()?.dialogs.pickFolder({
              initialPath,
              ...(targetEnvironmentId ? { targetEnvironmentId } : {}),
            })) ?? null
          );
        }
      : null;
  return { pickFolder, platform };
}

/** Register an existing folder without creating it or opening a thread. */
export function useRegisterExistingProject(environmentId: EnvironmentId) {
  const { platform } = useClubProjectFolderPicker(environmentId);
  const m = useMessages();
  const gt = useGT();
  const create = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const update = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  return async (rawPath: string, currentProjectCwd: string | null = null) => {
    const resolved = resolveAddProjectPath({ rawPath, currentProjectCwd, platform }, m);
    if (!resolved.ok)
      return {
        kind: "error",
        message: rawPath.trim()
          ? m(msg("Enter a valid folder path"))
          : m(msg("Choose or enter a folder")),
      } as const;
    const { path } = resolved;
    const existing = findExistingAddProject({ projects: readProjects(), environmentId, path });
    const scratch = readServerConfigs().get(environmentId)?.scratchWorkspaceRoot;
    if (isScratchProject(existing ?? { workspaceRoot: path }, scratch))
      return { kind: "scratch", projectId: null } as const;
    if (existing && existing.archivedAt == null)
      return { kind: "existing", projectId: existing.id, title: existing.title } as const;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return { kind: "error", message: gt("This connection cannot add projects.") } as const;
    const projectId = existing?.id ?? newProjectId();
    const result = existing
      ? await update({ environmentId, input: { projectId, archived: false } })
      : await create({
          environmentId,
          input: {
            projectId,
            title: inferProjectTitleFromPath(path),
            workspaceRoot: path,
            createWorkspaceRootIfMissing: false,
            defaultModelSelection: null,
          },
        });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return { kind: "interrupted" } as const;
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      return {
        kind: "error",
        message: existing
          ? m(msg("Couldn't restore this folder"))
          : m(msg("Couldn't add this folder")),
        detail: detail && detail !== "Failed to mutate project." ? detail : path,
      } as const;
    }
    return { kind: existing ? "restored" : "added", projectId } as const;
  };
}

export function ClubProjectBrowseButton({
  environmentId,
  initialPath,
  disabled,
  onSelect,
  children,
}: {
  children?: ReactNode;
  environmentId: EnvironmentId;
  initialPath: string;
  disabled: boolean;
  onSelect: (path: string) => void;
}) {
  const gt = useGT();
  const { pickFolder } = useClubProjectFolderPicker(environmentId);
  const access = useFilesystemReadAccess(environmentId);
  const [path, setPath] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [nativePickerFailed, setNativePickerFailed] = useState(false);
  const browse = useEnvironmentQuery(
    access.canReadFiles && path !== null
      ? filesystemEnvironment.browse({ environmentId, input: { partialPath: path } })
      : null,
  );
  const startPath = initialPath || "~";
  const parentPath = path === null ? null : getBrowseParentPath(browse.data?.parentPath ?? path);

  if (pickFolder && !nativePickerFailed) {
    return (
      <Button
        type="button"
        variant="outline"
        size={children ? "xs" : "default"}
        disabled={disabled || picking}
        onClick={async () => {
          setPicking(true);
          try {
            const selected = await pickFolder(startPath);
            if (selected) onSelect(selected);
          } catch {
            setNativePickerFailed(true);
            setPath(ensureBrowseDirectoryPath(startPath));
          } finally {
            setPicking(false);
          }
        }}
      >
        {children ?? gt("Browse…")}
      </Button>
    );
  }

  return (
    <Popover
      open={path !== null}
      onOpenChange={(open) => setPath(open ? ensureBrowseDirectoryPath(startPath) : null)}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size={children ? "xs" : "default"}
            disabled={disabled || !access.canReadFiles}
          />
        }
      >
        {children ?? gt("Browse…")}
      </PopoverTrigger>
      <PopoverPopup width="md" align="end" padding="compact" aria-label={gt("Browse directories")}>
        <div className="space-y-2">
          <p className="text-sm break-all">{browse.data?.parentPath ?? path}</p>
          {parentPath !== null && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPath(ensureBrowseDirectoryPath(parentPath))}
            >
              {gt("Up one level")}
            </Button>
          )}
          {browse.error ? (
            <p role="alert" className="text-sm text-destructive">
              {gt("Couldn't read the directory")}
            </p>
          ) : null}
          {browse.isPending && browse.data === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              {gt("Reading directory…")}
            </p>
          ) : null}
          <ul className="max-h-48 overflow-y-auto">
            {browse.data?.entries.map((entry) => (
              <li key={entry.fullPath}>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setPath(ensureBrowseDirectoryPath(entry.fullPath))}
                >
                  {entry.name}
                </Button>
              </li>
            ))}
          </ul>
          <Button
            type="button"
            disabled={!browse.isSuccess}
            onClick={() => {
              if (!browse.data) return;
              onSelect(browse.data.parentPath);
              setPath(null);
            }}
          >
            {gt("Select this directory")}
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
