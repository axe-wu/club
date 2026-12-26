import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Brand name.
    <Svg accessibilityLabel="Club" height={props.height} width={props.height} viewBox="0 0 24 24">
      <ThemedPath
        d="M5 9Q4 9 4 7a2.5 2.5 0 0 1 4-2 3 3 0 0 1 5 0 2.5 2.5 0 0 1 4 2q0 2-1 2H5v10a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-2h1a2.5 2.5 0 0 0 0-5h-1V9M9 13v2m3-2v2"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.45}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
