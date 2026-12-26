import type {
  ClubLoginInput,
  DesktopBridge,
  DesktopClubAuthSession,
  DesktopPrimaryBackendStartupState,
} from "@t3tools/contracts";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { observeDesktopStartup } from "../environments/primary/desktopAuth";
import { ClubLogin, clubAuthCopy } from "./ClubLogin";
import { ClubAccountContext } from "./ClubAccountContext";

type ClubAuthBridge = Pick<
  DesktopBridge,
  | "getClubAuthSession"
  | "beginClubLogin"
  | "onClubAuthChanged"
  | "getPrimaryBackendStartupState"
  | "onPrimaryBackendStartupStateChanged"
>;

interface ClubAuthGateProps {
  readonly bridge: ClubAuthBridge;
  readonly startApplication: () => Promise<ReactNode>;
}

export function ClubAuthGate({ bridge, startApplication }: ClubAuthGateProps) {
  const [session, setSession] = useState<DesktopClubAuthSession | null>(null);
  const [startupState, setStartupState] = useState<DesktopPrimaryBackendStartupState | null>(null);
  const [application, setApplication] = useState<ReactNode>(null);
  const [applicationError, setApplicationError] = useState<unknown>(null);
  const revision = useRef(0);
  const applicationStarted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 订阅 Club 原生会话并读取初始状态，忽略晚于身份变更的结果。
  useEffect(() => {
    let active = true;
    const requestRevision = revision.current;
    const unsubscribe = bridge.onClubAuthChanged((next) => {
      revision.current += 1;
      setSession(next);
      // Club 退出后重载，清理已经启动的路由、连接及应用服务。
      if (applicationStarted.current && next.status !== "authenticated") window.location.reload();
    });
    void bridge.getClubAuthSession().then(
      (next) => {
        if (active && requestRevision === revision.current) setSession(next);
      },
      () => {
        if (active && requestRevision === revision.current) {
          setSession({ status: "signed-out", error: clubAuthCopy.loginError });
        }
      },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 订阅本地主后端启动迁移进度，仅在启动尚未进入主界面前展示升级状态。
  useEffect(() => {
    if (application) return;
    return observeDesktopStartup(bridge, setStartupState)?.dispose;
  }, [application, bridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 登录恢复与交互登录共用原生认证后的异步应用启动流程。
  useEffect(() => {
    if (session?.status !== "authenticated" && session?.status !== "local") return;
    let active = true;
    applicationStarted.current = true;
    void startApplication().then(
      (app) => {
        if (active) setApplication(app);
      },
      (error: unknown) => {
        if (active) setApplicationError(error);
      },
    );
    return () => {
      active = false;
    };
  }, [session?.status, startApplication]);

  const beginLogin = (input: ClubLoginInput) => {
    const requestRevision = ++revision.current;
    setSession({ status: "signing-in" });
    void bridge.beginClubLogin(input).then(
      (next) => {
        if (requestRevision === revision.current) setSession(next);
      },
      () => {
        if (requestRevision === revision.current) {
          setSession({ status: "signed-out", error: clubAuthCopy.loginError });
        }
      },
    );
  };

  if (applicationError) throw applicationError;
  if (session?.status === "local" && application) return application;
  if (session?.status === "authenticated" && application) {
    return <ClubAccountContext value={session.user}>{application}</ClubAccountContext>;
  }
  const migration =
    session?.status === "authenticated" && startupState?.status === "migrating"
      ? { progress: startupState.progress }
      : undefined;
  return (
    <ClubLogin
      checking={
        session === null || session.status === "authenticated" || session.status === "local"
      }
      migration={migration}
      busy={session?.status === "signing-in"}
      error={session?.status === "signed-out" ? session.error : undefined}
      onLogin={beginLogin}
    />
  );
}
