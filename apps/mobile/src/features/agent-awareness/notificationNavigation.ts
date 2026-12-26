import * as Notifications from "expo-notifications";

import { setAndroidThreadOnScreen } from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import {
  extractAgentNotificationDeepLink,
  notificationDeepLinkToLinkingUrl,
  routeAgentNotificationResponseOnce,
  stripNotificationDeepLinkQuery,
  threadDeepLinkOnScreen,
} from "./notificationPayload";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

let deepLinkOnScreen: string | null = null;
const handledResponseIds = new Set<string>();

/** Returns the normalized room/thread deep link currently visible in the active screen, if any. */
export function getAgentNotificationDeepLinkOnScreen(): string | null {
  return deepLinkOnScreen;
}

async function dismissDeliveredNotificationsForDeepLink(targetDeepLink: string): Promise<void> {
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    const matchingIds = presented
      .filter((notification) => {
        const threadIdentifier = notification.request.content.threadIdentifier;
        if (
          typeof threadIdentifier === "string" &&
          stripNotificationDeepLinkQuery(threadIdentifier) === targetDeepLink
        ) {
          return true;
        }
        const extracted = extractAgentNotificationDeepLink({ notification });
        return extracted !== null && stripNotificationDeepLinkQuery(extracted) === targetDeepLink;
      })
      .map((notification) => notification.request.identifier)
      .filter((id) => id.length > 0);
    await Promise.allSettled(
      matchingIds.map((identifier) => Notifications.dismissNotificationAsync(identifier)),
    );
  } catch {
    // 清理通知中心已读横幅失败不影响页面浏览。
  }
}

/** Called with the workspace pathname on every root navigation state change. */
export function setAgentNotificationPathname(pathname: string): void {
  const next = threadDeepLinkOnScreen(pathname);
  const changed = next !== deepLinkOnScreen;
  deepLinkOnScreen = next;
  setAndroidThreadOnScreen(deepLinkOnScreen);
  if (changed && deepLinkOnScreen !== null) {
    void dismissDeliveredNotificationsForDeepLink(deepLinkOnScreen);
  }
}

/**
 * 冷启动由通知唤起时优先直接交给 React Navigation 作为 initialURL（带完整协议前缀），
 * 避免先还原上次会话再二次跳转导致闪烁或被覆盖；同时与 `consumePendingAgentNotificationResponse`
 * 共享 `handledResponseIds` 保证每条响应只消费一次。
 */
export async function getInitialAgentNotificationUrl(urlPrefix: string): Promise<string | null> {
  try {
    const response = await Notifications.getLastNotificationResponseAsync();
    if (!response) return null;
    const responseId = response.notification.request.identifier;
    if (responseId && handledResponseIds.has(responseId)) {
      return null;
    }
    const deepLink = extractAgentNotificationDeepLink(response);
    if (responseId) {
      handledResponseIds.add(responseId);
    }
    await Notifications.clearLastNotificationResponseAsync().catch(() => undefined);
    return deepLink ? notificationDeepLinkToLinkingUrl(deepLink, urlPrefix) : null;
  } catch {
    return null;
  }
}

/**
 * 在根导航容器 `onReady` 后兜底消费尚未被 `getInitialURL` 消费的通知点击（如热重载或异常竞态）。
 */
export function consumePendingAgentNotificationResponse(navigate: (href: string) => void): void {
  void consumeLastAgentNotificationResponse({
    getLastResponse: () => Notifications.getLastNotificationResponseAsync(),
    clearLastResponse: () => Notifications.clearLastNotificationResponseAsync(),
    handleResponse: (response) => {
      routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    },
  });
}

/**
 * App-lifetime notification routing: foreground presentation suppresses the
 * thread already on screen, and taps open the notification's deep link through `navigate`.
 * Cold-start taps are consumed by `getInitialAgentNotificationUrl` first, with
 * `consumePendingAgentNotificationResponse` running in `onReady` as a fallback.
 */
export function installAgentNotificationNavigation(navigate: (href: string) => void): () => void {
  Notifications.setNotificationHandler({
    handleNotification: (notification) =>
      Promise.resolve(foregroundNotificationBehavior(notification, deepLinkOnScreen)),
  });

  const handleResponse = (response: Notifications.NotificationResponse): void => {
    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
  };
  const subscription = Notifications.addNotificationResponseReceivedListener(handleResponse);

  return () => {
    subscription.remove();
    Notifications.setNotificationHandler(null);
  };
}
