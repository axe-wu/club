function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 兼容 expo-notifications 在 iOS 直连 APNs 时的行为：
 * `UNPushNotificationTrigger` 下 `request.content.data` 仅映射 `userInfo["body"]`，
 * 顶层自定义字段（`deepLink`、`roomId`、`environmentId`、`threadId`、`focusSeq`）位于 `request.trigger.payload`。
 */
function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  const notification = asRecord(asRecord(response)?.notification);
  const request = asRecord(notification?.request);
  if (!request) {
    return null;
  }
  const contentData = asRecord(asRecord(request.content)?.data);
  const triggerPayload = asRecord(asRecord(request.trigger)?.payload);
  if (contentData && triggerPayload) {
    return { ...triggerPayload, ...contentData };
  }
  return contentData ?? triggerPayload;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

function parsePositiveSeq(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function encodeClubRoomDeepLink(roomId: string, focusSeq?: number | null): string | null {
  if (roomId.length === 0) return null;
  try {
    const base = `/club/rooms/${encodeURIComponent(roomId)}`;
    return focusSeq != null ? `${base}?focusSeq=${focusSeq}` : base;
  } catch {
    return null;
  }
}

function normalizeClubRoomDeepLink(value: string): string | null {
  if (value.trim() !== value || value.startsWith("//") || value.includes("#")) {
    return null;
  }

  const queryIndex = value.indexOf("?");
  const pathname = queryIndex === -1 ? value : value.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : value.slice(queryIndex + 1);
  let focusSeq: number | null = null;
  if (queryIndex !== -1) {
    const params = new URLSearchParams(search);
    const keys = [...params.keys()];
    if (keys.length !== 1 || keys[0] !== "focusSeq") {
      return null;
    }
    focusSeq = parsePositiveSeq(params.get("focusSeq"));
    if (focusSeq === null) {
      return null;
    }
  }

  const parts = pathname.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "club" || parts[2] !== "rooms") {
    return null;
  }

  try {
    return encodeClubRoomDeepLink(decodeURIComponent(parts[3] ?? ""), focusSeq);
  } catch {
    return null;
  }
}

export function stripNotificationDeepLinkQuery(deepLink: string): string {
  const queryIndex = deepLink.indexOf("?");
  return queryIndex === -1 ? deepLink : deepLink.slice(0, queryIndex);
}

/**
 * 将已校验的通知深链拼成 React Navigation `linking.getInitialURL` 可识别的带协议完整 URL；
 * 避免直接传 `/club/rooms/...` 导致 `extractPathFromURL` 返回 `undefined` 而丢弃冷启动跳转。
 */
export function notificationDeepLinkToLinkingUrl(deepLink: string, prefix: string): string {
  const base = prefix.endsWith("/") ? prefix : `${prefix}/`;
  const relative = deepLink.startsWith("/") ? deepLink.slice(1) : deepLink;
  return `${base}${relative}`;
}

// React Navigation 生成路径时保留 `:`、`@` 等字符不编码，通知深链用 encodeURIComponent；
// 两边都先解码再按通知的编码方式重编，`club-hub:` 这类线程才能匹配并抑制前台横幅。
export function threadDeepLinkOnScreen(pathname: string): string | null {
  const threadMatch = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (threadMatch?.[1] && threadMatch[2]) {
    try {
      return encodeThreadDeepLink({
        environmentId: decodeURIComponent(threadMatch[1]),
        threadId: decodeURIComponent(threadMatch[2]),
      });
    } catch {
      return null;
    }
  }
  const roomMatch = /^\/club\/rooms\/([^/]+)(?:\/|$)/.exec(pathname);
  if (roomMatch?.[1]) {
    try {
      return encodeClubRoomDeepLink(decodeURIComponent(roomMatch[1]));
    } catch {
      return null;
    }
  }
  return null;
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  const focusSeq =
    parsePositiveSeq(data?.focusSeq) ??
    parsePositiveSeq(data?.messageSeq) ??
    parsePositiveSeq(data?.requestSeq);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedThread = normalizeThreadDeepLink(deepLink);
    if (normalizedThread) {
      return normalizedThread;
    }
    const normalizedRoom = normalizeClubRoomDeepLink(deepLink);
    if (normalizedRoom) {
      if (focusSeq !== null && !normalizedRoom.includes("?")) {
        return `${normalizedRoom}?focusSeq=${focusSeq}`;
      }
      return normalizedRoom;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  const roomId = data?.roomId;
  if (typeof roomId === "string") {
    return encodeClubRoomDeepLink(roomId, focusSeq);
  }
  return null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
}
