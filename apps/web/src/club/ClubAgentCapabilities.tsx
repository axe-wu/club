import type { ClubForwardSkillPayload } from "@t3tools/client-runtime/club-forward";
import {
  clubSkillPreferenceKey,
  isClubSkillNew,
  isClubSkillStarred,
  partitionClubSkills,
} from "@t3tools/client-runtime/club-skills";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  AuthSettingsWriteScope,
  type ClubAgent,
  type ClubSkillReadDetailResult,
  type EnvironmentId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { ChevronRightIcon, ForwardIcon, RefreshCwIcon, StarIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { useProviderWorkspaceSnapshotRefresh } from "../components/chat/useProviderWorkspaceSnapshotRefresh";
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
import { useEnvironmentSettings } from "../hooks/useSettings";
import { formatBytes } from "../lib/formatBytes";
import { cn } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { clubSkillsEnvironment, unwrapClubSkillCommandResult } from "../state/clubSkills";
import { useProjects, useServerConfigs } from "../state/entities";
import { useEnvironmentProviders } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { findClubAgentProject } from "./clubAgentWorkspace";
import { ClubForwardDialog } from "./ClubForwardDialog";
import { executeClubForward } from "./clubForwardExecutor";
import { formatClubHubError } from "./ClubGroupMemberPicker";
import { useClubHubState } from "./clubHubStore";

interface WebContextMenuState {
  readonly x: number;
  readonly y: number;
  readonly skill: ServerProviderSkill;
}

function currentTimestampMs(): number {
  return Date.now();
}

function currentTimestampIso(): string {
  return new Date().toISOString();
}

export function ClubAgentCapabilities({
  agent,
  environmentId,
}: {
  agent: ClubAgent;
  environmentId: EnvironmentId;
}) {
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const provider = providers.find((item) => item.instanceId === agent.modelSelection?.instanceId);
  const scratchWorkspaceRoot = useServerConfigs().get(environmentId)?.scratchWorkspaceRoot;
  const settings = useEnvironmentSettings(environmentId);
  const project = findClubAgentProject(
    useProjects(),
    environmentId,
    agent.defaultProjectId,
    scratchWorkspaceRoot,
  );
  const hubState = useClubHubState();
  const editable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: true });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const readSkillDetail = useAtomCommand(clubSkillsEnvironment.readSkillDetail);
  const packageSkill = useAtomCommand(clubSkillsEnvironment.packageSkill);
  const deliverSkillToAgent = useAtomCommand(clubSkillsEnvironment.deliverSkillToAgent);
  const gt = useGT();

  const [all, setAll] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs] = useState(() => Date.now());
  const [activeSkill, setActiveSkill] = useState<ServerProviderSkill | null>(null);
  const [detailState, setDetailState] = useState<{
    readonly path: string;
    readonly loading: boolean;
    readonly data: ClubSkillReadDetailResult | null;
    readonly error: string | null;
  } | null>(null);
  const [forwardPayload, setForwardPayload] = useState<ClubForwardSkillPayload | null>(null);
  const [webContextMenu, setWebContextMenu] = useState<WebContextMenuState | null>(null);

  const { scanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd: project?.workspaceRoot ?? null,
    instanceId: provider?.instanceId,
  });

  // Dismiss web fallback context menu on outside click or Escape.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers window dismiss listeners only while the context menu is open
  useEffect(() => {
    if (!webContextMenu) return;
    const close = () => setWebContextMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("contextmenu", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [webContextMenu]);

  const skills = provider
    ? resolveProviderSkillsForCwd(provider, project?.workspaceRoot ?? null).filter(
        (item) => item.enabled,
      )
    : [];
  const preferences = settings.clubSkillPreferences;
  const { starred, regular, system } = partitionClubSkills(skills, preferences);

  const reload = async () => {
    if (!provider) return;
    setRefreshing(true);
    await refresh({
      environmentId,
      input: {
        instanceId: provider.instanceId,
        ...(project ? { cwd: project.workspaceRoot } : {}),
        fresh: true,
      },
    });
    setRefreshing(false);
  };

  const markSkillSeen = (skill: ServerProviderSkill) => {
    if (!editable || !isClubSkillNew(skill, preferences, currentTimestampMs())) return;
    const key = clubSkillPreferenceKey(skill);
    void updateSettings({
      environmentId,
      input: {
        patch: {
          clubSkillPreferences: {
            [key]: { seenAt: currentTimestampIso() },
          },
        },
      },
    }).catch(() => undefined);
  };

  const toggleSkillStar = (skill: ServerProviderSkill) => {
    if (!editable) return;
    const key = clubSkillPreferenceKey(skill);
    const nextStarred = !isClubSkillStarred(skill, preferences);
    void updateSettings({
      environmentId,
      input: {
        patch: {
          clubSkillPreferences: {
            [key]: { starred: nextStarred },
          },
        },
      },
    }).catch((reason) => {
      toastManager.add({
        type: "error",
        title: formatClubHubError(reason, gt("Couldn't update starred Skills")),
      });
    });
  };

  const openSkillDetail = (skill: ServerProviderSkill) => {
    markSkillSeen(skill);
    setActiveSkill(skill);
    if (!editable) {
      setDetailState(null);
      return;
    }
    setDetailState({ path: skill.path, loading: true, data: null, error: null });
    void readSkillDetail({ environmentId, input: { path: skill.path } })
      .then((result) => unwrapClubSkillCommandResult(result))
      .then(
        (data) => {
          setDetailState((current) =>
            current?.path === skill.path
              ? { path: skill.path, loading: false, data, error: null }
              : current,
          );
        },
        (reason: unknown) => {
          setDetailState((current) =>
            current?.path === skill.path
              ? {
                  path: skill.path,
                  loading: false,
                  data: null,
                  error: formatClubHubError(reason, gt("Couldn't read Skill details")),
                }
              : current,
          );
        },
      );
  };

  const openForwardSkill = (skill: ServerProviderSkill) => {
    if (!editable) return;
    markSkillSeen(skill);
    setForwardPayload({
      kind: "skill",
      environmentId,
      skillName: skill.name,
      ...(skill.displayName ? { displayName: skill.displayName } : {}),
      ...(skill.description ? { description: skill.description } : {}),
      skillPath: skill.path,
      ...(skill.scope ? { scope: skill.scope } : {}),
      ...(agent.name ? { sourceAgentName: agent.name } : {}),
    });
  };

  const openSkillContextMenu = (
    skill: ServerProviderSkill,
    position: { readonly x: number; readonly y: number },
  ) => {
    if (!editable) return;
    const api = readLocalApi();
    if (!api) {
      setWebContextMenu({ x: position.x, y: position.y, skill });
      return;
    }
    const isStarred = isClubSkillStarred(skill, preferences);
    void (async () => {
      const items = [
        { id: "view", label: gt("View details") },
        {
          id: "star",
          label: isStarred ? gt("Remove from Starred") : gt("Add to Starred"),
        },
        { id: "forward", label: gt("Forward"), separatorBefore: true },
      ];
      const selected = await settlePromise(() => api.contextMenu.show(items, position));
      if (selected._tag === "Failure" || selected.value === null) return;
      if (selected.value === "view") openSkillDetail(skill);
      else if (selected.value === "star") toggleSkillStar(skill);
      else if (selected.value === "forward") openForwardSkill(skill);
    })();
  };

  const renderSkillCard = (skill: ServerProviderSkill) => {
    const isStarred = isClubSkillStarred(skill, preferences);
    const isNew = isClubSkillNew(skill, preferences, nowMs);
    const title = skill.displayName ?? skill.name;
    return (
      <div
        key={skill.path}
        role="button"
        tabIndex={0}
        data-club-skill-card={skill.name}
        data-club-skill-starred={isStarred ? "true" : undefined}
        onClick={() => openSkillDetail(skill)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openSkillDetail(skill);
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openSkillContextMenu(skill, { x: event.clientX, y: event.clientY });
        }}
        className="club-skill-row group relative cursor-pointer text-left transition-colors hover:bg-secondary/80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 truncate text-sm font-medium text-foreground">{title}</div>
          <div className="flex shrink-0 items-center gap-1.5">
            {isNew ? (
              <span
                data-club-skill-new=""
                className="text-3xs leading-none font-semibold tracking-wider text-primary select-none"
              >
                NEW
              </span>
            ) : null}
            {editable ? (
              <button
                type="button"
                aria-label={isStarred ? gt("Remove from Starred") : gt("Add to Starred")}
                aria-pressed={isStarred}
                data-club-skill-star-toggle=""
                onClick={(event) => {
                  event.stopPropagation();
                  toggleSkillStar(skill);
                }}
                className={cn(
                  "grid size-5 place-items-center rounded text-muted-foreground transition-opacity hover:text-foreground",
                  isStarred
                    ? "text-warning-foreground opacity-100 hover:text-warning-foreground"
                    : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100",
                )}
              >
                <StarIcon className={cn("size-3.5", isStarred && "fill-current")} />
              </button>
            ) : null}
          </div>
        </div>
        {skill.description ? (
          <p className="mt-1.5 line-clamp-2 text-xs text-muted-foreground">{skill.description}</p>
        ) : null}
      </div>
    );
  };

  const activeStarred = activeSkill ? isClubSkillStarred(activeSkill, preferences) : false;

  return (
    <section className="p-5" data-club-profile-capabilities="">
      <div className="mb-3 flex items-center justify-between">
        <span className="text-sm font-medium">
          <T>Capabilities</T>
        </span>
        <span className="ml-auto mr-2 text-xs text-muted-foreground tabular-nums">
          {starred.length + regular.length}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt("Refresh capabilities")}
          disabled={!provider || refreshing}
          onClick={() => void reload()}
        >
          <RefreshCwIcon className="size-4" />
        </Button>
      </div>

      {starred.length > 0 ? (
        <div className="mb-4" data-club-skill-starred-section="">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <StarIcon
              className="size-3.5 fill-warning-foreground text-warning-foreground"
              aria-hidden="true"
            />
            <span>{gt("Starred")}</span>
            <span className="tabular-nums">{starred.length}</span>
          </div>
          <div className="club-skill-grid">{starred.map(renderSkillCard)}</div>
        </div>
      ) : null}

      {regular.length > 0 ? (
        <div className="club-skill-grid">
          {(all ? regular : regular.slice(0, 6)).map(renderSkillCard)}
        </div>
      ) : null}

      {!skills.length ? (
        <p className="py-4 text-sm text-muted-foreground">
          {scanning ? gt("Reading…") : (provider?.message ?? gt("No skills yet"))}
        </p>
      ) : null}

      {regular.length > 6 ? (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll(!all)}>
          {all ? gt("Show less") : gt("All capabilities ({count})", { count: regular.length })}
        </Button>
      ) : null}

      {system.length ? (
        <details className="group mt-3">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon
              className="size-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90"
              aria-hidden="true"
            />
            <span className="tabular-nums">
              {gt("System skills · {count}", { count: system.length })}
            </span>
          </summary>
          <div className="club-skill-grid mt-2">{system.map(renderSkillCard)}</div>
        </details>
      ) : null}

      {/* Web browser right-click context menu fallback */}
      {webContextMenu ? (
        <div
          role="menu"
          data-club-skill-context-menu=""
          style={{
            position: "fixed",
            left: Math.min(webContextMenu.x, window.innerWidth - 188),
            top: Math.min(webContextMenu.y, window.innerHeight - 140),
          }}
          className="z-50 min-w-44 rounded-lg border border-border bg-popover p-1 text-sm shadow-lg"
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground hover:bg-muted"
            onClick={() => {
              const target = webContextMenu.skill;
              setWebContextMenu(null);
              openSkillDetail(target);
            }}
          >
            {gt("View details")}
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground hover:bg-muted"
            onClick={() => {
              const target = webContextMenu.skill;
              setWebContextMenu(null);
              toggleSkillStar(target);
            }}
          >
            {isClubSkillStarred(webContextMenu.skill, preferences)
              ? gt("Remove from Starred")
              : gt("Add to Starred")}
          </button>
          <div className="my-1 h-px bg-border/70" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground hover:bg-muted"
            onClick={() => {
              const target = webContextMenu.skill;
              setWebContextMenu(null);
              openForwardSkill(target);
            }}
          >
            <ForwardIcon className="size-3.5 text-muted-foreground" />
            {gt("Forward")}
          </button>
        </div>
      ) : null}

      {/* Skill detail dialog */}
      <Dialog
        open={activeSkill !== null}
        onOpenChange={(open) => {
          if (!open) setActiveSkill(null);
        }}
      >
        <DialogPopup className="max-w-lg" data-club-skill-detail-dialog="">
          <DialogHeader>
            <DialogTitle>{activeSkill?.displayName ?? activeSkill?.name ?? ""}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="min-h-80 max-h-[60vh] overflow-y-auto">
            <div className="space-y-3">
              {activeSkill?.description ? (
                <p className="text-sm text-muted-foreground">{activeSkill.description}</p>
              ) : null}
              {detailState?.loading ? (
                <p className="text-xs text-muted-foreground">{gt("Loading Skill content…")}</p>
              ) : detailState?.error ? (
                <p className="text-xs text-muted-foreground">{detailState.error}</p>
              ) : detailState?.data ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>{gt("{count} files", { count: detailState.data.files.length })}</span>
                    <span>·</span>
                    <span>{formatBytes(detailState.data.totalSizeBytes)}</span>
                  </div>
                  <div className="rounded-lg border border-border/70 bg-muted/30 p-3 text-xs">
                    <ChatMarkdown text={detailState.data.markdown} cwd={undefined} />
                  </div>
                </>
              ) : null}
            </div>
          </DialogPanel>
          {editable && activeSkill ? (
            <DialogFooter className="flex items-center justify-between">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => toggleSkillStar(activeSkill)}
              >
                <StarIcon
                  className={cn(
                    "size-3.5",
                    activeStarred && "fill-warning-foreground text-warning-foreground",
                  )}
                />
                {activeStarred ? gt("Remove from Starred") : gt("Add to Starred")}
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    const target = activeSkill;
                    setActiveSkill(null);
                    openForwardSkill(target);
                  }}
                >
                  <ForwardIcon className="size-3.5" />
                  {gt("Forward")}
                </Button>
              </div>
            </DialogFooter>
          ) : null}
        </DialogPopup>
      </Dialog>

      {/* Unified Forward dialog */}
      <ClubForwardDialog
        open={forwardPayload !== null}
        onOpenChange={(open) => {
          if (!open) setForwardPayload(null);
        }}
        payload={forwardPayload}
        onSend={async ({ targets, note, payload }) => {
          const result = await executeClubForward({
            payload,
            targets,
            note,
            sourceUserName: hubState.account,
            packageSkill: async (args) => unwrapClubSkillCommandResult(await packageSkill(args)),
            deliverSkillToAgent: async (args) =>
              unwrapClubSkillCommandResult(await deliverSkillToAgent(args)),
          });
          if (result.succeeded.length > 0 && result.failed.length === 0) {
            toastManager.add({
              type: "success",
              title: gt("Forwarded Skill to {count} recipient(s)", {
                count: result.succeeded.length,
              }),
            });
          }
          return result;
        }}
      />
    </section>
  );
}
