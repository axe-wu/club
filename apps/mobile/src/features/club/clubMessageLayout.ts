/** 头像 34 + 间距 8：群聊他人左侧、开启「显示我的头像」时自己右侧都占这一列。 */
export const CLUB_MESSAGE_AVATAR_SIZE = 34;
export const CLUB_MESSAGE_AVATAR_GAP = 8;
export const CLUB_MESSAGE_AVATAR_LANE = CLUB_MESSAGE_AVATAR_SIZE + CLUB_MESSAGE_AVATAR_GAP;
/** 气泡远离自身头像一侧的留白，保证左右两侧的气泡仍能一眼区分。 */
export const CLUB_MESSAGE_FAR_GUTTER = 16;
/** 平板与横屏上长消息不再随屏宽无限拉伸。 */
export const CLUB_MESSAGE_BUBBLE_MAX_WIDTH = 560;

export interface ClubBubbleWidths {
  /** 同事与 Agent 气泡：头像列右侧的可用宽度。 */
  readonly other: number;
  /** 自己的气泡：隐藏头像时让出头像列。 */
  readonly self: number;
}

/** contentWidth 为消息列表去掉页面左右边距后的宽度；私聊与群聊共用同一规则。 */
export function computeClubBubbleWidths(input: {
  readonly contentWidth: number;
  readonly showOwnAvatar: boolean;
}): ClubBubbleWidths {
  const clamp = (width: number) =>
    Math.max(0, Math.min(CLUB_MESSAGE_BUBBLE_MAX_WIDTH, Math.floor(width)));
  return {
    other: clamp(input.contentWidth - CLUB_MESSAGE_AVATAR_LANE - CLUB_MESSAGE_FAR_GUTTER),
    self: clamp(
      input.contentWidth -
        CLUB_MESSAGE_FAR_GUTTER -
        (input.showOwnAvatar ? CLUB_MESSAGE_AVATAR_LANE : 0),
    ),
  };
}

/**
 * 自己消息右侧头像列：偏好关闭时不占位；开启时连续消息只在首条显示头像，
 * 其余留同宽空位让气泡右缘对齐。
 */
export type ClubOwnAvatarSlot = "none" | "avatar" | "spacer";

export function resolveClubOwnAvatarSlot(input: {
  readonly showOwnAvatar: boolean;
  readonly groupedWithPrevious: boolean;
}): ClubOwnAvatarSlot {
  if (!input.showOwnAvatar) return "none";
  return input.groupedWithPrevious ? "spacer" : "avatar";
}

/** 未设置时保持原行为：不显示自己的头像。 */
export function clubShowOwnAvatarPreference(
  preferences: { readonly clubShowOwnAvatar?: boolean } | null,
): boolean {
  return preferences?.clubShowOwnAvatar === true;
}
