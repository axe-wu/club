import type {
  ClubAgent,
  MessageId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";

const publicHistoryRowLimit = 100;
const publicHistoryByteLimit = 16_000;
const publicMentionInstructions =
  "公开协作时首行用 [[club-ask:名字或ID]] 请求回答，或用 [[club-to:名字或ID]] 告知。多个目标用逗号分隔，名字含逗号时用 ID。换行写清目标和要交的结果，结束本轮后送达。要在本轮继续工作，用 club_message_agent 的 dispatch 指定 targets 和公开分工。若依赖同伴的结果，结束本轮等待对方回复唤醒。共用目录并行写代码时，写清互不重叠的文件分工。收到结果后直接推进或汇总。普通 @ 仅展示。";
const privatePeerInstructions =
  "默认公开协作；与其他成员无关的局部细节可用 club_message_agent 的 send 私下沟通。";
const encodeHistory = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ author: Schema.String, text: Schema.String })),
  ),
);

type ConversationStore = Pick<
  ProjectionStoreV2Shape,
  | "getThread"
  | "getMessagesById"
  | "getClubPrivateInput"
  | "getClubPublicItems"
  | "getClubParticipantIds"
  | "getClubAcceptedSources"
  | "getClubReadPosition"
  | "advanceClubReadPosition"
>;

/**
 * 负责人在开局分工这一轮直接做自己那一份：分工已同时送达同伴，同伴回复会唤醒负责人汇总。
 * 不再提示「直接结束本轮」，避免负责人空跑一轮即结束。
 */
export const CLUB_KICKOFF_PRIMARY_HINT =
  "本条开局分工已同时送达上述同伴，对方回复会自动唤醒你进入下一轮，无需重复点名或等待。本轮直接动手做分工中你自己负责的部分（未单列时由你负责核对目标、拟定验收口径并准备汇总），完成后交回进展。";
export const isReadClubCompletion = Effect.fn("ClubConversation.isReadCompletion")(function* (
  store: ConversationStore,
  recipient: OrchestrationV2AppThread,
  message: OrchestrationV2ConversationMessage | undefined,
  nativeThreadId: string | null | undefined,
) {
  const delivery = message?.context?.clubAgentInput;
  const sourceId = delivery?.publicMessageId;
  const binding = recipient.club;
  if (
    !nativeThreadId ||
    !delivery?.publicReply ||
    delivery.requiresReply ||
    !sourceId ||
    (binding?.kind !== "task" && binding?.kind !== "group" && binding?.kind !== "participant")
  )
    return false;

  const taskId = binding.kind !== "participant" ? recipient.id : binding.sourceThreadId;
  const [source] = yield* store.getClubPublicItems(taskId, 0, 1, sourceId);
  if (source?.item.type !== "assistant_message" || source.item.status !== "completed") return false;

  const position = yield* store.getClubReadPosition(recipient.id, nativeThreadId, taskId);
  if (position.sceneKey === null || source.sequence > position.sequence) {
    const accepted = yield* store.getClubAcceptedSources(recipient.id, nativeThreadId, [sourceId]);
    if (!accepted.has(sourceId)) return false;
  }
  const task = binding.kind !== "participant" ? recipient : yield* store.getThread(taskId);
  const unread = yield* store.getClubPublicItems(
    taskId,
    position.sequence,
    publicHistoryRowLimit + 1,
  );
  return (
    unread.length <= publicHistoryRowLimit &&
    unread.every(
      ({ item }) => !isChatItem(item) || clubAuthorId(item, task.club?.agentId) === binding.agentId,
    )
  );
});

export const prepareClubConversation = Effect.fn("ClubConversation.prepareInput")(function* (
  store: ConversationStore,
  recipient: OrchestrationV2AppThread,
  current: OrchestrationV2ConversationMessage,
  nativeThreadId: string | undefined,
  agents: Readonly<Record<string, ClubAgent>>,
  userText: string,
  options?: {
    readonly alreadyDeliveredItemIds?: ReadonlySet<string>;
    readonly fallbackReadKey?: string;
  },
) {
  const unchanged = { text: userText, history: "", accepted: Effect.void };
  const binding = recipient.club;
  if (
    !binding ||
    (binding.kind !== "task" && binding.kind !== "group" && binding.kind !== "participant") ||
    recipient.linkOrigin ||
    recipient.lineage.sideChat ||
    recipient.lineage.relationshipToParent === "subagent"
  )
    return unchanged;

  const task =
    binding.kind !== "participant" ? recipient : yield* store.getThread(binding.sourceThreadId);
  if (
    (task.club?.kind !== "task" && task.club?.kind !== "group") ||
    (task.club.kind === "group" &&
      binding.kind === "participant" &&
      !task.club.memberAgentIds.includes(binding.agentId)) ||
    task.linkOrigin ||
    task.archivedAt !== null ||
    task.deletedAt !== null
  )
    return unchanged;

  const agentName = (id: string | undefined) =>
    id && Object.hasOwn(agents, id) ? agents[id]!.name : undefined;
  const peers =
    task.club.kind === "group"
      ? task.club.memberAgentIds.filter((id) => id !== task.club?.agentId)
      : yield* store.getClubParticipantIds(task.id);
  const delivery = current.context?.clubAgentInput;
  const solo = peers.length === 0 && !delivery;
  const hasOtherAgent =
    binding.kind === "task" &&
    Object.entries(agents).some(([id, agent]) => id !== binding.agentId && agent.modelSelection);

  const self = agentName(binding.agentId) ?? "Agent";
  // Hub 群任务不开放 club_message_agent 与 [[club-ask]] 点名协作，不带点名说明。
  const hubTask =
    (task.club.kind === "task" && task.club.hubRoomId !== undefined) ||
    task.id.startsWith("club-hub:");
  const memberCount = new Set(
    [task.club.agentId, ...peers].filter((id): id is string => id !== undefined),
  ).size;
  const allowsPrivatePeer = !hubTask && memberCount >= 3;
  const collaboration = hubTask
    ? []
    : allowsPrivatePeer
      ? [publicMentionInstructions, privatePeerInstructions]
      : [publicMentionInstructions];
  const writeKey = nativeThreadId ?? options?.fallbackReadKey;
  let position = writeKey
    ? yield* store.getClubReadPosition(recipient.id, writeKey, task.id)
    : { sequence: 0, sceneKey: null };
  let inheritedFallback = false;
  if (
    nativeThreadId !== undefined &&
    options?.fallbackReadKey !== undefined &&
    position.sequence === 0 &&
    position.sceneKey === null
  ) {
    const fallbackPosition = yield* store.getClubReadPosition(
      recipient.id,
      options.fallbackReadKey,
      task.id,
    );
    if (fallbackPosition.sequence > 0 || fallbackPosition.sceneKey !== null) {
      position = fallbackPosition;
      inheritedFallback = true;
    }
  }

  const briefRows = (yield* store.getClubPublicItems(
    task.id,
    position.sequence,
    5,
    undefined,
    false,
    true,
  )).filter(
    ({ item }) =>
      item.type === "user_message" &&
      item.context?.clubTaskBrief === true &&
      item.messageId !== current.id &&
      !options?.alreadyDeliveredItemIds?.has(item.id),
  );
  const briefTexts = briefRows.flatMap(({ item }) => {
    if (item.type !== "user_message") return [];
    const text = item.text.trim();
    return text ? [text] : [];
  });
  const briefBlock =
    briefTexts.length > 0 ? `创建本任务时保存的初始背景与要求：\n${briefTexts.join("\n\n")}` : "";
  const briefSequence = briefRows.at(-1)?.sequence ?? position.sequence;

  if (solo) {
    const sceneKey = hasOtherAgent ? `l3\n${self}` : null;
    const needsMention = sceneKey !== null && position.sceneKey !== sceneKey;
    const through = Math.max(position.sequence, briefSequence);
    const accepted =
      writeKey && (needsMention || through > position.sequence || inheritedFallback)
        ? store.advanceClubReadPosition(
            recipient.id,
            writeKey,
            task.id,
            through,
            needsMention ? sceneKey : position.sceneKey,
          )
        : Effect.void;
    if (!needsMention && briefBlock === "") {
      return inheritedFallback ? { text: userText, history: "", accepted } : unchanged;
    }
    const historyParts = [
      ...(needsMention ? collaboration : []),
      ...(briefBlock ? [briefBlock] : []),
    ];
    return {
      text: userText,
      history: historyParts.join("\n\n"),
      accepted,
    };
  }

  const trigger = delivery?.publicMessageId ?? current.context?.clubPublicInput ?? current.id;
  const recentRows = yield* store.getClubPublicItems(
    task.id,
    position.sequence,
    publicHistoryRowLimit + 1,
    undefined,
    true,
  );
  const rows = recentRows.slice(0, publicHistoryRowLimit);
  const reference =
    delivery?.publicMessageId || (!delivery && position.sequence > 0)
      ? (yield* store.getClubPublicItems(task.id, 0, 1, trigger))[0]
      : undefined;
  const acceptedSources = nativeThreadId
    ? yield* store.getClubAcceptedSources(recipient.id, nativeThreadId, [
        trigger,
        ...rows.flatMap(({ item }) => (isChatItem(item) ? [item.messageId] : [])),
      ])
    : new Set<MessageId>();
  const seen = new Set([...acceptedSources, trigger]);
  const history: string[] = [];
  let historyBytes = 0;
  let shortened = recentRows.length > publicHistoryRowLimit;
  for (const { item, sequence } of rows) {
    if (
      !isChatItem(item) ||
      (item.type === "user_message" && item.context?.clubTaskBrief === true) ||
      seen.has(item.messageId) ||
      options?.alreadyDeliveredItemIds?.has(item.id)
    )
      continue;
    seen.add(item.messageId);
    const authorId = clubAuthorId(item, task.club.agentId);
    if (authorId !== undefined && authorId === binding.agentId) continue;
    const text = (yield* readText(store, item)).trim();
    if (!text) continue;
    const author =
      item.type === "assistant_message"
        ? (agentName(authorId) ?? "Agent")
        : (item.context?.clubPublication?.name ??
          item.context?.clubAgentMessage?.name ??
          item.context?.guest?.name ??
          "用户");
    const entry = `${author}（消息 ${sequence}）\n${text}`;
    historyBytes += Buffer.byteLength(entry) + 2;
    if (historyBytes > publicHistoryByteLimit) {
      shortened = true;
      break;
    }
    history.push(entry);
  }
  // 截断的历史无法证明旧发言已带入执行会话；初始背景已单独完整带入，可安全推进到其序号。
  const through = shortened
    ? Math.max(position.sequence, briefSequence)
    : Math.max(rows.at(0)?.sequence ?? position.sequence, briefSequence);
  const roster = [...new Set([task.club.agentId, ...peers])]
    .filter((id): id is string => id !== undefined && id !== binding.agentId)
    .toSorted()
    .flatMap((id) => {
      const name = agentName(id);
      return name ? [{ author: name, text: id }] : [];
    });
  const ownerName = agentName(task.club.agentId) ?? "任务负责人";
  const rosterText = yield* encodeHistory(roster);
  const sceneKey =
    roster.length > 0 && (!delivery || delivery.publicReply)
      ? `4\n${binding.kind}\n${allowsPrivatePeer ? "p" : "o"}\n${self}\n${ownerName}\n${rosterText}`
      : null;
  const sceneChanged = sceneKey !== null && sceneKey !== position.sceneKey;
  const kickoffDelivered =
    binding.kind === "task" &&
    !delivery &&
    current.context?.clubPublication?.agentId === binding.agentId &&
    roster.length > 0;
  const context = [
    ...(sceneChanged
      ? [
          // 角色职责已在 Club 指令（CLUB_TASK_INSTRUCTIONS.task / participant）中，这里只补名字和本场景特有的要求。
          task.club.kind === "group"
            ? `这是本机群聊，你是 ${self}。只向群内成员点名。需要建任务时使用 club_task_create(location=dm)。`
            : binding.kind === "task"
              ? `你是任务负责人 ${self}。收到结果或阻塞后推进并汇总，需拍板再问用户。`
              : `${ownerName} 负责这项任务，你是 ${self}。交回后即可结束，只有需要对方回答时才追问。`,
          `${task.club.kind === "group" ? "群内" : "同一任务"}其他 Agent（名字与 ID）：${rosterText}。`,
          ...collaboration,
        ]
      : []),
    ...(kickoffDelivered ? [CLUB_KICKOFF_PRIMARY_HINT] : []),
    ...(briefBlock ? [briefBlock] : []),
    ...(history.length ? [`新增公开发言（背景）：\n${history.reverse().join("\n\n")}`] : []),
    ...(shortened
      ? [`部分公开聊天未带入。需要时用 t3_thread_read 查阅任务 ${task.id} 的 messages。`]
      : []),
  ].join("\n");
  const accepted =
    writeKey && (through > position.sequence || sceneChanged || inheritedFallback)
      ? store.advanceClubReadPosition(
          recipient.id,
          writeKey,
          task.id,
          through,
          sceneChanged ? sceneKey : position.sceneKey,
        )
      : Effect.void;

  const alreadyRead =
    reference &&
    (acceptedSources.has(trigger) ||
      (position.sceneKey !== null && reference.sequence <= position.sequence));
  if (!delivery)
    return {
      text: alreadyRead ? `请回应用户的消息 ${reference.sequence}（此前已收到）。` : userText,
      history: context,
      accepted,
    };
  const referenced =
    reference && !alreadyRead && isChatItem(reference.item)
      ? yield* readText(store, reference.item)
      : "";
  if (delivery.publicReply)
    return {
      text: alreadyRead
        ? `${delivery.senderName} 点名给你（见已收到的消息 ${reference.sequence}）。`
        : `${delivery.senderName}（消息 ${reference?.sequence ?? trigger}）对你说：\n${referenced}`,
      history: context,
      accepted,
    };
  const note = yield* store.getClubPrivateInput(recipient.id, current.id);
  const text = [
    `来自 ${delivery.senderName} 的定向输入。${delivery.requiresReply ? "需要接话。" : "无需回复确认。"}当前为私下协作轮次，直接回复的文本对任务不可见。仅在被明确要求公开结论时调用 club_message_agent（action="publish"），私下回复请用 club_message_agent 的 send，target 填 ${delivery.senderAgentId ?? delivery.senderName}。`,
    referenced ? `引用的公开发言：\n${referenced}` : "",
    note ? `仅供你执行的私下说明：\n${note}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { text, history: context, accepted };
});

function isChatItem(item: OrchestrationV2TurnItem) {
  return item.type === "user_message" || item.type === "assistant_message";
}

function clubAuthorId(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" | "assistant_message" }>,
  ownerId: string | undefined,
) {
  return item.type === "assistant_message"
    ? (item.clubSource?.agentId ?? ownerId)
    : (item.context?.clubPublication?.agentId ?? item.context?.clubAgentMessage?.agentId);
}

const readText = Effect.fnUntraced(function* (
  store: Pick<ConversationStore, "getMessagesById">,
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" | "assistant_message" }>,
) {
  if (item.type === "user_message")
    return item.context?.clubAgentMessage?.text ?? item.context?.guest?.text ?? item.text;
  if (item.text) return item.text;
  const records = yield* store.getMessagesById(item.clubSource?.threadId ?? item.threadId, [
    item.messageId,
  ]);
  return records.get(item.messageId)?.text ?? "";
});
