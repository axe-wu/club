import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const WorkflowRunStatus = Schema.Literals([
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
]);
export type WorkflowRunStatus = typeof WorkflowRunStatus.Type;

export const WorkflowRunConclusion = Schema.Literals([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
]);
export type WorkflowRunConclusion = typeof WorkflowRunConclusion.Type;

export const ThreadWorkflowRunKey = Schema.Struct({
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  runId: PositiveInt,
});
export type ThreadWorkflowRunKey = typeof ThreadWorkflowRunKey.Type;

export const ThreadWorkflowRunWatch = Schema.Struct({
  ...ThreadWorkflowRunKey.fields,
  url: TrimmedNonEmptyString,
  startedAt: IsoDateTime,
  /** Optional user/agent label; UI falls back to displayTitle or workflowName. */
  label: Schema.optional(TrimmedNonEmptyString),
  workflowName: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  displayTitle: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  headBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  headSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  runNumber: Schema.optional(Schema.NullOr(PositiveInt)),
  status: WorkflowRunStatus,
  conclusion: Schema.optional(Schema.NullOr(WorkflowRunConclusion)),
  updatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type ThreadWorkflowRunWatch = typeof ThreadWorkflowRunWatch.Type;
