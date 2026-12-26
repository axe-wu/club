import { createEnvironmentRpcCommand, type AtomCommandResult } from "./runtime.ts";
import { WS_METHODS } from "@t3tools/contracts";
import * as Cause from "effect/Cause";

import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";

export function unwrapClubSkillCommandResult<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Success") return result.value;
  const squashed = Cause.squash(result.cause);
  if (squashed instanceof Error) throw squashed;
  if (squashed && typeof squashed === "object" && "message" in squashed) {
    throw new Error(String((squashed as { readonly message: unknown }).message));
  }
  throw new Error(String(squashed));
}

export function createClubSkillsEnvironmentAtoms<R, E>(
  connectionAtomRuntime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    readSkillDetail: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "club-skills:read-detail",
      tag: WS_METHODS.clubReadSkillDetail,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.path]),
      },
    }),
    packageSkill: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "club-skills:package",
      tag: WS_METHODS.clubPackageSkill,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.path]),
      },
    }),
    installSkill: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "club-skills:install",
      tag: WS_METHODS.clubInstallSkill,
    }),
    deliverSkillToAgent: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "club-skills:deliver-to-agent",
      tag: WS_METHODS.clubDeliverSkillToAgent,
    }),
  };
}
