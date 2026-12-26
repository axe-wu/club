import { use, type ComponentPropsWithRef } from "react";
import {
  StyleSheet,
  Text as RNText,
  TextInput as RNTextInput,
  type StyleProp,
  type TextProps,
  type TextStyle,
} from "react-native";

import { AppText, type AppTextProps } from "../../components/ui/AppText";
import { DEFAULT_BASE_FONT_SIZE } from "../../lib/appearancePreferences";
import { BaseFontSizeContext } from "../settings/appearance/baseFontSizeContext";
import { scaleClubTextStyle } from "./clubType";

// Club StyleSheets take CLUB_FONT_SIZE steps written for the 16 pt default, so these wrappers
// apply the Appearance text size to them. allowFontScaling={false} marks fixed-size chrome.
function useScaledStyle(
  style: StyleProp<TextStyle>,
  allowFontScaling: boolean | undefined,
): StyleProp<TextStyle> {
  const baseFontSize = use(BaseFontSizeContext);
  if (baseFontSize === DEFAULT_BASE_FONT_SIZE || allowFontScaling === false || !style) {
    return style;
  }
  const flat = StyleSheet.flatten(style);
  return flat ? scaleClubTextStyle(flat, baseFontSize) : style;
}

export function ClubText({ style, ...props }: AppTextProps) {
  return <AppText {...props} style={useScaledStyle(style, props.allowFontScaling)} />;
}

export function ClubNativeText({ style, ...props }: TextProps) {
  return <RNText {...props} style={useScaledStyle(style, props.allowFontScaling)} />;
}

export function ClubTextInput({ style, ...props }: ComponentPropsWithRef<typeof RNTextInput>) {
  return <RNTextInput {...props} style={useScaledStyle(style, props.allowFontScaling)} />;
}
