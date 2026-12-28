import * as THREE from "three";

/**
 * Line segments with a width relative to the frame height. WebGL's own lines
 * are always 1px, so they get thinner and darker as resolution goes up and
 * the export would not match the preview.
 *
 * Every segment is a quad. A preset's vertex shader computes
 * the clip position of both ends and calls `widenLine`; its fragment shader
 * multiplies alpha by `lineCoverage()`.
 */

/** Frame height at which a line is exactly 1px wide. */
const REFERENCE_HEIGHT = 540;

export function lineWidthForHeight(height: number): number {
  return height / REFERENCE_HEIGHT;
}

export const LINE_VERTEX_GLSL = /* glsl */ `
uniform vec2 uHalfSize;
uniform float uLineWidth;
attribute vec2 aCorner; // x: which end (0 or 1), y: which side (-1 or 1)
varying vec2 vLine;

vec4 widenLine(vec4 start, vec4 end) {
  vec2 along = (end.xy / end.w - start.xy / start.w) * uHalfSize;
  float len = length(along);
  vec2 dir = len > 1e-4 ? along / len : vec2(1.0, 0.0);
  float offset = aCorner.y * (uLineWidth * 0.5 + 0.5);
  vec4 clip = aCorner.x < 0.5 ? start : end;
  clip.xy += vec2(-dir.y, dir.x) * offset / uHalfSize * clip.w;
  // Scaled by w so the offset interpolates linearly on screen.
  vLine = vec2(offset, 1.0) * clip.w;
  return clip;
}
`;

export const LINE_FRAGMENT_GLSL = /* glsl */ `
uniform float uLineWidth;
varying vec2 vLine;

float lineCoverage() {
  return clamp(uLineWidth * 0.5 + 0.5 - abs(vLine.x / vLine.y), 0.0, 1.0);
}
`;

export interface LineUniforms extends Record<string, THREE.IUniform> {
  uHalfSize: THREE.IUniform<THREE.Vector2>;
  uLineWidth: THREE.IUniform<number>;
}

export function createLineUniforms(width: number, height: number): LineUniforms {
  return {
    uHalfSize: { value: new THREE.Vector2(width / 2, height / 2) },
    uLineWidth: { value: lineWidthForHeight(height) },
  };
}

export function resizeLineUniforms(uniforms: LineUniforms, width: number, height: number): void {
  uniforms.uHalfSize.value.set(width / 2, height / 2);
  uniforms.uLineWidth.value = lineWidthForHeight(height);
}

const CORNERS = [0, -1, 1, -1, 0, 1, 1, 1];
const VERTICES_PER_SEGMENT = CORNERS.length / 2;

/**
 * A quad per segment, in one plain mesh. Instancing would need less memory,
 * but thousands of 4-vertex instances draw many times slower.
 */
export function createLineGeometry(segments: number): THREE.BufferGeometry {
  const corners = new Float32Array(segments * CORNERS.length);
  const index = new Uint32Array(segments * 6);
  for (let s = 0; s < segments; s++) {
    const v = s * VERTICES_PER_SEGMENT;
    corners.set(CORNERS, s * CORNERS.length);
    index.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], s * 6);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("aCorner", new THREE.BufferAttribute(corners, 2));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  return geometry;
}

/** Interleaved per-segment values, `sizes` naming each attribute's length. */
export function setSegmentAttributes(
  geometry: THREE.BufferGeometry,
  values: Float32Array,
  sizes: Record<string, number>,
): void {
  const stride = Object.values(sizes).reduce((sum, size) => sum + size, 0);
  const repeated = new Float32Array(values.length * VERTICES_PER_SEGMENT);
  for (let from = 0; from < values.length; from += stride) {
    const segment = values.subarray(from, from + stride);
    for (let corner = 0; corner < VERTICES_PER_SEGMENT; corner++) {
      repeated.set(segment, from * VERTICES_PER_SEGMENT + corner * stride);
    }
  }
  const buffer = new THREE.InterleavedBuffer(repeated, stride);
  let offset = 0;
  for (const [name, size] of Object.entries(sizes)) {
    geometry.setAttribute(name, new THREE.InterleavedBufferAttribute(buffer, size, offset));
    offset += size;
  }
}
