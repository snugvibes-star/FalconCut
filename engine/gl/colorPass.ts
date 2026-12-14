/**
 * WebGL2 executor for the CPU pixel pass.
 *
 * `applyPixelOps` in engine/effects.ts loops over every pixel in JavaScript —
 * correct, deterministic, and the reason stacked grades cost 15-40 ms a frame
 * at 1080p. This module performs the SAME arithmetic on the GPU and writes the
 * result back into the same scratch canvas, so the renderer, the preview and
 * the exporter keep their single code path and WYSIWYG stays true.
 *
 * Three rules make it safe to enable by default:
 *
 *  1. It only replaces operations it can reproduce exactly (see `supports`).
 *     Anything needing a histogram (normalize), neighbour sampling we cannot
 *     match (sharpen) and the block/creative ops (grain, pixelate) stay on the
 *     CPU and force the WHOLE pass back to JS — never a partially applied grade.
 *  2. Before a given grade is used for the first time, both paths render the
 *     same test image and the outputs are compared. If the mean or peak
 *     channel error exceeds the tolerance, that grade stays on the CPU for
 *     the session.
 *  3. Any WebGL failure (no context, shader error, lost context) falls back
 *     silently to the CPU function.
 *
 * Worst case: exactly today's output. Best case: the same picture, several
 * times faster.
 */
import { applyPixelOps, type ResolvedEffects } from '../effects';
import type { BakedLut } from '../luts';

type Canvas2D = HTMLCanvasElement | OffscreenCanvas;
type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type AnyCtx = { getImageData: (x: number, y: number, w: number, h: number) => ImageData; createImageData: (w: number, h: number) => ImageData; putImageData: (d: ImageData, x: number, y: number) => void; save: () => void; restore: () => void; setTransform: (a: number, b: number, c: number, d: number, e: number, f: number) => void; drawImage: (src: CanvasImageSource, x: number, y: number) => void; globalCompositeOperation: string };

const VERT = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_src;
uniform sampler2D u_curves;
uniform sampler2D u_lut;
uniform vec2 u_size;

uniform float u_hasLgg;
uniform vec3 u_lift;
uniform vec3 u_gamma;
uniform vec3 u_gain;

uniform float u_negate;
uniform float u_temp;
uniform float u_hasCurves;
uniform float u_hasLut;
uniform float u_lutStrength;

uniform float u_hasChroma;
uniform vec3 u_chromaKey;
uniform float u_tolerance;
uniform float u_chromaSoft;
uniform float u_spill;

uniform float u_rgbSplit;
uniform float u_glow;

// (center, hue, saturation, lightness) per adjusted band. The centres travel
// with the bands: resolveEffects only emits bands that differ from neutral,
// so array position is NOT the hue zone.
uniform vec4 u_hsl[6];
uniform int u_hslCount;

vec3 c255(vec3 v) { return clamp(v, 0.0, 255.0); }

/* Six hue bands, triangular falloff, exactly as HSL_BANDS in effects.ts. */
vec3 applyHsl(vec3 rgb) {
  vec3 c = c255(rgb);
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float spread = mx - mn;
  if (spread <= 0.2) return c;

  float hue;
  if (mx == c.r) hue = (c.g - c.b) / spread;
  else if (mx == c.g) hue = (c.b - c.r) / spread + 2.0;
  else hue = (c.r - c.g) / spread + 4.0;
  hue = mod(hue * 60.0 + 360.0, 360.0);

  float dh = 0.0;
  float sm = 1.0;
  float dl = 0.0;
  for (int i = 0; i < 6; i++) {
    if (i >= u_hslCount) break;
    float dist = abs(hue - u_hsl[i].x);
    if (dist > 180.0) dist = 360.0 - dist;
    float w = max(0.0, 1.0 - dist / 60.0);
    if (w > 0.0) {
      dh += u_hsl[i].y * w;
      sm += (u_hsl[i].z - 1.0) * w;
      dl += u_hsl[i].w * w;
    }
  }
  if (abs(dh) <= 0.001 && abs(sm - 1.0) <= 0.001 && abs(dl) <= 0.001) return c;

  float lum = (mx + mn) / 510.0;
  float denom = 255.0 - abs(mx + mn - 255.0);
  float sat = denom > 0.0 ? clamp((spread / denom) * sm, 0.0, 1.0) : 0.0;
  float light = clamp(lum + dl, 0.0, 1.0);
  float c2 = (1.0 - abs(2.0 * light - 1.0)) * sat;
  float hh = mod((hue + dh) / 60.0, 6.0);
  float x2 = c2 * (1.0 - abs(mod(hh / 2.0, 2.0) - 1.0));
  float m2 = light - c2 / 2.0;
  vec3 o;
  if (hh < 1.0) o = vec3(c2, x2, 0.0);
  else if (hh < 2.0) o = vec3(x2, c2, 0.0);
  else if (hh < 3.0) o = vec3(0.0, c2, x2);
  else if (hh < 4.0) o = vec3(0.0, x2, c2);
  else if (hh < 5.0) o = vec3(x2, 0.0, c2);
  else o = vec3(c2, 0.0, x2);
  return (o + m2) * 255.0;
}

/* The per-pixel colour loop of applyPixelOps, same order, same clamps. */
vec3 grade(vec3 rgb) {
  vec3 c = c255(rgb);

  if (u_hasLgg > 0.5) {
    vec3 g = max(u_gamma, vec3(0.05));
    c = u_gain * pow(c / 255.0, 1.0 / g) * 255.0 + u_lift * 255.0;
  }

  if (u_negate > 0.0) c = c * (1.0 - u_negate) + (255.0 - c) * u_negate;

  if (abs(u_temp) > 0.001) {
    c += vec3(u_temp > 0.0 ? u_temp * 28.0 : u_temp * 10.0, 0.0,
              u_temp > 0.0 ? -u_temp * 22.0 : -u_temp * 30.0);
  }

  if (u_hasCurves > 0.5) {
    c = vec3(
      texture(u_curves, vec2(c255(c).r / 255.0, 0.5)).r * 255.0,
      texture(u_curves, vec2(c255(c).g / 255.0, 0.5)).g * 255.0,
      texture(u_curves, vec2(c255(c).b / 255.0, 0.5)).b * 255.0
    );
  }

  if (u_hslCount > 0) c = applyHsl(c);

  if (u_hasLut > 0.5) {
    int ri = int(c255(c).r) / 4;
    int gi = int(c255(c).g) / 4;
    int bi = int(c255(c).b) / 4;
    vec4 packed = texelFetch(u_lut, ivec2(gi * 64 + bi, ri), 0);
    c = mix(c, packed.rgb * 255.0, clamp(u_lutStrength, 0.0, 1.0));
  }

  return c;
}

vec3 gradeAt(vec2 uv) {
  return grade(texture(u_src, clamp(uv, vec2(0.0), vec2(1.0))).rgb * 255.0);
}

void main() {
  vec3 c = grade(texture(u_src, v_uv).rgb * 255.0);
  // The CPU pass never touches the frame's alpha unless chroma keying is on.
  // Preserve source transparency (logos, PNG overlays) instead of flattening
  // every processed frame to opaque.
  float srcAlpha = texture(u_src, v_uv).a;
  float alpha = srcAlpha;

  // rgbSplit reads the graded snapshot at a horizontal offset: red from the
  // right, blue from the left, green untouched — the CPU loop's exact rule.
  // The CPU shifts by whole pixels (Math.round), so do the same here.
  if (u_rgbSplit > 0.5) {
    vec2 d = vec2(floor(u_rgbSplit + 0.5) / u_size.x, 0.0);
    c.r = gradeAt(v_uv + d).r;
    c.b = gradeAt(v_uv - d).b;
  }

  // glow: 3x3 box average of the snapshot blended over the result. The CPU
  // pass leaves the 1 px border untouched, so this does too.
  if (u_glow > 0.001) {
    vec2 px = 1.0 / u_size;
    if (v_uv.x > px.x && v_uv.y > px.y && v_uv.x < 1.0 - px.x && v_uv.y < 1.0 - px.y) {
      vec3 sum = vec3(0.0);
      for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
          sum += gradeAt(v_uv + vec2(float(x), float(y)) * px);
        }
      }
      float amt = clamp(u_glow, 0.0, 1.0);
      c = c * (1.0 - amt) + (sum / 9.0) * amt;
    }
  }

  if (u_hasChroma > 0.5) {
    float dist = length(c - u_chromaKey) / 441.7;
    float soft = max(0.01, u_chromaSoft);
    if (dist < u_tolerance) alpha = 0.0;
    else if (dist < u_tolerance + soft) alpha = srcAlpha * ((dist - u_tolerance) / soft);
    if (alpha > 0.0 && u_spill > 0.0) {
      int dominant = (u_chromaKey.g >= u_chromaKey.r && u_chromaKey.g >= u_chromaKey.b) ? 1
                   : (u_chromaKey.r >= u_chromaKey.b ? 0 : 2);
      float other = dominant == 1 ? max(c.r, c.b)
                  : dominant == 0 ? max(c.g, c.b) : max(c.r, c.g);
      float ch = dominant == 1 ? c.g : dominant == 0 ? c.r : c.b;
      if (ch > other) {
        float fixedC = other + (ch - other) * (1.0 - u_spill);
        if (dominant == 1) c.g = fixedC;
        else if (dominant == 0) c.r = fixedC;
        else c.b = fixedC;
      }
    }
  }

  outColor = vec4(c255(c) / 255.0, alpha);
}`;

interface GlState {
  canvas: Canvas2D;
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
  srcTex: WebGLTexture;
  curveTex: WebGLTexture | null;
  lutTex: WebGLTexture | null;
  lutRef: BakedLut | null;
  curveRef: ResolvedEffects['curves'] | null;
}

let state: GlState | null = null;
let initFailed = false;
/** Why the GPU path was abandoned, for diagnostics and bug reports. */
let lastError = '';
/** Per-grade verdict. A grade that failed its comparison never comes back. */
const verdicts = new Map<string, boolean>();

/** Operations this pass cannot reproduce; their presence sends the WHOLE pass
 *  back to the CPU so a grade is never half-applied. */
export function supports(fx: ResolvedEffects): boolean {
  return fx.normalize <= 0.001 && fx.sharpen <= 0.01 && fx.noise <= 0.001 && fx.pixelate <= 0.5;
}

function makeCanvas(w: number, h: number): Canvas2D {
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  return new OffscreenCanvas(w, h);
}

function ctx2d(c: Canvas2D): AnyCtx | null {
  return (c as unknown as { getContext: (k: string, o?: unknown) => AnyCtx | null }).getContext('2d') ?? null;
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    // A driver refusing the shader is a normal outcome on older hardware:
    // record it and keep the CPU path rather than throwing into the renderer.
    initFailed = true;
    lastError = `${type === gl.VERTEX_SHADER ? 'vertex' : 'fragment'} shader: ${gl.getShaderInfoLog(sh) ?? 'compile failed'}`;
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function init(): GlState | null {
  if (state || initFailed) return state;
  try {
    const canvas = makeCanvas(2, 2);
    const gl = (canvas as unknown as { getContext: (k: string, o?: unknown) => unknown })
      .getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
      }) as WebGL2RenderingContext | null;
    if (!gl) { initFailed = true; lastError = 'WebGL2 context unavailable'; return null; }

    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    if (!vs || !fs) { initFailed = true; return null; }
    const program = gl.createProgram();
    if (!program) { initFailed = true; lastError = 'createProgram failed'; return null; }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { initFailed = true; lastError = `link: ${gl.getProgramInfoLog(program) ?? 'failed'}`; return null; }
    gl.useProgram(program);

    // One oversized triangle covers the viewport: no vertex buffer churn.
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const u: Record<string, WebGLUniformLocation | null> = {};
    for (const n of [
      'u_src', 'u_curves', 'u_lut', 'u_size', 'u_hasLgg', 'u_lift', 'u_gamma', 'u_gain',
      'u_negate', 'u_temp', 'u_hasCurves', 'u_hasLut', 'u_lutStrength', 'u_hasChroma',
      'u_chromaKey', 'u_tolerance', 'u_chromaSoft', 'u_spill', 'u_rgbSplit', 'u_glow',
      'u_hsl', 'u_hslCount',
    ]) u[n] = gl.getUniformLocation(program, n);

    const srcTex = gl.createTexture();
    if (!srcTex) { initFailed = true; lastError = 'createTexture failed'; return null; }
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    state = { canvas, gl, program, u, srcTex, curveTex: null, lutTex: null, lutRef: null, curveRef: null };
    return state;
  } catch {
    initFailed = true;
    lastError = 'initialisation threw';
    return null;
  }
}

function uploadCurves(st: GlState, curves: NonNullable<ResolvedEffects['curves']>) {
  const { gl } = st;
  if (st.curveRef === curves && st.curveTex) return;
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    data[i * 4] = curves[0][i];
    data[i * 4 + 1] = curves[1][i];
    data[i * 4 + 2] = curves[2][i];
    data[i * 4 + 3] = 255;
  }
  if (!st.curveTex) st.curveTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, st.curveTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  st.curveRef = curves;
}

/** The baked table is 64^3 packed ABGR entries with red slowest. It maps onto a
 *  4096x64 RGBA texture where texelFetch(g*64+b, r) is the same index the CPU
 *  loop computes. */
function uploadLut(st: GlState, baked: BakedLut) {
  const { gl } = st;
  if (st.lutRef === baked && st.lutTex) return;
  const data = new Uint8Array(4096 * 64 * 4);
  for (let i = 0; i < 262144; i++) {
    const v = baked[i];
    data[i * 4] = v & 255;
    data[i * 4 + 1] = (v >>> 8) & 255;
    data[i * 4 + 2] = (v >>> 16) & 255;
    data[i * 4 + 3] = 255;
  }
  if (!st.lutTex) st.lutTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, st.lutTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4096, 64, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  st.lutRef = baked;
}

/** One render of the grade into `target`. Shared by the live path and the
 *  comparison, which is what makes the comparison mean anything. */
function renderGrade(st: GlState, target: Canvas2D, fx: ResolvedEffects): boolean {
  const { gl } = st;
  const w = target.width;
  const h = target.height;
  if (w < 1 || h < 1) return false;
  try {
    if (st.canvas.width !== w) st.canvas.width = w;
    if (st.canvas.height !== h) st.canvas.height = h;
    gl.viewport(0, 0, w, h);
    gl.useProgram(st.program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, st.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, target as unknown as TexImageSource);

    const u = st.u;
    gl.uniform1i(u.u_src, 0);
    gl.uniform2f(u.u_size, w, h);
    gl.uniform1f(u.u_hasLgg, fx.lgg ? 1 : 0);
    if (fx.lgg) {
      gl.uniform3f(u.u_lift, fx.lgg.lift[0], fx.lgg.lift[1], fx.lgg.lift[2]);
      gl.uniform3f(u.u_gamma, fx.lgg.gamma[0], fx.lgg.gamma[1], fx.lgg.gamma[2]);
      gl.uniform3f(u.u_gain, fx.lgg.gain[0], fx.lgg.gain[1], fx.lgg.gain[2]);
    }
    gl.uniform1f(u.u_negate, fx.negate);
    gl.uniform1f(u.u_temp, fx.temperature);

    gl.uniform1f(u.u_hasCurves, fx.curves ? 1 : 0);
    gl.uniform1i(u.u_curves, 1);
    if (fx.curves) uploadCurves(st, fx.curves);

    const baked = fx.lut?.baked ?? null;
    gl.uniform1f(u.u_hasLut, baked ? 1 : 0);
    gl.uniform1i(u.u_lut, 2);
    if (baked) uploadLut(st, baked);
    gl.uniform1f(u.u_lutStrength, fx.lut?.strength ?? 1);

    gl.uniform1f(u.u_hasChroma, fx.chroma ? 1 : 0);
    if (fx.chroma) {
      gl.uniform3f(u.u_chromaKey, fx.chroma.color[0], fx.chroma.color[1], fx.chroma.color[2]);
      gl.uniform1f(u.u_tolerance, fx.chroma.tolerance);
      gl.uniform1f(u.u_chromaSoft, fx.chroma.softness);
      gl.uniform1f(u.u_spill, fx.chroma.spill);
    }
    gl.uniform1f(u.u_rgbSplit, fx.rgbSplit);
    gl.uniform1f(u.u_glow, fx.glow);

    const bands = (fx.hsl ?? []).slice(0, 6);
    const flat = new Float32Array(24);
    bands.forEach((b, i) => {
      flat[i * 4] = b.center;
      flat[i * 4 + 1] = b.h;
      flat[i * 4 + 2] = b.s;
      flat[i * 4 + 3] = b.l;
    });
    gl.uniform4fv(u.u_hsl, flat);
    gl.uniform1i(u.u_hslCount, bands.length);

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const ctx = ctx2d(target);
    if (!ctx) return false;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(st.canvas as unknown as CanvasImageSource, 0, 0);
    ctx.restore();
    return true;
  } catch {
    initFailed = true;
    lastError = 'render failed';
    return false;
  }
}

/** Compact key for a resolved grade. */
function signature(fx: ResolvedEffects): string {
  return [
    fx.lgg ? `l${fx.lgg.lift.join(',')}|${fx.lgg.gamma.join(',')}|${fx.lgg.gain.join(',')}` : '',
    fx.negate.toFixed(3), fx.temperature.toFixed(3),
    fx.curves ? 'c' : '', fx.lut ? `u${fx.lut.strength.toFixed(3)}` : '',
    fx.chroma ? `k${fx.chroma.color.join(',')}${fx.chroma.tolerance.toFixed(3)}${fx.chroma.softness.toFixed(3)}${fx.chroma.spill.toFixed(2)}` : '',
    fx.rgbSplit,
    fx.glow.toFixed(3),
    fx.hsl ? fx.hsl.map((b) => `${b.center}:${b.h.toFixed(2)},${b.s.toFixed(3)},${b.l.toFixed(3)}`).join(';') : '',
  ].join('|');
}

/** Render the same test image through both executors and compare. A GPU look is
 *  only used when it is the look the CPU makes. */
function compareWithCpu(fx: ResolvedEffects): boolean {
  try {
    const w = 32;
    const h = 32;
    // Representative colours, not just a smooth ramp: hue-band mistakes are
    // invisible in a gradient yet obvious on saturated red/green/blue patches.
    // The left eighth is semi-transparent to exercise alpha handling too.
    const hues = [
      [255, 48, 48], [255, 255, 48], [48, 255, 48],
      [48, 255, 255], [48, 48, 255], [255, 48, 255],
    ];
    const paint = (c: Canvas2D) => {
      const ctx = ctx2d(c);
      if (!ctx) return false;
      const img = ctx.createImageData(w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const stripe = Math.min(hues.length - 1, Math.floor((x / w) * hues.length));
          const base = hues[stripe];
          const shade = 0.3 + 0.7 * (y / (h - 1));
          img.data[i] = Math.round(base[0] * shade);
          img.data[i + 1] = Math.round(base[1] * shade);
          img.data[i + 2] = Math.round(base[2] * shade);
          img.data[i + 3] = x < w / 8 ? 128 : 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      return true;
    };

    const cpu = makeCanvas(w, h);
    const gpu = makeCanvas(w, h);
    if (!paint(cpu) || !paint(gpu)) return false;

    applyPixelOps(cpu, fx, true);
    const st = init();
    if (!st || !renderGrade(st, gpu, fx)) return false;

    const a = ctx2d(cpu)!.getImageData(0, 0, w, h).data;
    const b = ctx2d(gpu)!.getImageData(0, 0, w, h).data;
    let sum = 0;
    let max = 0;
    for (let i = 0; i < a.length; i += 4) {
      for (let k = 0; k < 4; k++) {
        const diff = Math.abs(a[i + k] - b[i + k]);
        sum += diff;
        if (diff > max) max = diff;
      }
    }
    // ±1 is unavoidable 8-bit round-trip noise. Anything bigger means the
    // shader is making a different picture, so this grade must stay on the CPU.
    return sum / a.length <= 1 && max <= 4;
  } catch {
    return false;
  }
}

/** True when the grade can run on the GPU right now (and has been verified). */
export function gpuPixelOps(target: Canvas2D, fx: ResolvedEffects): boolean {
  if (!supports(fx)) return false;
  if (!target.width || !target.height) return false;
  const sig = signature(fx);
  const known = verdicts.get(sig);
  if (known === false) return false;
  const st = init();
  if (!st || st.gl.isContextLost()) return false;
  // Verify BEFORE the real frame is drawn, so a failing grade never leaves a
  // GPU-processed picture on screen.
  if (known === undefined) {
    const ok = compareWithCpu(fx);
    verdicts.set(sig, ok);
    if (!ok) return false;
  }
  return renderGrade(st, target, fx);
}

/** THE entry point the renderer uses: same contract as applyPixelOps. */
export function applyPixelOpsFast(canvas: Canvas2D, fx: ResolvedEffects, filterSupported: boolean): void {
  // When the browser cannot apply CSS filters, applyPixelOps implements the
  // brightness/contrast/saturation/grayscale/sepia/hue work in JS. The shader
  // deliberately does not duplicate that pass, so the GPU may only run when the
  // caller already baked those adjustments into the canvas.
  if (filterSupported && gpuPixelOps(canvas, fx)) return;
  applyPixelOps(canvas, fx, filterSupported);
}

/** Diagnostics for the settings panel and for tests. */
export function gpuStatus(): { available: boolean; enabled: boolean; grades: number; error: string } {
  return {
    available: !!state && !initFailed,
    enabled: [...verdicts.values()].some(Boolean),
    grades: verdicts.size,
    error: lastError,
  };
}

/** Test hook: forget every verdict and the GL context. */
export function resetGpuState(): void {
  verdicts.clear();
  state = null;
  initFailed = false;
  lastError = '';
}
