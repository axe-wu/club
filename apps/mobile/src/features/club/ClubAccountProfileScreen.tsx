import { useAtomValue } from "@effect/atom-react";
import { clubMemberIdentifier } from "@t3tools/client-runtime/club-member-identifier";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  CLUB_PRIVATE_MEMORY_MAX_BYTES,
  type ClubMemory,
  type ClubMemoryDreamStatus,
  DEFAULT_CLUB_MEMORY_DREAMING_SETTINGS,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useEffect, useState } from "react";
import { Platform, Pressable, StyleSheet, Switch, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text, ClubTextInput as TextInput } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import * as Dialog from "../../components/ui/Dialog";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { ClubAvatarPickerModal } from "./ClubAgentProfileScreen";
import { ClubAvatar } from "./ClubAvatarView";
import {
  getClubHubOwnerMemory,
  putClubHubOwnerMemory,
  useClubHubOwnerMemoryRevision,
  useClubHubState,
} from "./clubHubClient";
import { refreshClubProfile, updateClubProfile, useClubAccountAuth } from "./clubAccountAuth";
import { useClubMobilePalette } from "./clubTheme";
import { useEnvironmentsWithScope } from "../../state/session";
import { clubRequestsEnvironment } from "../../state/clubRequests";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";

export function ClubAccountProfileScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const clubAccount = useClubAccountAuth();
  const hub = useClubHubState();
  const user = clubAccount.session?.user ?? null;

  const [avatarOpen, setAvatarOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"id" | "card" | null>(null);
  const ownerMemoryRevision = useClubHubOwnerMemoryRevision();
  const [ownerMemoryState, setOwnerMemoryState] = useState<{
    readonly key: string;
    readonly memory: ClubMemory | null;
  }>({ key: "", memory: null });
  const [editingMemory, setEditingMemory] = useState(false);
  const [draftMemory, setDraftMemory] = useState("");
  const [editingMemoryVersion, setEditingMemoryVersion] = useState(0);
  const [savingMemory, setSavingMemory] = useState(false);
  const [conflictOwnerMemory, setConflictOwnerMemory] = useState<ClubMemory | null>(null);

  const memoryFetchKey = hub.status === "connected" ? `connected:${ownerMemoryRevision}` : "";
  const ownerMemory = ownerMemoryState.memory;
  const loadingMemory = memoryFetchKey !== "" && ownerMemoryState.key !== memoryFetchKey;

  const sessionToken = clubAccount.session?.token ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch latest user profile and employee code when entering profile screen
  useEffect(() => {
    if (!sessionToken) return;
    void refreshClubProfile().catch(() => undefined);
  }, [sessionToken]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch latest owner memory when entering profile screen or after realtime update
  useEffect(() => {
    if (!memoryFetchKey) return;
    let active = true;
    void getClubHubOwnerMemory()
      .then((next) => {
        if (active) setOwnerMemoryState({ key: memoryFetchKey, memory: next });
      })
      .catch(() => {
        if (active) setOwnerMemoryState((prev) => ({ key: memoryFetchKey, memory: prev.memory }));
      });
    return () => {
      active = false;
    };
  }, [memoryFetchKey]);

  const handleSaveOwnerMemory = async () => {
    if (savingMemory || ownerMemory === null) return;
    if (new TextEncoder().encode(draftMemory).byteLength > CLUB_PRIVATE_MEMORY_MAX_BYTES) {
      Dialog.alert(
        gt("Content too long"),
        gt("Owner memory is limited to {size} KB.", {
          size: Math.round(CLUB_PRIVATE_MEMORY_MAX_BYTES / 1024),
        }),
      );
      return;
    }
    setSavingMemory(true);
    let outcome: Awaited<ReturnType<typeof putClubHubOwnerMemory>> | null = null;
    try {
      outcome = await putClubHubOwnerMemory({
        content: draftMemory,
        expectedVersion: editingMemoryVersion,
      });
    } catch (error) {
      Dialog.alert(
        gt("Couldn't save"),
        error instanceof Error ? error.message : gt("Try again later."),
      );
    }
    setSavingMemory(false);
    if (!outcome) return;
    if (!outcome.ok) {
      setOwnerMemoryState({ key: memoryFetchKey, memory: outcome.memory });
      setEditingMemoryVersion(outcome.memory.version);
      setConflictOwnerMemory(outcome.memory);
      Dialog.alert(
        gt("Updated on another device"),
        gt("{message}. Your draft was kept. Check the latest version below, then save again.", {
          message: outcome.message,
        }),
      );
      return;
    }
    setOwnerMemoryState({ key: memoryFetchKey, memory: outcome.memory });
    setEditingMemoryVersion(outcome.memory.version);
    setConflictOwnerMemory(null);
    setEditingMemory(false);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  const userDescription = user?.description ?? "";
  const displayName = user?.name.trim() || gt("Personal account");
  const identifier = user ? clubMemberIdentifier(user) : null;
  const identifierValue = identifier?.value ?? null;
  const isEmployeeCode = identifier?.kind === "employeeCode";

  const statusMeta =
    hub.status === "connected"
      ? { label: gt("Online"), color: palette.statusDone }
      : hub.status === "connecting"
        ? {
            label: gt("Connecting", { $context: "Club service connection status" }),
            color: palette.statusWaiting,
          }
        : { label: gt("Not connected"), color: palette.muted };

  const startEditing = () => {
    if (!user) return;
    setDraftName(user.name);
    setDraftDescription(userDescription);
    setEditing(true);
  };

  const handleCopy = async (text: string, key: "id" | "card") => {
    const ok = await tryCopyTextWithHaptic(text, {
      target: key === "id" ? (isEmployeeCode ? "employee code" : "member ID") : "card",
    });
    if (ok) setCopiedKey(key);
  };

  const handleSaveProfile = async () => {
    const trimmedName = draftName.trim();
    if (!trimmedName) {
      Dialog.alert(gt("Enter a name"), gt("Name can't be empty."));
      return;
    }
    setSaving(true);
    let errorMessage: string | null = null;
    try {
      await updateClubProfile({
        name: trimmedName,
        description: draftDescription.trim(),
      });
    } catch (error) {
      errorMessage =
        error instanceof Error ? error.message : gt("Couldn't save your profile. Try again later.");
    }
    setSaving(false);
    if (errorMessage) {
      Dialog.alert(gt("Couldn't save"), errorMessage);
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setEditing(false);
  };

  const handleSelectAvatar = async (avatarUrl: string) => {
    setSaving(true);
    let errorMessage: string | null = null;
    try {
      await updateClubProfile({ avatarUrl });
    } catch (error) {
      errorMessage =
        error instanceof Error
          ? error.message
          : gt("Couldn't change your avatar. Try again later.");
    }
    setSaving(false);
    if (errorMessage) {
      Dialog.alert(gt("Couldn't change avatar"), errorMessage);
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setAvatarOpen(false);
  };

  const handleSignOut = () => {
    Dialog.confirm({
      title: gt("Sign out?"),
      message: gt(
        "Signing out removes the machine connections linked to this account, along with their local drafts and unsent messages. Machines you added manually aren't affected.",
      ),
      confirmText: gt("Sign out"),
      cancelText: gt("Cancel"),
      destructive: true,
      onConfirm: () => {
        void clubAccount.signOut().then(() => {
          if (navigation.canGoBack()) navigation.goBack();
        });
      },
    });
  };

  return (
    <View style={[styles.screen, { backgroundColor: palette.canvas }]}>
      <AppBar title={gt("Profile")} surfaceColor={palette.canvas} hideBottomBorder />
      <NativeScrollView
        style={{ backgroundColor: palette.canvas }}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: Math.max(insets.bottom, 24) + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {!user ? (
          <View style={styles.emptyBox}>
            <Text style={[styles.emptyTitle, { color: palette.ink }]}>
              {gt("Not signed in", { $context: "profile empty state title" })}
            </Text>
            <Text style={[styles.emptySub, { color: palette.muted }]}>
              {gt("Go back to Settings and sign in first.")}
            </Text>
          </View>
        ) : (
          <>
            <View style={styles.heroBlock}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Change profile picture")}
                disabled={saving}
                onPress={() => setAvatarOpen(true)}
                style={styles.avatarButton}
              >
                <ClubAvatar
                  environmentId={null}
                  avatarId={user.id}
                  avatarUrl={user.avatarUrl}
                  name={displayName}
                  size={84}
                  fontSize={32}
                />
                <View
                  style={[
                    styles.avatarBadge,
                    { backgroundColor: palette.surface, borderColor: palette.hair },
                  ]}
                >
                  <SymbolView name="camera" size={13} tintColor={palette.ink} />
                </View>
              </Pressable>

              <Text style={[styles.displayName, { color: palette.ink }]}>{displayName}</Text>

              <View style={styles.metaBadges}>
                <View style={styles.onlineChip}>
                  <View style={[styles.statusDot, { backgroundColor: statusMeta.color }]} />
                  <Text style={[styles.badgeText, { color: palette.muted }]}>
                    {statusMeta.label}
                  </Text>
                </View>
              </View>
            </View>

            {identifierValue ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <View style={styles.idCardRow}>
                  <View style={styles.idCopyBlock}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                      {isEmployeeCode ? gt("Employee number") : gt("Member ID")}
                    </Text>
                    <Text
                      selectable
                      style={[
                        styles.memberIdText,
                        identifier?.kind === "memberId" && styles.memberIdCodeTracking,
                        { color: palette.ink },
                      ]}
                    >
                      {identifierValue}
                    </Text>
                  </View>
                  <View style={styles.idActionRow}>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={
                        Platform.OS === "android" ? { top: 8, bottom: 8 } : { top: 6, bottom: 6 }
                      }
                      onPress={() => void handleCopy(identifierValue, "id")}
                      style={[styles.outlinePill, { borderColor: palette.hair }]}
                    >
                      <SymbolView
                        name={copiedKey === "id" ? "checkmark" : "doc.on.doc"}
                        size={13}
                        tintColor={copiedKey === "id" ? palette.statusDone : palette.ink}
                      />
                      <Text style={[styles.outlinePillLabel, { color: palette.ink }]}>
                        {copiedKey === "id"
                          ? gt("Copied")
                          : isEmployeeCode
                            ? gt("Copy employee number")
                            : gt("Copy member ID")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={
                        Platform.OS === "android" ? { top: 8, bottom: 8 } : { top: 6, bottom: 6 }
                      }
                      onPress={() =>
                        void handleCopy(
                          `${displayName}\n${
                            isEmployeeCode
                              ? gt("Employee number: {code}", { code: identifierValue })
                              : gt("Member ID: {id}", { id: identifierValue })
                          }`,
                          "card",
                        )
                      }
                      style={[styles.outlinePill, { borderColor: palette.hair }]}
                    >
                      <Text style={[styles.outlinePillLabel, { color: palette.ink }]}>
                        {copiedKey === "card" ? gt("Copied") : gt("Copy card")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            ) : null}

            <View
              style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.hair }]}
            >
              <View style={styles.rowBetween}>
                <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                  {gt("Basic info")}
                </Text>
                {!editing ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={startEditing}
                    style={styles.inlineAction}
                  >
                    <Text style={[styles.inlineActionLabel, { color: palette.statusRunning }]}>
                      {gt("Edit")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {editing ? (
                <View style={styles.editorStack}>
                  <View style={styles.fieldGroup}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Name")}</Text>
                    <TextInput
                      accessibilityLabel={gt("Your name")}
                      value={draftName}
                      onChangeText={setDraftName}
                      maxLength={128}
                      placeholder={gt("Enter a display name")}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.textInput,
                        {
                          color: palette.ink,
                          backgroundColor: palette.canvas,
                          borderColor: palette.hair,
                        },
                      ]}
                    />
                  </View>

                  <View style={styles.fieldGroup}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Bio")}</Text>
                    <TextInput
                      accessibilityLabel={gt("Bio")}
                      multiline
                      maxLength={200}
                      value={draftDescription}
                      onChangeText={setDraftDescription}
                      placeholder={gt(
                        "Introduce yourself, what you're working on, or how you like to communicate…",
                      )}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.textArea,
                        {
                          color: palette.ink,
                          backgroundColor: palette.canvas,
                          borderColor: palette.hair,
                        },
                      ]}
                    />
                    <Text style={[styles.counterText, { color: palette.muted }]}>
                      {`${draftDescription.length} / 200`}
                    </Text>
                  </View>

                  <View style={styles.editorActions}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={saving}
                      onPress={() => setEditing(false)}
                      style={[styles.secondaryButton, { borderColor: palette.hair }]}
                    >
                      <Text style={[styles.secondaryLabel, { color: palette.ink }]}>
                        {gt("Cancel")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={saving}
                      onPress={() => void handleSaveProfile()}
                      style={[
                        styles.primaryButton,
                        { backgroundColor: palette.ink, opacity: saving ? 0.55 : 1 },
                      ]}
                    >
                      <Text style={[styles.primaryLabel, { color: palette.canvas }]}>
                        {saving
                          ? gt("Saving…", { $context: "save button while saving" })
                          : gt("Save")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={styles.detailList}>
                  <View style={styles.detailRow}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Name")}</Text>
                    <Text style={[styles.detailValue, { color: palette.ink }]}>{displayName}</Text>
                  </View>
                  <View style={styles.detailRow}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Bio")}</Text>
                    <Text
                      style={[
                        styles.detailValue,
                        { color: userDescription ? palette.ink : palette.muted },
                      ]}
                    >
                      {userDescription || gt("No bio")}
                    </Text>
                  </View>
                </View>
              )}
            </View>

            <View
              style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.hair }]}
            >
              <View style={styles.rowBetween}>
                <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                  {gt("Owner memory")}
                </Text>
                {!editingMemory && ownerMemory !== null ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setDraftMemory(ownerMemory.content);
                      setEditingMemoryVersion(ownerMemory.version);
                      setConflictOwnerMemory(null);
                      setEditingMemory(true);
                    }}
                    style={styles.inlineAction}
                  >
                    <Text style={[styles.inlineActionLabel, { color: palette.statusRunning }]}>
                      {gt("Edit")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {hub.status !== "connected" ? (
                <Text style={[styles.detailValue, { color: palette.muted }]}>
                  {gt("Connect to Club to view and edit Owner memory.")}
                </Text>
              ) : editingMemory ? (
                <View style={styles.editorStack}>
                  <TextInput
                    accessibilityLabel={gt("Edit Owner memory")}
                    multiline
                    value={draftMemory}
                    onChangeText={setDraftMemory}
                    placeholder={gt(
                      "Note your personal habits, communication preferences, and long-term requirements…",
                    )}
                    placeholderTextColor={palette.muted}
                    style={[
                      styles.textArea,
                      {
                        color: palette.ink,
                        backgroundColor: palette.canvas,
                        borderColor: palette.hair,
                        minHeight: 132,
                      },
                    ]}
                  />
                  {conflictOwnerMemory ? (
                    <View
                      style={[
                        styles.detailList,
                        {
                          borderTopColor: palette.hair,
                          borderTopWidth: StyleSheet.hairlineWidth,
                          paddingTop: 10,
                        },
                      ]}
                    >
                      <View style={styles.rowBetween}>
                        <Text style={[styles.fieldLabel, { color: palette.statusFailed }]}>
                          {gt("Latest version on server (v{version})", {
                            version: conflictOwnerMemory.version,
                          })}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            setDraftMemory(conflictOwnerMemory.content);
                            setConflictOwnerMemory(null);
                          }}
                          style={styles.inlineAction}
                        >
                          <Text
                            style={[styles.inlineActionLabel, { color: palette.statusRunning }]}
                          >
                            {gt("Use latest version")}
                          </Text>
                        </Pressable>
                      </View>
                      <Text selectable style={[styles.detailValue, { color: palette.muted }]}>
                        {conflictOwnerMemory.content || gt("(Empty document)")}
                      </Text>
                    </View>
                  ) : null}
                  <View style={styles.editorActions}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={savingMemory}
                      onPress={() => {
                        setConflictOwnerMemory(null);
                        setEditingMemory(false);
                      }}
                      style={[styles.secondaryButton, { borderColor: palette.hair }]}
                    >
                      <Text style={[styles.secondaryLabel, { color: palette.ink }]}>
                        {gt("Cancel")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={savingMemory}
                      onPress={() => void handleSaveOwnerMemory()}
                      style={[styles.primaryButton, { backgroundColor: palette.ink }]}
                    >
                      <Text style={[styles.primaryLabel, { color: palette.canvas }]}>
                        {savingMemory
                          ? gt("Saving…", { $context: "save button while saving" })
                          : gt("Save")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : loadingMemory && ownerMemory === null ? (
                <Text style={[styles.detailValue, { color: palette.muted }]}>
                  {gt("Loading…", { $context: "reading Owner memory" })}
                </Text>
              ) : !ownerMemory?.content.trim() ? (
                <Text style={[styles.detailValue, { color: palette.muted }]}>
                  {gt(
                    "No Owner memory yet. All your agents read it automatically in sessions you start.",
                  )}
                </Text>
              ) : (
                <Text selectable style={[styles.detailValue, { color: palette.ink }]}>
                  {ownerMemory.content}
                </Text>
              )}
            </View>

            <ClubMobileMemoryDreamingCard palette={palette} />

            <Pressable
              accessibilityRole="button"
              disabled={clubAccount.busy}
              onPress={handleSignOut}
              style={({ pressed }) => [
                styles.signOutButton,
                {
                  backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                  borderColor: palette.hair,
                },
              ]}
            >
              <Text style={[styles.signOutLabel, { color: palette.statusFailed }]}>
                {gt("Sign out")}
              </Text>
            </Pressable>

            <ClubAvatarPickerModal
              visible={avatarOpen}
              environmentId={null}
              agentId={user.id}
              agentName={displayName}
              currentAvatarUrl={user.avatarUrl}
              saving={saving}
              onClose={() => setAvatarOpen(false)}
              onSelect={handleSelectAvatar}
            />
          </>
        )}
      </NativeScrollView>
    </View>
  );
}

function ClubMobileMemoryDreamingCard({
  palette,
}: {
  readonly palette: ReturnType<typeof useClubMobilePalette>;
}) {
  const { environments } = useWorkspaceState();
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const primaryEnv =
    environments.find(
      (env) => env.connectionState === "connected" && writable.has(env.environmentId),
    ) ?? null;
  if (!primaryEnv) return null;
  return (
    <ClubMobileMemoryDreamingCardBody environmentId={primaryEnv.environmentId} palette={palette} />
  );
}

function ClubMobileMemoryDreamingCardBody({
  environmentId,
  palette,
}: {
  readonly environmentId: EnvironmentId;
  readonly palette: ReturnType<typeof useClubMobilePalette>;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const getDreamStatus = useAtomCommand(clubRequestsEnvironment.getMemoryDreamStatus, {
    reportFailure: false,
  });
  const runMemoryDream = useAtomCommand(clubRequestsEnvironment.runMemoryDream, {
    reportFailure: false,
  });

  const [status, setStatus] = useState<ClubMemoryDreamStatus | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const dreamSettings =
    config?.settings.clubMemoryDreaming ?? DEFAULT_CLUB_MEMORY_DREAMING_SETTINGS;
  const clubAgents = config?.settings.clubAgents ?? {};
  const agentEntries = Object.entries(clubAgents).sort(([, a], [, b]) =>
    a.name.localeCompare(b.name),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 同步当前环境的记忆做梦状态与值班 Agent。
  useEffect(() => {
    let active = true;
    void getDreamStatus({ environmentId, input: {} }).then((result) => {
      if (active && result._tag === "Success") {
        setStatus(result.value);
      }
    });
    return () => {
      active = false;
    };
  }, [environmentId, getDreamStatus]);

  const effectiveEnabled =
    status?.effectiveEnabled ??
    (dreamSettings.enabled === null ? agentEntries.length > 0 : dreamSettings.enabled);

  const patchDreaming = async (
    patch: Partial<{
      enabled: boolean | null;
      selectionMode: "auto" | "manual";
      agentId: string | null;
    }>,
  ) => {
    setFeedback(null);
    await updateSettings({ environmentId, input: { patch: { clubMemoryDreaming: patch } } });
    const next = await getDreamStatus({ environmentId, input: {} });
    if (next._tag === "Success") {
      setStatus(next.value);
    }
  };

  const handleRunNow = async () => {
    if (busy || status?.running) return;
    setBusy(true);
    setFeedback(null);
    const result = await runMemoryDream({ environmentId, input: {} });
    if (result._tag === "Success") {
      setStatus(result.value.status);
      setFeedback(result.value.message);
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setFeedback(failure instanceof Error ? failure.message : String(failure));
    }
    setBusy(false);
  };

  const handlePickAgent = () => {
    Dialog.choose(gt("Choose dreaming agent"), [
      {
        text: gt("Auto (by recent activity)"),
        onPress: () => void patchDreaming({ selectionMode: "auto", agentId: null }),
      },
      ...agentEntries.map(([id, agent]) => ({
        text: agent.name,
        onPress: () => void patchDreaming({ selectionMode: "manual", agentId: id }),
      })),
    ]);
  };

  const selectedLabel =
    dreamSettings.selectionMode === "manual" && dreamSettings.agentId
      ? (clubAgents[dreamSettings.agentId]?.name ?? gt("Deleted"))
      : status?.resolvedAgentName
        ? gt("Auto ({agent})", { agent: status.resolvedAgentName })
        : gt("Auto");
  const canRunNow = effectiveEnabled && !busy && !status?.running && status?.resolution === "ready";
  const statusText = status?.unavailableReason
    ? status.unavailableReason
    : status?.lastDreamAt
      ? gt("Last dream: {time}", { time: new Date(status.lastDreamAt).toLocaleString() })
      : gt("Not run yet");

  return (
    <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.hair }]}>
      <View style={styles.rowBetween}>
        <Text style={[styles.sectionTitle, { color: palette.ink }]}>{gt("Memory dreaming")}</Text>
        <Switch
          value={effectiveEnabled}
          onValueChange={(value) => {
            void patchDreaming({ enabled: value });
          }}
        />
      </View>
      <Text style={[styles.detailValue, { color: palette.muted }]}>
        {gt(
          "Quietly finds recurring preferences and cleans up memory when idle, always via confirmation cards. Turning it off stays off.",
        )}
      </Text>
      {effectiveEnabled ? (
        <View style={styles.rowBetween}>
          <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Dreaming agent")}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={handlePickAgent}
            style={styles.inlineAction}
          >
            <Text style={[styles.inlineActionLabel, { color: palette.statusRunning }]}>
              {selectedLabel}
            </Text>
          </Pressable>
        </View>
      ) : null}
      <View style={styles.rowBetween}>
        <Text style={[styles.detailValue, { color: palette.muted, flex: 1 }]}>{statusText}</Text>
        <Pressable
          accessibilityRole="button"
          disabled={!canRunNow}
          onPress={() => void handleRunNow()}
          style={[styles.inlineAction, !canRunNow && { opacity: 0.45 }]}
        >
          <Text style={[styles.inlineActionLabel, { color: palette.statusRunning }]}>
            {busy || status?.running ? gt("Organizing…") : gt("Organize now")}
          </Text>
        </Pressable>
      </View>
      {feedback ? (
        <Text style={[styles.detailValue, { color: palette.muted }]}>{feedback}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  scrollContent: { paddingHorizontal: 16, paddingTop: 12, gap: 16 },
  emptyBox: { alignItems: "center", justifyContent: "center", paddingVertical: 64, gap: 8 },
  emptyTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  emptySub: { fontSize: CLUB_FONT_SIZE.footnote },
  heroBlock: { alignItems: "center", gap: 10, paddingVertical: 8 },
  avatarButton: { position: "relative" },
  avatarBadge: {
    position: "absolute",
    right: 0,
    bottom: 0,
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  displayName: { fontSize: CLUB_FONT_SIZE.title, fontWeight: "700" },
  metaBadges: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  badgeText: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "500" },
  onlineChip: { flexDirection: "row", alignItems: "center", gap: 5 },
  statusDot: { width: 7, height: 7, borderRadius: 3.5 },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 12,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  idCardRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
  },
  idCopyBlock: { flex: 1, minWidth: 0, gap: 4 },
  memberIdText: {
    fontFamily: "Menlo",
    fontSize: CLUB_FONT_SIZE.headline,
    fontWeight: "700",
    letterSpacing: 0.2,
  },
  memberIdCodeTracking: {
    letterSpacing: 1.5,
  },
  idActionRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  outlinePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  outlinePillLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  sectionTitle: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "700" },
  inlineAction: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 6,
    justifyContent: "center",
  },
  inlineActionLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  detailList: { gap: 14 },
  detailRow: { gap: 4 },
  fieldGroup: { gap: 6 },
  fieldLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  detailValue: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 22 },
  editorStack: { gap: 12 },
  textInput: {
    minHeight: 42,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: CLUB_FONT_SIZE.body,
  },
  textArea: {
    minHeight: 96,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: CLUB_FONT_SIZE.footnote,
    textAlignVertical: "top",
  },
  counterText: { fontSize: CLUB_FONT_SIZE.micro, textAlign: "right" },
  editorActions: { flexDirection: "row", justifyContent: "flex-end", gap: 10 },
  secondaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  primaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 18,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  signOutButton: {
    minHeight: 48,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },
  signOutLabel: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
});
