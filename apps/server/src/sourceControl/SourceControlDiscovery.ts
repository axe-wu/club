import {
  type SourceControlDiscoveryResult,
  type VcsDiscoveryItem,
  type VcsDriverKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { refreshPathFromLoginShell } from "../os-jank.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { probeCli } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

interface VcsProbe {
  readonly kind: VcsDriverKind;
  readonly label: string;
  readonly executable: string;
  readonly versionArgs: ReadonlyArray<string>;
  readonly implemented: boolean;
  readonly installHint: string;
}

const VCS_PROBES: ReadonlyArray<VcsProbe> = [
  {
    kind: "git",
    label: "Git",
    executable: "git",
    versionArgs: ["--version"],
    implemented: true,
    installHint: "Install Git from https://git-scm.com/downloads or with your package manager.",
  },
  {
    kind: "jj",
    label: "Jujutsu",
    executable: "jj",
    versionArgs: ["--version"],
    implemented: false,
    installHint: "Install Jujutsu with `brew install jj` or from https://github.com/jj-vcs/jj.",
  },
];

export class SourceControlDiscovery extends Context.Service<
  SourceControlDiscovery,
  {
    readonly discover: Effect.Effect<SourceControlDiscoveryResult>;
  }
>()("t3/sourceControl/SourceControlDiscovery") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const process = yield* VcsProcess.VcsProcess;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Discovery re-reads the login shell so a tool installed since launch
  // resolves here and in every later spawn. Thread views, the palette and
  // mobile also run discovery, so one interactive shell serves a short window.
  const refreshPath = yield* refreshPathFromLoginShell().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.cachedWithTTL(Duration.seconds(10)),
  );

  const probe = (spec: VcsProbe): Effect.Effect<VcsDiscoveryItem> =>
    probeCli({ spec, process, cwd: config.cwd }).pipe(
      Effect.map(({ item }) => ({
        kind: spec.kind,
        label: spec.label,
        implemented: spec.implemented,
        ...item,
      })),
    );

  return SourceControlDiscovery.of({
    discover: Effect.andThen(
      refreshPath,
      Effect.all(
        {
          versionControlSystems: Effect.forEach(VCS_PROBES, probe, { concurrency: "unbounded" }),
          sourceControlProviders: sourceControlProviders.discover,
        },
        { concurrency: "unbounded" },
      ),
    ),
  });
});

export const layer = Layer.effect(SourceControlDiscovery, make);
