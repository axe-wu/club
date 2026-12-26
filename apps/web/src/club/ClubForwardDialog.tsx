import {
  buildClubForwardSections,
  clubForwardTargetKey,
  describeClubForwardPayload,
  type ClubForwardBatchResult,
  type ClubForwardCandidate,
  type ClubForwardOwnAgentSource,
  type ClubForwardPayload,
  type ClubForwardSectionKind,
  type ClubForwardTarget,
} from "@t3tools/client-runtime/club-forward";
import { AuthSettingsWriteScope, type HubLocalRoomSummary, type HubUser } from "@t3tools/contracts";
import {
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  FileCode2Icon,
  SearchIcon,
  XIcon,
  WrenchIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../components/ui/dialog";
import { cn } from "../lib/utils";
import { useQuietThreadShells, useServerConfigs } from "../state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "../state/environments";
import { useDebouncedValue } from "../state/queries";
import { useEnvironmentsWithScope } from "../state/session";
import { ClubAvatar, ClubGroupAvatar } from "./ClubAvatar";
import { DIRECTORY_PAGE_SIZE, formatClubHubError } from "./ClubGroupMemberPicker";
import { searchClubHubUsers, useClubHubRooms, useClubHubState } from "./clubHubStore";

function useForwardOwnAgents(): ReadonlyArray<ClubForwardOwnAgentSource> {
  const configs = useServerConfigs();
  const threads = useQuietThreadShells();
  const connected = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const owned = useEnvironmentsWithScope(
    [...configs.keys()].map((environmentId) => ({ environmentId })),
    AuthSettingsWriteScope,
  );

  const connectedSet = new Set(connected);
  const dmLastActive = new Map<string, number>();
  for (const thread of threads) {
    if (thread.club?.kind !== "dm" || thread.deletedAt || thread.linkOrigin !== null) continue;
    const key = `${thread.environmentId}:${thread.club.agentId}`;
    const ms = Date.parse(thread.updatedAt);
    if (Number.isFinite(ms) && ms > (dmLastActive.get(key) ?? 0)) {
      dmLastActive.set(key, ms);
    }
  }

  const entries: ClubForwardOwnAgentSource[] = [];
  for (const [environmentId, config] of configs) {
    if (!owned.has(environmentId) || !connectedSet.has(environmentId)) continue;
    const environmentLabel = environments.find(
      (item) => item.environmentId === environmentId,
    )?.label;
    for (const [agentId, agent] of Object.entries(config.settings.clubAgents)) {
      if (!agent.modelSelection) continue;
      const lastActiveAtMs = dmLastActive.get(`${environmentId}:${agentId}`);
      entries.push({
        environmentId,
        agentId,
        agent,
        ...(environmentLabel ? { environmentLabel } : {}),
        ...(lastActiveAtMs !== undefined ? { lastActiveAtMs } : {}),
      });
    }
  }
  return entries;
}

function ForwardTargetAvatar({
  target,
  roomsById,
}: {
  readonly target: ClubForwardTarget;
  readonly roomsById: ReadonlyMap<string, HubLocalRoomSummary>;
}) {
  if (target.kind === "own_agent") {
    return (
      <ClubAvatar
        avatarId={target.agentId}
        name={target.name}
        avatarUrl={target.avatarUrl}
        size={34}
      />
    );
  }
  if (target.kind === "room" && target.roomKind === "group") {
    const room = roomsById.get(target.roomId);
    return <ClubGroupAvatar members={room?.members ?? []} size={34} gap={1} />;
  }
  return (
    <ClubAvatar
      avatarId={target.kind === "user" ? target.userId : target.roomId}
      name={target.name}
      avatarUrl={target.avatarUrl}
      size={34}
      shape="rounded"
    />
  );
}

export interface ClubForwardDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly payload: ClubForwardPayload | null;
  readonly onSend: (input: {
    readonly targets: ReadonlyArray<ClubForwardTarget>;
    readonly note: string;
    readonly payload: ClubForwardPayload;
  }) => Promise<ClubForwardBatchResult | void>;
  /** Optional custom compact preview row in the right footer. */
  readonly renderPreview?: (payload: ClubForwardPayload) => ReactNode;
  /** Optional detail preview content shown when the user clicks the preview row. */
  readonly renderPreviewDetail?: (payload: ClubForwardPayload) => ReactNode;
}

function ClubForwardDialogBody({
  payload,
  onClose,
  onSend,
  onSendingChange,
  renderPreview,
  renderPreviewDetail,
}: {
  readonly payload: ClubForwardPayload;
  readonly onClose: () => void;
  readonly onSend: ClubForwardDialogProps["onSend"];
  readonly onSendingChange: (sending: boolean) => void;
  readonly renderPreview?: ClubForwardDialogProps["renderPreview"];
  readonly renderPreviewDetail?: ClubForwardDialogProps["renderPreviewDetail"];
}) {
  const gt = useGT();
  const hubState = useClubHubState();
  const rooms = useClubHubRooms();
  const ownAgents = useForwardOwnAgents();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ClubForwardTarget[]>([]);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [directoryState, setDirectoryState] = useState<{
    readonly key: string;
    readonly accountScope: string;
    readonly users: ReadonlyArray<HubUser>;
    readonly error: string | null;
  }>({ key: "", accountScope: "", users: [], error: null });

  const typed = query.normalize("NFKC").trim();
  const debouncedQuery = useDebouncedValue(typed, 180);
  const accountScope = hubState.userId ? `${hubState.url ?? ""}:${hubState.userId}` : "";
  const requestKey = accountScope ? `${accountScope}:${debouncedQuery}` : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search input when mounted
  useEffect(() => {
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Hub colleague directory while the forward dialog is open
  useEffect(() => {
    if (hubState.status !== "connected" || !accountScope) return;
    let cancelled = false;
    void searchClubHubUsers({ q: debouncedQuery, limit: DIRECTORY_PAGE_SIZE + 2 }).then(
      (users) => {
        if (cancelled) return;
        setDirectoryState({ key: requestKey, accountScope, users, error: null });
      },
      (reason: unknown) => {
        if (cancelled) return;
        setDirectoryState({
          key: requestKey,
          accountScope,
          users: [],
          error: formatClubHubError(reason, gt("Couldn't load colleagues")),
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hubState.status, accountScope, debouncedQuery, requestKey, gt]);

  const roomsById = new Map(rooms.map((room) => [room.id, room]));
  const selectedKeys = new Set(selected.map((target) => clubForwardTargetKey(target)));
  const sameAccountDirectory = accountScope !== "" && directoryState.accountScope === accountScope;
  const searchingDirectory =
    hubState.status === "connected" && accountScope !== "" && directoryState.key !== requestKey;
  const sections = buildClubForwardSections({
    rooms,
    users: hubState.status === "connected" && sameAccountDirectory ? directoryState.users : [],
    ownAgents,
    currentUserId: hubState.userId,
    query: debouncedQuery,
  });
  const summary = describeClubForwardPayload(payload);

  const toggleTarget = (candidate: ClubForwardCandidate) => {
    if (sending) return;
    setError(null);
    if (selectedKeys.has(candidate.key)) {
      setSelected((prev) => prev.filter((item) => clubForwardTargetKey(item) !== candidate.key));
    } else {
      setSelected((prev) => [...prev, candidate.target]);
    }
  };

  const removeTarget = (targetKey: string) => {
    if (sending) return;
    setSelected((prev) => prev.filter((item) => clubForwardTargetKey(item) !== targetKey));
  };

  const sectionLabel = (kind: ClubForwardSectionKind): string => {
    switch (kind) {
      case "recent":
        return gt("Recent chats");
      case "own_agent":
        return gt("My Agents");
      case "group":
        return gt("Groups");
      case "colleague":
        return gt("Colleagues");
    }
  };

  const handleConfirmSend = async () => {
    if (selected.length === 0 || sending) return;
    setSending(true);
    onSendingChange(true);
    setError(null);
    try {
      const result = await onSend({ targets: selected, note: note.trim(), payload });
      if (result && result.failed.length > 0) {
        const failedNames = result.failed.map((item) => `${item.name}（${item.error ?? "失败"}）`);
        if (result.succeeded.length > 0) {
          const failedKeys = new Set(result.failed.map((item) => item.key));
          setSelected((prev) => prev.filter((item) => failedKeys.has(clubForwardTargetKey(item))));
          setError(
            gt("Sent to {ok}, failed for {failed}", {
              ok: result.succeeded.length,
              failed: failedNames.join("、"),
            }),
          );
        } else {
          setError(failedNames.join("、"));
        }
        return;
      }
      onClose();
    } catch (reason) {
      setError(formatClubHubError(reason, gt("Couldn't forward")));
    } finally {
      setSending(false);
      onSendingChange(false);
    }
  };

  return (
    <div className="grid h-[min(540px,82vh)] min-h-[420px] grid-cols-1 sm:grid-cols-2">
      {/* Left column: Search + multi-select recipient list */}
      <div className="flex min-h-0 flex-col border-b border-border/70 bg-muted/35 sm:border-r sm:border-b-0">
        <div className="p-3.5 pb-2.5">
          <div className="relative flex items-center">
            <SearchIcon
              className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={gt("Search")}
              aria-label={gt("Search recipients")}
              data-club-forward-search=""
              className="h-8 w-full rounded-md border border-border/70 bg-background pr-7 pl-8 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
            />
            {query ? (
              <button
                type="button"
                aria-label={gt("Clear search")}
                onClick={() => setQuery("")}
                className="absolute right-2 grid size-4 place-items-center rounded-full text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-club-forward-candidates="">
          {directoryState.error ? (
            <p className="px-2 py-1.5 text-xs text-destructive">{directoryState.error}</p>
          ) : null}
          {sections.length === 0 ? (
            <p className="px-3 py-8 text-center text-xs text-muted-foreground">
              {searchingDirectory
                ? gt("Searching…")
                : debouncedQuery
                  ? gt("No matching recipients")
                  : gt("No recipients available")}
            </p>
          ) : (
            sections.map((section) => (
              <div key={section.kind} className="mb-2">
                <div className="px-2.5 py-1.5 text-xs font-medium text-muted-foreground">
                  {sectionLabel(section.kind)}
                </div>
                <div className="space-y-0.5">
                  {section.items.map((candidate) => {
                    const checked = selectedKeys.has(candidate.key);
                    return (
                      <button
                        key={candidate.key}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        data-club-forward-candidate={candidate.key}
                        onClick={() => toggleTarget(candidate)}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-background/80",
                          checked && "bg-background/70",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "grid size-[18px] shrink-0 place-items-center rounded-full border transition-colors",
                            checked
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-muted-foreground/45 bg-transparent",
                          )}
                        >
                          {checked ? <CheckIcon className="size-3" strokeWidth={2.5} /> : null}
                        </span>
                        <ForwardTargetAvatar target={candidate.target} roomsById={roomsById} />
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-sm text-foreground">
                              {candidate.title}
                            </span>
                            {candidate.memberCount !== undefined ? (
                              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                                ({candidate.memberCount})
                              </span>
                            ) : null}
                            {candidate.target.kind === "own_agent" ? (
                              <BotIcon
                                className="size-3.5 shrink-0 text-primary"
                                // oxlint-disable-next-line t3code/no-untranslated-copy -- "Agent" is a fixed Club product term
                                aria-label="Agent"
                              />
                            ) : null}
                          </span>
                          {candidate.subtitle ? (
                            <span className="block truncate text-xs text-muted-foreground">
                              {candidate.subtitle}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Right column: Send To + selected list + preview + note + actions */}
      <div className="flex min-h-0 flex-col bg-popover">
        <div className="flex items-center justify-between px-4 pt-3.5 pb-2">
          <span className="text-sm font-medium text-foreground">{gt("Send To")}</span>
          {selected.length > 0 ? (
            <span className="text-xs text-muted-foreground tabular-nums">
              {gt("{count} selected", { count: selected.length })}
            </span>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2" data-club-forward-selected="">
          {selected.length === 0 ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
              {gt("Select chats, colleagues, groups, or your Agents on the left")}
            </div>
          ) : (
            <div className="space-y-1">
              {selected.map((target) => {
                const key = clubForwardTargetKey(target);
                return (
                  <div
                    key={key}
                    className="group flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-muted/50"
                  >
                    <ForwardTargetAvatar target={target} roomsById={roomsById} />
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                      {target.name}
                    </span>
                    <button
                      type="button"
                      aria-label={gt("Remove {name}", { name: target.name })}
                      onClick={() => removeTarget(key)}
                      className="grid size-5 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Bottom footer: preview summary + optional detail drawer + note input + Cancel/Send */}
        <div className="border-t border-border/70 px-4 pt-2.5 pb-3.5">
          <div className="mb-2.5">
            <button
              type="button"
              data-club-forward-preview-trigger=""
              onClick={() => setPreviewExpanded((current) => !current)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1 py-1 text-left transition-colors hover:bg-muted/60"
            >
              <span className="min-w-0 flex-1">
                {renderPreview ? (
                  renderPreview(payload)
                ) : (
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    {payload.kind === "skill" ? (
                      <WrenchIcon className="size-3.5 shrink-0 text-primary" />
                    ) : (
                      <FileCode2Icon className="size-3.5 shrink-0" />
                    )}
                    <span className="shrink-0 font-medium text-foreground/85">
                      [{summary.kindLabel}]
                    </span>
                    <span className="min-w-0 truncate text-muted-foreground">{summary.title}</span>
                  </span>
                )}
              </span>
              <ChevronRightIcon
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform",
                  previewExpanded && "rotate-90",
                )}
              />
            </button>
            {previewExpanded ? (
              <div
                data-club-forward-preview-detail=""
                className="mt-1.5 max-h-32 overflow-y-auto rounded-lg border border-border/70 bg-muted/35 p-2.5 text-xs text-muted-foreground"
              >
                {renderPreviewDetail ? (
                  renderPreviewDetail(payload)
                ) : (
                  <div className="space-y-1">
                    <div className="font-medium text-foreground">{summary.title}</div>
                    {summary.subtitle ? (
                      <p className="leading-relaxed whitespace-pre-wrap">{summary.subtitle}</p>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
          </div>

          <input
            type="text"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void handleConfirmSend();
              }
            }}
            placeholder={gt("Attach a message")}
            aria-label={gt("Attach a message")}
            data-club-forward-note=""
            disabled={sending}
            className="mb-3 h-9 w-full rounded-lg border border-border/80 bg-background px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
          />

          {error ? (
            <p role="alert" className="mb-2.5 text-xs text-destructive">
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-w-24"
              disabled={sending}
              onClick={onClose}
            >
              {gt("Cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              className="min-w-24"
              data-club-forward-send=""
              disabled={selected.length === 0 || sending}
              onClick={() => void handleConfirmSend()}
            >
              {sending
                ? gt("Sending…")
                : selected.length > 1
                  ? gt("Send ({count})", { count: selected.length })
                  : gt("Send")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Unified dual-pane Forward modal across Desktop/Web (aligned with WeChat desktop reference).
 * Left column: Search + circular multi-select across Recent Chats / My Agents / Groups / Colleagues.
 * Right column: Selected recipients ("Send To") + clickable preview summary + note input + Cancel / Send.
 */
export function ClubForwardDialog({
  open,
  onOpenChange,
  payload,
  onSend,
  renderPreview,
  renderPreviewDetail,
}: ClubForwardDialogProps) {
  const gt = useGT();
  const [sending, setSending] = useState(false);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => (!sending ? onOpenChange(nextOpen) : undefined)}
    >
      <DialogPopup
        showCloseButton={false}
        className="w-[min(720px,92vw)] max-w-none overflow-hidden"
        data-club-forward-dialog=""
      >
        <DialogTitle className="sr-only">{gt("Forward")}</DialogTitle>
        {open && payload ? (
          <ClubForwardDialogBody
            payload={payload}
            onClose={() => onOpenChange(false)}
            onSend={onSend}
            onSendingChange={setSending}
            renderPreview={renderPreview}
            renderPreviewDetail={renderPreviewDetail}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
