import type { WorkflowRunConclusion, WorkflowRunStatus } from "@t3tools/contracts";
import {
  WorkflowRunReadError,
  type ReadWorkflowRunInput,
  type WorkflowRunJobFailure,
  type WorkflowRunSnapshot,
} from "@t3tools/source-control-core/server/driver";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isGitHubHost } from "./GitHubCredentials.ts";
import type { GitHubApiError } from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const WORKFLOW_RUN_STATUSES: ReadonlySet<string> = new Set<WorkflowRunStatus>([
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
]);

const WORKFLOW_RUN_CONCLUSIONS: ReadonlySet<string> = new Set<WorkflowRunConclusion>([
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

const GitHubWorkflowRunPayload = Schema.Struct({
  id: Schema.Number,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  display_title: Schema.optional(Schema.NullOr(Schema.String)),
  run_number: Schema.optional(Schema.NullOr(Schema.Number)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
  head_sha: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const GitHubWorkflowJobsPayload = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.optional(Schema.NullOr(Schema.String)),
      conclusion: Schema.optional(Schema.NullOr(Schema.String)),
      html_url: Schema.optional(Schema.NullOr(Schema.String)),
      steps: Schema.optional(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            conclusion: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
    }),
  ),
});

const decodeRunPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(GitHubWorkflowRunPayload),
);
const decodeJobsPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(GitHubWorkflowJobsPayload),
);

const FAILURE_JOB_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
]);

function normalizeStatus(raw: string | null | undefined): WorkflowRunStatus {
  const normalized = raw?.trim().toLowerCase() ?? "";
  return WORKFLOW_RUN_STATUSES.has(normalized) ? (normalized as WorkflowRunStatus) : "in_progress";
}

function normalizeConclusion(raw: string | null | undefined): WorkflowRunConclusion | null {
  const normalized = raw?.trim().toLowerCase() ?? "";
  return WORKFLOW_RUN_CONCLUSIONS.has(normalized) ? (normalized as WorkflowRunConclusion) : null;
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function parseRepoPath(repository: string): readonly [owner: string, name: string] | null {
  const segments = repository.split("/");
  if (segments.length !== 2) return null;
  const [owner, name] = segments as [string, string];
  if (
    !owner ||
    !name ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    !/^[A-Za-z0-9._-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(name)
  ) {
    return null;
  }
  return [owner, name];
}

function canonicalRunUrl(host: string, owner: string, name: string, runId: number): string {
  return `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${runId}`;
}

function mapGitHubApiError(
  input: Pick<ReadWorkflowRunInput, "host" | "repository" | "runId">,
  error: GitHubApiError,
): WorkflowRunReadError {
  switch (error._tag) {
    case "GitHubApiRateLimitError":
      return new WorkflowRunReadError({
        ...input,
        reason: "rate-limited",
        detail: error.message,
        ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
        cause: error,
      });
    case "SourceControlRateLimitPausedError":
      return new WorkflowRunReadError({
        ...input,
        reason: "rate-limited",
        detail: error.message,
        retryAt: error.retryAt,
        cause: error,
      });
    case "GitHubApiAuthenticationError":
      return new WorkflowRunReadError({
        ...input,
        reason: "unauthorized",
        detail: error.message,
        cause: error,
      });
    case "GitHubApiNotFoundError":
      return new WorkflowRunReadError({
        ...input,
        reason: "not-found",
        detail: error.message,
        cause: error,
      });
    case "GitHubApiResponseError":
      return new WorkflowRunReadError({
        ...input,
        reason: error.status === 403 ? "unauthorized" : "failed",
        detail: error.message,
        cause: error,
      });
    case "GitHubApiRequestError":
      return new WorkflowRunReadError({
        ...input,
        reason: "failed",
        detail: error.message,
        cause: error,
      });
    default:
      return new WorkflowRunReadError({
        ...input,
        reason: "unavailable",
        detail: error.message,
        cause: error,
      });
  }
}

export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;

  return Effect.fn("GitHubWorkflowRunApi.readWorkflowRun")(function* (input: ReadWorkflowRunInput) {
    const host = normalizeHost(input.host);
    const parsedRepo = parseRepoPath(input.repository);
    if (
      !isGitHubHost(host) ||
      parsedRepo === null ||
      !Number.isSafeInteger(input.runId) ||
      input.runId <= 0
    ) {
      return yield* new WorkflowRunReadError({
        host,
        repository: input.repository,
        runId: input.runId,
        reason: "not-found",
        detail: `Invalid GitHub Actions workflow run target: ${input.repository}#${input.runId}`,
      });
    }
    const [owner, name] = parsedRepo;
    const repository = `${owner}/${name}`;
    const fallbackUrl = canonicalRunUrl(host, owner, name, input.runId);
    const runPath = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${input.runId}`;

    return yield* api.withRepositoryAccount(
      { host, repository },
      Effect.gen(function* () {
        const response = yield* api
          .rest({
            host,
            operation: "readWorkflowRun",
            path: runPath,
            ...(input.ifNoneMatch === undefined ? {} : { ifNoneMatch: input.ifNoneMatch }),
            ...(input.allowReserve === undefined ? {} : { allowReserve: input.allowReserve }),
          })
          .pipe(
            Effect.mapError((error) =>
              mapGitHubApiError({ host, repository, runId: input.runId }, error),
            ),
          );

        const etag = nonEmpty(response.headers.etag) ?? input.ifNoneMatch ?? null;
        if (response.status === 304) {
          return {
            host,
            repository,
            runId: input.runId,
            url: fallbackUrl,
            workflowName: null,
            displayTitle: null,
            headBranch: null,
            headSha: null,
            runNumber: null,
            status: "in_progress",
            conclusion: null,
            createdAt: null,
            updatedAt: null,
            etag,
            notModified: true,
          } satisfies WorkflowRunSnapshot;
        }

        const decoded = decodeRunPayload(response.body);
        if (Option.isNone(decoded)) {
          return yield* new WorkflowRunReadError({
            host,
            repository,
            runId: input.runId,
            reason: "failed",
            detail: `GitHub returned an unreadable workflow run payload for ${repository}#${input.runId}.`,
          });
        }
        const run = decoded.value;
        const status = normalizeStatus(run.status);
        const conclusion = normalizeConclusion(run.conclusion);
        let failedJobs: ReadonlyArray<WorkflowRunJobFailure> | undefined;

        if (
          input.includeFailedJobs === true &&
          status === "completed" &&
          conclusion !== null &&
          FAILURE_JOB_CONCLUSIONS.has(conclusion)
        ) {
          failedJobs = yield* api
            .rest({
              host,
              operation: "readWorkflowRunJobs",
              path: `${runPath}/jobs?per_page=100`,
              allowReserve: input.allowReserve ?? false,
            })
            .pipe(
              Effect.map((jobsResponse) =>
                Option.match(decodeJobsPayload(jobsResponse.body), {
                  onNone: () => undefined,
                  onSome: ({ jobs }) =>
                    jobs
                      .filter(
                        (job) =>
                          job.conclusion != null &&
                          FAILURE_JOB_CONCLUSIONS.has(job.conclusion.toLowerCase()),
                      )
                      .slice(0, 12)
                      .map((job) => ({
                        name: job.name,
                        conclusion: job.conclusion ?? null,
                        failedSteps: (job.steps ?? [])
                          .filter(
                            (step) =>
                              step.conclusion != null &&
                              FAILURE_JOB_CONCLUSIONS.has(step.conclusion.toLowerCase()),
                          )
                          .map((step) => step.name)
                          .slice(0, 5),
                        htmlUrl: nonEmpty(job.html_url),
                      })),
                }),
              ),
              Effect.orElseSucceed(() => undefined),
            );
        }

        return {
          host,
          repository,
          runId: input.runId,
          url: nonEmpty(run.html_url) ?? fallbackUrl,
          workflowName: nonEmpty(run.name),
          displayTitle: nonEmpty(run.display_title),
          headBranch: nonEmpty(run.head_branch),
          headSha: nonEmpty(run.head_sha),
          runNumber:
            typeof run.run_number === "number" &&
            Number.isSafeInteger(run.run_number) &&
            run.run_number > 0
              ? run.run_number
              : null,
          status,
          conclusion,
          createdAt: nonEmpty(run.created_at),
          updatedAt: nonEmpty(run.updated_at),
          etag,
          notModified: false,
          ...(failedJobs !== undefined && failedJobs.length > 0 ? { failedJobs } : {}),
        } satisfies WorkflowRunSnapshot;
      }),
    );
  });
});
