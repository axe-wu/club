import {
  describeClubSkillShareCard,
  installClubSharedSkill,
  resolveClubSkillInstallEnvironment,
} from "@t3tools/client-runtime/club-skills";
import {
  AuthSettingsWriteScope,
  type ClubSkillConflictResolution,
  type EnvironmentId,
  type HubRoomAttachment,
  type HubSkillShareCard,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { formatBytes } from "../../lib/formatBytes";
import { clubSkillsEnvironment, unwrapClubSkillCommandResult } from "../../state/clubSkills";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { readClubHubAttachment } from "./clubHubClient";
import { ClubNativeText as Text } from "./ClubText";
import { useClubMobilePalette } from "./clubTheme";
import { CLUB_FONT_SIZE } from "./clubType";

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
  const palette = useClubMobilePalette();
  const { environments } = useWorkspaceState();
  const writableIds = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const installSkill = useAtomCommand(clubSkillsEnvironment.installSkill);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);

  const [installing, setInstalling] = useState(false);
  const [installedSlug, setInstalledSlug] = useState<string | null>(null);

  const runInstall = async (retry?: {
    readonly environmentId: EnvironmentId;
    readonly archiveBase64: string;
    readonly conflictResolution: ClubSkillConflictResolution;
    readonly customSlug?: string;
  }) => {
    if (installing) return;
    const environmentId = retry
      ? retry.environmentId
      : resolveClubSkillInstallEnvironment(
          environments.map((env) => ({
            environmentId: env.environmentId,
            enabled: env.isEnabled,
            connected: env.connectionState === "connected",
            writable: writableIds.has(env.environmentId),
          })),
        );
    setInstalling(true);
    const controller = new AbortController();
    const outcome = await installClubSharedSkill({
      card,
      environmentId,
      ...(retry ?? {
        hasAttachment: attachment !== null,
        readAttachmentBytes: () =>
          readClubHubAttachment({ roomId, attachmentId: attachment!.id }, controller.signal),
      }),
      installSkill: async (args) => unwrapClubSkillCommandResult(await installSkill(args)),
      refreshProviders: (envId) =>
        refreshProviders({ environmentId: envId, input: { fresh: true } }),
      resolve,
    }).finally(() => {
      setInstalling(false);
    });
    if (outcome.kind === "conflict") {
      Dialog.alert(outcome.title, outcome.description, [
        { text: outcome.skipLabel, style: "cancel" },
        {
          text: outcome.renameLabel,
          onPress: () =>
            void runInstall({
              environmentId: outcome.environmentId,
              archiveBase64: outcome.archiveBase64,
              conflictResolution: "rename",
              customSlug: outcome.suggestedSlug,
            }),
        },
        {
          text: outcome.overwriteLabel,
          style: "destructive",
          onPress: () =>
            void runInstall({
              environmentId: outcome.environmentId,
              archiveBase64: outcome.archiveBase64,
              conflictResolution: "overwrite",
            }),
        },
      ]);
      return;
    }
    if (outcome.kind === "installed" || outcome.kind === "partial") {
      setInstalledSlug(outcome.kind === "installed" ? outcome.slug : null);
    }
    Dialog.alert(outcome.title, "description" in outcome ? outcome.description : undefined);
  };

  const presentation = describeClubSkillShareCard(card, formatBytes, resolve);

  return (
    <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.hair }]}>
      <View style={styles.topRow}>
        <View style={[styles.iconWrap, { backgroundColor: palette.surfaceRaised }]}>
          <SymbolView name="wrench.and.screwdriver" size={14} tintColor={palette.unread} />
        </View>
        <View style={styles.titleBlock}>
          <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
            {presentation.title}
          </Text>
          <Text numberOfLines={1} style={[styles.meta, { color: palette.muted }]}>
            {presentation.metaText}
          </Text>
        </View>
      </View>

      {card.description ? (
        <Text numberOfLines={2} style={[styles.description, { color: palette.muted }]}>
          {card.description}
        </Text>
      ) : null}

      <View style={[styles.bottomRow, { borderTopColor: palette.hair }]}>
        <Text numberOfLines={1} style={[styles.source, { color: palette.muted }]}>
          {presentation.footerText}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={installing || !attachment}
          onPress={() => void runInstall()}
          style={[
            styles.installBtn,
            { backgroundColor: installedSlug ? palette.surfaceRaised : palette.unread },
          ]}
        >
          {installing ? (
            <ActivityIndicator size="small" color={palette.onStatus} />
          ) : (
            <Text
              style={[
                styles.installBtnText,
                { color: installedSlug ? palette.ink : palette.onStatus },
              ]}
            >
              {installedSlug ? gt("Installed") : gt("Install")}
            </Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 6,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 8,
    minWidth: 230,
  },
  topRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  iconWrap: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  titleBlock: { flex: 1, minWidth: 0, gap: 2 },
  title: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  meta: { fontSize: CLUB_FONT_SIZE.caption },
  description: { fontSize: CLUB_FONT_SIZE.footnote, lineHeight: 18 },
  bottomRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
  },
  source: { flex: 1, fontSize: CLUB_FONT_SIZE.caption },
  installBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    minWidth: 64,
    alignItems: "center",
    justifyContent: "center",
  },
  installBtnText: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
});
