import type { DesktopPrimaryBackendStartupState } from "@t3tools/contracts";
import type { DatabaseMigrationProgress } from "@t3tools/shared/databaseMigrationLog";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";

/** Startup health of the primary local backend, read by the startup recovery window and renderer. */
export type PrimaryBackendStartup =
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Migrating"; readonly progress: DatabaseMigrationProgress | null }
  | { readonly _tag: "Ready" }
  | ({ readonly _tag: "Failing" } & BackendStartupFailure);

export function toDesktopPrimaryBackendStartupState(
  startup: PrimaryBackendStartup,
): DesktopPrimaryBackendStartupState {
  switch (startup._tag) {
    case "Starting":
      return { status: "starting" };
    case "Migrating":
      return { status: "migrating", progress: startup.progress };
    case "Ready":
      return { status: "ready" };
    case "Failing":
      return { status: "failing", reason: startup.reason };
  }
}

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly backendReady: Ref.Ref<boolean>;
    readonly quitting: Ref.Ref<boolean>;
    // Set by DesktopUpdates.configure, which runs before the first backend start.
    readonly canInstallUpdates: Ref.Ref<boolean>;
    /** True while an auxiliary in-memory desktop composer holds unsent user text or attachments. */
    readonly hasUnsavedDraft: Ref.Ref<boolean>;
    readonly primaryBackendStartup: SubscriptionRef.SubscriptionRef<PrimaryBackendStartup>;
  }
>()("@t3tools/desktop/app/DesktopState") {}

const make = Effect.all({
  backendReady: Ref.make(false),
  quitting: Ref.make(false),
  canInstallUpdates: Ref.make(false),
  hasUnsavedDraft: Ref.make(false),
  primaryBackendStartup: SubscriptionRef.make<PrimaryBackendStartup>({ _tag: "Starting" }),
});

export const layer = Layer.effect(DesktopState, make);
