import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { expectsPrimaryEnvironment, environmentShell } from "./shell";
import { environmentCatalog } from "../connection/catalog";
import { defaultProjectFallbackReadyAtom } from "./projects";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");

function catalogState(environmentIds: readonly EnvironmentId[]): EnvironmentCatalogState {
  return {
    isReady: true,
    entries: new Map(
      environmentIds.map((environmentId) => [
        environmentId,
        {
          target:
            environmentId === LOCAL
              ? new PrimaryConnectionTarget({
                  environmentId,
                  label: environmentId,
                  httpBaseUrl: `https://${environmentId}.example.test`,
                  wsBaseUrl: `wss://${environmentId}.example.test`,
                })
              : new BearerConnectionTarget({
                  environmentId,
                  connectionId: environmentId,
                  label: environmentId,
                }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  };
}

it("expects a primary environment only on desktops with the local environment enabled", () => {
  const desktop = (enabled: boolean) => {
    vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => enabled } });
    try {
      return expectsPrimaryEnvironment();
    } finally {
      vi.unstubAllGlobals();
    }
  };
  expect(desktop(true)).toBe(true);
  expect(desktop(false)).toBe(false);
});

it.each([undefined, "", "Server update required"])(
  "settles fallback for an unsupported remembered environment: %s",
  (unsupportedReason) => {
    const catalog = catalogState([LOCAL, REMOTE]);
    const entries = new Map(catalog.entries);
    entries.set(REMOTE, {
      ...entries.get(REMOTE)!,
      ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
    });
    const registry = AtomRegistry.make({
      initialValues: [
        [environmentCatalog.catalogValueAtom, { ...catalog, entries }],
        [environmentShell.statusAtom(REMOTE), "empty"],
        [environmentCatalog.stateAtom(REMOTE), AsyncResult.success(AVAILABLE_CONNECTION_STATE)],
      ],
    });
    try {
      expect(registry.get(defaultProjectFallbackReadyAtom("remote:project"))).toBe(
        unsupportedReason !== undefined,
      );
    } finally {
      registry.dispose();
    }
  },
);
