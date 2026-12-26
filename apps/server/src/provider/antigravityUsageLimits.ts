import type {
  AntigravitySettings,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import {
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityCliUsageReport,
} from "./antigravityAuthSupport.ts";

export function antigravityUserAgent(platform: NodeJS.Platform, architecture: NodeJS.Architecture) {
  return `antigravity/hub/2.24.0 (aidev_client; os_type=${platform}; arch=${architecture}; cl=963137146)`;
}

const DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const PROD_ENDPOINT = "https://cloudcode-pa.googleapis.com";
// The ACP runtime meters consumer tiers on the daily host and GCP-terms tiers on prod.
// The sign-in method stands in for the tier.
const ENDPOINTS = {
  "oauth-personal": [DAILY_ENDPOINT, PROD_ENDPOINT],
  "oauth-business": [PROD_ENDPOINT, DAILY_ENDPOINT],
};
const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
const TokenFile = Schema.Struct({
  client_id: Schema.NonEmptyString,
  client_secret: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  project_id: Schema.optional(Schema.String),
});
// The 1.5.x CLI writes antigravity-oauth-token inside the instance profile when file token
// storage is forced. It stores no OAuth client secret, so T3 cannot refresh it directly.
const CliToken = Schema.Struct({
  token: Schema.Struct({
    access_token: Schema.NonEmptyString,
    refresh_token: Schema.optional(Schema.String),
    expiry: Schema.optional(Schema.String),
  }),
  id_token_email: Schema.optional(Schema.String),
});
export const ANTIGRAVITY_ACCOUNT_BINDING_FILE = ".t3-account-binding.json";
const AccountBinding = Schema.Struct({
  fingerprint: Schema.optional(Schema.NonEmptyString),
  email: Schema.optional(Schema.String),
  authMethod: Schema.Literals(["oauth-personal", "oauth-business"]),
});
const CORRUPTED_BINDING_DETAIL =
  "This Antigravity instance's account binding file is unreadable or corrupted. Sign in again.";
const TokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Number.check(Schema.isGreaterThan(0)),
});
const UserInfo = Schema.Struct({
  id: Schema.NonEmptyString,
  email: Schema.optional(Schema.String),
});
const Quota = Schema.Struct({
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
});
const Bucket = Schema.Struct({
  ...Quota.fields,
  bucketId: Schema.NonEmptyString,
  window: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});
const Summary = Schema.Struct({
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        displayName: Schema.optional(Schema.String),
        buckets: Schema.optional(Schema.Array(Bucket)),
      }),
    ),
  ),
  buckets: Schema.optional(Schema.Array(Bucket)),
});
const CliQuotaReport = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.Array(
            Schema.Struct({
              id: Schema.NonEmptyString,
              name: Schema.optional(Schema.String),
              window: Schema.optional(Schema.String),
              description: Schema.optional(Schema.String),
              remaining_fraction: Schema.optional(Schema.Number),
              reset_time: Schema.optional(Schema.String),
              disabled: Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      ),
    }),
  }),
});
const Models = Schema.Struct({
  models: Schema.Record(
    Schema.String,
    Schema.Struct({
      modelProvider: Schema.optional(Schema.String),
      quotaInfo: Schema.optional(Quota),
      weeklyQuotaInfo: Schema.optional(Quota),
    }),
  ),
});

const decodeTokenFile = Schema.decodeEffect(Schema.fromJsonString(TokenFile));
const decodeCliToken = Schema.decodeEffect(Schema.fromJsonString(CliToken));
const decodeAccountBinding = Schema.decodeEffect(Schema.fromJsonString(AccountBinding));
const encodeAccountBinding = Schema.encodeSync(Schema.fromJsonString(AccountBinding));
const decodeTokenResponse = Schema.decodeUnknownEffect(TokenResponse);
const decodeUserInfo = Schema.decodeUnknownEffect(UserInfo);
const decodeSummary = Schema.decodeUnknownEffect(Summary);
const decodeCliQuotaReport = Schema.decodeEffect(Schema.fromJsonString(CliQuotaReport));
const decodeModels = Schema.decodeUnknownEffect(Models);

function iso(value: string | undefined): string | undefined {
  const parsed = value ? DateTime.make(value) : Option.none();
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function quotaWindow(
  id: string,
  label: string,
  quota: typeof Quota.Type,
  kind: ServerProviderUsageWindow["kind"] = "other",
  windowDurationMins?: number,
): ServerProviderUsageWindow | undefined {
  if (quota.remainingFraction === undefined || !Number.isFinite(quota.remainingFraction)) {
    return undefined;
  }
  const resetsAt = iso(quota.resetTime);
  return {
    id,
    label,
    kind,
    usedPercent: (1 - Math.max(0, Math.min(1, quota.remainingFraction))) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

function summaryResetTime(
  bucket: typeof Bucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  // Untouched summary buckets report a rolling full-window reset.
  const untouched =
    bucket.remainingFraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(Date.parse(bucket.resetTime ?? "") - requestedAt - windowDurationMins * 60_000) <=
      60_000;
  return untouched ? undefined : bucket.resetTime;
}

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(text),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

export class AntigravityAccountVerificationError extends Schema.TaggedError<AntigravityAccountVerificationError>()(
  "AntigravityAccountVerificationError",
  {
    reason: Schema.Literals(["missing", "mismatch", "unverified"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface AntigravityAccountIdentity {
  readonly fingerprint: string;
  readonly email?: string | undefined;
}

function normalizeEmail(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

function emailsMismatch(expected: string | undefined, actual: string | undefined): boolean {
  const left = normalizeEmail(expected);
  const right = normalizeEmail(actual);
  return left !== undefined && right !== undefined && left !== right;
}

function accountMismatchDetail(
  expectedEmail: string | undefined,
  actualEmail: string | undefined,
): string {
  const expected = expectedEmail?.trim();
  const actual = actualEmail?.trim();
  return expected && actual
    ? `This Antigravity instance is bound to ${expected}, but its stored credential belongs to ${actual}. Sign in again to switch accounts.`
    : "This Antigravity instance's stored credential belongs to a different Google account than the one bound to it. Sign in again to switch accounts.";
}

/** Keys an account by its Google ID, which matches across machines and hubs; refresh tokens do not. */
const antigravityAccountInfo = (userInfo: unknown) =>
  decodeUserInfo(userInfo).pipe(
    Effect.flatMap((info) =>
      sha256(`google-account\0${info.id}`).pipe(
        Effect.map((fingerprint): AntigravityAccountIdentity => {
          const email = info.email?.trim() || undefined;
          return email ? { fingerprint, email } : { fingerprint };
        }),
      ),
    ),
  );

export const antigravityAccountFingerprint = (userInfo: unknown) =>
  antigravityAccountInfo(userInfo).pipe(Effect.map((info) => info.fingerprint));

/** Windows from a `retrieveUserQuotaSummary` answer requested at `requestedAt`. */
export const antigravitySummaryWindows = (response: unknown, requestedAt: number) =>
  decodeSummary(response).pipe(Effect.map((summary) => summaryWindows(summary, requestedAt)));

const cliQuotaWindows = (response: string, requestedAt: number) =>
  decodeCliQuotaReport(response).pipe(
    Effect.map(({ command: { data } }) =>
      summaryWindows(
        {
          groups: data.groups.map((group) => ({
            displayName: group.name,
            buckets: group.buckets.map((bucket) => ({
              bucketId: bucket.id,
              displayName: bucket.name,
              window: bucket.window,
              description: bucket.description,
              remainingFraction: bucket.remaining_fraction,
              resetTime: Date.parse(bucket.reset_time ?? "") > 0 ? bucket.reset_time : undefined,
              disabled: bucket.disabled,
            })),
          })),
        },
        requestedAt,
      ),
    ),
  );

function summaryWindows(summary: typeof Summary.Type, requestedAt: number) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = summary.groups?.some((group) => group.buckets?.length)
    ? summary.groups
    : [{ buckets: summary.buckets }];
  for (const group of groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      // Argon and Carbon are metered separately from the default Gemini buckets.
      const family = bucket.bucketId.startsWith("gemini-argon-")
        ? group.displayName?.trim() || "Gemini Argon"
        : bucket.bucketId.startsWith("gemini-carbon-")
          ? group.displayName?.trim() || "Gemini Carbon"
          : bucket.bucketId.startsWith("gemini-")
            ? "Gemini"
            : bucket.bucketId.startsWith("3p-")
              ? "Claude & GPT (shared)"
              : group.displayName?.trim() || bucket.bucketId;
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
      const window = quotaWindow(
        bucket.bucketId,
        `${family} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.displayName?.trim() || "Quota"}`,
        { ...bucket, resetTime: summaryResetTime(bucket, windowDurationMins, requestedAt) },
        weekly ? "weekly" : session ? "session" : "other",
        windowDurationMins,
      );
      if (window) windows.set(window.id, window);
    }
  }
  return [...windows.values()];
}

/** Older accounts expose model quotas without a window length. Do not invent a reset cadence. */
function modelWindows(models: typeof Models.Type) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const [modelId, model] of Object.entries(models.models)) {
    const family =
      model.modelProvider === "MODEL_PROVIDER_GOOGLE" || modelId.startsWith("gemini-")
        ? "Gemini"
        : model.modelProvider === "MODEL_PROVIDER_ANTHROPIC" || modelId.startsWith("claude-")
          ? "Claude"
          : model.modelProvider === "MODEL_PROVIDER_OPENAI" || modelId.startsWith("gpt-")
            ? "GPT"
            : undefined;
    if (!family) continue;
    for (const [suffix, quota] of [
      ["quota", model.quotaInfo],
      ["weekly", model.weeklyQuotaInfo],
    ] as const) {
      if (!quota) continue;
      const window = quotaWindow(
        `${family.toLowerCase()}-${suffix}`,
        `${family} · ${suffix === "weekly" ? "Weekly" : "Reported quota"}`,
        quota,
        suffix === "weekly" ? "weekly" : "other",
        suffix === "weekly" ? 7 * 24 * 60 : undefined,
      );
      if (!window) continue;
      const previous = windows.get(window.id);
      if (!previous || window.usedPercent > previous.usedPercent) windows.set(window.id, window);
    }
  }
  return [...windows.values()];
}

export interface AntigravityUsageProbeResult {
  readonly limits: ServerProviderUsageLimits;
  readonly authenticated: boolean;
  readonly email?: string | undefined;
  readonly credentialMissing?: boolean | undefined;
  readonly accountMismatch?: boolean | undefined;
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly readCliUsage?: (
    profileToken: string,
  ) => Effect.Effect<AntigravityCliUsageReport | undefined>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const crypto = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
  const tokenPath = path.join(acpDirectory, "acp_token.json");
  const cliTokenPath = path.join(acpDirectory, "antigravity-oauth-token");
  const bindingPath = path.join(acpDirectory, ANTIGRAVITY_ACCOUNT_BINDING_FILE);
  const isOAuth = input.authMethod === "oauth-personal" || input.authMethod === "oauth-business";
  let cached:
    | {
        fingerprint: string;
        account: string;
        email?: string | undefined;
        verified: boolean;
        accessToken: string;
        expiresAt: number;
      }
    | undefined;
  let cachedCliAccount:
    | {
        tokenDigest: string;
        account: AntigravityAccountIdentity;
        expiresAt: number;
      }
    | undefined;
  let generation = 0;

  const request = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout("10 seconds"),
    );
  const verifyAccount = (accessToken: string) =>
    request(
      HttpClientRequest.get("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
        HttpClientRequest.setHeaders({ Authorization: `Bearer ${accessToken}` }),
      ),
    ).pipe(Effect.flatMap(antigravityAccountInfo));

  type AccountBindingState =
    | { readonly _tag: "missing" }
    | { readonly _tag: "corrupted"; readonly detail: string }
    | { readonly _tag: "bound"; readonly binding: typeof AccountBinding.Type };

  const readBinding: Effect.Effect<AccountBindingState> = fs.readFileString(bindingPath).pipe(
    Effect.flatMap((raw) =>
      decodeAccountBinding(raw).pipe(
        Effect.map((binding): AccountBindingState =>
          binding.fingerprint === undefined && normalizeEmail(binding.email) === undefined
            ? { _tag: "corrupted", detail: CORRUPTED_BINDING_DETAIL }
            : { _tag: "bound", binding },
        ),
      ),
    ),
    Effect.catch((error): Effect.Effect<AccountBindingState> => {
      const notFound =
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        error._tag === "PlatformError" &&
        "reason" in error &&
        typeof error.reason === "object" &&
        error.reason !== null &&
        "_tag" in error.reason &&
        error.reason._tag === "NotFound";
      return notFound
        ? Effect.succeed<AccountBindingState>({ _tag: "missing" })
        : Effect.logWarning("Could not read Antigravity account binding file.", {
            bindingPath,
            error,
          }).pipe(
            Effect.as<AccountBindingState>({
              _tag: "corrupted",
              detail: CORRUPTED_BINDING_DETAIL,
            }),
          );
    }),
  );

  let bindingWriteCounter = 0;
  const writeBinding = Effect.fn("AntigravityUsageProbe.writeBinding")(function* (
    account: {
      readonly fingerprint?: string | undefined;
      readonly email?: string | undefined;
    },
    authMethod: "oauth-personal" | "oauth-business",
  ) {
    yield* fs.makeDirectory(acpDirectory, { recursive: true, mode: 0o700 });
    const now = yield* Clock.currentTimeMillis;
    const tempPath = path.join(
      acpDirectory,
      `${ANTIGRAVITY_ACCOUNT_BINDING_FILE}.${now}.${++bindingWriteCounter}.tmp`,
    );
    const content = `${encodeAccountBinding({
      ...(account.fingerprint ? { fingerprint: account.fingerprint } : {}),
      ...(account.email ? { email: account.email } : {}),
      authMethod,
    })}\n`;
    yield* Effect.gen(function* () {
      yield* fs.writeFileString(tempPath, content, { mode: 0o600 });
      if (platform !== "win32") {
        yield* fs.chmod(tempPath, 0o600);
      }
      yield* fs.rename(tempPath, bindingPath);
    }).pipe(Effect.onError(() => fs.remove(tempPath).pipe(Effect.ignore)));
  });

  const clearCaches = Effect.sync(() => {
    cached = undefined;
    cachedCliAccount = undefined;
    generation++;
  });

  const readCliTokenFile = Effect.gen(function* () {
    if (!(yield* fs.exists(cliTokenPath).pipe(Effect.orElseSucceed(() => false)))) {
      return undefined;
    }
    const stored = yield* fs.readFileString(cliTokenPath);
    const decoded = yield* decodeCliToken(stored);
    return { stored, decoded };
  });

  const assertProfileCredentialReady = Effect.gen(function* () {
    if (!isOAuth) return;
    const bindingState = yield* readBinding;
    if (bindingState._tag === "corrupted") {
      return yield* new AntigravityAccountVerificationError({
        reason: "unverified",
        detail: bindingState.detail,
      });
    }
    const credentialExists = (file: string) =>
      fs.exists(file).pipe(
        Effect.mapError(
          () =>
            new AntigravityAccountVerificationError({
              reason: "unverified",
              detail: "Could not check the Antigravity credential file.",
            }),
        ),
      );
    const hasCliToken = yield* credentialExists(cliTokenPath);
    const hasLegacyToken = yield* credentialExists(tokenPath);
    if (!hasCliToken && !hasLegacyToken) {
      return yield* new AntigravityAccountVerificationError({
        reason: "missing",
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      });
    }
    if (bindingState._tag === "bound") {
      const { binding } = bindingState;
      if (binding.authMethod !== input.authMethod) {
        return yield* new AntigravityAccountVerificationError({
          reason: "mismatch",
          detail:
            "This Antigravity instance is bound to a different authentication method. Sign in again.",
        });
      }
      // Prefer `antigravity-oauth-token` over legacy `acp_token.json` because agy 1.5.16+ only
      // reads and writes the CLI token file and ignores any leftover `acp_token.json`.
      if (hasCliToken) {
        const cli = yield* readCliTokenFile.pipe(Effect.orElseSucceed(() => undefined));
        if (cli !== undefined && emailsMismatch(binding.email, cli.decoded.id_token_email)) {
          return yield* new AntigravityAccountVerificationError({
            reason: "mismatch",
            detail: accountMismatchDetail(binding.email, cli.decoded.id_token_email),
          });
        }
      }
    }
  });

  type ResolvedProfileCredential =
    | { readonly _tag: "missing" }
    | { readonly _tag: "unreadable" }
    | { readonly _tag: "mismatch"; readonly detail: string }
    | {
        readonly _tag: "cli";
        readonly accessToken: string;
        readonly refreshToken?: string | undefined;
        readonly idTokenEmail?: string | undefined;
        readonly expired: boolean;
        readonly verified?: AntigravityAccountIdentity | undefined;
        readonly cliQuotaWindows: ReadonlyArray<ServerProviderUsageWindow>;
      }
    | {
        readonly _tag: "legacy";
        readonly accessToken: string;
        readonly projectId?: string | undefined;
        readonly legacyFingerprint: string;
        readonly verified?: AntigravityAccountIdentity | undefined;
      };

  const resolveProfileCredential = Effect.fn("AntigravityUsageProbe.resolveProfileCredential")(
    function* (options: {
      readonly allowCliRefresh: boolean;
      readonly includeCliQuota: boolean;
    }): Effect.fn.Return<ResolvedProfileCredential> {
      const startedGeneration = generation;
      const now = yield* Clock.currentTimeMillis;

      // Always prefer `antigravity-oauth-token` when present: agy 1.5.16+ exclusively uses it
      // and leaves any upgraded profile's old `acp_token.json` untouched on disk.
      const cliExists = yield* fs.exists(cliTokenPath).pipe(Effect.result);
      if (cliExists._tag === "Failure") {
        return { _tag: "unreadable" };
      }
      if (cliExists.success) {
        cached = undefined;
        const cli = yield* readCliTokenFile.pipe(Effect.orElseSucceed(() => undefined));
        if (cli === undefined) {
          return { _tag: "unreadable" };
        }
        const tokenDigest = yield* sha256(cli.stored).pipe(
          Effect.provideService(Digest.Digest, crypto),
        );
        const expiryMs = Date.parse(cli.decoded.token.expiry ?? "");
        const initiallyExpired = !(expiryMs > now + 60_000);
        if (
          !initiallyExpired &&
          cachedCliAccount?.tokenDigest === tokenDigest &&
          cachedCliAccount.expiresAt > now + 60_000
        ) {
          return {
            _tag: "cli",
            accessToken: cli.decoded.token.access_token,
            refreshToken: cli.decoded.token.refresh_token,
            idTokenEmail: cli.decoded.id_token_email,
            expired: false,
            verified: cachedCliAccount.account,
            cliQuotaWindows: [],
          };
        }

        let accessToken = cli.decoded.token.access_token;
        let idTokenEmail = cli.decoded.id_token_email;
        let cacheExpiry = expiryMs;
        let parsedCliQuotaWindows: ReadonlyArray<ServerProviderUsageWindow> = [];
        if (initiallyExpired && options.allowCliRefresh && input.authMethod === "oauth-personal") {
          const report = yield* input.readCliUsage?.(cli.stored) ?? Effect.undefined;
          if (report !== undefined) {
            if (options.includeCliQuota) {
              parsedCliQuotaWindows = yield* cliQuotaWindows(report.text, now).pipe(
                Effect.orElseSucceed(() => [] as ServerProviderUsageWindow[]),
              );
            }
            const refreshed =
              report.refreshedToken === undefined
                ? undefined
                : yield* decodeCliToken(report.refreshedToken).pipe(
                    Effect.orElseSucceed(() => undefined),
                  );
            if (refreshed !== undefined) {
              accessToken = refreshed.token.access_token;
              idTokenEmail = refreshed.id_token_email ?? idTokenEmail;
              cacheExpiry = Date.parse(refreshed.token.expiry ?? "");
            }
          }
        }

        const expiredAfterRefresh = !(cacheExpiry > now + 60_000);
        const shouldVerifyOnline =
          !initiallyExpired || !expiredAfterRefresh || parsedCliQuotaWindows.length > 0;
        const verifiedOption = shouldVerifyOnline
          ? yield* verifyAccount(accessToken).pipe(
              Effect.provideService(Digest.Digest, crypto),
              Effect.option,
            )
          : Option.none<AntigravityAccountIdentity>();
        if (Option.isSome(verifiedOption)) {
          if (emailsMismatch(idTokenEmail, verifiedOption.value.email)) {
            return {
              _tag: "mismatch",
              detail: accountMismatchDetail(idTokenEmail, verifiedOption.value.email),
            };
          }
          if (generation === startedGeneration && !initiallyExpired && cacheExpiry > now + 60_000) {
            cachedCliAccount = {
              tokenDigest,
              account: verifiedOption.value,
              expiresAt: cacheExpiry,
            };
          }
        }
        return {
          _tag: "cli",
          accessToken,
          refreshToken: cli.decoded.token.refresh_token,
          idTokenEmail,
          expired: initiallyExpired,
          verified: Option.getOrUndefined(verifiedOption),
          cliQuotaWindows: parsedCliQuotaWindows,
        };
      }

      cachedCliAccount = undefined;
      const legacyExists = yield* fs.exists(tokenPath).pipe(Effect.result);
      if (legacyExists._tag === "Failure") {
        return { _tag: "unreadable" };
      }
      if (!legacyExists.success) {
        cached = undefined;
        return { _tag: "missing" };
      }
      const token = yield* fs.readFileString(tokenPath).pipe(
        Effect.flatMap(decodeTokenFile),
        Effect.orElseSucceed(() => undefined),
      );
      if (token === undefined) {
        return { _tag: "unreadable" };
      }
      const fingerprint = yield* sha256(
        `${token.client_id}\0${token.refresh_token}\0${token.project_id ?? ""}`,
      ).pipe(Effect.provideService(Digest.Digest, crypto));
      let accessToken: string;
      let expiresAt: number;
      let verifiedAccount: AntigravityAccountIdentity | undefined;
      if (cached?.fingerprint === fingerprint && cached.expiresAt > now + 60_000) {
        accessToken = cached.accessToken;
        expiresAt = cached.expiresAt;
        if (cached.verified) {
          verifiedAccount = {
            fingerprint: cached.account,
            ...(cached.email ? { email: cached.email } : {}),
          };
        } else {
          // Never cache a transient `/userinfo` failure for the full token lifetime; retry on demand.
          const verifiedOption = yield* verifyAccount(accessToken).pipe(
            Effect.provideService(Digest.Digest, crypto),
            Effect.option,
          );
          verifiedAccount = Option.getOrUndefined(verifiedOption);
          if (verifiedAccount !== undefined && generation === startedGeneration) {
            cached = {
              fingerprint,
              account: verifiedAccount.fingerprint,
              ...(verifiedAccount.email ? { email: verifiedAccount.email } : {}),
              verified: true,
              accessToken,
              expiresAt,
            };
          }
        }
      } else {
        cached = undefined;
        const refreshed = yield* request(
          HttpClientRequest.post("https://oauth2.googleapis.com/token").pipe(
            HttpClientRequest.bodyUrlParams({
              client_id: token.client_id,
              client_secret: token.client_secret,
              refresh_token: token.refresh_token,
              grant_type: "refresh_token",
            }),
          ),
        ).pipe(
          Effect.flatMap(decodeTokenResponse),
          Effect.orElseSucceed(() => undefined),
        );
        if (refreshed === undefined) {
          return { _tag: "unreadable" };
        }
        accessToken = refreshed.access_token;
        expiresAt = now + refreshed.expires_in * 1000;
        // Use Google account IDs to merge accounts across environments; refresh tokens differ per machine.
        const verifiedOption = yield* verifyAccount(accessToken).pipe(
          Effect.provideService(Digest.Digest, crypto),
          Effect.option,
        );
        verifiedAccount = Option.getOrUndefined(verifiedOption);
        if (generation === startedGeneration) {
          cached = {
            fingerprint,
            account: verifiedAccount?.fingerprint ?? fingerprint,
            ...(verifiedAccount?.email ? { email: verifiedAccount.email } : {}),
            verified: verifiedAccount !== undefined,
            accessToken,
            expiresAt,
          };
        }
      }
      return {
        _tag: "legacy",
        accessToken,
        projectId: token.project_id,
        legacyFingerprint: fingerprint,
        verified: verifiedAccount,
      };
    },
  );

  const cliEmailFallbackFingerprint = (email: string) =>
    sha256(`antigravity-cli-email\0${email}`).pipe(Effect.provideService(Digest.Digest, crypto));

  const bindAccount = Effect.gen(function* () {
    if (!isOAuth) return undefined;
    yield* clearCaches;
    const resolved = yield* resolveProfileCredential({
      allowCliRefresh: true,
      includeCliQuota: false,
    });
    if (resolved._tag === "missing") {
      return yield* new AntigravityAccountVerificationError({
        reason: "missing",
        detail:
          "Antigravity finished sign-in, but did not store an isolated credential file for this instance. Update Antigravity or sign in again.",
      });
    }
    if (resolved._tag === "mismatch") {
      return yield* new AntigravityAccountVerificationError({
        reason: "mismatch",
        detail: resolved.detail,
      });
    }
    if (resolved._tag === "unreadable") {
      return yield* new AntigravityAccountVerificationError({
        reason: "unverified",
        detail:
          "Could not verify the signed-in Google account for this Antigravity instance. Start sign-in again.",
      });
    }
    let identity: AntigravityAccountIdentity;
    let bindingRecord: {
      readonly fingerprint?: string | undefined;
      readonly email?: string | undefined;
    };
    if (resolved.verified !== undefined) {
      identity = resolved.verified;
      bindingRecord = resolved.verified;
    } else if (resolved._tag === "cli") {
      const normalized = normalizeEmail(resolved.idTokenEmail);
      if (normalized === undefined) {
        return yield* new AntigravityAccountVerificationError({
          reason: "unverified",
          detail:
            "Could not verify the signed-in Google account for this Antigravity instance. Start sign-in again.",
        });
      }
      const trimmedEmail = resolved.idTokenEmail!.trim();
      identity = {
        fingerprint: yield* cliEmailFallbackFingerprint(normalized),
        email: trimmedEmail,
      };
      // Leave `fingerprint` unset until `/userinfo` succeeds so a proxy/offline sign-in upgrades
      // smoothly to the authoritative Google account ID once reachable.
      bindingRecord = { email: trimmedEmail };
    } else {
      return yield* new AntigravityAccountVerificationError({
        reason: "unverified",
        detail:
          "Could not verify the signed-in Google account for this Antigravity instance. Start sign-in again.",
      });
    }
    yield* writeBinding(bindingRecord, input.authMethod).pipe(
      Effect.mapError(
        () =>
          new AntigravityAccountVerificationError({
            reason: "unverified",
            detail: "Could not save the verified Google account binding for this instance.",
          }),
      ),
    );
    // Clean up any legacy `acp_token.json` after binding a modern CLI token so it cannot linger.
    if (resolved._tag === "cli") {
      yield* fs.remove(tokenPath).pipe(Effect.ignore);
    }
    return identity;
  });

  const verifyBoundAccount = Effect.fn("AntigravityUsageProbe.verifyBoundAccount")(
    function* (options?: {
      readonly expectedEmail?: string | undefined;
      readonly bindIfUnbound?: boolean | undefined;
    }) {
      if (!isOAuth) return undefined;
      const bindingState = yield* readBinding;
      if (bindingState._tag === "corrupted") {
        return yield* new AntigravityAccountVerificationError({
          reason: "unverified",
          detail: bindingState.detail,
        });
      }
      if (bindingState._tag === "bound" && bindingState.binding.authMethod !== input.authMethod) {
        return yield* new AntigravityAccountVerificationError({
          reason: "mismatch",
          detail:
            "This Antigravity instance is bound to a different authentication method. Sign in again.",
        });
      }
      const resolved = yield* resolveProfileCredential({
        allowCliRefresh: true,
        includeCliQuota: false,
      });
      if (resolved._tag === "missing") {
        return yield* new AntigravityAccountVerificationError({
          reason: "missing",
          detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        });
      }
      if (resolved._tag === "mismatch") {
        return yield* new AntigravityAccountVerificationError({
          reason: "mismatch",
          detail: resolved.detail,
        });
      }
      if (resolved._tag === "unreadable") {
        return yield* new AntigravityAccountVerificationError({
          reason: "unverified",
          detail:
            "Could not verify the Google account for this Antigravity instance. Check your network connection or sign in again.",
        });
      }

      if (bindingState._tag === "bound") {
        const { binding } = bindingState;
        if (resolved.verified !== undefined) {
          if (
            (binding.fingerprint !== undefined &&
              resolved.verified.fingerprint !== binding.fingerprint) ||
            emailsMismatch(binding.email, resolved.verified.email)
          ) {
            return yield* new AntigravityAccountVerificationError({
              reason: "mismatch",
              detail: accountMismatchDetail(binding.email, resolved.verified.email),
            });
          }
          if (
            binding.fingerprint === undefined ||
            (binding.email === undefined && resolved.verified.email !== undefined)
          ) {
            yield* writeBinding(
              {
                fingerprint: resolved.verified.fingerprint,
                email: resolved.verified.email ?? binding.email,
              },
              input.authMethod,
            ).pipe(Effect.ignore);
          }
          return resolved.verified;
        }
        // `/userinfo` was unreachable (e.g., per-instance proxy or transient failure). Fail closed
        // on any email conflict or missing local email; degrade only when the isolated CLI token's
        // `id_token_email` matches the bound email.
        if (resolved._tag === "cli") {
          if (emailsMismatch(binding.email, resolved.idTokenEmail)) {
            return yield* new AntigravityAccountVerificationError({
              reason: "mismatch",
              detail: accountMismatchDetail(binding.email, resolved.idTokenEmail),
            });
          }
          const boundEmail = normalizeEmail(binding.email);
          const tokenEmail = normalizeEmail(resolved.idTokenEmail);
          if (boundEmail !== undefined && tokenEmail === boundEmail) {
            return {
              fingerprint: binding.fingerprint ?? (yield* cliEmailFallbackFingerprint(boundEmail)),
              email: binding.email,
            };
          }
        }
        return yield* new AntigravityAccountVerificationError({
          reason: "unverified",
          detail:
            "Could not verify the Google account for this Antigravity instance. Check your network connection or sign in again.",
        });
      }

      if (resolved.verified !== undefined) {
        if (emailsMismatch(options?.expectedEmail, resolved.verified.email)) {
          return yield* new AntigravityAccountVerificationError({
            reason: "mismatch",
            detail: accountMismatchDetail(options?.expectedEmail, resolved.verified.email),
          });
        }
        if (options?.bindIfUnbound) {
          yield* writeBinding(resolved.verified, input.authMethod).pipe(Effect.ignore);
        }
        return resolved.verified;
      }
      if (resolved._tag === "cli") {
        const tokenEmail = normalizeEmail(resolved.idTokenEmail);
        if (tokenEmail !== undefined) {
          if (emailsMismatch(options?.expectedEmail, resolved.idTokenEmail)) {
            return yield* new AntigravityAccountVerificationError({
              reason: "mismatch",
              detail: accountMismatchDetail(options?.expectedEmail, resolved.idTokenEmail),
            });
          }
          const trimmedEmail = resolved.idTokenEmail!.trim();
          if (options?.bindIfUnbound) {
            yield* writeBinding({ email: trimmedEmail }, input.authMethod).pipe(Effect.ignore);
          }
          return {
            fingerprint: yield* cliEmailFallbackFingerprint(tokenEmail),
            email: trimmedEmail,
          };
        }
      }
      return yield* new AntigravityAccountVerificationError({
        reason: "unverified",
        detail:
          "Could not verify the Google account for this Antigravity instance. Check your network connection or sign in again.",
      });
    },
  );

  const clearBinding = clearCaches.pipe(Effect.andThen(fs.remove(bindingPath).pipe(Effect.ignore)));
  const clearCredentials = clearCaches.pipe(
    Effect.andThen(fs.remove(bindingPath).pipe(Effect.ignore)),
    Effect.andThen(fs.remove(tokenPath).pipe(Effect.ignore)),
    Effect.andThen(fs.remove(cliTokenPath).pipe(Effect.ignore)),
  );

  const checkBindingMatch = (
    binding: typeof AccountBinding.Type | undefined,
    actual: AntigravityAccountIdentity | undefined,
    fallbackEmail?: string | undefined,
  ): string | undefined => {
    if (binding === undefined) return undefined;
    if (binding.authMethod !== input.authMethod) {
      return "This Antigravity instance is bound to a different authentication method. Sign in again.";
    }
    if (actual === undefined) {
      return emailsMismatch(binding.email, fallbackEmail)
        ? accountMismatchDetail(binding.email, fallbackEmail)
        : undefined;
    }
    if (
      (binding.fingerprint !== undefined && actual.fingerprint !== binding.fingerprint) ||
      emailsMismatch(binding.email, actual.email)
    ) {
      return accountMismatchDetail(binding.email, actual.email);
    }
    return undefined;
  };

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!isOAuth) {
      return {
        limits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
        authenticated: false,
      };
    }
    const bindingState = yield* readBinding;
    if (bindingState._tag === "corrupted") {
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: bindingState.detail,
        }),
        authenticated: false,
        accountMismatch: true,
      };
    }
    const binding = bindingState._tag === "bound" ? bindingState.binding : undefined;
    const resolved = yield* resolveProfileCredential({
      allowCliRefresh: true,
      includeCliQuota: true,
    });
    if (resolved._tag === "missing") {
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        }),
        authenticated: false,
        credentialMissing: true,
      };
    }
    if (resolved._tag === "mismatch") {
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: resolved.detail,
        }),
        authenticated: false,
        accountMismatch: true,
      };
    }
    if (resolved._tag === "unreadable") {
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Could not read Antigravity limits. Refresh provider status to retry.",
        }),
        authenticated: false,
      };
    }

    const fallbackEmail = resolved._tag === "cli" ? resolved.idTokenEmail : undefined;
    const mismatch = checkBindingMatch(binding, resolved.verified, fallbackEmail);
    if (mismatch !== undefined) {
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: mismatch,
        }),
        authenticated: false,
        accountMismatch: true,
      };
    }
    const localEmailMatchesBinding =
      binding !== undefined &&
      resolved._tag === "cli" &&
      normalizeEmail(binding.email) !== undefined &&
      normalizeEmail(resolved.idTokenEmail) === normalizeEmail(binding.email);

    if (resolved._tag === "cli" && resolved.expired) {
      if (resolved.cliQuotaWindows.length > 0) {
        if (binding !== undefined && resolved.verified === undefined && !localEmailMatchesBinding) {
          return {
            limits: makeUnavailableUsageLimits({
              checkedAt,
              reason: "probeFailed",
              message:
                "Could not verify the Google account for this Antigravity instance. Refresh limits or sign in again.",
            }),
            authenticated: false,
          };
        }
        const fingerprint =
          resolved.verified?.fingerprint ??
          binding?.fingerprint ??
          (yield* sha256(`antigravity-cli\0${resolved.refreshToken || resolved.accessToken}`));
        const resolvedEmail =
          resolved.verified?.email ?? (localEmailMatchesBinding ? binding.email : undefined);
        return {
          limits: {
            ...makeUsageLimits({ checkedAt, windows: [...resolved.cliQuotaWindows] }),
            credentialFingerprint: fingerprint,
          },
          authenticated: true,
          ...(resolvedEmail ? { email: resolvedEmail } : {}),
        };
      }
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message:
            "Antigravity's saved sign-in has expired. Start an Antigravity turn to renew it, then refresh limits.",
        }),
        authenticated: false,
      };
    }

    if (binding !== undefined && resolved.verified === undefined && !localEmailMatchesBinding) {
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message:
            "Could not verify the Google account for this Antigravity instance. Refresh limits or sign in again.",
        }),
        authenticated: false,
      };
    }

    const accessToken = resolved.accessToken;
    const projectId = resolved._tag === "legacy" ? resolved.projectId : undefined;
    const authenticated =
      resolved._tag === "legacy"
        ? true
        : resolved.verified !== undefined || localEmailMatchesBinding;
    const account =
      resolved.verified?.fingerprint ??
      binding?.fingerprint ??
      (resolved._tag === "legacy"
        ? resolved.legacyFingerprint
        : yield* sha256(`antigravity-cli\0${resolved.refreshToken || accessToken}`));
    const email =
      resolved.verified?.email ?? (localEmailMatchesBinding ? binding.email : undefined);
    const endpoints = ENDPOINTS[input.authMethod];
    // Merge endpoints because quota groups differ; the metered host's reading of a bucket wins.
    const fetchWindows = Effect.fn("AntigravityUsageProbe.fetchWindows")(function* <E>(
      operation: string,
      parse: (
        response: unknown,
        requestedAt: number,
      ) => Effect.Effect<ServerProviderUsageWindow[], E>,
    ) {
      const responses = yield* Effect.forEach(
        endpoints,
        (endpoint) =>
          Effect.gen(function* () {
            // Capture each request after auth, so refresh latency does not widen the tolerance.
            const requestedAt = yield* Clock.currentTimeMillis;
            return yield* request(
              HttpClientRequest.post(`${endpoint}/v1internal:${operation}`).pipe(
                HttpClientRequest.setHeaders({
                  Authorization: `Bearer ${accessToken}`,
                  "User-Agent": antigravityUserAgent(platform, architecture),
                }),
                HttpClientRequest.bodyJsonUnsafe(projectId ? { project: projectId } : {}),
              ),
            ).pipe(
              Effect.flatMap((response) => parse(response, requestedAt)),
              Effect.orElseSucceed(() => []),
            );
          }),
        { concurrency: "unbounded" },
      );
      const windows = new Map<string, ServerProviderUsageWindow>();
      for (const window of responses.flat()) {
        if (!windows.has(window.id)) windows.set(window.id, window);
      }
      return [...windows.values()];
    });
    const summary = yield* fetchWindows("retrieveUserQuotaSummary", antigravitySummaryWindows);
    const windows = summary.length
      ? summary
      : yield* fetchWindows("fetchAvailableModels", (response) =>
          decodeModels(response).pipe(Effect.map(modelWindows)),
        );
    if (windows.length === 0) {
      return {
        limits: makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Antigravity did not return usable quota information.",
        }),
        authenticated,
        ...(email ? { email } : {}),
      };
    }
    return {
      limits: { ...makeUsageLimits({ checkedAt, windows }), credentialFingerprint: account },
      authenticated: true,
      ...(email ? { email } : {}),
    };
  });
  const probeStatus: Effect.Effect<AntigravityUsageProbeResult> = read.pipe(
    Effect.provideService(Digest.Digest, crypto),
    Effect.timeout("30 seconds"),
    Effect.catch(() =>
      Effect.gen(function* () {
        return {
          limits: makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(yield* DateTime.now),
            reason: "probeFailed",
            message: "Could not read Antigravity limits. Refresh provider status to retry.",
          }),
          authenticated: false,
        } satisfies AntigravityUsageProbeResult;
      }),
    ),
  );
  const probe = probeStatus.pipe(Effect.map((result) => result.limits));
  return {
    probe,
    probeStatus,
    clear: clearCaches,
    assertProfileCredentialReady,
    bindAccount,
    verifyBoundAccount,
    clearBinding,
    clearCredentials,
  };
});
