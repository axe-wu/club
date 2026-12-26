import { truncateMiddleText, type MiddleTruncateOptions } from "@t3tools/shared/middleTruncate";
import { useState, type ComponentProps } from "react";
import { useWindowDimensions, type LayoutChangeEvent } from "react-native";

import { AppText as Text } from "./AppText";

const DEFAULT_FALLBACK_MAX_CHARS = 28;
const DEFAULT_APPROX_CHAR_WIDTH = 8.4;

/**
 * 动态按实际容器像素宽度与系统字体缩放计算中间省略预算，
 * 窄屏和大字号下由共享算法逐步降级保尾（完整尾段 -> 版本+后缀 -> 后缀），
 * 同时始终把完整原值保留给无障碍朗读。
 */
export function MiddleTruncateText({
  value,
  kind = "auto",
  tail,
  fallbackMaxChars = DEFAULT_FALLBACK_MAX_CHARS,
  approxCharWidth = DEFAULT_APPROX_CHAR_WIDTH,
  accessibilityLabel,
  onLayout,
  ...props
}: Omit<ComponentProps<typeof Text>, "children"> & {
  readonly value: string;
  readonly kind?: MiddleTruncateOptions["kind"];
  readonly tail?: number;
  readonly fallbackMaxChars?: number;
  readonly approxCharWidth?: number;
}) {
  const { fontScale } = useWindowDimensions();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const safeFontScale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const maxChars =
    measuredWidth !== null && measuredWidth > 0
      ? Math.max(6, Math.floor(measuredWidth / (approxCharWidth * safeFontScale)))
      : Math.max(6, Math.floor(fallbackMaxChars / safeFontScale));
  const formatted = truncateMiddleText(value, maxChars, tail !== undefined ? tail : { kind });

  const handleLayout = (event: LayoutChangeEvent) => {
    const nextWidth = Math.floor(event.nativeEvent.layout.width);
    if (nextWidth > 0 && nextWidth !== measuredWidth) {
      setMeasuredWidth(nextWidth);
    }
    onLayout?.(event);
  };

  return (
    <Text
      {...props}
      accessibilityLabel={accessibilityLabel ?? value}
      numberOfLines={1}
      ellipsizeMode="middle"
      onLayout={handleLayout}
    >
      {formatted}
    </Text>
  );
}
