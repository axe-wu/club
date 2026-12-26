import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { McpInvocationScope } from "./McpInvocationContext.ts";
import type { ClubSessionKind } from "./McpToolAccess.ts";

export const TOOL_SEARCH = "tool_search";
export const isClubTool = (name: string) => name.startsWith("club_");

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

/**
 * Club 会话在延迟加载模式下默认直出的高频工具，避免每次核心操作先走一轮 tool_search。
 * 私聊与私聊任务的记忆已全文带入上下文，club_memory_read 只经 tool_search 加载；
 * 群聊与群任务的群记忆过长时只带目录，仍直出。
 */
const CLUB_DIRECT_TOOLS: Readonly<Record<ClubSessionKind, ReadonlySet<string>>> = {
  dm: new Set([
    "club_task_query",
    "club_task_create",
    "club_send_message",
    "club_outreach",
    "club_custody",
    "club_group_search",
    "club_group_manage",
    "club_task_finish",
    "club_memory_learn",
    "schedule_task",
  ]),
  task: new Set([
    "club_task_query",
    "club_task_create",
    "club_send_message",
    "club_task_finish",
    "club_message_agent",
    "club_memory_learn",
    "schedule_task",
  ]),
  group: new Set([
    "club_message_agent",
    "club_group_manage",
    "club_task_create",
    "club_group_search",
  ]),
  hub_task: new Set([
    "club_task_finish",
    "club_memory_learn",
    "club_memory_read",
    "club_send_message",
    "club_outreach",
  ]),
  room: new Set([
    "club_task_create",
    "club_group_read_messages",
    "club_memory_learn",
    "club_memory_read",
    "club_send_message",
    "club_outreach",
    "club_group_search",
  ]),
  participant: new Set(["club_message_agent"]),
};

const PULL_REQUEST_AUX_TOOLS: ReadonlySet<string> = new Set([
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "list_thread_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "watch_workflow_run",
  "unwatch_workflow_run",
  "write_pull_request_guides",
  "read_pull_request_guide",
]);

const ISSUE_TOOLS: ReadonlySet<string> = new Set([
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
]);

/** 基于当前会话能力/环境开关过滤不可用工具，避免已关闭的预览、设备、Worktree、PR/Issue 或无 Forge 工具占上下文。 */
export const isToolEnabledForScope = (
  scope: McpInvocationScope | undefined,
  name: string,
): boolean => {
  if (scope?.thread === undefined) return true;
  if (
    (name.startsWith("preview_") || name.startsWith("t3_preview_")) &&
    !scope.capabilities.has("preview")
  ) {
    return false;
  }
  if (name.startsWith("device_") && !scope.capabilities.has("device")) {
    return false;
  }
  if (name.startsWith("t3_worktree_") && !scope.capabilities.has("worktree")) {
    return false;
  }
  const isForgeTool = name.startsWith("pull_request_") || name.startsWith("ci_");
  if (
    (isForgeTool || PULL_REQUEST_AUX_TOOLS.has(name)) &&
    !scope.capabilities.has("pull-requests")
  ) {
    return false;
  }
  if (scope.forge === false && isForgeTool) {
    return false;
  }
  if (ISSUE_TOOLS.has(name) && !scope.capabilities.has("issues")) {
    return false;
  }
  if (
    scope.linkedEnvironments === false &&
    (name === "t3_environment_links" ||
      name === "t3_environment_link" ||
      name === "t3_environment_unlink")
  ) {
    return false;
  }
  if (
    scope.thread.subagent === true &&
    (name === "watch_pull_request" ||
      name === "unwatch_pull_request" ||
      name === "watch_workflow_run" ||
      name === "unwatch_workflow_run")
  ) {
    return false;
  }
  return true;
};

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;
const chineseWords = new Intl.Segmenter("zh", { granularity: "word" });

export interface ListedTool {
  readonly name: string;
  readonly description: string;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      allowTool: (name: string) => boolean,
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      clubKind?: ClubSessionKind,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (tool: ListedTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

export const make = (
  tools: () => ReadonlyArray<ListedTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, allowTool) {
      const terms = (query.toLowerCase().match(/[a-z0-9_]+|\p{Script=Han}+/gu) ?? []).flatMap(
        (term) =>
          /\p{Script=Han}/u.test(term)
            ? [term, ...Array.from(chineseWords.segment(term), ({ segment }) => segment)]
            : [term],
      );
      const found = tools()
        .filter((tool) => tool.name !== TOOL_SEARCH && allowTool(tool.name))
        .map((tool) => ({ tool, score: score(tool, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map((match) => match.tool);
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found;
    }),
    isListed: (providerSessionId, tool, clubKind) =>
      DIRECT_TOOLS.has(tool) ||
      (clubKind !== undefined && CLUB_DIRECT_TOOLS[clubKind].has(tool)) ||
      loaded.get(providerSessionId)?.has(tool) === true,
  });
};
