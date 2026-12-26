import { isRemovedHubAgentMember } from "@t3tools/client-runtime/club-hub-collab";
import { resolveClubHubAgentThread } from "@t3tools/client-runtime/club-hub-tasks";
import { canViewTaskAgentFullSession } from "@t3tools/client-runtime/club-task-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ClubTaskWatcherItem,
  type EnvironmentId,
  type HubRoomSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT } from "gt-react";
import {
  BotIcon,
  EyeIcon,
  UserPlusIcon,
  ExternalLinkIcon,
  SquareIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { toastManager } from "../components/ui/toast";
import { Toggle } from "../components/ui/toggle";
import { ToggleGroup } from "../components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { m } from "../i18n/messages";
import { cn } from "../lib/utils";
import { clubTaskWatchersEnvironment, useClubTaskWatchers } from "../state/clubTaskWatchers";
import { useQuietThreadShells, useServerConfigs } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { useEnvironmentsWithScope, useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { ClubAvatar } from "./ClubAvatar";
import { openClubExternalUrl } from "./ClubHubReplyExtras";
import { resolveClubTaskMembers } from "./clubCollaboration.logic";
import { addClubHubMember, searchClubHubAgents, searchClubHubUsers } from "./clubHubStore";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";

interface InviteCandidate {
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
}

function MemberAction({
  action,
  onClick,
  busy = false,
}: {
  action: "open" | "stop";
  onClick: () => void;
  busy?: boolean;
}) {
  const gt = useGT();
  const label = action === "open" ? gt("View process") : busy ? gt("Stopping…") : gt("Stop");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={action === "stop" ? "ghost-destructive" : "ghost-muted"}
            size="icon-sm"
            className="shrink-0"
            disabled={busy}
            aria-label={label}
            onClick={onClick}
          />
        }
      >
        {action === "open" ? (
          <ExternalLinkIcon aria-hidden className="size-4 text-current" />
        ) : busy ? (
          <LoaderCircleIcon aria-hidden className="size-4 animate-spin text-current" />
        ) : (
          <SquareIcon aria-hidden className="size-3 fill-current text-current" />
        )}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function watcherKindLabel(kind: ClubTaskWatcherItem["kind"], gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "task_track":
      return gt("Task track");
    case "scheduled_watch":
      return gt("Scheduled watch");
    case "pr_watch":
      return gt("PR watch");
    case "workflow_run_watch":
      return gt("Workflow run");
  }
}

export function ClubTaskWatchersPopover({
  environmentId,
  threadId,
  hubRoomId,
  task,
  hubRoomSnapshot,
  currentUserId,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId?: ThreadId | undefined;
  readonly hubRoomId?: string | undefined;
  readonly task?: EnvironmentThreadShell | null | undefined;
  readonly hubRoomSnapshot?: HubRoomSnapshot | null | undefined;
  readonly currentUserId?: string | null | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const layout = useClubWorkspaceLayout();
  const { environments, presentationById } = useEnvironments();
  const readableEnvironments = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const allThreads = useQuietThreadShells().filter(
    (thread) =>
      readableEnvironments.has(thread.environmentId) &&
      presentationById.get(thread.environmentId)?.connection.phase === "connected",
  );
  const serverConfigs = useServerConfigs();
  const effectiveEnvironmentId = task?.environmentId ?? environmentId;
  const clubAgents =
    effectiveEnvironmentId !== null
      ? serverConfigs.get(effectiveEnvironmentId)?.settings.clubAgents
      : undefined;
  const canOperate = useEnvironmentScope(effectiveEnvironmentId, AuthOrchestrationOperateScope);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const cancelWatcher = useAtomCommand(clubTaskWatchersEnvironment.cancel);

  const [open, setOpen] = useState(false);
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stoppingThreads, setStoppingThreads] = useState<ReadonlySet<ThreadId>>(() => new Set());

  // Hub member add panel state (kept inside the single popover so we never hijack the conversation view)
  const [addingMember, setAddingMember] = useState(false);
  const [inviteKind, setInviteKind] = useState<"agent" | "user">("agent");
  const [inviteQuery, setInviteQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [inviteSearch, setInviteSearch] = useState<{
    readonly key: string;
    readonly items: ReadonlyArray<InviteCandidate>;
    readonly error: string;
  }>({ key: "", items: [], error: "" });
  const [inviteBusyId, setInviteBusyId] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState("");

  const effectiveHubRoomId =
    hubRoomId ?? (task?.club?.kind === "task" ? task.club.hubRoomId : undefined);
  const watcherInput = {
    ...(threadId !== undefined ? { threadId } : {}),
    ...(effectiveHubRoomId !== undefined ? { hubRoomId: effectiveHubRoomId } : {}),
  };
  const {
    watchers,
    loading: watchersLoading,
    error: watchersError,
    available: watchersAvailable,
  } = useClubTaskWatchers(effectiveEnvironmentId, watcherInput);

  const localMembers = task ? resolveClubTaskMembers({ task, allThreads, clubAgents }) : [];

  const hubMembers = hubRoomSnapshot
    ? hubRoomSnapshot.members.filter((member) => !isRemovedHubAgentMember(member))
    : [];

  const existingHubKeys = new Set(
    hubMembers.map((member) => `${member.actorKind}:${member.actorId}`),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounce member search input inside popover
  useEffect(() => {
    if (!addingMember) return;
    const timer = window.setTimeout(() => setDebouncedQuery(inviteQuery.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [addingMember, inviteQuery]);

  const hubRoomIdForSearch = hubRoomSnapshot?.room.id ?? null;
  const searchScope = `${inviteKind}:${currentUserId ?? ""}`;
  const searchKey = addingMember && hubRoomIdForSearch ? `${searchScope}:${debouncedQuery}` : "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch invite candidates when member picker is open
  useEffect(() => {
    if (!searchKey || !hubRoomIdForSearch) return;
    let cancelled = false;
    const load =
      inviteKind === "user"
        ? searchClubHubUsers({ q: debouncedQuery, limit: 20 }).then((users) =>
            users.map((user) => ({
              actorKind: "user" as const,
              actorId: user.id,
              name: user.name,
              avatarUrl: user.avatarUrl,
            })),
          )
        : currentUserId
          ? searchClubHubAgents({ q: debouncedQuery, owner: "me", limit: 20 }).then((agents) =>
              agents
                .filter((agent) => agent.ownerUserId === currentUserId)
                .map((agent) => ({
                  actorKind: "agent" as const,
                  actorId: agent.id,
                  name: agent.name,
                  avatarUrl: agent.avatarUrl,
                })),
            )
          : Promise.resolve([] as ReadonlyArray<InviteCandidate>);
    void load
      .then((items) => {
        if (!cancelled) setInviteSearch({ key: searchKey, items, error: "" });
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setInviteSearch({
            key: searchKey,
            items: [],
            error: reason instanceof Error ? reason.message : m(msg("Search failed")),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [searchKey, inviteKind, debouncedQuery, currentUserId, hubRoomIdForSearch]);

  const collaboratorRunning =
    localMembers.some((member) => member.role === "collaborator" && member.running) ||
    (hubRoomSnapshot?.room.activeAgentIds?.length ?? 0) > 0;
  const memberCount = hubRoomSnapshot ? hubMembers.length : localMembers.length;
  const hasMembersSection = hubRoomSnapshot ? hubMembers.length > 0 : localMembers.length > 1;

  const openThread = (envId: EnvironmentId, targetThreadId: ThreadId) => {
    setOpen(false);
    const targetRef = scopeThreadRef(envId, targetThreadId);
    if (layout) {
      layout.pushTask(targetRef);
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetRef),
    });
  };

  const handleCancelWatcher = async (watcher: ClubTaskWatcherItem) => {
    const watcherKey = `${watcher.kind}:${watcher.id}`;
    if (!effectiveEnvironmentId || !canOperate || cancellingIds.has(watcherKey)) return;
    setCancellingIds((prev) => new Set(prev).add(watcherKey));
    const response = await cancelWatcher({
      environmentId: effectiveEnvironmentId,
      input: {
        kind: watcher.kind,
        id: watcher.id,
        ...(threadId !== undefined ? { taskThreadId: threadId } : {}),
        ...(effectiveHubRoomId !== undefined ? { hubRoomId: effectiveHubRoomId } : {}),
      },
    }).finally(() => {
      setCancellingIds((prev) => {
        if (!prev.has(watcherKey)) return prev;
        const next = new Set(prev);
        next.delete(watcherKey);
        return next;
      });
    });
    if (
      (response._tag === "Failure" && !isAtomCommandInterrupted(response)) ||
      (response._tag === "Success" && !response.value.ok)
    ) {
      toastManager.add({
        type: "error",
        title: m(msg("Couldn't stop watching this task")),
      });
    }
  };

  const handleStopLocalMember = async (member: (typeof localMembers)[number]) => {
    if (!task || stoppingThreads.has(member.threadId)) return;
    setStoppingThreads((prev) => new Set(prev).add(member.threadId));
    const response = await interruptTurn({
      environmentId: task.environmentId,
      input: { threadId: member.threadId },
    }).finally(() => {
      setStoppingThreads((prev) => {
        if (!prev.has(member.threadId)) return prev;
        const next = new Set(prev);
        next.delete(member.threadId);
        return next;
      });
    });
    if (response._tag === "Failure" && !isAtomCommandInterrupted(response)) {
      toastManager.add({
        type: "error",
        title: m(msg("Can’t stop {name} right now", { name: member.name })),
      });
    }
  };

  const handleInviteMember = async (candidate: InviteCandidate) => {
    if (!hubRoomSnapshot) return;
    setInviteBusyId(candidate.actorId);
    setInviteError("");
    try {
      await addClubHubMember({
        roomId: hubRoomSnapshot.room.id,
        actorKind: candidate.actorKind,
        actorId: candidate.actorId,
      });
    } catch (reason) {
      setInviteError(reason instanceof Error ? reason.message : gt("Couldn't add the member"));
    }
    setInviteBusyId(null);
  };

  const tooltipText = hasMembersSection
    ? gt("{watchers} watching · {members} members", {
        watchers: watchers.length,
        members: memberCount,
      })
    : watchers.length > 0
      ? gt("{count} watching this task", { count: watchers.length })
      : gt("View who is watching this task");

  const inviteLoading = Boolean(searchKey) && inviteSearch.key !== searchKey;
  const inviteResults = inviteSearch.key.startsWith(`${searchScope}:`) ? inviteSearch.items : [];
  const activeInviteError =
    inviteError || (inviteSearch.key === searchKey ? inviteSearch.error : "");

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setAddingMember(false);
          setInviteQuery("");
          setDebouncedQuery("");
          setInviteSearch({ key: "", items: [], error: "" });
          setInviteError("");
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  size={watchers.length > 0 || collaboratorRunning ? "sm-pill" : "icon-sm-pill"}
                  variant={watchers.length > 0 ? "secondary" : "ghost-muted"}
                  data-club-task-watchers=""
                  data-club-task-members={hasMembersSection ? "" : undefined}
                  aria-label={tooltipText}
                />
              }
            >
              <EyeIcon
                aria-hidden
                className={cn("size-3.5 shrink-0", watchers.length > 0 && "club-tone-working")}
              />
              {watchers.length > 0 ? (
                <span className="text-xs font-medium tabular-nums">{watchers.length}</span>
              ) : null}
              {collaboratorRunning ? (
                <span aria-hidden className="club-dot-working size-1.5 shrink-0 rounded-full" />
              ) : null}
            </PopoverTrigger>
          }
        />
        <TooltipPopup side="bottom">{tooltipText}</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" side="bottom" width="md">
        <div className="space-y-2.5">
          {/* Section 1: Watchers */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-xs font-medium text-muted-foreground">
                {gt("Watching ({count})", { count: watchers.length })}
              </span>
            </div>
            {!watchersAvailable ? (
              <p className="rounded-lg bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
                {gt("Connect a local runtime to view watchers.")}
              </p>
            ) : watchersLoading ? (
              <p className="rounded-lg bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
                {gt("Loading watchers…")}
              </p>
            ) : watchersError ? (
              <p className="rounded-lg bg-muted/40 px-2.5 py-2 text-xs text-destructive">
                {gt("Couldn't load watchers for this task.")}
              </p>
            ) : watchers.length === 0 ? null : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {watchers.map((watcher) => {
                  const watcherKey = `${watcher.kind}:${watcher.id}`;
                  const busy = cancellingIds.has(watcherKey);
                  return (
                    <li
                      key={watcherKey}
                      data-club-task-watcher-item={watcher.id}
                      className="flex items-start gap-2 rounded-lg bg-muted/45 px-2 py-1.5"
                    >
                      <div className="mt-0.5 shrink-0">
                        <ClubAvatar
                          avatarId={watcher.watcherAgentId}
                          name={watcher.watcherAgentName}
                          avatarUrl={watcher.watcherAgentAvatarUrl}
                          size={24}
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {watcher.watcherAgentName}
                          </span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                            {watcherKindLabel(watcher.kind, gt)}
                          </span>
                        </div>
                        <p className="truncate text-2xs text-muted-foreground">
                          {watcher.url ? (
                            <button
                              type="button"
                              className="inline-flex max-w-full items-center gap-1 truncate underline underline-offset-2 hover:text-foreground"
                              onClick={() => {
                                if (watcher.url) openClubExternalUrl(watcher.url);
                              }}
                            >
                              <span className="truncate">
                                {watcher.scheduleSummary
                                  ? `${watcher.scheduleSummary} · ${watcher.sourceLabel}`
                                  : watcher.sourceLabel}
                              </span>
                              <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
                            </button>
                          ) : watcher.scheduleSummary ? (
                            `${watcher.scheduleSummary} · ${watcher.sourceLabel}`
                          ) : (
                            watcher.sourceLabel
                          )}
                        </p>
                        {watcher.note ? (
                          <p className="line-clamp-2 text-2xs text-foreground/80">{watcher.note}</p>
                        ) : null}
                      </div>
                      {watcher.canCancel && canOperate ? (
                        <Button
                          size="xs-pill"
                          variant="secondary-destructive"
                          disabled={busy}
                          onClick={() => void handleCancelWatcher(watcher)}
                        >
                          {busy
                            ? gt("Stopping…")
                            : watcher.kind === "scheduled_watch"
                              ? gt("Pause")
                              : gt("Cancel")}
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Section 2: Members / Collaborators (unified inside single popover) */}
          {hasMembersSection ? (
            <>
              <div className="h-px bg-border/70" />
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 px-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    {gt("Task members ({count})", { count: memberCount })}
                  </span>
                  {hubRoomSnapshot && hubRoomSnapshot.room.kind !== "dm_human" ? (
                    <Button
                      size="xs-pill"
                      variant={addingMember ? "secondary" : "surface"}
                      onClick={() =>
                        setAddingMember((value) => {
                          if (value) {
                            setInviteQuery("");
                            setDebouncedQuery("");
                            setInviteSearch({ key: "", items: [], error: "" });
                          }
                          return !value;
                        })
                      }
                    >
                      <UserPlusIcon className="size-3" />
                      {addingMember ? gt("Collapse") : gt("Add member")}
                    </Button>
                  ) : null}
                </div>

                {hubRoomSnapshot && addingMember ? (
                  <div className="space-y-2 rounded-lg bg-muted/50 p-2.5">
                    <ToggleGroup
                      size="workspace"
                      variant="workspace"
                      aria-label={gt("Member type")}
                      value={[inviteKind]}
                      onValueChange={(values) => {
                        if (values[0] === "user" || values[0] === "agent") setInviteKind(values[0]);
                      }}
                    >
                      <Toggle value="agent">
                        <T>My Agents</T>
                      </Toggle>
                      <Toggle value="user">
                        <T>Colleagues</T>
                      </Toggle>
                    </ToggleGroup>
                    <Input
                      type="search"
                      aria-label={
                        inviteKind === "agent"
                          ? gt("Search my Agents")
                          : gt("Search colleagues by name or account")
                      }
                      placeholder={
                        inviteKind === "agent"
                          ? gt("Search my Agents")
                          : gt("Search colleagues by name or account")
                      }
                      value={inviteQuery}
                      onChange={(event) => setInviteQuery(event.currentTarget.value)}
                    />
                    <div
                      className={cn(
                        "h-36 space-y-1 overflow-y-auto transition-opacity",
                        inviteLoading && inviteResults.length > 0 && "opacity-60",
                      )}
                    >
                      {inviteResults.length === 0 ? (
                        inviteLoading ? (
                          <p className="py-1 text-2xs text-muted-foreground">{gt("Searching…")}</p>
                        ) : !activeInviteError ? (
                          <p className="py-1 text-2xs text-muted-foreground">
                            {gt("No matching results")}
                          </p>
                        ) : null
                      ) : (
                        inviteResults.map((candidate) => {
                          const alreadyIn = existingHubKeys.has(
                            `${candidate.actorKind}:${candidate.actorId}`,
                          );
                          return (
                            <div
                              key={`${candidate.actorKind}:${candidate.actorId}`}
                              className="flex items-center gap-2 py-0.5 text-xs"
                            >
                              <ClubAvatar
                                avatarId={candidate.actorId}
                                name={candidate.name}
                                avatarUrl={candidate.avatarUrl}
                                size={20}
                              />
                              <span className="min-w-0 flex-1 truncate">{candidate.name}</span>
                              <Button
                                size="xs-pill"
                                variant="ghost"
                                disabled={
                                  inviteLoading || alreadyIn || inviteBusyId === candidate.actorId
                                }
                                onClick={() => void handleInviteMember(candidate)}
                              >
                                {alreadyIn
                                  ? gt("Joined", { $context: "member already in the group" })
                                  : gt("Add", { $context: "verb, add a member" })}
                              </Button>
                            </div>
                          );
                        })
                      )}
                    </div>
                    {activeInviteError ? (
                      <p role="alert" className="text-xs text-destructive">
                        {activeInviteError}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {hubRoomSnapshot ? (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {hubMembers.map((member) => {
                      const name = member.actor?.name ?? member.actorId;
                      const online =
                        member.actor &&
                        "status" in member.actor &&
                        member.actor.status === "online";
                      const ownerUserId =
                        member.actor && "ownerUserId" in member.actor
                          ? member.actor.ownerUserId
                          : undefined;
                      const isAssignee =
                        member.actorKind === "agent" &&
                        member.actorId === hubRoomSnapshot.room.assigneeAgentId;
                      const ownedAgentThread =
                        (hubRoomSnapshot.room.kind === "group" ||
                          hubRoomSnapshot.room.kind === "task") &&
                        member.actorKind === "agent" &&
                        canViewTaskAgentFullSession({
                          agentOwnerUserId: ownerUserId,
                          viewerUserId: currentUserId ?? null,
                        })
                          ? resolveClubHubAgentThread(
                              hubRoomSnapshot.room.id,
                              member.actorId,
                              allThreads,
                            )
                          : null;
                      return (
                        <li
                          key={`${member.actorKind}:${member.actorId}`}
                          className="flex items-center gap-2 rounded-lg px-1.5 py-1.5"
                        >
                          <ClubAvatar
                            avatarId={member.actorId}
                            name={name}
                            avatarUrl={member.actor?.avatarUrl ?? null}
                            size={24}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-medium text-foreground">
                                {name}
                              </span>
                              {isAssignee ? (
                                <span className="rounded bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                                  {gt("Lead", { $context: "task member role" })}
                                </span>
                              ) : null}
                            </div>
                            {member.actorKind === "agent" ? (
                              <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                                <BotIcon className="size-3" />
                                {online
                                  ? gt("Online", { $context: "presence status" })
                                  : gt("Offline", { $context: "presence status" })}
                              </span>
                            ) : null}
                          </div>
                          {ownedAgentThread ? (
                            <MemberAction
                              action="open"
                              onClick={() =>
                                openThread(ownedAgentThread.environmentId, ownedAgentThread.id)
                              }
                            />
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {localMembers.map((member) => {
                      const stopping = stoppingThreads.has(member.threadId);
                      return (
                        <li
                          key={member.threadId}
                          data-club-task-member={member.agentId}
                          className="flex items-center gap-2 rounded-lg px-1.5 py-1.5"
                        >
                          <div className="relative shrink-0">
                            <ClubAvatar
                              avatarId={member.agentId}
                              name={member.name}
                              avatarUrl={member.avatarUrl}
                              size={24}
                            />
                            {member.running ? (
                              <span
                                aria-hidden
                                className="club-dot-working absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-popover"
                              />
                            ) : null}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium text-foreground">
                              {member.name}
                            </div>
                            <div className="truncate text-2xs text-muted-foreground">
                              {member.role === "primary"
                                ? gt("Lead", { $context: "task member role" })
                                : gt("Collaborator", { $context: "task member role" })}
                              {member.running ? (
                                <span className="club-tone-working"> · {gt("Running")}</span>
                              ) : null}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {member.role === "collaborator" && task ? (
                              <MemberAction
                                action="open"
                                onClick={() => openThread(task.environmentId, member.threadId)}
                              />
                            ) : null}
                            {member.running && canOperate ? (
                              <MemberAction
                                action="stop"
                                busy={stopping}
                                onClick={() => void handleStopLocalMember(member)}
                              />
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
