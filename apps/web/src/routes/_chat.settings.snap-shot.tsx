import { createFileRoute } from "@tanstack/react-router";

import { SnapShotSettings } from "../components/settings/SnapShotSettings";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

function SettingsSnapShotRoute() {
  return (
    <SettingsPageContainer>
      <SnapShotSettings />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/snap-shot")({
  component: SettingsSnapShotRoute,
});
