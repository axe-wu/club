import { DEFAULT_BASE_FONT_SIZE, scaleTextMetrics } from "../../lib/appearancePreferences";
import { MOBILE_TYPOGRAPHY } from "../../lib/typography";

/**
 * Club's type scale in pt at the default 16 pt text size, aligned directly to MOBILE_TYPOGRAPHY
 * with no half-point drift. ClubText scales these values with the Appearance text size.
 */
export const CLUB_FONT_SIZE = {
  micro: MOBILE_TYPOGRAPHY.micro.fontSize,
  caption: MOBILE_TYPOGRAPHY.caption.fontSize,
  label: MOBILE_TYPOGRAPHY.label.fontSize,
  footnote: MOBILE_TYPOGRAPHY.footnote.fontSize,
  body: MOBILE_TYPOGRAPHY.body.fontSize,
  headline: MOBILE_TYPOGRAPHY.headline.fontSize,
  title: MOBILE_TYPOGRAPHY.title.fontSize,
  largeTitle: MOBILE_TYPOGRAPHY.largeTitle.fontSize,
} as const;

/** Scales a Club text style for the chosen text size; returns it unchanged at the default. */
export function scaleClubTextStyle<
  Style extends {
    readonly fontSize?: number | undefined;
    readonly lineHeight?: number | undefined;
  },
>(style: Style, baseFontSize: number): Style {
  return baseFontSize === DEFAULT_BASE_FONT_SIZE ? style : scaleTextMetrics(style, baseFontSize);
}
