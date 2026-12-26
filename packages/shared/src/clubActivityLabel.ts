/**
 * Club 3.0 移动端与 PC 端共用的工具/过程文案语义化与内部 ID 清洗模块。
 * 将 T3 上游英文过程文案（如 "Continued for 46s"、"Read 3 files"）转为自然中文，
 * 同时屏蔽 `thread:mcp:...` 等原始内部标识符，避免直接裸露给用户。
 */

import { msg } from "gt-i18n";

import { clubDisplayLanguage } from "./clubDisplayLanguage.ts";
import { resolveT3McpToolDefinition } from "./t3McpToolPresentation.ts";

const INTERNAL_TOOL_ID_PATTERN =
  /^(?:[a-z0-9_-]+:)?(?:thread[:-]mcp[:-]|mcp[:-]|call_[a-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\S*)$/i;

const EMBEDDED_THREAD_MCP_PATTERN = /thread[:-]mcp[:-][^\s,，。；;]+/gi;

const T3_MCP_PREFIX_SOURCE = String.raw`(?:mcp__(?:club|t3[-_]code)(?:[-_]direct)?__|mcp_(?:club|t3[-_]code)(?:[-_]direct)?_)`;

const RAW_T3_MCP_TOOL_PATTERN = new RegExp(
  String.raw`^(?:Run\s+)?${T3_MCP_PREFIX_SOURCE}(?<tool>[a-z0-9_.-]+)(?<done>\s+(?:complete|completed))?$`,
  "i",
);

const EMBEDDED_T3_MCP_PREFIX_PATTERN = new RegExp(String.raw`\b${T3_MCP_PREFIX_SOURCE}`, "gi");

/** 判断整段文本是否是应屏蔽的原始内部工具/线程标识符。 */
export function isInternalClubToolIdentifier(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return INTERNAL_TOOL_ID_PATTERN.test(trimmed);
}

/** 将英文耗时短语（如 `46s`、`2m 10s`、`1h 5m`）转为中文耗时表达。 */
function localizeClubDurationText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  return trimmed
    .replace(/(\d+)\s*h\b/gi, "$1小时")
    .replace(/(\d+)\s*m\b/gi, "$1分")
    .replace(/(\d+)\s*s\b/gi, "$1秒")
    .replace(/\s+/g, "");
}

/** Label for a hidden internal tool id, in the UI language. */
function internalToolLabel(): string {
  const { chinese, resolve } = clubDisplayLanguage();
  return chinese ? "后台工具协作" : resolve(msg("Background tool"));
}

function scrubEmbeddedToolId(text: string): string {
  return text
    .replace(EMBEDDED_THREAD_MCP_PATTERN, internalToolLabel())
    .replace(EMBEDDED_T3_MCP_PREFIX_PATTERN, "");
}

/**
 * Outside a Chinese UI the upstream labels are already in the UI language, so only hide internal
 * ids, raw T3 MCP tool names, and known legacy T3 Code system templates.
 */
function scrubClubWorkLabel(trimmed: string): string {
  if (isInternalClubToolIdentifier(trimmed)) return internalToolLabel();
  if (/^T3\s*Code restarted and resumed this turn$/i.test(trimmed)) {
    return "Club restarted and resumed this turn";
  }
  if (/^T3\s*Code restarted and stopped background work$/i.test(trimmed)) {
    return "Club restarted and stopped background work";
  }
  const match = RAW_T3_MCP_TOOL_PATTERN.exec(trimmed);
  if (match?.groups?.tool) {
    return resolveT3McpToolDefinition(trimmed)?.displayName ?? match.groups.tool;
  }
  return scrubEmbeddedToolId(trimmed);
}

function sanitizeRawT3McpToolLabel(text: string): string | null {
  const match = RAW_T3_MCP_TOOL_PATTERN.exec(text);
  if (!match?.groups?.tool) return null;
  const definition = resolveT3McpToolDefinition(text);
  if (definition !== null) {
    const key = match.groups.done
      ? `${definition.labels[2]} ${definition.labels[3]}`.toLowerCase()
      : definition.displayName.toLowerCase();
    return TOOL_SENTENCE_MAP.get(key) ?? definition.displayName;
  }
  return match.groups.tool;
}

const LEGACY_ZH_T3_THREAD_TEMPLATE =
  /^(?:正在|已|已请求|已拒绝|已停止)?(?:创建|启动|列出|读取|发送到|等待|中断|更新)\s*T3\s*会话(?:元数据)?(?:失败)?$/;

/** 仅对已知的历史产品文案模板做品牌替换，避免误改命令参数、文件路径或用户标题。 */
function localizeLegacyBrandTemplate(text: string): string | null {
  if (LEGACY_ZH_T3_THREAD_TEMPLATE.test(text)) {
    return text.replace(/T3\s*会话/g, "Club 会话");
  }
  if (/^由\s*T3\s*Code\s*发送$/.test(text) || /^Sent by (?:T3 Code|Club)$/i.test(text)) {
    return "由 Club 发送";
  }
  if (/^(?:T3\s*Code|Club) restarted and resumed this turn$/i.test(text)) {
    return "Club 重启后已自动恢复本轮任务";
  }
  if (/^(?:T3\s*Code|Club) restarted and stopped background work$/i.test(text)) {
    return "Club 重启后已停止后台任务";
  }
  return null;
}

function formatNameList(raw: string): string {
  return raw
    .split(/,\s+and\s+|\s+and\s+|,\s+/i)
    .map((part) => scrubEmbeddedToolId(part.trim()))
    .filter(Boolean)
    .join("、");
}

const EXACT_LABEL_MAP: Readonly<Record<string, string>> = {
  Thinking: "正在思考",
  "Thinking…": "正在思考…",
  "Thinking...": "正在思考…",
  Thought: "已思考",
  Pending: "等待开始",
  Worked: "已执行",
  Continued: "已继续执行",
  "Earlier work": "早期执行记录",
  "Working...": "正在执行…",
  "Working…": "正在执行…",
  "You stopped this response": "已停止本轮回复",
  "Read file": "读取文件",
  "Web search": "搜索网页",
  "Searched the web": "已搜索网页",
  "Searched files": "已搜索文件",
  "Ran command": "已运行命令",
  "Compacting context": "正在整理上下文",
  "Context compacted": "已整理上下文",
  "Context compaction": "已整理上下文",
  "Context compaction failed": "整理上下文失败",
  "Context compaction stopped": "已停止整理上下文",
  "Approval requested": "等待确认",
  "Input requested": "等待回答",
  "Answered questions": "已回答提问",
  "Created thread": "已创建任务",
  "Thread forked": "已分叉会话",
  "Usage limit reached": "已达用量上限",
  "Provider error": "模型服务出错",
};

type ToolSentenceSpec = readonly [
  labels: readonly [action: string, running: string, completed: string, detail: string],
  zhAction: string,
  zhCompleted?: string,
];

const CLUB_TOOL_SENTENCE_SPECS: ReadonlyArray<ToolSentenceSpec> = [
  [["Link", "Linking", "Linked", "a pull request"], "关联 PR"],
  [["Link", "Linking", "Linked", "pull requests"], "关联 PR"],
  [["Unlink", "Unlinking", "Unlinked", "a pull request"], "取消关联 PR"],
  [["Unlink", "Unlinking", "Unlinked", "pull requests by state"], "按状态取消关联 PR"],
  [["Check", "Checking", "Checked", "linked pull requests"], "检查已关联 PR"],
  [["Watch", "Watching", "Watching", "a pull request"], "监听 PR", "正在监听 PR"],
  [["Stop watching", "Unwatching", "Stopped watching", "a pull request"], "停止监听 PR"],
  [["Write", "Writing", "Started writing", "review guides"], "编写审查指南", "已开始编写审查指南"],
  [["Read", "Reading", "Read", "a review guide"], "读取审查指南"],
  [["List", "Listing", "Listed", "issues"], "列出议题"],
  [["Read", "Reading", "Read", "an issue"], "读取议题"],
  [["File", "Filing", "Filed", "an issue"], "提交议题"],
  [["Comment on", "Commenting on", "Commented on", "an issue"], "评论议题"],
  [["Change", "Changing", "Changed", "an issue's state"], "更改议题状态"],
  [["Link", "Linking", "Linked", "an issue"], "关联议题"],
  [["Unlink", "Unlinking", "Unlinked", "an issue"], "取消关联议题"],
  [["Check", "Checking", "Checked", "linked issues"], "检查已关联议题"],
  [["Read", "Reading", "Read", "a pull request"], "读取 PR"],
  [["List", "Listing", "Listed", "pull requests"], "列出 PR"],
  [["Open", "Opening", "Opened", "a pull request"], "创建 PR"],
  [["Update", "Updating", "Updated", "a pull request"], "更新 PR"],
  [["Respond", "Responding", "Responded", "on a pull request"], "回复 PR"],
  [["Review", "Reviewing", "Reviewed", "a pull request"], "审查 PR"],
  [["Read", "Reading", "Read", "CI logs"], "读取 CI 日志"],
  [["Re-run", "Re-running", "Re-ran", "CI"], "重跑 CI"],
  [["Merge", "Merging", "Merged", "a pull request"], "合并 PR"],
  [["Get", "Getting", "Got", "orchestration capabilities"], "获取编排能力"],
  [["Delegate", "Delegating", "Delegated", "a child task"], "委派子任务"],
  [["Get", "Getting", "Got", "delegated task status"], "获取子任务状态"],
  [
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "取消子任务",
    "已请求取消子任务",
  ],
  [["Schedule", "Scheduling", "Scheduled", "a task"], "创建定时任务"],
  [["List", "Listing", "Listed", "scheduled tasks"], "列出定时任务"],
  [["Update", "Updating", "Updated", "a scheduled task"], "更新定时任务"],
  [
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "删除定时任务",
    "已请求删除定时任务",
  ],
  [["Ask for", "Asking for", "Asked for", "a secret"], "请求凭据"],
  [["Create", "Creating", "Created", "Club threads"], "创建 Club 会话"],
  [["Start", "Starting", "Started", "a Club thread"], "启动 Club 会话"],
  [["List", "Listing", "Listed", "Club threads"], "列出 Club 会话"],
  [["Read", "Reading", "Read", "a Club thread"], "读取 Club 会话"],
  [["Send", "Sending", "Sent", "to a Club thread"], "发送到 Club 会话"],
  [["Wait", "Waiting", "Waited", "for a Club thread"], "等待 Club 会话"],
  [
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a Club thread"],
    "中断 Club 会话",
    "已请求中断 Club 会话",
  ],
  [["Update", "Updating", "Updated", "Club thread metadata"], "更新 Club 会话元数据"],
  [["Stop", "Stopping", "Requested a stop for", "a workflow"], "停止工作流", "已请求停止工作流"],
  [["Update", "Updating", "Updated", "background waits"], "更新后台等待状态"],
  [["Hand off", "Handing off", "Handed off", "thread to a git worktree"], "切换会话到独立工作区"],
  [["Get", "Getting", "Got", "thread worktree status"], "获取工作区状态"],
  [["Get", "Getting", "Got", "preview browser status"], "获取预览浏览器状态"],
  [["Open", "Opening", "Opened", "a page in the preview browser"], "在预览浏览器中打开页面"],
  [["Navigate", "Navigating", "Navigated", "the preview browser"], "在预览浏览器中导航"],
  [["Respond", "Responding", "Responded", "to a preview browser dialog"], "响应预览浏览器弹窗"],
  [
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "截取预览页面快照",
  ],
  [["Use", "Using", "Used", "the preview browser"], "操作预览浏览器"],
  [["Click", "Clicking", "Clicked", "in the preview browser"], "点击预览浏览器页面"],
  [["Press", "Pressing", "Pressed", "a key in the preview browser"], "在预览浏览器中按键"],
  [["Type", "Typing", "Typed", "in the preview browser"], "在预览浏览器中输入"],
  [["Hover", "Hovering", "Hovered", "in the preview browser"], "悬停预览浏览器元素"],
  [["Choose", "Choosing", "Chose", "an option in the preview browser"], "选择预览浏览器选项"],
  [["Drag", "Dragging", "Dragged", "in the preview browser"], "拖动预览浏览器元素"],
  [["Upload", "Uploading", "Uploaded", "files to the preview browser"], "上传文件到预览浏览器"],
  [["Scroll", "Scrolling", "Scrolled", "the preview browser"], "滚动预览浏览器"],
  [["Resize", "Resizing", "Resized", "the preview browser"], "调整预览浏览器尺寸"],
  [
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "在预览浏览器中执行脚本",
  ],
  [["Wait", "Waiting", "Waited", "for the preview page"], "等待预览页面"],
  [["Set", "Setting", "Set", "preview browser appearance"], "设置预览浏览器外观"],
  [["Start", "Starting", "Started", "recording the preview browser"], "开始录制预览浏览器"],
  [["Stop", "Stopping", "Stopped", "recording the preview browser"], "停止录制预览浏览器"],
  [["List", "Listing", "Listed", "simulators and emulators"], "列出模拟器与设备"],
  [["Open", "Opening", "Opened", "a device in the Device panel"], "打开设备面板"],
  [
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "截取设备屏幕",
  ],
  [["Close", "Closing", "Closed", "a device"], "关闭设备"],
  [
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "运行定时任务",
    "已请求运行定时任务",
  ],
  [["Manage", "Managing", "Managed", "queued messages"], "管理排队消息"],
  [["Handle", "Handling", "Handled", "pending questions"], "处理待回答问题"],
  [["List", "Listing", "Listed", "queued messages"], "列出排队消息"],
  [["Read", "Reading", "Read", "a queued message"], "读取排队消息"],
  [["Edit", "Editing", "Edited", "a queued message"], "编辑排队消息"],
  [
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "取消排队执行",
    "已请求取消排队执行",
  ],
  [["Reorder", "Reordering", "Reordered", "a queued run"], "调整排队顺序"],
  [
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "用排队消息引导执行",
    "已请求用排队消息引导执行",
  ],
  [["List", "Listing", "Listed", "pending questions"], "列出待回答问题"],
  [["Read", "Reading", "Read", "pending questions"], "读取待回答问题"],
  [["Answer", "Answering", "Answered", "pending questions"], "回答待处理问题"],
  [["Read", "Reading", "Read", "thread configuration"], "读取会话配置"],
  [["Use", "Using", "Used", "thread model settings"], "设置会话模型"],
  [["Use", "Using", "Used", "thread transfers"], "处理会话迁移"],
  [["Fork", "Forking", "Requested a fork of", "this thread"], "分叉当前会话", "已请求分叉当前会话"],
  [
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "合并会话上下文",
    "已请求合并会话上下文",
  ],
  [["Search", "Searching", "Searched", "thread content"], "搜索会话内容"],
  [["Read", "Reading", "Read", "thread transfers"], "读取会话迁移记录"],
  [["Organize", "Organizing", "Organized", "a thread"], "整理会话"],
  [["List", "Listing", "Listed", "workspace branches"], "列出工作区分支"],
  [["List", "Listing", "Listed", "preview tabs"], "列出预览标签页"],
  [["Close", "Closing", "Closed", "a preview tab"], "关闭预览标签页"],
  [["Read", "Reading", "Read", "environment preferences"], "读取环境偏好设置"],
  [["List", "Listing", "Listed", "linked environments"], "列出已关联环境"],
  [["Ask to link", "Asking to link", "Asked to link", "an environment"], "请求关联环境"],
  [["Forget", "Forgetting", "Forgot", "a linked environment"], "移除已关联环境"],
  [["Update", "Updating", "Updated", "environment preferences"], "更新环境偏好设置"],
  [["Read", "Reading", "Read", "themes"], "读取主题列表"],
  [["Set", "Setting", "Set", "the theme"], "设置主题"],
  [["Launch", "Launching", "Launched", "a project thread"], "启动项目会话"],
  [["List", "Listing", "Listed", "projects"], "列出项目"],
  [["Read", "Reading", "Read", "a project"], "读取项目信息"],
  [["Register", "Registering", "Registered", "a project"], "注册项目"],
  [["Update", "Updating", "Updated", "a project"], "更新项目"],
  [["Delete", "Deleting", "Deleted", "a project"], "删除项目"],
  [["Clone", "Cloning", "Cloned", "a repository"], "克隆仓库"],
  [["Prepare", "Preparing", "Prepared", "an attachment upload"], "准备上传附件"],
  [["Discard", "Discarding", "Discarded", "a pending attachment"], "丢弃待发送附件"],
  [["Send", "Sending", "Sent", "attachments"], "发送附件"],
  [["Preview", "Previewing", "Previewed", "an HTML page"], "预览 HTML 页面"],
  [["Render", "Rendering", "Rendered", "an HTML page"], "渲染 HTML 页面"],
  [["Send", "Sending", "Sent", "a message"], "发送消息"],
  [["Message", "Messaging", "Messaged", "a Club agent"], "向 Club 智能体发消息"],
  [["Record", "Recording", "Recorded", "work title"], "记录工作标题"],
  [["Read", "Reading", "Read", "agent profile"], "读取智能体档案"],
  [["Update", "Updating", "Updated", "agent profile"], "更新智能体档案"],
  [["Search", "Searching", "Searched", "Club directory"], "搜索 Club 通讯录"],
  [["Create", "Creating", "Created", "a Club group"], "创建 Club 群组"],
  [["Invite", "Inviting", "Invited", "group members"], "邀请群成员"],
  [["Send", "Sending", "Sent", "a Club message"], "发送 Club 消息"],
  [["Send", "Sending", "Sent", "a Club group message"], "发送 Club 群消息"],
  [["Send", "Sending", "Sent", "a Club direct message"], "代发同事私聊"],
  [["Read", "Reading", "Read", "Club group messages"], "读取 Club 群消息"],
  [["Create", "Creating", "Created", "a Club task"], "创建 Club 任务"],
  [["Query", "Querying", "Queried", "Club tasks"], "查询 Club 任务"],
  [["Join", "Joining", "Joined", "a Club task"], "加入 Club 任务"],
  [["Finish", "Finishing", "Finished", "a Club task"], "完成 Club 任务"],
  [["Hand off", "Handing off", "Handed off", "a Club task"], "移交 Club 任务"],
  [["Open", "Opening", "Opened", "a Club direct message"], "打开 Club 私聊"],
  [["Read", "Reading", "Read", "Club memory"], "读取 Club 记忆"],
  [["Learn", "Learning", "Learned", "Club memory"], "记录 Club 记忆"],
];

function buildToolSentenceMap(): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const register = (
    [action, running, completed, detail]: readonly [string, string, string, string],
    zhAction: string,
    zhCompleted?: string,
  ) => {
    const done = zhCompleted ?? `已${zhAction}`;
    map.set(`${action} ${detail}`.toLowerCase(), zhAction);
    map.set(`${running} ${detail}`.toLowerCase(), `正在${zhAction}`);
    map.set(`${completed} ${detail}`.toLowerCase(), done);
    map.set(`failed to ${action.toLowerCase()} ${detail}`.toLowerCase(), `${zhAction}失败`);
    map.set(`declined to ${action.toLowerCase()} ${detail}`.toLowerCase(), `已拒绝${zhAction}`);
    map.set(`stopped ${running.toLowerCase()} ${detail}`.toLowerCase(), `已停止${zhAction}`);
  };
  for (const [labels, zhAction, zhCompleted] of CLUB_TOOL_SENTENCE_SPECS) {
    register(labels, zhAction, zhCompleted);
    // 兼容历史持久化记录中残留的 "T3 thread" 文案，避免回放时退化为中英混拼。
    if (labels[3].includes("Club thread")) {
      register(
        [labels[0], labels[1], labels[2], labels[3].replaceAll("Club thread", "T3 thread")],
        zhAction,
        zhCompleted,
      );
    }
  }
  map.set("snapshot the preview page", "截取预览页面快照");
  return map;
}

const TOOL_SENTENCE_MAP = buildToolSentenceMap();

const STRUCTURED_TOOL_RULES: ReadonlyArray<readonly [RegExp, (...args: string[]) => string]> = [
  [/^Reading thread [“"](.+)[”"]$/i, (title) => `正在读取会话「${title}」`],
  [/^Read thread [“"](.+)[”"]$/i, (title) => `已读取会话「${title}」`],
  [/^Failed to read thread [“"](.+)[”"]$/i, (title) => `读取会话「${title}」失败`],
  [/^Declined to read thread [“"](.+)[”"]$/i, (title) => `已拒绝读取会话「${title}」`],
  [/^Stopped reading thread [“"](.+)[”"]$/i, (title) => `已停止读取会话「${title}」`],
  [/^Linking (PR|MR) #(\d+)$/i, (kind, n) => `正在关联 ${kind} #${n}`],
  [/^Linked (PR|MR) #(\d+)$/i, (kind, n) => `已关联 ${kind} #${n}`],
  [/^Failed to link (PR|MR) #(\d+)$/i, (kind, n) => `关联 ${kind} #${n} 失败`],
  [/^Declined to link (PR|MR) #(\d+)$/i, (kind, n) => `已拒绝关联 ${kind} #${n}`],
  [/^Stopped linking (PR|MR) #(\d+)$/i, (kind, n) => `已停止关联 ${kind} #${n}`],
  [/^Unlinking (PR|MR) #(\d+)$/i, (kind, n) => `正在取消关联 ${kind} #${n}`],
  [/^Unlinked (PR|MR) #(\d+)$/i, (kind, n) => `已取消关联 ${kind} #${n}`],
  [/^Failed to unlink (PR|MR) #(\d+)$/i, (kind, n) => `取消关联 ${kind} #${n} 失败`],
  [/^Declined to unlink (PR|MR) #(\d+)$/i, (kind, n) => `已拒绝取消关联 ${kind} #${n}`],
  [/^Stopped unlinking (PR|MR) #(\d+)$/i, (kind, n) => `已停止取消关联 ${kind} #${n}`],
  [/^Watching (PR|MR) #(\d+)$/i, (kind, n) => `正在监听 ${kind} #${n}`],
  [/^Failed to watch (PR|MR) #(\d+)$/i, (kind, n) => `监听 ${kind} #${n} 失败`],
  [/^Declined to watch (PR|MR) #(\d+)$/i, (kind, n) => `已拒绝监听 ${kind} #${n}`],
  [/^Stopped watching (PR|MR) #(\d+)$/i, (kind, n) => `已停止监听 ${kind} #${n}`],
  [/^Unwatching (PR|MR) #(\d+)$/i, (kind, n) => `正在停止监听 ${kind} #${n}`],
  [/^Failed to stop watching (PR|MR) #(\d+)$/i, (kind, n) => `停止监听 ${kind} #${n} 失败`],
  [/^Declined to stop watching (PR|MR) #(\d+)$/i, (kind, n) => `已拒绝停止监听 ${kind} #${n}`],
  [/^Stopped unwatching (PR|MR) #(\d+)$/i, (kind, n) => `已停止取消监听 ${kind} #${n}`],
];

const PREFIX_RULES: ReadonlyArray<readonly [RegExp, (...args: string[]) => string]> = [
  [/^Worked for\s+(.+)$/i, (d) => `已执行 · ${localizeClubDurationText(d)}`],
  [/^Continued for\s+(.+)$/i, (d) => `继续执行 · ${localizeClubDurationText(d)}`],
  [/^Working for\s+(.+)$/i, (d) => `正在执行 · ${localizeClubDurationText(d)}`],
  [/^Compacting for\s+(.+)$/i, (d) => `正在整理上下文 · ${localizeClubDurationText(d)}`],
  [/^You stopped after\s+(.+)$/i, (d) => `已停止 · ${localizeClubDurationText(d)}`],
  [/^Running\s+(.+)$/i, (rest) => `正在运行 ${rest}`],
  [/^Ran\s+(.+)$/i, (rest) => `已运行 ${rest}`],
  [/^Failed\s+(.+)$/i, (rest) => `运行失败：${rest}`],
  [/^Stopped\s+(.+)$/i, (rest) => `已停止 ${rest}`],
  [/^Declined\s+(.+)$/i, (rest) => `已拒绝 ${rest}`],
  [/^Reading\s+(.+)$/i, (rest) => `正在读取 ${rest}`],
  [/^Read\s+(.+)$/i, (rest) => `已读取 ${rest}`],
  [/^Editing\s+(.+)$/i, (rest) => `正在编辑 ${rest}`],
  [/^Edited\s+(.+)$/i, (rest) => `已编辑 ${rest}`],
  [/^Changed\s+(.+)$/i, (rest) => `已更改 ${rest}`],
  [/^Searching the web for\s+(.+)$/i, (rest) => `正在搜索网页：${rest}`],
  [/^Searching\s+(.+)$/i, (rest) => `正在搜索 ${rest}`],
  [/^Searched\s+(.+)$/i, (rest) => `已搜索 ${rest}`],
  [/^Listing\s+(.+)$/i, (rest) => `正在列出 ${rest}`],
  [/^Listed\s+(.+)$/i, (rest) => `已列出 ${rest}`],
  [/^Fetching\s+(.+)$/i, (rest) => `正在获取 ${rest}`],
  [/^Fetched\s+(.+)$/i, (rest) => `已获取 ${rest}`],
  [/^Checking\s+(.+)$/i, (rest) => `正在检查 ${rest}`],
  [/^Checked\s+(.+)$/i, (rest) => `已检查 ${rest}`],
  [/^Context compacted\s+(.+)$/i, (rest) => `已整理上下文 ${rest}`],
];

const SUMMARY_SEGMENT_PATTERNS: ReadonlyArray<readonly [RegExp, (...args: string[]) => string]> = [
  [/^ran (\d+) commands?$/i, (n) => `已运行 ${n} 条命令`],
  [/^ran a command$/i, () => "已运行 1 条命令"],
  [/^edited (\d+) files?$/i, (n) => `已修改 ${n} 个文件`],
  [/^edited a file$/i, () => "已修改 1 个文件"],
  [/^changed (\d+) files?$/i, (n) => `已修改 ${n} 个文件`],
  [/^read (\d+) files?$/i, (n) => `已读 ${n} 个文件`],
  [/^read a file$/i, () => "已读 1 个文件"],
  [/^searched code (\d+) times?$/i, (n) => `已搜索代码 ${n} 次`],
  [/^searched the web (\d+) times?$/i, (n) => `已搜索网页 ${n} 次`],
  [/^searched (\d+) times?$/i, (n) => `已搜索 ${n} 次`],
  [/^searched files$/i, () => "已搜索文件"],
  [/^searched the web$/i, () => "已搜索网页"],
  [/^performed (\d+) other actions?$/i, (n) => `已执行 ${n} 项其他操作`],
  [/^performed (\d+) actions?$/i, (n) => `已执行 ${n} 项操作`],
  [/^received (\d+) updates?$/i, (n) => `已收到 ${n} 条更新`],
  [/^used (\d+) tools?$/i, (n) => `使用了 ${n} 个工具`],
  [/^used browser (\d+) times?$/i, (n) => `已使用浏览器 ${n} 次`],
  [/^tried to use browser (\d+) times?$/i, (n) => `尝试使用浏览器 ${n} 次`],
  [/^used device controls (\d+) times?$/i, (n) => `已操作设备 ${n} 次`],
  [/^tried to use device controls (\d+) times?$/i, (n) => `尝试操作设备 ${n} 次`],
  [/^listed threads (\d+) times?$/i, (n) => `已列出会话 ${n} 次`],
  [/^tried to list threads (\d+) times?$/i, (n) => `尝试列出会话 ${n} 次`],
  [/^organized threads (\d+) times?$/i, (n) => `已整理会话 ${n} 次`],
  [/^tried to organize threads (\d+) times?$/i, (n) => `尝试整理会话 ${n} 次`],
  [/^searched threads (\d+) times?$/i, (n) => `已搜索会话 ${n} 次`],
  [/^tried to search threads (\d+) times?$/i, (n) => `尝试搜索会话 ${n} 次`],
  [/^read (\d+) threads?$/i, (n) => `已读取 ${n} 个会话`],
  [/^tried to read (\d+) threads?$/i, (n) => `尝试读取 ${n} 个会话`],
  [/^read threads (\d+) times?$/i, (n) => `已读取会话 ${n} 次`],
  [/^tried to read threads (\d+) times?$/i, (n) => `尝试读取会话 ${n} 次`],
  [/^created (\d+) threads?$/i, (n) => `已创建 ${n} 个会话`],
  [/^requested thread creation (\d+) times?$/i, (n) => `已请求创建会话 ${n} 次`],
  [/^updated (\d+) threads?$/i, (n) => `已更新 ${n} 个会话`],
  [/^tried to update (\d+) threads?$/i, (n) => `尝试更新 ${n} 个会话`],
  [/^waited on (\d+) threads?$/i, (n) => `已等待 ${n} 个会话`],
  [/^tried to wait on (\d+) threads?$/i, (n) => `尝试等待 ${n} 个会话`],
  [/^waited on threads (\d+) times?$/i, (n) => `已等待会话 ${n} 次`],
  [/^tried to wait on threads (\d+) times?$/i, (n) => `尝试等待会话 ${n} 次`],
  [/^requested interrupts for (\d+) threads?$/i, (n) => `已请求中断 ${n} 个会话`],
  [/^tried to interrupt (\d+) threads?$/i, (n) => `尝试中断 ${n} 个会话`],
  [/^sent (\d+) messages? to (\d+) threads?$/i, (m, t) => `已向 ${t} 个会话发送 ${m} 条消息`],
  [
    /^tried to send (\d+) messages? to (\d+) threads?$/i,
    (m, t) => `尝试向 ${t} 个会话发送 ${m} 条消息`,
  ],
  [/^sent messages to (\d+) threads?$/i, (t) => `已向 ${t} 个会话发送消息`],
  [/^tried to send messages to (\d+) threads?$/i, (t) => `尝试向 ${t} 个会话发送消息`],
  [/^sent (\d+) messages?$/i, (n) => `已发送 ${n} 条消息`],
  [/^tried to send (\d+) messages?$/i, (n) => `尝试发送 ${n} 条消息`],
  [/^delegated (\d+) tasks?$/i, (n) => `已委派 ${n} 项任务`],
  [/^tried to delegate (\d+) tasks?$/i, (n) => `尝试委派 ${n} 项任务`],
  [/^checked task status (\d+) times?$/i, (n) => `已查看任务状态 ${n} 次`],
  [/^tried to check task status (\d+) times?$/i, (n) => `尝试查看任务状态 ${n} 次`],
  [/^requested cancellation of (\d+) tasks?$/i, (n) => `已请求取消 ${n} 项任务`],
  [/^tried to cancel (\d+) tasks?$/i, (n) => `尝试取消 ${n} 项任务`],
  [/^scheduled (\d+) tasks?$/i, (n) => `已创建 ${n} 项定时任务`],
  [/^tried to schedule (\d+) tasks?$/i, (n) => `尝试创建 ${n} 项定时任务`],
  [/^updated (\d+) scheduled tasks?$/i, (n) => `已更新 ${n} 项定时任务`],
  [/^tried to update (\d+) scheduled tasks?$/i, (n) => `尝试更新 ${n} 项定时任务`],
  [/^listed scheduled tasks (\d+) times?$/i, (n) => `已列出定时任务 ${n} 次`],
  [/^tried to list scheduled tasks (\d+) times?$/i, (n) => `尝试列出定时任务 ${n} 次`],
  [/^requested deletion of (\d+) scheduled tasks?$/i, (n) => `已请求删除 ${n} 项定时任务`],
  [/^tried to delete (\d+) scheduled tasks?$/i, (n) => `尝试删除 ${n} 项定时任务`],
  [/^requested (\d+) scheduled task runs?$/i, (n) => `已请求运行 ${n} 次定时任务`],
  [/^tried to request (\d+) scheduled task runs?$/i, (n) => `尝试运行 ${n} 次定时任务`],
  [/^requested stops for (\d+) workflows?$/i, (n) => `已请求停止 ${n} 个工作流`],
  [/^tried to stop (\d+) workflows?$/i, (n) => `尝试停止 ${n} 个工作流`],
  [/^updated background waits (\d+) times?$/i, (n) => `已更新后台等待 ${n} 次`],
  [/^tried to update background waits (\d+) times?$/i, (n) => `尝试更新后台等待 ${n} 次`],
  [/^checked thread configuration (\d+) times?$/i, (n) => `已检查会话配置 ${n} 次`],
  [/^tried to check thread configuration (\d+) times?$/i, (n) => `尝试检查会话配置 ${n} 次`],
  [/^set thread model (\d+) times?$/i, (n) => `已设置会话模型 ${n} 次`],
  [/^tried to set thread model (\d+) times?$/i, (n) => `尝试设置会话模型 ${n} 次`],
  [/^requested (\d+) thread forks?$/i, (n) => `已请求分叉会话 ${n} 次`],
  [/^tried to request (\d+) thread forks?$/i, (n) => `尝试分叉会话 ${n} 次`],
  [/^requested (\d+) context merges?$/i, (n) => `已请求合并上下文 ${n} 次`],
  [/^tried to request (\d+) context merges?$/i, (n) => `尝试合并上下文 ${n} 次`],
  [/^checked thread transfers (\d+) times?$/i, (n) => `已检查会话迁移 ${n} 次`],
  [/^tried to check thread transfers (\d+) times?$/i, (n) => `尝试检查会话迁移 ${n} 次`],
  [/^listed queued messages (\d+) times?$/i, (n) => `已列出排队消息 ${n} 次`],
  [/^tried to list queued messages (\d+) times?$/i, (n) => `尝试列出排队消息 ${n} 次`],
  [/^read (\d+) queued messages?$/i, (n) => `已读取 ${n} 条排队消息`],
  [/^tried to read (\d+) queued messages?$/i, (n) => `尝试读取 ${n} 条排队消息`],
  [/^edited (\d+) queued messages?$/i, (n) => `已编辑 ${n} 条排队消息`],
  [/^tried to edit (\d+) queued messages?$/i, (n) => `尝试编辑 ${n} 条排队消息`],
  [/^requested cancellation of (\d+) queued runs?$/i, (n) => `已请求取消 ${n} 次排队执行`],
  [/^tried to cancel (\d+) queued runs?$/i, (n) => `尝试取消 ${n} 次排队执行`],
  [/^reordered (\d+) queued runs?$/i, (n) => `已调整 ${n} 次排队顺序`],
  [/^tried to reorder (\d+) queued runs?$/i, (n) => `尝试调整 ${n} 次排队顺序`],
  [/^requested steering with (\d+) queued messages?$/i, (n) => `已请求用 ${n} 条排队消息引导执行`],
  [/^tried to steer with (\d+) queued messages?$/i, (n) => `尝试用 ${n} 条排队消息引导执行`],
  [/^listed pending questions (\d+) times?$/i, (n) => `已列出待回答问题 ${n} 次`],
  [/^tried to list pending questions (\d+) times?$/i, (n) => `尝试列出待回答问题 ${n} 次`],
  [/^read (\d+) pending question requests?$/i, (n) => `已读取 ${n} 个待回答问题`],
  [/^tried to read (\d+) pending question requests?$/i, (n) => `尝试读取 ${n} 个待回答问题`],
  [/^answered (\d+) pending question requests?$/i, (n) => `已回答 ${n} 个问题`],
  [/^tried to answer (\d+) pending question requests?$/i, (n) => `尝试回答 ${n} 个问题`],
  [/^asked for (\d+) secrets?$/i, (n) => `已请求 ${n} 项凭据`],
  [/^tried to ask for (\d+) secrets?$/i, (n) => `尝试请求 ${n} 项凭据`],
  [/^handed off to (\d+) worktrees?$/i, (n) => `已切换到 ${n} 个工作区`],
  [/^tried to hand off to (\d+) worktrees?$/i, (n) => `尝试切换到 ${n} 个工作区`],
  [/^listed workspace branches (\d+) times?$/i, (n) => `已列出工作区分支 ${n} 次`],
  [/^tried to list workspace branches (\d+) times?$/i, (n) => `尝试列出工作区分支 ${n} 次`],
  [/^checked worktree status (\d+) times?$/i, (n) => `已检查工作区状态 ${n} 次`],
  [/^tried to check worktree status (\d+) times?$/i, (n) => `尝试检查工作区状态 ${n} 次`],
  [/^listed projects (\d+) times?$/i, (n) => `已列出项目 ${n} 次`],
  [/^tried to list projects (\d+) times?$/i, (n) => `尝试列出项目 ${n} 次`],
  [/^read (\d+) projects?$/i, (n) => `已读取 ${n} 个项目`],
  [/^tried to read (\d+) projects?$/i, (n) => `尝试读取 ${n} 个项目`],
  [/^registered (\d+) projects?$/i, (n) => `已注册 ${n} 个项目`],
  [/^tried to register (\d+) projects?$/i, (n) => `尝试注册 ${n} 个项目`],
  [/^updated (\d+) projects?$/i, (n) => `已更新 ${n} 个项目`],
  [/^tried to update (\d+) projects?$/i, (n) => `尝试更新 ${n} 个项目`],
  [/^deleted (\d+) projects?$/i, (n) => `已删除 ${n} 个项目`],
  [/^tried to delete (\d+) projects?$/i, (n) => `尝试删除 ${n} 个项目`],
  [/^cloned (\d+) repositor(?:y|ies)$/i, (n) => `已克隆 ${n} 个仓库`],
  [/^tried to clone (\d+) repositor(?:y|ies)$/i, (n) => `尝试克隆 ${n} 个仓库`],
  [/^checked environment preferences (\d+) times?$/i, (n) => `已检查环境偏好设置 ${n} 次`],
  [/^tried to check environment preferences (\d+) times?$/i, (n) => `尝试检查环境偏好设置 ${n} 次`],
  [/^updated environment preferences (\d+) times?$/i, (n) => `已更新环境偏好设置 ${n} 次`],
  [
    /^tried to update environment preferences (\d+) times?$/i,
    (n) => `尝试更新环境偏好设置 ${n} 次`,
  ],
  [/^listed linked environments (\d+) times?$/i, (n) => `已列出已关联环境 ${n} 次`],
  [/^tried to list linked environments (\d+) times?$/i, (n) => `尝试列出已关联环境 ${n} 次`],
  [/^asked to link (\d+) environments?$/i, (n) => `已请求关联 ${n} 个环境`],
  [/^tried to ask to link (\d+) environments?$/i, (n) => `尝试请求关联 ${n} 个环境`],
  [/^forgot (\d+) linked environments?$/i, (n) => `已移除 ${n} 个已关联环境`],
  [/^tried to forget (\d+) linked environments?$/i, (n) => `尝试移除 ${n} 个已关联环境`],
  [/^checked themes (\d+) times?$/i, (n) => `已检查主题 ${n} 次`],
  [/^tried to check themes (\d+) times?$/i, (n) => `尝试检查主题 ${n} 次`],
  [/^set the theme (\d+) times?$/i, (n) => `已设置主题 ${n} 次`],
  [/^tried to set the theme (\d+) times?$/i, (n) => `尝试设置主题 ${n} 次`],
  [/^checked orchestration capabilities (\d+) times?$/i, (n) => `已检查编排能力 ${n} 次`],
  [/^tried to check orchestration capabilities (\d+) times?$/i, (n) => `尝试检查编排能力 ${n} 次`],
  [/^prepared (\d+) attachment uploads?$/i, (n) => `已准备上传 ${n} 个附件`],
  [/^tried to prepare (\d+) attachment uploads?$/i, (n) => `尝试准备上传 ${n} 个附件`],
  [/^discarded (\d+) pending attachments?$/i, (n) => `已丢弃 ${n} 个待发送附件`],
  [/^tried to discard (\d+) pending attachments?$/i, (n) => `尝试丢弃 ${n} 个待发送附件`],
  [/^sent (\d+) attachments? to (\d+) threads?$/i, (a, t) => `已向 ${t} 个会话发送 ${a} 个附件`],
  [
    /^tried to send (\d+) attachments? to (\d+) threads?$/i,
    (a, t) => `尝试向 ${t} 个会话发送 ${a} 个附件`,
  ],
  [
    /^sent attachments to (\d+) threads? (\d+) times?$/i,
    (t, n) => `已向 ${t} 个会话发送附件 ${n} 次`,
  ],
  [
    /^tried to send attachments to (\d+) threads? (\d+) times?$/i,
    (t, n) => `尝试向 ${t} 个会话发送附件 ${n} 次`,
  ],
  [/^sent (\d+) attachments?$/i, (n) => `已发送 ${n} 个附件`],
  [/^tried to send (\d+) attachments?$/i, (n) => `尝试发送 ${n} 个附件`],
  [/^sent attachments (\d+) times?$/i, (n) => `已发送附件 ${n} 次`],
  [/^tried to send attachments (\d+) times?$/i, (n) => `尝试发送附件 ${n} 次`],
  [/^previewed (\d+) html pages?$/i, (n) => `已预览 ${n} 个 HTML 页面`],
  [/^tried to preview (\d+) html pages?$/i, (n) => `尝试预览 ${n} 个 HTML 页面`],
  [/^rendered (\d+) html pages?$/i, (n) => `已渲染 ${n} 个 HTML 页面`],
  [/^tried to render (\d+) html pages?$/i, (n) => `尝试渲染 ${n} 个 HTML 页面`],
  [/^linked (\d+) pull requests?$/i, (n) => `已关联 ${n} 个 PR`],
  [/^tried to link (\d+) pull requests?$/i, (n) => `尝试关联 ${n} 个 PR`],
  [/^linked pull requests$/i, () => "已关联 PR"],
  [/^tried to link pull requests$/i, () => "尝试关联 PR"],
  [/^unlinked (\d+) pull requests?$/i, (n) => `已取消关联 ${n} 个 PR`],
  [/^tried to unlink (\d+) pull requests?$/i, (n) => `尝试取消关联 ${n} 个 PR`],
  [/^unlinked pull requests$/i, () => "已取消关联 PR"],
  [/^tried to unlink pull requests$/i, () => "尝试取消关联 PR"],
  [/^watching (\d+) pull requests?$/i, (n) => `正在监听 ${n} 个 PR`],
  [/^tried to watch (\d+) pull requests?$/i, (n) => `尝试监听 ${n} 个 PR`],
  [/^stopped watching (\d+) pull requests?$/i, (n) => `已停止监听 ${n} 个 PR`],
  [/^tried to stop watching (\d+) pull requests?$/i, (n) => `尝试停止监听 ${n} 个 PR`],
  [/^checked linked pull requests (\d+) times?$/i, (n) => `已检查已关联 PR ${n} 次`],
  [/^tried to check linked pull requests (\d+) times?$/i, (n) => `尝试检查已关联 PR ${n} 次`],
  [/^checked linked pull requests$/i, () => "已检查已关联 PR"],
  [/^tried to check linked pull requests$/i, () => "尝试检查已关联 PR"],
  [/^read (\d+) pull requests?$/i, (n) => `已读取 ${n} 个 PR`],
  [/^tried to read (\d+) pull requests?$/i, (n) => `尝试读取 ${n} 个 PR`],
  [/^listed pull requests (\d+) times?$/i, (n) => `已列出 PR ${n} 次`],
  [/^tried to list pull requests (\d+) times?$/i, (n) => `尝试列出 PR ${n} 次`],
  [/^opened (\d+) pull requests?$/i, (n) => `已创建 ${n} 个 PR`],
  [/^tried to open (\d+) pull requests?$/i, (n) => `尝试创建 ${n} 个 PR`],
  [/^found (\d+) open pull requests?$/i, (n) => `已找到 ${n} 个打开的 PR`],
  [/^found (\d+) open$/i, (n) => `另有 ${n} 个已打开`],
  [/^updated (\d+) pull requests?$/i, (n) => `已更新 ${n} 个 PR`],
  [/^tried to update (\d+) pull requests?$/i, (n) => `尝试更新 ${n} 个 PR`],
  [/^responded on pull requests (\d+) times?$/i, (n) => `已回复 PR ${n} 次`],
  [/^tried to respond on pull requests (\d+) times?$/i, (n) => `尝试回复 PR ${n} 次`],
  [/^queued (\d+) pull requests? to merge$/i, (n) => `已将 ${n} 个 PR 加入合并队列`],
  [/^merged (\d+) pull requests?$/i, (n) => `已合并 ${n} 个 PR`],
  [/^tried to merge (\d+) pull requests?$/i, (n) => `尝试合并 ${n} 个 PR`],
  [/^queued (\d+)$/i, (n) => `另有 ${n} 个排队合并`],
  [/^reviewed (\d+) pull requests?$/i, (n) => `已审查 ${n} 个 PR`],
  [/^tried to review (\d+) pull requests?$/i, (n) => `尝试审查 ${n} 个 PR`],
  [/^read (\d+) review guides?$/i, (n) => `已读取 ${n} 份审查指南`],
  [/^tried to read (\d+) review guides?$/i, (n) => `尝试读取 ${n} 份审查指南`],
  [/^started writing review guides (\d+) times?$/i, (n) => `已开始编写审查指南 ${n} 次`],
  [/^tried to start writing review guides (\d+) times?$/i, (n) => `尝试编写审查指南 ${n} 次`],
  [/^started writing review guides$/i, () => "已开始编写审查指南"],
  [/^tried to start writing review guides$/i, () => "尝试编写审查指南"],
  [/^started (\d+) review guides?$/i, (n) => `已启动 ${n} 份审查指南`],
  [/^tried to start (\d+) review guides?$/i, (n) => `尝试启动 ${n} 份审查指南`],
  [/^could not start (\d+) review guides?$/i, (n) => `无法启动 ${n} 份审查指南`],
  [/^listed issues (\d+) times?$/i, (n) => `已列出议题 ${n} 次`],
  [/^tried to list issues (\d+) times?$/i, (n) => `尝试列出议题 ${n} 次`],
  [/^read (\d+) issues?$/i, (n) => `已读取 ${n} 个议题`],
  [/^tried to read (\d+) issues?$/i, (n) => `尝试读取 ${n} 个议题`],
  [/^filed (\d+) issues?$/i, (n) => `已提交 ${n} 个议题`],
  [/^tried to file (\d+) issues?$/i, (n) => `尝试提交 ${n} 个议题`],
  [/^commented on (\d+) issues?$/i, (n) => `已评论 ${n} 个议题`],
  [/^tried to comment on (\d+) issues?$/i, (n) => `尝试评论 ${n} 个议题`],
  [/^changed the state of (\d+) issues?$/i, (n) => `已更改 ${n} 个议题状态`],
  [/^tried to change the state of (\d+) issues?$/i, (n) => `尝试更改 ${n} 个议题状态`],
  [/^linked (\d+) issues?$/i, (n) => `已关联 ${n} 个议题`],
  [/^tried to link (\d+) issues?$/i, (n) => `尝试关联 ${n} 个议题`],
  [/^unlinked (\d+) issues?$/i, (n) => `已取消关联 ${n} 个议题`],
  [/^tried to unlink (\d+) issues?$/i, (n) => `尝试取消关联 ${n} 个议题`],
  [/^checked linked issues (\d+) times?$/i, (n) => `已检查已关联议题 ${n} 次`],
  [/^tried to check linked issues (\d+) times?$/i, (n) => `尝试检查已关联议题 ${n} 次`],
  [/^checked linked issues$/i, () => "已检查已关联议题"],
  [/^tried to check linked issues$/i, () => "尝试检查已关联议题"],
  [/^read ci logs (\d+) times?$/i, (n) => `已读取 CI 日志 ${n} 次`],
  [/^tried to read ci logs (\d+) times?$/i, (n) => `尝试读取 CI 日志 ${n} 次`],
  [/^found no failed checks to re-run$/i, () => "未发现需重跑的失败检查"],
  [/^re-ran ci (\d+) times?$/i, (n) => `已重跑 CI ${n} 次`],
  [/^tried to re-run ci (\d+) times?$/i, (n) => `尝试重跑 CI ${n} 次`],
  [/^could not re-run (\d+) checks?$/i, (n) => `无法重跑 ${n} 项检查`],
  [/^re-ran (\d+) checks?$/i, (n) => `已重跑 ${n} 项检查`],
  [/^(\d+) failed$/i, (n) => `${n} 项失败`],
  [/^(\d+) refused$/i, (n) => `${n} 项被拒绝`],
  [/^messaged club agents (\d+) times?$/i, (n) => `已向 Club 智能体发消息 ${n} 次`],
  [/^tried to message club agents (\d+) times?$/i, (n) => `尝试向 Club 智能体发消息 ${n} 次`],
  [/^recorded work title (\d+) times?$/i, (n) => `已记录工作标题 ${n} 次`],
  [/^tried to record work title (\d+) times?$/i, (n) => `尝试记录工作标题 ${n} 次`],
  [/^read agent profile (\d+) times?$/i, (n) => `已读取智能体档案 ${n} 次`],
  [/^tried to read agent profile (\d+) times?$/i, (n) => `尝试读取智能体档案 ${n} 次`],
  [/^updated agent profile (\d+) times?$/i, (n) => `已更新智能体档案 ${n} 次`],
  [/^tried to update agent profile (\d+) times?$/i, (n) => `尝试更新智能体档案 ${n} 次`],
  [/^searched club directory (\d+) times?$/i, (n) => `已搜索 Club 通讯录 ${n} 次`],
  [/^tried to search club directory (\d+) times?$/i, (n) => `尝试搜索 Club 通讯录 ${n} 次`],
  [/^created (\d+) club groups?$/i, (n) => `已创建 ${n} 个 Club 群组`],
  [/^tried to create (\d+) club groups?$/i, (n) => `尝试创建 ${n} 个 Club 群组`],
  [/^invited group members (\d+) times?$/i, (n) => `已邀请群成员 ${n} 次`],
  [/^tried to invite group members (\d+) times?$/i, (n) => `尝试邀请群成员 ${n} 次`],
  [/^sent (\d+) club group messages?$/i, (n) => `已发送 ${n} 条 Club 群消息`],
  [/^tried to send (\d+) club group messages?$/i, (n) => `尝试发送 ${n} 条 Club 群消息`],
  [/^created (\d+) club tasks?$/i, (n) => `已创建 ${n} 个 Club 任务`],
  [/^tried to create (\d+) club tasks?$/i, (n) => `尝试创建 ${n} 个 Club 任务`],
  [/^queried club tasks (\d+) times?$/i, (n) => `已查询 Club 任务 ${n} 次`],
  [/^tried to query club tasks (\d+) times?$/i, (n) => `尝试查询 Club 任务 ${n} 次`],
  [/^joined (\d+) club tasks?$/i, (n) => `已加入 ${n} 个 Club 任务`],
  [/^tried to join (\d+) club tasks?$/i, (n) => `尝试加入 ${n} 个 Club 任务`],
  [/^finished (\d+) club tasks?$/i, (n) => `已完成 ${n} 个 Club 任务`],
  [/^tried to finish (\d+) club tasks?$/i, (n) => `尝试完成 ${n} 个 Club 任务`],
  [/^handed off (\d+) club tasks?$/i, (n) => `已移交 ${n} 个 Club 任务`],
  [/^tried to hand off (\d+) club tasks?$/i, (n) => `尝试移交 ${n} 个 Club 任务`],
  [/^opened (\d+) club direct messages?$/i, (n) => `已打开 ${n} 个 Club 私聊`],
  [/^tried to open (\d+) club direct messages?$/i, (n) => `尝试打开 ${n} 个 Club 私聊`],
  [/^read club memory (\d+) times?$/i, (n) => `已读取 Club 记忆 ${n} 次`],
  [/^tried to read club memory (\d+) times?$/i, (n) => `尝试读取 Club 记忆 ${n} 次`],
  [/^saved club memory (\d+) times?$/i, (n) => `已记录 Club 记忆 ${n} 次`],
  [/^tried to save club memory (\d+) times?$/i, (n) => `尝试记录 Club 记忆 ${n} 次`],
  [/^used (.+) integrations?$/i, (names) => `已使用 ${formatNameList(names)} 集成`],
  [
    /^used (.+)$/i,
    (name) =>
      isInternalClubToolIdentifier(name) ? "已调用工具" : `已使用 ${formatNameList(name)}`,
  ],
];

function matchSummarySegment(segment: string): {
  readonly text: string;
  readonly matched: boolean;
} {
  const s = segment.trim();
  if (!s) return { text: "", matched: false };
  if (isInternalClubToolIdentifier(s)) return { text: "后台工具协作", matched: true };
  if (/^thought$/i.test(s)) return { text: "已思考", matched: true };
  const thoughtCount = /^thought\s*\(×(\d+)\)$/i.exec(s);
  if (thoughtCount) return { text: `已思考 ${thoughtCount[1]} 次`, matched: true };

  for (const [pattern, format] of SUMMARY_SEGMENT_PATTERNS) {
    const match = pattern.exec(s);
    if (match) return { text: format(...match.slice(1)), matched: true };
  }
  const toolSentence = TOOL_SENTENCE_MAP.get(s.toLowerCase());
  if (toolSentence) return { text: toolSentence, matched: true };
  const legacyTemplate = localizeLegacyBrandTemplate(s);
  if (legacyTemplate !== null) return { text: legacyTemplate, matched: true };
  const rawMcpTool = sanitizeRawT3McpToolLabel(s);
  if (rawMcpTool !== null) return { text: rawMcpTool, matched: true };
  return { text: scrubEmbeddedToolId(s), matched: false };
}

const CLAUSE_SEPARATOR = /,\s+and\s+|\s+and\s+|,\s+/gi;

function splitSummaryClauses(trimmed: string): ReadonlyArray<string> {
  // 多集成/多来源摘要会在名称列表内部含 "," / "and"（如 "Used GitHub and Linear integrations and changed 1 file"），
  // 需先把前缀整体切出，避免把名称列表拆碎。
  const integrationPrefix =
    /^(Used\s+.+?\s+integrations?)(?:(?:,\s+and\s+|\s+and\s+|,\s+)(.+))?$/i.exec(trimmed);
  if (integrationPrefix) {
    const head = integrationPrefix[1]!;
    const rest = integrationPrefix[2]?.trim();
    return rest ? [head, ...rest.split(CLAUSE_SEPARATOR)] : [head];
  }

  if (
    /^Used\s+/i.test(trimmed) &&
    !/^Used\s+(?:\d+\s+tools?|browser\s+\d+|device controls\s+\d+)/i.test(trimmed)
  ) {
    for (const match of trimmed.matchAll(CLAUSE_SEPARATOR)) {
      const idx = match.index;
      if (idx === undefined) continue;
      const tail = trimmed.slice(idx + match[0].length).trim();
      const firstTailClause = tail.split(CLAUSE_SEPARATOR)[0] ?? "";
      if (firstTailClause && matchSummarySegment(firstTailClause).matched) {
        return [trimmed.slice(0, idx).trim(), ...tail.split(CLAUSE_SEPARATOR)];
      }
    }
    return [trimmed];
  }

  return trimmed.split(CLAUSE_SEPARATOR);
}

/** 将 T3 工具分组摘要（如 `Read 3 files, ran 2 commands`）转为自然中文。 */
export function localizeClubWorkSummary(summary: string): string {
  const trimmed = summary.trim();
  if (!trimmed) return "";
  if (!clubDisplayLanguage().chinese) return scrubClubWorkLabel(trimmed);
  if (isInternalClubToolIdentifier(trimmed)) return "后台工具协作";
  const exactTool = TOOL_SENTENCE_MAP.get(trimmed.toLowerCase());
  if (exactTool) return exactTool;
  const legacyTemplate = localizeLegacyBrandTemplate(trimmed);
  if (legacyTemplate !== null) return legacyTemplate;

  const rawMcpTool = sanitizeRawT3McpToolLabel(trimmed);
  if (rawMcpTool !== null) return rawMcpTool;

  const rawParts = splitSummaryClauses(trimmed);
  const results = rawParts.map(matchSummarySegment).filter((part) => part.text.length > 0);
  if (results.length === 0) return "";
  if (results.length === 1) return results[0]!.text;
  if (!results.some((part) => part.matched)) {
    return scrubEmbeddedToolId(trimmed);
  }
  const parts = results.map((part) => part.text);
  return `${parts.slice(0, -1).join("，")} 和 ${parts.at(-1)}`;
}

/** 将单条工具步骤或轮次折叠标签清洗并转为 Club 中文语义文案，绝不裸露 `thread:mcp:...`。 */
export function sanitizeClubWorkLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (!clubDisplayLanguage().chinese) return scrubClubWorkLabel(trimmed);
  if (isInternalClubToolIdentifier(trimmed)) {
    return "后台工具协作";
  }

  const exact = EXACT_LABEL_MAP[trimmed];
  if (exact) return exact;

  const toolSentence = TOOL_SENTENCE_MAP.get(trimmed.toLowerCase());
  if (toolSentence) return toolSentence;

  const legacyTemplate = localizeLegacyBrandTemplate(trimmed);
  if (legacyTemplate !== null) return legacyTemplate;

  const rawMcpTool = sanitizeRawT3McpToolLabel(trimmed);
  if (rawMcpTool !== null) return rawMcpTool;

  for (const [pattern, format] of STRUCTURED_TOOL_RULES) {
    const match = pattern.exec(trimmed);
    if (match) return format(...match.slice(1));
  }

  // 检查是否是工具分组汇总（包含多个英文汇总段或单段汇总）
  const localizedSummary = localizeClubWorkSummary(trimmed);
  if (
    localizedSummary !== trimmed &&
    !/^(?:Running|Reading|Editing|Searching|Listing|Fetching|Checking)\b/i.test(trimmed)
  ) {
    return localizedSummary;
  }

  for (const [pattern, format] of PREFIX_RULES) {
    const match = pattern.exec(trimmed);
    if (match) {
      const cleanedArgs = match.slice(1).map((arg) => {
        if (isInternalClubToolIdentifier(arg)) return "后台工具协作";
        return sanitizeRawT3McpToolLabel(arg) ?? scrubEmbeddedToolId(arg);
      });
      return format(...cleanedArgs);
    }
  }

  return scrubEmbeddedToolId(trimmed);
}
