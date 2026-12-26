import * as NodeModule from "node:module";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { JsxAST } from "react-native-svg";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  sanitizeSvgRootAst,
  sanitizeSvgRootTransform,
  sanitizeSvgRootTransformOrigin,
  SvgErrorBoundary,
} from "./safeSvg";

const { parse: parseTransformToRn } = NodeModule.createRequire(import.meta.url)(
  "react-native-svg/lib/commonjs/lib/extract/transformToRn",
) as { readonly parse: (input: string) => unknown };

describe("sanitizeSvgRootTransform", () => {
  it("normalizes CSS/SVG root transforms into syntax react-native-svg parses without throwing", () => {
    const cases: ReadonlyArray<readonly [unknown, string | undefined]> = [
      ["translateX(10px)", "translate(10, 0)"],
      ["translateY(-5.5px)", "translate(0, -5.5)"],
      ["translate(10px)", "translate(10, 0)"],
      ["translate(10px, 20px)", "translate(10, 20)"],
      ["translate(1E-2, 2E+1), scale(1.5)", "translate(0.01, 20) scale(1.5)"],
      ["scaleX(2) scaleY(0.5)", "scale(2, 1) scale(1, 0.5)"],
      ["rotate(45deg) skewX(15deg) skewY(-10deg)", "rotate(45) skewX(15) skewY(-10)"],
      ["rotateZ(0.25turn)", "rotate(90)"],
      ["rotate(30, 50px, 50px)", "rotate(30, 50, 50)"],
      ["matrix(1, 0, 0, 0, 1, 0, 0, 0, 1)", "matrix(1, 0, 0, 0, 1, 0, 0, 0, 1)"],
      // Unsupported or malformed values must be stripped so extractTransformSvgView never throws.
      ["matrix(1 0 0 1 10 20)", undefined],
      ["translate(50%, 50%)", undefined],
      ["translate3d(10px, 20px, 0)", undefined],
      ["translate(calc(10px + 5px))", undefined],
      ["translate(10px) unknown(1)", undefined],
      ["rotate(1e308turn)", undefined],
      ["none", undefined],
      ["   ", undefined],
      [true, undefined],
      [123, undefined],
    ];

    for (const [input, expected] of cases) {
      const normalized = sanitizeSvgRootTransform(input);
      expect(normalized).toBe(expected);
      if (normalized !== undefined) {
        const parsed = parseTransformToRn(normalized);
        expect(Array.isArray(parsed)).toBe(true);
        // Single-arg translate would produce `{ translate: number }` which violates RN's array check.
        for (const entry of parsed as ReadonlyArray<Record<string, unknown>>) {
          if ("translate" in entry) {
            expect(Array.isArray(entry.translate)).toBe(true);
          }
        }
      }
    }

    // Confirm raw crashing inputs actually fail react-native-svg's parser directly.
    expect(() => parseTransformToRn("translateX(10px)")).toThrow(/Expected transform functions/);
    expect(() => parseTransformToRn("translate(10px)")).toThrow(/Expected/);
    expect(() => parseTransformToRn("matrix(1 0 0 1 10 20)")).toThrow(/Expected/);
  });
});

describe("sanitizeSvgRootTransformOrigin", () => {
  it("normalizes valid transform-origin values and rejects invalid combinations", () => {
    const cases: ReadonlyArray<readonly [unknown, string | undefined]> = [
      ["center", "center"],
      ["top left", "top left"],
      ["bottom center", "bottom center"],
      ["10 20", "10px 20px"],
      ["50% 50% 10px", "50% 50% 10px"],
      ["0 0 0", "0 0 0"],
      ["left right", undefined],
      ["top 10px", undefined],
      ["center center center", undefined],
      ["10px 20px 30%", undefined],
      ["1e-7px 20px", undefined],
      [true, undefined],
    ];

    for (const [input, expected] of cases) {
      expect(sanitizeSvgRootTransformOrigin(input)).toBe(expected);
    }
  });
});

describe("sanitizeSvgRootAst", () => {
  const makeAst = (props: JsxAST["props"]): JsxAST => ({
    tag: "svg",
    parent: null,
    children: [],
    props,
    Tag: (() => null) as unknown as JsxAST["Tag"],
  });

  it("returns the original AST unchanged when no root transform, transformOrigin, or style.opacity is present", () => {
    const ast = makeAst({ viewBox: "0 0 24 24", style: { backgroundColor: "transparent" } });
    expect(sanitizeSvgRootAst(ast)).toBe(ast);
  });

  it("promotes style.transform and style.opacity while preserving sibling style rules", () => {
    const ast = makeAst({
      viewBox: "0 0 24 24",
      transform: "scale(2)",
      opacity: "0.2",
      style: { transform: "translateX(12px)", opacity: "0.5", backgroundColor: "red" },
    });
    const sanitized = sanitizeSvgRootAst(ast);
    expect(sanitized.props.transform).toBe("translate(12, 0)");
    expect(sanitized.props.opacity).toBe("0.5");
    expect(sanitized.props.style).toEqual({ backgroundColor: "red" });
  });

  it("moves root transformOrigin into style and respects inline style priority", () => {
    const fromAttr = sanitizeSvgRootAst(
      makeAst({
        viewBox: "0 0 24 24",
        transform: "translateX(10px)",
        transformOrigin: "center",
      }),
    );
    expect(fromAttr.props.transform).toBe("translate(10, 0)");
    expect(fromAttr.props.transformOrigin).toBeUndefined();
    expect(fromAttr.props.style).toEqual({ transformOrigin: "center" });

    const fromStyle = sanitizeSvgRootAst(
      makeAst({
        transformOrigin: "bottom right",
        style: { transformOrigin: "top left" },
      }),
    );
    expect(fromStyle.props.transformOrigin).toBeUndefined();
    expect(fromStyle.props.style).toEqual({ transformOrigin: "top left" });

    const invalidOrigin = sanitizeSvgRootAst(
      makeAst({
        transformOrigin: "top 10px",
      }),
    );
    expect(invalidOrigin.props.transformOrigin).toBeUndefined();
    expect(invalidOrigin.props.style).toBeUndefined();
  });

  it("strips unsupported style.transform and drops empty style objects", () => {
    const ast = makeAst({
      viewBox: "0 0 24 24",
      transform: "scale(2)",
      style: { transform: "translate(50%, 0)" },
    });
    const sanitized = sanitizeSvgRootAst(ast);
    expect(sanitized.props.transform).toBeUndefined();
    expect(sanitized.props.style).toBeUndefined();
  });
});

describe("SvgErrorBoundary", () => {
  it("isolates render errors, invokes onError, and resets when resetKey changes", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    const onError = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const Boom = ({ broken }: { readonly broken: boolean }) => {
      if (broken) throw new SyntaxError('Expected transform functions but "t" found.');
      return <span>ok</span>;
    };

    try {
      await act(async () =>
        root.render(
          <div data-parent="alive">
            <SvgErrorBoundary resetKey="bad" onError={onError} fallback={<span>fallback</span>}>
              <Boom broken />
            </SvgErrorBoundary>
          </div>,
        ),
      );
      expect(container.querySelector('[data-parent="alive"]')).not.toBeNull();
      expect(container.textContent).toBe("fallback");
      expect(onError).toHaveBeenCalledOnce();

      await act(async () =>
        root.render(
          <div data-parent="alive">
            <SvgErrorBoundary resetKey="good" onError={onError} fallback={<span>fallback</span>}>
              <Boom broken={false} />
            </SvgErrorBoundary>
          </div>,
        ),
      );
      expect(container.textContent).toBe("ok");
    } finally {
      consoleError.mockRestore();
      await act(async () => root.unmount());
    }
  });
});
