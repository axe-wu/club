import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createCanvasFrameSink } from "./frame.ts";

function makeFakeCanvas() {
  const drawn: Array<{
    readonly source: unknown;
    readonly width: number;
    readonly height: number;
  }> = [];
  const context = {
    drawImage: (source: unknown, _x: number, _y: number, width: number, height: number) => {
      drawn.push({ source, width, height });
    },
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => context,
  } as unknown as HTMLCanvasElement;
  return { canvas, drawn };
}

describe("createCanvasFrameSink", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("paints the trailing frame for persistent sources (e.g. HTMLVideoElement) when throttled", () => {
    const { canvas, drawn } = makeFakeCanvas();
    const sink = createCanvasFrameSink(canvas, undefined, () => ({
      maxWidth: 400,
      maxHeight: 800,
      minFrameIntervalMs: 180,
    }));
    const frameA = { id: "A" } as unknown as CanvasImageSource;
    const frameB = { id: "B" } as unknown as CanvasImageSource;
    const frameC = { id: "C" } as unknown as CanvasImageSource;

    expect(sink.present(frameA, 800, 1_600)).toBe(true);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]?.source).toBe(frameA);

    vi.advanceTimersByTime(30);
    expect(sink.present(frameB, 800, 1_600)).toBe(true);
    vi.advanceTimersByTime(30);
    expect(sink.present(frameC, 800, 1_600)).toBe(true);
    expect(drawn).toHaveLength(1);

    vi.advanceTimersByTime(220);
    expect(drawn).toHaveLength(2);
    expect(drawn[1]?.source).toBe(frameC);
    expect(drawn[1]?.width).toBe(400);
    expect(drawn[1]?.height).toBe(800);
    sink.dispose?.();
  });

  it("clones VideoFrame for trailing paint and closes superseded clones", () => {
    const { canvas, drawn } = makeFakeCanvas();
    const sink = createCanvasFrameSink(canvas, undefined, () => ({
      minFrameIntervalMs: 180,
    }));
    const closed: string[] = [];
    const makeVideoFrame = (id: string) =>
      ({
        id,
        close: () => closed.push(id),
        clone: () => makeVideoFrame(`${id}-clone`),
      }) as unknown as CanvasImageSource;

    sink.present(makeVideoFrame("A"), 100, 200);
    vi.advanceTimersByTime(20);
    sink.present(makeVideoFrame("B"), 100, 200);
    vi.advanceTimersByTime(20);
    sink.present(makeVideoFrame("C"), 100, 200);
    expect(closed).toEqual(["B-clone"]);

    vi.advanceTimersByTime(200);
    expect(drawn.map((entry) => (entry.source as { id: string }).id)).toEqual(["A", "C-clone"]);
    expect(closed).toEqual(["B-clone", "C-clone"]);
  });

  it("paints closeable-only sources (ImageBitmap) immediately without dropping or reading after close", () => {
    const { canvas, drawn } = makeFakeCanvas();
    const sink = createCanvasFrameSink(canvas, undefined, () => ({
      minFrameIntervalMs: 180,
    }));
    const frameA = { id: "A" } as unknown as CanvasImageSource;
    const bitmapB = { id: "B", close: vi.fn() } as unknown as CanvasImageSource;

    sink.present(frameA, 100, 200);
    vi.advanceTimersByTime(10);
    sink.present(bitmapB, 100, 200);
    expect(drawn).toHaveLength(2);
    expect(drawn[1]?.source).toBe(bitmapB);
  });
});
