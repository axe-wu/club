import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "./config.ts";
import type * as HtmlRender from "./htmlRender/HtmlRender.ts";
import type * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import * as Server from "./server.ts";

const startup = vi.hoisted(() => {
  let channelOpened: () => void;
  const opened = new Promise<void>((resolve) => {
    channelOpened = resolve;
  });
  return {
    opened,
    acquisitions: 0,
    openedChannel() {
      this.acquisitions += 1;
      channelOpened();
    },
  };
});

vi.mock("./preview/DesktopBrowserChannel.ts", async (importOriginal) => {
  const channel = await importOriginal<typeof DesktopBrowserChannel>();
  return {
    ...channel,
    layer: Layer.fromBuildMemo((memoMap, scope) =>
      Layer.buildWithMemoMap(channel.layer, memoMap, scope).pipe(
        Effect.tap(() => Effect.sync(() => startup.openedChannel())),
      ),
    ),
  };
});

vi.mock("./htmlRender/HtmlRender.ts", async (importOriginal) => {
  const html = await importOriginal<typeof HtmlRender>();
  return {
    ...html,
    // Let the HTTP routes reach the channel before the Hub bridge finishes its dependencies.
    layer: html.layer.pipe(Layer.tap(() => Effect.promise(() => startup.opened))),
  };
});

it.live("initializes the desktop browser channel once across the HTTP router and Hub bridge", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* Layer.build(Server.layer).pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        ...config,
        mode: "desktop",
        host: "127.0.0.1",
        noBrowser: true,
        shellEnvironmentPrepared: true,
        traceTimingEnabled: false,
        traceMinLevel: "Error",
      }),
      Effect.scoped,
    );
    expect(startup.acquisitions).toBe(1);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "club-desktop-startup-" }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            ConfigProvider.layer(ConfigProvider.fromUnknown({})),
          ),
        ),
      ),
    ),
  ),
);
