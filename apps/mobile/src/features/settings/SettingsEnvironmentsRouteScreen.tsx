import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { ClubComputerRow } from "../club/ClubComputerRow";
import { presentClubAuthOutcome } from "../club/clubAccountAlert";
import { useClubAccountAuth } from "../club/clubAccountAuth";
import {
  connectClubComputerPairingUrl,
  readClubSavedEnvironments,
  runInteractiveClubComputerSync,
} from "../club/clubAccountAutoConnect";
import { useClubMobilePalette } from "../club/clubTheme";
import { splitEnvironmentSections } from "../connection/environmentSections";
import { applyShowcaseLocalEnvironmentDisplayUrls } from "../showcase/showcaseEnvironmentRows";
import { SettingsScreen } from "./components/SettingsScreen";

const SHOWCASE_ENABLED = process.env.EXPO_PUBLIC_SHOWCASE === "1";

export function SettingsEnvironmentsRouteScreen() {
  const clubPalette = useClubMobilePalette();
  const gt = useGT();
  const provider = "Club";
  const clubAccount = useClubAccountAuth();
  const { connectedEnvironments, onSetEnvironmentEnabled, onReconnectEnvironment } =
    useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentSections = splitEnvironmentSections({
    connectedEnvironments,
    cloudEnvironments: null,
  });
  const localEnvironments = SHOWCASE_ENABLED
    ? applyShowcaseLocalEnvironmentDisplayUrls(environmentSections.localEnvironments)
    : environmentSections.localEnvironments;

  async function syncClubComputers(silent = false) {
    if (clubAccount.busy) return;
    if (!clubAccount.session) {
      const outcome = await clubAccount.signInAndConnect(
        readClubSavedEnvironments,
        connectClubComputerPairingUrl,
      );
      presentClubAuthOutcome(outcome);
      return;
    }
    await runInteractiveClubComputerSync({
      refreshComputers: (options) =>
        clubAccount.refreshComputers(readClubSavedEnvironments, connectClubComputerPairingUrl, options),
      readSavedEnvironments: readClubSavedEnvironments,
      confirm: Dialog.confirm,
      alert: Dialog.alert,
      silentNoChange: silent,
    });
  }

  const openEnvironment = (environmentId: EnvironmentId) => {
    navigation.navigate("SettingsEnvironmentDetail", { environmentId });
  };

  const clubAuthLocked = Boolean(clubAccount.hubUrl && !clubAccount.session);
  const promptSignInRequired = () => {
    Dialog.alert(
      gt("Sign in to {provider} first", { provider }),
      gt(
        "Machines can't connect while you're signed out. Sign in to your {provider} account first.",
        {
          provider,
        },
      ),
    );
  };
  const handleClubSetEnabled = (environmentId: EnvironmentId, enabled: boolean) => {
    if (clubAuthLocked && enabled) {
      promptSignInRequired();
      return;
    }
    return onSetEnvironmentEnabled(environmentId, enabled);
  };

  return (
    <SettingsScreen
      title={gt("Environments")}
      refresh={
        clubAccount.hubUrl
          ? {
              accessibilityLabel: gt("Sync machines"),
              disabled: clubAccount.busy,
              onPress: () => void syncClubComputers(false),
            }
          : undefined
      }
    >
      <ScrollView
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
        refreshControl={
          clubAccount.hubUrl ? (
            <RefreshControl
              refreshing={clubAccount.busy}
              onRefresh={() => void syncClubComputers(true)}
            />
          ) : undefined
        }
      >
        {localEnvironments.length === 0 ? (
          <View
            collapsable={false}
            className="items-center gap-3 rounded-[24px] bg-grouped-card px-6 py-8"
          >
            <Text className="text-center text-base font-t3-bold text-foreground">
              {gt("No machines linked yet")}
            </Text>
            <Text className="text-center text-sm leading-normal text-foreground-muted">
              {clubAccount.session
                ? gt(
                    "After signing in to {product} on the machine with the same {provider} account, pull down or tap the button below to connect automatically.",
                    { product: "Club", provider },
                  )
                : gt(
                    "After you sign in to {provider}, your online machines are found and connected automatically.",
                    { provider },
                  )}
            </Text>
            {clubAccount.hubUrl ? (
              <Pressable
                accessibilityRole="button"
                disabled={clubAccount.busy}
                onPress={() => void syncClubComputers(false)}
                style={{
                  minHeight: 44,
                  paddingHorizontal: 20,
                  borderRadius: 12,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: clubPalette.statusRunning,
                  opacity: clubAccount.busy ? 0.6 : 1,
                }}
              >
                <Text style={{ fontSize: 15, fontWeight: "600", color: clubPalette.onStatus }}>
                  {clubAccount.busy
                    ? clubAccount.session
                      ? gt("Syncing machines…")
                      : gt("Signing in to {provider}…", { provider })
                    : clubAccount.session
                      ? gt("Sync machines")
                      : gt("Sign in with {provider}", { provider })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <>
            {clubAuthLocked ? (
              <View
                collapsable={false}
                className="items-center gap-3 rounded-[24px] bg-grouped-card px-6 py-5"
              >
                <Text className="text-center text-sm leading-normal text-foreground-muted">
                  {gt("Signed out. Sign in to resume machine connections.")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={clubAccount.busy}
                  onPress={() => void syncClubComputers(false)}
                  style={{
                    minHeight: Platform.OS === "android" ? 48 : 44,
                    paddingHorizontal: 18,
                    borderRadius: 12,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: clubPalette.statusRunning,
                    opacity: clubAccount.busy ? 0.6 : 1,
                  }}
                >
                  <Text style={{ fontSize: 14, fontWeight: "600", color: clubPalette.onStatus }}>
                    {clubAccount.busy
                      ? gt("Signing in to {provider}…", { provider })
                      : gt("Sign in with {provider}", { provider })}
                  </Text>
                </Pressable>
              </View>
            ) : null}
            <View
              collapsable={false}
              className="overflow-hidden rounded-[24px] bg-grouped-card"
              style={{ gap: 1, backgroundColor: clubPalette.hair }}
            >
              {localEnvironments.map((environment) => {
                const hasDuplicateLabel = localEnvironments.some(
                  (other) =>
                    other !== environment &&
                    other.environmentLabel === environment.environmentLabel,
                );
                return (
                  <ClubComputerRow
                    key={environment.environmentId}
                    environment={environment}
                    showDisplayUrl={hasDuplicateLabel}
                    onOpen={openEnvironment}
                    onSetEnabled={handleClubSetEnabled}
                    onReconnect={onReconnectEnvironment}
                  />
                );
              })}
            </View>
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
