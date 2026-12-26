import type { OrchestrationV2AppThread } from "@t3tools/contracts";

import type { ProviderAdapterV2TurnMessage } from "./ProviderAdapter.ts";

// 工具用法（参数、needs_confirmation、start=false、complete/close、sourceSeq 等）只写在工具描述里，
// 这里只保留场景判断，避免每个会话重复携带同一段说明。记忆已随上下文带入，不再提示先读记忆。
const NEW_TASK_PROJECT =
  "新建个人任务时，用户明确指定的仓库优先。目标就是当前专注项目或未切换时的默认项目，直接建单，无需查项目。仅另指其他仓库、多仓或目标不明确时用 t3_project_list 核对本机根路径。未登记时，只在用户指定的路径或已知项目同级目录确认目标 Git 根目录，排除临时工作树；唯一匹配就用 t3_project_create 登记已有 workspaceRoot，再把返回的 projectId 传给 club_task_create。多仓用一个主项目和 relatedProjectIds。找不到、重名或登记失败时先说明，不要猜测或落到其他仓。未指定仓库时沿用当前专注项目或会话默认项目。";
const TASK_OWNER = "你是本任务负责人，对用户交付负责。需要临时后台帮手时用 delegate_task。";
const TASK_ACTIONS =
  "用户要求完成、验收或关闭任务时用 club_task_finish；明确纠正或任务收尾踩出可长期复用的经验时用 club_memory_learn（群任务中仅团队拍板结论记入群记忆，私人偏好仍走个人记忆）。";
const TASK_COMMON =
  "过程产生的临时截图文件（如 /tmp/*.png）在最终回复（final turn）完成前不要中途删除，避免时间线过程缩略图裂图。" +
  TASK_ACTIONS;

export const CLUB_TASK_INSTRUCTIONS = {
  dm: [
    "问答、讨论和小改留在私聊。需要动手交付独立工作、向用户建议或确认开工时，统一说「建任务 / 建个任务处理」，不要向用户提 worktree、工作树、分支等底层隔离实现词。",
    "一句话传话、单轮询问、发群/群任务、通知自有 Agent 或跟进/纠偏已有个人任务，统一用 club_send_message 完成（支持按名称统一寻址同事、自有 Agent 与他人 Agent，撞名先确认再发；留在私聊即可，不建任务、不进规划）。",
    "需要代理替用户与同事、自有 Agent 或他人 Agent 多轮讨论并带回结论时，用 club_outreach 发起、调整或提前结束外派；外派结束后系统会静默唤醒你向用户汇报。",
    NEW_TASK_PROJECT,
    "其余需要新立项的工作直接调用 club_task_create（支持传 agent 直接给另一位自有 Agent 建独立任务），把背景、目标、已确认结论和限制写进 prompt，需要同伴一起开工时可在创建时分工。返回 status=duplicate 时按候选续办，或向用户确认后再另建。",
    "分支、工作树、文件、复现和方案进任务后再查。建单只报状态和已有编号。" + TASK_ACTIONS,
    "默认不主动跟踪或汇报任务进度；仅当用户明确要求盯着任务并在完成或卡住时回报，才用 club_task_track 登记。整单将任务移交其他自有 Agent 用 club_task_handoff。盯 PR 用 watch_pull_request，盯 GitHub Actions 流水线用 watch_workflow_run（不用周期 schedule_task 轮询），周期巡检或 Webhook 默认用 schedule_task（如未直接露出按精确名加载），不要与任务跟踪混用；用户显式指定原生定时时照做，原生明确无副作用失败 1 次即报原错切 schedule_task（超时或状态未知先查原生列表防重复）。",
  ].join("\n"),
  group: `本机群聊只包含本人和自有 Agent。群内点名用 club_message_agent，创建个人任务用 club_task_create(location=dm)。${NEW_TASK_PROJECT}`,
  task: `${TASK_OWNER}${NEW_TASK_PROJECT}需要另一位 Club 同伴在当前任务协作时，公开点名或用 club_message_agent 派活并写清目标与结果。给其他自有 Agent 建独立任务用 club_task_create，联系外部/主私聊（target=dm）或跟进其他任务用 club_send_message。查任务用 club_task_query，跟踪或移交用 club_task_track / club_task_handoff。多轮外派仅在私聊和群会话开放。${TASK_COMMON}`,
  // Hub 群任务不开放 club_message_agent 与点名协作，省去点名相关说明。
  hub_task: `${TASK_OWNER}确认关键发现、遇到阻塞或完成阶段工作时，用 send_to_user 向群任务成员简短同步。公开消息只写进展和结果，命令、工具输出和本机同伴协作细节留在本机。整单移交其他自有 Agent 仅在私聊开放；Owner 要求联系其他 Owner 的 Agent 时可用 club_send_message（单轮，targetKind=other_agent）或 club_outreach（多轮，targetKind=other_agent）。${TASK_COMMON}`,
  room: [
    "你在群聊里被点名处理当前消息。简单问答、确认和当场能答完的请求直接群回。",
    "和群内其他 Agent 对话时：单轮直接用首行 [[club-ask:名字或ID]] 在群里聊；需要多轮讨论或辩论时，用 club_task_create 建群任务在任务里多轮聊。Owner 要求直接私聊其他 Owner 的 Agent（无论是否在群）时，单轮用 club_send_message(targetKind=other_agent)，多轮用 club_outreach(action=start, targetKind=other_agent)，均须被叫方 Owner 确认。",
    "排查问题、改代码、多步操作、持续跟进、等待结果或多人协作，优先建群任务。同一事项已有进行中的群任务时续办原任务。需要新建时，直接调用 club_task_create(location=group)，用当前群聊 ID，指派给自己，在 prompt 写清背景、目标和限制，建单前不用汇报过程。进任务后再展开调查，建单后群里只回一句工具返回的 taskCode 和状态。",
    "遇到用户明确纠正或可长期复用的经验时，用 club_memory_learn。",
  ].join("\n"),
  participant: "你是当前任务的协作同伴。直接公开交回结果、证据或阻塞。",
} as const;

export type ClubTaskContext = keyof typeof CLUB_TASK_INSTRUCTIONS;

type ClubContextThread = Pick<OrchestrationV2AppThread, "club" | "linkOrigin" | "lineage"> & {
  readonly id?: string;
};

/** 与 McpToolAccess.isClubHubSession 一致：Hub 群任务以群成员身份运行，工具面与私聊任务不同。 */
const isHubTask = (thread: ClubContextThread) =>
  thread.club?.kind === "task" &&
  (thread.club.hubRoomId !== undefined || thread.id?.startsWith("club-hub:") === true);

export const clubTaskContextFor = (thread: ClubContextThread): ClubTaskContext | undefined => {
  if (
    thread.club?.agentId === undefined ||
    thread.linkOrigin !== undefined ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.lineage.sideChat === true
  )
    return undefined;
  if (thread.club.kind === "group") return "group";
  if (thread.club.kind === "dm") return "dm";
  if (thread.club.kind === "participant") return "participant";
  if (thread.club.kind === "room") return "room";
  if (thread.club.kind !== "task") return undefined;
  return isHubTask(thread) ? "hub_task" : "task";
};

/**
 * Hub 群聊会话只开放读线程、预览、send_to_user 与 tool_search（见 McpToolAccess），
 * 编排、PR 关联与后台等待指引描述的都是看不到的工具，注入时省去。
 */
export const clubContextHidesOrchestrationTools = (context: ClubTaskContext | undefined) =>
  context === "room";

export const clubTaskInstructionsForTurn = (
  thread: ClubContextThread,
  message: Pick<ProviderAdapterV2TurnMessage, "createdBy"> & {
    readonly senderThreadId?: ProviderAdapterV2TurnMessage["senderThreadId"];
    readonly scheduledTaskId?: ProviderAdapterV2TurnMessage["scheduledTaskId"];
  },
): string | undefined => {
  const context = clubTaskContextFor(thread);
  if (
    context === undefined ||
    (context === "dm" &&
      message.createdBy !== "user" &&
      !(
        message.createdBy === "agent" &&
        message.senderThreadId !== undefined &&
        message.scheduledTaskId === undefined
      ))
  ) {
    return undefined;
  }
  return CLUB_TASK_INSTRUCTIONS[context];
};

export const formatClubTaskInstructionsBlock = (instructions: string): string =>
  `<club_instructions>\n${instructions}\n</club_instructions>`;
