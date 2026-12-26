import geistLatin from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?inline";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { registerClubZoomTransitionHandler, type ZoomOrigin } from "./clubZoomMode";

const RIPPLE_SPEED = 0.8;
const RIPPLE_BASE_DURATION_MS = 1340;
const HANDOFF_MS = 180;
const snapshotScale = () => Math.min(window.devicePixelRatio || 1, 2);
const WATER_MAP_WIDTH = 768;
const WATER_MAP_HEIGHT = 224;

let cachedWaterProfile: Uint8Array | null = null;

/**
 * Kobe 定稿清透版水波高度场（768×224 Bessel J0 色散表），原样保留物理参数与波形。
 */
function lakeProfile(): Uint8Array {
  if (cachedWaterProfile !== null) return cachedWaterProfile;
  const W = WATER_MAP_WIDTH;
  const H = WATER_MAP_HEIGHT;
  const N = 156;
  const step = 1.64 / W;
  const basis = new Float32Array(W * N);
  const height = new Float64Array(W);
  const map = new Uint8Array(W * H * 4);

  function J0(x: number): number {
    if (x < 9) {
      let a = 1;
      let b = 1;
      for (let j = 1; j < 22; j++) {
        b *= (-0.25 * x * x) / (j * j);
        a += b;
      }
      return a;
    }
    const u = x - 0.7853981633974483;
    const k = 1 / x;
    return (
      Math.sqrt((2 * k) / Math.PI) *
      (Math.cos(u) * (1 - 0.0703125 * k * k) + Math.sin(u) * k * (0.125 - 0.07324219 * k * k))
    );
  }

  for (let j = 0; j < N; j++) {
    const k = (j + 0.5) * 1.46;
    for (let i = 0; i < W; i++) basis[j * W + i] = J0(i * step * k);
  }

  for (let y = 0; y < H; y++) {
    height.fill(0);
    const time = (y / (H - 1)) * 1.08;
    for (let j = 0; j < N; j++) {
      const k = (j + 0.5) * 1.46;
      const omega = Math.sqrt(54.5 * k * (1 + (k / 66) ** 2));
      let drive = -Math.sin(omega * time) * Math.exp(-0.5 * (k * 0.016) ** 2);
      if (time > 0.176) {
        drive -= 0.33 * Math.sin(omega * (time - 0.176)) * Math.exp(-0.5 * (k * 0.015) ** 2);
      }
      const weight = ((drive * k) / omega) * Math.exp(-0.00019 * k * k * time);
      const base = j * W;
      for (let i = 0; i < W; i++) height[i] = height[i]! + weight * basis[base + i]!;
    }
    for (let i = 0; i < W; i++) {
      const l = height[Math.abs(i - 1)]!;
      const r = height[Math.min(i + 1, W - 1)]!;
      const h = height[i]!;
      const index = (y * W + i) * 4;
      const s = (r - l) / (2 * step);
      const c = (r + l - 2 * h) / (step * step);
      map[index] = 128 + Math.round(126 * Math.tanh(s / 158));
      map[index + 1] = 128 + Math.round(126 * Math.tanh(c / 10700));
      map[index + 2] = 128 + Math.round(126 * Math.tanh(h / 3.2));
      map[index + 3] = 255;
    }
  }

  cachedWaterProfile = map;
  return map;
}

const VERTEX_SHADER_SOURCE = `
attribute vec2 a;
varying vec2 uv;
void main(){
  uv = vec2(a.x, -a.y) * .5 + .5;
  gl_Position = vec4(a, 0., 1.);
}
`;

/**
 * Kobe 清透版双纹理折射水波 Shader（支持 dualTexture=1 双图折射与 dualTexture=0 浏览器透明波纹降级）。
 */
const FRAGMENT_SHADER_SOURCE = `
precision highp float;
varying vec2 uv;
uniform sampler2D air, sea, waterMap;
uniform float t, aspect, rev, dualTexture;
uniform vec2 center;

#define S smoothstep
#define sat(x) clamp(x, 0., 1.)

float hash(vec2 v){
  vec3 q = fract(vec3(v.xyx) * .1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise(vec2 v){
  vec2 a = floor(v), f = fract(v);
  f = f * f * (3. - 2. * f);
  return mix(
    mix(hash(a), hash(a + vec2(1., 0.)), f.x),
    mix(hash(a + vec2(0., 1.)), hash(a + 1.), f.x),
    f.y
  );
}
vec2 ar(){ return vec2(aspect, 1.); }
vec2 rot(vec2 p, float a){
  float c = cos(a), s = sin(a);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}
vec3 sampleUI(vec2 q, float w){
  q = clamp(q, vec2(.0001), vec2(.9999));
  return mix(texture2D(air, q).rgb, texture2D(sea, q).rgb, mix(w, 1. - w, rev));
}
float bell(float x){ return exp(-x * x); }
float seaHeight(vec2 p, float time){
  vec2 a = rot(p, .37);
  float n = noise(a * 1.35 + time * vec2(.31, -.17));
  vec2 b = rot(a * 2.12, -.81) + n * .86;
  n += .44 * noise(b + vec2(-.16, .31) * time);
  n += .17 * noise(rot(b, 1.21) * 2.6 - time * .28);
  n += .055 * noise(b * 5.2 + time * .31);
  return n;
}
vec2 normalWater(vec2 p, float time){
  float e = .012;
  float h = seaHeight(p, time);
  return vec2(seaHeight(p + vec2(e, 0.), time) - h, seaHeight(p + vec2(0., e), time) - h) / e;
}
vec3 exposeFrame(vec2 q, vec2 v, float page){
  vec3 c = sampleUI(q, page) * .32;
  c += .22 * (sampleUI(q - v * .41, page) + sampleUI(q + v * .41, page));
  c += .12 * (sampleUI(q - v * .82, page) + sampleUI(q + v * .82, page));
  return c;
}
vec3 liquid(vec3 printColor, vec2 point, vec2 slope, float v, float height, float density){
  float y = point.y + .55 + .18 * v;
  vec2 roof = vec2(point.x, .72) / (y + .16);
  vec2 sky = normalWater(roof * 1.42 + vec2(.0, .41 * v), .55 * v);
  float flicker = sat(.48 + .16 * sky.x - .22 * sky.y);
  float u = (point.x - .22 + .27 * y + .055 * height + .017 * slope.x) / (.56 + y);
  float shafts = .58 * noise(vec2(u * 8.2, v)) + .26 * noise(vec2(u * 21., .49 * v)) + .16 * noise(vec2(u * 58., v));
  float sun = exp(-1.58 * y - abs(u) * 1.73);
  vec3 aqua = mix(vec3(.17, .49, .62), vec3(.12, .31, .505), S(.1, 1.2, y));
  vec3 transmitted = printColor * aqua;
  transmitted += vec3(.37, .8, .94) * (.12 + shafts * .83) * sun * (.38 + .62 * printColor);
  transmitted += vec3(.48, .76, .80) * (flicker - .28) * exp(-y * 6.1) * 1.65;
  return mix(printColor, transmitted, density);
}

void main(){
  vec2 p = (uv - center) * ar();
  float reach = length(max(center, 1. - center) * ar());
  float r = length(p);
  vec2 radial = p / max(.00001, r);
  float time = t * (.91 + .09 * t);
  float scale = max(.76, reach / .92);
  vec2 pos = p / scale;
  float undulation = seaHeight(pos * 3.3 + vec2(time * .17, -.11 * time), .35 * time) - .8;
  float distanceToDrop = r / scale + .013 * undulation * S(.03, .39, r);
  vec2 profileUV = vec2(distanceToDrop / 1.64 + .5 / 768., (.5 + 223. * time) / 224.);
  vec3 wave = (texture2D(waterMap, profileUV).rgb * 255. - 128.) / 126.;
  float rest = S(.0, .057, t) * (1. - S(.714, .995, t)) * (1. + .23 * S(.17, .48, t));
  // Near the click, one travelling impulse moves the labels. Let the
  // dispersive lake profile take over outside the title area.
  float farField = S(.12, .26, distanceToDrop);
  float front = 1.19 * time - distanceToDrop;
  float impulse = bell(front / .046) * S(.0, .032, t);
  float slope = mix(.31 * impulse, wave.r * rest, farField);
  float curve = wave.g * rest * farField;
  float level = wave.b * rest * farField;
  vec2 micro = normalWater(pos * 3.3 + vec2(time * .17, -.11 * time), time * .35);
  vec2 normal = (radial + .028 * micro) * slope;
  float energy = sqrt(slope * slope + .47 * curve * curve + .24 * level * level);
  float facing = dot(normal, vec2(-.46, -.89));
  vec2 refl = pos * 3.72 + normal * .48 + vec2(.0, .14 * time);
  float sky = seaHeight(refl, .46 * time) - .79;
  float crest = bell((facing - .23 + sky * .13) * 12.) * max(.0, curve + .12 * energy);
  float shading = .126 * facing + .14 * curve + .125 * sky * energy;
  float glancing = pow(sat(.14 + 1.12 * facing + .34 * sky), 5.) * energy;
  float valley = bell((slope + .20) * 7.) * max(0., -curve);

  if (dualTexture > .5) {
    vec2 q = uv + (.017 * normal + .0013 * level * micro) / ar();
    float blendWidth = mix(.009, .06, farField);
    float transition = S(-blendWidth, blendWidth, front);
    vec3 c = exposeFrame(q, .0018 * curve * radial / ar(), transition);
    vec3 reflected = liquid(vec3(1.), p + .035 * normal, normal, time, sky, 1.);
    float sun = dot(reflected, vec3(.213, .715, .072));
    float light = shading + (.26 * sun - .225) * energy - .048 * valley + .28 * crest + .23 * glancing;
    float peak = max(max(c.r, c.g), c.b);
    float gain = 1. + max(-.31, light);
    gain = min(gain, 1. / max(peak, .001));
    gl_FragColor = vec4(c * gain, 1.);
  } else {
    float alpha = sat(energy * .45 + crest * .55 + glancing * .45) * (1. - S(.78, 1., t));
    vec3 tint = mix(vec3(.82, .91, 1.), vec3(1., 1., 1.), sat(crest + glancing));
    gl_FragColor = vec4(tint, alpha * .65);
  }
}
`;

const MAX_EXTERNAL_IMAGE_CACHE = 160;
const MAX_EXTERNAL_IMAGE_BYTES = 2 * 1024 * 1024;
const EXTERNAL_IMAGE_TIMEOUT_MS = 350;
const externalImageCache = new Map<string, string>();
const pendingImageReads = new Map<string, Promise<string | null>>();

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function readExternalImageDataUrl(url: string): Promise<string | null> {
  const pending = pendingImageReads.get(url);
  if (pending) return pending;
  const read = loadExternalImage(url).finally(() => pendingImageReads.delete(url));
  pendingImageReads.set(url, read);
  return read;
}

async function loadExternalImage(url: string): Promise<string | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  const cached = externalImageCache.get(url);
  if (cached) {
    externalImageCache.delete(url);
    externalImageCache.set(url, cached);
    return cached;
  }
  const readMedia = window.desktopBridge?.readMedia;
  if (typeof readMedia !== "function") return null;

  const result = await Promise.race([
    readMedia(url).catch(() => null),
    new Promise<null>((resolve) => {
      window.setTimeout(() => resolve(null), EXTERNAL_IMAGE_TIMEOUT_MS);
    }),
  ]);
  if (
    !result ||
    result.status < 200 ||
    result.status >= 300 ||
    !result.mimeType.toLowerCase().startsWith("image/") ||
    result.data.byteLength === 0 ||
    result.data.byteLength > MAX_EXTERNAL_IMAGE_BYTES
  ) {
    return null;
  }
  const mime = result.mimeType.split(";")[0]?.trim() || "image/png";
  const dataUrl = `data:${mime};base64,${bytesToBase64(result.data)}`;
  if (externalImageCache.size >= MAX_EXTERNAL_IMAGE_CACHE) {
    const oldest = externalImageCache.keys().next().value;
    if (oldest !== undefined) externalImageCache.delete(oldest);
  }
  externalImageCache.set(url, dataUrl);
  return dataUrl;
}

function cropNativeRectDataUrl(
  nativeImg: HTMLImageElement,
  rect: DOMRect,
  viewportWidth: number,
  viewportHeight: number,
): string | null {
  if (rect.width <= 0 || rect.height <= 0 || !nativeImg.naturalWidth || !nativeImg.naturalHeight) {
    return null;
  }
  const scaleX = nativeImg.naturalWidth / Math.max(1, viewportWidth);
  const scaleY = nativeImg.naturalHeight / Math.max(1, viewportHeight);
  const sx = Math.max(0, Math.round(rect.left * scaleX));
  const sy = Math.max(0, Math.round(rect.top * scaleY));
  const sw = Math.min(nativeImg.naturalWidth - sx, Math.max(1, Math.round(rect.width * scaleX)));
  const sh = Math.min(nativeImg.naturalHeight - sy, Math.max(1, Math.round(rect.height * scaleY)));
  if (sw <= 0 || sh <= 0) return null;
  const crop = document.createElement("canvas");
  crop.width = sw;
  crop.height = sh;
  const ctx = crop.getContext("2d");
  if (!ctx) return null;
  try {
    ctx.drawImage(nativeImg, sx, sy, sw, sh, 0, 0, sw, sh);
    return crop.toDataURL("image/jpeg", 0.9);
  } catch {
    return null;
  }
}

function snapshotStyles(): string {
  // SVG image documents cannot load the page’s web fonts from external URLs.
  const rules = [
    `@font-face{font-family:"Geist Variable";font-weight:100 900;src:url("${geistLatin}") format("woff2")}`,
  ];
  for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) {
    if (sheet.disabled) continue;
    try {
      for (const rule of sheet.cssRules) {
        if (rule instanceof CSSImportRule || rule instanceof CSSFontFaceRule) continue;
        rules.push(rule.cssText);
      }
    } catch {
      /* Cross-origin stylesheets cannot be serialized. */
    }
  }
  return (
    rules.join("\n") +
    "\n*{animation:none!important;transition:none!important}html,body{width:100%;height:100%;margin:0}"
  );
}

function warmVisibleAvatars() {
  for (const img of document.images) {
    const url = img.currentSrc;
    if (
      !url ||
      !img.naturalWidth ||
      !/^https?:/.test(url) ||
      new URL(url).origin === window.location.origin ||
      img.crossOrigin !== null ||
      externalImageCache.has(url) ||
      pendingImageReads.has(url)
    )
      continue;
    const rect = img.getBoundingClientRect();
    if (
      rect.width <= 0 ||
      rect.height <= 0 ||
      rect.width > 128 ||
      rect.height > 128 ||
      rect.bottom <= 0 ||
      rect.top >= innerHeight ||
      rect.right <= 0 ||
      rect.left >= innerWidth
    )
      continue;
    void readExternalImageDataUrl(url);
  }
}

// Render a detached page in SVG image mode so the live window can stay covered
// by the frozen "before" frame throughout the commit (0ms pre-ripple flash).
async function capturePage(
  cssText: string,
  nativeBackdrop: HTMLImageElement | null,
): Promise<string> {
  const width = window.innerWidth,
    height = window.innerHeight;
  const scale = snapshotScale();
  const page = document.documentElement.cloneNode(false) as HTMLElement;
  page.removeAttribute("data-club-zoom-switching");
  const body = document.body.cloneNode(true) as HTMLBodyElement;
  const css = document.createElement("style");
  css.textContent = cssText;
  const originals = document.body.querySelectorAll("*");
  const bitmap = document.createElement("canvas");
  const pendingExternalImages: Array<{ readonly copy: HTMLImageElement; readonly url: string }> =
    [];
  const replacements: Array<{ readonly copy: Element; readonly replacement: HTMLImageElement }> =
    [];

  body.querySelectorAll("*").forEach((copy, index) => {
    const node = originals[index];
    if (!node || copy.hasAttribute("data-club-zoom-ripple")) return;
    if (node instanceof HTMLImageElement && copy instanceof HTMLImageElement) {
      copy.removeAttribute("srcset");
      copy.removeAttribute("src");
      if (!node.naturalWidth || !node.clientWidth) return;
      bitmap.width = Math.min(node.naturalWidth, Math.ceil(node.clientWidth * scale));
      bitmap.height = Math.min(node.naturalHeight, Math.ceil(node.clientHeight * scale));
      try {
        bitmap.getContext("2d")?.drawImage(node, 0, 0, bitmap.width, bitmap.height);
        copy.src = bitmap.toDataURL();
      } catch {
        const srcUrl = node.currentSrc || node.getAttribute("src") || "";
        if (srcUrl) pendingExternalImages.push({ copy, url: srcUrl });
      }
    }
    if (
      node instanceof HTMLCanvasElement &&
      !node.hasAttribute("data-club-zoom-ripple") &&
      node.width > 0 &&
      node.height > 0 &&
      node.clientWidth > 0 &&
      node.clientHeight > 0
    ) {
      try {
        const dataUrl = node.toDataURL();
        const img = document.createElement("img");
        img.src = dataUrl;
        if (copy instanceof HTMLElement) img.className = copy.className;
        img.setAttribute("style", copy.getAttribute("style") ?? "");
        img.style.display = "block";
        replacements.push({ copy, replacement: img });
      } catch {
        /* Omit tainted canvases. */
      }
    }
    if (nativeBackdrop && node.tagName.toLowerCase() === "webview") {
      const rect = node.getBoundingClientRect();
      const dataUrl = cropNativeRectDataUrl(nativeBackdrop, rect, width, height);
      if (dataUrl) {
        const img = document.createElement("img");
        img.src = dataUrl;
        if (copy instanceof HTMLElement) img.className = copy.className;
        img.setAttribute("style", copy.getAttribute("style") ?? "");
        img.style.width = `${rect.width}px`;
        img.style.height = `${rect.height}px`;
        img.style.display = "block";
        img.style.objectFit = "fill";
        replacements.push({ copy, replacement: img });
      }
    }
    if (node instanceof HTMLInputElement && copy instanceof HTMLInputElement) {
      copy.removeAttribute("value");
      if (node.type !== "password" && node.type !== "hidden")
        copy.setAttribute("value", node.value);
    }
    if (node instanceof HTMLTextAreaElement) copy.textContent = node.value;
    if ((node.scrollTop || node.scrollLeft) && getComputedStyle(node).display !== "contents") {
      for (const child of copy.children) {
        if (child instanceof HTMLElement)
          child.style.translate = `${-node.scrollLeft}px ${-node.scrollTop}px`;
      }
    }
  });

  if (pendingExternalImages.length > 0) {
    const uniqueUrls = [...new Set(pendingExternalImages.map((entry) => entry.url))];
    const resolved = new Map<string, string | null>(
      await Promise.all(
        uniqueUrls.map(async (url) => [url, await readExternalImageDataUrl(url)] as const),
      ),
    );
    for (const entry of pendingExternalImages) {
      const dataUrl = resolved.get(entry.url);
      if (dataUrl) entry.copy.src = dataUrl;
    }
  }
  for (const { copy, replacement } of replacements) {
    copy.replaceWith(replacement);
  }

  body
    .querySelectorAll(
      "script,style,link,iframe,webview,object,embed,canvas,video,audio,source,[data-club-zoom-ripple]",
    )
    .forEach((node) => node.remove());
  page.append(css, body);
  const markup = new XMLSerializer().serializeToString(page);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><foreignObject width="${width}" height="${height}">${markup}</foreignObject></svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

function loadDataUrlImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

interface WebGlPipeline {
  readonly gl: WebGLRenderingContext;
  readonly dispose: () => void;
  readonly program: WebGLProgram;
  readonly airTex: WebGLTexture;
  readonly seaTex: WebGLTexture;
  readonly uniforms: {
    readonly center: WebGLUniformLocation | null;
    readonly t: WebGLUniformLocation | null;
    readonly aspect: WebGLUniformLocation | null;
    readonly rev: WebGLUniformLocation | null;
    readonly dualTexture: WebGLUniformLocation | null;
  };
}

function initWebGlPipeline(canvas: HTMLCanvasElement): WebGlPipeline | null {
  const gl = canvas.getContext("webgl", {
    alpha: true,
    antialias: false,
    premultipliedAlpha: false,
  });
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };

  const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
  const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
  const program = gl.createProgram();
  if (!vs || !fs || !program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    gl.deleteProgram(program);
    return null;
  }

  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const attr = gl.getAttribLocation(program, "a");
  gl.enableVertexAttribArray(attr);
  gl.vertexAttribPointer(attr, 2, gl.FLOAT, false, 0, 0);

  const createTex = (unit: number, uniformName: string) => {
    const tex = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // The browser fallback uses the same program without captured frames.
    if (unit < 2)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.uniform1i(gl.getUniformLocation(program, uniformName), unit);
    return tex;
  };

  const airTex = createTex(0, "air");
  const seaTex = createTex(1, "sea");
  const waterTex = createTex(2, "waterMap");
  gl.activeTexture(gl.TEXTURE2);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    WATER_MAP_WIDTH,
    WATER_MAP_HEIGHT,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    lakeProfile(),
  );

  return {
    gl,
    dispose() {
      gl.deleteTexture(airTex);
      gl.deleteTexture(seaTex);
      gl.deleteTexture(waterTex);
      gl.deleteBuffer(buffer);
      gl.useProgram(null);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
    program,
    airTex,
    seaTex,
    uniforms: {
      center: gl.getUniformLocation(program, "center"),
      t: gl.getUniformLocation(program, "t"),
      aspect: gl.getUniformLocation(program, "aspect"),
      rev: gl.getUniformLocation(program, "rev"),
      dualTexture: gl.getUniformLocation(program, "dualTexture"),
    },
  };
}

export function ClubZoomRippleTransition() {
  const [active, setActive] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pipelineRef = useRef<WebGlPipeline | null>(null);
  const rafRef = useRef<number>(0);
  const seqRef = useRef<number>(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 挂载全局 Zoom 水波转场处理器并监听窗口尺寸变化以安全清理 WebGL rAF。
  useEffect(() => {
    let cover: HTMLImageElement | null = null;
    const clearCover = () => {
      cover?.remove();
      cover = null;
    };
    const clearSwitching = () => {
      document.documentElement.removeAttribute("data-club-zoom-switching");
    };
    const stopAnimation = () => {
      clearSwitching();
      clearCover();
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      setActive(false);
    };

    let capturing = false;
    let pendingCommit: (() => void) | null = null;
    const handleTransition = async (
      nextEnabled: boolean,
      commit: () => void,
      origin?: ZoomOrigin,
    ) => {
      clearSwitching();
      clearCover();
      const token = ++seqRef.current;
      capturing = true;
      pendingCommit = commit;
      if (canvasRef.current) canvasRef.current.hidden = true;
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;

      const reducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reducedMotion || typeof window === "undefined") {
        pendingCommit = null;
        capturing = false;
        commit();
        setActive(false);
        return;
      }

      // If an Electron <webview> (Preview panel) is visible, capture one native frame
      // while the screen is still untouched so its pixels survive in the SVG snapshots.
      let nativeBackdrop: HTMLImageElement | null = null;
      const hasVisibleWebview = Array.from(document.querySelectorAll("webview")).some((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (hasVisibleWebview && typeof window.desktopBridge?.captureWindowSnapshot === "function") {
        const nativeUrl = await window.desktopBridge.captureWindowSnapshot().catch(() => null);
        if (token !== seqRef.current) return;
        nativeBackdrop = nativeUrl ? await loadDataUrlImage(nativeUrl) : null;
        if (token !== seqRef.current) return;
      }

      const cssText = snapshotStyles();
      const beforeUrl = await capturePage(cssText, nativeBackdrop).catch(() => null);
      if (token !== seqRef.current) return;
      const beforeImg = beforeUrl ? await loadDataUrlImage(beforeUrl) : null;
      if (token !== seqRef.current) return;

      // Freeze the old frame on top of the viewport across BOTH Electron and Web so the
      // new UI and list update never flash on screen before the water ripple begins.
      if (beforeImg) {
        cover = beforeImg;
        cover.setAttribute("data-club-zoom-ripple", "");
        cover.alt = "";
        cover.style.cssText =
          "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:100";
        document.body.append(cover);
      }

      document.documentElement.setAttribute("data-club-zoom-switching", "");
      let afterImg: HTMLImageElement | null = null;
      try {
        flushSync(() => {
          pendingCommit = null;
          commit();
        });

        if (beforeImg) {
          await nextAnimationFrame();
          if (token !== seqRef.current) return;
          const afterUrl = await capturePage(cssText, nativeBackdrop).catch(() => null);
          if (token !== seqRef.current) return;
          afterImg = afterUrl ? await loadDataUrlImage(afterUrl) : null;
          if (token !== seqRef.current) return;
        }
      } finally {
        if (token === seqRef.current) clearSwitching();
      }

      capturing = false;
      const canvas = canvasRef.current;
      if (!canvas) {
        clearCover();
        setActive(false);
        return;
      }

      const width = Math.max(1, window.innerWidth);
      const height = Math.max(1, window.innerHeight);
      const dpr = snapshotScale();
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);

      if (!pipelineRef.current || pipelineRef.current.gl.canvas !== canvas) {
        pipelineRef.current = initWebGlPipeline(canvas);
      }
      const pipeline = pipelineRef.current;
      if (!pipeline) {
        clearCover();
        setActive(false);
        return;
      }

      const { gl, airTex, seaTex, uniforms } = pipeline;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(uniforms.center, origin?.x ?? 0.5, origin?.y ?? 0.5);

      let useDualTexture = beforeImg !== null && afterImg !== null;
      if (beforeImg !== null && afterImg !== null) {
        try {
          // Keep the SVG viewport in CSS pixels. Rasterize at the target resolution
          // so viewport-relative layout stays fixed even on Retina displays.
          const raster = document.createElement("canvas");
          raster.width = canvas.width;
          raster.height = canvas.height;
          const ctx = raster.getContext("2d");
          const upload = (unit: number, texture: WebGLTexture, img: HTMLImageElement) => {
            if (ctx) {
              ctx.clearRect(0, 0, canvas.width, canvas.height);
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            }
            gl.activeTexture(unit);
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ctx?.canvas ?? img);
          };
          upload(gl.TEXTURE0, airTex, nextEnabled ? beforeImg : afterImg);
          upload(gl.TEXTURE1, seaTex, nextEnabled ? afterImg : beforeImg);
        } catch {
          useDualTexture = false;
        }
      }

      let progress = 0;
      let prevTime = 0;

      const tick = (now: number) => {
        if (token !== seqRef.current) return;
        if (prevTime > 0) {
          progress = Math.min(
            1,
            progress + ((now - prevTime) * RIPPLE_SPEED) / RIPPLE_BASE_DURATION_MS,
          );
        }
        prevTime = now;
        const remainingMs = ((1 - progress) * RIPPLE_BASE_DURATION_MS) / RIPPLE_SPEED;
        const alpha = Math.min(1, remainingMs / HANDOFF_MS);
        canvas.style.opacity = String(alpha * alpha * (3 - 2 * alpha));

        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uniforms.t, progress);
        gl.uniform1f(uniforms.aspect, canvas.width / canvas.height);
        gl.uniform1f(uniforms.rev, nextEnabled ? 0 : 1);
        gl.uniform1f(uniforms.dualTexture, useDualTexture ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        if (progress < 1) {
          rafRef.current = requestAnimationFrame(tick);
        } else {
          rafRef.current = 0;
          setActive(false);
        }
      };

      tick(performance.now());
      canvas.hidden = false;
      clearCover();
      setActive(true);
    };

    const unregister = registerClubZoomTransitionHandler((nextEnabled, commit, origin) => {
      void handleTransition(nextEnabled, commit, origin);
    });

    const onResize = () => {
      if (rafRef.current !== 0 || capturing) {
        seqRef.current += 1;
        pendingCommit?.();
        pendingCommit = null;
        capturing = false;
        stopAnimation();
      }
    };
    let warmTimer: number | undefined;
    const onPointerEnter = (event: PointerEvent) => {
      if (
        warmTimer !== undefined ||
        !window.desktopBridge?.readMedia ||
        !(event.target instanceof Element) ||
        !event.target.matches("[data-club-zoom-toggle]") ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        return;
      warmTimer = window.setTimeout(() => {
        warmTimer = undefined;
        warmVisibleAvatars();
      }, 0);
    };
    document.addEventListener("pointerenter", onPointerEnter, true);
    window.addEventListener("resize", onResize);

    return () => {
      clearSwitching();
      clearCover();
      unregister();
      pipelineRef.current?.dispose();
      pipelineRef.current = null;
      document.removeEventListener("pointerenter", onPointerEnter, true);
      window.clearTimeout(warmTimer);
      window.removeEventListener("resize", onResize);
      seqRef.current += 1;
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      hidden={!active}
      aria-hidden="true"
      data-club-zoom-ripple=""
      className="pointer-events-none fixed inset-0 z-100 h-dvh w-dvw"
    />
  );
}
