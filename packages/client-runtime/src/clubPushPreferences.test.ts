import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_CLUB_PUSH_PREFERENCES as allOn,
  rollbackClubPushPreferences,
  settleClubPushPreferences,
} from "./clubPushPreferences.ts";

describe("club push preferences", () => {
  it("keeps a later in-flight toggle when an earlier request settles or fails", () => {
    // Mention turned off, then approval turned off before the first reply arrived.
    const current = { ...allOn, notifyOnMention: false, notifyOnApproval: false };
    expect(
      settleClubPushPreferences(
        current,
        { notifyOnMention: false },
        {
          ...allOn,
          notifyOnMention: false,
        },
      ),
    ).toEqual(current);
    expect(rollbackClubPushPreferences(current, { notifyOnMention: false }, allOn)).toEqual({
      ...allOn,
      notifyOnApproval: false,
    });
    // A toggle that was flipped back meanwhile is not rolled back over the newer value.
    expect(
      rollbackClubPushPreferences(
        allOn,
        { notifyOnMention: false },
        { ...allOn, notifyOnMention: false },
      ),
    ).toEqual(allOn);
  });
});
