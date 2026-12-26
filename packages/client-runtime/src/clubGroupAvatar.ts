/**
 * Club 群头像拼图布局唯一来源：桌面/Web 与移动端共用同一套成员数量、列数、格子尺寸与分行规则。
 *
 * - 最多展示 9 位成员；
 * - 不超过 4 人时每行 2 个，否则每行最多 3 个；
 * - 前面的行排满，最后一行不足时居中（例如 5 人为 3 + 2，第二行居中）。
 */

const CLUB_GROUP_AVATAR_MAX_MEMBERS = 9;
const CLUB_GROUP_AVATAR_GAP = 2;
const CLUB_GROUP_AVATAR_RADIUS = 6;

export interface ClubGroupAvatarLayout<T> {
  /** 每行最多格子数。 */
  readonly columns: number;
  /** 单个成员头像边长（px）。 */
  readonly cell: number;
  /** 拼图格子间距（px）。 */
  readonly gap: number;
  /** 拼图容器圆角（px）。 */
  readonly borderRadius: number;
  /** 按行分组的成员，渲染时每行水平居中、整体垂直居中。 */
  readonly rows: ReadonlyArray<ReadonlyArray<T>>;
}

export function clubGroupAvatarLayout<T>(
  members: ReadonlyArray<T>,
  size: number,
  gap: number = CLUB_GROUP_AVATAR_GAP,
  borderRadius: number = CLUB_GROUP_AVATAR_RADIUS,
): ClubGroupAvatarLayout<T> {
  const visible = members.slice(0, CLUB_GROUP_AVATAR_MAX_MEMBERS);
  const columns = visible.length <= 4 ? 2 : 3;
  const cell = Math.max(1, Math.floor((size - gap * (columns - 1)) / columns));
  const rows: T[][] = [];
  for (let index = 0; index < visible.length; index += columns) {
    rows.push(visible.slice(index, index + columns));
  }
  return { columns, cell, gap, borderRadius, rows };
}
