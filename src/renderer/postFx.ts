import * as THREE from "three";

/**
 * Global post-processing applied to the composited frame: a multi-scale bloom
 * on the brightest regions, a filmic tone curve, a vignette, and film grain.
 * Runs after layer compositing and writes the final sRGB image to the canvas.
 *
 * Proportional parity: the bloom pyramid always has the same number of rows
 * (`BLOOM_ROWS`) and grain lives on a lattice tied to the frame's short side,
 * so a preview, a proof export, and a 1080p export look the same at any size.
 *
 * Determinism (ADR 0008): grain is a pure hash of (position, time), never
 * `random()`, so preview and export produce identical frames.
 */
export interface PostFxConfig {
  bloomStrength: number;
  bloomThreshold: number;
  grain: number;
  /** Exposure for the filmic shoulder; higher = brighter hot cores. */
  exposure: number;
  /** Output gamma > 1 deepens midtones for a subject-on-black read. */
  gamma: number;
  /** Gamma near black; lower than `gamma` keeps detail in dim looks. */
  shadowGamma: number;
  /** 0..1 edge darkening. */
  vignette: number;
}

export const DEFAULT_POST_FX: PostFxConfig = {
  bloomStrength: 0.9,
  bloomThreshold: 0.3,
  grain: 0.06,
  exposure: 1.7,
  gamma: 1.35,
  shadowGamma: 1.22,
  vignette: 0.32,
};

/**
 * Rows in each bloom level, independent of the output size. Each level doubles
 * the glow radius: the first gives a tight core, the last a halo reaching
 * roughly a tenth of the frame height.
 */
export const BLOOM_ROWS = [270, 135, 68, 34, 17] as const;

/** Share of the bloom energy each level contributes, tight to wide; sums to 1. */
export const BLOOM_WEIGHTS = [0.24, 0.26, 0.22, 0.16, 0.12] as const;

/** Grain cells along the short side: one pixel at 540p, two at 1080p. */
const GRAIN_ROWS = 540;
/** Grain changes at the export frame rate, whatever the display refresh rate. */
const GRAIN_FPS = 30;

export interface BloomLevelSize {
  width: number;
  height: number;
}

export function bloomLevelSizes(width: number, height: number): BloomLevelSize[] {
  return BLOOM_ROWS.map((rows) => ({
    width: Math.max(1, Math.round((rows * width) / height)),
    height: rows,
  }));
}

/**
 * Taps per axis when shrinking the scene to the first bloom level. At 540p and
 * 1080p four taps line up with the pixel grid and weigh every pixel evenly.
 * Other sizes don't line up, so they need more to keep moving dots steady.
 */
export function bloomTaps(height: number): number {
  const ratio = height / BLOOM_ROWS[0];
  return ratio === 2 || ratio === 4 ? 4 : 8;
}

/**
 * Lattice density and amplitude of the film grain. Below 540p the cells would
 * be smaller than a pixel, so they stay pixel-sized and fade the way averaging
 * the finer grain would.
 */
export function grainScale(width: number, height: number): { cellPixels: number; amplitude: number } {
  const ratio = Math.min(width, height) / GRAIN_ROWS;
  return { cellPixels: Math.max(1, ratio), amplitude: Math.min(1, ratio) };
}

// Thresholds and shrinks the scene to the first bloom level in one pass. The
// tent spans two output texels with enough taps (`bloomTaps`) that no source
// pixel is skipped, so tiny moving particles don't make the glow flicker.
const BRIGHT_FRAGMENT = /* glsl */ `
uniform sampler2D uScene;
uniform vec2 uTexel;
uniform float uThreshold;
uniform int uTaps;
varying vec2 vUv;

vec3 bright(vec3 c) {
  float l = max(max(c.r, c.g), c.b);
  // Quadratic knee: values drifting across the threshold fade, not pop.
  float knee = uThreshold * 0.5;
  float soft = clamp(l - uThreshold + knee, 0.0, 2.0 * knee);
  float k = max(soft * soft / (4.0 * knee + 1e-5), l - uThreshold);
  return c * (k / max(l, 1e-5));
}

void main() {
  vec3 sum = vec3(0.0);
  float total = 0.0;
  float spacing = 2.0 / float(uTaps);
  for (int y = 0; y < uTaps; y++) {
    for (int x = 0; x < uTaps; x++) {
      vec2 o = (vec2(float(x), float(y)) + 0.5) * spacing - 1.0;
      float w = (1.0 - abs(o.x)) * (1.0 - abs(o.y));
      sum += bright(texture2D(uScene, vUv + o * uTexel).rgb) * w;
      total += w;
    }
  }
  gl_FragColor = vec4(sum / total, 1.0);
}
`;

// 13-tap downsample: overlapping boxes, stable under sub-texel motion.
const DOWN_FRAGMENT = /* glsl */ `
uniform sampler2D uTex;
uniform vec2 uTexel;
varying vec2 vUv;
vec3 tap(float x, float y) { return texture2D(uTex, vUv + vec2(x, y) * uTexel).rgb; }
void main() {
  vec3 sum = tap(0.0, 0.0) * 0.125;
  sum += (tap(-1.0, -1.0) + tap(1.0, -1.0) + tap(-1.0, 1.0) + tap(1.0, 1.0)) * 0.125;
  sum += (tap(-2.0, 0.0) + tap(2.0, 0.0) + tap(0.0, -2.0) + tap(0.0, 2.0)) * 0.0625;
  sum += (tap(-2.0, -2.0) + tap(2.0, -2.0) + tap(-2.0, 2.0) + tap(2.0, 2.0)) * 0.03125;
  gl_FragColor = vec4(sum, 1.0);
}
`;

// Adds the wider glow below this level to the level's own light. The 3x3 tent
// over bilinear taps hides the coarse grid of the small levels.
const UP_FRAGMENT = /* glsl */ `
uniform sampler2D uTex;
uniform sampler2D uWide;
uniform vec2 uTexel;
uniform float uWeight;
uniform float uWideWeight;
varying vec2 vUv;
vec3 tap(float x, float y) { return texture2D(uWide, vUv + vec2(x, y) * uTexel).rgb; }
void main() {
  vec3 wide = tap(0.0, 0.0) * 0.25;
  wide += (tap(-1.0, 0.0) + tap(1.0, 0.0) + tap(0.0, -1.0) + tap(0.0, 1.0)) * 0.125;
  wide += (tap(-1.0, -1.0) + tap(1.0, -1.0) + tap(-1.0, 1.0) + tap(1.0, 1.0)) * 0.0625;
  gl_FragColor = vec4(texture2D(uTex, vUv).rgb * uWeight + wide * uWideWeight, 1.0);
}
`;

const COMPOSITE_FRAGMENT = /* glsl */ `
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uBloomTexel;
uniform float uBloomStrength;
uniform float uExposure;
uniform float uGamma;
uniform float uShadowGamma;
uniform float uVignette;
uniform float uGrain;
uniform float uGrainCell;
uniform float uFrame;
varying vec2 vUv;

vec2 hash2(ivec2 p, int salt) {
  uvec3 v = uvec3(uint(p.x + 8192), uint(p.y + 8192), uint(int(uFrame) * 2 + salt));
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x;
  return vec2(v.xy >> 8u) / 16777216.0;
}

// Interpolated so cells wider than a pixel stay soft instead of blocky, then
// divided by the interpolation's own contrast loss so strength is even. The
// lattice is turned off-axis because the eye spots rows and columns.
float filmGrain(vec2 pixel) {
  vec2 p = mat2(0.809, 0.588, -0.588, 0.809) * pixel / uGrainCell;
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 a = 1.0 - f;
  ivec2 c = ivec2(i);
  float n = (hash2(c, 0).x - 0.5) * a.x * a.y
    + (hash2(c + ivec2(1, 0), 0).x - 0.5) * f.x * a.y
    + (hash2(c + ivec2(0, 1), 0).x - 0.5) * a.x * f.y
    + (hash2(c + ivec2(1, 1), 0).x - 0.5) * f.x * f.y;
  return n / sqrt((a.x * a.x + f.x * f.x) * (a.y * a.y + f.y * f.y));
}

// Smooth B-spline magnification in four taps; plain bilinear shows the bloom
// grid as faint diamonds in a 1080p export.
vec3 bloomSmooth(vec2 uv) {
  vec2 p = uv / uBloomTexel - 0.5;
  vec2 f = fract(p);
  vec2 i = p - f + 0.5;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g1 = 1.0 - w0 - w1;
  vec2 g0 = w0 + w1;
  vec2 u0 = (i - 1.0 + w1 / g0) * uBloomTexel;
  vec2 u1 = (i + 1.0 + w3 / g1) * uBloomTexel;
  return (texture2D(uBloom, u0).rgb * g0.x + texture2D(uBloom, vec2(u1.x, u0.y)).rgb * g1.x) * g0.y
    + (texture2D(uBloom, vec2(u0.x, u1.y)).rgb * g0.x + texture2D(uBloom, u1).rgb * g1.x) * g1.y;
}

vec3 linearToSRGB(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

void main() {
  vec3 col = texture2D(uScene, vUv).rgb + bloomSmooth(vUv) * uBloomStrength;

  // Filmic shoulder: bright cores roll toward white instead of hard-clipping.
  // The gamma then deepens midtones, easing off near black so faint detail
  // survives while zero stays exactly zero.
  col = clamp(1.0 - exp(-col * uExposure), 0.0, 1.0);
  col = pow(col, mix(vec3(uShadowGamma), vec3(uGamma), smoothstep(0.0, 0.16, col)));

  float r = length(vUv - 0.5) * 1.41421356;
  col *= 1.0 - smoothstep(0.55, 1.05, r) * uVignette;

  vec3 srgb = linearToSRGB(col);
  float level = max(max(srgb.r, srgb.g), srgb.b);
  // Full grain on empty frames lifts black to grey, so it fades in with light.
  float g = filmGrain(gl_FragCoord.xy) * uGrain * mix(0.3, 1.0, smoothstep(0.0, 0.12, level));
  // One output step of dither hides 8-bit banding in dark falloffs at any size.
  vec2 d = hash2(ivec2(gl_FragCoord.xy), 1);
  g += (d.x + d.y - 1.0) / 255.0 * smoothstep(0.0, 2.0 / 255.0, level);
  gl_FragColor = vec4(clamp(srgb + g, 0.0, 1.0), 1.0);
}
`;

const FULLSCREEN_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

function fullscreenMaterial(
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: FULLSCREEN_VERTEX,
    fragmentShader,
    uniforms,
    depthWrite: false,
    depthTest: false,
  });
}

export class PostFx {
  /** Layer compositing renders here; `render` turns it into the final image. */
  readonly sceneTarget: THREE.WebGLRenderTarget;
  /** Progressively smaller copies of the bright regions. */
  private readonly down: THREE.WebGLRenderTarget[];
  /** Accumulated glow, widest first; `up[0]` is the finished bloom. */
  private readonly up: THREE.WebGLRenderTarget[];

  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;

  private readonly brightMaterial: THREE.ShaderMaterial;
  private readonly downMaterial: THREE.ShaderMaterial;
  private readonly upMaterial: THREE.ShaderMaterial;
  private readonly compositeMaterial: THREE.ShaderMaterial;

  private width: number;
  private height: number;
  private grain: number;

  constructor(width: number, height: number, config: PostFxConfig = DEFAULT_POST_FX) {
    this.width = width;
    this.height = height;
    this.grain = config.grain;

    const hdr: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: false,
    };
    const sizes = bloomLevelSizes(width, height);
    this.sceneTarget = new THREE.WebGLRenderTarget(width, height, hdr);
    this.down = sizes.map((size) => new THREE.WebGLRenderTarget(size.width, size.height, hdr));
    this.up = sizes.slice(0, -1).map((size) => new THREE.WebGLRenderTarget(size.width, size.height, hdr));

    this.brightMaterial = fullscreenMaterial(BRIGHT_FRAGMENT, {
      uScene: { value: this.sceneTarget.texture },
      uTexel: { value: new THREE.Vector2() },
      uThreshold: { value: config.bloomThreshold },
      uTaps: { value: 4 },
    });
    this.downMaterial = fullscreenMaterial(DOWN_FRAGMENT, {
      uTex: { value: null },
      uTexel: { value: new THREE.Vector2() },
    });
    this.upMaterial = fullscreenMaterial(UP_FRAGMENT, {
      uTex: { value: null },
      uWide: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uWeight: { value: 1 },
      uWideWeight: { value: 1 },
    });
    this.compositeMaterial = fullscreenMaterial(COMPOSITE_FRAGMENT, {
      uScene: { value: this.sceneTarget.texture },
      uBloom: { value: this.up[0].texture },
      uBloomTexel: { value: new THREE.Vector2() },
      uBloomStrength: { value: config.bloomStrength },
      uExposure: { value: config.exposure },
      uGamma: { value: config.gamma },
      uShadowGamma: { value: config.shadowGamma },
      uVignette: { value: config.vignette },
      uGrain: { value: config.grain },
      uGrainCell: { value: 1 },
      uFrame: { value: 0 },
    });
    this.syncSizeUniforms();

    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.brightMaterial);
    this.scene.add(this.quad);
  }

  setConfig(config: PostFxConfig): void {
    this.brightMaterial.uniforms.uThreshold.value = config.bloomThreshold;
    this.compositeMaterial.uniforms.uBloomStrength.value = config.bloomStrength;
    this.compositeMaterial.uniforms.uExposure.value = config.exposure;
    this.compositeMaterial.uniforms.uGamma.value = config.gamma;
    this.compositeMaterial.uniforms.uShadowGamma.value = config.shadowGamma;
    this.compositeMaterial.uniforms.uVignette.value = config.vignette;
    this.grain = config.grain;
    this.syncSizeUniforms();
  }

  setSize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.sceneTarget.setSize(width, height);
    bloomLevelSizes(width, height).forEach((size, level) => {
      this.down[level].setSize(size.width, size.height);
      this.up[level]?.setSize(size.width, size.height);
    });
    this.syncSizeUniforms();
  }

  private syncSizeUniforms(): void {
    this.setTexel(this.brightMaterial, BLOOM_ROWS[0]);
    this.brightMaterial.uniforms.uTaps.value = bloomTaps(this.height);
    const first = this.down[0];
    (this.compositeMaterial.uniforms.uBloomTexel.value as THREE.Vector2).set(1 / first.width, 1 / first.height);
    const { cellPixels, amplitude } = grainScale(this.width, this.height);
    this.compositeMaterial.uniforms.uGrainCell.value = cellPixels;
    this.compositeMaterial.uniforms.uGrain.value = this.grain * amplitude;
  }

  /**
   * Sample spacing of one row, equal on both axes. Derived from the frame's
   * aspect rather than the rounded texture width so glows stay circular.
   */
  private setTexel(material: THREE.ShaderMaterial, rows: number): void {
    (material.uniforms.uTexel.value as THREE.Vector2).set(this.height / this.width / rows, 1 / rows);
  }

  private pass(renderer: THREE.WebGLRenderer, material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(this.scene, this.camera);
  }

  /** Consumes `sceneTarget` and writes the post-processed sRGB frame to canvas. */
  render(renderer: THREE.WebGLRenderer, time: number): void {
    this.pass(renderer, this.brightMaterial, this.down[0]);
    for (let level = 1; level < this.down.length; level++) {
      this.downMaterial.uniforms.uTex.value = this.down[level - 1].texture;
      this.setTexel(this.downMaterial, BLOOM_ROWS[level - 1]);
      this.pass(renderer, this.downMaterial, this.down[level]);
    }

    let wide = this.down[this.down.length - 1];
    for (let level = this.up.length - 1; level >= 0; level--) {
      const uniforms = this.upMaterial.uniforms;
      uniforms.uTex.value = this.down[level].texture;
      uniforms.uWide.value = wide.texture;
      uniforms.uWeight.value = BLOOM_WEIGHTS[level];
      uniforms.uWideWeight.value = level === this.up.length - 1 ? BLOOM_WEIGHTS[level + 1] : 1;
      this.setTexel(this.upMaterial, BLOOM_ROWS[level + 1]);
      this.pass(renderer, this.upMaterial, this.up[level]);
      wide = this.up[level];
    }

    this.compositeMaterial.uniforms.uFrame.value = Math.floor(Math.max(0, time) * GRAIN_FPS + 0.01);
    this.pass(renderer, this.compositeMaterial, null);
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.quad.geometry.dispose();
    this.brightMaterial.dispose();
    this.downMaterial.dispose();
    this.upMaterial.dispose();
    this.compositeMaterial.dispose();
    this.sceneTarget.dispose();
    for (const target of [...this.down, ...this.up]) target.dispose();
  }
}
