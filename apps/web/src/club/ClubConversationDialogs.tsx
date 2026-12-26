import {
  clubMemberDirectoryScope,
  collectRecentMembers,
  DIRECTORY_PAGE_SIZE,
  searchClubMemberDirectory,
  withoutRecentMembers,
  type ClubGroupCandidate,
} from "@t3tools/client-runtime/club-member-directory";
import { clubNameMatcher } from "@t3tools/client-runtime/club-hub-mentions";
import * as Cause from "effect/Cause";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  ThreadId,
  type ClubAgent,
  type DesktopClubAuthSession,
  type HubLocalRoomSummary,
  type HubRoom,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  ChevronRightIcon,
  GlobeIcon,
  LaptopIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { T, msg, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";

import { settingsScopeEnvironmentLabel } from "../components/settings/settingsScopeAxis";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useComposerDraftStore } from "../composerDraftStore";
import { m, type MessageResolver } from "../i18n/messages";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { ClubAvatar } from "./ClubAvatar";
import { defaultClubAgentAvatar } from "./ClubAgentAvatar";
import { readPrimaryEnvironmentTarget } from "../environments/primary/target";
import { useScratchProject } from "../hooks/useScratchProject";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { cn, randomUUID } from "../lib/utils";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  useProjects,
  useQuietThreadShell,
  useServerConfigs,
  waitForThreadShell,
} from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironment,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useDebouncedValue } from "../state/queries";
import { serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  buildDefaultLocalGroupName,
  buildLocalGroupClub,
  createLocalClubGroupThreadId,
} from "./clubLocalGroup.logic";
import { ClubPublicRoomResults } from "./ClubPublicRoomResults";
import { useClubZoomMode } from "./clubZoomMode";
import { ClubGroupMemberPicker, MemberKindIcon, formatClubHubError } from "./ClubGroupMemberPicker";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import {
  createClubHubRoom,
  searchClubHubUsers,
  useClubHubHasSession,
  useClubHubOffline,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubStore";
import { refreshWebClubComputers, useWebClubComputerSyncState } from "./webClubComputers";
import { getClubAuthBridge } from "./webClubAuth";

export function ClubAddAgentDialog({
  environmentId: fixedEnvironmentId,
  onClose,
}: {
  /** Opened from one machine's settings, so the Agent can only be created there. */
  environmentId?: EnvironmentId;
  onClose: () => void;
}) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const routeEnvironmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const writableIds = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const computerSync = useWebClubComputerSyncState();
  const sourceThread = useQuietThreadShell(useThreadRouteRef());
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();
  const draftId = useParams({ strict: false, select: (params) => params.draftId });
  const sourceDraft = useComposerDraftStore((state) =>
    draftId ? state.draftThreadsByThreadKey[draftId] : undefined,
  );
  const contextEnvironmentId =
    fixedEnvironmentId ??
    (routeEnvironmentId
      ? EnvironmentId.make(routeEnvironmentId)
      : (sourceDraft?.environmentId ?? primaryEnvironmentId));
  const contextEnvironment = useEnvironment(contextEnvironmentId);
  const primaryLocalId =
    typeof window !== "undefined" && readPrimaryEnvironmentTarget()?.source === "desktop-managed"
      ? primaryEnvironmentId
      : null;
  const contextIsLocal =
    contextEnvironment !== null && isDesktopLocalConnectionTarget(contextEnvironment.entry.target);
  const localId = contextIsLocal ? contextEnvironmentId : primaryLocalId;
  const connectedSet = new Set(connectedIds);
  const targets = environments
    .filter(
      (entry) =>
        (fixedEnvironmentId === undefined || entry.environmentId === fixedEnvironmentId) &&
        entry.entry.enabled &&
        connectedSet.has(entry.environmentId) &&
        writableIds.has(entry.environmentId),
    )
    .toSorted((a, b) => {
      if (a.environmentId === localId) return -1;
      if (b.environmentId === localId) return 1;
      if (a.environmentId === contextEnvironmentId) return -1;
      if (b.environmentId === contextEnvironmentId) return 1;
      return a.label.localeCompare(b.label);
    });
  const hasConnectingEnvironment = environments.some(
    (entry) =>
      entry.entry.enabled &&
      (entry.connection.phase === "connecting" || entry.connection.phase === "reconnecting"),
  );
  const hasLowScopeConnectedEnvironment = environments.some(
    (entry) =>
      entry.entry.enabled &&
      connectedSet.has(entry.environmentId) &&
      !writableIds.has(entry.environmentId),
  );
  const navigate = useNavigate();
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [id] = useState(randomUUID);
  const [avatarUrl, setAvatarUrl] = useState(() => defaultClubAgentAvatar(id));
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const autoSyncedOnOpenRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 浏览器打开新建 Agent 弹窗且尚无可用电脑时触发一次名下在线电脑发现。
  useEffect(() => {
    if (
      autoSyncedOnOpenRef.current ||
      localId !== null ||
      targets.length > 0 ||
      !computerSync.enabled
    ) {
      return;
    }
    autoSyncedOnOpenRef.current = true;
    void refreshWebClubComputers();
  }, [computerSync.enabled, localId, targets.length]);

  const create = async (environmentId: EnvironmentId) => {
    setCreateError(null);
    const result = await update({
      environmentId,
      input: { patch: { clubAgentCreate: { id, avatarUrl } } },
    });
    if (result._tag !== "Success") {
      setCreateError(
        m(msg("Couldn't create the Agent. Make sure the target machine is online and try again.")),
      );
      return;
    }
    layout?.closeGroup();
    layout?.setNavigationMode("messages");
    layout?.setTaskMaximized(false);
    const context = sourceThread ?? sourceDraft;
    const contextProject =
      context?.environmentId === environmentId
        ? allProjects.find(
            (project) =>
              project.environmentId === environmentId && project.id === context.projectId,
          )
        : undefined;
    const contextIsScratch =
      contextProject !== undefined &&
      isScratchProject(
        contextProject,
        serverConfigs.get(environmentId)?.scratchWorkspaceRoot ?? null,
      );
    await navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: ThreadId.make(id) },
      state:
        context?.environmentId === environmentId && !contextIsScratch
          ? {
              clubAgentWorkspaceSource: {
                agentId: id,
                environmentId,
                projectId: context.projectId,
                ...(sourceThread ? { threadId: sourceThread.id } : {}),
              },
            }
          : {},
    });
    onClose();
  };
  const onlineHubComputerCount = computerSync.computers.filter(
    (computer) => computer.status === "online",
  ).length;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup data-club-agent-dialog="" className="max-w-md">
        <div className="flex flex-col items-center gap-4 px-6 pt-9 pb-5">
          <div className="relative">
            <ClubAvatar avatarId={id} name="A" avatarUrl={avatarUrl} size={72} />
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt("Shuffle avatar")}
                    disabled={creating}
                    onClick={() => setAvatarUrl(defaultClubAgentAvatar(randomUUID()))}
                    className="club-agent-avatar-shuffle"
                  />
                }
              >
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipPopup side="right">{gt("Shuffle avatar")}</TooltipPopup>
            </Tooltip>
          </div>
          <DialogTitle>
            <T>New Agent</T>
          </DialogTitle>
        </div>
        <div className="grid gap-2 px-6 pb-6">
          {targets.length > 0 ? (
            targets.map((target) => {
              const { environmentId: targetId, label } = target;
              const local = targetId === localId;
              const Icon = local ? LaptopIcon : ServerIcon;
              const name =
                targets.length > 1 || localId === null
                  ? settingsScopeEnvironmentLabel(target, targets)
                  : local
                    ? gt("Local Agent")
                    : gt("Remote Agent");
              return (
                <button
                  key={targetId}
                  type="button"
                  className="club-agent-choice"
                  disabled={creating}
                  onClick={() => {
                    setCreating(true);
                    void create(targetId).finally(() => setCreating(false));
                  }}
                >
                  <span className="club-agent-choice-icon" aria-hidden="true">
                    <Icon className="size-5" />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-base font-semibold text-foreground wrap-anywhere">
                      {name}
                    </span>
                    {targets.length === 1 && (local || name !== label) ? (
                      <span className="truncate text-sm text-muted-foreground">
                        {local
                          ? gt("Runs on this machine")
                          : gt("Runs on “{machine}”", { machine: label })}
                      </span>
                    ) : null}
                  </span>
                  <ChevronRightIcon className="club-agent-choice-arrow size-4" aria-hidden="true" />
                </button>
              );
            })
          ) : (
            <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-muted/25 px-4 py-4 text-sm">
              <div className="font-medium text-foreground">
                {computerSync.syncing || hasConnectingEnvironment
                  ? gt("Connecting to your machines…")
                  : hasLowScopeConnectedEnvironment
                    ? gt("The connected machine lacks permission to create Agents")
                    : gt("No machines available")}
              </div>
              {computerSync.syncing ||
              hasConnectingEnvironment ||
              computerSync.error ||
              hasLowScopeConnectedEnvironment ||
              onlineHubComputerCount > 0 ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {computerSync.syncing || hasConnectingEnvironment
                    ? gt("Finding and connecting your online desktop machines through the Hub.")
                    : computerSync.error
                      ? computerSync.error
                      : hasLowScopeConnectedEnvironment
                        ? gt(
                            "Click Refresh to link the machine through Club again and get write access.",
                          )
                        : gt(
                            "{count, plural, one {Found {count} online machine that isn't paired yet. Click Refresh to try again.} other {Found {count} online machines that aren't paired yet. Click Refresh to try again.}}",
                            { count: onlineHubComputerCount },
                          )}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {computerSync.enabled ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={computerSync.syncing}
                    onClick={() => void refreshWebClubComputers({ force: true })}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                    {computerSync.syncing
                      ? gt("Refreshing…", { $context: "refreshing machines" })
                      : gt("Refresh machines")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    onClose();
                    void navigate({ to: "/settings/connections" });
                  }}
                >
                  <T>Connect machine</T>
                </Button>
              </div>
            </div>
          )}
          {createError ? <p className="text-xs text-destructive">{createError}</p> : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  let result = "";
  for (const char of value) {
    if (result.length + char.length > maxUnits) break;
    result += char;
  }
  return result.trim();
}

function useSelfDisplayName(
  currentUserId: string | null,
  rooms: readonly HubLocalRoomSummary[],
): string {
  const [authName, setAuthName] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 读取当前登录账号姓名，用于私有群留空时拼接默认群名。
  useEffect(() => {
    const bridge = getClubAuthBridge();
    if (!bridge || typeof bridge.getClubAuthSession !== "function") return;
    let active = true;
    const apply = (session: DesktopClubAuthSession) => {
      if (!active) return;
      setAuthName(session.status === "authenticated" ? (session.user.name?.trim() ?? null) : null);
    };
    void bridge
      .getClubAuthSession()
      .then(apply)
      .catch(() => undefined);
    const unsubscribe =
      typeof bridge.onClubAuthChanged === "function" ? bridge.onClubAuthChanged(apply) : undefined;
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  if (currentUserId) {
    for (const room of rooms) {
      const self = room.members.find(
        (member) =>
          member.actorKind === "user" && member.actorId === currentUserId && member.name?.trim(),
      );
      if (self?.name?.trim()) return self.name.trim();
    }
  }
  return authName || "";
}

function buildDefaultGroupName(
  members: readonly ClubGroupCandidate[],
  selfName: string,
  resolve: MessageResolver = m,
): string {
  const memberNames = members.map((member) => member.name.trim()).filter(Boolean);
  if (memberNames.length === 0) return "";
  const allNames = [
    selfName.trim() || resolve(msg("Me", { $context: "the current user" })),
    ...memberNames,
  ];
  const separator = resolve(msg(", ", { $context: "separator between member names" }));
  const summary =
    allNames.length > 3
      ? resolve(
          msg("{names} and others ({count} people)", {
            names: allNames.slice(0, 3).join(separator),
            count: allNames.length,
          }),
        )
      : allNames.join(separator);
  return truncateUtf16Safe(summary, 128);
}

function hubUnavailableReason(
  status: string,
  error: string | undefined,
  resolve: MessageResolver = m,
): string {
  if (error) return formatClubHubError(error, resolve(msg("Messaging service not connected")));
  return status === "connecting"
    ? resolve(msg("Connecting to the messaging service…"))
    : resolve(msg("Messaging service not connected. Sign in or wait for it to reconnect."));
}

function DirectMessagePanel({ onOpen }: { onOpen: (room: HubRoom) => void }) {
  const gt = useGT();
  const hubState = useClubHubState();
  const rooms = useClubHubRooms();
  const [q, setQuery] = useState("");
  const debounced = useDebouncedValue(q.trim(), 180);
  const accountScope = clubMemberDirectoryScope(hubState.url, hubState.userId);
  const requestKey = accountScope ? `${accountScope}:${debounced}` : "";
  const [directory, setDirectory] = useState<{
    readonly key: string;
    readonly accountScope: string;
    readonly items: readonly ClubGroupCandidate[];
    readonly hasMore: boolean;
    readonly error: string;
  }>({ key: "", accountScope: "", items: [], hasMore: false, error: "" });
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 搜索可发起 1:1 私聊的成员。
  useEffect(() => {
    if (!requestKey || !accountScope) return;
    let cancelled = false;
    void searchClubMemberDirectory(searchClubHubUsers, debounced, hubState.userId)
      .then(({ items, hasMore }) => {
        if (!cancelled) {
          setDirectory({ key: requestKey, accountScope, items, hasMore, error: "" });
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setDirectory({
            key: requestKey,
            accountScope,
            items: [],
            hasMore: false,
            error: formatClubHubError(reason, m(msg("Couldn't search members"))),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [requestKey, accountScope, debounced, hubState.userId]);

  const sameAccount = accountScope !== "" && directory.accountScope === accountScope;
  const searching = requestKey !== "" && directory.key !== requestKey;
  const hasLoaded = sameAccount && directory.key !== "";
  const fetchedUsers = sameAccount ? directory.items : [];
  const hasMore = searching ? false : directory.hasMore;
  const error = actionError || (searching ? "" : directory.error);

  const recentPeople =
    !debounced && hasLoaded ? collectRecentMembers(rooms, hubState.userId, fetchedUsers) : [];
  const otherUsers = withoutRecentMembers(fetchedUsers, recentPeople);
  const allUsers = recentPeople.length > 0 ? [...recentPeople, ...otherUsers] : fetchedUsers;

  const startDm = async (peerUserId: string) => {
    setPendingId(peerUserId);
    setActionError("");
    try {
      onOpen(await createClubHubRoom({ kind: "dm_human", peerUserId }));
    } catch (reason) {
      setActionError(formatClubHubError(reason, m(msg("Couldn't start the direct message"))));
    }
    setPendingId(null);
  };

  const renderUserRow = (user: ClubGroupCandidate) => (
    <div
      key={user.id}
      className="flex h-8 min-w-0 items-center gap-2 rounded-sm px-2 hover:bg-muted"
    >
      <ClubAvatar avatarId={user.id} name={user.name} avatarUrl={user.avatarUrl} size={24} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="max-w-1/2 shrink-0 truncate text-sm">{user.name}</span>
        <MemberKindIcon kind={user.kind} />
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
          {user.identifier}
        </span>
      </span>
      <Button
        size="xs"
        variant="ghost"
        disabled={searching || pendingId !== null}
        onClick={() => void startDm(user.id)}
      >
        {gt("Message", { $context: "button, starts a direct message" })}
      </Button>
    </div>
  );

  return (
    <DialogPanel>
      <Input
        type="search"
        autoFocus
        placeholder={gt("Search members by name, account, or ID")}
        aria-label={gt("Search members")}
        value={q}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      <div
        className={cn(
          "h-72 space-y-0.5 overflow-y-auto rounded-lg bg-muted/50 p-1 transition-opacity",
          searching && allUsers.length > 0 && "opacity-60",
        )}
      >
        {recentPeople.length > 0 ? (
          <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
            <T>Recent contacts</T>
          </p>
        ) : null}
        {recentPeople.map(renderUserRow)}
        {recentPeople.length > 0 && otherUsers.length > 0 ? (
          <p className="px-2 pt-1.5 pb-0.5 text-xs font-medium text-muted-foreground">
            <T>All members</T>
          </p>
        ) : null}
        {otherUsers.map(renderUserRow)}
        {hasMore ? (
          <p className="px-2 py-1 text-center text-xs text-muted-foreground">
            {debounced
              ? gt("More than {count} members match. Keep typing to narrow it down.", {
                  count: DIRECTORY_PAGE_SIZE,
                })
              : gt("Showing only the first {count} members. Type a keyword to find someone.", {
                  count: DIRECTORY_PAGE_SIZE,
                })}
          </p>
        ) : null}
        {allUsers.length === 0 ? (
          searching ? (
            <p role="status" className="px-2 py-2 text-sm text-muted-foreground">
              <T>Searching</T>
            </p>
          ) : (
            <p className="px-2 py-2 text-sm text-muted-foreground">
              <T>No matching members</T>
            </p>
          )
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </DialogPanel>
  );
}

interface LocalGroupAgentOption {
  readonly id: string;
  readonly agent: ClubAgent;
  readonly ready: boolean;
}

function useLocalGroupCreator() {
  const gt = useGT();
  const navigate = useNavigate();
  const layout = useClubWorkspaceLayout();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const operableIds = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const serverConfigs = useServerConfigs();
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const { openScratchProject } = useScratchProject();

  const connectedSet = new Set(connectedIds);
  const primaryLocalId =
    typeof window !== "undefined" && readPrimaryEnvironmentTarget()?.source === "desktop-managed"
      ? primaryEnvironmentId
      : null;

  const targetEnvironmentId =
    (primaryLocalId && connectedSet.has(primaryLocalId) && operableIds.has(primaryLocalId)
      ? primaryLocalId
      : null) ??
    (primaryEnvironmentId &&
    connectedSet.has(primaryEnvironmentId) &&
    operableIds.has(primaryEnvironmentId)
      ? primaryEnvironmentId
      : null) ??
    environments.find(
      (entry) =>
        entry.entry.enabled &&
        connectedSet.has(entry.environmentId) &&
        operableIds.has(entry.environmentId),
    )?.environmentId ??
    null;

  const clubAgents = targetEnvironmentId
    ? (serverConfigs.get(targetEnvironmentId)?.settings.clubAgents ?? {})
    : {};
  const agents: LocalGroupAgentOption[] = Object.entries(clubAgents)
    .map(([id, agent]) => ({
      id,
      agent,
      ready: agent.modelSelection != null,
    }))
    .toSorted(
      (a, b) =>
        Number(b.ready) - Number(a.ready) || a.agent.name.localeCompare(b.agent.name, "zh-CN"),
    );
  const readyAgentIds = new Set(agents.filter((item) => item.ready).map((item) => item.id));

  const createLocalGroup = async (input: {
    readonly selectedAgentIds: ReadonlyArray<string>;
    readonly title: string;
  }): Promise<
    | { readonly ok: true; readonly threadRef: ScopedThreadRef }
    | { readonly ok: false; readonly error: string }
  > => {
    if (!targetEnvironmentId) {
      return { ok: false, error: gt("No available local environment to create a group") };
    }
    const club = buildLocalGroupClub(input.selectedAgentIds);
    if (!club) {
      return { ok: false, error: gt("Select at least one Agent") };
    }
    const primaryAgent = clubAgents[club.agentId];
    if (!primaryAgent?.modelSelection) {
      return {
        ok: false,
        error: gt("Configure a runtime model for the lead Agent before creating a group"),
      };
    }
    let projectId: ProjectId | null = primaryAgent.defaultProjectId;
    if (projectId === null) {
      const scratchProject = await openScratchProject(
        targetEnvironmentId,
        gt("No available workspace project for this Agent"),
      );
      if (!scratchProject) {
        return { ok: false, error: gt("No available workspace project for this Agent") };
      }
      projectId = scratchProject.id;
    }
    const threadId = createLocalClubGroupThreadId(randomUUID());
    const result = await createThread({
      environmentId: targetEnvironmentId,
      input: {
        threadId,
        projectId,
        title: input.title,
        modelSelection: primaryAgent.modelSelection,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        club,
      },
    });
    if (result._tag !== "Success") {
      return {
        ok: false,
        error: formatClubHubError(Cause.squash(result.cause), m(msg("Couldn't create the group"))),
      };
    }
    const threadRef = scopeThreadRef(targetEnvironmentId, threadId);
    await waitForThreadShell(threadRef);
    layout?.closeGroup();
    layout?.clearSelectedTask();
    layout?.setNavigationMode("messages");
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
    return { ok: true, threadRef };
  };

  return {
    targetEnvironmentId,
    agents,
    readyAgentIds,
    createLocalGroup,
  };
}

function CreateLocalGroupForm({
  onCreated,
  onOpenHubRoom,
}: {
  onCreated: () => void;
  onOpenHubRoom?: (room: HubRoom) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { agents, createLocalGroup } = useLocalGroupCreator();
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const requestIdRef = useRef<{ readonly payloadKey: string; readonly id: string } | null>(null);

  const selectedSet = new Set(selectedIds);
  const normalizedQuery = query.normalize("NFKC").trim().toLowerCase();
  const matchesName = clubNameMatcher(normalizedQuery);
  const filtered = normalizedQuery
    ? agents.filter((entry) => matchesName(entry.agent.name))
    : agents;
  const agentById = new Map(agents.map((entry) => [entry.id, entry] as const));
  const selectedAgents = selectedIds.flatMap((id) => {
    const entry = agentById.get(id);
    return entry ? [entry] : [];
  });
  const trimmedName = name.trim();
  const autoName = buildDefaultLocalGroupName(
    selectedAgents.map((entry) => entry.agent.name),
    messages,
  );
  const effectiveName = trimmedName || autoName;
  const canSubmit = selectedAgents.length > 0 && effectiveName.length > 0 && !pending;

  const toggleAgent = (id: string, checked: boolean) => {
    if (checked) {
      if (!selectedSet.has(id)) setSelectedIds((current) => [...current, id]);
    } else {
      setSelectedIds((current) => current.filter((item) => item !== id));
    }
  };

  const footerHint =
    selectedAgents.length === 0
      ? null
      : trimmedName
        ? gt("Private group · {name}", { name: trimmedName })
        : gt("Will be named: {name}", { name: autoName });

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError("");
    if (onOpenHubRoom) {
      try {
        const members = selectedAgents
          .map((entry) => ({ actorKind: "agent" as const, actorId: entry.id }))
          .toSorted((a, b) => a.actorId.localeCompare(b.actorId));
        const payloadKey = JSON.stringify({
          name: effectiveName,
          visibility: "private",
          members,
        });
        if (requestIdRef.current?.payloadKey !== payloadKey) {
          requestIdRef.current = { payloadKey, id: randomUUID() };
        }
        const room = await createClubHubRoom({
          kind: "group",
          name: effectiveName,
          visibility: "private",
          ...(members.length > 0 ? { members } : {}),
          requestId: requestIdRef.current.id,
        });
        setPending(false);
        onOpenHubRoom(room);
        return;
      } catch (reason) {
        setError(formatClubHubError(reason, m(msg("Couldn't create the group"))));
        setPending(false);
        return;
      }
    }
    const result = await createLocalGroup({
      selectedAgentIds: selectedAgents.map((entry) => entry.id),
      title: effectiveName,
    });
    setPending(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onCreated();
  };

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogPanel>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-input bg-background px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            {selectedAgents.map((entry, index) => (
              <span
                key={entry.id}
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-xs text-foreground"
              >
                <ClubAvatar
                  avatarId={entry.id}
                  name={entry.agent.name}
                  avatarUrl={entry.agent.avatarUrl}
                  size={16}
                />
                <span className="truncate">{entry.agent.name}</span>
                {index === 0 ? (
                  <span className="text-2xs text-muted-foreground">{gt("Lead")}</span>
                ) : null}
                <button
                  type="button"
                  aria-label={gt("Remove {name}", { name: entry.agent.name })}
                  onClick={() => toggleAgent(entry.id, false)}
                  className="cursor-pointer rounded-xs text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={
                selectedAgents.length > 0 ? gt("Keep selecting Agents") : gt("Search your Agents")
              }
              aria-label={gt("Search your Agents")}
              className="min-w-28 flex-1 bg-transparent py-0.5 text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>

          <div
            data-club-local-group-picker=""
            className="max-h-56 overflow-y-auto rounded-lg border border-border/70 p-1"
          >
            {filtered.length > 0 ? (
              filtered.map((entry) => {
                const checked = selectedSet.has(entry.id);
                const isLead = selectedIds[0] === entry.id;
                return (
                  <label
                    key={entry.id}
                    className={cn(
                      "flex h-9 min-w-0 items-center gap-2 rounded-sm px-2 text-sm",
                      entry.ready
                        ? "cursor-pointer hover:bg-muted focus-within:bg-muted"
                        : "cursor-not-allowed opacity-55",
                    )}
                  >
                    <ClubAvatar
                      avatarId={entry.id}
                      name={entry.agent.name}
                      avatarUrl={entry.agent.avatarUrl}
                      size={24}
                    />
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">
                        {entry.agent.name}
                      </span>
                      {isLead ? (
                        <Badge variant="outline" size="sm">
                          {gt("Lead")}
                        </Badge>
                      ) : null}
                      {!entry.ready ? (
                        <span className="truncate text-xs text-muted-foreground">
                          {gt("Model not configured")}
                        </span>
                      ) : null}
                    </span>
                    <Checkbox
                      checked={checked}
                      disabled={!entry.ready}
                      onCheckedChange={(value) => toggleAgent(entry.id, value === true)}
                    />
                  </label>
                );
              })
            ) : (
              <p className="px-2 py-3 text-center text-sm text-muted-foreground">
                {agents.length === 0
                  ? gt("Add an Agent first to start a group")
                  : gt("No matching Agents")}
              </p>
            )}
          </div>
        </div>

        <section
          className="space-y-2.5 border-t border-border/70 pt-3.5"
          aria-label={gt("Group settings")}
        >
          <h3 className="text-sm font-semibold text-foreground">
            <T>Group settings</T>
          </h3>
          <Input
            id="club-local-group-name"
            aria-label={gt("Group name")}
            autoCapitalize="off"
            autoCorrect="off"
            maxLength={128}
            placeholder={gt("Group name (optional)")}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </section>

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter variant="bare" className="items-center sm:justify-between">
        <span className="min-w-0 truncate text-xs text-muted-foreground">{footerHint}</span>
        <Button type="submit" disabled={!canSubmit}>
          <T>Create group</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

function CreateChannelForm({ onOpen }: { onOpen: (room: HubRoom) => void }) {
  const gt = useGT();
  const messages = useMessages();
  const hubState = useClubHubState();
  const rooms = useClubHubRooms();
  const selfName = useSelfDisplayName(hubState.userId, rooms);
  const [visibility, setVisibility] = useState<"private" | "public">("private");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [purposeExpanded, setPurposeExpanded] = useState(false);
  const [selectedMembers, setSelectedMembers] = useState<ClubGroupCandidate[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const requestIdRef = useRef<{ readonly payloadKey: string; readonly id: string } | null>(null);

  const isPublic = visibility === "public";
  const trimmedDescription = description.trim();
  const hasDescription = trimmedDescription.length > 0;
  const showPurpose = isPublic || purposeExpanded || hasDescription;
  const trimmedName = name.trim();
  const autoName = buildDefaultGroupName(selectedMembers, selfName, messages);
  const effectiveName = isPublic ? trimmedName : trimmedName || autoName;
  const canSubmit = effectiveName.length > 0 && !pending;

  const footerHint = isPublic
    ? trimmedName
      ? gt("Public group · {name}", { name: trimmedName })
      : gt("Public groups need a name")
    : trimmedName
      ? gt("Private group · {name}", { name: trimmedName })
      : autoName
        ? gt("Will be named: {name}", { name: autoName })
        : null;

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!effectiveName || pending) return;
    setPending(true);
    setError("");
    try {
      const members = selectedMembers
        .map((member) => ({
          actorKind: member.kind === "agent" ? ("agent" as const) : ("user" as const),
          actorId: member.id,
        }))
        .toSorted(
          (a, b) => a.actorKind.localeCompare(b.actorKind) || a.actorId.localeCompare(b.actorId),
        );
      // 同一份提交参数重试沿用同一 requestId（丢回执时可恢复原群）；参数变化时生成新编号避免 409。
      const payloadKey = JSON.stringify({
        name: effectiveName,
        description: trimmedDescription,
        visibility,
        members,
      });
      if (requestIdRef.current?.payloadKey !== payloadKey) {
        requestIdRef.current = { payloadKey, id: randomUUID() };
      }
      const room = await createClubHubRoom({
        kind: "group",
        name: effectiveName,
        ...(trimmedDescription ? { description: trimmedDescription } : {}),
        visibility,
        ...(members.length > 0 ? { members } : {}),
        requestId: requestIdRef.current.id,
      });
      onOpen(room);
    } catch (reason) {
      setError(formatClubHubError(reason, m(msg("Couldn't create the group"))));
    }
    setPending(false);
  };

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogPanel>
        <ClubGroupMemberPicker autoFocus selected={selectedMembers} onChange={setSelectedMembers} />

        <section
          className="space-y-2.5 border-t border-border/70 pt-3.5"
          aria-label={gt("Group settings")}
        >
          <h3 className="text-sm font-semibold text-foreground">
            <T>Group settings</T>
          </h3>
          <Input
            id="club-channel-name"
            aria-label={gt("Group name")}
            autoCapitalize="off"
            autoCorrect="off"
            maxLength={128}
            required={isPublic}
            placeholder={isPublic ? gt("Group name (required)") : gt("Group name (optional)")}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />

          {showPurpose ? (
            <div className="space-y-1">
              <Textarea
                id="club-channel-description"
                aria-label={gt("Group purpose")}
                rows={2}
                className="min-h-0 resize-none"
                maxLength={500}
                placeholder={gt("Group purpose (optional)")}
                value={description}
                onChange={(event) => setDescription(event.currentTarget.value)}
              />
              {!isPublic && !hasDescription ? (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => setPurposeExpanded(false)}
                    className="cursor-pointer text-xs text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <T>Collapse</T>
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setPurposeExpanded(true)}
              className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <PlusIcon className="size-3.5" aria-hidden="true" />
              <span>
                <T>Add group purpose</T>
              </span>
            </button>
          )}

          <div
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('[role="switch"]')) return;
              setVisibility(isPublic ? "private" : "public");
            }}
            className="flex cursor-pointer items-center justify-between gap-3 rounded-lg bg-muted/60 px-2.5 py-2 transition-colors hover:bg-muted/85"
          >
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
                <GlobeIcon
                  className={cn(
                    "size-3.5 shrink-0",
                    isPublic ? "text-primary" : "text-muted-foreground",
                  )}
                  aria-hidden="true"
                />
                <span>{gt("Public group")}</span>
              </span>
              <span className="text-xs text-muted-foreground">
                {isPublic
                  ? gt("Anyone in the team can find and join.")
                  : gt("Invite-only. Hidden from public group search.")}
              </span>
            </span>
            <Switch
              checked={isPublic}
              aria-label={gt("Public group")}
              onCheckedChange={(checked) => setVisibility(checked ? "public" : "private")}
            />
          </div>
        </section>

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter variant="bare" className="items-center sm:justify-between">
        <span className="min-w-0 truncate text-xs text-muted-foreground">{footerHint}</span>
        <Button type="submit" disabled={!canSubmit}>
          <T>Create group</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

function JoinChannelPanel({ scope, onOpen }: { scope: string; onOpen: (room: HubRoom) => void }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const trimmed = query.trim();
  return (
    <DialogPanel>
      <Input
        type="search"
        autoFocus
        placeholder={gt("Search public groups")}
        aria-label={gt("Search public groups")}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      <div className="h-72 overflow-y-auto">
        <ClubPublicRoomResults key={trimmed} scope={scope} query={trimmed} onOpen={onOpen} />
      </div>
    </DialogPanel>
  );
}

export function ClubDirectMessageDialog({ onClose }: { onClose: () => void }) {
  const messages = useMessages();
  const layout = useClubWorkspaceLayout();
  const hubState = useClubHubState();
  const hubOffline = useClubHubOffline();
  const openRoom = (room: HubRoom) => {
    layout?.openGroup(room.id);
    onClose();
  };
  const ready = !hubOffline && hubState.userId !== null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>New direct message</T>
          </DialogTitle>
        </DialogHeader>
        {ready ? (
          <DirectMessagePanel
            key={clubMemberDirectoryScope(hubState.url, hubState.userId)}
            onOpen={openRoom}
          />
        ) : (
          <DialogPanel>
            <p role="status" className="text-sm text-muted-foreground">
              {hubUnavailableReason(hubState.status, hubState.error, messages)}
            </p>
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

export function ClubAddChannelDialog({ onClose }: { onClose: () => void }) {
  const gt = useGT();
  const [tab, setTab] = useState<"create" | "join">("create");
  const layout = useClubWorkspaceLayout();
  const zoomMode = useClubZoomMode();
  const hubState = useClubHubState();
  const hubOffline = useClubHubOffline();
  const openRoom = (room: HubRoom) => {
    layout?.openGroup(room.id);
    onClose();
  };
  const hasHubSession = useClubHubHasSession();
  const hubReady = !hubOffline && hubState.userId !== null;
  const showFullHubTabs = hubReady && !zoomMode.enabled;
  const directoryScope = clubMemberDirectoryScope(hubState.url, hubState.userId);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt("New group chat")}</DialogTitle>
          {showFullHubTabs ? (
            <ToggleGroup
              size="workspace"
              variant="workspace"
              className="self-start"
              value={[tab]}
              onValueChange={(values) => {
                if (values[0] === "create" || values[0] === "join") {
                  setTab(values[0]);
                }
              }}
              aria-label={gt("New group chat")}
            >
              <Toggle value="create">
                <T>New group</T>
              </Toggle>
              <Toggle value="join">
                <T>Join public group</T>
              </Toggle>
            </ToggleGroup>
          ) : null}
        </DialogHeader>
        {showFullHubTabs ? (
          tab === "create" ? (
            <CreateChannelForm key={directoryScope} onOpen={openRoom} />
          ) : (
            <JoinChannelPanel key={directoryScope} scope={directoryScope} onOpen={openRoom} />
          )
        ) : (
          <CreateLocalGroupForm
            onCreated={onClose}
            {...(hasHubSession ? { onOpenHubRoom: openRoom } : {})}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

/** 消息列表为空时的提示；新建入口统一在搜索框右侧的「+」菜单，这里不重复放置。 */
export function ClubInboxEmptyState() {
  return (
    <p role="status" data-club-inbox-empty="" className="club-task-empty">
      <T>No conversations</T>
    </p>
  );
}
