import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";

import { clubShowOwnAvatarPreference } from "../../../club/clubMessageLayout";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../../state/preferences";
import { useAtomCommand } from "../../../../state/use-atom-command";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

export function ChatAppearanceSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferences);

  return (
    <SettingsSection title={gt("Chat")}>
      <SettingsSwitchRow
        icon="person.crop.circle"
        label={gt("Show my avatar")}
        value={loaded && clubShowOwnAvatarPreference(preferences.value)}
        disabled={!loaded}
        onValueChange={(value) => {
          void savePreferences({ clubShowOwnAvatar: value });
        }}
      />
    </SettingsSection>
  );
}
