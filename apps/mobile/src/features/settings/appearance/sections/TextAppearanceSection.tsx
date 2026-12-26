import { msg, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import {
  INTERFACE_FONT_SIZE_PRESETS,
  interfaceFontSizePresetOf,
  type InterfaceFontSizePresetId,
} from "@t3tools/contracts/settings";

import { SymbolView } from "../../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../../components/ui/AppText";
import { SegmentedControl } from "../../../../components/ui/SegmentedControl";
import { SettingsSection } from "../../components/SettingsSection";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TextAppearancePreview,
} from "../components/AppearancePreviews";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

// Same named steps and sizes as desktop's 界面字号.
const PRESET_LABELS: Readonly<Record<InterfaceFontSizePresetId, string>> = {
  small: msg("Small", { $context: "text size step" }),
  standard: msg("Standard", { $context: "text size step" }),
  large: msg("Large", { $context: "text size step" }),
  extraLarge: msg("Extra large", { $context: "text size step" }),
};

export function TextAppearanceSection() {
  const gt = useGT();
  const m = useMessages();
  const { isReady, appearance, setBaseFontSize, mathRenderingEnabled, setMathRenderingEnabled } =
    useAppearancePreferences();
  const size = appearance.baseFontSize;
  const preset = interfaceFontSizePresetOf(size);
  const presetLabel =
    preset === null ? gt("Custom", { $context: "text size step" }) : m(PRESET_LABELS[preset]);

  return (
    <SettingsSection title={gt("Text", { $context: "settings section for text size" })}>
      <TextAppearancePreview fontSize={size} />
      <AppearancePreviewSeparator />
      <View className={isReady ? "gap-3 p-4" : "gap-3 p-4 opacity-[0.45]"}>
        <View className="flex-row items-center gap-4">
          <SymbolView name="textformat.size" size={22} tintColorClassName="accent-icon" />
          <Text className="flex-1 text-lg text-foreground">{gt("Interface text size")}</Text>
          <Text className="text-base font-t3-medium text-foreground-muted">
            {gt("{preset} · {size} pt", { preset: presetLabel, size })}
          </Text>
        </View>
        <SegmentedControl
          options={INTERFACE_FONT_SIZE_PRESETS.map((option) => ({
            value: option.size,
            label: m(PRESET_LABELS[option.id]),
          }))}
          selected={size}
          onSelect={(value) => {
            if (isReady) setBaseFontSize(value);
          }}
        />
      </View>
      <SettingsSwitchRow
        disabled={!isReady}
        icon="plusminus"
        label={gt("Render math")}
        value={mathRenderingEnabled}
        onValueChange={setMathRenderingEnabled}
      />
    </SettingsSection>
  );
}
