const SVG_PREVIEW_LANGUAGES = new Set(["", "svg", "xml", "html", "tsx", "jsx"]);

const JSX_SVG_ATTR_MAP: Readonly<Record<string, string>> = {
  clipPath: "clip-path",
  clipRule: "clip-rule",
  colorInterpolationFilters: "color-interpolation-filters",
  dominantBaseline: "dominant-baseline",
  fillOpacity: "fill-opacity",
  fillRule: "fill-rule",
  floodColor: "flood-color",
  floodOpacity: "flood-opacity",
  fontFamily: "font-family",
  fontSize: "font-size",
  fontWeight: "font-weight",
  letterSpacing: "letter-spacing",
  markerEnd: "marker-end",
  markerMid: "marker-mid",
  markerStart: "marker-start",
  paintOrder: "paint-order",
  shapeRendering: "shape-rendering",
  stopColor: "stop-color",
  stopOpacity: "stop-opacity",
  strokeDasharray: "stroke-dasharray",
  strokeDashoffset: "stroke-dashoffset",
  strokeLinecap: "stroke-linecap",
  strokeLinejoin: "stroke-linejoin",
  strokeMiterlimit: "stroke-miterlimit",
  strokeOpacity: "stroke-opacity",
  strokeWidth: "stroke-width",
  textAnchor: "text-anchor",
  vectorEffect: "vector-effect",
};

const JSX_ATTR_NAMES = Object.keys(JSX_SVG_ATTR_MAP).join("|");
const JSX_SVG_ATTR_RE = new RegExp(`\\b(${JSX_ATTR_NAMES})(?=\\s*=)`, "g");
const JSX_STATIC_BRACE_RE = /=\s*\{\s*(?:(-?\d+(?:\.\d+)?)|"([^"]*)"|'([^']*)')\s*\}/g;

export function extractPreviewableSvg(code: string, language: string): string | null {
  if (!SVG_PREVIEW_LANGUAGES.has(language.trim().toLowerCase())) {
    return null;
  }
  const trimmed = code.trim();
  if (!/^<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) {
    return null;
  }

  let normalized = trimmed
    .replace(
      JSX_STATIC_BRACE_RE,
      (_match, num: string | undefined, dq: string | undefined, sq: string | undefined) => {
        const value = num ?? dq ?? sq ?? "";
        return `="${value.replaceAll('"', "&quot;")}"`;
      },
    )
    .replace(JSX_SVG_ATTR_RE, (attr) => JSX_SVG_ATTR_MAP[attr] ?? attr);

  // Bail out on dynamic JSX expressions such as `{...props}` or `width={size}`.
  if (/\{[^}]*\}/.test(normalized)) {
    return null;
  }

  if (!/\bxmlns\s*=/i.test(normalized.slice(0, normalized.indexOf(">") + 1))) {
    normalized = normalized.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  return normalized;
}
