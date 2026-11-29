import React from 'react';
import type { AppLifecycleState } from '../../App';
import type { CameraFrameEvent } from '../../modules/safetydriver-camera/src';
import { colors } from '../theme';
import type { Metrics } from '../types';
import { CameraPreview } from './CameraPreview';

/** Derives preview props from the monitoring lifecycle. */
export function CameraContainer({
  state,
  faceFound,
  metrics,
  onCameraReady,
  onCameraError,
  onCameraFrame,
}: {
  state: AppLifecycleState;
  faceFound: boolean | null;
  metrics: Metrics;
  onCameraReady: () => void;
  onCameraError: (msg: string) => void;
  onCameraFrame: (frame: CameraFrameEvent) => void;
}) {
  // Determine preview appearance based on app lifecycle
  const previewHeight = state === 'alert' ? 200 : 300;
  const accent =
    state === 'alert'
      ? colors.danger
      : state === 'starting'
      ? colors.warning
      : colors.primary;
  const overlay =
    state === 'alert'
      ? 'face'
      : faceFound === true
      ? 'face'
      : faceFound === false
      ? 'guide'
      : undefined;
  const cameraActive =
    state === 'starting' || state === 'monitoring' || state === 'alert' || state === 'noFace';

  return (
    <CameraPreview
      height={previewHeight}
      accent={accent}
      overlay={overlay}
      fps={metrics.fps}
      cameraActive={cameraActive}
      onCameraReady={onCameraReady}
      onCameraError={onCameraError}
      onCameraFrame={onCameraFrame}
    />
  );
}
