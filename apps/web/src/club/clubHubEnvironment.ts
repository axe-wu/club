import type { DesktopClubHubEnvironmentState } from "@t3tools/contracts";

export interface HiddenClubEnvTapState {
  readonly count: number;
  readonly firstTapAt: number;
}

const HIDDEN_CLUB_ENV_TAP_COUNT = 7;
const HIDDEN_CLUB_ENV_TAP_WINDOW_MS = 3_000;

export function registerHiddenClubEnvTap(
  state: HiddenClubEnvTapState,
  now: number,
): HiddenClubEnvTapState & { readonly unlocked: boolean } {
  const withinWindow =
    state.firstTapAt > 0 &&
    now >= state.firstTapAt &&
    now - state.firstTapAt <= HIDDEN_CLUB_ENV_TAP_WINDOW_MS;
  const nextCount = withinWindow ? state.count + 1 : 1;
  const firstTapAt = withinWindow ? state.firstTapAt : now;
  if (nextCount >= HIDDEN_CLUB_ENV_TAP_COUNT) {
    return { count: 0, firstTapAt: 0, unlocked: true };
  }
  return { count: nextCount, firstTapAt, unlocked: false };
}

export function shouldShowDesktopClubEnvironmentRow(
  envState: DesktopClubHubEnvironmentState | null,
  unlocked: boolean,
): boolean {
  return envState !== null && (unlocked || envState.environment === "uat");
}
