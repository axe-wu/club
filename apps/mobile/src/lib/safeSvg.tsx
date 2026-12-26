import { Component, type ReactNode } from "react";
import type { JsxAST } from "react-native-svg";

const NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const LENGTH_PATTERN = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(px)?$/i;
const ANGLE_PATTERN = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(deg|rad|grad|turn)?$/i;
const ORIGIN_LENGTH_PATTERN = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/i;
const TRANSFORM_FN_PATTERN = /^([a-zA-Z]+)\s*\(([^()]*)\)/;

function formatTransformNumber(value: number): string {
  return value === 0 ? "0" : String(value);
}

function parseFiniteNumber(token: string): number | null {
  if (!NUMBER_PATTERN.test(token)) return null;
  const value = Number(token);
  return Number.isFinite(value) ? value : null;
}

function parsePixelLength(token: string): number | null {
  const match = LENGTH_PATTERN.exec(token);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function parseAngleDegrees(token: string): number | null {
  const match = ANGLE_PATTERN.exec(token);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  let degrees: number;
  switch (match[2]?.toLowerCase()) {
    case undefined:
    case "deg":
      degrees = value;
      break;
    case "rad":
      degrees = value * (180 / Math.PI);
      break;
    case "grad":
      degrees = value * 0.9;
      break;
    case "turn":
      degrees = value * 360;
      break;
    default:
      return null;
  }
  return Number.isFinite(degrees) ? degrees : null;
}

function normalizeOriginToken(token: string, allowKeywordsAndPercent: boolean): string | null {
  const lower = token.toLowerCase();
  if (
    allowKeywordsAndPercent &&
    (lower === "left" ||
      lower === "right" ||
      lower === "top" ||
      lower === "bottom" ||
      lower === "center")
  ) {
    return lower;
  }
  const match = ORIGIN_LENGTH_PATTERN.exec(token);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const formatted = formatTransformNumber(value);
  // RN's processTransformOrigin regex does not accept scientific notation.
  if (/[eE]/.test(formatted)) return null;
  const unit = match[2]?.toLowerCase();
  if (unit === "%") {
    return allowKeywordsAndPercent ? `${formatted}%` : null;
  }
  return value === 0 ? "0" : `${formatted}px`;
}

/**
 * Validates and normalizes a root `<svg>` `transform-origin` / `style.transformOrigin`
 * value into a string accepted by React Native's `processTransformOrigin` without throwing.
 */
export function sanitizeSvgRootTransformOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/);
  if (tokens.length < 1 || tokens.length > 3) return undefined;

  const isXKeyword = (token: string) => token === "left" || token === "right";
  const isYKeyword = (token: string) => token === "top" || token === "bottom";

  const first = normalizeOriginToken(tokens[0]!, true);
  if (first === null) return undefined;
  if (tokens.length === 1) return first;

  const second = normalizeOriginToken(tokens[1]!, true);
  if (second === null) return undefined;
  if (isYKeyword(first)) {
    if (!isXKeyword(second) && second !== "center") return undefined;
  } else if (isXKeyword(second)) {
    return undefined;
  }
  if (tokens.length === 2) return `${first} ${second}`;

  const third = normalizeOriginToken(tokens[2]!, false);
  if (third === null) return undefined;
  return `${first} ${second} ${third}`;
}

function splitTransformArgs(rawArgs: string): readonly string[] | null {
  const trimmed = rawArgs.trim();
  if (!trimmed || /^,|,$|,\s*,/.test(trimmed)) return null;
  return trimmed.split(/[\s,]+/);
}

/**
 * Normalizes a root `<svg>` `transform` value into a subset accepted by
 * `react-native-svg`'s `extractTransformSvgView` (`transformToRn.pegjs`) and
 * React Native's `processTransform`. Returns `undefined` for unsupported or
 * malformed values so callers can strip them instead of crashing render.
 */
export function sanitizeSvgRootTransform(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const input = raw.trim();
  if (!input || input.toLowerCase() === "none") return undefined;

  const normalized: string[] = [];
  let hasMatrix = false;
  let cursor = 0;

  while (cursor < input.length) {
    while (cursor < input.length && /[\s,]/.test(input[cursor]!)) {
      cursor += 1;
    }
    if (cursor >= input.length) break;

    const match = TRANSFORM_FN_PATTERN.exec(input.slice(cursor));
    if (!match) return undefined;
    cursor += match[0].length;

    const name = match[1]!;
    const args = splitTransformArgs(match[2]!);
    if (!args) return undefined;

    switch (name) {
      case "translate": {
        if (args.length !== 1 && args.length !== 2) return undefined;
        const x = parsePixelLength(args[0]!);
        const y = args.length === 2 ? parsePixelLength(args[1]!) : 0;
        if (x === null || y === null) return undefined;
        // Always emit two args: single-arg translate(x) makes transformToRn
        // output `{ translate: x }` (number), which violates RN's array invariant.
        normalized.push(`translate(${formatTransformNumber(x)}, ${formatTransformNumber(y)})`);
        break;
      }
      case "translateX": {
        if (args.length !== 1) return undefined;
        const x = parsePixelLength(args[0]!);
        if (x === null) return undefined;
        normalized.push(`translate(${formatTransformNumber(x)}, 0)`);
        break;
      }
      case "translateY": {
        if (args.length !== 1) return undefined;
        const y = parsePixelLength(args[0]!);
        if (y === null) return undefined;
        normalized.push(`translate(0, ${formatTransformNumber(y)})`);
        break;
      }
      case "scale": {
        if (args.length !== 1 && args.length !== 2) return undefined;
        const x = parseFiniteNumber(args[0]!);
        const y = args.length === 2 ? parseFiniteNumber(args[1]!) : null;
        if (x === null || (args.length === 2 && y === null)) return undefined;
        normalized.push(
          y === null
            ? `scale(${formatTransformNumber(x)})`
            : `scale(${formatTransformNumber(x)}, ${formatTransformNumber(y)})`,
        );
        break;
      }
      case "scaleX": {
        if (args.length !== 1) return undefined;
        const x = parseFiniteNumber(args[0]!);
        if (x === null) return undefined;
        normalized.push(`scale(${formatTransformNumber(x)}, 1)`);
        break;
      }
      case "scaleY": {
        if (args.length !== 1) return undefined;
        const y = parseFiniteNumber(args[0]!);
        if (y === null) return undefined;
        normalized.push(`scale(1, ${formatTransformNumber(y)})`);
        break;
      }
      case "rotate": {
        if (args.length === 1) {
          const deg = parseAngleDegrees(args[0]!);
          if (deg === null) return undefined;
          normalized.push(`rotate(${formatTransformNumber(deg)})`);
          break;
        }
        if (args.length === 3) {
          const deg = parseAngleDegrees(args[0]!);
          const cx = parsePixelLength(args[1]!);
          const cy = parsePixelLength(args[2]!);
          if (deg === null || cx === null || cy === null) return undefined;
          normalized.push(
            `rotate(${formatTransformNumber(deg)}, ${formatTransformNumber(cx)}, ${formatTransformNumber(cy)})`,
          );
          break;
        }
        return undefined;
      }
      case "rotateZ": {
        if (args.length !== 1) return undefined;
        const deg = parseAngleDegrees(args[0]!);
        if (deg === null) return undefined;
        normalized.push(`rotate(${formatTransformNumber(deg)})`);
        break;
      }
      case "skewX":
      case "skewY": {
        if (args.length !== 1) return undefined;
        const deg = parseAngleDegrees(args[0]!);
        if (deg === null) return undefined;
        normalized.push(`${name}(${formatTransformNumber(deg)})`);
        break;
      }
      case "matrix": {
        // transformToRn.pegjs only accepts a 9-element 2D matrix (standard 6-arg SVG
        // matrix throws SyntaxError) and RN forbids combining matrix with other transforms.
        if (args.length !== 9) return undefined;
        const values = args.map(parseFiniteNumber);
        if (values.some((v) => v === null)) return undefined;
        hasMatrix = true;
        normalized.push(`matrix(${values.map((v) => formatTransformNumber(v!)).join(", ")})`);
        break;
      }
      default:
        return undefined;
    }
  }

  if (normalized.length === 0 || (hasMatrix && normalized.length > 1)) {
    return undefined;
  }
  return normalized.join(" ");
}

function isPlainStyleObject(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalizes root `<svg>` `transform`, `transformOrigin`, and `style.opacity` so
 * `Svg.tsx` and Android's `BaseViewManagerDelegate` receive valid native prop types.
 */
export function sanitizeSvgRootAst(ast: JsxAST): JsxAST {
  const { props } = ast;
  if (!props) return ast;

  const rawStyle = props.style;
  const plainStyle = isPlainStyleObject(rawStyle) ? rawStyle : null;
  const hasStyleTransform = plainStyle !== null && "transform" in plainStyle;
  const hasPropTransform = "transform" in props && props.transform !== undefined;
  const hasStyleOpacity = plainStyle !== null && "opacity" in plainStyle;
  const hasStyleTransformOrigin = plainStyle !== null && "transformOrigin" in plainStyle;
  const hasPropTransformOrigin = "transformOrigin" in props && props.transformOrigin !== undefined;

  if (
    !hasStyleTransform &&
    !hasPropTransform &&
    !hasStyleOpacity &&
    !hasStyleTransformOrigin &&
    !hasPropTransformOrigin
  ) {
    return ast;
  }

  const nextProps: JsxAST["props"] = { ...props };
  const nextStyle = plainStyle ? { ...plainStyle } : {};

  if (hasStyleTransform || hasPropTransform) {
    // Match Svg.tsx / CSS specificity: inline style.transform overrides the attribute.
    const effectiveTransform = hasStyleTransform ? plainStyle.transform : props.transform;
    const sanitizedTransform = sanitizeSvgRootTransform(effectiveTransform);
    delete nextStyle.transform;
    if (sanitizedTransform !== undefined) {
      nextProps.transform = sanitizedTransform;
    } else {
      delete nextProps.transform;
    }
  }

  if (hasStyleOpacity) {
    // Inline style.opacity overrides attribute opacity; Svg.tsx runs extractOpacity on props.opacity.
    nextProps.opacity = plainStyle.opacity;
    delete nextStyle.opacity;
  }

  if (hasStyleTransformOrigin || hasPropTransformOrigin) {
    // Move transformOrigin into style so RN's processTransformOrigin converts it to an array.
    const effectiveOrigin = hasStyleTransformOrigin
      ? plainStyle.transformOrigin
      : props.transformOrigin;
    const sanitizedOrigin = sanitizeSvgRootTransformOrigin(effectiveOrigin);
    delete nextProps.transformOrigin;
    if (sanitizedOrigin !== undefined) {
      nextStyle.transformOrigin = sanitizedOrigin;
    } else {
      delete nextStyle.transformOrigin;
    }
  }

  if (Object.keys(nextStyle).length > 0) {
    nextProps.style = nextStyle;
  } else if (plainStyle !== null) {
    delete nextProps.style;
  }

  return { ...ast, props: nextProps };
}

interface SvgErrorBoundaryProps {
  readonly children: ReactNode;
  readonly resetKey?: unknown;
  readonly fallback?: ReactNode;
  readonly onError?: (error: unknown) => void;
}

interface SvgErrorBoundaryState {
  readonly failed: boolean;
  readonly resetKey: unknown;
}

/** Isolates render-time exceptions from `react-native-svg` so one bad SVG never crashes the screen. */
export class SvgErrorBoundary extends Component<SvgErrorBoundaryProps, SvgErrorBoundaryState> {
  override state: SvgErrorBoundaryState = {
    failed: false,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromProps(
    props: SvgErrorBoundaryProps,
    state: SvgErrorBoundaryState,
  ): SvgErrorBoundaryState | null {
    if (!Object.is(props.resetKey, state.resetKey)) {
      return { failed: false, resetKey: props.resetKey };
    }
    return null;
  }

  static getDerivedStateFromError(): Partial<SvgErrorBoundaryState> {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    this.props.onError?.(error);
  }

  override render() {
    if (this.state.failed) return this.props.fallback ?? null;
    return this.props.children;
  }
}
