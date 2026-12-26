import type {
  HubPushNotificationKind,
  HubPushPreferences,
  HubPushPreferencesPatch,
} from "@t3tools/contracts";

export const DEFAULT_CLUB_PUSH_PREFERENCES: HubPushPreferences = {
  notifyOnApproval: true,
  notifyOnCompletion: true,
  notifyOnMention: true,
};

/** Same switch the Hub checks before pushing this kind; DMs share the mention switch. */
export function clubPushPreferenceKey(kind: HubPushNotificationKind): keyof HubPushPreferences {
  if (kind === "approval") return "notifyOnApproval";
  if (kind === "completed") return "notifyOnCompletion";
  return "notifyOnMention";
}

function patchedKeys(patch: HubPushPreferencesPatch) {
  return (Object.keys(patch) as Array<keyof HubPushPreferences>).filter(
    (key) => patch[key] !== undefined,
  );
}

/**
 * Takes the Hub's answer only for the switches this request changed, so a slower reply to an
 * earlier toggle cannot undo a later one still in flight.
 */
export function settleClubPushPreferences(
  current: HubPushPreferences,
  patch: HubPushPreferencesPatch,
  saved: HubPushPreferences,
): HubPushPreferences {
  const next = { ...current };
  for (const key of patchedKeys(patch)) next[key] = saved[key];
  return next;
}

/** Restores the switches a failed request changed, unless a later toggle already moved them. */
export function rollbackClubPushPreferences(
  current: HubPushPreferences,
  patch: HubPushPreferencesPatch,
  previous: HubPushPreferences,
): HubPushPreferences {
  const next = { ...current };
  for (const key of patchedKeys(patch)) {
    if (current[key] === patch[key]) next[key] = previous[key];
  }
  return next;
}
