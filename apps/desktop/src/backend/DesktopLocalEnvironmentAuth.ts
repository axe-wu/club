import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { EnvironmentHttpCommonError, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";

// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);
const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);
const { logWarning: logLocalAuthWarning } = DesktopObservability.makeComponentLogger(
  "desktop-local-environment-auth",
);

interface BootstrapCauseSummary {
  readonly summary?: string;
  readonly errorTag?: string;
  readonly httpStatus?: number;
  readonly reason?: string;
}

const readEnvironmentHttpErrorStatus = (error: EnvironmentHttpCommonError): number => {
  switch (error._tag) {
    case "EnvironmentRequestInvalidError":
      return 400;
    case "EnvironmentAuthInvalidError":
      return 401;
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
    case "EnvironmentConnectApprovalPendingError":
      return 403;
    case "EnvironmentResourceNotFoundError":
      return 404;
    case "EnvironmentInternalError":
      return 500;
  }
};

const readSafeNetworkReason = (cause: unknown, depth = 0): string | undefined => {
  if (depth > 5 || typeof cause !== "object" || cause === null) {
    return undefined;
  }
  const record = cause as Readonly<Record<string, unknown>>;
  if (typeof record.code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(record.code)) {
    return record.code;
  }
  if (record.cause !== undefined) {
    const nested = readSafeNetworkReason(record.cause, depth + 1);
    if (nested !== undefined) return nested;
  }
  if (record.reason !== undefined) {
    const nested = readSafeNetworkReason(record.reason, depth + 1);
    if (nested !== undefined) return nested;
  }
  if (typeof record._tag === "string" && record._tag !== "RemoteEnvironmentAuthFetchError") {
    return record._tag;
  }
  return undefined;
};

const summarizeBootstrapCause = (cause: unknown): BootstrapCauseSummary => {
  if (isEnvironmentHttpCommonError(cause)) {
    const httpStatus = readEnvironmentHttpErrorStatus(cause);
    const reason =
      "reason" in cause ? cause.reason : "requiredScope" in cause ? cause.requiredScope : undefined;
    const summary = reason
      ? `HTTP ${httpStatus} ${cause._tag}: ${reason}`
      : `HTTP ${httpStatus} ${cause._tag}`;
    return {
      summary,
      errorTag: cause._tag,
      httpStatus,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  if (typeof cause === "object" && cause !== null) {
    const record = cause as Readonly<Record<string, unknown>>;
    const tag = typeof record._tag === "string" ? record._tag : undefined;
    if (tag === "RemoteEnvironmentAuthUndeclaredStatusError" && typeof record.status === "number") {
      return {
        summary: `HTTP ${record.status} ${tag}`,
        errorTag: tag,
        httpStatus: record.status,
      };
    }
    if (tag === "RemoteEnvironmentAuthTimeoutError" && typeof record.timeoutMs === "number") {
      const reason = `timeout after ${record.timeoutMs}ms`;
      return {
        summary: `${tag}: ${reason}`,
        errorTag: tag,
        reason,
      };
    }
    if (tag === "RemoteEnvironmentAuthFetchError") {
      const reason = readSafeNetworkReason(record.cause);
      return {
        summary: reason ? `${tag}: ${reason}` : tag,
        errorTag: tag,
        ...(reason !== undefined ? { reason } : {}),
      };
    }
    if (tag !== undefined) {
      return {
        summary: tag,
        errorTag: tag,
      };
    }
  }

  if (cause instanceof Error && cause.name.trim().length > 0) {
    return {
      summary: cause.name,
      errorTag: cause.name,
    };
  }

  return {};
};

const isTransientBearerBootstrapError = (error: RemoteEnvironmentRequestError): boolean => {
  switch (error._tag) {
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
    default:
      return false;
  }
};

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<DesktopLocalEnvironmentAuthBackendNotConfiguredError>()(
  "DesktopLocalEnvironmentAuthBackendNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Local backend is not configured.";
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<DesktopLocalEnvironmentAuthSessionBootstrapError>()(
  "DesktopLocalEnvironmentAuthSessionBootstrapError",
  {
    cause: Schema.Defect(),
    lastCause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const { summary } = summarizeBootstrapCause(this.cause);
    const lastSummary =
      this.lastCause !== undefined ? summarizeBootstrapCause(this.lastCause).summary : undefined;
    if (summary && lastSummary && lastSummary !== summary) {
      return `Failed to create the local desktop bearer session (${summary}; last error: ${lastSummary}).`;
    }
    return summary
      ? `Failed to create the local desktop bearer session (${summary}).`
      : "Failed to create the local desktop bearer session.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const tokenRef = yield* Ref.make(Option.none<string>());
  const mutex = yield* Semaphore.make(1);

  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const cached = yield* Ref.get(tokenRef);
        if (Option.isSome(cached)) {
          return cached.value;
        }

        const instances = yield* pool.list;
        const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
        if (primary === undefined || !(yield* primary.waitForReady(Duration.infinity))) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const configOption = yield* primary.currentConfig;
        if (Option.isNone(configOption)) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const config = configOption.value;
        // Secret-authenticated backends accept the current window token; the launch token may be stale.
        const secret = config.bootstrap.desktopBootstrapSecret;
        const credential =
          secret === undefined
            ? config.bootstrap.desktopBootstrapToken
            : yield* currentDesktopBootstrapToken(secret, yield* Clock.currentTimeMillis).pipe(
                Effect.provideService(Mac.Mac, mac),
              );
        if (!credential) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const lastAttemptErrorRef = yield* Ref.make<RemoteEnvironmentRequestError | undefined>(
          undefined,
        );
        const session = yield* bootstrapRemoteBearerSession({
          httpBaseUrl: config.httpBaseUrl.href,
          credential,
          clientMetadata: {
            label: "Club Desktop",
            deviceType: "desktop",
          },
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.tapError((error) => Ref.set(lastAttemptErrorRef, error)),
          Effect.retry({
            while: isTransientBearerBootstrapError,
            schedule: Schedule.spaced(BOOTSTRAP_TRANSIENT_RETRY_INTERVAL),
          }),
          Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
          Effect.catch((cause) =>
            Effect.gen(function* () {
              const lastAttemptError = yield* Ref.get(lastAttemptErrorRef);
              const lastCause =
                lastAttemptError !== undefined && lastAttemptError !== cause
                  ? lastAttemptError
                  : undefined;
              const detail = summarizeBootstrapCause(cause);
              const lastDetail =
                lastCause !== undefined ? summarizeBootstrapCause(lastCause) : undefined;
              yield* logLocalAuthWarning("failed to create local desktop bearer session", {
                httpBaseUrl: config.httpBaseUrl.origin,
                ...(detail.errorTag !== undefined ? { errorTag: detail.errorTag } : {}),
                ...(detail.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
                ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
                ...(detail.summary !== undefined ? { summary: detail.summary } : {}),
                ...(lastDetail?.errorTag !== undefined
                  ? { lastErrorTag: lastDetail.errorTag }
                  : {}),
                ...(lastDetail?.httpStatus !== undefined
                  ? { lastHttpStatus: lastDetail.httpStatus }
                  : {}),
                ...(lastDetail?.reason !== undefined ? { lastReason: lastDetail.reason } : {}),
                ...(lastDetail?.summary !== undefined ? { lastSummary: lastDetail.summary } : {}),
              });
              return yield* new DesktopLocalEnvironmentAuthSessionBootstrapError({
                cause,
                ...(lastCause !== undefined ? { lastCause } : {}),
              });
            }),
          ),
        );
        yield* Ref.set(tokenRef, Option.some(session.access_token));
        return session.access_token;
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken"));

  return DesktopLocalEnvironmentAuth.of({ getBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
