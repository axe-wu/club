import type { HubPushPreferences } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { clubHubSupportsPushPreferences, useClubHubState } from "../../club/clubHubStore";
import {
  refreshClubPushPreferences,
  setClubPushPreferences,
  useClubPushPreferences,
} from "../../club/clubPushPreferences";
import { isClubAccountEnabled } from "../../env";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The phone's push switches, saved per account on the Hub and shared with the phone. */
export function ClubPushNotificationSettings() {
  const gt = useGT();
  const setting = useSearchableSetting()("phone-notifications");
  const hub = useClubHubState();
  const push = useClubPushPreferences();
  const userId = hub.userId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the Hub-owned switches for the signed-in account
  useEffect(() => {
    if (userId !== null && clubHubSupportsPushPreferences()) {
      void refreshClubPushPreferences(userId);
    }
  }, [userId]);

  if (!isClubAccountEnabled || userId === null || !clubHubSupportsPushPreferences()) return null;
  const disabled = push.userId !== userId || push.status !== "ready";
  const row = (key: keyof HubPushPreferences, title: string, help?: string) => (
    <SettingsRow
      title={title}
      help={help}
      control={
        <Switch
          checked={push.userId === userId && push.status === "ready" && push.preferences[key]}
          disabled={disabled}
          onCheckedChange={(checked) => void setClubPushPreferences({ [key]: checked })}
          aria-label={title}
        />
      }
    />
  );

  return (
    <SettingsSection id={setting.id} title={setting.title}>
      {row("notifyOnMention", gt("Notify for DMs and @mentions"))}
      {row(
        "notifyOnApproval",
        gt("Notify when approval is needed"),
        gt(
          "When an Agent requests permission, needs your confirmation or a new sign-in, or someone asks to use your Agent in a group chat or task. Shows a badge.",
        ),
      )}
      {row(
        "notifyOnCompletion",
        gt("Notify when a task finishes"),
        gt(
          "When an Agent's final turn finishes, fails, or is interrupted unexpectedly with no Monitor or background task still running. Shows a badge. A finished reply in a DM notifies as a DM.",
        ),
      )}
      {push.userId === userId && push.deviceCount === 0 ? (
        <SettingsRow
          title={gt(
            "No phone is signed in to Club yet. Sign in on your phone to get push notifications.",
          )}
        />
      ) : null}
      {push.userId === userId && push.error ? <SettingsRow title={push.error} /> : null}
    </SettingsSection>
  );
}
