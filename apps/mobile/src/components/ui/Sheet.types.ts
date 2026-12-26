import type { ReactNode } from "react";

export const SHEET_CORNER_RADIUS = 24;

export function shouldDismissSheetSwipe(translationY: number, velocityY: number): boolean {
  "worklet";
  return translationY > 80 || velocityY > 800;
}

export interface SheetProps {
  readonly title?: string;
  readonly subtitle?: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
  /** Initial sheet height detent ratio (defaults to 0.5). */
  readonly initialDetent?: number;
  /** Optional trailing element rendered in the header (inline/Android bar). */
  readonly headerTrailing?: ReactNode;
  /**
   * "native" (default): iOS translucent NativeHeader over automatic-inset ScrollView; Android AppBar.
   * "inline": in-flow SheetHeader on iOS (for sheets with fixed controls, tabs, search, or footers); Android AppBar.
   * "none": no header bar (for compact prompt sheets).
   */
  readonly headerMode?: "native" | "inline" | "none";
  /** Lifts the sheet body above the software keyboard. */
  readonly avoidsKeyboard?: boolean;
}
