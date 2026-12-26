import { CLUB_QUICK_REACTIONS } from "@t3tools/client-runtime/club-hub-messages";
import type { MenuAction } from "@react-native-menu/menu";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export { CLUB_QUICK_REACTIONS };

type ClubMessageMenuItemId =
  | "forward"
  | "retry"
  | "discard"
  | "quote"
  | "copy"
  | "select"
  | "fork"
  | "claim"
  | "react";

interface ClubMessageMenuItem {
  /** The `msg()` text, for callers that resolve it themselves. */
  readonly message: string;
  /** Resolved in the current language on each read. */
  readonly title: string;
  readonly icon: string;
}

function menuItem(message: string, icon: string): ClubMessageMenuItem {
  return {
    message,
    get title() {
      return m(message);
    },
    icon,
  };
}

// Agent threads add these to the native text-selection menu; Hub rooms use them in a Menu.
export const CLUB_MESSAGE_MENU_ITEMS: Readonly<Record<ClubMessageMenuItemId, ClubMessageMenuItem>> =
  {
    forward: menuItem(msg("Forward"), "arrowshape.turn.up.right"),
    retry: menuItem(msg("Resend"), "arrow.clockwise"),
    discard: menuItem(msg("Delete"), "trash"),
    quote: menuItem(msg("Quote"), "arrowshape.turn.up.left"),
    copy: menuItem(msg("Copy"), "doc.on.doc"),
    select: menuItem(msg("Select text"), "character.cursor.ibeam"),
    fork: menuItem(msg("Branch from this reply"), "arrow.triangle.branch"),
    claim: menuItem(msg("Turn into task"), "checklist"),
    react: menuItem(
      msg("React", { $context: "add an emoji reaction to a message" }),
      "face.smiling",
    ),
  };

const item = (id: ClubMessageMenuItemId, resolve: MessageResolver): MenuAction => ({
  id,
  title: resolve(CLUB_MESSAGE_MENU_ITEMS[id].message),
  image: CLUB_MESSAGE_MENU_ITEMS[id].icon,
});

export interface ClubMessageMenuAgent {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
}

export interface ClubMessageMenuInput {
  readonly canRetry?: boolean;
  readonly canQuote: boolean;
  readonly canForward?: boolean;
  readonly hasText: boolean;
  readonly canCopy?: boolean;
  readonly canSelectText?: boolean;
  readonly canFork?: boolean;
  readonly forkBusy?: boolean;
  readonly canReact?: boolean;
  readonly claimAgents?: ReadonlyArray<ClubMessageMenuAgent>;
  readonly claimBusy?: boolean;
}

export type ClubMessageMenuEvent =
  | { readonly kind: "retry" }
  | { readonly kind: "discard" }
  | { readonly kind: "forward" }
  | { readonly kind: "quote" }
  | { readonly kind: "copy" }
  | { readonly kind: "select" }
  | { readonly kind: "fork" }
  | { readonly kind: "claim"; readonly agentId: string }
  | { readonly kind: "react"; readonly emoji: string };

/** 长按菜单与桌面端悬浮条对齐：引用 · 转发 · 复制 · 选择文本 · 创建分支 / 表情 ▸ · 转为任务 ▸。 */
export function buildClubMessageMenuActions(
  input: ClubMessageMenuInput,
  resolve: MessageResolver = m,
): MenuAction[] {
  const actions: MenuAction[] = [];
  // 发送失败的消息从未送达任何人，可以重发，也可以直接删掉。
  if (input.canRetry) {
    actions.push(item("retry", resolve), {
      ...item("discard", resolve),
      attributes: { destructive: true },
    });
  }
  if (input.canQuote) actions.push(item("quote", resolve));
  if (input.canForward ?? input.canQuote) actions.push(item("forward", resolve));
  if (input.canCopy ?? input.hasText) actions.push(item("copy", resolve));
  if (input.canSelectText ?? input.hasText) actions.push(item("select", resolve));
  if (input.canFork) {
    actions.push({
      ...item("fork", resolve),
      ...(input.forkBusy ? { attributes: { disabled: true } } : {}),
    });
  }
  if (input.canReact) {
    actions.push({
      ...item("react", resolve),
      subactions: CLUB_QUICK_REACTIONS.map((emoji) => ({ id: `react:${emoji}`, title: emoji })),
    });
  }
  const agents = input.claimAgents ?? [];
  if (agents.length === 1) {
    const agent = agents[0]!;
    actions.push({
      ...item("claim", resolve),
      id: `claim:${agent.id}`,
      subtitle: resolve(msg("Ask {name} to create a task", { name: agent.name })),
      attributes: { disabled: input.claimBusy === true },
    });
  } else if (agents.length > 1) {
    actions.push({
      ...item("claim", resolve),
      subactions: agents.map((agent) => ({
        id: `claim:${agent.id}`,
        title: agent.name,
        subtitle: agent.online ? resolve(msg("Online")) : resolve(msg("Offline")),
      })),
    });
  }
  return actions;
}

export function parseClubMessageMenuEvent(event: string): ClubMessageMenuEvent | null {
  switch (event) {
    case "retry":
    case "discard":
    case "forward":
    case "quote":
    case "copy":
    case "select":
    case "fork":
      return { kind: event };
  }
  if (event.startsWith("claim:")) {
    const agentId = event.slice("claim:".length);
    return agentId ? { kind: "claim", agentId } : null;
  }
  if (event.startsWith("react:")) {
    const emoji = event.slice("react:".length);
    return emoji ? { kind: "react", emoji } : null;
  }
  return null;
}
