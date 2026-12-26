import { isLocalGroupMergedToHub } from "@t3tools/client-runtime/club-local-group";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentId,
  HubLocalRoomSummary,
  OrchestrationV2ClubThread,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";

export interface ClubZoomModeState {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly guideDismissed: boolean;
}

export interface ZoomSelectableProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly workspaceRoot: string;
}

export interface ZoomTaskThreadCandidate {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly deletedAt: string | null;
  readonly club?: OrchestrationV2ClubThread | undefined;
}

export const DEFAULT_CLUB_ZOOM_STATE: ClubZoomModeState = {
  enabled: false,
  environmentId: null,
  projectId: null,
  guideDismissed: false,
};

export function positiveMod(value: number, count: number): number {
  if (count <= 0) return 0;
  return ((value % count) + count) % count;
}

/** 过滤 Zoom 模式可选的真实项目（排除受管 No project 工作区）。 */
export function filterZoomSelectableProjects<T extends ZoomSelectableProject>(
  projects: ReadonlyArray<T>,
  scratchWorkspaceRootsByEnv: ReadonlyMap<EnvironmentId, string | null | undefined>,
): T[] {
  return projects.filter(
    (project) =>
      scratchWorkspaceRootsByEnv.has(project.environmentId) &&
      !isScratchProject(project, scratchWorkspaceRootsByEnv.get(project.environmentId) ?? null),
  );
}

/** 解析当前有效 Zoom 项目：优先保留已选项，否则落到首个真实项目；无真实项目时返回 null。 */
export function resolveZoomProject<T extends Pick<ZoomSelectableProject, "id" | "environmentId">>(
  projects: readonly T[],
  state: Pick<ClubZoomModeState, "projectId" | "environmentId">,
): T | null {
  return (
    projects.find(
      (p) =>
        p.id === state.projectId &&
        (state.environmentId === null || p.environmentId === state.environmentId),
    ) ??
    projects[0] ??
    null
  );
}

/** 判断本地线程是否属于非 Hub 的个人任务。 */
export function isLocalPersonalClubTask(
  thread: Pick<ZoomTaskThreadCandidate, "id" | "club" | "deletedAt">,
): boolean {
  return (
    thread.deletedAt === null &&
    thread.club?.kind === "task" &&
    thread.club.hubRoomId === undefined &&
    !thread.id.startsWith("club-hub:")
  );
}

/** Zoom 模式下任务列表过滤规则：仅保留指定项目下的本机个人任务（隐藏其他仓与 Hub 群任务）。 */
export function matchesZoomTaskScope(
  thread: ZoomTaskThreadCandidate,
  project: Pick<ZoomSelectableProject, "id" | "environmentId"> | null,
): boolean {
  if (!isLocalPersonalClubTask(thread)) return false;
  return (
    project !== null &&
    thread.environmentId === project.environmentId &&
    (thread.projectId === project.id ||
      (thread.club?.kind === "task" &&
        thread.club.relatedProjectIds?.includes(project.id) === true))
  );
}

type ZoomTaskView = ZoomTaskThreadCandidate & {
  readonly lineage?: {
    readonly relationshipToParent: string | null;
    readonly rootThreadId: ThreadId;
  };
};

export function zoomTaskOwnerId(thread: ZoomTaskView): ThreadId | null {
  if (thread.club?.kind === "participant") return thread.club.sourceThreadId;
  if (thread.club === undefined && thread.lineage?.relationshipToParent === "subagent")
    return thread.lineage.rootThreadId;
  return null;
}

export function matchesZoomTaskView(
  thread: ZoomTaskView,
  project: Pick<ZoomSelectableProject, "id" | "environmentId"> | null,
  owner: ZoomTaskThreadCandidate | null,
) {
  if (matchesZoomTaskScope(thread, project)) return true;
  return (
    owner !== null &&
    owner.id === zoomTaskOwnerId(thread) &&
    matchesZoomTaskScope(owner, project) &&
    thread.deletedAt === null &&
    !thread.id.startsWith("club-hub:") &&
    thread.environmentId === owner.environmentId &&
    thread.projectId === owner.projectId
  );
}

export function shouldPreserveZoomSelection(
  saved: EnvironmentId | null,
  known: boolean,
  connected: readonly EnvironmentId[],
  configured: ReadonlyMap<EnvironmentId, unknown>,
) {
  return saved !== null && known && (!configured.has(saved) || !connected.includes(saved));
}

/**
 * Zoom 模式下允许展示与通知的 Hub 会话：
 * 仅放行「成员仅含本人与自有 Agent 的私密群聊」，隔离同事群、公开群、他人私聊与群任务。
 */
export function isZoomAllowedHubRoom(
  room: Pick<
    HubLocalRoomSummary,
    "kind" | "visibility" | "members" | "memberCount" | "memberAgentOwnerUserIds"
  >,
  currentUserId: string | null,
): boolean {
  if (currentUserId === null) return false;
  if (room.kind !== "group" || room.visibility !== "private") return false;
  // Hub 本地缓存与 Web Bridge 均按 actor_kind DESC（user 在前、agent 在后）排预览成员，
  // 只要群内存在其他人类同事，members 预览里必然会出现非本人的 user。
  if (
    room.members.some((member) => member.actorKind === "user" && member.actorId !== currentUserId)
  ) {
    return false;
  }
  if (room.memberAgentOwnerUserIds !== undefined) {
    return room.memberAgentOwnerUserIds.every((ownerId) => ownerId === currentUserId);
  }
  return (
    room.memberCount <= room.members.length && room.members.every((m) => m.actorKind === "user")
  );
}

/**
 * Zoom 模式下本地线程通知放行规则：
 * - 非 Zoom 模式：全部按原逻辑放行
 * - Zoom 模式：放行自有 Agent 私聊、未转 Hub 的本机群聊，以及当前 Zoom 项目下的本机个人任务/协办子线程
 * - 静音：非自有 Hub 群聊/群任务、已转 Hub 的旧本地群、访客请求、以及其他项目的任务
 */
export function shouldAllowThreadNotificationInZoom(input: {
  readonly zoomEnabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly zoomEnvironmentId: EnvironmentId | null;
  readonly parent?: ZoomTaskThreadCandidate | null | undefined;
  readonly zoomProjectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly club?: OrchestrationV2ClubThread | undefined;
  readonly status?: string | undefined;
}): boolean {
  if (!input.zoomEnabled) return true;
  if (input.status === "request") return false;
  if (input.threadId.startsWith("club-hub:")) return false;
  const club = input.club;
  if (club?.kind === "dm") return true;
  if (club?.kind === "group") return !isLocalGroupMergedToHub(club);
  if (input.environmentId !== input.zoomEnvironmentId) return false;
  if (club === undefined) {
    return input.zoomProjectId !== null && input.projectId === input.zoomProjectId;
  }
  if (club.kind === "room") return false;

  if (club.kind === "task") {
    if (club.hubRoomId !== undefined || club.outreach !== undefined) return false;
    return (
      input.zoomProjectId !== null &&
      (input.projectId === input.zoomProjectId ||
        club.relatedProjectIds?.includes(input.zoomProjectId) === true)
    );
  }
  if (club.kind === "participant") {
    if (
      !input.parent ||
      input.parent.id !== club.sourceThreadId ||
      input.parent.environmentId !== input.environmentId
    ) {
      return false;
    }
    if (
      input.parent.deletedAt === null &&
      input.parent.club?.kind === "group" &&
      !isLocalGroupMergedToHub(input.parent.club)
    ) {
      return true;
    }
    if (input.parent.projectId !== input.projectId || !isLocalPersonalClubTask(input.parent))
      return false;
    return (
      input.zoomProjectId !== null &&
      matchesZoomTaskScope(input.parent, {
        id: input.zoomProjectId,
        environmentId: input.environmentId,
      })
    );
  }
  return false;
}

const ZOOM_SLOT_PX_PER_ITEM = 34;
export const ZOOM_SLOT_SETTLE_DEBOUNCE_MS = 115;
const ZOOM_SLOT_SETTLE_DURATION_MS = 230;
const ZOOM_SLOT_SINGLE_NOTCH_FLOOR = 0.08;

export type ZoomSlotPhase = "idle" | "scrolling" | "settling" | "gliding";

export interface ZoomSlotPhysicsState {
  readonly count: number;
  readonly pos: number;
  readonly target: number;
  readonly phase: ZoomSlotPhase;
  readonly gestureStartPos: number;
  readonly lastWheelAt: number;
  readonly lastFrameAt: number;
  readonly settleStartPos: number;
  readonly settleTarget: number;
  readonly settleStartMs: number;
  readonly settleDir: number;
  readonly settleDurationMs: number;
  readonly bounceCount: number;
}

export function createZoomSlotPhysics(count: number, initialIndex = 0): ZoomSlotPhysicsState {
  const safeCount = Math.max(0, Math.floor(count));
  const safeIndex = safeCount > 0 ? positiveMod(Math.round(initialIndex), safeCount) : 0;
  return {
    count: safeCount,
    pos: safeIndex,
    target: safeIndex,
    phase: "idle",
    gestureStartPos: safeIndex,
    lastWheelAt: 0,
    lastFrameAt: 0,
    settleStartPos: safeIndex,
    settleTarget: safeIndex,
    settleStartMs: 0,
    settleDir: 1,
    settleDurationMs: ZOOM_SLOT_SETTLE_DURATION_MS,
    bounceCount: 0,
  };
}

function wheelDeltaToSlots(deltaY: number, deltaMode: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  if (deltaMode === 1) {
    // Discrete line-mode wheel: 1 notch (typically 1..3 lines) maps cleanly to 1 slot.
    return Math.sign(deltaY) * Math.max(1, Math.round(Math.abs(deltaY) / 3));
  }
  if (deltaMode === 2) {
    return Math.sign(deltaY);
  }
  return deltaY / ZOOM_SLOT_PX_PER_ITEM;
}

/**
 * 连续滚轮输入：期间只进入过阻尼追踪（scrolling），绝不中途回弹；
 * 若正在收尾回弹中再次滚动，立即取消回弹并无缝衔接连续滚动。
 */
export function applyZoomSlotWheel(
  state: ZoomSlotPhysicsState,
  deltaY: number,
  deltaMode: number,
  nowMs: number,
): ZoomSlotPhysicsState {
  if (state.count <= 1) return state;
  const deltaSlots = wheelDeltaToSlots(deltaY, deltaMode);
  if (deltaSlots === 0) return state;
  const startingGesture = state.phase !== "scrolling";
  if (
    startingGesture &&
    deltaMode === 0 &&
    Math.abs(deltaY) < 3 &&
    state.lastWheelAt > 0 &&
    nowMs - state.lastWheelAt < 420
  )
    return state;
  const baseTarget = startingGesture ? state.pos : state.target;
  return {
    ...state,
    phase: "scrolling",
    gestureStartPos: startingGesture ? state.pos : state.gestureStartPos,
    target: baseTarget + deltaSlots,
    lastWheelAt: nowMs,
    lastFrameAt: state.lastFrameAt === 0 ? nowMs : state.lastFrameAt,
  };
}

/** 点击下拉项或方向键触发平滑滚动：中途无回弹，仅在最终落位时轻回弹一次。 */
export function startZoomSlotGlide(
  state: ZoomSlotPhysicsState,
  targetIndex: number,
  nowMs: number,
): ZoomSlotPhysicsState {
  if (state.count <= 1) return state;
  const normalizedTarget = positiveMod(Math.round(targetIndex), state.count);
  const currentWrapped = positiveMod(state.pos, state.count);
  let delta = normalizedTarget - currentWrapped;
  if (delta > state.count / 2) delta -= state.count;
  if (delta < -state.count / 2) delta += state.count;
  if (Math.abs(delta) < 1e-4) {
    return {
      ...state,
      pos: normalizedTarget,
      target: normalizedTarget,
      phase: "idle",
    };
  }
  const settleTarget = state.pos + delta;
  const durationMs = Math.min(340, Math.max(190, 170 + Math.abs(delta) * 45));
  return {
    ...state,
    phase: "gliding",
    target: settleTarget,
    settleStartPos: state.pos,
    settleTarget,
    settleStartMs: nowMs,
    settleDir: Math.sign(delta) || 1,
    settleDurationMs: durationMs,
    lastFrameAt: nowMs,
    bounceCount: state.bounceCount + 1,
  };
}

export interface ZoomSlotFrameResult {
  readonly state: ZoomSlotPhysicsState;
  readonly committedIndex: number | null;
  readonly activeIndex: number;
  readonly isAnimating: boolean;
}

export function stepZoomSlotFrame(state: ZoomSlotPhysicsState, nowMs: number): ZoomSlotFrameResult {
  if (state.count <= 1 || state.phase === "idle") {
    return {
      state,
      committedIndex: null,
      activeIndex: state.count > 0 ? positiveMod(Math.round(state.pos), state.count) : 0,
      isAnimating: false,
    };
  }

  const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - (state.lastFrameAt || nowMs)) / 1000));

  if (state.phase === "scrolling") {
    // Strictly overdamped monotonic tracking — zero overshoot while continuously scrolling.
    const alpha = 1 - Math.exp(-dtSec * 22);
    const nextPos = state.pos + (state.target - state.pos) * alpha;
    const elapsedSinceWheel = nowMs - state.lastWheelAt;

    if (elapsedSinceWheel >= ZOOM_SLOT_SETTLE_DEBOUNCE_MS) {
      const gestureDelta = state.target - state.gestureStartPos;
      let snapTarget: number;
      if (Math.abs(gestureDelta) >= ZOOM_SLOT_SINGLE_NOTCH_FLOOR && Math.abs(gestureDelta) < 0.5) {
        snapTarget = Math.round(state.gestureStartPos) + Math.sign(gestureDelta);
      } else {
        snapTarget = Math.round(state.target);
      }
      const settleDir =
        Math.sign(snapTarget - state.gestureStartPos) || Math.sign(snapTarget - nextPos) || 1;
      const committedIndex = positiveMod(snapTarget, state.count);
      const nextState: ZoomSlotPhysicsState = {
        ...state,
        pos: nextPos,
        target: snapTarget,
        phase: "settling",
        settleStartPos: nextPos,
        settleTarget: snapTarget,
        settleStartMs: nowMs,
        settleDir,
        settleDurationMs: ZOOM_SLOT_SETTLE_DURATION_MS,
        lastFrameAt: nowMs,
        bounceCount: state.bounceCount + 1,
      };
      return {
        state: nextState,
        committedIndex,
        activeIndex: committedIndex,
        isAnimating: true,
      };
    }

    const nextState: ZoomSlotPhysicsState = {
      ...state,
      pos: nextPos,
      lastFrameAt: nowMs,
    };
    return {
      state: nextState,
      committedIndex: null,
      activeIndex: positiveMod(Math.round(nextPos), state.count),
      isAnimating: true,
    };
  }

  // "settling" or "gliding": smooth ease-out + ONE single final landing bounce.
  const u = Math.min(1, Math.max(0, (nowMs - state.settleStartMs) / state.settleDurationMs));
  if (u >= 1) {
    const finalIndex = positiveMod(Math.round(state.settleTarget), state.count);
    const settledState: ZoomSlotPhysicsState = {
      ...state,
      pos: finalIndex,
      target: finalIndex,
      phase: "idle",
      gestureStartPos: finalIndex,
      lastFrameAt: nowMs,
    };
    return {
      state: settledState,
      committedIndex: null,
      activeIndex: finalIndex,
      isAnimating: false,
    };
  }

  const easeOut = 1 - Math.pow(1 - u, 3);
  const basePos = state.settleStartPos + (state.settleTarget - state.settleStartPos) * easeOut;
  // Single subtle overshoot wave peaking near u ≈ 0.55 and cleanly returning to 0 at u = 1.
  const overshootAmp = state.phase === "gliding" ? 0.13 : 0.11;
  const overshoot = Math.sin(u * Math.PI) * Math.pow(1 - u, 1.4) * overshootAmp * state.settleDir;
  const nextPos = basePos + overshoot;

  return {
    state: {
      ...state,
      pos: nextPos,
      lastFrameAt: nowMs,
    },
    committedIndex: null,
    activeIndex: positiveMod(Math.round(state.settleTarget), state.count),
    isAnimating: true,
  };
}

export interface ZoomPawlState {
  readonly angle: number;
  readonly velocity: number;
}

export const INITIAL_ZOOM_PAWL_STATE: ZoomPawlState = {
  angle: 0,
  velocity: 0,
};

const PAWL_MAX_ANGLE_DEG = 26;
const PAWL_STIFFNESS = 440;
const PAWL_DAMPING = 25;
const PAWL_SETTLE_ANGLE_EPS = 0.08;
const PAWL_SETTLE_VEL_EPS = 0.6;
const PAWL_MAX_SUBSTEP_SEC = 0.008;

/**
 * 机械拨片（支点细针）连续弹簧阻尼物理：
 * - 滚轮连续滑动时，拨片顺滚动流向持续受压偏转，每经过一个格位分界线叠加一次齿拨脉冲（高频微颤、绝不中途反向乱摆）；
 * - 减速落位后流向偏压归零，单次利落阻尼回正到水平中心。
 */
export function stepZoomPawlFrame(
  pawl: ZoomPawlState,
  input: {
    readonly dtSec: number;
    readonly prevPos: number;
    readonly nextPos: number;
    readonly reelMoving: boolean;
  },
): { readonly state: ZoomPawlState; readonly isAnimating: boolean } {
  const dt = Math.min(0.05, Math.max(0.001, input.dtSec));
  const deltaPos = input.nextPos - input.prevPos;
  const reelVelocity = input.reelMoving ? deltaPos / dt : 0;

  let angle = pawl.angle;
  let velocity = pawl.velocity;

  // Detect item seam crossings (half-integer boundaries: ..., -0.5, 0.5, 1.5, ...)
  const prevSeam = Math.floor(input.prevPos + 0.5);
  const nextSeam = Math.floor(input.nextPos + 0.5);
  const crossings = nextSeam - prevSeam;
  if (input.reelMoving && crossings !== 0) {
    const dir = Math.sign(crossings);
    const speedFactor = Math.min(1, Math.abs(reelVelocity) / 14);
    const impulse = (210 + 135 * speedFactor) * Math.min(2, Math.abs(crossings));
    velocity += -dir * impulse;
  }

  // Flow bias keeps the reed deflected in the scroll direction during continuous spins.
  const targetAngle = input.reelMoving ? Math.max(-15, Math.min(15, -reelVelocity * 1.85)) : 0;

  // Fixed small substeps keep spring behavior identical on 60Hz and 120Hz displays.
  const steps = Math.max(1, Math.ceil(dt / PAWL_MAX_SUBSTEP_SEC));
  const h = dt / steps;
  for (let i = 0; i < steps; i++) {
    const accel = (targetAngle - angle) * PAWL_STIFFNESS - velocity * PAWL_DAMPING;
    velocity += accel * h;
    angle += velocity * h;
    if (angle > PAWL_MAX_ANGLE_DEG) {
      angle = PAWL_MAX_ANGLE_DEG;
      if (velocity > 0) velocity *= -0.15;
    } else if (angle < -PAWL_MAX_ANGLE_DEG) {
      angle = -PAWL_MAX_ANGLE_DEG;
      if (velocity < 0) velocity *= -0.15;
    }
  }

  const settled =
    !input.reelMoving &&
    Math.abs(angle) < PAWL_SETTLE_ANGLE_EPS &&
    Math.abs(velocity) < PAWL_SETTLE_VEL_EPS;

  if (settled) {
    return { state: INITIAL_ZOOM_PAWL_STATE, isAnimating: false };
  }
  return {
    state: { angle, velocity },
    isAnimating: true,
  };
}
