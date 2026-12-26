import { clubMemberIdentifier } from "@t3tools/client-runtime/club-member-identifier";
import {
  CLUB_PRIVATE_MEMORY_MAX_BYTES,
  type ClubMemory,
  type ClubMemoryDreamStatus,
  DEFAULT_CLUB_MEMORY_DREAMING_SETTINGS,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages } from "gt-react";
import { useContext, useEffect, useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  InfoIcon,
  LaptopIcon,
  LogOutIcon,
  PencilIcon,
  RotateCwIcon,
  ShareIcon,
} from "lucide-react";

import ChatMarkdown from "../ChatMarkdown";
import { ClubAvatar } from "../../club/ClubAvatar";
import { ClubAccountContext } from "../../club/ClubAccountContext";
import {
  getClubHubOwnerMemory,
  putClubHubOwnerMemory,
  useClubHubOffline,
  useClubHubOwnerMemoryRevision,
  useClubHubState,
} from "../../club/clubHubStore";
import { getClubAuthBridge } from "../../club/webClubAuth";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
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
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { clubLearnEnvironment } from "../../state/clubLearn";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTarget,
} from "./settingsLayout";

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export function ClubAccountSettings() {
  const gt = useGT();
  const online = Boolean(import.meta.env.VITE_CLUB_HUB_URL);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const signOutRef = useSettingsSearchTarget<HTMLDivElement>("club-sign-out");

  async function logout() {
    const bridge = getClubAuthBridge();
    if (!bridge || logoutBusy) return;
    setLogoutBusy(true);
    setLogoutError(false);
    try {
      const result = await bridge.logoutClub();
      if (result.status !== "signed-out" || result.logoutPending) setLogoutError(true);
    } catch {
      setLogoutError(true);
    }
    setLogoutBusy(false);
  }

  return (
    <SettingsPageContainer>
      {online && <ClubProfileCard />}
      <ClubOwnerMemorySection />
      <ClubMemoryDreamingSection />

      {online && (
        <SettingsSection id="club-account-session" title={gt("Sign in")}>
          <AlertDialog open={logoutOpen} onOpenChange={setLogoutOpen}>
            <div
              id="club-sign-out"
              ref={signOutRef}
              tabIndex={-1}
              data-slot="settings-row"
              className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 sm:px-6"
            >
              <div className="flex min-w-0 items-center gap-3.5">
                <span
                  aria-hidden="true"
                  className="grid size-9 shrink-0 place-items-center rounded-lg border border-border/70 bg-muted/45 text-muted-foreground dark:bg-white/[0.04]"
                >
                  <LaptopIcon className="size-4" />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-medium text-foreground">
                    <T>Signed in on this machine</T>
                  </h3>
                </div>
              </div>
              <Button
                size="sm"
                variant="destructive-outline"
                onClick={() => {
                  setLogoutError(false);
                  setLogoutOpen(true);
                }}
              >
                <LogOutIcon className="size-3.5" />
                <T>Sign out</T>
              </Button>
            </div>

            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>Sign out?</T>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  <T>Signs out of Club on this machine only.</T>
                </AlertDialogDescription>
                {logoutError ? (
                  <p role="alert" className="text-sm text-destructive">
                    <T>Couldn't sign out. Try again.</T>
                  </p>
                ) : null}
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" disabled={logoutBusy} />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button variant="destructive" disabled={logoutBusy} onClick={() => void logout()}>
                  {logoutBusy ? gt("Signing out…") : gt("Sign out")}
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function ClubProfileCard() {
  const gt = useGT();
  const messages = useMessages();
  const user = useContext(ClubAccountContext);
  const hub = useClubHubState();
  const memberIdRef = useSettingsSearchTarget<HTMLDivElement>("club-member-id");
  const identifier = hub.userId ? clubMemberIdentifier(hub) : null;
  const identifierCode = identifier?.value ?? null;
  const isEmployeeCode = identifier?.kind === "employeeCode";
  const name = user?.name?.trim() || gt("Personal account");
  const [lastCopied, setLastCopied] = useState<"id" | "profile" | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<"id" | "profile">({
    onCopy: setLastCopied,
    onError: () =>
      toastManager.add(
        stackedThreadToast({ type: "error", title: messages(msg("Failed to copy")) }),
      ),
  });

  const copiedId = isCopied && lastCopied === "id";
  const copiedProfile = isCopied && lastCopied === "profile";

  const statusMeta =
    hub.status === "connected"
      ? {
          label: gt("Online"),
          dotClass: "bg-success",
        }
      : hub.status === "connecting"
        ? {
            label: gt("Connecting", { $context: "Club service connection status" }),
            dotClass: "bg-warning animate-pulse",
          }
        : {
            label: gt("Not connected"),
            dotClass: "bg-muted-foreground/45",
          };

  return (
    <SettingsSection id="club-account-profile" title={gt("Profile")} hideTitle>
      <div className="overflow-hidden rounded-[inherit]">
        <div className="bg-gradient-to-b from-foreground/[0.025] to-transparent px-5 py-5 sm:px-6 sm:py-6 dark:from-white/[0.03]">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-4">
              <ClubAvatar
                name={user?.name}
                avatarUrl={user?.avatarUrl}
                className="size-16 text-xl shadow-xs"
              />
              <div className="min-w-0">
                <h2 className="wrap-anywhere text-lg leading-tight font-semibold tracking-tight text-foreground sm:text-xl">
                  {name}
                </h2>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className={cn("size-1.5 rounded-full", statusMeta.dotClass)}
                    />
                    {statusMeta.label}
                  </span>
                </div>
              </div>
            </div>

            {identifierCode ? (
              <Button
                size="sm"
                variant="surface"
                className="self-start sm:self-center"
                onClick={() =>
                  copyToClipboard(
                    `${name}\n${
                      isEmployeeCode
                        ? gt("Employee number: {code}", { code: identifierCode })
                        : gt("Member ID: {id}", { id: identifierCode })
                    }`,
                    "profile",
                  )
                }
              >
                {copiedProfile ? (
                  <CheckIcon className="size-3.5 text-success-foreground" />
                ) : (
                  <ShareIcon className="size-3.5" />
                )}
                {copiedProfile ? gt("Copied") : gt("Copy profile card")}
              </Button>
            ) : null}
          </div>
        </div>

        <div
          id="club-member-id"
          ref={memberIdRef}
          tabIndex={-1}
          data-slot="settings-row"
          className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 bg-muted/25 px-5 py-4 sm:px-6 dark:bg-white/[0.02]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <span className="text-xs font-medium text-muted-foreground">
              {isEmployeeCode ? gt("Employee number") : gt("Member ID")}
            </span>
            {identifierCode ? (
              <button
                type="button"
                aria-label={isEmployeeCode ? gt("Copy employee number") : gt("Copy member ID")}
                onClick={() => copyToClipboard(identifierCode, "id")}
                className={cn(
                  "inline-flex cursor-pointer items-center rounded-lg border border-border/80 bg-background px-3 py-1 font-mono text-base font-semibold text-foreground tabular-nums shadow-2xs transition-colors hover:border-foreground/25 hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring dark:bg-white/[0.04] dark:hover:bg-white/[0.08]",
                  identifier?.kind === "memberId" ? "tracking-widest" : "tracking-normal",
                )}
              >
                {identifierCode}
              </button>
            ) : hub.status === "connecting" ? (
              <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                <span
                  aria-hidden="true"
                  className="inline-block h-6 w-24 animate-pulse rounded-md bg-muted"
                />
                <T>Syncing…</T>
              </span>
            ) : (
              <span className="text-sm text-muted-foreground">
                <T>Not available right now</T>
              </span>
            )}
          </div>

          {identifierCode ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => copyToClipboard(identifierCode, "id")}
            >
              {copiedId ? (
                <CheckIcon className="size-3.5 text-success-foreground" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
              {copiedId
                ? gt("Copied")
                : isEmployeeCode
                  ? gt("Copy employee number")
                  : gt("Copy member ID")}
            </Button>
          ) : null}
        </div>
      </div>
    </SettingsSection>
  );
}

function ClubOwnerMemorySection() {
  const gt = useGT();
  const messages = useMessages();
  const hub = useClubHubState();
  const hubOffline = useClubHubOffline();
  const hubAvailable = !hubOffline && hub.userId !== null;
  const ownerMemoryRevision = useClubHubOwnerMemoryRevision();
  const [reloadNonce, setReloadNonce] = useState(0);
  const accountScope = hub.userId ? `${hub.url ?? ""}:${hub.userId}` : "";
  const fetchKey =
    hub.status === "connected" && accountScope
      ? `${accountScope}:${ownerMemoryRevision}:${reloadNonce}`
      : "";
  const [loadedState, setLoadedState] = useState<{
    readonly key: string;
    readonly accountScope: string;
    readonly memory: ClubMemory | null;
    readonly error: string | null;
  }>({ key: "", accountScope: "", memory: null, error: null });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [editingVersion, setEditingVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictMemory, setConflictMemory] = useState<ClubMemory | null>(null);

  const sameAccountLoaded = accountScope !== "" && loadedState.accountScope === accountScope;
  const memory = sameAccountLoaded ? loadedState.memory : null;
  const loadError = sameAccountLoaded ? loadedState.error : null;
  const loading = fetchKey !== "" && loadedState.key !== fetchKey;
  const load = () => setReloadNonce((n) => n + 1);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 进入账号设置或 Hub 重连后拉取最新 Owner 记忆。
  useEffect(() => {
    if (!fetchKey || !accountScope) return;
    let active = true;
    void getClubHubOwnerMemory()
      .then((next) => {
        if (active) setLoadedState({ key: fetchKey, accountScope, memory: next, error: null });
      })
      .catch((reason) => {
        if (active) {
          setLoadedState((prev) => ({
            key: fetchKey,
            accountScope,
            memory: prev.accountScope === accountScope ? prev.memory : null,
            error:
              reason instanceof Error
                ? reason.message
                : messages(msg("Couldn't load Owner memory")),
          }));
        }
      });
    return () => {
      active = false;
    };
  }, [fetchKey, accountScope, messages]);

  const startEdit = () => {
    setDraft(memory?.content ?? "");
    setEditingVersion(memory?.version ?? 0);
    setSaveError(null);
    setConflictMemory(null);
    setEditing(true);
  };

  const save = async () => {
    if (saving || memory === null) return;
    if (utf8Bytes(draft) > CLUB_PRIVATE_MEMORY_MAX_BYTES) {
      setSaveError(
        messages(msg("Content exceeds the {limit} KB limit"), {
          limit: Math.round(CLUB_PRIVATE_MEMORY_MAX_BYTES / 1024),
        }),
      );
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const outcome = await putClubHubOwnerMemory({
        content: draft,
        expectedVersion: editingVersion,
      });
      if (!outcome.ok) {
        setLoadedState({ key: fetchKey, accountScope, memory: outcome.memory, error: null });
        setEditingVersion(outcome.memory.version);
        setConflictMemory(outcome.memory);
        setSaveError(
          messages(
            msg("{message} (Your draft was kept. Review the latest version, then save again.)"),
            { message: outcome.message },
          ),
        );
        return;
      }
      setLoadedState({ key: fetchKey, accountScope, memory: outcome.memory, error: null });
      setEditingVersion(outcome.memory.version);
      setConflictMemory(null);
      setEditing(false);
    } catch (reason) {
      setSaveError(
        reason instanceof Error ? reason.message : messages(msg("Couldn't save. Try again later.")),
      );
    } finally {
      setSaving(false);
    }
  };

  const maxKb = Math.round(CLUB_PRIVATE_MEMORY_MAX_BYTES / 1024);
  const usedKb = (utf8Bytes(editing ? draft : (memory?.content ?? "")) / 1024).toFixed(1);

  return (
    <SettingsSection
      id="club-owner-memory"
      title={gt("Owner memory")}
      titleAction={
        <Popover>
          <PopoverTrigger
            render={<Button size="icon-micro" variant="ghost-muted" aria-label={gt("Details")} />}
          >
            <InfoIcon className="size-3.5" />
          </PopoverTrigger>
          <PopoverPopup width="md" padding="compact">
            <T>
              Your long-term habits and communication preferences. All your Agents read them
              automatically in sessions you start, synced across devices.
            </T>
          </PopoverPopup>
        </Popover>
      }
      headerAction={
        <div className="flex items-center gap-2">
          {memory !== null ? (
            <span className="text-xs text-muted-foreground">
              {usedKb} / {maxKb} KB
            </span>
          ) : null}
          {!editing && hub.status === "connected" ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={loading}
              onClick={() => void load()}
            >
              <RotateCwIcon className="size-3 shrink-0" aria-hidden="true" />
              <T>Refresh</T>
            </Button>
          ) : null}
          {!editing && memory !== null ? (
            <Button type="button" size="xs" variant="outline" onClick={startEdit}>
              <PencilIcon className="size-3 shrink-0" aria-hidden="true" />
              <T>Edit</T>
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="space-y-3 px-5 py-4 sm:px-6">
        {editing ? (
          <div className="flex flex-col gap-2">
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={10}
              placeholder={gt(
                "Record your personal habits, communication requirements, and long-term preferences (Markdown)",
              )}
              aria-label={gt("Edit Owner memory")}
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
                    {gt("Latest server version (v{version})", {
                      version: conflictMemory.version,
                    })}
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
                    <T>Use latest version</T>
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
                <T>Cancel</T>
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={saving || hub.status !== "connected"}
                onClick={() => void save()}
              >
                <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
                {saving ? gt("Saving…", { $context: "save button busy label" }) : gt("Save")}
              </Button>
            </div>
          </div>
        ) : !hubAvailable && memory === null ? (
          <p className="text-sm text-muted-foreground">
            <T>Connect to the Club service to view and edit Owner memory.</T>
          </p>
        ) : loadError && memory === null ? (
          <p role="alert" className="text-xs text-destructive">
            {loadError}
          </p>
        ) : memory === null ? (
          <p className="text-sm text-muted-foreground">
            <T>Reading…</T>
          </p>
        ) : !memory.content.trim() ? (
          <div className="space-y-2">
            {loadError ? (
              <p role="alert" className="text-xs text-destructive">
                {loadError}
              </p>
            ) : null}
            <p className="text-sm text-muted-foreground">
              <T>No Owner memory yet</T>
            </p>
          </div>
        ) : (
          <div className="border-t border-border/60 pt-3 text-sm">
            {loadError ? (
              <p role="alert" className="mb-2 text-xs text-destructive">
                {loadError}
              </p>
            ) : null}
            <ChatMarkdown text={memory.content} cwd={undefined} />
          </div>
        )}
      </div>
    </SettingsSection>
  );
}

const DREAM_AUTO_VALUE = "__auto__";

function ClubMemoryDreamingSection() {
  const environmentId = usePrimaryEnvironmentId();
  if (!environmentId) return null;
  return <ClubMemoryDreamingSectionContent environmentId={environmentId} />;
}

function ClubMemoryDreamingSectionContent({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const getDreamStatus = useAtomCommand(clubLearnEnvironment.getMemoryDreamStatus, {
    label: "club memory dream status",
    reportFailure: false,
    reportDefect: false,
  });
  const runMemoryDream = useAtomCommand(clubLearnEnvironment.runMemoryDream, {
    label: "club memory dream run",
    reportFailure: false,
    reportDefect: false,
  });

  const [status, setStatus] = useState<ClubMemoryDreamStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [runningManual, setRunningManual] = useState(false);
  const [runFeedback, setRunFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const dreamSettings = settings?.clubMemoryDreaming ?? DEFAULT_CLUB_MEMORY_DREAMING_SETTINGS;
  const clubAgents = settings?.clubAgents ?? {};
  const agentEntries = Object.entries(clubAgents).toSorted(([, a], [, b]) =>
    a.name.localeCompare(b.name),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 切入账户设置后拉取当前值班 Agent 与状态。
  useEffect(() => {
    let active = true;
    void getDreamStatus({ environmentId, input: {} }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") {
        setStatus(result.value);
        setStatusError(null);
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setStatusError(failure instanceof Error ? failure.message : String(failure));
      }
    });
    return () => {
      active = false;
    };
  }, [environmentId, getDreamStatus]);

  if (!settings) return null;

  const effectiveEnabled =
    status?.effectiveEnabled ??
    (dreamSettings.enabled === null ? agentEntries.length > 0 : dreamSettings.enabled);
  const selectValue =
    dreamSettings.selectionMode === "manual" && dreamSettings.agentId
      ? dreamSettings.agentId
      : DREAM_AUTO_VALUE;

  const updateDreaming = async (
    patch: Partial<{
      enabled: boolean | null;
      selectionMode: "auto" | "manual";
      agentId: string | null;
    }>,
  ) => {
    if (saving) return;
    setSaving(true);
    setRunFeedback(null);
    try {
      await updateSettings({ clubMemoryDreaming: patch });
      const next = await getDreamStatus({ environmentId, input: {} });
      if (next._tag === "Success") {
        setStatus(next.value);
        setStatusError(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async () => {
    if (runningManual || status?.running) return;
    setRunningManual(true);
    setRunFeedback(null);
    setStatusError(null);
    try {
      const result = await runMemoryDream({ environmentId, input: {} });
      if (result._tag === "Success") {
        setStatus(result.value.status);
        setRunFeedback(result.value.message);
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setStatusError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      setRunningManual(false);
    }
  };

  const autoLabel =
    status?.selectionMode === "auto" && status.resolvedAgentName
      ? gt("Auto (current: {agent})", { agent: status.resolvedAgentName })
      : gt("Auto (by recent activity)");

  const statusDescription = status?.unavailableReason
    ? status.unavailableReason
    : status?.lastDreamAt
      ? status.resolvedAgentName
        ? gt("Last dream: {time} · On duty: {agent}", {
            time: new Date(status.lastDreamAt).toLocaleString(),
            agent: status.resolvedAgentName,
          })
        : gt("Last dream: {time}", {
            time: new Date(status.lastDreamAt).toLocaleString(),
          })
      : status?.resolvedAgentName
        ? gt("Not run yet · On duty: {agent}", { agent: status.resolvedAgentName })
        : gt("Memory dreaming has not run yet");

  return (
    <SettingsSection id="club-memory-dreaming" title={gt("Memory dreaming")}>
      <SettingsRow
        title={gt("Enable memory dreaming")}
        description={gt(
          "Quietly scans recurring cross-session preferences and cleans up memory when idle, always via confirmation cards. Turning it off stays off.",
        )}
        control={
          <Switch
            checked={effectiveEnabled}
            disabled={saving}
            aria-label={gt("Enable memory dreaming")}
            onCheckedChange={(checked) => {
              void updateDreaming({ enabled: checked });
            }}
          />
        }
      />
      {effectiveEnabled ? (
        <SettingsRow
          title={gt("Dreaming agent")}
          description={gt(
            "Only one on-duty agent dreams at a time. Auto mode switches to your most active agent if the previous one goes unused.",
          )}
          control={
            <Select
              value={selectValue}
              disabled={saving}
              onValueChange={(value) => {
                if (!value || value === DREAM_AUTO_VALUE) {
                  void updateDreaming({ selectionMode: "auto", agentId: null });
                } else {
                  void updateDreaming({ selectionMode: "manual", agentId: value });
                }
              }}
            >
              <SelectTrigger aria-label={gt("Dreaming agent")} className="w-52">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={DREAM_AUTO_VALUE}>{autoLabel}</SelectItem>
                {agentEntries.map(([id, agent]) => (
                  <SelectItem key={id} value={id}>
                    {agent.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      <SettingsRow
        title={gt("Status")}
        description={statusDescription}
        control={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={
              !effectiveEnabled ||
              runningManual ||
              status?.running ||
              status?.resolution !== "ready"
            }
            onClick={() => void handleRunNow()}
          >
            <RotateCwIcon
              className={cn(
                "size-3 shrink-0",
                (runningManual || status?.running) && "animate-spin",
              )}
              aria-hidden="true"
            />
            {runningManual || status?.running ? gt("Organizing…") : gt("Organize now")}
          </Button>
        }
      />
      {runFeedback || statusError || status?.lastError ? (
        <div className="border-t border-border/60 px-5 py-3 text-xs sm:px-6">
          {runFeedback ? <p className="text-muted-foreground">{runFeedback}</p> : null}
          {statusError || status?.lastError ? (
            <p role="alert" className="text-destructive">
              {statusError ?? status?.lastError}
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsSection>
  );
}
