import {
  ClubAgent,
  EnvironmentId,
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
  HUB_OUTREACH_MAX_TTL_MS,
  HUB_OUTREACH_MAX_TURNS,
  HUB_OUTREACH_MIN_TTL_MS,
  HubCreateTaskInput,
  HubRoomResult,
  HubSendMessageResult,
  MessageId,
  OrchestrationSearchThreadsInput,
  ClubMemoryEdit,
  ClubMemoryScope,
  NonNegativeInt,
  OrchestrationV2LearnRequestTarget,
  OrchestratorMcpCreatedThread,
  OrchestratorMcpFailure,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

import { CLUB_AGENT_MESSAGE_TOOL } from "../../../club/ClubAgentMessage.ts";
import * as ClubConfirmRequests from "../../../club/ClubConfirmRequests.ts";
import * as ClubLearnRequests from "../../../club/ClubLearnRequests.ts";
import * as ClubMemories from "../../../club/ClubMemories.ts";
import * as ClubOutreach from "../../../club/outreach/ClubOutreach.ts";
import * as ClubTaskTracking from "../../../club/ClubTaskTracking.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as Desktop from "../../../preview/DesktopBrowserChannel.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as Orchestrator from "../../OrchestratorMcpService.ts";

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const HUB_MESSAGE_MAX_ATTACHMENT_MB = Math.round(HUB_MESSAGE_MAX_ATTACHMENT_BYTES / (1024 * 1024));
const HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_MB = Math.round(
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024),
);
const attachmentPath = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
const attachmentPathsField = {
  attachments: Schema.optionalKey(
    Schema.Array(attachmentPath)
      .check(Schema.isMaxLength(HUB_MESSAGE_MAX_ATTACHMENTS))
      .annotate({
        description: `随消息附带的本机图片或安全文档绝对路径列表（支持 ~/ 与 file://，最多 ${HUB_MESSAGE_MAX_ATTACHMENTS} 个，单文件 ≤ ${HUB_MESSAGE_MAX_ATTACHMENT_MB}MB，总计 ≤ ${HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_MB}MB；仅限当前工作区/临时目录/Club 产物目录，且仅适用于 Hub 群聊与私聊同事）。`,
      }),
  ),
};
const groupId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u));
const OUTREACH_MIN_TTL_MINUTES = Math.ceil(HUB_OUTREACH_MIN_TTL_MS / 60_000);
const OUTREACH_MAX_TTL_MINUTES = Math.floor(HUB_OUTREACH_MAX_TTL_MS / 60_000);
const managedGroupId = Schema.Union([
  groupId,
  Schema.String.check(Schema.isPattern(/^club-local-group:[a-z0-9-]+$/iu)),
]);
const memberFields = {
  personIds: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(1000))),
  agentIds: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(100))),
};
const memberNameFields = {
  personNames: Schema.optionalKey(
    Schema.Array(id).check(Schema.isMaxLength(100)).annotate({
      description: "同事精确姓名或账号列表；未命中或重名时返回候选确认，不盲拉。",
    }),
  ),
  agentNames: Schema.optionalKey(
    Schema.Array(id).check(Schema.isMaxLength(50)).annotate({
      description: "自有 Agent 唯一名字列表；未命中或重名时返回候选确认。",
    }),
  ),
};
const profile = Schema.Struct({
  agentId: id,
  name: ClubAgent.fields.name,
  description: ClubAgent.fields.description,
});
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [Invocation.McpInvocationContext, ThreadManagement.ThreadManagementService],
};
const group = {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    Desktop.DesktopBrowserChannel,
    ClubConfirmRequests.ClubConfirmRequests,
  ],
  success: Schema.Json,
};
const writeKey = { clientRequestId: Schema.optionalKey(id) };
const taskTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
  description:
    "简短定位标题，中文建议 10~16 字（不超过 18 字），核心对象与动作前置，不带括号备注、过程词或长句拼接。",
});
const noteText = TrimmedNonEmptyString.check(Schema.isMaxLength(8000));
const taskProject = Schema.Struct({
  id: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.String,
});
const taskNumber = Schema.optionalKey(PositiveInt);
const trackedTaskSummary = Schema.Struct({
  threadId: ThreadId,
  taskNumber,
  title: Schema.String,
  state: Schema.Literals(["active", "terminal"]),
  outcome: Schema.optionalKey(
    Schema.Literals(["completed", "needs_human", "failed", "stopped", "closed"]),
  ),
  detail: Schema.optionalKey(Schema.String),
  link: Schema.String,
});
const trackingSummary = Schema.Struct({
  trackingId: id,
  status: Schema.Literals(["active", "woken", "cancelled"]),
  note: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  wokenAt: Schema.NullOr(Schema.String),
  cancelledAt: Schema.NullOr(Schema.String),
  tasks: Schema.Array(trackedTaskSummary),
});

const sendSuggestionReason = Schema.Literals(["substring", "homophone", "pinyin", "similar"]);
const sendGroupCandidate = Schema.Struct({
  id: id,
  name: Schema.String,
  matchReason: Schema.optionalKey(sendSuggestionReason),
});
const sendMentionCandidate = Schema.Struct({
  actorKind: Schema.Literals(["user", "agent"]),
  actorId: id,
  name: Schema.String,
  account: Schema.optionalKey(Schema.String),
  matchReason: Schema.optionalKey(sendSuggestionReason),
});
const sendPersonCandidate = Schema.Struct({
  targetKind: Schema.optionalKey(Schema.Literals(["person", "own_agent", "other_agent"])),
  id: id,
  name: Schema.String,
  account: Schema.optionalKey(Schema.String),
  ownerUserId: Schema.optionalKey(id),
  ownerName: Schema.optionalKey(Schema.String),
  mentionable: Schema.optionalKey(Schema.Boolean),
  online: Schema.optionalKey(Schema.Boolean),
  matchReason: Schema.optionalKey(sendSuggestionReason),
});
const sendConfirmationReason = Schema.Literals([
  "group_not_found",
  "group_ambiguous",
  "mention_not_found",
  "mention_ambiguous",
  "person_not_found",
  "person_ambiguous",
  "target_not_found",
  "target_ambiguous",
]);
const sendUnresolvedMention = Schema.Struct({
  query: Schema.String,
  reason: Schema.Literals(["mention_not_found", "mention_ambiguous"]),
  candidates: Schema.Array(sendMentionCandidate),
  suggestions: Schema.Array(sendMentionCandidate),
});
const sendMessageResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("sent"),
    target: Schema.Literals(["group", "person"]),
    ...HubSendMessageResult.fields,
    resolvedGroup: Schema.optionalKey(Schema.Struct({ id: id, name: Schema.String })),
    resolvedPerson: Schema.optionalKey(
      Schema.Struct({ id: id, name: Schema.String, account: Schema.String }),
    ),
    resolvedMentions: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          actorKind: Schema.Literals(["user", "agent"]),
          actorId: id,
          name: Schema.String,
        }),
      ),
    ),
  }),
  Schema.Struct({
    status: Schema.Literal("sent"),
    target: Schema.Literals(["own_agent", "local_task"]),
    threadId: ThreadId,
    targetKind: Schema.Literals(["dm", "task"]),
    targetAgentId: id,
    targetAgentName: Schema.String,
    targetTitle: Schema.String,
    taskNumber,
    messageId: MessageId,
    runId: RunId,
    runStatus: Schema.String,
    delivery: Schema.String,
    link: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("pending_approval"),
    target: Schema.Literal("other_agent"),
    outreachId: groupId,
    targetAgentId: id,
    targetAgentName: Schema.String,
    targetOwnerName: Schema.optionalKey(Schema.String),
    note: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("needs_confirmation"),
    sent: Schema.Literal(false),
    target: Schema.Literals(["group", "person", "actor", "dm"]),
    reason: sendConfirmationReason,
    message: Schema.String,
    resolvedGroup: Schema.optionalKey(Schema.Struct({ id: id, name: Schema.String })),
    unresolved: Schema.optionalKey(Schema.Array(sendUnresolvedMention)),
    suggestions: Schema.Array(
      Schema.Union([sendGroupCandidate, sendMentionCandidate, sendPersonCandidate]),
    ),
    candidates: Schema.Array(
      Schema.Union([sendGroupCandidate, sendMentionCandidate, sendPersonCandidate]),
    ),
    groupMembers: Schema.optionalKey(Schema.Array(sendMentionCandidate)),
  }),
]);

const hidden = <T extends Tool.Any>(tool: T): T =>
  tool.annotate(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients) as T;

const alwaysLoad = <T extends Tool.Any>(tool: T): T =>
  tool.annotate(Tool.Meta, {
    "anthropic/alwaysLoad": true,
    "antigravity/alwaysLoad": true,
  }) as T;

export const ClubToolkit = Toolkit.make(
  alwaysLoad(
    hidden(
      Tool.make(CLUB_AGENT_MESSAGE_TOOL, {
        ...shared,
        dependencies: [...shared.dependencies, Settings.ServerSettingsService, Digest.Digest],
        description:
          "当前任务公开派活用 dispatch（targets 传 ID 或唯一完整名字），调用后可继续本轮。与其他成员无关的细节可用 send 私下传话（target 传已加入成员，≤2 人自动公开），不唤醒主私聊。仅在处理私下输入且需公开结论时用 publish。普通发言直接输出。仅传话时可设 finish=true。",
        parameters: Schema.Union([
          Schema.Struct({
            action: Schema.Literal("send"),
            target: id.annotate({ description: "当前任务其他成员的唯一完整名字或 ID。" }),
            note: noteText,
            requiresReply: Schema.Boolean,
            finish: Schema.optionalKey(Schema.Boolean),
            ...writeKey,
          }),
          Schema.Struct({
            action: Schema.Literal("dispatch"),
            targets: Schema.Array(id).check(Schema.isMinLength(1)),
            text: noteText,
            requiresReply: Schema.optionalKey(Schema.Boolean),
            ...writeKey,
          }),
          Schema.Struct({ action: Schema.Literal("publish"), text: noteText, ...writeKey }),
        ]),
        success: Schema.Struct({ messageId: MessageId, target: Schema.optionalKey(id) }),
      }),
    ),
  ),
  hidden(
    Tool.make("club_agent_profile_read", {
      ...shared,
      dependencies: [...shared.dependencies, Settings.ServerSettingsService],
      description: "查看当前 Club Agent 的档案、名字和身份说明（profile, name）。",
      success: profile,
    }).annotate(Tool.Readonly, true),
  ),
  hidden(
    Tool.make("club_agent_profile_update", {
      ...shared,
      dependencies: [
        ...shared.dependencies,
        SecureRandom.SecureRandom,
        Settings.ServerSettingsService,
        Desktop.DesktopBrowserChannel,
        ThreadCommandExecutor.ThreadCommandExecutor,
      ],
      description: "为当前 Club Agent 改名或改身份说明。成功后返回已保存档案（rename, profile）。",
      parameters: Schema.Struct({
        name: Schema.optionalKey(ClubAgent.fields.name.check(Schema.isMaxLength(128))),
        description: Schema.optionalKey(
          ClubAgent.fields.description.check(Schema.isMaxLength(4000)),
        ),
      }),
      success: profile,
    }),
  ),
  hidden(
    Tool.make("club_group_search", {
      ...group,
      dependencies: [...group.dependencies, Settings.ServerSettingsService],
      description:
        "查人员、群、Agent。群任务用 club_task_query。群默认公开，view=local 查本机群，joined 查已加入群，includeMembers=true 带成员，groupId 查单群成员。Agent 默认本机，agentScope=directory 查联机目录。代发用 club_send_message。",
      parameters: Schema.Struct({
        kind: Schema.optionalKey(Schema.Literals(["groups", "people", "agents", "members"])),
        query: Schema.optionalKey(id),
        groupId: Schema.optionalKey(managedGroupId),
        limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
        agentScope: Schema.optionalKey(Schema.Literal("directory")),
        view: Schema.optionalKey(Schema.Literals(["joined", "public", "local"])),
        includeMembers: Schema.optionalKey(Schema.Boolean),
      }),
    }).annotate(Tool.Readonly, true),
  ),
  alwaysLoad(
    hidden(
      Tool.make("club_group_manage", {
        ...group,
        dependencies: [
          ...group.dependencies,
          Digest.Digest,
          Settings.ServerSettingsService,
          Projects.ProjectService,
        ],
        description:
          "Club 拉群（create group, invite members）。create 传 name、visibility，仅邀请自有 Agent 时使用 private。add_members 传 groupId 或群名 group。成员用 personIds/agentIds 或 personNames（准确姓名或账号）/agentNames（唯一自有名字）。重名、未命中先确认，禁止盲拉。",
        parameters: Schema.Union([
          Schema.Struct({
            action: Schema.Literal("create"),
            name: id,
            description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
            visibility: Schema.Literals(["private", "public"]),
            ...memberFields,
            ...memberNameFields,
            ...writeKey,
          }),
          Schema.Struct({
            action: Schema.Literal("add_members"),
            groupId: Schema.optionalKey(
              managedGroupId.annotate({ description: "目标群 ID（与 group 二选一）。" }),
            ),
            group: Schema.optionalKey(
              id.annotate({ description: "已加入群名称（与 groupId 二选一）。" }),
            ),
            ...memberFields,
            ...memberNameFields,
          }),
        ]),
      }),
    ),
  ),
  alwaysLoad(
    hidden(
      Tool.make("club_send_message", {
        ...shared,
        dependencies: [
          ...group.dependencies,
          ClubOutreach.ClubOutreach,
          Digest.Digest,
          Orchestrator.OrchestratorMcpService,
          Projects.ProjectService,
          SecureRandom.SecureRandom,
          Settings.ServerSettingsService,
        ],
        description:
          "发送消息。1）传 to（或 targetKind + targetId）统一寻址同事、自有 Agent 或他人 Agent：同事发两人私聊（支持 attachments，仅本机私聊/任务可用）；本任务内自己直接回复即可（不要转回自己私聊），同伴协作请用 club_message_agent，确需发自有 Agent 主私聊传 target=dm；他人 Agent（other_agent）发起 1 问 1 答审批请求（群聊/群任务里经 Owner 触发时也可用，须被叫方 Owner 确认）；撞名返回 needs_confirmation。2）传 taskNumber 或 threadId 跟进本机个人任务（支持 steer/queue）。3）发群或群任务传 target=group（groupId 或 group；可选 mentionNames/replyToSeq/attachments）。兼容 target=person。（send message, agent, person, group, task, dm, mention, image, attachment）",
        parameters: Schema.Struct({
          target: Schema.optionalKey(
            Schema.Literals(["group", "person", "actor", "dm"]).annotate({
              description: "群聊或群任务传 group，明确找自有 Agent 主私聊传 dm，其他情况省略。",
            }),
          ),
          groupId: Schema.optionalKey(
            groupId.annotate({
              description:
                "已加入的群 ID 或群任务 roomId（target=group 时与 group 二选一；已知 ID 时优先传）。",
            }),
          ),
          group: Schema.optionalKey(
            id.annotate({
              description:
                "已加入的群名称、群任务编号（如 CLUB-16 / 群任务 #16）或群任务名（target=group 时与 groupId 二选一）。",
            }),
          ),
          mentionNames: Schema.optionalKey(
            Schema.Array(id).check(Schema.isMaxLength(50)).annotate({
              description: "群内 @ 提及的成员名称（人或 Agent；仅群内唯一命中时直发）。",
            }),
          ),
          mentionUserIds: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(50))),
          mentionAgentIds: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(20))),
          replyToSeq: Schema.optionalKey(PositiveInt),
          to: Schema.optionalKey(
            id.annotate({
              description:
                "统一寻址目标名称或账号：同事姓名/账号、本机自有 Agent 名/ID、他人 Agent 名（或「王磊的小码」）。",
            }),
          ),
          targetKind: Schema.optionalKey(
            Schema.Literals(["person", "own_agent", "other_agent"]).annotate({
              description: "重名消歧后或已知类型时指定目标类别（配合 targetId）。",
            }),
          ),
          targetId: Schema.optionalKey(
            id.annotate({ description: "明确目标 ID（同事 userId、自有/他人 Agent ID）。" }),
          ),
          personId: Schema.optionalKey(id.annotate({ description: "兼容字段：同事用户 ID。" })),
          person: Schema.optionalKey(
            id.annotate({ description: "兼容字段：目标名称或账号（走统一寻址）。" }),
          ),
          taskNumber: Schema.optionalKey(
            PositiveInt.annotate({ description: "目标本机个人任务编号（如 172）。" }),
          ),
          threadId: Schema.optionalKey(
            ThreadId.annotate({ description: "目标本机自有任务或私聊的 threadId。" }),
          ),
          text: noteText,
          ...attachmentPathsField,
          mode: Schema.optionalKey(
            Schema.Literals(["auto", "queue", "steer"]).annotate({
              description:
                "私聊和指定任务默认 auto（空闲立即执行，忙碌排队），steer 中途纠偏，queue 强制排队。",
            }),
          ),
          ...writeKey,
        }),
        success: sendMessageResult,
      }),
    ),
  ),
  hidden(
    Tool.make("club_group_read_messages", {
      ...group,
      description:
        "读取已加入的 Club 群、群任务或人人私聊的消息（按编号升序，默认最近 30 条；beforeSeq 向前翻页；优先命中本机已同步缓存）。支持传房间 ID groupId（含 club_task_query 返回的群任务 roomId），或传已加入群名/群任务编号（如 CLUB-16，兼容 群任务 #16、群#16）到 group；未命中/歧义时返回 status=needs_confirmation 与候选。Hub 群会话只能读当前群及其群任务（read group messages）。",
      parameters: Schema.Struct({
        groupId: Schema.optionalKey(
          groupId.annotate({ description: "群、群任务或私聊房间 ID（与 group 二选一）。" }),
        ),
        group: Schema.optionalKey(
          id.annotate({
            description:
              "已加入的群名称、群任务编号（如 CLUB-16，兼容 群任务 #16 / 群#16）或群任务名（与 groupId 二选一）。",
          }),
        ),
        beforeSeq: Schema.optionalKey(PositiveInt),
        limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
      }),
    }).annotate(Tool.Readonly, true),
  ),
  alwaysLoad(
    hidden(
      Tool.make("club_task_create", {
        ...shared,
        dependencies: [
          ...shared.dependencies,
          Desktop.DesktopBrowserChannel,
          ClubConfirmRequests.ClubConfirmRequests,
          Digest.Digest,
          Orchestrator.OrchestratorMcpService,
          Projects.ProjectService,
          SecureRandom.SecureRandom,
          Settings.ServerSettingsService,
        ],
        description:
          "创建 Club 任务。当前专注项目或未切换时的默认项目直接建单，省略 projectId。仅另指其他仓库、多仓或目标不明确时用 t3_project_list 核对路径，未登记的已有仓库用 t3_project_create 登记后传 projectId。本机自有会话（私聊或个人任务）用 location=dm，默认启动执行（start=true）；可传 agent（本机另一位自有 Agent 的唯一名字或 ID）直接为对方创建独立任务，省略则为自己建任务。用户要求稍后做或先记想法时传 start=false，同时仍用 prompt 记清背景、目标、已确认结论和限制，保存为「稍后」任务而不启动。私聊/个人建任务由服务端去重，无需先查询：目标 Agent 已有同目标可续办任务时返回 status=duplicate 与候选，续办用 club_send_message 或 t3_thread_send，用户确认另建时再传 allowDuplicate=true。可用 participants 带其他自有 Agent 一起开工（传 ID 或唯一完整名字，需传 prompt 且 start 不为 false），同时用 prompt 写清目标和各自分工（含负责方自己的部分）。开启多机负载均衡时，自动按负载分流至空闲远程机或在缺仓时弹出异步确认卡；用户显式指定机器或要求放到空闲机器时可传 targetMachine（机器名、environmentId 或 'idle'），明确依赖本机独占资源（如本机 iOS 模拟器、钥匙串、未推送本地目录）时传 localOnly=true。群任务用 location=group、groupId 和 assigneeAgentId（群内自有 Agent）。同群默认关联触发消息，指定来源用 sourceSeq。向用户回报群任务编号时，原样使用返回的 taskCode。",
        parameters: Schema.Union([
          Schema.Struct({
            location: Schema.Literal("dm"),
            projectId: Schema.optionalKey(
              ProjectId.annotate({
                description: "用户指定的本机主项目，作为任务工作目录。优先于 Zoom 和默认项目。",
              }),
            ),
            relatedProjectIds: Schema.optionalKey(
              Schema.Array(ProjectId).annotate({
                description: "多仓任务还涉及的本机项目，仅关联筛选，不切换工作目录。",
              }),
            ),
            agent: Schema.optionalKey(
              id.annotate({
                description:
                  "可选。指定本机另一位自有 Agent 的唯一名字或 ID，直接为对方创建独立任务；省略则为当前 Agent 自己建任务。",
              }),
            ),
            title: taskTitle,
            prompt: Schema.optionalKey(
              noteText.annotate({
                description:
                  "任务背景、目标、已确认结论和限制；即使 start=false 放入「稍后」也应尽量写清，供后续查看与首轮执行。",
              }),
            ),
            start: Schema.optionalKey(
              Schema.Boolean.annotate({
                description:
                  "是否立即启动执行。默认 true；设为 false 时仅保存标题与 prompt 背景并放入「稍后」，不启动运行。",
              }),
            ),
            participants: Schema.optionalKey(
              Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(129))),
            ),
            targetMachine: Schema.optionalKey(
              id.annotate({
                description:
                  "可选。显式指定运行机器（机器名称或 environmentId），或传 'idle' 优先选最空闲远程机；省略则按负载均衡设置自动决策。",
              }),
            ),
            localOnly: Schema.optionalKey(
              Schema.Boolean.annotate({
                description:
                  "可选。任务明确依赖本机独占资源（如本机 iOS 模拟器、本机钥匙串或未推送本地目录）时传 true，强制留在本机运行。",
              }),
            ),
            allowDuplicate: Schema.optionalKey(
              Schema.Boolean.annotate({
                description:
                  "仅在返回 status=duplicate 后用户确认仍要另建同目标任务时传 true；默认由服务端按同一私聊、同项目、可续办且标题同目标去重。",
              }),
            ),
            ...writeKey,
          }),
          Schema.Struct({
            location: Schema.Literal("group"),
            groupId,
            title: taskTitle,
            prompt: HubCreateTaskInput.fields.body,
            assigneeAgentId: HubCreateTaskInput.fields.assigneeAgentId,
            sourceSeq: HubCreateTaskInput.fields.sourceSeq,
            ...writeKey,
          }),
        ]),
        success: Schema.Union([
          Schema.Struct({
            threads: Schema.Array(
              Schema.Struct({ ...OrchestratorMcpCreatedThread.fields, taskNumber }),
            ),
            scheduledEnvironmentId: Schema.optionalKey(EnvironmentId),
            scheduledEnvironmentLabel: Schema.optionalKey(Schema.String),
            loadBalancingNotice: Schema.optionalKey(Schema.String),
          }),
          Schema.Struct({ ...HubRoomResult.fields, taskCode: Schema.optionalKey(Schema.String) }),
          Schema.Struct({
            status: Schema.Literal("duplicate"),
            candidates: Schema.Array(
              Schema.Struct({
                threadId: ThreadId,
                title: Schema.String,
                taskNumber,
                taskCode: Schema.optionalKey(Schema.String),
                link: Schema.String,
                running: Schema.Boolean,
              }),
            ),
            note: Schema.String,
          }),
          Schema.Struct({
            status: Schema.Literal("pending"),
            confirmId: id,
            deliveredToThreadId: Schema.optionalKey(ThreadId),
            note: Schema.optionalKey(Schema.String),
          }),
        ]),
      }),
    ),
  ),
  alwaysLoad(
    hidden(
      Tool.make("club_task_query", {
        ...shared,
        dependencies: [
          ...shared.dependencies,
          Desktop.DesktopBrowserChannel,
          Projects.ProjectService,
          ThreadSearch.ThreadSearch,
          Settings.ServerSettingsService,
        ],
        description:
          "个人任务返回 projectId、project（含名称与根目录）及关联项目，可用 projectId 筛选主项目和关联项目。查询 Owner 可见的全部任务（个人任务、本机自有 Agent 任务及已加入群的群任务）。支持 taskNumber 精确按编号查询，或传 query（关键词、编号如 111 / #111 / 任务 #111 / CLUB-16 / MY-135 / 群任务 #16、房间或线程 ID），以及按 tags/kind/segment/group 过滤；纯正整数 query 优先精确命中任务编号并跳过全文扫库，个人与群任务撞号时同时返回并明确区分 kind 与 taskCode。taskCode 与界面展示一致（个人任务「任务 #N」、群任务每群唯一编号如「CLUB-16」），向用户提及任务时用它。群任务返回 roomId（可直接传 club_group_read_messages / club_send_message 的 groupId 或 club_task_finish 的 groupTaskId）。（find tasks）",
        parameters: Schema.Struct({
          projectId: Schema.optionalKey(ProjectId),
          taskNumber: Schema.optionalKey(
            PositiveInt.annotate({
              description:
                "按任务编号精确查询（如 111）：未指定 group 时严格匹配 taskNumber 字段（个人与群任务同号同时返回并区分 kind/taskCode）；配合 group 时同时支持匹配该群的群内序号 groupTaskSeq。",
            }),
          ),
          query: Schema.optionalKey(
            OrchestrationSearchThreadsInput.fields.query.annotate({
              description:
                "关键词、任务编号（如 111 / #111 / 任务 #111 / CLUB-16）或 threadId / roomId。",
            }),
          ),
          tags: Schema.optionalKey(
            Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64)))
              .check(Schema.isMinLength(1), Schema.isMaxLength(10))
              .annotate({
                description:
                  "按标签过滤（全部命中）。支持自定义标签及内置维度：个人任务/群任务、关注中/稍后/已完成、已废弃、我发起/协办/待审批、群短码/群名。",
              }),
          ),
          kind: Schema.optionalKey(
            Schema.Literals(["all", "dm", "group"]).annotate({
              description:
                "按任务类型过滤：all（全部，默认）、dm（仅个人任务）、group（仅群任务）。",
            }),
          ),
          segment: Schema.optionalKey(
            Schema.Literals(["following", "later", "completed"]).annotate({
              description:
                "按分组过滤：following（关注中/进行中）、later（稍后）、completed（已完成）。",
            }),
          ),
          group: Schema.optionalKey(
            id.annotate({ description: "按群 ID、群短码（如 CLUB）或群名称筛选群任务。" }),
          ),
          limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
        }),
        success: Schema.Struct({
          tasks: Schema.Array(
            Schema.Struct({
              kind: Schema.Literals(["dm", "group"]),
              projectId: Schema.optionalKey(ProjectId),
              project: Schema.optionalKey(taskProject),
              relatedProjects: Schema.optionalKey(Schema.Array(taskProject)),
              taskCode: Schema.optionalKey(
                Schema.String.annotate({
                  description: "与界面一致的任务编号：个人任务「任务 #N」，群任务「CLUB-16」。",
                }),
              ),
              shortCode: Schema.optionalKey(
                Schema.String.annotate({ description: "群短码编号（如 CLUB-16）。" }),
              ),
              threadId: Schema.optionalKey(ThreadId),
              roomId: Schema.optionalKey(groupId),
              taskNumber,
              groupTaskSeq: Schema.optionalKey(PositiveInt),
              taskKey: Schema.optionalKey(Schema.String),
              parentGroupId: Schema.optionalKey(groupId),
              parentGroupName: Schema.optionalKey(Schema.String),
              title: Schema.String,
              status: Schema.String,
              segment: Schema.Literals(["following", "later", "completed"]),
              settled: Schema.Boolean,
              archived: Schema.Boolean.annotate({
                description: "已废弃或已归档的任务需要先重开。",
              }),
              relation: Schema.optionalKey(
                Schema.Literals(["mine", "assist", "pending_approval", "group"]),
              ),
              tags: Schema.Array(Schema.String),
              customTags: Schema.optionalKey(Schema.Array(Schema.String)),
              canFollowUp: Schema.Boolean.annotate({
                description:
                  "是否属于当前会话可续办的范围。未归档但不可续办时，到原任务或来源私聊继续。",
              }),
              canJoin: Schema.Boolean,
              updatedAt: Schema.String,
              agentId: Schema.optionalKey(Schema.String),
              latestRunId: Schema.optionalKey(Schema.NullOr(RunId)),
              link: Schema.optionalKey(Schema.String),
              snippet: Schema.optionalKey(Schema.String),
            }),
          ),
        }),
      }).annotate(Tool.Readonly, true),
    ),
  ),
  hidden(
    Tool.make("club_task_track", {
      ...shared,
      dependencies: [
        ...shared.dependencies,
        Desktop.DesktopBrowserChannel,
        ClubTaskTracking.ClubTaskTracking,
        Settings.ServerSettingsService,
      ],
      description:
        "仅在用户明确要求跟踪任务并回报时使用（支持私聊与个人任务会话）：登记（create）、查看（list）或取消（cancel）一次性任务跟踪。跟踪自有群任务时，将 club_task_query 返回的 threadId 传入 threadIds。支持单任务或多任务批量跟踪（不能跟踪当前所在任务自身）；组内全部任务到达终态（主责与协作者均空闲且无后台/PR监控，或待人工介入/失败停止）后系统会静默唤醒当前会话一次统一汇报，未全部终态前不打扰。按时间周期巡检请用 schedule_task，勿混用。",
      parameters: Schema.Union([
        Schema.Struct({
          action: Schema.Literal("create"),
          threadIds: Schema.optionalKey(
            Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
          ),
          taskNumbers: Schema.optionalKey(
            Schema.Array(PositiveInt).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
          ),
          note: Schema.optionalKey(
            TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
              description: "唤醒汇报时的关注重点（可选）。",
            }),
          ),
          ...writeKey,
        }),
        Schema.Struct({
          action: Schema.Literal("list"),
          includeHistory: Schema.optionalKey(Schema.Boolean),
        }),
        Schema.Struct({
          action: Schema.Literal("cancel"),
          trackingId: id,
        }),
      ]),
      success: Schema.Union([
        Schema.Struct({
          status: Schema.Literal("tracking"),
          tracking: trackingSummary,
        }),
        Schema.Struct({
          status: Schema.Literal("already_terminal"),
          tasks: Schema.Array(trackedTaskSummary),
        }),
        Schema.Struct({
          trackings: Schema.Array(trackingSummary),
        }),
        Schema.Struct({
          trackingId: id,
          status: Schema.Literal("cancelled"),
          wasActive: Schema.Boolean,
        }),
      ]),
    }),
  ),
  hidden(
    Tool.make("club_task_join", {
      ...shared,
      dependencies: [...shared.dependencies, Settings.ServerSettingsService, Digest.Digest],
      description:
        "以自己身份加入同项目的原任务，在该任务中执行 message 并公开回复。支持传 taskNumber 或 threadId；仅在用户已要求协作时调用。",
      parameters: Schema.Struct({
        threadId: Schema.optionalKey(
          ThreadId.annotate({ description: "目标任务 threadId（与 taskNumber 二选一）。" }),
        ),
        taskNumber,
        message: noteText,
        ...writeKey,
      }),
      success: Schema.Struct({ threadId: ThreadId, link: Schema.String }),
    }),
  ),
  alwaysLoad(
    hidden(
      Tool.make("club_task_finish", {
        ...shared,
        dependencies: [
          ...shared.dependencies,
          Desktop.DesktopBrowserChannel,
          ClubConfirmRequests.ClubConfirmRequests,
          Digest.Digest,
          Settings.ServerSettingsService,
        ],
        description:
          "按用户明确指令收尾自己或同项目本机自有 Agent 的 Club 任务：用户要求完成、验收或关闭/关掉任务时默认走 complete（已完成）；仅在用户明确要求废弃、作废、取消或不再继续时走 close（废弃归档）。私聊或操作他人任务传 taskNumber，批量收尾多个任务一次传 taskNumbers（避免逐条弹卡），当前任务对话可省略；收尾 Owner 有权办理的群任务传 groupTaskId。未收到明确要求时勿调用；返回 pending 时把发卡作为本轮最后一步，直接简短收尾（不要复述卡内清单或继续额外耗时调用）。",
        parameters: Schema.Struct({
          action: Schema.Literals(["complete", "close"]),
          taskNumber,
          taskNumbers: Schema.optionalKey(
            Schema.Array(PositiveInt)
              .check(Schema.isMinLength(1), Schema.isMaxLength(20))
              .annotate({
                description:
                  "批量收尾的任务编号列表（如 [127, 128, 129, 130]），需确认时聚合为一张批量确认卡。",
              }),
          ),
          groupTaskId: Schema.optionalKey(groupId),
        }),
        success: Schema.Struct({
          taskNumber,
          taskNumbers: Schema.optionalKey(Schema.Array(PositiveInt)),
          status: Schema.Literals(["completed", "closed", "pending"]),
          confirmId: Schema.optionalKey(id),
          deliveredToThreadId: Schema.optionalKey(ThreadId),
          merged: Schema.optionalKey(Schema.Boolean),
          note: Schema.optionalKey(Schema.String),
          results: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                threadId: ThreadId,
                taskNumber,
                title: Schema.String,
                status: Schema.Literals(["completed", "closed", "skipped", "pending"]),
              }),
            ),
          ),
        }),
      }),
    ),
  ),
  hidden(
    Tool.make("club_task_handoff", {
      ...shared,
      dependencies: [
        ...shared.dependencies,
        Desktop.DesktopBrowserChannel,
        ClubConfirmRequests.ClubConfirmRequests,
        ClubTaskTracking.ClubTaskTracking,
        Digest.Digest,
        Settings.ServerSettingsService,
      ],
      description:
        "将一条已停止的本机 Club 个人任务整单移交给另一位自有 Agent（支持私聊与个人任务会话），保留编号与历史并切换运行时/模型。支持直接传 taskNumber（或 taskId）与接收 Agent 名字/ID（targetAgent 或 targetAgentId）。附 handoffNote 时默认自动启动接棒；仅委派部分子活请用 delegate_task（transfer task ownership）。",
      parameters: Schema.Struct({
        location: Schema.optionalKey(Schema.Literal("dm")),
        taskId: Schema.optionalKey(
          ThreadId.annotate({ description: "原任务的 threadId（与 taskNumber 二选一）。" }),
        ),
        taskNumber,
        targetAgentId: Schema.optionalKey(
          id.annotate({
            description: "接手自有 Agent 的 ID 或唯一名字（与 targetAgent 二选一）。",
          }),
        ),
        targetAgent: Schema.optionalKey(
          id.annotate({
            description: "接手自有 Agent 的唯一名字或 ID（与 targetAgentId 二选一）。",
          }),
        ),
        handoffNote: Schema.optionalKey(
          TrimmedNonEmptyString.check(Schema.isMaxLength(4000)).annotate({
            description: "简明交接说明：当前进展、关键结论和下一步待办。",
          }),
        ),
        autoStart: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "交接后是否自动向接收 Agent 发送接棒消息启动执行。传了 handoffNote 时默认 true。",
          }),
        ),
        ...writeKey,
      }),
      success: Schema.Struct({
        status: Schema.optionalKey(Schema.Literals(["completed", "pending"])),
        confirmId: Schema.optionalKey(id),
        deliveredToThreadId: Schema.optionalKey(ThreadId),
        note: Schema.optionalKey(Schema.String),
        threadId: ThreadId,
        taskNumber,
        title: Schema.String,
        previousAgentId: id,
        agentId: id,
        started: Schema.optionalKey(Schema.Boolean),
        cleanedTrackings: Schema.optionalKey(NonNegativeInt),
        link: Schema.String,
      }),
    }),
  ),
  alwaysLoad(
    hidden(
      Tool.make("club_outreach", {
        ...shared,
        dependencies: [
          ...shared.dependencies,
          Desktop.DesktopBrowserChannel,
          ClubConfirmRequests.ClubConfirmRequests,
          ClubOutreach.ClubOutreach,
          Digest.Digest,
          Projects.ProjectService,
          SecureRandom.SecureRandom,
          Settings.ServerSettingsService,
        ],
        description:
          "仅限 Owner 直接要求时，发起（start）、中途调整（update）或提前结束（stop）多轮外派讨论。私聊中支持同事、本机自有 Agent 或他人 Agent；群聊/群任务会话仅支持跨 Owner 他人 Agent（other_agent，单轮询问请用 club_send_message）。发起多轮外派都会先在 Owner 私聊弹出确认卡确认目的、轮次与时限；目标为他人 Agent 时还会由对方 Agent 在对方 Owner 私聊发送审批卡批准会话；聊完或到点后会回到 Owner 私聊汇报。action=start 传 goal、openingText，已知 ID 时只用 targetKind 和 targetId 指定对象，否则用 to 按姓名或账号查找；action=update 调整进行中外派；action=stop 提前结束或撤回。",
        parameters: Schema.Union([
          Schema.Struct({
            action: Schema.Literal("start"),
            to: Schema.optionalKey(
              id.annotate({
                description:
                  "统一寻址外派对象：同事姓名/账号、本机自有 Agent 名/ID、他人 Agent 名（或「王磊的小码」）。",
              }),
            ),
            targetKind: Schema.optionalKey(
              Schema.Literals(["person", "own_agent", "other_agent"]).annotate({
                description: "重名消歧后或已知类型时指定目标类别（配合 targetId）。",
              }),
            ),
            targetId: Schema.optionalKey(
              id.annotate({ description: "明确目标 ID（同事 userId、自有/他人 Agent ID）。" }),
            ),
            person: Schema.optionalKey(
              id.annotate({ description: "兼容字段：外派对象名称或账号（走统一寻址）。" }),
            ),
            personId: Schema.optionalKey(
              id.annotate({ description: "兼容字段：重名时选定的同事用户 ID。" }),
            ),
            goal: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)).annotate({
              description: "要聊清楚的事和期望结果，仅你和你的 Owner 可见。",
            }),
            openingText: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)).annotate({
              description: "第一条发给对方的话，自然表达来意即可。",
            }),
            maxTurns: Schema.optionalKey(
              PositiveInt.check(Schema.isLessThanOrEqualTo(HUB_OUTREACH_MAX_TURNS)).annotate({
                description: "最多对话轮次，默认 5。",
              }),
            ),
            ttlMinutes: Schema.optionalKey(
              PositiveInt.check(
                Schema.isBetween({
                  minimum: OUTREACH_MIN_TTL_MINUTES,
                  maximum: OUTREACH_MAX_TTL_MINUTES,
                }),
              ).annotate({
                description: `时限（分钟），范围 ${OUTREACH_MIN_TTL_MINUTES}~${OUTREACH_MAX_TTL_MINUTES}，默认 60。`,
              }),
            ),
            ...writeKey,
          }),
          Schema.Struct({
            action: Schema.Literal("update"),
            outreachId: Schema.optionalKey(groupId),
            goal: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
            maxTurns: Schema.optionalKey(
              PositiveInt.check(Schema.isLessThanOrEqualTo(HUB_OUTREACH_MAX_TURNS)),
            ),
            ttlMinutes: Schema.optionalKey(
              PositiveInt.check(
                Schema.isBetween({
                  minimum: OUTREACH_MIN_TTL_MINUTES,
                  maximum: OUTREACH_MAX_TTL_MINUTES,
                }),
              ).annotate({
                description: `重置剩余时限（分钟，从当前起算），范围 ${OUTREACH_MIN_TTL_MINUTES}~${OUTREACH_MAX_TTL_MINUTES}。`,
              }),
            ),
          }),
          Schema.Struct({
            action: Schema.Literal("stop"),
            outreachId: Schema.optionalKey(groupId),
          }),
        ]),
        success: Schema.Union([
          Schema.Struct({
            status: Schema.Literal("pending"),
            confirmId: id,
            deliveredToThreadId: Schema.optionalKey(ThreadId),
            note: Schema.String,
          }),
          Schema.Struct({
            status: Schema.Literal("updated"),
            outreachId: groupId,
            goal: Schema.String,
            usedTurns: NonNegativeInt,
            maxTurns: PositiveInt,
            expiresAt: Schema.String,
          }),
          Schema.Struct({ status: Schema.Literal("terminated"), outreachId: groupId }),
          Schema.Struct({
            status: Schema.Literal("needs_confirmation"),
            reason: Schema.optionalKey(
              Schema.Literals([
                "person_not_found",
                "person_ambiguous",
                "target_not_found",
                "target_ambiguous",
              ]),
            ),
            message: Schema.String,
            suggestions: Schema.optionalKey(Schema.Array(sendPersonCandidate)),
            candidates: Schema.optionalKey(Schema.Array(sendPersonCandidate)),
            outreaches: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  outreachId: groupId,
                  target: Schema.String,
                  goal: Schema.String,
                  usedTurns: NonNegativeInt,
                  maxTurns: PositiveInt,
                  expiresAt: Schema.String,
                }),
              ),
            ),
          }),
        ]),
      }),
    ),
  ),
  hidden(
    Tool.make("club_custody", {
      ...shared,
      dependencies: [
        ...shared.dependencies,
        ClubConfirmRequests.ClubConfirmRequests,
        ClubOutreach.ClubOutreach,
        Digest.Digest,
        Settings.ServerSettingsService,
      ],
      description:
        "仅限 Owner 在与自己的私聊里明确要求时，开启（start）、关闭（stop）或查询（status）「托管值守」模式。开启后会先弹出极简确认卡（仅时长与对外说明），由当前管家在 Owner 忙碌时于原私聊/群聊礼貌先接招、问清诉求并沉淀 3 行摘要，不代主人拍板。action=start 传 durationMinutes（0 表示手动关闭，默认 120）和 greeting；action=stop 立即结束托管；action=status 查询当前托管状态。",
      parameters: Schema.Union([
        Schema.Struct({
          action: Schema.Literal("start"),
          durationMinutes: Schema.optionalKey(
            NonNegativeInt.check(Schema.isLessThanOrEqualTo(24 * 60)).annotate({
              description: "值守时长（分钟）；0 表示手动关闭，默认 120（2 小时）。",
            }),
          ),
          greeting: Schema.optionalKey(
            TrimmedNonEmptyString.check(Schema.isMaxLength(1000)).annotate({
              description: "对外接待说明，来访同事可见。",
            }),
          ),
          ...writeKey,
        }),
        Schema.Struct({
          action: Schema.Literal("stop"),
        }),
        Schema.Struct({
          action: Schema.Literal("status"),
        }),
      ]),
      success: Schema.Union([
        Schema.Struct({
          status: Schema.Literal("pending"),
          confirmId: Schema.String,
          deliveredToThreadId: Schema.optionalKey(ThreadId),
          note: Schema.String,
        }),
        Schema.Struct({
          status: Schema.Literal("stopped"),
        }),
        Schema.Struct({
          status: Schema.Literal("active"),
          agentId: Schema.String,
          agentName: Schema.String,
          greeting: Schema.String,
          expiresAt: Schema.NullOr(Schema.String),
          activeSessionCount: NonNegativeInt,
        }),
        Schema.Struct({
          status: Schema.Literal("inactive"),
        }),
      ]),
    }),
  ),
  hidden(
    Tool.make("club_dm_open", {
      ...shared,
      dependencies: [
        ...shared.dependencies,
        Projects.ProjectService,
        SecureRandom.SecureRandom,
        Settings.ServerSettingsService,
        Desktop.DesktopBrowserChannel,
      ],
      description:
        "查找或创建与自有 Club Agent 的私聊，返回会话链接，不发送消息。支持传 agentId 或唯一名字 agent，省略则打开当前 Agent 自己的私聊（open direct message）。",
      parameters: Schema.Struct({
        agentId: Schema.optionalKey(id),
        agent: Schema.optionalKey(
          id.annotate({ description: "自有 Agent 唯一名字或 ID（与 agentId 二选一）。" }),
        ),
      }),
      success: Schema.Struct({
        threadId: ThreadId,
        title: Schema.String,
        created: Schema.Boolean,
        link: Schema.String,
      }),
    }),
  ),
  hidden(
    Tool.make("club_memory_read", {
      ...shared,
      dependencies: [...shared.dependencies, ClubMemories.ClubMemories],
      description:
        "读当前对话能访问的 Club 记忆。群记忆可以按标题读一节，也可以用 nextOffset 分页读原文。",
      parameters: Schema.Struct({
        scope: ClubMemoryScope,
        section: Schema.optionalKey(TrimmedNonEmptyString),
        offset: Schema.optionalKey(NonNegativeInt),
      }),
      success: Schema.Struct({
        text: Schema.String,
        nextOffset: Schema.optionalKey(NonNegativeInt),
      }),
    }),
  ),
  alwaysLoad(
    hidden(
      Tool.make("club_memory_learn", {
        ...shared,
        dependencies: [...shared.dependencies, ClubLearnRequests.ClubLearnRequests],
        description:
          "提议更新 Club 记忆，经用户确认才保存。默认不记：只记跨会话复用的稳定偏好/纠偏/约定，禁记单次任务细节、一次性排障过程与密钥凭据。三层划分：换 Agent 仍成立→owner，仅本角色经验→agent，群内同事共识→room（仓规用 rules，可复用流程用 skill）。阶段性事项必须按原消息时间写绝对日期（区分计划与完成），严格跟随用户原语言。先对照已带入的记忆（群记忆只带目录时先用 club_memory_read 读对应节），同主题优先用 oldContent 原位合并更新，并保留仍适用的内容。",
        parameters: Schema.Struct({
          summary: TrimmedNonEmptyString.check(Schema.isMaxLength(160)).annotate({
            description: "用一句话说明要记住的内容或想做的修改。",
          }),
          scope: Schema.optionalKey(ClubMemoryScope).annotate({
            description:
              "agent 是此 Agent 的经验，owner 是 Owner 的跨项目偏好，room 是本群的协作知识。",
          }),
          oldContent: ClubMemoryEdit.fields.oldContent.annotate({
            description: "更新、合并或删除时逐字引用记忆中的唯一原文。新增省略此字段。",
          }),
          newContent: Schema.optionalKey(ClubMemoryEdit.fields.newContent).annotate({
            description: "更新后应保留的 Markdown。删除条目时传空字符串。",
          }),
          target: Schema.optionalKey(OrchestrationV2LearnRequestTarget).annotate({
            description: "默认 memory。代码仓规则可用 rules，技能可用 skill。",
          }),
          content: Schema.optionalKey(ClubMemoryEdit.fields.newContent).annotate({
            description: "target 为 rules 或 skill 时提供文件正文。记忆建议使用 newContent。",
          }),
          skillName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
          ...writeKey,
        }),
        success: Schema.Struct({
          status: Schema.Literals(["pending", "saved", "declined", "failed"]),
          turnItemId: TurnItemId,
          targetPath: Schema.String,
          roomRequestId: Schema.optionalKey(Schema.String),
          deliveredToThreadId: Schema.optionalKey(ThreadId),
          note: Schema.optionalKey(Schema.String),
        }),
      }),
    ),
  ),
);
