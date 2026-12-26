import { XIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { ThreadRowStatusIcon } from "../components/ThreadStatusIndicators";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

export interface ClubTaskCardStatus {
  /** 对应 `.club-task-card-status[data-task-state]` 的配色。 */
  readonly stateAttr: string;
  readonly label: string;
  readonly icon: ComponentProps<typeof ThreadRowStatusIcon>["icon"] | "closed" | null;
  readonly elapsed?: ReactNode;
}

/**
 * 任务列表卡片正文（双端统一 3 行骨架）：
 * 1) 编号胶囊 + 标题 +（关系标 / 未读蓝点）；
 * 2) 最多 2 行纯文本摘要；
 * 3) 左「状态 + 耗时 + 来源文字」，右「时间 + 协同头像堆叠」。
 */
export function ClubTaskCardBody(props: {
  readonly leading?: ReactNode;
  readonly badge: ReactNode;
  readonly tags?: ReactNode;
  readonly sourceLabel?: string | null | undefined;
  readonly unreadLabel?: string | null | undefined;
  readonly metaExtra?: ReactNode;
  readonly title: ReactNode;
  readonly preview: string;
  readonly status: ClubTaskCardStatus | null;
  readonly members?: ReactNode;
  readonly date: string;
}) {
  const { status } = props;
  const statusIcon =
    status?.icon === "closed" ? (
      <XIcon aria-hidden className="size-3.5 shrink-0" />
    ) : status?.icon === "working" ? (
      <span
        ref={observeVisibleAnimation}
        className="club-task-status-spin inline-flex shrink-0 items-center justify-center"
      >
        <ThreadRowStatusIcon icon="working" className="size-3.5" />
      </span>
    ) : status?.icon ? (
      <ThreadRowStatusIcon icon={status.icon} className="size-3.5" />
    ) : null;
  return (
    <>
      <div className="club-task-card-header">
        {props.leading}
        {props.badge}
        <div className="club-task-card-title">{props.title}</div>
        {props.tags}
        {props.metaExtra}
        {props.unreadLabel ? (
          <span className="club-task-card-unread" aria-label={props.unreadLabel} />
        ) : null}
      </div>
      {props.preview ? <div className="club-task-card-preview">{props.preview}</div> : null}
      <div className="club-task-card-footer">
        <div className="club-task-card-footer-left">
          {status ? (
            <span data-task-state={status.stateAttr} className="club-task-card-status tabular-nums">
              {statusIcon}
              <span>{status.label}</span>
              {status.elapsed ? <span aria-hidden>· {status.elapsed}</span> : null}
            </span>
          ) : null}
          {props.sourceLabel ? (
            <span className="club-task-card-source">
              {status ? `· ${props.sourceLabel}` : props.sourceLabel}
            </span>
          ) : null}
        </div>
        <span className="club-task-card-footer-right tabular-nums">
          <span>{props.date}</span>
          {props.members}
        </span>
      </div>
    </>
  );
}
