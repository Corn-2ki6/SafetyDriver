import type { FeatureVector } from './features.ts';
/** CV-03 handoff. Detection geometry only; not identity or fatigue recognition. */
export type Rotation = 0 | 90 | 180 | 270;
export interface Landmark { x: number; y: number; z: number }
export const REGION_INDICES = {
  leftEye: [362, 385, 387, 263, 373, 380],
  rightEye: [33, 160, 158, 133, 153, 144],
  mouth: [61, 13, 291, 14],
  headPoseAnchors: [1, 152, 33, 263, 61, 291],
} as const;
export type Regions = Record<keyof typeof REGION_INDICES, Landmark[]>;
export interface VisionFrame {
  schemaVersion: 1;
  /** Same source clock as Camera FrameInput; never replace with Date.now(). */
  timestampMs: number;
  /** Upright output dimensions, after rotation. */
  width: number;
  height: number;
  rotationApplied: Rotation;
  mirrored: false;
  /** Processing time, not camera FPS or an accuracy score. */
  inferenceMs: number;
  /** Additive CV-04 outputs; optional for older producers. */
  poseMatrix?: number[][] | null;
  features?: FeatureVector;
}
export type FaceLandmarks = VisionFrame & (
  | { status: 'FACE_DETECTED'; landmarks: Landmark[]; regions: Regions }
  | { status: 'NO_FACE' | 'INVALID_LANDMARKS'; landmarks: []; regions: null }
);
type ExtractedRegions =
  | { status: 'FACE_DETECTED'; landmarks: Landmark[]; regions: Regions }
  | { status: 'NO_FACE' | 'INVALID_LANDMARKS'; landmarks: []; regions: null };

function isRotation(value: unknown): value is Rotation {
  return value === 0 || value === 90 || value === 180 || value === 270;
}

function isPoseMatrix(value: unknown): value is number[][] {
  return Array.isArray(value) && value.length === 4 && value.every(
    row => Array.isArray(row) && row.length === 4 && row.every(
      (entry: unknown) => typeof entry === 'number' && Number.isFinite(entry),
    ),
  );
}

/** Validate native coordinates before any EAR/MAR/head-pose consumer uses them.
 * Empty array means no face. Missing/malformed data means invalid, never no face.
 * Coordinates may extend outside the image; do not clamp or invent values.
 */
export function extractRegions(points: unknown): ExtractedRegions {
  if (Array.isArray(points) && points.length === 0) {
    return { status: 'NO_FACE', landmarks: [], regions: null };
  }
  if (!Array.isArray(points) || points.length !== 478 || !Array.from(points).every(
    p => p !== null && typeof p === 'object' &&
      [p.x, p.y, p.z].every(v => typeof v === 'number' && Number.isFinite(v)),
  )) {
    return { status: 'INVALID_LANDMARKS', landmarks: [], regions: null };
  }
  // Sao chép landmark trước khi nhóm theo vùng khuôn mặt.
  const landmarks: Landmark[] = points.map(p => ({ x: p.x, y: p.y, z: p.z }));
  const regions = Object.fromEntries(Object.entries(REGION_INDICES).map(
    ([name, indices]) => [name, indices.map(index => landmarks[index])],
  )) as Regions;
  return { status: 'FACE_DETECTED', landmarks, regions };
}

export function parseVisionFrame(value: unknown): FaceLandmarks | null {
  if (typeof value !== 'object' || value === null) return null;
  const frame = value as Record<string, unknown>;
  const rotation = frame.rotationApplied;
  if (
    frame.schemaVersion !== 1 ||
    typeof frame.timestampMs !== 'number' ||
    !Number.isFinite(frame.timestampMs) ||
    frame.timestampMs < 0 ||
    typeof frame.width !== 'number' ||
    !Number.isFinite(frame.width) ||
    frame.width <= 0 ||
    typeof frame.height !== 'number' ||
    !Number.isFinite(frame.height) ||
    frame.height <= 0 ||
    !isRotation(rotation) ||
    frame.mirrored !== false ||
    typeof frame.inferenceMs !== 'number' ||
    !Number.isFinite(frame.inferenceMs) ||
    frame.inferenceMs < 0
  ) {
    return null;
  }

  const metadata: VisionFrame = {
    schemaVersion: 1,
    timestampMs: frame.timestampMs,
    width: frame.width,
    height: frame.height,
    rotationApplied: rotation,
    mirrored: false,
    inferenceMs: frame.inferenceMs,
    // No pose must remain null: never turn missing data into a 0-degree nod.
    poseMatrix: isPoseMatrix(frame.poseMatrix)
      ? frame.poseMatrix.map(row => [...row])
      : null,
  };

  if (frame.status === 'NO_FACE') {
    if (!Array.isArray(frame.landmarks) || frame.landmarks.length !== 0) {
      return { ...metadata, ...extractRegions(null) };
    }
    return { ...metadata, ...extractRegions([]) };
  }
  if (frame.status === 'INVALID_LANDMARKS') {
    return { ...metadata, ...extractRegions(null) };
  }
  if (frame.status === 'FACE_DETECTED') {
    const extracted = extractRegions(frame.landmarks);
    if (extracted.status === 'FACE_DETECTED') {
      return { ...metadata, ...extracted };
    }
    return { ...metadata, ...extractRegions(null) };
  }
  return null;
}
