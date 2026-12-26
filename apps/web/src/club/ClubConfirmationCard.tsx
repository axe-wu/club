import { MessageCircle } from "lucide-react";
import type { ReactNode } from "react";

export interface ClubConfirmedAnswer {
  id: string;
  title?: string | undefined;
  question?: string | undefined;
  text: string;
  optionIndex?: number;
  attachments?: ReactNode;
}

/** Club 原确认卡的标题、问题、分隔及答案结构，共用于产品配置和原生 Agent 问答。 */
export function ClubConfirmationCard({ answers }: { answers: ReadonlyArray<ClubConfirmedAnswer> }) {
  return (
    <div className="club-confirmation-card" data-confirmation-answer>
      {answers.map((answer) => (
        <section className="club-confirmation-group" key={answer.id}>
          {answer.title ? (
            <div className="club-confirmation-topic">
              <MessageCircle className="size-4 shrink-0" aria-hidden="true" />
              {answer.title}
            </div>
          ) : null}
          {answer.question ? (
            <div className="club-confirmation-question">{answer.question}</div>
          ) : null}
          {(answer.title || answer.question) && (answer.text || answer.attachments) ? <hr /> : null}
          {answer.text ? (
            <div className="club-confirmation-answer">
              {answer.optionIndex !== undefined ? (
                <span className="club-confirmation-index">{answer.optionIndex + 1}</span>
              ) : null}
              <span className="min-w-0">{answer.text}</span>
            </div>
          ) : null}
          {answer.attachments}
        </section>
      ))}
    </div>
  );
}
