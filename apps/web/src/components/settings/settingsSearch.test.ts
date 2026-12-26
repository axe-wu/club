import { describe, expect, it } from "vite-plus/test";

import enCatalog from "../../i18n/translations/en.json";
import zhCatalog from "../../i18n/translations/zh.json";
import { SETTINGS_NAV_GROUPS, SETTINGS_SECTION_LABELS } from "./settingsSearch";

const HAN_CHARACTER = /[\u4e00-\u9fff]/;

function zhValuesForSource(source: string): string[] {
  const en = enCatalog as Record<string, unknown>;
  const zh = zhCatalog as Record<string, unknown>;
  const results: string[] = [];
  for (const [key, value] of Object.entries(en)) {
    if (value === source && typeof zh[key] === "string") {
      results.push(zh[key]);
    }
  }
  return results;
}

describe("settingsSearch i18n labels", () => {
  it("uses pure English source labels with matching Chinese translations for every section", () => {
    for (const [path, source] of Object.entries(SETTINGS_SECTION_LABELS)) {
      expect(source, `section ${path} must use English source copy`).not.toMatch(HAN_CHARACTER);
      expect(
        zhValuesForSource(source).length,
        `en/zh catalogs missing ${path} (${source})`,
      ).toBeGreaterThan(0);
    }

    for (const group of SETTINGS_NAV_GROUPS) {
      expect(group.heading, `nav group heading must use English source copy`).not.toMatch(
        HAN_CHARACTER,
      );
      expect(
        zhValuesForSource(group.heading).length,
        `en/zh catalogs missing heading ${group.heading}`,
      ).toBeGreaterThan(0);
    }
  });
});
