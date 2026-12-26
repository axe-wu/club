import alertTriangle from "../assets/work-record-icons/alert-triangle-drop.svg?raw";
import archive from "../assets/work-record-icons/archive-file.svg?raw";
import clipboard from "../assets/work-record-icons/clipboard-clip.svg?raw";
import gauge from "../assets/work-record-icons/gauge-rise.svg?raw";
import pullRequest from "../assets/work-record-icons/git-pull-request-knock.svg?raw";
import globe from "../assets/work-record-icons/globe-spin.svg?raw";
import loader from "../assets/work-record-icons/loader-step.svg?raw";
import lock from "../assets/work-record-icons/lock-open-close.svg?raw";
import message from "../assets/work-record-icons/message-typing.svg?raw";
import monitor from "../assets/work-record-icons/monitor-window.svg?raw";
import pencil from "../assets/work-record-icons/pencil-write.svg?raw";
import search from "../assets/work-record-icons/search-scan.svg?raw";
import seal from "../assets/work-record-icons/seal-check-stamp.svg?raw";
import shield from "../assets/work-record-icons/shield-question-tilt.svg?raw";
import stop from "../assets/work-record-icons/stop-circle-latch.svg?raw";
import terminal from "../assets/work-record-icons/terminal-type.svg?raw";
import unlink from "../assets/work-record-icons/unlink-snap.svg?raw";
import wrench from "../assets/work-record-icons/wrench-turn.svg?raw";
import type { clubTaskStatus } from "./clubTaskState";

const icons = {
  approval: shield,
  browser: globe,
  closed: archive,
  command: terminal,
  device: monitor,
  done: seal,
  edit: pencil,
  failed: alertTriangle,
  idle: clipboard,
  limited: gauge,
  login: lock,
  message,
  pullRequest,
  search,
  stopped: stop,
  tool: wrench,
  unlinkPullRequest: unlink,
  waiting: message,
  working: loader,
} as const;

export type ClubWorkRecordIconName = keyof typeof icons;

export const clubTaskWorkRecordIcon = {
  approval: "approval",
  "auth-refresh": "login",
  closed: "closed",
  done: "done",
  failed: "failed",
  idle: "idle",
  input: "waiting",
  limited: "limited",
  preparing: "working",
  ready: "waiting",
  request: "waiting",
  waiting: "waiting",
  working: "working",
} as const satisfies Record<ReturnType<typeof clubTaskStatus>, ClubWorkRecordIconName>;

const motionDurationMs = 850;

function bindRowHover(container: HTMLSpanElement | null) {
  if (!container) return;
  const svg = container.querySelector("svg");
  const row = container.closest<HTMLButtonElement>(".club-profile-work-row");
  if (!svg || !row) return;

  // 提交 DOM 时停在静态帧，悬停时播放资源中切好的时间段。
  svg.pauseAnimations();
  svg.setCurrentTime(0);
  const start = Number(svg.dataset.start);
  let timer: number | undefined;
  const play = (event: PointerEvent) => {
    if (
      event.pointerType !== "mouse" ||
      timer !== undefined ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    svg.setCurrentTime(start);
    svg.unpauseAnimations();
    timer = window.setTimeout(() => {
      svg.pauseAnimations();
      svg.setCurrentTime(0);
      timer = undefined;
    }, motionDurationMs);
  };

  row.addEventListener("pointerenter", play);
  return () => {
    row.removeEventListener("pointerenter", play);
    window.clearTimeout(timer);
  };
}

export function ClubWorkRecordIcon({ name }: { name: ClubWorkRecordIconName }) {
  return (
    <span
      key={name}
      ref={bindRowHover}
      aria-hidden="true"
      className="club-work-record-motion"
      dangerouslySetInnerHTML={{ __html: icons[name] }}
    />
  );
}
