import { clubMemberIdentifier } from "@t3tools/client-runtime/club-member-identifier";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { T, useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { ClubNativeText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { usePaneRole } from "../../components/ui/Pane";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useWorkspaceState } from "../../state/workspace";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection, SettingsSidebarContext } from "../settings/components/SettingsSection";
import { ClubAvatar } from "./ClubAvatarView";
import { useClubEnvironmentUpdateOverview } from "./clubDesktopUpdates";
import { clubComputerUpdatesBadgeText } from "./clubMachineCardText";
import { ClubCompactTabHeader } from "./ClubCompactTabHeader";
import { clubCompactTabHeaderOptions } from "./clubHeader";
import { presentClubAuthOutcome } from "./clubAccountAlert";
import {
  connectClubComputerPairingUrl,
  readClubSavedEnvironments,
  runInteractiveClubComputerSync,
} from "./clubAccountAutoConnect";
import { useClubAccountAuth } from "./clubAccountAuth";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";

export function ClubSettingsScreen() {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const inSidebar = usePaneRole() === "sidebar";
  const iosVersion = Platform.OS === "ios" ? Number.parseInt(String(Platform.Version), 10) : 0;
  const scrollEdgeEffects =
    Platform.OS === "ios" && !inSidebar
      ? {
          top: iosVersion >= 26 ? ("soft" as const) : ("automatic" as const),
          bottom: iosVersion >= 26 ? ("soft" as const) : ("automatic" as const),
          left: "hidden" as const,
          right: "hidden" as const,
        }
      : undefined;
  return (
    <View style={[styles.screen, { backgroundColor: palette.canvas }]}>
      <NativeStackScreenOptions
        optionsVersion={[palette.canvas, palette.ink, gt, inSidebar]}
        options={{
          ...clubCompactTabHeaderOptions({
            identifier: "club-settings-title",
            title: gt("Settings"),
            palette,
          }),
          ...(scrollEdgeEffects ? { scrollEdgeEffects } : {}),
        }}
      />
      <ClubCompactTabHeader title={gt("Settings")} palette={palette} />
      <NativeScrollView
        style={{ backgroundColor: palette.canvas }}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[
          styles.scrollContent,
          {
            paddingBottom: inSidebar
              ? Math.max(insets.bottom, 24) + 24
              : Math.max(insets.bottom, 24) + 96,
          },
        ]}
      >
        <ClubSettingsMenu />
      </NativeScrollView>
      {Platform.OS === "ios" && !inSidebar && insets.bottom >= 60 ? (
        <View pointerEvents="none" style={[styles.bottomScrim, { height: insets.bottom + 12 }]}>
          <Svg width="100%" height="100%">
            <Defs>
              <LinearGradient id="clubSettingsBottomScrim" x1="0" y1="0" x2="0" y2="1">
                <Stop offset="0" stopColor={palette.canvas} stopOpacity="0" />
                <Stop offset="0.24" stopColor={palette.canvas} stopOpacity="0.92" />
                <Stop offset="0.48" stopColor={palette.canvas} stopOpacity="1" />
                <Stop offset="1" stopColor={palette.canvas} stopOpacity="1" />
              </LinearGradient>
            </Defs>
            <Rect x="0" y="0" width="100%" height="100%" fill="url(#clubSettingsBottomScrim)" />
          </Svg>
        </View>
      ) : null}
    </View>
  );
}

/**
 * The Club Settings list beside the open page in Android's split view. It shares the phone
 * list's menu so both show the same Club groups.
 */
export function ClubSettingsSidebar(props: { readonly selected: string | null }) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  return (
    <SettingsSidebarContext value={{ selected: props.selected }}>
      <SettingsScreen title={gt("Settings")} workspaceRoot>
        <ScrollView
          style={{ backgroundColor: palette.canvas }}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: Math.max(insets.bottom, 24) + 24 },
          ]}
        >
          <ClubSettingsMenu />
        </ScrollView>
      </SettingsScreen>
    </SettingsSidebarContext>
  );
}

function ClubSettingsMenu() {
  const selectDetail = useSelectWorkspaceDetail();
  const gt = useGT();
  const messages = useMessages();
  const palette = useClubMobilePalette();
  const clubAccount = useClubAccountAuth();
  const { environments } = useWorkspaceState();

  const user = clubAccount.session?.user ?? null;
  const updateOverview = useClubEnvironmentUpdateOverview();
  const connectedCount = environments.filter(
    (entry) => entry.isEnabled && entry.connectionState === "connected",
  ).length;
  const totalCount = environments.length;
  const baseComputerSummary =
    totalCount === 0
      ? gt("Not linked")
      : clubAccount.hubUrl && !user
        ? gt("Paused", { $context: "short status in Machines settings row when signed out" })
        : connectedCount > 0
          ? gt("{connected}/{total} online", { connected: connectedCount, total: totalCount })
          : gt("{count, plural, one {{count} offline} other {{count} offline}}", {
              count: totalCount,
            });
  const updateBadgeText =
    updateOverview.summaryBadge === null
      ? null
      : clubComputerUpdatesBadgeText(updateOverview.summaryBadge, messages);
  const computerSummary =
    updateBadgeText === null
      ? baseComputerSummary
      : totalCount > 0 && !(clubAccount.hubUrl && !user)
        ? gt("{summary} · {badge}", { summary: baseComputerSummary, badge: updateBadgeText })
        : updateBadgeText;

  const handleSignIn = async () => {
    const outcome = await clubAccount.signInAndConnect(
      readClubSavedEnvironments,
      connectClubComputerPairingUrl,
    );
    presentClubAuthOutcome(outcome);
  };

  const handleSync = async () => {
    await runInteractiveClubComputerSync({
      refreshComputers: (options) =>
        clubAccount.refreshComputers(
          readClubSavedEnvironments,
          connectClubComputerPairingUrl,
          options,
        ),
      readSavedEnvironments: readClubSavedEnvironments,
      confirm: Dialog.confirm,
      alert: Dialog.alert,
    });
  };

  const userDescription = user?.description?.trim() ?? "";
  const profileSubtitle = user
    ? userDescription || clubMemberIdentifier(user)?.value || gt("Signed in")
    : gt("Sign in to sync machines & groups");

  return (
    <>
      {clubAccount.hubUrl ? (
        user ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Open profile {name}", { name: user.name })}
            onPress={() => selectDetail({ name: "ClubAccountProfile", params: undefined })}
            style={({ pressed }) => [
              styles.accountCard,
              {
                backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                borderColor: palette.hair,
              },
            ]}
          >
            <ClubAvatar
              environmentId={null}
              avatarId={user.id}
              avatarUrl={user.avatarUrl}
              name={user.name}
              size={48}
              fontSize={19}
            />
            <View style={styles.accountInfo}>
              <Text numberOfLines={1} style={[styles.accountTitle, { color: palette.ink }]}>
                {user.name}
              </Text>
              <Text numberOfLines={1} style={[styles.accountDetail, { color: palette.muted }]}>
                {profileSubtitle}
              </Text>
            </View>
            <SymbolView name="chevron.right" size={14} tintColor={palette.muted} />
          </Pressable>
        ) : (
          <View
            style={[
              styles.accountCard,
              { backgroundColor: palette.surface, borderColor: palette.hair },
            ]}
          >
            <View style={styles.accountInfo}>
              <Text style={[styles.accountTitle, { color: palette.ink }]}>
                <T>Personal account</T>
              </Text>
              <Text style={[styles.accountDetail, { color: palette.muted }]}>
                {profileSubtitle}
              </Text>
              {clubAccount.lastError ? (
                <Text style={[styles.accountError, { color: palette.statusFailed }]}>
                  {clubAccount.lastError}
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              disabled={clubAccount.busy}
              onPress={() => void handleSignIn()}
              style={styles.actionButton}
            >
              <Text style={[styles.actionText, { color: palette.statusRunning }]}>
                {clubAccount.busy ? gt("Signing in…") : gt("Sign in")}
              </Text>
            </Pressable>
          </View>
        )
      ) : null}

      <View style={styles.sections}>
        <SettingsSection title={gt("Agents and machines")}>
          <SettingsRow
            icon="desktopcomputer"
            label={gt("Machines")}
            value={computerSummary}
            valuePosition="trailing"
            target="SettingsEnvironments"
          />
          {user ? (
            <Pressable
              accessibilityRole="button"
              disabled={clubAccount.busy}
              onPress={() => void handleSync()}
              style={({ pressed }) => [
                styles.syncRow,
                {
                  backgroundColor: pressed ? palette.surfaceRaised : "transparent",
                },
              ]}
            >
              <SymbolView name="arrow.clockwise" size={17} tintColor={palette.statusRunning} />
              <Text style={[styles.syncRowLabel, { color: palette.statusRunning }]}>
                {clubAccount.busy ? gt("Syncing your machines…") : gt("Sync your machines")}
              </Text>
            </Pressable>
          ) : null}
          <SettingsRow icon="robot" label={gt("Providers")} target="SettingsProviderAccounts" />
          <SettingsRow
            icon="chart.bar.xaxis"
            label={gt("Quota and usage")}
            target="SettingsUsage"
          />
          <SettingsRow icon="clock" label={gt("Scheduled tasks")} target="SettingsScheduledTasks" />
        </SettingsSection>

        <SettingsSection title={gt("Notifications and display")}>
          <SettingsRow
            icon="bell.badge"
            label={gt("Notifications")}
            target="SettingsNotifications"
          />
          <SettingsRow icon="paintbrush" label={gt("Appearance")} target="SettingsAppearance" />
          <SettingsRow icon="mic" label={gt("Voice input")} target="SettingsVoice" />
        </SettingsSection>

        <SettingsSection title={gt("Data")}>
          <SettingsRow
            icon="archivebox"
            label={gt("Archived", { $context: "settings page of archived threads" })}
            target="SettingsArchive"
          />
          <SettingsRow
            icon="internaldrive"
            label={gt("Storage and cache")}
            target="SettingsClientStorage"
          />
        </SettingsSection>

        <SettingsSection title={gt("Support")}>
          <SettingsRow
            icon="stethoscope"
            label={gt("Diagnostic logs")}
            target="SettingsDiagnostics"
          />
          <SettingsRow icon="info.circle" label={gt("About Club")} target="SettingsAbout" />
        </SettingsSection>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  scrollContent: { paddingTop: 12, gap: 20 },
  bottomScrim: { position: "absolute", left: 0, right: 0, bottom: 0 },
  accountCard: {
    marginHorizontal: 16,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: clubMobileRadius.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  accountInfo: { flex: 1, minWidth: 0, gap: 3 },
  accountTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "700" },
  accountDetail: { fontSize: CLUB_FONT_SIZE.label },
  accountError: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16, marginTop: 2 },
  actionButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    minWidth: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  actionText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  syncRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: Platform.OS === "android" ? 48 : 46,
    paddingHorizontal: 16,
  },
  syncRowLabel: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  sections: { paddingHorizontal: 16, gap: 20 },
});
