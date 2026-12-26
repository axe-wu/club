import { assert, it } from "@effect/vitest";
import { AssetWorkspaceAssetNotFoundError, ThreadId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as Headers from "effect/http/Headers";
import * as Rpc from "effect/rpc/Rpc";
import { RequestId } from "effect/rpc/RpcMessage";

import { RpcInstrumentation, rpcInstrumentationLayer } from "./RpcInstrumentation.ts";

it.effect("starts each RPC in its own trace, linked to the connection span", () =>
  Effect.gen(function* () {
    const middleware = yield* RpcInstrumentation;
    let rpcSpan: Tracer.Span | undefined;
    const handler = Effect.gen(function* () {
      rpcSpan = yield* Effect.currentSpan;
    }).pipe(Effect.orDie, Effect.asVoid);

    const connection = yield* Effect.gen(function* () {
      const span = yield* Effect.currentSpan;
      yield* middleware(handler as never, {
        client: new Rpc.ServerClient(0),
        requestId: RequestId(1),
        rpc: Rpc.make(WS_METHODS.reviewGetDiffPreview),
        payload: {},
        headers: Headers.empty,
      });
      return span;
    }).pipe(Effect.withSpan("GET /ws"), Effect.orDie);

    assert.isDefined(rpcSpan);
    assert.equal(rpcSpan!.name, "ws.rpc.review.getDiffPreview");
    assert.isTrue(Option.isNone(rpcSpan!.parent));
    assert.notEqual(rpcSpan!.traceId, connection.traceId);
    assert.deepEqual(
      rpcSpan!.links.map((link) => link.span.spanId),
      [connection.spanId],
    );
  }).pipe(Effect.provide(rpcInstrumentationLayer)),
);

it.effect("treats missing media files on assets.createUrl as non-error RPC spans", () =>
  Effect.gen(function* () {
    const ended: Array<{
      readonly name: string;
      readonly exit: Exit.Exit<unknown, unknown>;
      readonly attributes: ReadonlyMap<string, unknown>;
    }> = [];
    const baseTracer = yield* Effect.tracer;
    const recordingTracer = Tracer.make({
      span: (options) => {
        const span = baseTracer.span(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          ended.push({ name: span.name, exit, attributes: new Map(span.attributes) });
          end(endTime, exit);
        };
        return span;
      },
    });
    const middleware = yield* RpcInstrumentation;
    const notFound = new AssetWorkspaceAssetNotFoundError({
      resource: {
        _tag: "media-file",
        threadId: ThreadId.make("thread-1"),
        path: "/tmp/missing.png",
      },
    });

    const returned = yield* middleware(Effect.fail(notFound) as never, {
      client: new Rpc.ServerClient(0),
      requestId: RequestId(2),
      rpc: Rpc.make(WS_METHODS.assetsCreateUrl),
      payload: {},
      headers: Headers.empty,
    }).pipe(Effect.flip, Effect.withTracer(recordingTracer), Effect.withTracerEnabled(true));

    assert.strictEqual<unknown>(returned, notFound);
    const rpcSpan = ended.find((span) => span.name === "ws.rpc.assets.createUrl");
    assert.isDefined(rpcSpan);
    assert.isTrue(Exit.isSuccess(rpcSpan!.exit));
    assert.equal(rpcSpan!.attributes.get("rpc.outcome"), "not_found");
  }).pipe(Effect.provide(rpcInstrumentationLayer)),
);
