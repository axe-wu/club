import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Sheet } from "../../components/ui/Sheet";
import { ClubNativeText as Text } from "./ClubText";
import { isClubMobileApp } from "./clubMode";
import {
  dismissClubNotificationPrompt,
  resolveClubNotificationPromptAction,
  shouldShowClubNotificationPrompt,
  useClubNotificationPromptPrefs,
} from "./clubNotificationPrompt";
import { useClubAccountAuth } from "./clubAccountAuth";
import {
  enableClubPushNotifications,
  openClubNotificationSettings,
  useClubPushNotificationState,
} from "./clubPushNotifications";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";
import { CLUB_FONT_SIZE } from "./clubType";

const SHOWCASE_ENABLED = process.env.EXPO_PUBLIC_SHOWCASE === "1";

/**
 * First-open lightweight bottom sheet prompting iOS and Android users to enable notifications
 * when permission hasn't been granted and the user hasn't dismissed the prompt.
 */
export function ClubNotificationPermissionSheet() {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const clubAccount = useClubAccountAuth();
  const push = useClubPushNotificationState();
  const promptPrefs = useClubNotificationPromptPrefs();
  const [requesting, setRequesting] = useState(false);

  const visible = shouldShowClubNotificationPrompt({
    isClubApp: isClubMobileApp(),
    showcaseEnabled: SHOWCASE_ENABLED,
    signedIn: clubAccount.session !== null,
    hydrated: promptPrefs.hydrated,
    dismissed: promptPrefs.dismissed,
    permission: push.permission,
  });

  const action = resolveClubNotificationPromptAction(push.permission);
  if (!visible || action === null) {
    return null;
  }

  const isDenied = action === "open-settings";
  const isAndroid = Platform.OS === "android";

  const handlePrimaryAction = async () => {
    if (requesting) return;
    if (isDenied) {
      await openClubNotificationSettings();
      return;
    }
    setRequesting(true);
    const result = await enableClubPushNotifications().finally(() => {
      setRequesting(false);
    });
    if (!result.granted) {
      dismissClubNotificationPrompt();
    }
  };

  const handleDismiss = () => {
    if (requesting) return;
    dismissClubNotificationPrompt();
  };

  const bodyText = isDenied
    ? isAndroid
      ? gt(
          "System notifications are off. Open notification settings so you don't miss task completions, direct messages, or pending confirmations.",
        )
      : gt(
          "System notifications are off. Open iOS Settings so you don't miss task completions, direct messages, or pending confirmations.",
        )
    : gt("Get alerts for task completions, direct messages, and pending confirmations.");

  const primaryLabel = isDenied
    ? gt("Open settings to enable")
    : requesting
      ? gt("Requesting…")
      : gt("Enable notifications");

  return (
    <Sheet
      headerMode="none"
      initialDetent={0.44}
      dismissDisabled={requesting}
      onClose={handleDismiss}
    >
      <ScrollView
        bounces={false}
        contentContainerStyle={[
          styles.sheetBody,
          { paddingBottom: Math.max(insets.bottom, 20) + 8 },
        ]}
      >
        <View testID="club-notification-permission-sheet" style={styles.sheetInner}>
          <View style={[styles.iconBadge, { backgroundColor: palette.statusRunningBg }]}>
            <SymbolView name="bell.badge" size={22} tintColor={palette.statusRunning} />
          </View>

          <Text style={[styles.title, { color: palette.ink }]}>{gt("Turn on notifications")}</Text>
          <Text style={[styles.body, { color: palette.muted }]}>{bodyText}</Text>

          <View style={styles.actions}>
            <Pressable
              testID="club-notification-prompt-enable"
              accessibilityRole="button"
              disabled={requesting}
              onPress={() => void handlePrimaryAction()}
              style={({ pressed }) => [
                styles.primaryButton,
                {
                  backgroundColor: palette.statusRunning,
                  opacity: requesting ? 0.65 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Text style={[styles.primaryButtonLabel, { color: palette.onStatus }]}>
                {primaryLabel}
              </Text>
            </Pressable>

            <Pressable
              testID="club-notification-prompt-dismiss"
              accessibilityRole="button"
              disabled={requesting}
              onPress={handleDismiss}
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  backgroundColor: pressed ? palette.surfaceRaised : "transparent",
                },
              ]}
            >
              <Text style={[styles.secondaryButtonLabel, { color: palette.muted }]}>
                {gt("Not now")}
              </Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  sheetBody: {
    paddingHorizontal: 24,
    paddingTop: 12,
  },
  sheetInner: {
    alignItems: "center",
  },
  iconBadge: {
    width: 48,
    height: 48,
    borderRadius: clubMobileRadius.pill,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 16,
  },
  title: {
    fontSize: CLUB_FONT_SIZE.title,
    fontWeight: "700",
    textAlign: "center",
    marginBottom: 8,
  },
  body: {
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 22,
    textAlign: "center",
    marginBottom: 20,
    maxWidth: 320,
  },
  actions: {
    width: "100%",
    gap: 8,
  },
  primaryButton: {
    width: "100%",
    minHeight: 48,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  primaryButtonLabel: {
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "600",
  },
  secondaryButton: {
    width: "100%",
    minHeight: 44,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  secondaryButtonLabel: {
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "500",
  },
});
