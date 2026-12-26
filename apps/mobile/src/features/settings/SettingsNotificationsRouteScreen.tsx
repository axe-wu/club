import { useGT, useMessages } from "gt-react-native";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useClubAccountAuth } from "../club/clubAccountAuth";
import {
  clubPushRegistrationLabel,
  enableClubPushNotifications,
  openClubNotificationSettings,
  refreshClubPushRegistration,
  updateClubPushPreferences,
  useClubPushNotificationState,
} from "../club/clubPushNotifications";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function SettingsNotificationsRouteScreen() {
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const push = useClubPushNotificationState();
  const clubAccount = useClubAccountAuth();

  const isAndroid = Platform.OS === "android";
  const permissionGranted = push.permission === "granted";

  const showOpenSettingsDialog = (kind: "turn-off" | "turn-on") => {
    const title =
      kind === "turn-off"
        ? gt("Turn off system notifications")
        : gt("Notification permission is off");
    const message =
      kind === "turn-off"
        ? isAndroid
          ? gt("Go to Android notification settings to turn off notifications for {product}.", {
              product: "Club",
            })
          : gt("Go to iOS Settings to turn off notification permission for {product}.", {
              product: "Club",
            })
        : isAndroid
          ? gt("Go to Android notification settings and allow notifications for {product}.", {
              product: "Club",
            })
          : gt("Go to iOS Settings and allow notifications for {product}.", {
              product: "Club",
            });
    Dialog.alert(title, message, [
      { text: gt("Cancel"), style: "cancel" },
      { text: gt("Open system settings"), onPress: () => void openClubNotificationSettings() },
    ]);
  };

  const handleToggleDeviceNotifications = async (enabled: boolean) => {
    if (!enabled) {
      showOpenSettingsDialog("turn-off");
      return;
    }

    if (push.permission === "denied") {
      showOpenSettingsDialog("turn-on");
      return;
    }

    const result = await enableClubPushNotifications();
    if (!result.granted && !result.canAskAgain) {
      showOpenSettingsDialog("turn-on");
    }
  };

  const sectionTitle = isAndroid ? gt("Android notifications") : gt("iOS push notifications");
  const allowLabel = isAndroid ? gt("Allow notifications") : gt("Allow push notifications");
  const allowSubtitle =
    push.permission === "unsupported"
      ? gt("Push isn't supported on this platform yet")
      : isAndroid
        ? permissionGranted
          ? gt("Allowed. Alerts arrive while connected.")
          : gt("Turn on to get alerts while connected.")
        : permissionGranted
          ? gt("Allowed for messages, approvals, and tasks.")
          : gt("Turn on to get alerts in the background.");

  return (
    <SettingsScreen title={gt("Notifications")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <SettingsSection title={sectionTitle}>
          <SettingsSwitchRow
            icon="bell.badge"
            label={allowLabel}
            disabled={push.permission === "checking" || push.permission === "unsupported"}
            subtitle={allowSubtitle}
            value={permissionGranted}
            onValueChange={(enabled) => void handleToggleDeviceNotifications(enabled)}
          />
          <SettingsRow
            icon="wifi"
            label={isAndroid ? gt("Notification status") : gt("Push channel status")}
            value={clubPushRegistrationLabel(push, m)}
            valuePosition="trailing"
            onPress={() => {
              if (!clubAccount.session) {
                Dialog.alert(
                  gt("Sign in to {provider} first", { provider: "Club" }),
                  isAndroid
                    ? gt("Sign in to sync your notification preferences and receive online alerts.")
                    : gt(
                        "After you sign in, this device is linked to the {service} push channel automatically.",
                        { service: "Club Hub" },
                      ),
                );
                return;
              }
              if (isAndroid && push.permission !== "granted") {
                if (push.permission === "denied") {
                  void openClubNotificationSettings();
                } else {
                  void enableClubPushNotifications();
                }
                return;
              }
              void refreshClubPushRegistration({ force: true });
            }}
          />
        </SettingsSection>

        <SettingsSection title={gt("What to notify")}>
          <SettingsSwitchRow
            icon="text.bubble"
            label={gt("Notify on direct messages and @mentions")}
            disabled={!clubAccount.session}
            value={push.preferences.notifyOnMention}
            onValueChange={(value) => void updateClubPushPreferences({ notifyOnMention: value })}
          />
          <SettingsSwitchRow
            icon="exclamationmark.shield"
            label={gt("Notify when approval is needed")}
            subtitle={gt("Permission requests, confirmations, and sign-ins.")}
            disabled={!clubAccount.session}
            value={push.preferences.notifyOnApproval}
            onValueChange={(value) => void updateClubPushPreferences({ notifyOnApproval: value })}
          />
          <SettingsSwitchRow
            icon="checkmark.circle"
            label={gt("Notify when a task finishes")}
            subtitle={gt("When a task finishes, fails, or stops.")}
            disabled={!clubAccount.session}
            value={push.preferences.notifyOnCompletion}
            onValueChange={(value) => void updateClubPushPreferences({ notifyOnCompletion: value })}
          />
        </SettingsSection>

        {isAndroid ? (
          <Text className="px-2 text-sm leading-normal text-foreground-muted">
            {gt(
              "Android currently supports online and local notifications while the app stays connected in the foreground or background. Offline push after the app is force-closed requires manufacturer push channels.",
            )}
          </Text>
        ) : null}

        {push.lastError ? (
          <Text className="px-2 text-sm leading-normal text-danger-foreground">
            {push.lastError}
          </Text>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
