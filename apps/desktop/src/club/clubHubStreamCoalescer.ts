import type { HubClientEvent } from "@t3tools/contracts";

type StreamEvent = Extract<HubClientEvent, { type: "stream.delta" }>;

const CLUB_HUB_STREAM_COALESCE_MS = 50;

const streamKey = (event: StreamEvent) => `${event.roomId}\n${event.agentId}\n${event.runId}`;

/** 把同一轮的后一个片段并入前一个：正文拼接，状态取最新，整段补发与结束标记保留。 */
function mergeClubHubStreamEvents(previous: StreamEvent, next: StreamEvent): StreamEvent {
  const status = next.status ?? previous.status;
  const snapshot = next.snapshot === true || previous.snapshot === true;
  return {
    ...next,
    delta: next.snapshot === true ? next.delta : previous.delta + next.delta,
    ...(status === undefined ? {} : { status }),
    ...(snapshot ? { snapshot } : {}),
  };
}

/**
 * 主进程向渲染进程转发 Hub 事件前，按运行把流式片段合并约 50ms 再发一次 IPC。
 * 结束帧和其他事件到达时先按原顺序送出积压片段，保证与最终消息的先后不变。
 */
export function makeClubHubStreamCoalescer(
  forward: (event: HubClientEvent) => void,
  schedule: (flush: () => void, delayMs: number) => () => void,
  delayMs = CLUB_HUB_STREAM_COALESCE_MS,
) {
  const pending = new Map<string, StreamEvent>();
  let cancel: (() => void) | undefined;
  const flush = () => {
    cancel?.();
    cancel = undefined;
    if (pending.size === 0) return;
    const events = [...pending.values()];
    pending.clear();
    for (const event of events) forward(event);
  };
  return {
    push(event: HubClientEvent) {
      if (event.type !== "stream.delta") {
        flush();
        forward(event);
        return;
      }
      const key = streamKey(event);
      const previous = pending.get(key);
      const merged = previous ? mergeClubHubStreamEvents(previous, event) : event;
      if (event.done === true) {
        pending.set(key, merged);
        flush();
        return;
      }
      pending.set(key, merged);
      cancel ??= schedule(() => {
        cancel = undefined;
        flush();
      }, delayMs);
    },
    flush,
    dispose() {
      cancel?.();
      cancel = undefined;
      pending.clear();
    },
  };
}
