// Client-side GPU sharpening renderer using AMD FidelityFX CAS (single-pass WebGL2).
// Driven strictly by video.requestVideoFrameCallback() so static desktops use 0% GPU.
// Falls back cleanly to raw <video> if WebGL2 is unavailable, sharpening is off, or
// WebGL context is lost.

export type SharpenMode = 'off' | 'std' | 'high';
export type VideoScaleMode = 'fit' | 'cover' | 'stretch' | '1:1';

export const SHARPEN_STRENGTH: Record<SharpenMode, number> = {
  off: 0,
  std: 0.42,
  high: 0.68,
};

/** Map user preference to AMD FidelityFX CAS sharpness in [0..1]. Defaults to off (0). */
export function sharpenStrength(mode: SharpenMode | string | undefined): number {
  if (mode === 'high') return SHARPEN_STRENGTH.high;
  if (mode === 'std') return SHARPEN_STRENGTH.std;
  return SHARPEN_STRENGTH.off;
}

/** Compute optimal physical backing-store dimensions for the CAS canvas:
 *  never exceeds the display's physical pixels or maxSize, and caps to source
 *  video texel resolution when upscaling so CAS runs 1:1 in source texel space
 *  (avoiding 53.5M-fetch 6 MP Retina fullscreen shading and bilinear pre-blur). */
export function computeCasBackingSize(
  displayW: number,
  displayH: number,
  videoW: number,
  videoH: number,
  scale: VideoScaleMode,
  maxSize = 8192,
): [number, number] {
  const dw = Math.min(maxSize, Math.max(1, Math.round(displayW)));
  const dh = Math.min(maxSize, Math.max(1, Math.round(displayH)));
  if (videoW <= 0 || videoH <= 0) return [dw, dh];

  let bw = dw;
  let bh = dh;
  if (scale === 'fit') {
    const fitScale = Math.min(dw / videoW, dh / videoH);
    if (fitScale > 1) {
      bw = Math.round(dw / fitScale);
      bh = Math.round(dh / fitScale);
    }
  } else if (scale === 'cover') {
    const coverScale = Math.max(dw / videoW, dh / videoH);
    if (coverScale > 1) {
      bw = Math.round(dw / coverScale);
      bh = Math.round(dh / coverScale);
    }
  } else {
    bw = Math.min(dw, Math.round(videoW));
    bh = Math.min(dh, Math.round(videoH));
  }
  return [
    Math.min(maxSize, Math.max(1, bw)),
    Math.min(maxSize, Math.max(1, bh)),
  ];
}

export interface CasViewport {
  vx: number;
  vy: number;
  vw: number;
  vh: number;
  uvRect: [number, number, number, number];
}

/** Compute exact physical-pixel GL viewport and UV sub-rect matching CSS object-fit modes. */
export function computeCasViewport(
  canvasW: number,
  canvasH: number,
  videoW: number,
  videoH: number,
  scale: VideoScaleMode,
): CasViewport {
  const cw = Math.max(1, Math.round(canvasW));
  const ch = Math.max(1, Math.round(canvasH));
  if (videoW <= 0 || videoH <= 0 || scale === 'stretch' || scale === '1:1') {
    return { vx: 0, vy: 0, vw: cw, vh: ch, uvRect: [0, 0, 1, 1] };
  }
  if (scale === 'cover') {
    const va = videoW / videoH;
    const ca = cw / ch;
    if (va > ca) {
      const uScale = ca / va;
      return { vx: 0, vy: 0, vw: cw, vh: ch, uvRect: [(1 - uScale) * 0.5, 0, uScale, 1] };
    }
    const vScale = va / ca;
    return { vx: 0, vy: 0, vw: cw, vh: ch, uvRect: [0, (1 - vScale) * 0.5, 1, vScale] };
  }
  // 'fit' (contain): preserve aspect ratio with symmetric black bars
  const k = Math.min(cw / videoW, ch / videoH);
  const vw = Math.max(1, Math.min(cw, Math.round(videoW * k)));
  const vh = Math.max(1, Math.min(ch, Math.round(videoH * k)));
  const vx = Math.floor((cw - vw) / 2);
  const vy = Math.floor((ch - vh) / 2);
  return { vx, vy, vw, vh, uvRect: [0, 0, 1, 1] };
}

const VERT_SRC = `#version 300 es
precision highp float;
uniform vec4 u_uvRect;
out vec2 v_uv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
  vec2 base = vec2((pos.x + 1.0) * 0.5, (1.0 - pos.y) * 0.5);
  v_uv = u_uvRect.xy + base * u_uvRect.zw;
}
`;

// Authentic single-pass linear-space 9-tap AMD FidelityFX CAS (CAS_BETTER_DIAGONALS)
// using integer texelFetch on a NEAREST source texture (zero bilinear pre-blur!) with
// green/luma-shared weight to sharpen 4:2:0 desktop text without color-fringe halos.
const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_video;
uniform ivec2 u_texSize;
uniform float u_sharpness;

vec3 toLinear(vec3 c) { return c * c; }
vec3 toGamma(vec3 c)  { return sqrt(max(c, vec3(0.0))); }

vec3 fetchLin(ivec2 p, ivec2 maxCoord) {
  return toLinear(texelFetch(u_video, clamp(p, ivec2(0), maxCoord), 0).rgb);
}

void main() {
  ivec2 maxCoord = max(u_texSize - ivec2(1), ivec2(0));
  vec2 pos = v_uv * vec2(u_texSize) - vec2(0.5);
  ivec2 p = clamp(ivec2(floor(pos + vec2(0.5))), ivec2(0), maxCoord);

  vec3 a = fetchLin(p + ivec2(-1, -1), maxCoord);
  vec3 b = fetchLin(p + ivec2( 0, -1), maxCoord);
  vec3 c = fetchLin(p + ivec2( 1, -1), maxCoord);
  vec3 d = fetchLin(p + ivec2(-1,  0), maxCoord);
  vec3 e = fetchLin(p,                 maxCoord);
  vec3 f = fetchLin(p + ivec2( 1,  0), maxCoord);
  vec3 g = fetchLin(p + ivec2(-1,  1), maxCoord);
  vec3 h = fetchLin(p + ivec2( 0,  1), maxCoord);
  vec3 i = fetchLin(p + ivec2( 1,  1), maxCoord);

  // At 1:1 source-texel resolution (all upscaling and 1:1 modes), off == 0 so center === e
  // with zero bilinear blur. When downscaling into a smaller window, reconstruct the
  // subpixel center from the 4 already-fetched integer texels to avoid nearest aliasing.
  vec2 off = pos - vec2(p);
  vec2 frac = step(vec2(1e-3), abs(off)) * abs(off);
  vec3 ex = off.x >= 0.0 ? f : d;
  vec3 ey = off.y >= 0.0 ? h : b;
  vec3 exy = off.x >= 0.0 ? (off.y >= 0.0 ? i : c) : (off.y >= 0.0 ? g : a);
  vec3 center = mix(mix(e, ex, frac.x), mix(ey, exy, frac.x), frac.y);

  // AMD CAS_BETTER_DIAGONALS soft min/max (0.5 * cross + 0.5 * 3x3 box, factored 2x)
  vec3 mn  = min(min(min(d, e), min(f, b)), h);
  vec3 mn2 = min(min(min(mn, a), min(c, g)), i);
  mn += mn2;

  vec3 mx  = max(max(max(d, e), max(f, b)), h);
  vec3 mx2 = max(max(max(mx, a), max(c, g)), i);
  mx += mx2;

  // Smooth distance to signal limit / soft max, shaped by sqrt()
  vec3 amp = clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0);
  amp = sqrt(amp);

  // AMD CasSetup peak: -1 / mix(8.0, 5.0, sharpness) => [-0.125 .. -0.2]
  float peak = -1.0 / mix(8.0, 5.0, clamp(u_sharpness, 0.0, 1.0));

  // Green-channel (luma-proxy) shared weight avoids 4:2:0 chroma-fringe halos
  float w = amp.g * peak;
  float rcpW = 1.0 / (1.0 + 4.0 * w);
  vec3 outLin = clamp(((b + d + f + h) * w + center) * rcpW, 0.0, 1.0);

  fragColor = vec4(toGamma(outLin), 1.0);
}
`;

export interface CasRendererOptions {
  sharpness: number;
  scale: VideoScaleMode;
  onActiveChange?: (active: boolean) => void;
}

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: any) => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

export class CasRenderer {
  private canvas: HTMLCanvasElement;
  private video: VideoWithRVFC;
  private sharpness: number;
  private scale: VideoScaleMode;
  private onActiveChange?: (active: boolean) => void;

  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private texture: WebGLTexture | null = null;
  private uUvRect: WebGLUniformLocation | null = null;
  private uTexSize: WebGLUniformLocation | null = null;
  private uSharpness: WebGLUniformLocation | null = null;
  private uVideo: WebGLUniformLocation | null = null;
  private maxSize = 8192;

  private texW = 0;
  private texH = 0;
  private active = false;
  private disposed = false;
  private contextLost = false;
  private supported = true;
  private rvfcId = 0;
  private rafId = 0;
  private lastRafFrames = -1;
  private lastRafTime = -1;
  private dirty = false;

  private readonly onContextLost = (e: Event) => {
    e.preventDefault();
    this.contextLost = true;
    this.stopLoop();
    this.releaseGLObjects();
    this.setActive(false);
  };

  private readonly onContextRestored = () => {
    if (this.disposed) return;
    this.contextLost = false;
    if (this.sharpness <= 0) return;
    if (this.initGL()) {
      this.startLoop();
      this.render(true);
    }
  };

  private readonly onVisibilityChange = () => {
    if (this.disposed || this.contextLost || this.sharpness <= 0 || document.hidden) return;
    if (this.texW > 0 && this.texH > 0) this.render(false);
  };

  constructor(canvas: HTMLCanvasElement, video: HTMLVideoElement, opts: CasRendererOptions) {
    this.canvas = canvas;
    this.video = video as VideoWithRVFC;
    this.sharpness = Math.max(0, Math.min(1, opts.sharpness));
    this.scale = opts.scale;
    this.onActiveChange = opts.onActiveChange;
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (this.sharpness > 0) this.enable();
  }

  private setActive(next: boolean) {
    if (this.active === next) return;
    this.active = next;
    this.onActiveChange?.(next);
  }

  private releaseGLObjects() {
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      if (this.texture) gl.deleteTexture(this.texture);
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.program) gl.deleteProgram(this.program);
    }
    this.texture = null;
    this.vao = null;
    this.program = null;
    this.uUvRect = null;
    this.uTexSize = null;
    this.uSharpness = null;
    this.uVideo = null;
    this.texW = 0;
    this.texH = 0;
  }

  private initGL(): boolean {
    if (!this.supported || this.disposed || this.contextLost) return false;
    if (this.gl && this.program && this.texture && !this.gl.isContextLost()) return true;

    let gl = this.gl;
    if (!gl) {
      try {
        gl = this.canvas.getContext('webgl2', {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          premultipliedAlpha: false,
          preserveDrawingBuffer: true,
        });
      } catch {
        gl = null;
      }
      if (!gl) {
        this.supported = false;
        this.setActive(false);
        return false;
      }
      this.gl = gl;
    }
    if (gl.isContextLost()) return false;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      this.supported = false;
      this.setActive(false);
      return false;
    }

    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      this.supported = false;
      return false;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      this.supported = false;
      this.setActive(false);
      return false;
    }

    const vao = gl.createVertexArray();
    const tex = gl.createTexture();
    if (!vao || !tex) {
      if (vao) gl.deleteVertexArray(vao);
      if (tex) gl.deleteTexture(tex);
      gl.deleteProgram(prog);
      this.supported = false;
      return false;
    }

    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    this.program = prog;
    this.vao = vao;
    this.texture = tex;
    this.uUvRect = gl.getUniformLocation(prog, 'u_uvRect');
    this.uTexSize = gl.getUniformLocation(prog, 'u_texSize');
    this.uSharpness = gl.getUniformLocation(prog, 'u_sharpness');
    this.uVideo = gl.getUniformLocation(prog, 'u_video');
    this.maxSize = Math.min(8192, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 4096);
    this.texW = 0;
    this.texH = 0;
    return true;
  }

  private enable() {
    if (this.disposed || this.contextLost || !this.supported) return;
    if (!this.initGL()) return;
    this.startLoop();
    this.render(true);
  }

  private stopLoop() {
    if (this.rvfcId) {
      try { this.video.cancelVideoFrameCallback?.(this.rvfcId); } catch {}
      this.rvfcId = 0;
    }
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  private startLoop() {
    if (this.disposed || this.contextLost || this.sharpness <= 0) return;
    if (this.rvfcId || this.rafId) return;

    if (typeof this.video.requestVideoFrameCallback === 'function') {
      const onFrame = () => {
        this.rvfcId = 0;
        if (this.disposed || this.contextLost || this.sharpness <= 0) return;
        this.render(true);
        this.rvfcId = this.video.requestVideoFrameCallback!(onFrame);
      };
      this.rvfcId = this.video.requestVideoFrameCallback(onFrame);
      return;
    }

    // Fallback ONLY when requestVideoFrameCallback is unsupported; skip unchanged frames.
    const onRaf = () => {
      this.rafId = 0;
      if (this.disposed || this.contextLost || this.sharpness <= 0) return;
      const v = this.video;
      const frames = typeof v.getVideoPlaybackQuality === 'function' ? v.getVideoPlaybackQuality().totalVideoFrames : -1;
      const t = v.currentTime;
      const changed = (frames >= 0 && frames !== this.lastRafFrames) || t !== this.lastRafTime;
      if (changed || this.dirty) {
        this.lastRafFrames = frames;
        this.lastRafTime = t;
        this.dirty = false;
        this.render(changed || this.texW === 0);
      }
      this.rafId = requestAnimationFrame(onRaf);
    };
    this.rafId = requestAnimationFrame(onRaf);
  }

  private syncBackingSize(): [number, number] {
    const cssW = this.video.clientWidth || this.canvas.clientWidth || window.innerWidth || 1;
    const cssH = this.video.clientHeight || this.canvas.clientHeight || window.innerHeight || 1;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const dispW = Math.round(cssW * dpr);
    const dispH = Math.round(cssH * dpr);
    const [bw, bh] = computeCasBackingSize(dispW, dispH, this.texW, this.texH, this.scale, this.maxSize);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    return [bw, bh];
  }

  private render(uploadVideo: boolean) {
    if (this.disposed || this.contextLost || this.sharpness <= 0) return;
    const gl = this.gl;
    if (!gl || !this.program || !this.texture || !this.vao || gl.isContextLost()) return;

    const v = this.video;
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    if (v.readyState < 2 || vw <= 0 || vh <= 0) return;

    if (uploadVideo || this.texW !== vw || this.texH !== vh) {
      try {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        if (this.texW === vw && this.texH === vh && this.texW > 0 && this.texH > 0) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, v);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
          this.texW = vw;
          this.texH = vh;
        }
      } catch {
        return;
      }
    }
    if (this.texW <= 0 || this.texH <= 0) return;

    const [bw, bh] = this.syncBackingSize();
    const vp = computeCasViewport(bw, bh, this.texW, this.texH, this.scale);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    if (vp.vx > 0 || vp.vy > 0 || vp.vw < bw || vp.vh < bh) {
      gl.viewport(0, 0, bw, bh);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.viewport(vp.vx, vp.vy, vp.vw, vp.vh);
    gl.uniform1i(this.uVideo, 0);
    gl.uniform2i(this.uTexSize, this.texW, this.texH);
    gl.uniform1f(this.uSharpness, this.sharpness);
    gl.uniform4f(this.uUvRect, vp.uvRect[0], vp.uvRect[1], vp.uvRect[2], vp.uvRect[3]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    this.setActive(true);
  }

  setSharpness(sharpness: number) {
    const next = Math.max(0, Math.min(1, sharpness));
    if (Math.abs(next - this.sharpness) < 1e-4) return;
    this.sharpness = next;
    if (next <= 0) {
      this.stopLoop();
      this.setActive(false);
      return;
    }
    this.dirty = true;
    this.enable();
  }

  setScale(scale: VideoScaleMode) {
    if (this.scale === scale) return;
    this.scale = scale;
    this.dirty = true;
    if (this.sharpness > 0) this.render(this.texW === 0);
  }

  resize() {
    if (this.sharpness <= 0 || this.disposed || this.contextLost) return;
    const prevW = this.canvas.width;
    const prevH = this.canvas.height;
    const [bw, bh] = this.syncBackingSize();
    const v = this.video;
    const videoChanged = v.videoWidth > 0 && v.videoHeight > 0 && (v.videoWidth !== this.texW || v.videoHeight !== this.texH);
    if (bw !== prevW || bh !== prevH || videoChanged || !this.active) {
      this.dirty = true;
      this.render(this.texW === 0 || videoChanged);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopLoop();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.releaseGLObjects();
    this.gl = null;
    this.setActive(false);
  }
}
