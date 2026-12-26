// @effect-diagnostics globalTimers:off -- This request broker owns cancellable deadlines outside the Effect runtime.
import type {
  QuickComposerHostSendRequest,
  QuickComposerHostSendResponse,
} from "@t3tools/contracts";

interface PendingRequest {
  readonly request: QuickComposerHostSendRequest;
  readonly resolve: (response: QuickComposerHostSendResponse) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
  dispatched: boolean;
}

type HostSender = (request: QuickComposerHostSendRequest) => void;

interface QuickComposerHostBrokerMessages {
  readonly shuttingDown: () => string;
  readonly duplicateRequest: () => string;
  readonly timedOut: () => string;
  readonly windowClosed: () => string;
}

const DEFAULT_BROKER_MESSAGES: QuickComposerHostBrokerMessages = {
  shuttingDown: () => "Club is shutting down.",
  duplicateRequest: () => "Duplicate quick composer request.",
  timedOut: () => "Club did not finish sending the message in time.",
  windowClosed: () => "The Club window closed before finishing the send.",
};

export class QuickComposerHostBroker {
  readonly #pending = new Map<string, PendingRequest>();
  readonly #timeoutMs: number;
  readonly #ensureHost?: (() => void) | undefined;
  readonly #messages: QuickComposerHostBrokerMessages;
  #sender: HostSender | null = null;
  #closed = false;

  constructor(options: {
    readonly timeoutMs: number;
    readonly ensureHost?: () => void;
    readonly messages?: QuickComposerHostBrokerMessages;
  }) {
    this.#timeoutMs = options.timeoutMs;
    this.#ensureHost = options.ensureHost;
    this.#messages = options.messages ?? DEFAULT_BROKER_MESSAGES;
  }

  get isReady(): boolean {
    return this.#sender !== null && !this.#closed;
  }

  request(request: QuickComposerHostSendRequest): Promise<QuickComposerHostSendResponse> {
    if (this.#closed) {
      return Promise.resolve({
        requestId: request.requestId,
        ok: false,
        error: this.#messages.shuttingDown(),
      });
    }
    if (this.#pending.has(request.requestId)) {
      return Promise.resolve({
        requestId: request.requestId,
        ok: false,
        error: this.#messages.duplicateRequest(),
      });
    }

    const promise = new Promise<QuickComposerHostSendResponse>((resolve) => {
      const timeout = setTimeout(() => {
        this.#settle({
          requestId: request.requestId,
          ok: false,
          error: this.#messages.timedOut(),
        });
      }, this.#timeoutMs);
      this.#pending.set(request.requestId, {
        request,
        resolve,
        timeout,
        dispatched: false,
      });
    });

    if (this.#sender === null) {
      this.#ensureHost?.();
    }
    this.#flush();
    return promise;
  }

  registerHost(sender: HostSender): void {
    this.#sender = sender;
    this.#flush();
  }

  clearHost(): void {
    this.#sender = null;
    for (const pending of this.#pending.values()) {
      if (pending.dispatched) {
        this.#settle({
          requestId: pending.request.requestId,
          ok: false,
          error: this.#messages.windowClosed(),
        });
      }
    }
  }

  complete(response: QuickComposerHostSendResponse): void {
    this.#settle(response);
  }

  close(): void {
    this.#closed = true;
    this.#sender = null;
    for (const pending of this.#pending.values()) {
      this.#settle({
        requestId: pending.request.requestId,
        ok: false,
        error: this.#messages.shuttingDown(),
      });
    }
  }

  #flush(): void {
    const sender = this.#sender;
    if (sender === null) return;
    for (const pending of this.#pending.values()) {
      if (pending.dispatched) continue;
      try {
        pending.dispatched = true;
        sender(pending.request);
      } catch {
        pending.dispatched = false;
        this.#sender = null;
        return;
      }
    }
  }

  #settle(response: QuickComposerHostSendResponse): void {
    const pending = this.#pending.get(response.requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.#pending.delete(response.requestId);
    pending.resolve(response);
  }
}
