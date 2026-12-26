import { useAtomValue } from "@effect/atom-react";
import { devAutoConnectAttemptAtom } from "./devAutoConnect";
import { SettingsEnvironmentsRouteScreen } from "../settings/SettingsEnvironmentsRouteScreen";
import { AppText } from "../../components/ui/AppText";

// Development launchers can still connect an isolated test server without a pairing form.
export function ConnectionsNewRouteScreen() {
  const attempt = useAtomValue(devAutoConnectAttemptAtom);
  return (
    <>
      {__DEV__ && attempt?.status === "failed" && attempt.error ? (
        <AppText accessibilityRole="alert">{attempt.error}</AppText>
      ) : null}
      <SettingsEnvironmentsRouteScreen />
    </>
  );
}
