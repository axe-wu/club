import { configureThreadLinks } from "@t3tools/shared/threadLinks";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/geist";
import "@fontsource-variable/inter";
import "./index.css";

import { hasCloudPublicConfig } from "./cloud/publicConfig";
import { ClubAuthGate } from "./club/ClubAuthGate";
import { getWebClubAuth } from "./club/webClubAuth";
import { isElectron } from "./env";
import { GUEST_PAGE_PATH } from "./guestPage";
import { PreAuthI18nProvider, preparePreAuthI18n } from "./i18n/preAuthI18n";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

const clerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined;

configureThreadLinks(import.meta.env.VITE_HOSTED_APP_URL);
handleChunkLoadErrors();

let applicationPromise: Promise<React.ReactNode> | undefined;
function startApplication(): Promise<React.ReactNode> {
  // Electron 先认证，再加载会启动本机工作区服务的模块。
  applicationPromise ??= Promise.all([
    import("./appInit"),
    import("./AppRoot"),
    import("./i18n/runtime"),
  ]).then(async ([{ startAppServices }, { AppRoot }, { whenLocaleReady }]) => {
    const router = startAppServices();
    const app = <AppRoot router={router} />;
    // Split by runtime to keep Clerk out of local startup and clerk-js out of browser builds.
    const managedAuthShellModule =
      clerkPublishableKey && hasCloudPublicConfig()
        ? isElectron
          ? import("./components/clerk/ElectronManagedAuthShell")
          : import("./components/clerk/BrowserManagedAuthShell")
        : null;
    const initialRouteLoad = router.load();
    if (isElectron) {
      // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
      const chatRoute = router.routesById["/_chat"];
      const { matchedRoutes } = router.getMatchedRoutes(router.state.location.pathname);
      if (matchedRoutes.includes(chatRoute)) {
        void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
      }
    }
    const [ManagedAuthShell] = await Promise.all([
      managedAuthShellModule?.then((module) => module.default) ?? null,
      // Chained so settings have usually hydrated; English resolves without a chunk load.
      initialRouteLoad.then(whenLocaleReady),
    ]);
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return null;
    return ManagedAuthShell && clerkPublishableKey ? (
      <ManagedAuthShell publishableKey={clerkPublishableKey}>{app}</ManagedAuthShell>
    ) : (
      app
    );
  });
  return applicationPromise;
}

function isPublicGuestPathname(pathname: string): boolean {
  const base = import.meta.env.BASE_URL.replace(/\/+$/, "");
  const relative = base && pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : pathname;
  return relative === GUEST_PAGE_PATH;
}

export const startup = Promise.resolve()
  .then(async () => {
    const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
    const desktopBridge = isElectron ? window.desktopBridge : undefined;
    const clubAuth =
      desktopBridge ?? (isPublicGuestPathname(window.location.pathname) ? null : getWebClubAuth());
    if (clubAuth) {
      // The sign-in screen is translated, so GT must be ready before it renders.
      const i18n = await preparePreAuthI18n();
      root.render(
        <React.StrictMode>
          <PreAuthI18nProvider i18n={i18n}>
            <ClubAuthGate bridge={clubAuth} startApplication={startApplication} />
          </PreAuthI18nProvider>
        </React.StrictMode>,
      );
      return;
    }
    const app = await startApplication();
    if (!chunkLoadState.reloadScheduled) root.render(<React.StrictMode>{app}</React.StrictMode>);
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
