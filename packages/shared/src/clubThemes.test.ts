import { describe, expect, it } from "vite-plus/test";

import { migrateClubThemeChoiceId } from "./clubThemes.ts";
import { MOBILE_DEFAULT_THEME_ID } from "./themePalettes.ts";

describe("migrateClubThemeChoiceId", () => {
  it.each([
    ["graphite", "graphite"],
    ["paper", "paper"],
    ["deepsea", "deepsea"],
    [MOBILE_DEFAULT_THEME_ID, MOBILE_DEFAULT_THEME_ID],
    ["t3-chat", "paper"],
    ["t3-chat-dark", "paper"],
    ["grove", "paper"],
    ["t3-grove", "paper"],
    ["ember", "paper"],
    ["ocean", "deepsea"],
    ["iris", "deepsea"],
    ["t3-iris", "deepsea"],
    ["club-codex", MOBILE_DEFAULT_THEME_ID],
    ["retired-theme", MOBILE_DEFAULT_THEME_ID],
    ["", MOBILE_DEFAULT_THEME_ID],
    [undefined, MOBILE_DEFAULT_THEME_ID],
    [42, MOBILE_DEFAULT_THEME_ID],
  ])("maps %j to %j", (stored, expected) => {
    expect(migrateClubThemeChoiceId(stored)).toBe(expected);
  });
});
