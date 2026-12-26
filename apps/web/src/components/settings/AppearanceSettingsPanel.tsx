import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type CSSProperties } from "react";
import { CopyIcon, DownloadIcon } from "lucide-react";
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_UNIFIED_SETTINGS,
  INTERFACE_FONT_SIZE_PRESETS,
  interfaceFontSizePresetOf,
  MAX_APPEARANCE_CONTRAST,
  MAX_CODE_FONT_SIZE,
  MIN_APPEARANCE_CONTRAST,
  MIN_CODE_FONT_SIZE,
  type InterfaceFontSizePresetId,
} from "@t3tools/contracts/settings";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import { getClubNamedSkin } from "@t3tools/shared/clubSkins";
import { CLUB_DEFAULT_THEME_LABEL, CLUB_THEME_CHOICES } from "@t3tools/shared/clubThemes";
import { useCustomThemes } from "../../hooks/useCustomThemes";
import { useEnvironmentThemeDefinitions } from "../../hooks/useEnvironmentTheme";
import { useTheme } from "../../hooks/useTheme";
import type { MessageResolver } from "../../i18n/messages";
import { isMacPlatform } from "../../lib/utils";
import {
  getThemeColorsForMode,
  getThemeDefinition,
  getStandardPaintedThemeColors,
  installCustomTheme,
  resolveThemeHalf,
  serializeThemeFile,
  themeColorToHex,
  updateCustomTheme,
  themeIdFromName,
  type ThemeAppearance,
  type ThemeColors,
  type ThemeDefinition,
} from "../../themePalette";
import { Button } from "../ui/button";
import { AdvancedSettings } from "./AdvancedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { FontFamilyPicker } from "./FontFamilyPicker";
import { ThemeImportDialog } from "./ThemeImportDialog";
import { createCodexThemeColors, codexThemeInk } from "../../codexTheme";
import { ThemeColorValue } from "./ThemeColorPicker";
import { ThemeWireframe } from "./ThemeWireframe";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SettingsGroup } from "./SettingsGroup";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const ACCENT_PRESETS = [
  ["default", msg("Default"), "#339cff"],
  ["blue", msg("Blue"), "#3a83f7"],
  ["green", msg("Green"), "#53b559"],
  ["yellow", msg("Yellow"), "#f6c543"],
  ["pink", msg("Pink"), "#f077af"],
  ["orange", msg("Orange"), "#ee7c37"],
  ["purple", msg("Purple"), "#a67df2"],
  ["black", msg("Black"), "#000000"],
] as const;

// The default choice is the unnamed standard palette, so it has no definition here.
const BUILT_IN_THEME_CHOICES: ReadonlyArray<ThemeDefinition> = CLUB_THEME_CHOICES.flatMap(
  (choice) => BUILT_IN_THEMES.filter((definition) => definition.id === choice.id),
);

const INTERFACE_FONT_SIZE_LABELS: Record<InterfaceFontSizePresetId, string> = {
  small: msg("Small"),
  standard: msg("Standard"),
  large: msg("Large"),
  extraLarge: msg("Extra large"),
};

function interfaceFontSizeLabel(size: number, resolve: MessageResolver) {
  const preset = interfaceFontSizePresetOf(size);
  const label =
    preset === null ? resolve(msg("Custom")) : resolve(INTERFACE_FONT_SIZE_LABELS[preset]);
  return resolve(msg("{label} · {size} px"), { label, size });
}

function AppearanceFontSizeInput({
  label,
  min,
  max,
  value,
  onChange,
}: {
  label: string;
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [draftSource, setDraftSource] = useState(value);
  if (draftSource !== value) {
    setDraftSource(value);
    setDraft(String(value));
  }
  return (
    <input
      aria-label={label}
      className="settings-number"
      min={min}
      max={max}
      onChange={(event) => {
        setDraft(event.currentTarget.value);
        const next = event.currentTarget.valueAsNumber;
        if (Number.isInteger(next) && next >= min && next <= max) onChange(next);
      }}
      onBlur={() => setDraft(String(value))}
      type="number"
      value={draft}
    />
  );
}

export function AppearanceSettingsPanel() {
  const gt = useGT();
  const messages = useMessages();
  const {
    appearanceMode,
    refreshTheme,
    resolvedTheme,
    setAppearanceMode,
    setTheme,
    setThemeHalf,
    theme,
    themeHalves,
  } = useTheme();
  const customThemes = useCustomThemes();
  const environmentThemes = useEnvironmentThemeDefinitions();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [customAccentOpen, setCustomAccentOpen] = useState(false);
  const activeId = resolveThemeHalf(theme, themeHalves, resolvedTheme);
  const activeTheme = getThemeDefinition(activeId);
  const colors =
    (activeTheme && getThemeColorsForMode(activeTheme, resolvedTheme)) ??
    getStandardPaintedThemeColors(resolvedTheme);
  const themes = [...BUILT_IN_THEME_CHOICES, ...environmentThemes, ...customThemes].filter(
    (candidate, index, all) =>
      all.findIndex((other) => other.id === candidate.id) === index &&
      getThemeColorsForMode(candidate, resolvedTheme) !== null,
  );
  const notifyFailure = () =>
    toastManager.add({ type: "error", title: messages(msg("Couldn't save appearance settings")) });
  const keep = (saved: boolean) => {
    if (!saved) notifyFailure();
    return saved;
  };
  const editColors = (role: "canvas" | "text" | "accent", value: string) => {
    const nextColors = createCodexThemeColors(resolvedTheme, {
      surface: role === "canvas" ? value : colors.canvas,
      ink: role === "text" ? value : codexThemeInk(resolvedTheme, colors),
      accent: role === "accent" ? value : colors.accent,
    });
    const editableTheme = customThemes.find((candidate) => candidate.id === activeTheme?.id);
    try {
      if (editableTheme && !editableTheme.managed) {
        updateCustomTheme({
          ...editableTheme,
          ...(editableTheme.appearance === resolvedTheme
            ? { colors: nextColors }
            : { variants: { ...editableTheme.variants, [resolvedTheme]: nextColors } }),
        });
        refreshTheme();
        return;
      }
      const label = messages(msg("{theme} (custom)"), {
        theme: activeTheme
          ? getClubNamedSkin(activeTheme.id)
            ? messages(activeTheme.label)
            : activeTheme.label
          : CLUB_DEFAULT_THEME_LABEL,
      });
      const stem = themeIdFromName(label);
      let id = stem;
      let suffix = 2;
      while (getThemeDefinition(id)) id = `${stem.slice(0, 42)}-${suffix++}`;
      const customized = installCustomTheme({
        id,
        label,
        appearance: resolvedTheme,
        colors: nextColors,
      });
      keep(setThemeHalf(resolvedTheme, customized.id));
    } catch {
      notifyFailure();
    }
  };
  const pickTheme = (definition: ThemeDefinition | null) => {
    try {
      if (definition === null) return keep(setTheme(appearanceMode));
      if (definition.variants) return keep(setTheme(definition.id));
      return keep(setThemeHalf(resolvedTheme, definition.id));
    } catch {
      notifyFailure();
      return false;
    }
  };
  const previewColors = (mode: ThemeAppearance): ThemeColors => {
    const definition = getThemeDefinition(resolveThemeHalf(theme, themeHalves, mode));
    return (
      (definition && getThemeColorsForMode(definition, mode)) ?? getStandardPaintedThemeColors(mode)
    );
  };
  const accentHex = themeColorToHex(colors.accent)?.slice(0, 7).toLowerCase();
  const accentPreset = customAccentOpen
    ? "custom"
    : ((resolvedTheme === "dark" && accentHex === "#ffffff"
        ? "black"
        : ACCENT_PRESETS.find(([, , value]) => value === accentHex)?.[0]) ?? "custom");
  const contrastProgress =
    (settings.appearanceContrast - MIN_APPEARANCE_CONTRAST) /
    (MAX_APPEARANCE_CONTRAST - MIN_APPEARANCE_CONTRAST);
  const contrastStyle = {
    "--settings-slider-progress": `${contrastProgress * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - contrastProgress}rem`,
  } as CSSProperties;
  const changedAdvanced =
    settings.appearanceContrast !== DEFAULT_UNIFIED_SETTINGS.appearanceContrast ||
    settings.fontSizeCode !== DEFAULT_UNIFIED_SETTINGS.fontSizeCode ||
    settings.fontFamilyCode !== DEFAULT_UNIFIED_SETTINGS.fontFamilyCode ||
    settings.fontSmoothing !== DEFAULT_UNIFIED_SETTINGS.fontSmoothing;

  return (
    <SettingsPageContainer>
      <h1 className="sr-only">
        <T>Appearance</T>
      </h1>
      <SettingsSection id="appearance" title={gt("Visual style")} variant="plain">
        <SettingsGroup>
          <SettingsRow
            id="color-scheme"
            title={gt("Appearance mode")}
            control={
              <>
                <div aria-label={gt("Appearance mode")} className="settings-modes" role="group">
                  {(["system", "light", "dark"] as const).map((mode) => (
                    <button
                      aria-label={
                        mode === "system"
                          ? gt("System", { $context: "follow the OS setting" })
                          : mode === "light"
                            ? gt("Light")
                            : gt("Dark")
                      }
                      aria-pressed={appearanceMode === mode}
                      className="settings-mode"
                      key={mode}
                      onClick={() => keep(setAppearanceMode(mode))}
                      type="button"
                    >
                      <ThemeWireframe
                        panes={
                          mode === "system"
                            ? [
                                { clip: "left", colors: previewColors("light") },
                                { clip: "right", colors: previewColors("dark") },
                              ]
                            : [{ colors: previewColors(mode) }]
                        }
                      />
                    </button>
                  ))}
                </div>
              </>
            }
          />
          <SettingsRow
            id="theme"
            title={gt("Theme")}
            control={
              <>
                <Button
                  aria-label={gt("Import theme")}
                  size="icon-sm"
                  variant="ghost"
                  onClick={() => setIsImportOpen(true)}
                >
                  <DownloadIcon />
                </Button>
                <Button
                  aria-label={gt("Copy theme")}
                  size="icon-sm"
                  variant="ghost"
                  onClick={() => {
                    const definition = activeTheme ?? {
                      id: "custom-theme",
                      label: CLUB_DEFAULT_THEME_LABEL,
                      appearance: resolvedTheme,
                      colors,
                    };
                    void navigator.clipboard.writeText(serializeThemeFile(definition)).then(
                      () =>
                        toastManager.add({
                          type: "success",
                          title: messages(msg("Theme copied")),
                        }),
                      notifyFailure,
                    );
                  }}
                >
                  <CopyIcon />
                </Button>
                <Select
                  value={activeTheme?.id ?? "default"}
                  onValueChange={(value) =>
                    pickTheme(themes.find((candidate) => candidate.id === value) ?? null)
                  }
                >
                  <SelectTrigger aria-label={gt("Theme")} className="w-44" size="sm">
                    <span
                      aria-hidden
                      className="settings-theme-sample"
                      style={{ color: colors.accent }}
                    >
                      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- decorative type sample, aria-hidden */}
                      Aa
                    </span>
                    <SelectValue>
                      {activeTheme
                        ? getClubNamedSkin(activeTheme.id)
                          ? messages(activeTheme.label)
                          : activeTheme.label
                        : CLUB_DEFAULT_THEME_LABEL}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="default">{CLUB_DEFAULT_THEME_LABEL}</SelectItem>
                    {themes.map((candidate) => (
                      <SelectItem key={candidate.id} value={candidate.id}>
                        {getClubNamedSkin(candidate.id)
                          ? messages(candidate.label)
                          : candidate.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </>
            }
          />
          <SettingsRow
            id="accent-color"
            title={gt("Accent color")}
            control={
              <>
                <Select
                  value={accentPreset}
                  onValueChange={(value) => {
                    setCustomAccentOpen(value === "custom");
                    const preset = ACCENT_PRESETS.find(([id]) => id === value);
                    if (preset)
                      editColors(
                        "accent",
                        value === "black" && resolvedTheme === "dark" ? "#ffffff" : preset[2],
                      );
                  }}
                >
                  <SelectTrigger aria-label={gt("Accent color preset")} size="sm">
                    <SelectValue>
                      {accentPreset === "black" && resolvedTheme === "dark"
                        ? gt("White")
                        : messages(
                            ACCENT_PRESETS.find(([id]) => id === accentPreset)?.[1] ??
                              msg("Custom"),
                          )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {ACCENT_PRESETS.map(([id, label]) => (
                      <SelectItem key={id} value={id}>
                        {id === "black" && resolvedTheme === "dark" ? gt("White") : messages(label)}
                      </SelectItem>
                    ))}
                    <SelectItem value="custom">{gt("Custom")}</SelectItem>
                  </SelectPopup>
                </Select>
                {accentPreset === "custom" ? (
                  <ThemeColorValue
                    label={gt("Accent color")}
                    onChange={(value) => editColors("accent", value)}
                    value={colors.accent}
                  />
                ) : null}
              </>
            }
          />
          <SettingsRow
            id="background-color"
            title={gt("Background color")}
            control={
              <>
                <ThemeColorValue
                  label={gt("Background color")}
                  onChange={(value) => editColors("canvas", value)}
                  value={colors.canvas}
                />
              </>
            }
          />
          <SettingsRow
            id="foreground-color"
            title={gt("Text color")}
            control={
              <>
                <ThemeColorValue
                  label={gt("Text color")}
                  onChange={(value) => editColors("text", value)}
                  value={codexThemeInk(resolvedTheme, colors)}
                />
              </>
            }
          />
          <SettingsRow
            id="interface-font"
            title={gt("Interface font")}
            control={
              <>
                <FontFamilyPicker
                  ariaLabel={gt("Interface font")}
                  defaultFamily={gt("System", { $context: "follow the OS setting" })}
                  selectedFamily={settings.fontFamilySans}
                  onSelect={(fontFamilySans) => updateSettings({ fontFamilySans })}
                />
              </>
            }
          />
          <SettingsRow
            id="interface-font-size"
            title={gt("Interface font size")}
            help={gt(
              "Body text size; chat, inbox, tasks, and other interface text scale proportionally",
            )}
            control={
              <Select
                value={String(settings.fontSizeInterface)}
                onValueChange={(value) => updateSettings({ fontSizeInterface: Number(value) })}
              >
                <SelectTrigger aria-label={gt("Interface font size")} className="w-44" size="sm">
                  <SelectValue>
                    {interfaceFontSizeLabel(settings.fontSizeInterface, messages)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {interfaceFontSizePresetOf(settings.fontSizeInterface) === null ? (
                    <SelectItem value={String(settings.fontSizeInterface)}>
                      {interfaceFontSizeLabel(settings.fontSizeInterface, messages)}
                    </SelectItem>
                  ) : null}
                  {INTERFACE_FONT_SIZE_PRESETS.map((preset) => (
                    <SelectItem key={preset.id} value={String(preset.size)}>
                      {interfaceFontSizeLabel(preset.size, messages)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </SettingsGroup>
      </SettingsSection>
      <AdvancedSettings
        targetIds={["code-font-size", "code-font", "setting-appearance-contrast", "font-smoothing"]}
        resetAction={
          changedAdvanced ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                updateSettings({
                  appearanceContrast: DEFAULT_UNIFIED_SETTINGS.appearanceContrast,
                  fontSizeCode: DEFAULT_UNIFIED_SETTINGS.fontSizeCode,
                  fontFamilyCode: DEFAULT_UNIFIED_SETTINGS.fontFamilyCode,
                  fontSmoothing: DEFAULT_UNIFIED_SETTINGS.fontSmoothing,
                })
              }
            >
              <T>Reset advanced settings</T>
            </Button>
          ) : null
        }
      >
        <SettingsGroup>
          <SettingsRow
            id="code-font-size"
            title={gt("Code font size")}
            help={gt("In px, default {size}", { size: DEFAULT_CODE_FONT_SIZE })}
            control={
              <AppearanceFontSizeInput
                label={gt("Code font size")}
                min={MIN_CODE_FONT_SIZE}
                max={MAX_CODE_FONT_SIZE}
                value={settings.fontSizeCode}
                onChange={(fontSizeCode) => updateSettings({ fontSizeCode })}
              />
            }
          />
          <SettingsRow
            id="code-font"
            title={gt("Code font")}
            control={
              <>
                <FontFamilyPicker
                  ariaLabel={gt("Code font")}
                  defaultFamily="OpenSI Mono"
                  requireMonospace
                  selectedFamily={settings.fontFamilyCode}
                  onSelect={(fontFamilyCode) => updateSettings({ fontFamilyCode })}
                />
              </>
            }
          />
          <SettingsRow
            id="setting-appearance-contrast"
            title={gt("Contrast")}
            control={
              <>
                <output>{settings.appearanceContrast}</output>
                <input
                  aria-label={gt("Contrast")}
                  className="settings-slider"
                  max={MAX_APPEARANCE_CONTRAST}
                  min={MIN_APPEARANCE_CONTRAST}
                  onChange={(event) =>
                    updateSettings({ appearanceContrast: event.currentTarget.valueAsNumber })
                  }
                  style={contrastStyle}
                  type="range"
                  value={settings.appearanceContrast}
                />
              </>
            }
          />
          {isMacPlatform(navigator.platform) ? (
            <SettingsRow
              id="font-smoothing"
              title={gt("Font smoothing")}
              control={
                <>
                  <Switch
                    aria-label={gt("Font smoothing")}
                    checked={settings.fontSmoothing}
                    onCheckedChange={(fontSmoothing) => updateSettings({ fontSmoothing })}
                  />
                </>
              }
            />
          ) : null}
        </SettingsGroup>
      </AdvancedSettings>
      <ThemeImportDialog
        open={isImportOpen}
        onOpenChange={setIsImportOpen}
        onImported={pickTheme}
        onImportedMany={() => refreshTheme()}
      />
    </SettingsPageContainer>
  );
}
