import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageBucket,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import {
  codexUsageRefreshes,
  isCompatibleUsageContractVersion,
  mergeUsage,
  type EnvironmentUsage,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import type { MFunctionType } from "gt-i18n/types";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";
import { resolveUsageAccess } from "./usageAccess.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The Usage tab asks each environment with that environment's configured model filter. */
function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

export function usageWindowKey(input: UsageSummaryInput): string {
  return JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  });
}

export function createUsageWindowAtomFamily({
  presentations,
  environmentSession,
  server,
  resolve,
  reportFailure,
  labelPrefix,
}: {
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationsAtom">;
  environmentSession: Pick<ReturnType<typeof createEnvironmentSessionAtoms>, "sessionStateAtom">;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "usageModelFilterAtom"
  >;
  resolve?: MFunctionType;
  reportFailure: () => string;
  labelPrefix: string;
}) {
  return Atom.family((windowKey: string) => {
    const reconciled = new WeakMap<UsageSummary, Set<EnvironmentId>>();
    return Atom.make((get): readonly EnvironmentUsageStatus[] => {
      const input = JSON.parse(windowKey) as UsageSummaryInput;
      const environments = get(presentations.presentationsAtom);

      const statuses: EnvironmentUsageStatus[] = [];
      const queries = new Map<EnvironmentId, ReturnType<typeof server.usageSummary>>();
      const settled: EnvironmentUsage[] = [];
      for (const [environmentId, presentation] of environments) {
        const isConnected = presentation.connection.phase === "connected";
        const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
        const access = resolveUsageAccess(
          {
            connectionPhase: presentation.connection.phase,
            session: AsyncResult.getOrElse(sessionResult, () => null),
            hasSessionError: sessionResult._tag === "Failure",
          },
          resolve,
        );
        if (!access.canReadDiagnostics) {
          statuses.push({
            environmentId,
            label: presentation.entry.target.label,
            isConnected,
            ...access,
            summary: null,
          });
          continue;
        }
        const query = server.usageSummary({
          environmentId,
          input: usageSummaryInput(input, get(server.usageModelFilterAtom(environmentId))),
        });
        const result = get(query);
        const summary = AsyncResult.getOrElse(result, () => null);
        if (
          isConnected &&
          !result.waiting &&
          summary &&
          isCompatibleUsageContractVersion(summary.contractVersion, USAGE_CONTRACT_VERSION)
        ) {
          queries.set(environmentId, query);
          settled.push({ environmentId, label: presentation.entry.target.label, summary });
        }
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isPending: result.waiting,
          canReadDiagnostics: true,
          isConnected,
          error: result._tag === "Failure" ? reportFailure() : null,
          summary,
        });
      }
      const refreshes = codexUsageRefreshes(settled);
      for (const [id, legacy] of refreshes) {
        const targets = reconciled.get(legacy) ?? new Set<EnvironmentId>();
        if (targets.has(id)) continue;
        targets.add(id);
        reconciled.set(legacy, targets);
        get.refresh(queries.get(id)!);
      }
      return statuses;
    }).pipe(Atom.withLabel(`${labelPrefix}:window:${windowKey}`));
  });
}

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<EnvironmentId, Promise<unknown>>();

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined) {
    return automatic ? undefined : ((await pending) as A);
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // @effect-diagnostics-next-line globalDate:off
  if (automatic && Date.now() < refreshAfter) return;
  const current = Promise.resolve()
    .then(refresh)
    .finally(() => {
      limitsRefreshes.delete(environmentId);
      // @effect-diagnostics-next-line globalDate:off
      limitsRefreshAfter.set(environmentId, Date.now() + 5 * 60_000);
    });
  limitsRefreshes.set(environmentId, current);
  return await current;
}

export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationAtom">;
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map(async (environmentId) => {
      const query = server.usageSummary({
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      });
      const presentation = presentations.presentationAtom(environmentId);
      const controller = new AbortController();
      const abortWhenDisconnected = () => {
        if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
      };
      const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
      abortWhenDisconnected();
      try {
        const ratesResult = await runAtomCommand(
          registry,
          server.refreshUsageRates,
          { environmentId, input: {} },
          { reportFailure: false },
        );
        const sessionUnavailable =
          ratesResult._tag === "Failure" &&
          isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
        registry.refresh(query);
        if (sessionUnavailable || controller.signal.aborted) return;
        await executeAtomQuery(registry, query, {
          reportFailure: false,
          signal: controller.signal,
        });
      } finally {
        unsubscribe();
      }
    }),
  );
}
