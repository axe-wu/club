import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/**
 * The Hub answers in Chinese and keeps doing so: its error text also reaches agents and logs.
 * Clients show it in the UI language by matching the exact text they know, and show anything
 * newer verbatim. Keep the keys in step with the `HubError` messages in apps/hub.
 */
const HUB_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  需要登录会话: msg("Sign-in required"),
  登录会话无效或已过期: msg("Your session is invalid or has expired"),
  "WebSocket 票据无效或已过期": msg("The connection ticket is invalid or has expired"),
  请求格式无效: msg("Invalid request format"),
  服务处理请求失败: msg("The service couldn't process the request"),
  请求内容超过大小限制: msg("The request is too large"),
  附件请求格式无效: msg("Invalid attachment request"),
  附件过大或为空: msg("The attachment is too large or empty"),
  附件描述与文件不匹配: msg("The attachment details don't match the file"),
  找不到附件: msg("Attachment not found"),
  找不到用户: msg("User not found"),
  头像地址无效: msg("Invalid avatar URL"),
  找不到房间: msg("Conversation not found"),
  找不到消息: msg("Message not found"),
  找不到要回复的消息: msg("The message you're replying to wasn't found"),
  找不到群内引用的消息: msg("The quoted message wasn't found in the group"),
  消息编号已用于其他消息: msg("This message ID is already used by another message"),
  请求编号已用于其他建房操作: msg("This request ID is already used by another conversation"),
  请选择另一位用户发起私聊: msg("Choose another user to start a direct message"),
  不能跨演示空间交互: msg("Can't interact across demo spaces"),
  只有房间成员可以发消息: msg("Only conversation members can send messages"),
  只有房间成员可以设置该会话: msg("Only conversation members can change this conversation"),
  只有房间成员可以执行此操作: msg("Only conversation members can do this"),
  只有房间成员可以更新已读位置: msg("Only conversation members can update the read position"),
  只有群成员可以执行此操作: msg("Only group members can do this"),
  只有群成员可以添加成员: msg("Only group members can add members"),
  只有群主可以执行此操作: msg("Only the group owner can do this"),
  只能自行加入公开群: msg("You can only join public groups yourself"),
  群主无法退出或被移出群聊: msg("The group owner can't leave or be removed from the group"),
  无权移出该群成员: msg("You can't remove this group member"),
  找不到该群成员: msg("Group member not found"),
  "群短码须为 2~6 位大写字母或数字（字母开头），且不能使用保留词 MY 或 LEASE": msg(
    "A group code must be 2–6 uppercase letters or digits, start with a letter, and can't be MY or LEASE",
  ),
  只有群成员可以访问群记忆: msg("Only group members can access the group memory"),
  只有群成员可以访问群记忆建议: msg("Only group members can access group memory suggestions"),
  群记忆过长或包含无效字符: msg("The group memory is too long or contains invalid characters"),
  记忆过长或包含无效字符: msg("The memory is too long or contains invalid characters"),
  找不到这条记忆建议: msg("This memory suggestion wasn't found"),
  只有触发者或群主可以确认这条建议: msg(
    "Only the person who triggered it or the group owner can confirm this suggestion",
  ),
  "找不到该 Agent": msg("Agent not found"),
  "只能使用自己拥有的 Agent": msg("You can only use agents you own"),
  "只能设置自己拥有的 Agent": msg("You can only configure agents you own"),
  "Agent 已不在群里": msg("The agent is no longer in the group"),
  该电脑属于其他用户: msg("This machine belongs to another user"),
  "该 Node 属于其他用户": msg("This machine belongs to another user"),
  电脑连接已被替换: msg("The machine connection was replaced"),
  电脑连接地址无效: msg("Invalid machine address"),
  "电脑连接地址只支持 HTTP 或 HTTPS": msg("The machine address must use HTTP or HTTPS"),
  任务已结束: msg("The task has ended"),
  任务尚未完成: msg("The task isn't done yet"),
  任务没有所属群聊: msg("The task doesn't belong to a group"),
  "任务已结束，重新打开后才能同意协作": msg(
    "The task has ended. Reopen it before approving collaboration.",
  ),
  "任务状态已被其他人更新，请刷新后再操作": msg(
    "Someone else updated the task status. Refresh and try again.",
  ),
  "任务已完成或已废弃，无需重复同步": msg("The task is already done or abandoned"),
  "任务状态已变更，旧回告已过期": msg("The task status changed, so this report is out of date"),
  "只有创建者或负责 Agent 的 Owner 可更新任务状态": msg(
    "Only the creator or the owner of the assigned agent can update the task status",
  ),
  "只有创建者或负责 Agent 的 Owner 可发送回告": msg(
    "Only the creator or the owner of the assigned agent can send a report",
  ),
  "仅任务发起方和负责 Agent 的 Owner 方可在任务内发送消息": msg(
    "Only the task's creator and the owner of the assigned agent can send messages in the task",
  ),
  "该请求未获 Agent Owner 授权，不能代发起人建任务": msg(
    "The agent's owner hasn't approved this request, so a task can't be created for the requester",
  ),
  "只有群成员可给群内可指派的 Agent 创建任务": msg(
    "Only group members can create tasks for agents that can be assigned in the group",
  ),
  转为任务的来源无效: msg("The source to convert into a task is invalid"),
  待处理项来源无效: msg("The source of this item is invalid"),
  该待处理项已转为任务: msg("This item was already converted into a task"),
  找不到派发记录: msg("Dispatch record not found"),
  派发记录不存在或已结束: msg("The dispatch record doesn't exist or has ended"),
  找不到审批请求: msg("Approval request not found"),
  审批请求已处理: msg("The approval request was already handled"),
  "只有 Agent 的 Owner 可以审批": msg("Only the agent's owner can approve"),
  "只有负责 Agent 的 Owner 可以撤回授权": msg(
    "Only the owner of the assigned agent can revoke the approval",
  ),
  "上一轮仍在执行，请稍候再发": msg("The previous turn is still running. Send again shortly."),
  // Agent outreach DMs.
  对话已结束: msg("This conversation has ended"),
  外派已结束: msg("This outreach has ended"),
  "外派已结束，无法修改": msg("This outreach has ended and can't be modified"),
  找不到该外派: msg("Outreach not found"),
  模型选择过大: msg("The model selection is too large"),
  "该 Agent 已删除": msg("This agent has been deleted"),
  请选择另一位同事: msg("Choose another colleague"),
  "对方已不再接收该 Agent 的私聊": msg("This colleague no longer accepts messages from this agent"),
  "该 Agent 所在机器版本过旧，暂不支持外派": msg(
    "The machine this agent runs on is out of date and can't send it out yet",
  ),
  "进行中的外派最多 10 个": msg("You can have at most 10 outreaches in progress"),
  "该 Agent 正在与这位同事对话": msg("This agent is already talking with this colleague"),
  "Owner 不能在代理私聊中发言": msg("Owners can't post in their agent's outreach DM"),
};

const GROUP_CODE_TAKEN = /^群短码「(.+)」已被其他群占用，请换一个$/u;
const OUTREACH_TURNS_TOO_LOW = /^对话轮数必须大于已聊轮数（当前已聊 (\d+) 轮）$/u;

/** Hub error text in the UI language, or the Hub's own text when this client doesn't know it. */
export function localizeClubHubErrorMessage(message: string, resolve: MFunctionType): string {
  const known = HUB_ERROR_MESSAGES[message];
  if (known !== undefined) return resolve(known);
  const groupCode = GROUP_CODE_TAKEN.exec(message);
  if (groupCode) {
    return resolve(
      msg("Another group already uses the code {code}. Choose a different one.", {
        code: groupCode[1]!,
      }),
    );
  }
  const turnsTooLow = OUTREACH_TURNS_TOO_LOW.exec(message);
  if (turnsTooLow) {
    return resolve(
      msg("Max rounds must be greater than rounds already used ({used}).", {
        used: turnsTooLow[1]!,
      }),
    );
  }
  return message;
}

/** An Error showing localized Hub text while keeping the Hub's own text for code that matches it. */
function clubHubRequestError(
  message: string,
  hubMessage: string | null,
): Error & { readonly hubMessage: string | null } {
  return Object.assign(new Error(message), { hubMessage });
}

/** Parse a failed Hub HTTP response body into a localized request error with status attached. */
export async function clubHubResponseError(
  response: Pick<Response, "status" | "json">,
  resolve: MFunctionType = mFallback,
): Promise<Error & { readonly hubMessage: string | null; readonly status: number }> {
  let hubMessage: string | null = null;
  try {
    const payload = (await response.json()) as { readonly message?: unknown };
    if (typeof payload.message === "string" && payload.message.trim()) {
      hubMessage = payload.message.trim();
    }
  } catch {
    // 忽略非 JSON 错误体。
  }
  const error = clubHubRequestError(
    hubMessage === null
      ? resolve(
          msg("Message service request failed (HTTP {status})", {
            status: String(response.status),
          }),
        )
      : localizeClubHubErrorMessage(hubMessage, resolve),
    hubMessage,
  );
  return Object.assign(error, { status: response.status });
}
