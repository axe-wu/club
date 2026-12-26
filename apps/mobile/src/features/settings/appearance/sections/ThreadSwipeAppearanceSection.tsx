import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { Button } from "../../../../components/ui/Button";
import { Menu } from "../../../../components/ui/Menu";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../../state/preferences";
import { useAtomCommand } from "../../../../state/use-atom-command";
import {
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  hasDefaultThreadSwipes,
  THREAD_SWIPE_ACTIONS,
} from "../../../../lib/threadSwipePreferences";
import { SettingsRow } from "../../components/SettingsRow";
import { SettingsSection } from "../../components/SettingsSection";

export function ThreadSwipeAppearanceSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const ready = AsyncResult.isSuccess(preferences);
  const swipes = (ready ? preferences.value.threadSwipes : undefined) ?? DEFAULT_THREAD_SWIPES;

  const swipeLabels = {
    settle: gt("Settle", { $context: "verb, thread action" }),
    pin: gt("Pin", { $context: "verb, thread action" }),
    "copy-thread": gt("Copy thread"),
    "mark-unread": gt("Mark unread"),
    snooze: gt("Snooze", { $context: "verb, thread action" }),
  };

  const swipeRows = [
    { slot: "full", title: gt("Full swipe"), choices: THREAD_SWIPE_ACTIONS },
    {
      slot: "secondary",
      title: gt("Second button"),
      choices: THREAD_SWIPE_ACTIONS.filter((id) => id !== swipes.full),
    },
  ] as const;

  return (
    <SettingsSection
      title={gt("Swipe actions")}
      footer={gt("A full swipe runs the first button. Snooze opens a time picker.")}
    >
      {swipeRows.map(({ slot, title, choices }) => (
        <Menu
          key={slot}
          title={title}
          actions={choices.map((id) => ({
            id,
            title: swipeLabels[id],
            state: id === swipes[slot] ? ("on" as const) : ("off" as const),
          }))}
          onPressAction={({ nativeEvent }) => {
            const id = nativeEvent.event;
            void savePreferences({
              transform: (current) => ({
                threadSwipes: changeThreadSwipe(
                  current.threadSwipes ?? DEFAULT_THREAD_SWIPES,
                  slot,
                  id,
                ),
              }),
            });
          }}
        >
          <SettingsRow
            disabled={!ready}
            icon={slot === "full" ? "arrow.left" : "ellipsis"}
            label={title}
            valuePosition="trailing"
            value={swipeLabels[swipes[slot]]}
          />
        </Menu>
      ))}
      {!hasDefaultThreadSwipes(swipes) ? (
        <Button
          label={gt("Reset swipe actions")}
          tone="text"
          fullWidth
          onPress={() => void savePreferences({ threadSwipes: DEFAULT_THREAD_SWIPES })}
        />
      ) : null}
    </SettingsSection>
  );
}
