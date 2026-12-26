import type { ClubLoginInput, DesktopPrimaryBackendMigrationProgress } from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { useState } from "react";

import { isElectron } from "../env";
import { m } from "../i18n/messages";
import { useNativeTitlebarHeight } from "../lib/windowControlsOverlay";

export const clubAuthCopy = {
  brand: "Club",
  /** Resolved on access, in the current UI language; read it outside render. */
  get loginError(): string {
    return m(msg("Sign-in failed. Please try again."));
  },
};

interface ClubLoginProps {
  readonly checking?: boolean;
  readonly migration?:
    | {
        readonly progress: DesktopPrimaryBackendMigrationProgress | null;
      }
    | undefined;
  readonly busy?: boolean;
  readonly error?: string | undefined;
  readonly onLogin: (input: ClubLoginInput) => void;
}

export function ClubLogin({
  checking = false,
  migration,
  busy = false,
  error,
  onLogin,
}: ClubLoginProps) {
  const gt = useGT();
  // A migration announces its step before building the index.
  const progress = migration?.progress;
  const completedSteps = progress && progress.totalSteps > 1 ? progress.currentStep - 1 : undefined;
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const titlebarHeight =
    nativeTitlebarHeight > 0 ? `${nativeTitlebarHeight}px` : "var(--workspace-topbar-height)";
  const [register, setRegister] = useState(false);
  return (
    <main
      className="club-auth-page"
      lang="zh-CN"
      style={isElectron ? { paddingTop: `max(24px, ${titlebarHeight})` } : undefined}
    >
      {isElectron && (
        <div
          className="club-auth-titlebar drag-region"
          style={{ height: titlebarHeight }}
          aria-hidden="true"
        />
      )}
      <div className="club-auth-stack" aria-busy={checking || busy}>
        <div className="club-auth-logo-wrap" aria-hidden="true">
          <svg
            className="club-auth-logo-mark"
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
          >
            <path
              d="M5 9 Q3.8 9 3.8 7.2 A2.5 2.5 0 0 1 7.641 5.09 A3 3 0 0 1 13.359 5.09 A2.5 2.5 0 0 1 17.2 7.2 Q17.2 9 16 9 Z"
              fill="currentColor"
            />
            <path
              d="M5 9 V19 A2 2 0 0 0 7 21 H14 A2 2 0 0 0 16 19 V17.5 H17 A3 3 0 0 0 17 11.5 H16 V9"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M8.6 13.3 V15.8 M12.4 13.3 V15.8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.95"
              strokeLinecap="round"
            />
          </svg>
        </div>

        {checking ? (
          <>
            <h1 className="club-auth-title">{clubAuthCopy.brand}</h1>
            {migration ? (
              <div className="club-auth-migration" role="status" aria-live="polite">
                <div className="club-auth-migration-header">
                  <span className="club-auth-migration-label">{gt("Upgrading local data")}</span>
                  {progress && (
                    <span className="club-auth-migration-count">
                      {progress.currentStep} / {progress.totalSteps}
                    </span>
                  )}
                </div>
                <div
                  className="club-auth-migration-track"
                  role="progressbar"
                  aria-label={gt("Upgrading local data")}
                  aria-valuemin={completedSteps === undefined ? undefined : 0}
                  aria-valuemax={completedSteps === undefined ? undefined : progress?.totalSteps}
                  aria-valuenow={completedSteps}
                >
                  <div
                    className={
                      completedSteps !== undefined
                        ? "club-auth-migration-fill"
                        : "club-auth-migration-fill club-auth-migration-fill-indeterminate"
                    }
                    style={
                      progress && completedSteps !== undefined
                        ? {
                            transform: `scaleX(${completedSteps / progress.totalSteps})`,
                          }
                        : undefined
                    }
                  />
                </div>
                <p className="club-auth-migration-note">
                  {gt("Do not close Club while this finishes.")}
                </p>
              </div>
            ) : (
              <div className="club-auth-checking" role="status">
                {gt("Loading…")}
              </div>
            )}
          </>
        ) : (
          <form
            className="club-auth-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              const data = new FormData(event.currentTarget);
              onLogin({
                username: String(data.get("username")).trim(),
                password: String(data.get("password")),
                ...(register ? { inviteCode: String(data.get("inviteCode")).trim() } : {}),
              });
            }}
          >
            <h1 className="club-auth-title">
              {register ? gt("Create a Club account") : gt("Sign in to Club")}
            </h1>
            <input
              name="username"
              required
              minLength={2}
              maxLength={48}
              autoCapitalize="none"
              autoComplete="username"
              aria-label={gt("Username")}
              placeholder={gt("Username")}
            />
            <input
              name="password"
              type="password"
              minLength={8}
              maxLength={256}
              required
              autoComplete={register ? "new-password" : "current-password"}
              aria-label={gt("Password")}
              placeholder={gt("Password (8 characters or more)")}
            />
            {register && (
              <input
                name="inviteCode"
                required
                maxLength={256}
                autoComplete="off"
                aria-label={gt("Invitation code")}
                placeholder={gt("Invitation code")}
              />
            )}
            <button type="submit" className="club-auth-submit" disabled={busy}>
              {busy ? gt("Connecting…") : register ? gt("Create account") : gt("Sign in")}
            </button>
            {error && (
              <div className="club-auth-error" role="alert">
                {error}
              </div>
            )}
            <button
              type="button"
              disabled={busy}
              className="club-auth-switch"
              onClick={() => setRegister(!register)}
            >
              {register ? gt("Back to sign in") : gt("I have an invitation code")}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
