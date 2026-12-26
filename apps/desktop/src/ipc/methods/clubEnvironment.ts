import {
  DesktopClubHubEnvironmentSchema,
  DesktopClubHubEnvironmentStateSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import {
  clubDesktopUpdateFeedUrlForEnvironment,
  clubHubUrlForEnvironment,
  resolveClubHubRuntimeConfig,
} from "../../club/ClubHubBundledConfig.ts";
import { ClubHubClient } from "../../club/ClubHubClient.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { msg } from "gt-i18n";
import { m } from "../../i18n/messages.ts";

class ClubHubEnvironmentSwitchError extends Schema.TaggedError<
  ClubHubEnvironmentSwitchError,
  { readonly brand: unique symbol }
>()("ClubHubEnvironmentSwitchError", { message: Schema.String }) {}

export const getClubHubEnvironment = makeIpcMethod({
  channel: IpcChannels.GET_CLUB_HUB_ENVIRONMENT_CHANNEL,
  payload: Schema.Void,
  result: DesktopClubHubEnvironmentStateSchema,
  handler: Effect.fn("desktop.ipc.clubEnvironment.get")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const [settings, runtime] = yield* Effect.all([appSettings.get, resolveClubHubRuntimeConfig()]);
    const effectiveEnv = runtime.environment;
    return {
      environment: effectiveEnv,
      override: settings.clubHubEnvironment,
      hubUrl: runtime.hubUrl ?? clubHubUrlForEnvironment(effectiveEnv),
      updateFeedUrl: clubDesktopUpdateFeedUrlForEnvironment(effectiveEnv),
      lockedByEnv: runtime.lockedByEnv,
      canSwitch: environment.isPackaged && !runtime.lockedByEnv,
    };
  }),
});

export const setClubHubEnvironment = makeIpcMethod({
  channel: IpcChannels.SET_CLUB_HUB_ENVIRONMENT_CHANNEL,
  payload: DesktopClubHubEnvironmentSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clubEnvironment.set")(function* (target) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const clubHubClient = yield* ClubHubClient;
    const runtime = yield* resolveClubHubRuntimeConfig();
    if (!environment.isPackaged || runtime.lockedByEnv) {
      return yield* new ClubHubEnvironmentSwitchError({
        message: runtime.lockedByEnv
          ? m(
              msg(
                "An environment variable sets the Club Hub address, so the environment can't be switched in the app.",
              ),
            )
          : m(msg("Only the packaged desktop app can switch the Club environment.")),
      });
    }
    const previous = runtime.environment;
    const change = yield* appSettings.setClubHubEnvironment(target);
    if (change.changed || previous !== target) {
      clubHubClient.disconnect();
      yield* lifecycle.relaunch(`clubHubEnvironment=${target}`);
    }
  }),
});
