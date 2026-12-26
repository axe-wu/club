import type {
  QuickComposerAgentAction,
  QuickComposerAttachmentInput,
  QuickComposerLastTarget,
  QuickComposerOwnAgent,
  QuickComposerTarget,
} from "@t3tools/contracts";

export const QUICK_COMPOSER_WINDOW_WIDTH = 600;
export const QUICK_COMPOSER_MIN_HEIGHT = 84;
export const QUICK_COMPOSER_MAX_HEIGHT = 480;
const QUICK_COMPOSER_MARGIN_PX = 16;

export interface QuickComposerDraftNotice {
  readonly message: string;
  readonly action?: "reauthorize-screen-recording" | "screen-recording-pending-restart";
}

export interface QuickComposerDraftState {
  readonly text: string;
  readonly targetKey: string | null;
  readonly agentAction: QuickComposerAgentAction;
  readonly attachments: ReadonlyArray<QuickComposerAttachmentInput>;
  readonly error: string | null;
  readonly notice?: QuickComposerDraftNotice | null;
}

export const EMPTY_QUICK_COMPOSER_DRAFT: QuickComposerDraftState = {
  text: "",
  targetKey: null,
  agentAction: "dm",
  attachments: [],
  error: null,
  notice: null,
};

export interface QuickComposerWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface QuickComposerBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function quickComposerOwnAgentKey(environmentId: string, agentId: string): string {
  return `own_agent:${environmentId}:${agentId}`;
}

export function quickComposerTargetToLastTarget(
  target: QuickComposerTarget,
  agentAction: QuickComposerAgentAction,
): QuickComposerLastTarget {
  return {
    kind: "own_agent",
    environmentId: target.environmentId,
    agentId: target.agentId,
    action: agentAction,
  };
}

export function buildQuickComposerTargets(input: {
  readonly ownAgents: ReadonlyArray<QuickComposerOwnAgent>;
}): ReadonlyArray<QuickComposerTarget> {
  const sortedAgents = input.ownAgents
    .filter((agent) => agent.ready)
    .toSorted((left, right) => {
      const leftActive = left.lastActiveAtMs ?? 0;
      const rightActive = right.lastActiveAtMs ?? 0;
      if (leftActive !== rightActive) return rightActive - leftActive;
      return left.name.localeCompare(right.name);
    });

  const agentTargets: QuickComposerTarget[] = sortedAgents.map((agent) => {
    return {
      kind: "own_agent",
      key: quickComposerOwnAgentKey(agent.environmentId, agent.agentId),
      environmentId: agent.environmentId,
      agentId: agent.agentId,
      name:
        agent.environmentLabel &&
        sortedAgents.some((other) => other !== agent && other.name === agent.name)
          ? `${agent.name} · ${agent.environmentLabel}`
          : agent.name,
      ...(agent.avatarUrl !== undefined ? { avatarUrl: agent.avatarUrl } : {}),
      ...(agent.lastActiveAtMs !== undefined ? { lastActiveAtMs: agent.lastActiveAtMs } : {}),
      ready: agent.ready,
    };
  });

  return agentTargets;
}

export function resolveQuickComposerSelection(input: {
  readonly targets: ReadonlyArray<QuickComposerTarget>;
  readonly draftTargetKey: string | null;
  readonly draftAgentAction: QuickComposerAgentAction;
  readonly lastTarget: QuickComposerLastTarget | null;
}): {
  readonly target: QuickComposerTarget | null;
  readonly agentAction: QuickComposerAgentAction;
} {
  const last = input.lastTarget;
  const key =
    input.draftTargetKey ??
    (last?.kind === "own_agent"
      ? quickComposerOwnAgentKey(last.environmentId, last.agentId)
      : null);
  const target =
    input.targets.find(
      (item) =>
        item.kind === "own_agent" &&
        item.ready &&
        (key !== null ? item.key === key : last === null),
    ) ?? null;
  return {
    target,
    agentAction:
      input.draftTargetKey === null && last?.kind === "own_agent"
        ? last.action
        : input.draftAgentAction,
  };
}

export function computeQuickComposerBounds(input: {
  readonly workArea: QuickComposerWorkArea;
  readonly width?: number;
  readonly height?: number;
}): QuickComposerBounds {
  const maxWidth = Math.max(320, input.workArea.width - QUICK_COMPOSER_MARGIN_PX * 2);
  const width = Math.min(input.width ?? QUICK_COMPOSER_WINDOW_WIDTH, maxWidth);
  const maxHeight = Math.max(
    QUICK_COMPOSER_MIN_HEIGHT,
    Math.min(QUICK_COMPOSER_MAX_HEIGHT, input.workArea.height - QUICK_COMPOSER_MARGIN_PX * 2),
  );
  const height = Math.max(
    QUICK_COMPOSER_MIN_HEIGHT,
    Math.min(Math.round(input.height ?? QUICK_COMPOSER_MIN_HEIGHT), maxHeight),
  );

  const x = Math.round(input.workArea.x + (input.workArea.width - width) / 2);
  const preferredOffsetY = Math.round(Math.min(input.workArea.height * 0.2, 180));
  const minY = input.workArea.y + QUICK_COMPOSER_MARGIN_PX;
  const maxY = Math.max(
    minY,
    input.workArea.y + input.workArea.height - height - QUICK_COMPOSER_MARGIN_PX,
  );
  const y = Math.max(minY, Math.min(input.workArea.y + preferredOffsetY, maxY));

  return { x, y, width, height };
}

export function shouldHideAppOnQuickComposerDismiss(input: {
  readonly platform: NodeJS.Platform;
  readonly restoreFocus: boolean;
  readonly appWasFocusedBeforeOpen: boolean;
}): boolean {
  return input.platform === "darwin" && input.restoreFocus && !input.appWasFocusedBeforeOpen;
}
