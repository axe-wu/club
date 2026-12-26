import { useAtomValue } from "@effect/atom-react";
import {
  CLUB_OUTREACH_MAX_TURNS,
  canEditClubOutreach,
  canTerminateClubOutreach,
  clubOutreachDurationLabel,
  clubOutreachEndNote,
  clubOutreachOwnerBudgetLabel,
  clubOutreachRemainingTtlMinutes,
  clubOutreachStateLabel,
  clubOutreachThreadId,
  clubOutreachTone,
  collectOutreachDeliverables,
  isClubOutreachEnded,
} from "@t3tools/client-runtime/club-hub-outreach";
import type { HubMessage } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenSafeMarkdownUrl } from "../../lib/openExternalUrl";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { MobileOutreachDurationPicker } from "../threads/ClubOutreachCards";
import { ClubStandaloneMarkdownContent } from "../threads/AssistantMarkdown";
import { ClubHubMessageAttachments } from "./ClubHubRoomAttachments";
import { ClubAvatar } from "./ClubAvatarView";
import { useOutreachProfile } from "./useOutreachProfile";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import {
  clubHubOutreaches,
  getClubHubKnownAgent,
  hubMessageText,
  useClubHubOutreach,
  useClubHubOutreachRevision,
  useClubHubState,
} from "./clubHubClient";
import { loadClubOutreachTranscript } from "./clubOutreachTranscript";
import { useClubMobilePalette } from "./clubTheme";
import { useClubBackToList } from "./useClubBackToList";

const openOutreachMarkdownUrl = (href: string) => {
  void tryOpenSafeMarkdownUrl(href);
};

/**
 * The Owner's view of a sent-out agent: the live transcript, budget and state, and Terminate. The
 * Owner only watches here; there is no composer.
 */
export function ClubOutreachTaskScreen(props: { readonly outreachId: string }) {
  const backToList = useClubBackToList();
  const navigation = useNavigation();
  const { outreachId } = props;
  const gt = useGT();
  const m = useMessages();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const nowMs = useNowMinuteMs();
  const outreach = useClubHubOutreach(outreachId);
  const revision = useClubHubOutreachRevision();
  // 断线期间可能错过 outreach.updated；重连（含回前台重连）后重读外派与记录。
  const hubState = useClubHubState();
  const connected = hubState.status === "connected";
  const currentUserId = hubState.userId;
  const isReceiverOwner =
    outreach !== null && currentUserId !== null && outreach.ownerUserId !== currentUserId;
  const [transcript, setTranscript] = useState<{
    readonly outreachId: string;
    readonly messages: ReadonlyArray<HubMessage>;
  }>({ outreachId, messages: [] });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [terminating, setTerminating] = useState(false);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [editing, setEditing] = useState(false);
  const [editGoal, setEditGoal] = useState("");
  const [editMaxTurns, setEditMaxTurns] = useState("5");
  const [editTtlMinutes, setEditTtlMinutes] = useState(60);
  const [editTtlTouched, setEditTtlTouched] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const messages = transcript.outreachId === outreachId ? transcript.messages : [];
  // The paging base for refreshes; outreach updates, not new pages, trigger them.
  const transcriptRef = useRef(transcript);

  const threadShells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const localTask = threadShells.find((thread) => thread.id === clubOutreachThreadId(outreachId));
  const localOutreach = localTask?.club?.kind === "task" ? localTask.club.outreach : undefined;
  const agentId = outreach?.agentId ?? localTask?.club?.agentId;
  const agentName =
    (localTask && agentId
      ? configs.get(localTask.environmentId)?.settings.clubAgents[agentId]?.name
      : undefined) ??
    (agentId ? getClubHubKnownAgent(agentId)?.name : undefined) ??
    gt("Your agent");
  const legacyUserId =
    localOutreach && localOutreach.targetName === localOutreach.targetUserId
      ? localOutreach.targetUserId
      : undefined;
  const targetUserId =
    outreach?.targetKind === "agent" ? undefined : (outreach?.targetUserId ?? legacyUserId);
  const profile = useOutreachProfile(targetUserId);
  const targetName =
    profile?.name ?? localOutreach?.targetName ?? outreach?.targetAgentName ?? gt("Colleague");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the outreach for this task and again after a reconnect; later changes arrive as outreach.updated frames
  useEffect(() => {
    if (!connected) return;
    void clubHubOutreaches.read(outreachId).catch((error: unknown) => {
      setLoadError(error instanceof Error ? error.message : gt("Couldn't load the outreach"));
    });
  }, [connected, outreachId, gt]);

  // Each outreach update (including a colleague's new message) or reconnect starts a refresh;
  // only the newest refresh may write its result.
  const refreshKey = `${outreachId}:${revision}:${connected}`;
  const latestRefreshRef = useRef(refreshKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches transcript pages after the last loaded message whenever an outreach update arrives
  useEffect(() => {
    if (!connected) return;
    latestRefreshRef.current = refreshKey;
    const loaded = transcriptRef.current;
    const current = loaded.outreachId === outreachId ? loaded.messages : [];
    void loadClubOutreachTranscript(
      (afterSeq) => clubHubOutreaches.messages(outreachId, afterSeq),
      current,
    ).then(
      (next) => {
        if (latestRefreshRef.current !== refreshKey) return;
        transcriptRef.current = { outreachId, messages: next };
        setTranscript(transcriptRef.current);
      },
      (error: unknown) => {
        if (latestRefreshRef.current !== refreshKey) return;
        setLoadError(error instanceof Error ? error.message : gt("Couldn't load the chat"));
      },
    );
  }, [connected, outreachId, refreshKey, gt]);

  const confirmTerminate = () => {
    if (terminating) return;
    Dialog.confirm({
      title: gt("End this conversation?"),
      message: isReceiverOwner
        ? gt("End this conversation with {name} and revoke authorization?", { name: targetName })
        : gt("Your agent will say goodbye to {name} and stop. You'll get the conclusion so far.", {
            name: targetName,
          }),
      confirmText: gt("End chat"),
      destructive: true,
      onConfirm: () => {
        setTerminating(true);
        void clubHubOutreaches.terminate(outreachId).then(
          () => setTerminating(false),
          (error: unknown) => {
            setTerminating(false);
            Dialog.alert(
              gt("Couldn't end the conversation"),
              error instanceof Error ? error.message : gt("Please try again later."),
            );
          },
        );
      },
    });
  };

  const tone = outreach ? clubOutreachTone(outreach) : "running";
  const ended = outreach ? isClubOutreachEnded(outreach.state) : false;
  const endNote = outreach ? clubOutreachEndNote(outreach, m) : null;
  const canTerminate = outreach ? canTerminateClubOutreach(outreach) : false;
  const canEdit = outreach ? canEditClubOutreach(outreach, currentUserId) : false;
  const deliverables = collectOutreachDeliverables(
    outreach?.attachments,
    messages,
    outreach?.agentId,
  );
  const deliverableRoomId = outreach?.roomId ?? messages[0]?.roomId ?? null;

  const openEditor = () => {
    if (!outreach) return;
    setEditGoal(outreach.goal);
    setEditMaxTurns(
      String(
        Math.min(CLUB_OUTREACH_MAX_TURNS, Math.max(outreach.usedTurns + 1, outreach.maxTurns)),
      ),
    );
    setEditTtlMinutes(clubOutreachRemainingTtlMinutes(outreach.expiresAt, Date.now()));
    setEditTtlTouched(false);
    setEditing(true);
  };

  const saveEdit = () => {
    if (!outreach || savingEdit || !canEdit) return;
    const trimmedGoal = editGoal.trim();
    const trimmedTurns = editMaxTurns.trim();
    const parsedTurns = /^\d+$/u.test(trimmedTurns)
      ? Number.parseInt(trimmedTurns, 10)
      : Number.NaN;
    const minTurns = Math.min(CLUB_OUTREACH_MAX_TURNS, outreach.usedTurns + 1);
    if (!trimmedGoal) {
      Dialog.alert(gt("Fill in the goal first"));
      return;
    }
    if (
      !Number.isInteger(parsedTurns) ||
      parsedTurns < minTurns ||
      parsedTurns > CLUB_OUTREACH_MAX_TURNS
    ) {
      Dialog.alert(
        gt("Max rounds must be between {min} and {max}.", {
          min: minTurns,
          max: CLUB_OUTREACH_MAX_TURNS,
        }),
      );
      return;
    }
    const patch = {
      ...(trimmedGoal !== outreach.goal ? { goal: trimmedGoal } : {}),
      ...(parsedTurns !== outreach.maxTurns ? { maxTurns: parsedTurns } : {}),
      ...(editTtlTouched ? { ttlMs: editTtlMinutes * 60_000 } : {}),
    };
    if (Object.keys(patch).length === 0) {
      setEditing(false);
      return;
    }
    setSavingEdit(true);
    void clubHubOutreaches.update(outreach.id, patch).then(
      () => {
        setSavingEdit(false);
        setEditing(false);
      },
      (error: unknown) => {
        setSavingEdit(false);
        Dialog.alert(
          gt("Couldn't update settings"),
          error instanceof Error ? error.message : gt("Please try again later."),
        );
      },
    );
  };
  const stateColor =
    outreach?.state === "pending_approval"
      ? palette.muted
      : tone === "warning"
        ? palette.statusFailed
        : tone === "running"
          ? palette.statusRunning
          : tone === "done"
            ? palette.statusDone
            : palette.muted;

  return (
    <View style={[styles.screen, { backgroundColor: palette.canvas }]}>
      <AppBar
        title={gt("Outreach · {name}", { name: targetName })}
        surfaceColor={palette.canvas}
        onBackToList={backToList}
        subtitle={outreach ? clubOutreachStateLabel(outreach, m) : null}
        hideBottomBorder
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 96 }]}
      >
        <View
          style={[styles.summary, { backgroundColor: palette.surface, borderColor: palette.hair }]}
        >
          <View style={styles.row}>
            <View style={[styles.dot, { backgroundColor: stateColor }]} />
            <Text style={[styles.state, { color: palette.ink, flex: 1 }]}>
              {outreach ? clubOutreachStateLabel(outreach, m) : gt("Loading…")}
            </Text>
          </View>
          {outreach ? (
            editing && canEdit ? (
              <View style={styles.editBox}>
                <Text style={[styles.label, { color: palette.muted }]}>
                  {gt("Goal", { $context: "what the agent should achieve in the chat" })}
                </Text>
                <TextInput
                  multiline
                  value={editGoal}
                  editable={!savingEdit}
                  onChangeText={setEditGoal}
                  style={[
                    styles.input,
                    {
                      color: palette.ink,
                      borderColor: palette.hair,
                      backgroundColor: palette.canvas,
                    },
                  ]}
                />
                <Text style={[styles.label, { color: palette.muted }]}>
                  {gt("Max rounds ({min}–{max})", {
                    min: Math.min(CLUB_OUTREACH_MAX_TURNS, outreach.usedTurns + 1),
                    max: CLUB_OUTREACH_MAX_TURNS,
                  })}
                </Text>
                <TextInput
                  keyboardType="number-pad"
                  value={editMaxTurns}
                  editable={!savingEdit}
                  onChangeText={setEditMaxTurns}
                  style={[
                    styles.input,
                    {
                      color: palette.ink,
                      borderColor: palette.hair,
                      backgroundColor: palette.canvas,
                    },
                  ]}
                />
                <MobileOutreachDurationPicker
                  valueMinutes={editTtlMinutes}
                  label={gt("Remaining time: {duration}", {
                    duration: clubOutreachDurationLabel(editTtlMinutes, m),
                  })}
                  disabled={savingEdit}
                  onChange={(next) => {
                    setEditTtlMinutes(next);
                    setEditTtlTouched(true);
                  }}
                />
                {editTtlTouched ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {gt("Countdown will reset from now when saved.")}
                  </Text>
                ) : null}
                <View style={styles.editActions}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={savingEdit}
                    onPress={() => setEditing(false)}
                    style={[styles.editBtn, { borderColor: palette.hair }]}
                  >
                    <Text style={[styles.meta, { color: palette.muted }]}>{gt("Cancel")}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={savingEdit}
                    onPress={saveEdit}
                    style={[styles.editBtn, { borderColor: palette.ink }]}
                  >
                    <Text style={[styles.meta, { color: palette.ink, fontWeight: "600" }]}>
                      {savingEdit ? gt("Saving…") : gt("Save")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : canEdit ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Adjust goal, rounds, or time limit")}
                onPress={openEditor}
                style={({ pressed }) => [styles.editableBlock, { opacity: pressed ? 0.72 : 1 }]}
              >
                <Text style={[styles.body, { color: palette.ink }]}>{outreach.goal}</Text>
                <View style={styles.budgetRow}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {clubOutreachOwnerBudgetLabel(outreach, nowMs, m)}
                  </Text>
                  <SymbolView name="pencil" size={12} tintColor={palette.muted} />
                </View>
              </Pressable>
            ) : (
              <>
                {outreach.goal.trim() ? (
                  <Text style={[styles.body, { color: palette.ink }]} selectable>
                    {outreach.goal}
                  </Text>
                ) : null}
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {clubOutreachOwnerBudgetLabel(outreach, nowMs, m)}
                </Text>
              </>
            )
          ) : null}
          {deliverableRoomId && deliverables.length > 0 ? (
            <View style={styles.deliverables}>
              <Text style={[styles.label, { color: palette.muted }]}>
                {gt("Received files ({count})", { count: deliverables.length })}
              </Text>
              <ClubHubMessageAttachments
                roomId={deliverableRoomId}
                attachments={deliverables}
                hasText={false}
                onPressPreviewImage={setPreviewFile}
              />
            </View>
          ) : null}
          {ended ? (
            <View style={styles.conclusion}>
              <Text style={[styles.label, { color: palette.muted }]}>{gt("Conclusion")}</Text>
              {outreach?.summary?.trim() ? (
                <ClubStandaloneMarkdownContent
                  markdown={outreach.summary.trim()}
                  onLinkPress={openOutreachMarkdownUrl}
                />
              ) : (
                <Text style={[styles.body, { color: palette.ink }]} selectable>
                  {endNote || gt("No conclusion was generated.")}
                </Text>
              )}
              {outreach?.summary?.trim() && endNote ? (
                <Text style={[styles.meta, { color: palette.muted }]}>{endNote}</Text>
              ) : null}
              {outreach?.flagged ? (
                <Text style={[styles.meta, { color: palette.statusFailed }]} selectable>
                  {gt("Flagged: {reason}", { reason: outreach.flagged })}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>

        <Text style={[styles.section, { color: palette.muted }]}>
          {gt("Chat with {name} (view only)", { name: targetName })}
        </Text>
        {loadError !== null && messages.length === 0 ? (
          <Text style={[styles.meta, { color: palette.statusFailed }]}>{loadError}</Text>
        ) : null}
        {messages.map((message) => {
          const fromAgent =
            message.senderKind === "agent" && (!outreach || message.senderId === outreach.agentId);
          const counterpartName =
            outreach?.targetAgentId === message.senderId
              ? (outreach.targetAgentName ?? targetName)
              : message.senderId;
          const text = hubMessageText(message.body);
          return (
            <View
              key={message.seq}
              style={[styles.message, fromAgent ? styles.messageAgent : styles.messageTarget]}
            >
              {message.senderKind === "user" ? (
                <OutreachSender
                  senderId={message.senderId}
                  fallbackName={message.senderId === targetUserId ? targetName : message.senderId}
                />
              ) : message.senderKind === "agent" ? (
                <Text style={[styles.sender, { color: palette.muted }]}>
                  {fromAgent ? agentName : counterpartName}
                </Text>
              ) : null}
              <View
                style={[
                  styles.bubble,
                  {
                    backgroundColor: fromAgent ? palette.surface : palette.surfaceOverlay,
                    borderColor: palette.hair,
                  },
                ]}
              >
                {text.trim() ? (
                  <ClubStandaloneMarkdownContent
                    markdown={text}
                    onLinkPress={openOutreachMarkdownUrl}
                    userMessage={message.senderKind !== "agent"}
                  />
                ) : null}
                {message.attachments?.length ? (
                  <ClubHubMessageAttachments
                    roomId={message.roomId}
                    attachments={message.attachments}
                    hasText={Boolean(text.trim())}
                    onPressPreviewImage={setPreviewFile}
                  />
                ) : null}
              </View>
            </View>
          );
        })}
      </ScrollView>
      {canTerminate || outreach?.mode === "custody" ? (
        <View
          style={[
            styles.footer,
            {
              paddingBottom: Math.max(insets.bottom, 12),
              backgroundColor: palette.canvas,
              borderColor: palette.hair,
            },
          ]}
        >
          <Text style={[styles.footerHint, { color: palette.muted }]}>
            {outreach?.mode === "custody"
              ? gt("Excerpt from your direct chat with {name}", { name: targetName })
              : gt("You can watch but not speak in this chat.")}
          </Text>
          {outreach?.mode === "custody" ? (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                navigation.dispatch(StackActions.push("ClubHubRoom", { roomId: outreach.roomId }))
              }
              style={[styles.terminate, { borderColor: palette.hair }]}
            >
              <Text style={[styles.terminateLabel, { color: palette.ink }]}>{gt("Open DM")}</Text>
            </Pressable>
          ) : null}
          {canTerminate ? (
            <Pressable
              accessibilityRole="button"
              disabled={terminating}
              onPress={confirmTerminate}
              style={[
                styles.terminate,
                { borderColor: palette.statusFailed, opacity: terminating ? 0.5 : 1 },
              ]}
            >
              <Text style={[styles.terminateLabel, { color: palette.statusFailed }]}>
                {terminating
                  ? gt("Ending…")
                  : outreach?.mode === "custody"
                    ? gt("Take over")
                    : gt("End chat")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </View>
  );
}

function OutreachSender({ senderId, fallbackName }: { senderId: string; fallbackName: string }) {
  const profile = useOutreachProfile(senderId);
  const name = profile?.name ?? fallbackName;
  const palette = useClubMobilePalette();
  return (
    <View style={styles.row}>
      <ClubAvatar
        environmentId={null}
        avatarId={senderId}
        avatarUrl={profile?.avatarUrl ?? null}
        name={name}
        size={22}
      />
      <Text style={[styles.sender, { color: palette.muted, flexShrink: 1 }]}>{name}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 12, gap: 10 },
  summary: {
    gap: 6,
    padding: 14,
    borderRadius: 18,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  state: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  label: { fontSize: CLUB_FONT_SIZE.caption, marginTop: 4 },
  body: { fontSize: CLUB_FONT_SIZE.label, lineHeight: 20 },
  meta: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 17 },
  conclusion: { gap: 4, marginTop: 6 },
  deliverables: { gap: 6, marginTop: 4 },
  editableBlock: { gap: 4 },
  budgetRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  editBox: { gap: 8, marginTop: 4 },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: CLUB_FONT_SIZE.label,
  },
  editActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 },
  editBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  section: { fontSize: CLUB_FONT_SIZE.caption, marginTop: 8 },
  message: { gap: 3, maxWidth: "86%" },
  messageAgent: { alignSelf: "flex-start" },
  messageTarget: { alignSelf: "flex-end", alignItems: "flex-end" },
  sender: { fontSize: CLUB_FONT_SIZE.caption },
  bubble: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  footer: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerHint: { fontSize: CLUB_FONT_SIZE.caption, textAlign: "center" },
  terminate: {
    alignItems: "center",
    paddingVertical: 11,
    borderRadius: 22,
    borderWidth: 1,
  },
  terminateLabel: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "600" },
});
