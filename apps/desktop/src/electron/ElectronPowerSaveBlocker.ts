import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

export type ElectronPowerSaveBlockerType = "prevent-app-suspension" | "prevent-display-sleep";

export class ElectronPowerSaveBlocker extends Context.Service<
  ElectronPowerSaveBlocker,
  {
    readonly start: (type: ElectronPowerSaveBlockerType) => Effect.Effect<number>;
    readonly stop: (id: number) => Effect.Effect<void>;
    readonly isStarted: (id: number) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/electron/ElectronPowerSaveBlocker") {}

/** @public */
export const make = ElectronPowerSaveBlocker.of({
  start: Effect.fn("ElectronPowerSaveBlocker.start")(function (type) {
    return Effect.sync(() => Electron.powerSaveBlocker.start(type));
  }),
  stop: Effect.fn("ElectronPowerSaveBlocker.stop")(function (id) {
    return Effect.sync(() => {
      if (Electron.powerSaveBlocker.isStarted(id)) {
        Electron.powerSaveBlocker.stop(id);
      }
    });
  }),
  isStarted: Effect.fn("ElectronPowerSaveBlocker.isStarted")(function (id) {
    return Effect.sync(() => Electron.powerSaveBlocker.isStarted(id));
  }),
});

export const layer = Layer.succeed(ElectronPowerSaveBlocker, make);
