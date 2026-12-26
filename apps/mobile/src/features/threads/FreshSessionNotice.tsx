import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import { setFreshSessionPending, useComposerDraftSettings } from "../../state/use-composer-drafts";

/** Shown while `/clear` or `/new` is armed; dismissing it keeps the current session. */
export function FreshSessionNotice(props: {
  readonly threadKey: string;
  readonly clubConversation?: boolean;
  readonly isRunning?: boolean;
}) {
  const gt = useGT();
  if (useComposerDraftSettings(props.threadKey).freshContext !== true) return null;
  const message = props.clubConversation
    ? props.isRunning
      ? gt(
          "After the current reply finishes, your next message starts a new session without earlier context.",
        )
      : gt(
          "Your next message starts a new session. History is kept, but earlier context is not carried over.",
        )
    : gt(
        "Your next message starts a fresh session. The agent won't see earlier messages in this thread.",
      );
  return (
    <View className="px-4 pb-3">
      <Notice
        message={message}
        icon="arrow.clockwise"
        floating
        onDismiss={() => setFreshSessionPending(props.threadKey, false)}
        dismissLabel={props.clubConversation ? gt("Cancel") : gt("Keep the current session")}
      />
    </View>
  );
}
