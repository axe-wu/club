import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { MacPermissionHelper } from "./MacPermissionHelper.ts";
import type { MacPermission } from "./MacPermission.ts";
import {
  openMacPermissionSettings,
  reauthorizeMacPermission,
  type MacPermissionReauthResult,
  type MacReauthorizablePermission,
} from "./MacPermissionReauth.ts";

export class MacPermissions extends Context.Service<
  MacPermissions,
  {
    readonly showHelper: (
      permission: MacPermission,
      owner: Electron.BrowserWindow | null,
      isGranted?: () => boolean | Promise<boolean>,
      options?: { readonly onRelaunch?: () => void },
    ) => Effect.Effect<void>;
    readonly reauthorize: (
      permission: MacReauthorizablePermission,
    ) => Effect.Effect<MacPermissionReauthResult>;
    readonly openSettings: (
      permission: MacPermission,
      owner: Electron.BrowserWindow | null,
      isGranted?: () => boolean | Promise<boolean>,
      options?: { readonly onRelaunch?: () => void },
    ) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/permissions/MacPermissions") {}

class MacPermissionHelperError extends Schema.TaggedError<MacPermissionHelperError>()(
  "MacPermissionHelperError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not show the permission helper.";
  }
}

export const layer = Layer.effect(
  MacPermissions,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const path = yield* Path.Path;
    const helper = new MacPermissionHelper();
    yield* Effect.addFinalizer(() => Effect.sync(() => helper.close()));
    const showHelper = Effect.fn("MacPermissions.showHelper")(function* (
      permission: MacPermission,
      owner: Electron.BrowserWindow | null,
      isGranted?: () => boolean | Promise<boolean>,
      options?: { readonly onRelaunch?: () => void },
    ) {
      if (environment.platform !== "darwin" || !environment.isPackaged) return;
      yield* Effect.tryPromise({
        try: () =>
          helper.show(
            permission,
            path.join(environment.dirname, "mac-permission-preload.cjs"),
            owner,
            environment.resolveResourcePathCandidates("icon.png"),
            isGranted,
            options,
          ),
        catch: (cause) => new MacPermissionHelperError({ cause }),
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("Could not show permission helper", cause)),
      );
    });
    return MacPermissions.of({
      showHelper,
      reauthorize: Effect.fn("MacPermissions.reauthorize")(function* (permission) {
        return yield* Effect.promise(() =>
          reauthorizeMacPermission(permission, { platform: environment.platform }),
        );
      }),
      openSettings: Effect.fn("MacPermissions.openSettings")(
        function* (permission, owner, isGranted, options) {
          if (environment.platform !== "darwin") return false;
          const opened = yield* Effect.promise(() =>
            openMacPermissionSettings(permission, { platform: environment.platform }),
          );
          if (opened) {
            yield* showHelper(permission, owner, isGranted, options);
          }
          return opened;
        },
      ),
    });
  }),
);
