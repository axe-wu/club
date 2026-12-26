import type { HubServerFrame, HubUser } from "@t3tools/contracts";

import {
  createWebClubAuth,
  resolveWebClubHubEndpoints,
  WEB_CLUB_SESSION_STORAGE_KEY,
} from "./webClubAuth";
import type { WebSocketLike } from "./webClubHubBridge";

export function createMemoryStorage() {
  const map = new Map<string, string>();
  let ops = 0;
  return {
    getItem: (key: string) => {
      ops += 1;
      return map.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      ops += 1;
      map.set(key, value);
    },
    removeItem: (key: string) => {
      ops += 1;
      map.delete(key);
    },
    get opCount() {
      return ops;
    },
    resetOpCount: () => {
      ops = 0;
    },
  };
}

export class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(frame: HubServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  sentFrames(type?: string): Array<Record<string, unknown>> {
    const parsed = this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    return type ? parsed.filter((frame) => frame.type === type) : parsed;
  }
}

export function createAuthedWebClubAuth(options: {
  readonly user: HubUser;
  readonly fetchImpl: typeof fetch;
  readonly token?: string;
  readonly expiresAt?: string;
  readonly hubUrl?: string;
  readonly isDev?: boolean;
  readonly origin?: string;
  readonly pathname?: string;
  readonly nowMs?: number;
  readonly localStorage?: ReturnType<typeof createMemoryStorage>;
  readonly sessionStorage?: ReturnType<typeof createMemoryStorage>;
}) {
  const origin = options.origin ?? "http://localhost:5733";
  const endpoints = resolveWebClubHubEndpoints(
    options.hubUrl ?? "https://staging.example.test/club",
    options.isDev ?? true,
    origin,
  )!;
  const localStorage = options.localStorage ?? createMemoryStorage();
  const sessionStorage = options.sessionStorage ?? createMemoryStorage();
  localStorage.setItem(
    WEB_CLUB_SESSION_STORAGE_KEY,
    JSON.stringify({
      hubUrl: endpoints.publicBaseUrl,
      token: options.token ?? "web-token-123",
      expiresAt: options.expiresAt ?? "2026-12-27T00:00:00.000Z",
      user: options.user,
    }),
  );
  const auth = createWebClubAuth({
    endpoints,
    localStorage,
    fetchImpl: options.fetchImpl,
    now: () => options.nowMs ?? Date.parse("2026-11-27T02:00:00.000Z"),
  });
  return { auth, endpoints, localStorage, sessionStorage };
}
