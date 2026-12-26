import type { OrchestrationProjectShell, ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { normalizeThreadWorkflowRunKey } from "../sourceControl/threadWorkflowRuns.ts";

export interface WorkflowRunTarget {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly runId?: number | undefined;
  readonly host?: string | undefined;
}

export interface ResolvedWorkflowRunTarget {
  readonly host: string;
  readonly repository: string;
  readonly runId: number;
  readonly url: string;
}

export class WorkflowRunUrlInvalidError extends Schema.TaggedError<WorkflowRunUrlInvalidError>()(
  "WorkflowRunUrlInvalidError",
  {},
) {
  override get message(): string {
    return "This is not a recognised GitHub Actions workflow run URL. Expected https://<host>/<owner>/<repo>/actions/runs/<runId>.";
  }
}

export class WorkflowRunTargetIncompleteError extends Schema.TaggedError<WorkflowRunTargetIncompleteError>()(
  "WorkflowRunTargetIncompleteError",
  {},
) {
  override get message(): string {
    return "Pass either url, or runId (with repository when this thread's project is not a GitHub checkout).";
  }
}

export class WorkflowRunRepositoryInvalidError extends Schema.TaggedError<WorkflowRunRepositoryInvalidError>()(
  "WorkflowRunRepositoryInvalidError",
  { repository: Schema.String },
) {
  override get message(): string {
    return `Invalid GitHub repository "${this.repository}". Expected "owner/repo".`;
  }
}

export class WorkflowRunHostUntrustedError extends Schema.TaggedError<WorkflowRunHostUntrustedError>()(
  "WorkflowRunHostUntrustedError",
  { host: Schema.String },
) {
  override get message(): string {
    return `Host "${this.host}" is not a configured GitHub host. Only github.com, *.ghe.com, this project's GitHub host, or hosts configured under GitHub settings are allowed.`;
  }
}

export type WorkflowRunTargetError =
  | WorkflowRunUrlInvalidError
  | WorkflowRunTargetIncompleteError
  | WorkflowRunRepositoryInvalidError
  | WorkflowRunHostUntrustedError;

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const ACTIONS_RUN_PATH_RE =
  /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/actions\/runs\/(\d+)(?:\/(?:job\/\d+|attempts\/\d+))?\/?$/;

function isValidSegment(segment: string): boolean {
  return segment.length > 0 && segment !== "." && segment !== ".." && REPO_SEGMENT_RE.test(segment);
}

function parseRepository(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  const parts = trimmed.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!isValidSegment(owner) || !isValidSegment(repo)) return null;
  return `${owner}/${repo}`.toLowerCase();
}

function isPublicGitHubHost(host: string): boolean {
  return host === "github.com" || host.endsWith(".ghe.com");
}

function projectGitHubContext(project: OrchestrationProjectShell | undefined): {
  readonly host: string | null;
  readonly repository: string | null;
} {
  const identity = project?.repositoryIdentity;
  if (!identity || identity.provider !== "github") {
    return { host: null, repository: null };
  }
  const host =
    sourceControlDefinitions.changeRequestHost(identity, "github")?.toLowerCase() ?? null;
  const rawRepo = sourceControlDefinitions.repositorySelector(identity);
  const repository = rawRepo ? parseRepository(rawRepo) : null;
  return { host, repository };
}

function configuredGitHubHosts(settings: ServerSettings | undefined): ReadonlySet<string> {
  const raw = settings?.sourceControlHosts.github as
    | {
        readonly hosts?: Readonly<Record<string, { readonly enabled?: boolean }>>;
        readonly tokens?: Readonly<Record<string, unknown>>;
      }
    | undefined;
  const hosts = new Set<string>();
  for (const [host, entry] of Object.entries(raw?.hosts ?? {})) {
    if (entry?.enabled !== false) hosts.add(host.trim().toLowerCase());
  }
  for (const host of Object.keys(raw?.tokens ?? {})) {
    hosts.add(host.trim().toLowerCase());
  }
  return hosts;
}

function canonicalWorkflowRunUrl(host: string, repository: string, runId: number): string {
  const [owner, repo] = repository.split("/") as [string, string];
  return `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`;
}

export function parseGitHubWorkflowRunUrl(rawUrl: string): ResolvedWorkflowRunTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  const host = parsed.host.toLowerCase();
  if (!HOSTNAME_RE.test(host)) return null;
  const match = ACTIONS_RUN_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const [, owner, repo, rawRunId] = match;
  if (!owner || !repo || !rawRunId || !isValidSegment(owner) || !isValidSegment(repo)) {
    return null;
  }
  const runId = Number(rawRunId);
  if (!Number.isSafeInteger(runId) || runId <= 0) return null;
  const key = normalizeThreadWorkflowRunKey({ host, repository: `${owner}/${repo}`, runId });
  return {
    ...key,
    url: canonicalWorkflowRunUrl(key.host, key.repository, key.runId),
  };
}

export const resolveWorkflowRunTarget = Effect.fn("WorkflowRunWatch.resolveTarget")(function* (
  input: WorkflowRunTarget,
  options: {
    readonly project?: OrchestrationProjectShell | undefined;
    readonly settings?: ServerSettings | undefined;
    readonly requireTrustedHost?: boolean | undefined;
  } = {},
) {
  const projectGh = projectGitHubContext(options.project);
  let resolved: ResolvedWorkflowRunTarget;

  if (input.url !== undefined) {
    const parsed = parseGitHubWorkflowRunUrl(input.url);
    if (parsed === null) {
      return yield* new WorkflowRunUrlInvalidError({});
    }
    resolved = parsed;
  } else {
    const repository =
      input.repository !== undefined ? parseRepository(input.repository) : projectGh.repository;
    if (input.repository !== undefined && repository === null) {
      return yield* new WorkflowRunRepositoryInvalidError({ repository: input.repository });
    }
    if (repository === null || input.runId === undefined) {
      return yield* new WorkflowRunTargetIncompleteError({});
    }
    if (!Number.isSafeInteger(input.runId) || input.runId <= 0) {
      return yield* new WorkflowRunTargetIncompleteError({});
    }
    const host = (input.host ?? projectGh.host ?? "github.com").trim().toLowerCase();
    if (!HOSTNAME_RE.test(host)) {
      return yield* new WorkflowRunHostUntrustedError({ host });
    }
    const key = normalizeThreadWorkflowRunKey({ host, repository, runId: input.runId });
    resolved = {
      ...key,
      url: canonicalWorkflowRunUrl(key.host, key.repository, key.runId),
    };
  }

  if (options.requireTrustedHost !== false && !isPublicGitHubHost(resolved.host)) {
    const allowed = configuredGitHubHosts(options.settings);
    if (projectGh.host !== resolved.host && !allowed.has(resolved.host)) {
      return yield* new WorkflowRunHostUntrustedError({ host: resolved.host });
    }
  }

  return resolved;
});
