import {
  DEFAULT_CLUB_PUSH_PREFERENCES,
  rollbackClubPushPreferences,
  settleClubPushPreferences,
} from "@t3tools/client-runtime/club-push-preferences";
import type { HubPushPreferences, HubPushPreferencesPatch } from "@t3tools/contracts";
import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { localizeClubHubErrorMessage } from "@t3tools/client-runtime/club-hub-error-copy";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { AppState, Linking, Platform } from "react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { appendClubDiagnosticLog } from "./clubDiagnosticsLog";
import { isClubMobileApp } from "./clubMode";
import {
  configuredClubHubUrl,
  ensureClubSessionLoaded,
  getCurrentClubSession,
  subscribeClubAccountClear,
  subscribeClubSession,
  type ClubAccountSession,
} from "./clubAccountAuth";

const PUSH_DEVICE_ID_KEY = "club.push.device-id.v1";
const APNS_HEX_TOKEN_PATTERN = /^[0-9a-fA-F]{64,256}$/;

export const CLUB_ANDROID_CHANNEL_MESSAGES = "club-messages";
export const CLUB_ANDROID_CHANNEL_APPROVALS = "club-approvals";
export const CLUB_ANDROID_CHANNEL_COMPLETIONS = "club-completions";

function isSupportedNotificationPlatform(): boolean {
  return Platform.OS === "ios" || Platform.OS === "android";
}

function resolveClubAndroidPackageName(): string {
  const nativeApp =
    Platform.OS === "android"
      ? requireOptionalNativeModule<{ readonly applicationId?: string | null }>("ExpoApplication")
      : null;
  const runtimeId = nativeApp?.applicationId?.trim();
  if (runtimeId) return runtimeId;
  const configured = Constants.expoConfig?.android?.package?.trim();
  return configured || "dev.club.android";
}

/**
 * Ensures high-importance Android notification channels exist before requesting Android 13+
 * `POST_NOTIFICATIONS` permission or posting local/online alerts.
 */
export async function ensureClubAndroidNotificationChannels(): Promise<void> {
  if (
    Platform.OS !== "android" ||
    typeof Notifications.setNotificationChannelAsync !== "function"
  ) {
    return;
  }
  const importance = Notifications.AndroidImportance?.HIGH ?? 4;
  const channels = [
    {
      id: CLUB_ANDROID_CHANNEL_MESSAGES,
      name: m(msg("Direct messages and @mentions")),
      description: m(msg("Alerts for direct messages and @mentions in group chats or tasks")),
    },
    {
      id: CLUB_ANDROID_CHANNEL_APPROVALS,
      name: m(msg("Pending confirmations")),
      description: m(msg("Alerts when an agent or collaboration request awaits your confirmation")),
    },
    {
      id: CLUB_ANDROID_CHANNEL_COMPLETIONS,
      name: m(msg("Task completions")),
      description: m(msg("Alerts when a task finishes, fails, or stops")),
    },
  ] as const;

  await Promise.allSettled(
    channels.map((channel) =>
      Notifications.setNotificationChannelAsync(channel.id, {
        name: channel.name,
        description: channel.description,
        importance,
        vibrationPattern: [0, 200, 120, 200],
        enableVibrate: true,
        showBadge: true,
      }),
    ),
  );
}

/**
 * Deep-links directly to Club's system notification settings on iOS (`app-settings:`)
 * and Android (`ACTION_APP_NOTIFICATION_SETTINGS`, falling back to App Info).
 */
export async function openClubNotificationSettings(): Promise<void> {
  if (Platform.OS === "android") {
    try {
      if (typeof Linking.sendIntent === "function") {
        await Linking.sendIntent("android.settings.APP_NOTIFICATION_SETTINGS", [
          {
            key: "android.provider.extra.APP_PACKAGE",
            value: resolveClubAndroidPackageName(),
          },
        ]);
        return;
      }
    } catch {
      // Fall back to standard app settings below when OEM ROM blocks the notification intent.
    }
  }
  await Linking.openSettings();
}

interface ClubPushNativeControls {
  syncClubPushAppGroupState?: (
    appGroupId: string,
    badgeCount: number | null,
    hubBaseUrl: string | null,
  ) => void;
}

const nativePushControls =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<ClubPushNativeControls>("T3NativeControls")
    : null;

function resolveClubIosAppGroupId(): string {
  return `group.${resolveClubIosBundleId()}`;
}

function syncClubPushAppGroupState(input: {
  readonly badgeCount?: number;
  readonly hubBaseUrl?: string | null;
}): void {
  if (Platform.OS !== "ios" || !isClubMobileApp()) return;
  try {
    nativePushControls?.syncClubPushAppGroupState?.(
      resolveClubIosAppGroupId(),
      input.badgeCount ?? null,
      input.hubBaseUrl ?? null,
    );
  } catch {
    // 旧原生壳不含该导出时静默跳过。
  }
}

export type ClubPushPermissionState =
  | "checking"
  | "granted"
  | "denied"
  | "undetermined"
  | "unsupported";

export type ClubPushRegistrationState =
  | "idle"
  | "registering"
  | "registered"
  | "online-ready"
  | "signed-out"
  | "permission-required"
  | "token-unavailable"
  | "error";

export type ClubPushPreferences = HubPushPreferences;

export interface ClubPushNotificationSnapshot {
  readonly permission: ClubPushPermissionState;
  readonly canAskAgain: boolean;
  readonly registration: ClubPushRegistrationState;
  readonly apnsConfigured: boolean | null;
  readonly apsEnvironment: "development" | "production";
  /** Account-wide switches owned by the Hub and shared with desktop. */
  readonly preferences: ClubPushPreferences;
  /** Whether `preferences` came from the Hub for the current account. */
  readonly preferencesLoaded: boolean;
  readonly lastError: string | null;
}

export function clubPushRegistrationLabel(
  state: ClubPushNotificationSnapshot,
  resolve: MessageResolver = m,
): string {
  switch (state.registration) {
    case "registered":
      if (state.apnsConfigured === false) {
        return resolve(
          msg("Device registered; waiting for the server to configure {service}", {
            service: "APNs",
          }),
        );
      }
      return state.apsEnvironment === "development"
        ? resolve(msg("Connected (development channel)"))
        : resolve(msg("Connected"));
    case "online-ready":
      return resolve(msg("Online notifications active"));
    case "registering":
      return resolve(msg("Syncing…"));
    case "signed-out":
      return resolve(msg("Requires {provider} sign-in", { provider: "Club" }));
    case "permission-required":
      return resolve(msg("System permission not granted"));
    case "token-unavailable":
      return resolve(msg("{service} push works only on a real device", { service: "APNs" }));
    case "error":
      return resolve(msg("Registration failed"));
    default:
      if (state.permission === "unsupported") {
        return resolve(msg("Not supported"));
      }
      return resolve(msg("Checking…", { $context: "push channel status" }));
  }
}

export function resolveClubApsEnvironment(): "development" | "production" {
  const extra = Constants.expoConfig?.extra as { readonly appVariant?: unknown } | undefined;
  if (extra?.appVariant === "development") return "development";
  if (typeof __DEV__ === "boolean" && __DEV__) return "development";
  return "production";
}

export function resolveClubIosBundleId(): string {
  const configured = Constants.expoConfig?.ios?.bundleIdentifier?.trim();
  return configured && /^[A-Za-z0-9.-]{1,128}$/.test(configured) ? configured : "dev.club.ios";
}

export function normalizeApnsDeviceToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^<|>$/g, "").replace(/\s+/g, "");
  return APNS_HEX_TOKEN_PATTERN.test(trimmed) ? trimmed : null;
}

function generatePushDeviceId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `ios_${hex}`;
  }
  const fallback = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  return `ios_${fallback}`.slice(0, 64);
}

let snapshot: ClubPushNotificationSnapshot = {
  permission: isSupportedNotificationPlatform() ? "checking" : "unsupported",
  canAskAgain: true,
  registration: "idle",
  apnsConfigured: null,
  apsEnvironment: resolveClubApsEnvironment(),
  preferences: DEFAULT_CLUB_PUSH_PREFERENCES,
  preferencesLoaded: false,
  lastError: null,
};

const listeners = new Set<() => void>();
let installed = false;
let cachedDeviceId: string | null = null;
let cachedApnsToken: string | null = null;
let lastRegisteredKey: string | null = null;
let lastSyncedBadge: number | null = null;
let lastRequestedBadge: number | null = null;
// 每次修改开关都递增，避免更早发出的读取覆盖刚切换的值。
let preferencesGeneration = 0;
let pushQueueTail: Promise<void> | null = null;
let authGeneration = 0;
let trackedSession: ClubAccountSession | null = null;

interface PushSyncRequest {
  force: boolean;
  overrideToken?: string;
}

interface ActivePushSync {
  readonly promise: Promise<void>;
  readonly generation: number;
  readonly force: boolean;
  readonly overrideToken?: string;
}

interface PendingPushSync {
  readonly promise: Promise<void>;
  readonly request: PushSyncRequest;
}

let activePushSync: ActivePushSync | null = null;
let pendingPushSync: PendingPushSync | null = null;

function isSameAuthSession(
  left: ClubAccountSession | null,
  right: ClubAccountSession | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.hubUrl === right.hubUrl && left.token === right.token && left.user.id === right.user.id
  );
}

function isRegistrationSessionCurrent(session: ClubAccountSession, generation: number): boolean {
  return generation === authGeneration && isSameAuthSession(getCurrentClubSession(), session);
}

function enqueuePushWork(work: () => Promise<void>): Promise<void> {
  const next = (pushQueueTail ?? Promise.resolve()).then(work);
  const tracked = next.finally(() => {
    if (pushQueueTail === tracked) {
      pushQueueTail = null;
    }
  });
  pushQueueTail = tracked;
  return tracked;
}

function emit(next: Partial<ClubPushNotificationSnapshot>) {
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getClubPushNotificationSnapshot(): ClubPushNotificationSnapshot {
  return snapshot;
}

export function useClubPushNotificationState(): ClubPushNotificationSnapshot {
  return useSyncExternalStore(
    subscribe,
    getClubPushNotificationSnapshot,
    getClubPushNotificationSnapshot,
  );
}

async function ensureDeviceId(): Promise<string> {
  if (cachedDeviceId) return cachedDeviceId;
  const stored = await SecureStore.getItemAsync(PUSH_DEVICE_ID_KEY).catch(() => null);
  if (stored && /^[A-Za-z0-9_-]{8,128}$/.test(stored)) {
    cachedDeviceId = stored;
    return stored;
  }
  const created = generatePushDeviceId();
  cachedDeviceId = created;
  await SecureStore.setItemAsync(PUSH_DEVICE_ID_KEY, created).catch(() => undefined);
  return created;
}

async function fetchHubPushPreferences(session: ClubAccountSession, generation: number) {
  const started = preferencesGeneration;
  try {
    const response = await fetch(`${session.hubUrl}/api/hub/push/preferences`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (!response.ok) return;
    const payload = (await response.json()) as {
      readonly preferences?: Partial<ClubPushPreferences>;
    };
    if (
      started !== preferencesGeneration ||
      !isRegistrationSessionCurrent(session, generation) ||
      !payload.preferences
    ) {
      return;
    }
    emit({
      preferences: {
        notifyOnApproval: payload.preferences.notifyOnApproval !== false,
        notifyOnCompletion: payload.preferences.notifyOnCompletion !== false,
        notifyOnMention: payload.preferences.notifyOnMention !== false,
      },
      preferencesLoaded: true,
    });
  } catch {
    // 读取失败时保留当前显示，下次回到前台再同步。
  }
}

async function fetchHubPushStatus(session: ClubAccountSession): Promise<boolean | null> {
  try {
    const response = await fetch(`${session.hubUrl}/api/hub/push/status`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { readonly apnsConfigured?: unknown };
    return typeof payload.apnsConfigured === "boolean" ? payload.apnsConfigured : null;
  } catch {
    return null;
  }
}

async function registerTokenWithHub(input: {
  readonly session: ClubAccountSession;
  readonly deviceId: string;
  readonly pushToken: string;
}): Promise<{ readonly apnsConfigured: boolean | null }> {
  const response = await fetch(`${input.session.hubUrl}/api/hub/push/devices`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.session.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      deviceId: input.deviceId,
      platform: "ios",
      pushToken: input.pushToken,
      bundleId: resolveClubIosBundleId(),
      apsEnvironment: resolveClubApsEnvironment(),
    }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { readonly message?: string } | null;
    throw new Error(
      body?.message
        ? localizeClubHubErrorMessage(body.message, m)
        : m(
            msg("Couldn't register this device for notifications (HTTP {status})", {
              status: String(response.status),
            }),
          ),
    );
  }
  const payload = (await response.json().catch(() => null)) as {
    readonly apnsConfigured?: unknown;
  } | null;
  return {
    apnsConfigured: typeof payload?.apnsConfigured === "boolean" ? payload.apnsConfigured : null,
  };
}

async function unregisterDeviceFromHub(
  session: ClubAccountSession | null,
  deviceId: string | null,
): Promise<void> {
  if (!session || !deviceId) return;
  try {
    await fetch(`${session.hubUrl}/api/hub/push/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.token}` },
    });
  } catch {
    // 注销失败不阻塞退出流程，新账号注册同一 token 时服务端会自动解绑旧归属。
  }
}

async function readPermission(): Promise<{
  readonly state: ClubPushPermissionState;
  readonly canAskAgain: boolean;
}> {
  if (!isSupportedNotificationPlatform()) {
    return { state: "unsupported", canAskAgain: false };
  }
  try {
    const settings = await Notifications.getPermissionsAsync();
    if (settings.granted) return { state: "granted", canAskAgain: settings.canAskAgain };
    if (settings.status === "denied") {
      return { state: "denied", canAskAgain: settings.canAskAgain };
    }
    return { state: "undetermined", canAskAgain: settings.canAskAgain };
  } catch {
    return { state: "denied", canAskAgain: false };
  }
}

async function readNativeApnsToken(overrideToken?: string): Promise<string | null> {
  if (overrideToken !== undefined) {
    const normalized = normalizeApnsDeviceToken(overrideToken);
    if (normalized) cachedApnsToken = normalized;
    return normalized;
  }
  try {
    const token = await Notifications.getDevicePushTokenAsync();
    if (token.type !== "ios") return null;
    const normalized = normalizeApnsDeviceToken(token.data);
    if (normalized) cachedApnsToken = normalized;
    return normalized;
  } catch (error) {
    appendClubDiagnosticLog(
      "warn",
      `[club-push] 获取 iOS APNs 设备令牌失败: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

async function runSync(options?: {
  readonly force?: boolean;
  readonly overrideToken?: string;
}): Promise<void> {
  if (!isSupportedNotificationPlatform() || !isClubMobileApp() || !configuredClubHubUrl()) return;

  const generation = authGeneration;
  const permission = await readPermission();
  if (generation !== authGeneration) return;
  emit({ permission: permission.state, canAskAgain: permission.canAskAgain });

  const session = getCurrentClubSession() ?? (await ensureClubSessionLoaded());
  if (generation !== authGeneration) return;
  if (!session) {
    lastRegisteredKey = null;
    emit({
      registration: "signed-out",
      apnsConfigured: null,
      preferences: DEFAULT_CLUB_PUSH_PREFERENCES,
      preferencesLoaded: false,
      lastError: null,
    });
    return;
  }
  if (Platform.OS === "ios") {
    syncClubPushAppGroupState({ hubBaseUrl: session.hubUrl });
  }
  void fetchHubPushPreferences(session, generation);

  if (permission.state !== "granted") {
    const apnsConfigured = Platform.OS === "ios" ? await fetchHubPushStatus(session) : null;
    if (!isRegistrationSessionCurrent(session, generation)) return;
    lastRegisteredKey = null;
    emit({ registration: "permission-required", apnsConfigured, lastError: null });
    return;
  }

  if (Platform.OS === "android") {
    await ensureClubAndroidNotificationChannels();
    if (!isRegistrationSessionCurrent(session, generation)) return;
    lastRegisteredKey = null;
    emit({
      registration: "online-ready",
      apnsConfigured: null,
      lastError: null,
    });
    return;
  }

  // 已注册且非强制刷新时复用缓存 APNs token，避免每次回前台调用 getDevicePushTokenAsync 再次触发系统回传。
  const pushToken =
    !options?.force &&
    options?.overrideToken === undefined &&
    cachedApnsToken !== null &&
    lastRegisteredKey !== null &&
    snapshot.registration === "registered"
      ? cachedApnsToken
      : await readNativeApnsToken(options?.overrideToken);
  if (!isRegistrationSessionCurrent(session, generation)) return;
  if (!pushToken) {
    const apnsConfigured = await fetchHubPushStatus(session);
    if (!isRegistrationSessionCurrent(session, generation)) return;
    lastRegisteredKey = null;
    cachedApnsToken = null;
    emit({
      registration: "token-unavailable",
      apnsConfigured,
      lastError: null,
    });
    return;
  }

  const deviceId = await ensureDeviceId();
  if (!isRegistrationSessionCurrent(session, generation)) return;
  const registrationKey = [
    session.hubUrl,
    session.user.id,
    deviceId,
    pushToken,
    resolveClubIosBundleId(),
    resolveClubApsEnvironment(),
  ].join("|");

  if (
    !options?.force &&
    registrationKey === lastRegisteredKey &&
    snapshot.registration === "registered"
  ) {
    return;
  }

  emit({ registration: "registering", lastError: null });
  try {
    const result = await registerTokenWithHub({
      session,
      deviceId,
      pushToken,
    });
    if (!isRegistrationSessionCurrent(session, generation)) return;
    lastRegisteredKey = registrationKey;
    emit({
      registration: "registered",
      apnsConfigured: result.apnsConfigured,
      lastError: null,
    });
    appendClubDiagnosticLog(
      "info",
      `[club-push] 已向 Club Hub 注册 iOS 推送设备 (env=${resolveClubApsEnvironment()}, apnsConfigured=${String(result.apnsConfigured)})`,
    );
  } catch (error) {
    if (!isRegistrationSessionCurrent(session, generation)) return;
    const message =
      error instanceof Error
        ? error.message
        : m(msg("Couldn't register this device for notifications"));
    emit({ registration: "error", lastError: message });
    appendClubDiagnosticLog("error", `[club-push] 向 Club Hub 注册 iOS 推送设备失败: ${message}`);
  }
}

export function refreshClubPushRegistration(options?: {
  readonly force?: boolean;
  readonly overrideToken?: string;
}): Promise<void> {
  const force = Boolean(options?.force);
  const overrideToken = options?.overrideToken;

  if (pendingPushSync) {
    pendingPushSync.request.force = pendingPushSync.request.force || force;
    if (overrideToken !== undefined) {
      pendingPushSync.request.overrideToken = overrideToken;
    }
    return pendingPushSync.promise;
  }

  if (
    activePushSync &&
    activePushSync.generation === authGeneration &&
    (!force || activePushSync.force) &&
    (overrideToken === undefined ||
      overrideToken === activePushSync.overrideToken ||
      overrideToken === cachedApnsToken)
  ) {
    return activePushSync.promise;
  }

  const request: PushSyncRequest = {
    force,
    ...(overrideToken !== undefined ? { overrideToken } : {}),
  };
  let entry!: PendingPushSync;
  const promise = enqueuePushWork(async () => {
    if (pendingPushSync === entry) {
      pendingPushSync = null;
    }
    const active: ActivePushSync = {
      promise,
      generation: authGeneration,
      force: request.force,
      ...(request.overrideToken !== undefined ? { overrideToken: request.overrideToken } : {}),
    };
    activePushSync = active;
    try {
      await runSync(request);
    } finally {
      if (activePushSync === active) {
        activePushSync = null;
      }
    }
  });
  entry = { promise, request };
  pendingPushSync = entry;
  return promise;
}

export function unregisterClubPushSession(session: ClubAccountSession | null): Promise<void> {
  authGeneration += 1;
  lastRegisteredKey = null;
  cachedApnsToken = null;
  pendingPushSync = null;
  if (session && isSameAuthSession(trackedSession, session)) {
    trackedSession = null;
  }
  return enqueuePushWork(async () => {
    if (!session || Platform.OS !== "ios") return;
    const deviceId = await ensureDeviceId();
    await unregisterDeviceFromHub(session, deviceId);
  });
}

export async function enableClubPushNotifications(): Promise<{
  readonly granted: boolean;
  readonly canAskAgain: boolean;
}> {
  if (!isSupportedNotificationPlatform()) return { granted: false, canAskAgain: false };
  try {
    if (Platform.OS === "android") {
      // Android 13+ requires at least one notification channel so the runtime permission prompt appears reliably.
      await ensureClubAndroidNotificationChannels();
    }
    const result = await Notifications.requestPermissionsAsync(
      Platform.OS === "ios"
        ? {
            ios: {
              allowAlert: true,
              allowBadge: true,
              allowSound: true,
            },
          }
        : undefined,
    );
    emit({
      permission: result.granted
        ? "granted"
        : result.status === "denied"
          ? "denied"
          : "undetermined",
      canAskAgain: result.canAskAgain,
    });
    if (result.granted) {
      await refreshClubPushRegistration({ force: true });
    }
    return { granted: result.granted, canAskAgain: result.canAskAgain };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : m(msg("Can't request notification permission"));
    emit({ lastError: message });
    return { granted: false, canAskAgain: false };
  }
}

/** Saves account-wide switches to the Hub: shown at once, rolled back if the Hub refuses. */
export async function updateClubPushPreferences(patch: HubPushPreferencesPatch): Promise<void> {
  const session = getCurrentClubSession();
  if (!session) {
    emit({ lastError: m(msg("Sign in to Club first")) });
    return;
  }
  const generation = authGeneration;
  const previous = snapshot.preferences;
  preferencesGeneration += 1;
  emit({ preferences: { ...previous, ...patch }, lastError: null });
  try {
    const response = await fetch(`${session.hubUrl}/api/hub/push/preferences`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(patch),
    });
    if (!response.ok) {
      throw new Error(
        m(
          msg("Couldn't save notification settings (HTTP {status})", {
            status: String(response.status),
          }),
        ),
      );
    }
    const payload = (await response.json()) as { readonly preferences: ClubPushPreferences };
    if (!isRegistrationSessionCurrent(session, generation)) return;
    emit({
      preferences: settleClubPushPreferences(snapshot.preferences, patch, payload.preferences),
      preferencesLoaded: true,
    });
  } catch (error) {
    if (!isRegistrationSessionCurrent(session, generation)) return;
    emit({
      preferences: rollbackClubPushPreferences(snapshot.preferences, patch, previous),
      lastError:
        error instanceof Error ? error.message : m(msg("Couldn't save notification settings")),
    });
  }
}

export function syncClubAppIconBadge(count: number): void {
  if (Platform.OS !== "ios" || !isClubMobileApp()) return;
  const normalized = Math.max(0, Math.floor(count));
  lastRequestedBadge = normalized;
  if (lastSyncedBadge === normalized) return;
  lastSyncedBadge = normalized;
  syncClubPushAppGroupState({ badgeCount: normalized });
  void Notifications.setBadgeCountAsync(normalized).catch(() => {
    lastSyncedBadge = null;
  });
}

export function installClubPushNotifications(): () => void {
  if (installed || !isSupportedNotificationPlatform() || !isClubMobileApp()) {
    return () => {};
  }
  installed = true;

  trackedSession = getCurrentClubSession();

  void refreshClubPushRegistration();

  const unsubSession = subscribeClubSession((session) => {
    if (isSameAuthSession(trackedSession, session)) {
      return;
    }
    if (
      trackedSession &&
      (!session ||
        session.user.id !== trackedSession.user.id ||
        session.hubUrl !== trackedSession.hubUrl)
    ) {
      const prior = trackedSession;
      trackedSession = session;
      void unregisterClubPushSession(prior);
    } else {
      trackedSession = session;
      authGeneration += 1;
      lastRegisteredKey = null;
    }
    void refreshClubPushRegistration();
  });

  const unsubClear = subscribeClubAccountClear(async () => {
    const prior = trackedSession;
    trackedSession = null;
    await unregisterClubPushSession(prior);
    emit({ registration: "signed-out", apnsConfigured: null, lastError: null });
    return true;
  });

  const tokenSub =
    Platform.OS === "ios"
      ? Notifications.addPushTokenListener((event) => {
          if (event.type !== "ios") return;
          const token = normalizeApnsDeviceToken(event.data);
          if (!token) return;
          if (
            token === cachedApnsToken &&
            lastRegisteredKey !== null &&
            snapshot.registration === "registered"
          ) {
            return;
          }
          void refreshClubPushRegistration({ overrideToken: token });
        })
      : null;

  const appStateSub = AppState.addEventListener("change", (state) => {
    if (state === "active") {
      if (Platform.OS === "ios") {
        // 后台推送期间 NSE 可能已自增系统与 App Group 角标，回到前台时强制按当前口径对齐。
        lastSyncedBadge = null;
        if (lastRequestedBadge !== null) {
          syncClubAppIconBadge(lastRequestedBadge);
        }
      }
      void refreshClubPushRegistration();
    }
  });

  return () => {
    installed = false;
    trackedSession = null;
    lastRegisteredKey = null;
    cachedApnsToken = null;
    pendingPushSync = null;
    unsubSession();
    unsubClear();
    tokenSub?.remove();
    appStateSub.remove();
  };
}
