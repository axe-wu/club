import { isRemovedHubAgentMember } from "@t3tools/client-runtime/club-hub-collab";
import { hubRoomDisplayName } from "@t3tools/client-runtime/club-hub-tasks";
import { normalizeClubGroupTaskKey } from "@t3tools/shared/clubTaskCode";
import {
  CLUB_ROOM_MEMORY_MAX_BYTES,
  type ClubMemory,
  type HubRoomSnapshot,
} from "@t3tools/contracts";
import {
  BookOpenIcon,
  CheckIcon,
  ListChecksIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RotateCwIcon,
  SlidersHorizontalIcon,
  UsersIcon,
} from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { ClubTime } from "../components/RelativeTime";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { m } from "../i18n/messages";
import {
  addClubHubMember,
  createClubHubRoom,
  dissolveClubHubRoom,
  getClubHubRoomMemory,
  putClubHubRoomMemory,
  removeClubHubRoomMember,
  searchClubHubAgents,
  searchClubHubUsers,
  updateClubHubRoom,
  useClubHubRoomSnapshot,
  useClubHubRoomSyncRevision,
  useClubHubState,
} from "./clubHubStore";
import { ClubAvatar, ClubGroupAvatar } from "./ClubAvatar";
import { RoomTasks } from "./ClubGroupConversation";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";

type GroupProfileTab = "tasks" | "memory" | "members" | "settings";

const GROUP_PROFILE_TABS = [
  { id: "members", label: msg("Members"), Icon: UsersIcon },
  { id: "tasks", label: msg("Tasks"), Icon: ListChecksIcon },
  { id: "memory", label: msg("Memory", { $context: "group profile tab" }), Icon: BookOpenIcon },
  { id: "settings", label: msg("Settings"), Icon: SlidersHorizontalIcon },
] as const;

type InviteCandidate = {
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly subtitle?: string | null;
  readonly ownerUserId?: string | null;
};

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export function ClubGroupProfile({ groupId }: { readonly groupId: string }) {
  const resolveRoomText = useMessages();
  const gt = useGT();
  const messages = useMessages();
  const layout = useClubWorkspaceLayout();
  const hubState = useClubHubState();
  const snapshot = useClubHubRoomSnapshot(groupId);
  const [tab, setTab] = useState<GroupProfileTab>("members");
  const [dangerAction, setDangerAction] = useState<"dissolve" | "leave" | null>(null);
  const [dangerBusy, setDangerBusy] = useState(false);
  const [dangerError, setDangerError] = useState<string | null>(null);

  if (!snapshot) {
    return (
      <div className="club-agent-profile flex h-full min-h-0 flex-col items-center justify-center p-5 text-sm text-muted-foreground">
        {gt("Loading group profile…")}
      </div>
    );
  }

  const currentUserId = hubState.userId;
  const isOwner = currentUserId !== null && snapshot.room.ownerUserId === currentUserId;
  const title = hubRoomDisplayName(
    snapshot.room,
    snapshot.members.map((member) => ({
      actorKind: member.actorKind,
      actorId: member.actorId,
      name: member.actor?.name ?? null,
    })),
    currentUserId,
    resolveRoomText,
  );
  const userMembers = snapshot.members.filter((member) => member.actorKind === "user");
  const agentMembers = snapshot.members.filter(
    (member) => member.actorKind === "agent" && !isRemovedHubAgentMember(member),
  );

  const confirmDangerAction = async () => {
    if (dangerBusy || dangerAction === null) return;
    setDangerBusy(true);
    setDangerError(null);
    try {
      if (dangerAction === "dissolve") {
        await dissolveClubHubRoom(groupId);
      } else if (currentUserId) {
        await removeClubHubRoomMember({
          roomId: groupId,
          actorKind: "user",
          actorId: currentUserId,
        });
      }
      setDangerAction(null);
      layout?.setTaskOpen(false);
      layout?.closeGroup();
    } catch (reason) {
      setDangerError(
        reason instanceof Error ? reason.message : gt("Operation failed. Please try again."),
      );
    } finally {
      setDangerBusy(false);
    }
  };

  return (
    <div
      data-club-group-profile={groupId}
      className="club-agent-profile flex h-full min-h-0 flex-col"
    >
      <header className="relative flex shrink-0 flex-col items-center gap-2 p-5">
        <div data-club-agent-menu="" className="absolute right-3 top-3">
          <Menu>
            <MenuTrigger
              render={<Button variant="ghost" size="icon-sm" aria-label={gt("Group menu")} />}
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup>
              {isOwner ? (
                <>
                  <MenuItem onClick={() => setTab("settings")}>{gt("Edit group info")}</MenuItem>
                  <MenuSeparator />
                </>
              ) : null}
              <MenuItem
                variant="destructive"
                onClick={() => {
                  setDangerError(null);
                  setDangerAction(isOwner ? "dissolve" : "leave");
                }}
              >
                {isOwner ? gt("Dissolve group") : gt("Leave group")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>

        <ClubGroupAvatar members={snapshot.members} size={64} borderRadius={12} />

        <h2 className="text-base font-medium text-foreground">{title}</h2>
        <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <Badge variant="outline" size="sm">
            {snapshot.room.visibility === "public" ? gt("Public group") : gt("Private group")}
          </Badge>
          <span>
            {gt(
              "{members, plural, one {{members} member} other {{members} members}} · {agents, plural, one {{agents} Agent} other {{agents} Agents}}",
              { members: userMembers.length, agents: agentMembers.length },
            )}
          </span>
        </div>
        {snapshot.room.description?.trim() ? (
          <p className="line-clamp-2 max-w-68 text-center text-xs leading-relaxed text-muted-foreground">
            {snapshot.room.description.trim()}
          </p>
        ) : null}
      </header>

      <div data-club-content-toolbar="" className="flex shrink-0 items-center gap-1">
        <ToggleGroup
          className="w-full"
          size="workspace"
          variant="workspace"
          value={[tab]}
          role="tablist"
          aria-label={gt("Group profile")}
        >
          {GROUP_PROFILE_TABS.map(({ id, label, Icon }) => (
            <Toggle
              key={id}
              className="min-w-0 flex-1"
              value={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="club-profile-tab-label">{messages(label)}</span>
            </Toggle>
          ))}
        </ToggleGroup>
      </div>

      {tab === "tasks" ? (
        <RoomTasks groupId={groupId} snapshot={snapshot} currentUserId={currentUserId} />
      ) : tab === "memory" ? (
        <GroupNotebookSection key={groupId} groupId={groupId} snapshot={snapshot} />
      ) : tab === "members" ? (
        <GroupMembersSection
          key={groupId}
          groupId={groupId}
          snapshot={snapshot}
          currentUserId={currentUserId}
          isOwner={isOwner}
        />
      ) : (
        <GroupSettingsSection
          key={groupId}
          groupId={groupId}
          snapshot={snapshot}
          isOwner={isOwner}
          onRequestDanger={() => {
            setDangerError(null);
            setDangerAction(isOwner ? "dissolve" : "leave");
          }}
        />
      )}

      <AlertDialog
        open={dangerAction !== null}
        onOpenChange={(open) => {
          if (!open && !dangerBusy) setDangerAction(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {dangerAction === "dissolve"
                ? gt("Dissolve “{title}”?", { title })
                : gt("Leave “{title}”?", { title })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {dangerAction === "dissolve"
                ? gt(
                    "After dissolving, members can no longer send messages and pending group tasks stop. This can't be undone.",
                  )
                : gt(
                    "After leaving, you won't get this group's messages or reminders. A private group requires a new invite to rejoin.",
                  )}
            </AlertDialogDescription>
            {dangerError ? (
              <p role="alert" className="text-xs text-destructive">
                {dangerError}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={dangerBusy} />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={dangerBusy}
              onClick={() => void confirmDangerAction()}
            >
              {dangerBusy
                ? gt("Working…")
                : dangerAction === "dissolve"
                  ? gt("Confirm dissolve")
                  : gt("Confirm leave")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function GroupNotebookSection({
  groupId,
  snapshot,
}: {
  readonly groupId: string;
  readonly snapshot: HubRoomSnapshot;
}) {
  const gt = useGT();
  const syncRevision = useClubHubRoomSyncRevision(groupId);
  const [reloadNonce, setReloadNonce] = useState(0);
  const fetchKey = `${groupId}:${syncRevision}:${reloadNonce}`;
  const [loadedState, setLoadedState] = useState<{
    readonly key: string;
    readonly memory: ClubMemory | null;
    readonly error: string | null;
  }>({ key: "", memory: null, error: null });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [editingVersion, setEditingVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictMemory, setConflictMemory] = useState<ClubMemory | null>(null);

  const memory = loadedState.memory;
  const loadError = loadedState.error;
  const loading = loadedState.key !== fetchKey;
  const load = () => setReloadNonce((n) => n + 1);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 群聊切换或收到 memory.updated 同步事件时刷新项目 Notebook。
  useEffect(() => {
    let active = true;
    void getClubHubRoomMemory(groupId)
      .then((next) => {
        if (active) setLoadedState({ key: fetchKey, memory: next, error: null });
      })
      .catch((reason) => {
        if (active) {
          setLoadedState((prev) => ({
            key: fetchKey,
            memory: prev.memory,
            error:
              reason instanceof Error
                ? reason.message
                : m(msg("Couldn't load the project Notebook")),
          }));
        }
      });
    return () => {
      active = false;
    };
  }, [fetchKey, groupId]);

  const startEdit = () => {
    setDraft(memory?.content ?? "");
    setEditingVersion(memory?.version ?? 0);
    setSaveError(null);
    setConflictMemory(null);
    setEditing(true);
  };

  const save = async () => {
    if (saving || memory === null) return;
    if (utf8Bytes(draft) > CLUB_ROOM_MEMORY_MAX_BYTES) {
      setSaveError(
        gt("Content exceeds the {limit} KB limit", {
          limit: Math.round(CLUB_ROOM_MEMORY_MAX_BYTES / 1024),
        }),
      );
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const outcome = await putClubHubRoomMemory(groupId, {
        content: draft,
        expectedVersion: editingVersion,
      });
      if (!outcome.ok) {
        setLoadedState({ key: fetchKey, memory: outcome.memory, error: null });
        setEditingVersion(outcome.memory.version);
        setConflictMemory(outcome.memory);
        setSaveError(
          gt("{message} (Your draft was kept. Review the latest version, then save again.)", {
            message: outcome.message,
          }),
        );
        return;
      }
      setLoadedState({ key: fetchKey, memory: outcome.memory, error: null });
      setEditingVersion(outcome.memory.version);
      setConflictMemory(null);
      setEditing(false);
    } catch (reason) {
      setSaveError(
        reason instanceof Error ? reason.message : gt("Save failed. Please try again later."),
      );
    } finally {
      setSaving(false);
    }
  };

  const updatedByName = memory?.updatedBy
    ? (snapshot.members.find((member) => member.actorId === memory.updatedBy)?.actor?.name ?? null)
    : null;

  const maxKb = Math.round(CLUB_ROOM_MEMORY_MAX_BYTES / 1024);
  const usedKb = (utf8Bytes(editing ? draft : (memory?.content ?? "")) / 1024).toFixed(1);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5" data-club-group-notebook="">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{gt("Project Notebook")}</span>
          {memory ? <span>· v{memory.version}</span> : null}
          <span>
            · {usedKb} / {maxKb} KB
          </span>
        </div>
        <div className="flex items-center gap-1">
          {!editing ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Refresh project Notebook")}
              disabled={loading}
              onClick={() => void load()}
            >
              <RotateCwIcon className="size-3.5 shrink-0" aria-hidden="true" />
            </Button>
          ) : null}
          {!editing && memory !== null ? (
            <Button type="button" size="xs" variant="ghost-muted" onClick={startEdit}>
              <PencilIcon className="size-3 shrink-0" aria-hidden="true" />
              {gt("Edit")}
            </Button>
          ) : null}
        </div>
      </div>

      {editing ? (
        <div className="flex flex-col gap-2">
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={12}
            placeholder={gt(
              "Record the group's shared goals, decisions, and collaboration conventions (Markdown). Every Agent in the group reads it automatically.",
            )}
            aria-label={gt("Edit project Notebook")}
          />
          {saveError ? (
            <p role="alert" className="text-xs text-destructive">
              {saveError}
            </p>
          ) : null}
          {conflictMemory ? (
            <div className="space-y-1.5 border-t border-border/60 pt-2">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {gt("Latest server version (v{version})", { version: conflictMemory.version })}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => {
                    setDraft(conflictMemory.content);
                    setConflictMemory(null);
                    setSaveError(null);
                  }}
                >
                  {gt("Use latest version")}
                </Button>
              </div>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap font-sans text-xs leading-relaxed text-muted-foreground">
                {conflictMemory.content || gt("(Empty document)")}
              </pre>
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setConflictMemory(null);
                setEditing(false);
              }}
            >
              {gt("Cancel")}
            </Button>
            <Button type="button" size="xs" disabled={saving} onClick={() => void save()}>
              <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
              {saving ? gt("Saving…", { $context: "save button" }) : gt("Save")}
            </Button>
          </div>
        </div>
      ) : loadError && memory === null ? (
        <p role="alert" className="text-xs text-destructive">
          {loadError}
        </p>
      ) : memory === null ? (
        <p className="text-sm text-muted-foreground">{gt("Reading…")}</p>
      ) : !memory.content.trim() ? (
        <div className="space-y-2 py-2 text-sm text-muted-foreground">
          {loadError ? (
            <p role="alert" className="text-xs text-destructive">
              {loadError}
            </p>
          ) : null}
          <p>
            {gt(
              "No project Notebook yet. Record the group's shared goals, key decisions, and conventions; Agents in the group read it automatically.",
            )}
          </p>
          <Button type="button" size="xs" variant="outline" onClick={startEdit}>
            {gt("Start recording")}
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {loadError ? (
            <p role="alert" className="text-xs text-destructive">
              {loadError}
            </p>
          ) : null}
          <div className="text-sm">
            <ChatMarkdown text={memory.content} cwd={undefined} />
          </div>
          {memory.updatedAt ? (
            <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3 text-xs text-muted-foreground">
              <span>
                {updatedByName
                  ? gt("Last updated by {name}", { name: updatedByName })
                  : gt("Recently updated")}{" "}
                · <ClubTime timestamp={memory.updatedAt} format="separator" />
              </span>
              <span>{gt("Group members can edit")}</span>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function GroupMembersSection({
  groupId,
  snapshot,
  currentUserId,
  isOwner,
}: {
  readonly groupId: string;
  readonly snapshot: HubRoomSnapshot;
  readonly currentUserId: string | null;
  readonly isOwner: boolean;
}) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchState, setSearchState] = useState<{
    readonly query: string;
    readonly results: readonly InviteCandidate[];
    readonly error: string | null;
  }>({ query: "", results: [], error: null });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{
    readonly actorKind: "user" | "agent";
    readonly actorId: string;
    readonly name: string;
  } | null>(null);

  const trimmedQuery = searchQuery.trim();
  const isSearching = trimmedQuery.length > 0;
  const searchKey = isSearching ? `${currentUserId ?? ""}:${trimmedQuery}` : "";
  const sameAccountSearch = isSearching && searchState.query.startsWith(`${currentUserId ?? ""}:`);
  const searchLoading = isSearching && searchState.query !== searchKey;
  const candidates = sameAccountSearch ? searchState.results : [];
  const searchError = isSearching && searchState.query === searchKey ? searchState.error : null;

  const existingKeys = new Set(
    snapshot.members.map((member) => `${member.actorKind}:${member.actorId}`),
  );
  const existingUserIds = new Set(
    snapshot.members
      .filter((member) => member.actorKind === "user")
      .map((member) => member.actorId),
  );
  const pendingInviteAgentIds = new Set(
    snapshot.approvals
      .filter((approval) => approval.kind === "invite" && approval.status === "pending")
      .map((approval) => approval.agentId),
  );
  const userNamesById = new Map<string, string>();
  for (const member of snapshot.members) {
    if (member.actorKind === "user" && member.actor?.name) {
      userNamesById.set(member.actorId, member.actor.name);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 成员页输入关键字时全局搜索所有同事与 Agent。
  useEffect(() => {
    if (!trimmedQuery) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void Promise.all([
        searchClubHubUsers({ q: trimmedQuery, limit: 20 }),
        searchClubHubAgents({ q: trimmedQuery, owner: "me", limit: 20 }),
        searchClubHubAgents({ q: trimmedQuery, limit: 20 }),
      ])
        .then(([users, ownAgents, allAgents]) => {
          if (!active) return;
          const seenAgentIds = new Set<string>();
          const agents = [...ownAgents, ...allAgents].filter((agent) => {
            if (seenAgentIds.has(agent.id)) return false;
            seenAgentIds.add(agent.id);
            return true;
          });
          const next: InviteCandidate[] = [
            ...users.map((user) => ({
              actorKind: "user" as const,
              actorId: user.id,
              name: user.name,
              avatarUrl: user.avatarUrl,
              subtitle: user.account || null,
            })),
            ...agents.map((agent) => ({
              actorKind: "agent" as const,
              actorId: agent.id,
              name: agent.name,
              avatarUrl: agent.avatarUrl,
              subtitle:
                agent.status === "online" ? m(msg("Agent · Online")) : m(msg("Agent · Offline")),
              ownerUserId: agent.ownerUserId,
            })),
          ];
          setSearchState({ query: searchKey, results: next, error: null });
        })
        .catch((reason) => {
          if (!active) return;
          setSearchState({
            query: searchKey,
            results: [],
            error: reason instanceof Error ? reason.message : m(msg("Member search failed")),
          });
        });
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [trimmedQuery, searchKey]);

  const invite = async (candidate: InviteCandidate) => {
    const key = `${candidate.actorKind}:${candidate.actorId}`;
    setBusyKey(key);
    setError(null);
    try {
      await addClubHubMember({
        roomId: groupId,
        actorKind: candidate.actorKind,
        actorId: candidate.actorId,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't add the member"));
    } finally {
      setBusyKey(null);
    }
  };

  const openDirectAgentDm = async (agentId: string) => {
    const key = `dm:${agentId}`;
    setBusyKey(key);
    setError(null);
    try {
      const room = await createClubHubRoom({ kind: "dm_agent", agentId });
      layout?.openGroup(room.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't open the DM"));
    } finally {
      setBusyKey(null);
    }
  };

  const confirmRemove = async () => {
    if (!removeTarget) return;
    const key = `${removeTarget.actorKind}:${removeTarget.actorId}`;
    setBusyKey(key);
    setError(null);
    try {
      await removeClubHubRoomMember({
        roomId: groupId,
        actorKind: removeTarget.actorKind,
        actorId: removeTarget.actorId,
      });
      setRemoveTarget(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't remove the member"));
    } finally {
      setBusyKey(null);
    }
  };

  const humanMembers = snapshot.members.filter((member) => member.actorKind === "user");
  const agentMembers = snapshot.members.filter(
    (member) => member.actorKind === "agent" && !isRemovedHubAgentMember(member),
  );

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5" data-club-group-members="">
      <Input
        type="search"
        size="sm"
        placeholder={gt("Search members")}
        value={searchQuery}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setSearchQuery(next);
          if (!next.trim()) {
            setSearchState({ query: "", results: [], error: null });
          }
        }}
      />

      {(error ?? searchError) ? (
        <p role="alert" className="text-xs text-destructive">
          {error ?? searchError}
        </p>
      ) : null}

      {isSearching ? (
        <div
          className={
            searchLoading && candidates.length > 0
              ? "space-y-1.5 opacity-60 transition-opacity"
              : "space-y-1.5 transition-opacity"
          }
          data-club-group-member-search-results=""
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{gt("Search results")}</span>
            {!searchLoading ? <span>{candidates.length}</span> : null}
          </div>
          {candidates.length === 0 ? (
            searchLoading ? (
              <p className="py-2 text-xs text-muted-foreground">{gt("Searching…")}</p>
            ) : (
              <p className="py-2 text-xs text-muted-foreground">
                {gt("No matching colleagues or Agents")}
              </p>
            )
          ) : (
            candidates.map((candidate) => {
              const key = `${candidate.actorKind}:${candidate.actorId}`;
              const alreadyIn = existingKeys.has(key);
              const isForeignAgent =
                candidate.actorKind === "agent" &&
                (currentUserId === null || candidate.ownerUserId !== currentUserId);
              const ownerInGroup =
                isForeignAgent &&
                candidate.ownerUserId != null &&
                existingUserIds.has(candidate.ownerUserId);
              const invitePending = isForeignAgent && pendingInviteAgentIds.has(candidate.actorId);
              const canAdd = !alreadyIn && !invitePending && (!isForeignAgent || ownerInGroup);
              return (
                <div
                  key={key}
                  className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 -mx-2 text-sm hover:bg-secondary/70"
                >
                  <ClubAvatar
                    avatarId={candidate.actorId}
                    name={candidate.name}
                    avatarUrl={candidate.avatarUrl}
                    size={28}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{candidate.name}</div>
                    {candidate.subtitle ? (
                      <div className="truncate text-xs text-muted-foreground">
                        {candidate.subtitle}
                      </div>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant={canAdd ? "surface" : "ghost"}
                    disabled={searchLoading || !canAdd || busyKey === key}
                    onClick={() => void invite(candidate)}
                  >
                    {alreadyIn
                      ? gt("Joined")
                      : invitePending
                        ? gt("Invited")
                        : isForeignAgent && !ownerInGroup
                          ? gt("Owner not in group")
                          : busyKey === key
                            ? gt("Adding…", { $context: "add member button" })
                            : isForeignAgent
                              ? gt("Invite")
                              : gt("Add")}
                  </Button>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{gt("Members")}</span>
              <span>{humanMembers.length}</span>
            </div>
            {humanMembers.map((member) => {
              const name = member.actor?.name ?? member.actorId;
              const isGroupOwner = member.actorId === snapshot.room.ownerUserId;
              const canRemove = isOwner && !isGroupOwner;
              return (
                <div
                  key={`user:${member.actorId}`}
                  className="group flex items-center gap-2.5 rounded-lg px-2 py-1.5 -mx-2 text-sm hover:bg-secondary/70"
                >
                  <ClubAvatar
                    avatarId={member.actorId}
                    name={name}
                    avatarUrl={member.actor?.avatarUrl ?? null}
                    size={28}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{name}</span>
                      {isGroupOwner ? (
                        <Badge variant="outline" size="sm">
                          {gt("Group owner")}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  {canRemove ? (
                    <span className="opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-destructive"
                        onClick={() =>
                          setRemoveTarget({ actorKind: "user", actorId: member.actorId, name })
                        }
                      >
                        {gt("Remove")}
                      </Button>
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- "Agent" is a Club product term kept in every locale */}
              <span>Agent</span>
              <span>{agentMembers.length}</span>
            </div>
            {agentMembers.map((member) => {
              const name = member.actor?.name ?? member.actorId;
              const online =
                member.actor && "status" in member.actor && member.actor.status === "online";
              const ownerUserId =
                member.actor && "ownerUserId" in member.actor
                  ? member.actor.ownerUserId
                  : undefined;
              const ownerName = ownerUserId ? userNamesById.get(ownerUserId) : undefined;
              const canDirectDm =
                currentUserId !== null &&
                ownerUserId !== undefined &&
                ownerUserId !== currentUserId &&
                member.actor !== null &&
                "mentionable" in member.actor &&
                member.actor.mentionable === true;
              const canRemove =
                isOwner || (currentUserId !== null && ownerUserId === currentUserId);
              return (
                <div
                  key={`agent:${member.actorId}`}
                  className="group flex items-center gap-2.5 rounded-lg px-2 py-1.5 -mx-2 text-sm hover:bg-secondary/70"
                >
                  <ClubAvatar
                    avatarId={member.actorId}
                    name={name}
                    avatarUrl={member.actor?.avatarUrl ?? null}
                    size={28}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{name}</div>
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span
                        aria-hidden="true"
                        className={`size-1.5 shrink-0 rounded-full ${online ? "bg-success" : "bg-muted-foreground/45"}`}
                      />
                      <span className="truncate">
                        {ownerName
                          ? online
                            ? gt("{owner}'s Agent · Online", { owner: ownerName })
                            : gt("{owner}'s Agent · Offline", { owner: ownerName })
                          : online
                            ? gt("Online")
                            : gt("Offline")}
                      </span>
                    </div>
                  </div>
                  {canDirectDm || canRemove ? (
                    <span className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      {canDirectDm ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={busyKey === `dm:${member.actorId}`}
                          onClick={() => void openDirectAgentDm(member.actorId)}
                        >
                          {gt("Message")}
                        </Button>
                      ) : null}
                      {canRemove ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-destructive"
                          onClick={() =>
                            setRemoveTarget({ actorKind: "agent", actorId: member.actorId, name })
                          }
                        >
                          {gt("Remove")}
                        </Button>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </>
      )}

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && busyKey === null) setRemoveTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt("Remove “{name}”?", { name: removeTarget?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {removeTarget?.actorKind === "agent"
                ? gt(
                    "Once removed, this Agent stops taking part in the group's collaboration and tasks.",
                  )
                : gt(
                    "Once removed, this member can no longer see the group's messages or project Notebook.",
                  )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={busyKey !== null} />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busyKey !== null}
              onClick={() => void confirmRemove()}
            >
              {busyKey !== null
                ? gt("Removing…", { $context: "remove member button" })
                : gt("Confirm removal")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function GroupSettingsSection({
  groupId,
  snapshot,
  isOwner,
  onRequestDanger,
}: {
  readonly groupId: string;
  readonly snapshot: HubRoomSnapshot;
  readonly isOwner: boolean;
  readonly onRequestDanger: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(snapshot.room.name ?? "");
  const [taskKey, setTaskKey] = useState(snapshot.room.taskKey ?? "");
  const [description, setDescription] = useState(snapshot.room.description ?? "");
  const [isPublic, setIsPublic] = useState(snapshot.room.visibility === "public");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const normalizedKeyInput = taskKey.trim().toUpperCase();
  const dirty =
    name.trim() !== (snapshot.room.name ?? "").trim() ||
    normalizedKeyInput !== (snapshot.room.taskKey ?? "") ||
    description.trim() !== (snapshot.room.description ?? "").trim() ||
    isPublic !== (snapshot.room.visibility === "public");

  const reset = () => {
    setName(snapshot.room.name ?? "");
    setTaskKey(snapshot.room.taskKey ?? "");
    setDescription(snapshot.room.description ?? "");
    setIsPublic(snapshot.room.visibility === "public");
    setError(null);
    setSavedNotice(false);
  };

  const save = async () => {
    if (!isOwner || saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(gt("Group name can't be empty"));
      return;
    }
    const keyChanged = normalizedKeyInput !== (snapshot.room.taskKey ?? "");
    const validKey = keyChanged ? normalizeClubGroupTaskKey(normalizedKeyInput) : undefined;
    if (keyChanged && validKey === null) {
      setError(
        gt(
          "The group code must be 2–6 uppercase letters or digits, start with a letter, and can't be MY or LEASE",
        ),
      );
      return;
    }
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      await updateClubHubRoom(groupId, {
        name: trimmedName,
        description: description.trim() || null,
        visibility: isPublic ? "public" : "private",
        ...(validKey ? { taskKey: validKey } : {}),
      });
      if (validKey) setTaskKey(validKey);
      setSavedNotice(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't save the group profile"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5" data-club-group-settings="">
      {isOwner ? (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="club-group-name-input" className="text-xs text-muted-foreground">
              {gt("Group name")}
            </label>
            <Input
              id="club-group-name-input"
              value={name}
              onChange={(event) => {
                setName(event.currentTarget.value);
                setSavedNotice(false);
              }}
              placeholder={gt("Group name")}
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="club-group-key-input" className="text-xs text-muted-foreground">
              {gt("Group code (task number prefix, e.g. CLUB-1)")}
            </label>
            <Input
              id="club-group-key-input"
              value={taskKey}
              maxLength={6}
              onChange={(event) => {
                setTaskKey(event.currentTarget.value.toUpperCase());
                setSavedNotice(false);
              }}
              placeholder={gt("2–6 uppercase letters or digits")}
            />
            <p className="text-xs text-muted-foreground">
              {gt(
                "Unique across the company. Tasks in this group are numbered “{code}-1, 2, 3…” automatically.",
                { code: normalizedKeyInput || "CLUB" },
              )}
            </p>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="club-group-desc-input" className="text-xs text-muted-foreground">
              {gt("Group description")}
            </label>
            <Textarea
              id="club-group-desc-input"
              rows={3}
              value={description}
              onChange={(event) => {
                setDescription(event.target.value);
                setSavedNotice(false);
              }}
              placeholder={gt("Group purpose")}
            />
          </div>

          <div className="flex items-center justify-between gap-3 border-y border-border/60 py-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">{gt("Public group chat")}</div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {gt("Colleagues can find and join it from the group list")}
              </p>
            </div>
            <Switch
              checked={isPublic}
              onCheckedChange={(checked) => {
                setIsPublic(Boolean(checked));
                setSavedNotice(false);
              }}
              aria-label={gt("Public group chat")}
            />
          </div>

          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : savedNotice ? (
            <p role="status" className="text-xs text-muted-foreground">
              {gt("Changes saved")}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={!dirty || saving}
              onClick={reset}
            >
              {gt("Revert")}
            </Button>
            <Button type="button" size="xs" disabled={!dirty || saving} onClick={() => void save()}>
              <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
              {saving
                ? gt("Saving…", { $context: "save button" })
                : gt("Save changes", { $context: "group settings" })}
            </Button>
          </div>
        </div>
      ) : (
        <dl className="space-y-4 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">{gt("Group name")}</dt>
            <dd className="mt-1">{snapshot.room.name || gt("Untitled group chat")}</dd>
          </div>
          {snapshot.room.taskKey ? (
            <div>
              <dt className="text-xs text-muted-foreground">{gt("Group code")}</dt>
              <dd className="mt-1 font-mono text-xs">{snapshot.room.taskKey}</dd>
            </div>
          ) : null}
          <div>
            <dt className="text-xs text-muted-foreground">{gt("Group description")}</dt>
            <dd className="mt-1 whitespace-pre-wrap">
              {snapshot.room.description || gt("Not provided")}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{gt("Visibility")}</dt>
            <dd className="mt-1">
              {snapshot.room.visibility === "public"
                ? gt("Public group (colleagues can find and join)")
                : gt("Private group")}
            </dd>
          </div>
        </dl>
      )}

      <div className="mt-auto border-t border-border/60 pt-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">
              {isOwner ? gt("Dissolve group") : gt("Leave group")}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {isOwner
                ? gt("Dissolving stops task dispatch in the group and can't be undone")
                : gt("After leaving, you won't receive this group's messages")}
            </p>
          </div>
          <Button type="button" size="xs" variant="destructive-outline" onClick={onRequestDanger}>
            {isOwner ? gt("Dissolve group") : gt("Leave group")}
          </Button>
        </div>
      </div>
    </div>
  );
}
