import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Crosshair,
  Download,
  Flashlight,
  Grid3X3,
  Lock,
  RefreshCw,
  Trash2,
  Unlock,
  Video,
  Square,
} from 'lucide-react';
import {
  APERTURE_STOPS,
  ApertureStop,
  buildCanvasFilterString,
  clampFocusPoint,
  clampZoomFactor,
  computeCanvasCropRect,
  computeDepthBlurPx,
  computeEffectiveFocalMm,
  FocusMode,
  FocusPoint,
  formatFocusDistanceLabel,
  formatShutterSpeed,
  PHOTO_STYLES,
  PhotoStyleId,
  sliderNormToZoom,
  splitHardwareAndDigitalZoom,
  ULTRA_ZOOM_PRESETS,
  zoomToSliderNorm,
} from '../utils/optics';
import { studioAudio } from '../utils/audioEngine';
import { triggerHaptic } from '../hooks/useDeviceHardware';

const TEST_SCENE_SRC = '/src/assets/images/camera_optical_scene_1797270952219.jpg';

export interface CapturedMedia {
  id: string;
  kind: 'photo' | 'video';
  url: string;
  aperture: ApertureStop;
  focalLabel: string;
  styleName: string;
  createdAt: string;
}

interface ProCameraStudioProps {
  hapticsEnabled: boolean;
  muted: boolean;
  rollDeg: number;
  captures: CapturedMedia[];
  onAddCapture: (item: CapturedMedia) => void;
  onDeleteCapture: (id: string) => void;
}

export const ProCameraStudio: React.FC<ProCameraStudioProps> = ({
  hapticsEnabled,
  muted,
  rollDeg,
  captures,
  onAddCapture,
  onDeleteCapture,
}) => {
  const [sourceMode, setSourceMode] = useState<'camera' | 'optical-scene'>('optical-scene');
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [aperture, setAperture] = useState<ApertureStop>(1.48);
  const [zoomFactor, setZoomFactor] = useState<number>(1);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0.675, y: 0.67 });
  const [zoomLocked, setZoomLocked] = useState<boolean>(false);
  const [hwZoomCaps, setHwZoomCaps] = useState<{ min: number; max: number } | null>(null);
  const [photoStyle, setPhotoStyle] = useState<PhotoStyleId>('standard');
  const [exposureEv, setExposureEv] = useState<number>(0);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [torchSupported, setTorchSupported] = useState<boolean>(false);
  const [torchActive, setTorchActive] = useState<boolean>(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isRecordingVideo, setIsRecordingVideo] = useState<boolean>(false);
  const [videoSeconds, setVideoSeconds] = useState<number>(0);

  // Pro Focus System (Tap-to-Focus, AF-C/AF-S/MF, Focus Peaking)
  const [focusMode, setFocusMode] = useState<FocusMode>('AF-C');
  const [focusPoint, setFocusPoint] = useState<FocusPoint>({ x: 0.675, y: 0.67 });
  const [manualFocusNorm, setManualFocusNorm] = useState<number>(0.28);
  const [focusPeaking, setFocusPeaking] = useState<boolean>(false);
  const [focusLockedPulse, setFocusLockedPulse] = useState<boolean>(false);
  const [hwFocusSupported, setHwFocusSupported] = useState<boolean>(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pipCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const testImageRef = useRef<HTMLImageElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const pinchStateRef = useRef<{ dist: number; startZoom: number } | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef<boolean>(false);

  const [sceneImageReady, setSceneImageReady] = useState(false);

  // Load optical fallback scene image once
  useEffect(() => {
    const img = new Image();
    img.src = TEST_SCENE_SRC;
    img.onload = () => {
      testImageRef.current = img;
      setSceneImageReady(true);
    };
  }, []);

  const stopCameraStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setTorchSupported(false);
    setTorchActive(false);
  }, []);

  const startLiveCamera = useCallback(
    async (facing: 'environment' | 'user') => {
      stopCameraStream();
      setCameraError(null);
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        setCameraError('Camera API unavailable in this browser. Using Optical Test Scene.');
        setSourceMode('optical-scene');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facing },
            width: { ideal: 1280 },
            height: { ideal: 960 },
          },
          audio: false,
        });
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        const track = stream.getVideoTracks()[0];
        if (track && typeof track.getCapabilities === 'function') {
          const caps = track.getCapabilities() as MediaTrackCapabilities & {
            torch?: boolean;
            focusMode?: string[];
            zoom?: { min: number; max: number };
          };
          setTorchSupported(Boolean(caps.torch));
          setHwFocusSupported(Array.isArray(caps.focusMode) && caps.focusMode.length > 0);
          setHwZoomCaps(caps.zoom ? { min: caps.zoom.min, max: caps.zoom.max } : null);
        }
        setSourceMode('camera');
      } catch {
        setCameraError('Camera permission denied or no lens detected. Using Optical Test Scene.');
        setHwZoomCaps(null);
        setSourceMode('optical-scene');
      }
    },
    [stopCameraStream]
  );

  useEffect(() => {
    return () => {
      stopCameraStream();
    };
  }, [stopCameraStream]);

  // Apply real hardware zoom on live Android camera track first, then digital crop up to 100x
  useEffect(() => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !hwZoomCaps) return;
    const { hwZoom } = splitHardwareAndDigitalZoom(zoomFactor, hwZoomCaps.min, hwZoomCaps.max);
    track
      .applyConstraints({ advanced: [{ zoom: hwZoom } as MediaTrackConstraintSet] })
      .catch(() => {});
  }, [hwZoomCaps, zoomFactor]);

  // Apply hardware AF/MF focus mode, pointsOfInterest, and focusDistance on Android Chrome when supported
  useEffect(() => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || typeof track.getCapabilities !== 'function') return;
    const caps = track.getCapabilities() as MediaTrackCapabilities & {
      focusMode?: string[];
      focusDistance?: { min: number; max: number };
    };

    const advancedConstraints: Record<string, unknown> = {};
    if (Array.isArray(caps.focusMode)) {
      const desiredMode =
        focusMode === 'MF' ? 'manual' : focusMode === 'AF-S' ? 'single-shot' : 'continuous';
      if (caps.focusMode.includes(desiredMode)) {
        advancedConstraints.focusMode = desiredMode;
      }
    }
    if (focusMode === 'MF' && caps.focusDistance) {
      const dist =
        caps.focusDistance.min +
        manualFocusNorm * (caps.focusDistance.max - caps.focusDistance.min);
      advancedConstraints.focusDistance = dist;
    } else {
      advancedConstraints.pointsOfInterest = [{ x: focusPoint.x, y: focusPoint.y }];
    }

    if (Object.keys(advancedConstraints).length > 0) {
      track
        .applyConstraints({ advanced: [advancedConstraints as MediaTrackConstraintSet] })
        .catch(() => {});
    }
  }, [focusMode, focusPoint, manualFocusNorm, sourceMode]);

  const handleViewfinderTap = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const normX = (e.clientX - rect.left) / rect.width;
    const normY = (e.clientY - rect.top) / rect.height;
    const nextPoint = clampFocusPoint(normX, normY);
    setFocusPoint(nextPoint);
    if (!zoomLocked && zoomFactor < 3) {
      setPanOffset(nextPoint);
    }
    if (focusMode === 'MF') {
      setFocusMode('AF-S');
    }
    setFocusLockedPulse(true);
    window.setTimeout(() => setFocusLockedPulse(false), 320);
    triggerHaptic(hapticsEnabled, 14);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!e.isPrimary || zoomFactor < 3 || zoomLocked) return;
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startPanX: panOffset.x,
      startPanY: panOffset.y,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId || pinchStateRef.current || zoomLocked) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) >= 6) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    const scale = 1 / Math.max(1, zoomFactor);
    const nextX = Math.max(0.04, Math.min(0.96, drag.startPanX - (dx / rect.width) * scale));
    const nextY = Math.max(0.04, Math.min(0.96, drag.startPanY - (dy / rect.height) * scale));
    setPanOffset({ x: nextX, y: nextY });
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      if (drag.moved) {
        suppressNextClickRef.current = true;
      }
      dragStateRef.current = null;
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2) {
      dragStateRef.current = null;
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchStateRef.current = { dist: Math.hypot(dx, dy), startZoom: zoomFactor };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2 && pinchStateRef.current) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      if (pinchStateRef.current.dist > 10) {
        const ratio = dist / pinchStateRef.current.dist;
        setZoomFactor(clampZoomFactor(pinchStateRef.current.startZoom * ratio));
      }
    }
  };

  const handleTouchEnd = () => {
    pinchStateRef.current = null;
  };

  const handlePipMinimapJump = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (zoomLocked) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0.05, Math.min(0.95, (e.clientY - rect.top) / rect.height));
    setPanOffset({ x, y });
    triggerHaptic(hapticsEnabled, 10);
  };

  const toggleHardwareTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchActive;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchActive(next);
      triggerHaptic(hapticsEnabled, 18);
    } catch {
      setTorchActive(false);
    }
  };

  // Draw viewfinder frame: on-demand for Optical Scene, 24fps throttled for Live Camera
  useEffect(() => {
    const renderFrame = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      const w = canvas.width;
      const h = canvas.height;
      const filterStr = buildCanvasFilterString(photoStyle, exposureEv);
      const highZoomContrast = zoomFactor >= 10 ? ' contrast(1.06)' : '';
      const combinedFilter = `${filterStr}${highZoomContrast}`;
      const blurPx = computeDepthBlurPx(aperture);

      const { digitalZoom } =
        sourceMode === 'camera' && hwZoomCaps
          ? splitHardwareAndDigitalZoom(zoomFactor, hwZoomCaps.min, hwZoomCaps.max)
          : { digitalZoom: zoomFactor };

      const sourceEl =
        sourceMode === 'camera' && videoRef.current && videoRef.current.readyState >= 2
          ? videoRef.current
          : testImageRef.current;

      ctx.clearRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      if (sourceEl) {
        const srcW =
          sourceEl instanceof HTMLVideoElement ? sourceEl.videoWidth || 1280 : sourceEl.naturalWidth || 1200;
        const srcH =
          sourceEl instanceof HTMLVideoElement ? sourceEl.videoHeight || 960 : sourceEl.naturalHeight || 900;

        const crop = computeCanvasCropRect(
          srcW,
          srcH,
          w,
          h,
          digitalZoom,
          panOffset.x,
          panOffset.y
        );

        const effectiveFocusY =
          focusMode === 'MF' ? 0.85 - manualFocusNorm * 0.65 : focusPoint.y;
        const effectiveFocusX = focusPoint.x;
        // At >=10x telephoto crop, avoid blurring the cropped center so target details remain crisp
        const activeBlurPx = digitalZoom >= 10 ? 0 : blurPx;

        if (activeBlurPx > 0.2) {
          ctx.save();
          ctx.filter = `${combinedFilter} blur(${activeBlurPx}px)`;
          ctx.drawImage(sourceEl, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
          ctx.restore();

          if (!fgCanvasRef.current) {
            fgCanvasRef.current = document.createElement('canvas');
          }
          const fgCanvas = fgCanvasRef.current;
          if (fgCanvas.width !== w || fgCanvas.height !== h) {
            fgCanvas.width = w;
            fgCanvas.height = h;
          }
          const fgCtx = fgCanvas.getContext('2d');
          if (fgCtx) {
            fgCtx.clearRect(0, 0, w, h);
            fgCtx.save();
            fgCtx.globalCompositeOperation = 'source-over';
            fgCtx.filter = combinedFilter;
            fgCtx.imageSmoothingEnabled = true;
            fgCtx.imageSmoothingQuality = 'high';
            fgCtx.drawImage(sourceEl, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
            fgCtx.restore();

            fgCtx.save();
            fgCtx.globalCompositeOperation = 'destination-in';
            const cx = w * effectiveFocusX;
            const cy = h * effectiveFocusY;
            const radius = Math.max(w, h) * 0.42;
            const grad = fgCtx.createRadialGradient(cx, cy, radius * 0.3, cx, cy, radius);
            grad.addColorStop(0, 'rgba(0,0,0,1)');
            grad.addColorStop(0.65, 'rgba(0,0,0,0.85)');
            grad.addColorStop(1, 'rgba(0,0,0,0)');
            fgCtx.fillStyle = grad;
            fgCtx.fillRect(0, 0, w, h);
            fgCtx.restore();

            ctx.drawImage(fgCanvas, 0, 0);
          }
        } else {
          ctx.save();
          ctx.filter = combinedFilter;
          ctx.drawImage(sourceEl, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
          ctx.restore();
        }

        // Update Picture-in-Picture Zoom Locator Minimap when >= 10x
        if (zoomFactor >= 10 && pipCanvasRef.current) {
          const pip = pipCanvasRef.current;
          const pipCtx = pip.getContext('2d');
          if (pipCtx) {
            pipCtx.clearRect(0, 0, pip.width, pip.height);
            pipCtx.drawImage(sourceEl, 0, 0, srcW, srcH, 0, 0, pip.width, pip.height);
            pipCtx.strokeStyle = zoomLocked ? '#38bdf8' : '#facc15';
            pipCtx.lineWidth = 2;
            const boxX = (crop.sx / srcW) * pip.width;
            const boxY = (crop.sy / srcH) * pip.height;
            const boxW = Math.max(8, (crop.sw / srcW) * pip.width);
            const boxH = Math.max(6, (crop.sh / srcH) * pip.height);
            pipCtx.strokeRect(boxX, boxY, boxW, boxH);
          }
        }

        // Focus Peaking edge highlight inside active focus zone
        if (focusPeaking) {
          const zoneW = Math.round(w * 0.42);
          const zoneH = Math.round(h * 0.42);
          const startX = Math.max(1, Math.min(w - zoneW - 1, Math.round(w * effectiveFocusX - zoneW / 2)));
          const startY = Math.max(1, Math.min(h - zoneH - 1, Math.round(h * effectiveFocusY - zoneH / 2)));
          const imgData = ctx.getImageData(startX, startY, zoneW, zoneH);
          const data = imgData.data;
          ctx.save();
          ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
          for (let py = 1; py < zoneH - 1; py += 2) {
            for (let px = 1; px < zoneW - 1; px += 2) {
              const i = (py * zoneW + px) * 4;
              const iRight = (py * zoneW + (px + 1)) * 4;
              const iDown = ((py + 1) * zoneW + px) * 4;
              const lum = data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
              const lumR = data[iRight] * 0.3 + data[iRight + 1] * 0.59 + data[iRight + 2] * 0.11;
              const lumD = data[iDown] * 0.3 + data[iDown + 1] * 0.59 + data[iDown + 2] * 0.11;
              if (Math.abs(lum - lumR) + Math.abs(lum - lumD) > 46) {
                ctx.fillRect(startX + px, startY + py, 2, 2);
              }
            }
          }
          ctx.restore();
        }
      } else {
        ctx.fillStyle = '#18181b';
        ctx.fillRect(0, 0, w, h);
      }
    };

    renderFrame();

    if (sourceMode !== 'camera') {
      return;
    }

    const intervalId = window.setInterval(renderFrame, 42);
    return () => window.clearInterval(intervalId);
  }, [
    aperture,
    exposureEv,
    focusMode,
    focusPeaking,
    focusPoint,
    hwZoomCaps,
    manualFocusNorm,
    panOffset,
    photoStyle,
    sceneImageReady,
    sourceMode,
    zoomFactor,
    zoomLocked,
  ]);

  // Video recording elapsed timer
  useEffect(() => {
    if (!isRecordingVideo) {
      setVideoSeconds(0);
      return;
    }
    const id = window.setInterval(() => {
      setVideoSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isRecordingVideo]);

  const effectiveFocalMm = computeEffectiveFocalMm(zoomFactor);

  const handleCapturePhoto = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    studioAudio.playShutterClick(muted);
    triggerHaptic(hapticsEnabled, [15, 25, 15]);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
    const preset = PHOTO_STYLES.find((s) => s.id === photoStyle);
    onAddCapture({
      id: `shot-${Date.now()}`,
      kind: 'photo',
      url: dataUrl,
      aperture,
      focalLabel: `${zoomFactor >= 10 ? Math.round(zoomFactor) : zoomFactor}× (${effectiveFocalMm}mm)`,
      styleName: preset?.name ?? 'Standard',
      createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    });
  };

  const handleToggleVideoRecord = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (isRecordingVideo && recorderRef.current) {
      recorderRef.current.stop();
      setIsRecordingVideo(false);
      triggerHaptic(hapticsEnabled, 20);
      return;
    }

    if (typeof MediaRecorder === 'undefined' || typeof canvas.captureStream !== 'function') {
      setCameraError('Video recording is not supported in this browser.');
      return;
    }

    try {
      const stream = canvas.captureStream(30);
      const recorder = new MediaRecorder(stream);
      recordedChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordedChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, { type: 'video/webm' });
        const url = URL.createObjectURL(blob);
        const preset = PHOTO_STYLES.find((s) => s.id === photoStyle);
        onAddCapture({
          id: `vid-${Date.now()}`,
          kind: 'video',
          url,
          aperture,
          focalLabel: `${zoomFactor >= 10 ? Math.round(zoomFactor) : zoomFactor}× (${effectiveFocalMm}mm)`,
          styleName: preset?.name ?? 'Standard',
          createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
      };
      recorder.start();
      recorderRef.current = recorder;
      setIsRecordingVideo(true);
      triggerHaptic(hapticsEnabled, 25);
    } catch {
      setCameraError('Unable to initialize video encoder in this browser.');
    }
  };

  const currentApertureMeta = APERTURE_STOPS.find((a) => a.value === aperture);
  const zoomLabel = zoomFactor >= 10 ? `${Math.round(zoomFactor)}×` : `${zoomFactor}×`;
  const activeLensNote =
    zoomFactor >= 60
      ? '100× Space Telephoto'
      : zoomFactor >= 20
        ? '30× Hybrid Telephoto'
        : zoomFactor >= 6
          ? '10× Periscope Optical Reach'
          : zoomFactor >= 2
            ? '3× Telephoto Portrait'
            : zoomFactor < 0.8
              ? '0.5× Ultra Wide'
              : '48MP Fusion Main';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left / Main Viewfinder */}
      <div className="lg:col-span-8 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Pro Fusion Camera
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {activeLensNote} · {effectiveFocalMm}mm · {formatShutterSpeed(aperture, exposureEv)}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-900 p-1">
              <button
                type="button"
                onClick={() => {
                  stopCameraStream();
                  setSourceMode('optical-scene');
                  setCameraError(null);
                }}
                className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  sourceMode === 'optical-scene'
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-sm'
                    : 'text-zinc-600 dark:text-zinc-400'
                }`}
              >
                Optical Scene
              </button>
              <button
                type="button"
                onClick={() => startLiveCamera(facingMode)}
                className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  sourceMode === 'camera'
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-sm'
                    : 'text-zinc-600 dark:text-zinc-400'
                }`}
              >
                Live Phone Camera
              </button>
            </div>

            {sourceMode === 'camera' && (
              <button
                type="button"
                onClick={() => {
                  const next = facingMode === 'environment' ? 'user' : 'environment';
                  setFacingMode(next);
                  startLiveCamera(next);
                }}
                aria-label="Flip front or rear camera"
                className="flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {cameraError && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200">
            {cameraError}
          </div>
        )}

        {/* Viewfinder Surface */}
        <div className="relative overflow-hidden rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-950 aspect-[4/3]">
          <video ref={videoRef} playsInline muted className="hidden" />
          <canvas
            ref={canvasRef}
            width={960}
            height={720}
            onClick={handleViewfinderTap}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUpOrCancel}
            onPointerCancel={handlePointerUpOrCancel}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            data-testid="pro-camera-canvas"
            aria-label="Camera viewfinder, tap to focus, drag when zoomed, or pinch to zoom up to 100x"
            className="h-full w-full object-cover cursor-crosshair touch-none"
          />

          {/* Interactive Tap-to-Focus Reticle */}
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 transition-all duration-150 ${
              focusLockedPulse ? 'scale-90' : 'scale-100'
            }`}
            style={{
              left: `${focusPoint.x * 100}%`,
              top: `${(focusMode === 'MF' ? 0.85 - manualFocusNorm * 0.65 : focusPoint.y) * 100}%`,
            }}
          >
            <div
              className={`h-16 w-16 rounded-lg border-2 ${
                focusMode === 'MF'
                  ? 'border-sky-400'
                  : focusLockedPulse
                    ? 'border-emerald-400'
                    : 'border-amber-400'
              }`}
            />
            <span className="mt-1 block text-center font-mono-tabular text-[10px] font-semibold text-amber-300 drop-shadow">
              {focusMode === 'MF' ? formatFocusDistanceLabel(manualFocusNorm) : focusMode}
            </span>
          </div>

          {/* Picture-in-Picture 10x-100x Space Zoom Locator Minimap */}
          {zoomFactor >= 10 && (
            <div className="absolute top-11 right-3 z-10 rounded-xl border border-white/25 bg-black/80 p-1.5 shadow-lg">
              <canvas
                ref={pipCanvasRef}
                width={120}
                height={90}
                onClick={handlePipMinimapJump}
                data-testid="zoom-pip-minimap"
                aria-label="Space Zoom locator minimap, tap to aim zoom target"
                className="h-[72px] w-[96px] rounded-md cursor-pointer"
              />
              <div className="mt-1 flex items-center justify-between gap-1 px-0.5 text-[10px] font-mono-tabular text-zinc-200">
                <span>{zoomLabel}</span>
                <button
                  type="button"
                  onClick={() => {
                    setZoomLocked((z) => !z);
                    triggerHaptic(hapticsEnabled, 12);
                  }}
                  aria-label={zoomLocked ? 'Unlock zoom framing' : 'Lock zoom framing'}
                  className="inline-flex items-center gap-0.5 text-sky-400 hover:text-sky-300 cursor-pointer"
                >
                  {zoomLocked ? (
                    <>
                      <Lock className="h-3 w-3" aria-hidden="true" />
                      <span>Locked</span>
                    </>
                  ) : (
                    <>
                      <Unlock className="h-3 w-3" aria-hidden="true" />
                      <span>Lock</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Rule-of-thirds & Spirit Level Overlay */}
          {showGrid && (
            <div className="pointer-events-none absolute inset-0">
              <div className="absolute inset-y-0 left-1/3 w-px bg-white/20" />
              <div className="absolute inset-y-0 left-2/3 w-px bg-white/20" />
              <div className="absolute inset-x-0 top-1/3 h-px bg-white/20" />
              <div className="absolute inset-x-0 top-2/3 h-px bg-white/20" />
              <div className="absolute inset-0 flex items-center justify-center">
                <div
                  className={`h-0.5 w-24 transition-transform duration-100 ${
                    Math.abs(rollDeg) < 1.5 ? 'bg-amber-400' : 'bg-white/60'
                  }`}
                  style={{ transform: `rotate(${rollDeg}deg)` }}
                />
              </div>
            </div>
          )}

          {/* Top HUD Readout */}
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-black/70 to-transparent px-4 py-3 text-xs text-white">
            <span className="font-mono-tabular" data-testid="camera-hud-readout">
              {APERTURE_STOPS.find((a) => a.value === aperture)?.label} · {zoomLabel} ({effectiveFocalMm}mm) ·{' '}
              {focusMode}
            </span>
            {isRecordingVideo && (
              <span className="font-mono-tabular font-semibold text-rose-400">
                REC {Math.floor(videoSeconds / 60)}:
                {String(videoSeconds % 60).padStart(2, '0')}
              </span>
            )}
          </div>

          {/* Bottom Viewfinder 0.5x–100x Zoom Presets */}
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-3 py-3">
            <div className="flex items-center gap-1 overflow-x-auto">
              {ULTRA_ZOOM_PRESETS.map((preset) => {
                const active =
                  preset.zoom === 100
                    ? zoomFactor >= 60
                    : preset.zoom === 30
                      ? zoomFactor >= 20 && zoomFactor < 60
                      : preset.zoom === 10
                        ? zoomFactor >= 6 && zoomFactor < 20
                        : preset.zoom === 3
                          ? zoomFactor >= 2 && zoomFactor < 6
                          : preset.zoom === 1
                            ? zoomFactor >= 0.8 && zoomFactor < 2
                            : zoomFactor < 0.8;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setZoomFactor(preset.zoom);
                      if (preset.zoom >= 3) {
                        setFocusPoint({ x: 0.5, y: 0.5 });
                      } else {
                        setFocusPoint(panOffset);
                      }
                      if (preset.zoom <= 1) setZoomLocked(false);
                      triggerHaptic(hapticsEnabled, 10);
                    }}
                    className={`min-h-[36px] min-w-[42px] rounded-lg px-2 py-1 font-mono-tabular text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? 'bg-amber-400 text-zinc-950'
                        : 'bg-black/55 text-white hover:bg-black/75'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setShowGrid((g) => !g)}
                aria-label="Toggle composition grid and level"
                className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors cursor-pointer ${
                  showGrid ? 'bg-white text-zinc-950' : 'bg-black/55 text-white hover:bg-black/75'
                }`}
              >
                <Grid3X3 className="h-4 w-4" aria-hidden="true" />
              </button>
              {torchSupported && (
                <button
                  type="button"
                  onClick={toggleHardwareTorch}
                  aria-label="Toggle rear LED flashlight"
                  className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors cursor-pointer ${
                    torchActive ? 'bg-amber-400 text-zinc-950' : 'bg-black/55 text-white hover:bg-black/75'
                  }`}
                >
                  <Flashlight className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Shutter & Capture Bar */}
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-5 py-4">
          <div className="text-xs text-zinc-600 dark:text-zinc-300">
            <p className="font-semibold text-zinc-900 dark:text-zinc-100">
              {currentApertureMeta?.label} Variable Aperture
            </p>
            <p className="text-zinc-500 dark:text-zinc-400">{currentApertureMeta?.bokehLabel}</p>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleCapturePhoto}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--pm-accent)] px-5 py-2.5 text-sm font-semibold text-white transition-opacity hover:opacity-90 whitespace-nowrap cursor-pointer"
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
              <span>Capture Photo</span>
            </button>

            <button
              type="button"
              onClick={handleToggleVideoRecord}
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                isRecordingVideo
                  ? 'border-rose-500 bg-rose-600 text-white hover:bg-rose-500'
                  : 'border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-700'
              }`}
            >
              {isRecordingVideo ? (
                <>
                  <Square className="h-4 w-4" aria-hidden="true" />
                  <span>Stop Video</span>
                </>
              ) : (
                <>
                  <Video className="h-4 w-4" aria-hidden="true" />
                  <span>Record Clip</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Right Column: Optics Controls & Gallery */}
      <div className="lg:col-span-4 space-y-6">
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="space-zoom-slider"
                className="text-sm font-semibold text-zinc-900 dark:text-zinc-100"
              >
                Space & Periscope Zoom
              </label>
              <span className="font-mono-tabular text-xs font-semibold text-amber-600 dark:text-amber-400" data-testid="zoom-readout">
                {zoomLabel} · {effectiveFocalMm}mm
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
              {sourceMode === 'camera' && hwZoomCaps
                ? `Hardware ${hwZoomCaps.min}×–${hwZoomCaps.max}× + hybrid reach to 100×`
                : 'Continuous 0.5×–100× zoom · Pinch screen or slide'}
            </p>
            <input
              id="space-zoom-slider"
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={zoomToSliderNorm(zoomFactor)}
              onChange={(e) => setZoomFactor(sliderNormToZoom(parseFloat(e.target.value)))}
              className="mt-2.5 w-full accent-[var(--pm-accent)] cursor-pointer"
            />
          </div>

          <div className="border-t border-zinc-100 dark:border-zinc-800 pt-4">
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Variable Aperture
            </h3>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              Adjust depth-of-field bokeh separation
            </p>
            <div className="mt-3 grid grid-cols-4 gap-2">
              {APERTURE_STOPS.map((stop) => (
                <button
                  key={stop.value}
                  type="button"
                  onClick={() => {
                    setAperture(stop.value);
                    triggerHaptic(hapticsEnabled, 10);
                  }}
                  className={`min-h-[42px] rounded-xl font-mono-tabular text-xs font-semibold transition-colors cursor-pointer ${
                    aperture === stop.value
                      ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                      : 'border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {stop.label}
                </button>
              ))}
            </div>
          </div>

          <div className="border-t border-zinc-100 dark:border-zinc-800 pt-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Focus & Tracking
                </h3>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  {sourceMode === 'camera' && hwFocusSupported
                    ? 'Hardware lens AF/MF active · Tap viewfinder to lock'
                    : 'Tap viewfinder anywhere to rack focus'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setFocusPeaking((p) => !p);
                  triggerHaptic(hapticsEnabled, 10);
                }}
                aria-pressed={focusPeaking}
                className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  focusPeaking
                    ? 'bg-amber-400 text-zinc-950'
                    : 'border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                <Crosshair className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Peaking</span>
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {(['AF-C', 'AF-S', 'MF'] as FocusMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    setFocusMode(mode);
                    triggerHaptic(hapticsEnabled, 10);
                  }}
                  className={`min-h-[38px] rounded-xl font-mono-tabular text-xs font-semibold transition-colors cursor-pointer ${
                    focusMode === mode
                      ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                      : 'border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>

            {focusMode === 'MF' && (
              <div className="pt-1">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="manual-focus-slider"
                    className="text-xs font-medium text-zinc-700 dark:text-zinc-300"
                  >
                    Manual Focus Distance
                  </label>
                  <span className="font-mono-tabular text-xs font-semibold text-sky-600 dark:text-sky-400">
                    {formatFocusDistanceLabel(manualFocusNorm)}
                  </span>
                </div>
                <input
                  id="manual-focus-slider"
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={manualFocusNorm}
                  onChange={(e) => setManualFocusNorm(parseFloat(e.target.value))}
                  className="mt-1.5 w-full accent-[var(--pm-accent)] cursor-pointer"
                />
              </div>
            )}
          </div>

          <div className="border-t border-zinc-100 dark:border-zinc-800 pt-4">
            <div className="flex items-center justify-between">
              <label
                htmlFor="exposure-ev-slider"
                className="text-sm font-semibold text-zinc-900 dark:text-zinc-100"
              >
                Exposure Compensation
              </label>
              <span className="font-mono-tabular text-xs text-zinc-500 dark:text-zinc-400">
                {exposureEv > 0 ? `+${exposureEv.toFixed(1)}` : exposureEv.toFixed(1)} EV
              </span>
            </div>
            <input
              id="exposure-ev-slider"
              type="range"
              min={-2}
              max={2}
              step={0.1}
              value={exposureEv}
              onChange={(e) => setExposureEv(parseFloat(e.target.value))}
              className="mt-2 w-full accent-[var(--pm-accent)] cursor-pointer"
            />
          </div>

          <div className="border-t border-zinc-100 dark:border-zinc-800 pt-4">
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Photographic Style & LUT
            </h3>
            <div className="mt-3 space-y-2">
              {PHOTO_STYLES.map((style) => (
                <button
                  key={style.id}
                  type="button"
                  onClick={() => {
                    setPhotoStyle(style.id);
                    triggerHaptic(hapticsEnabled, 10);
                  }}
                  className={`flex w-full min-h-[44px] items-center justify-between rounded-xl px-3 py-2 text-left transition-colors cursor-pointer ${
                    photoStyle === style.id
                      ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                      : 'border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                  }`}
                >
                  <div>
                    <p className="text-xs font-semibold">{style.name}</p>
                    <p
                      className={`text-[11px] ${
                        photoStyle === style.id
                          ? 'text-zinc-300 dark:text-zinc-600'
                          : 'text-zinc-500 dark:text-zinc-400'
                      }`}
                    >
                      {style.subtitle}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Captured Shots Gallery */}
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Captured Shots
            </h3>
            <span className="font-mono-tabular text-xs text-zinc-500 dark:text-zinc-400" data-testid="capture-count">
              {captures.length} {captures.length === 1 ? 'item' : 'items'}
            </span>
          </div>

          {captures.length === 0 ? (
            <p className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">
              Capture a photo or clip from the viewfinder to save and download it to your phone.
            </p>
          ) : (
            <div className="mt-4 space-y-3 max-h-80 overflow-y-auto pr-1">
              {captures.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 dark:border-zinc-800 p-2.5"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {item.kind === 'photo' ? (
                      <img
                        src={item.url}
                        alt={`Captured photo at f/${item.aperture}`}
                        referrerPolicy="no-referrer"
                        className="h-12 w-12 rounded-lg object-cover shrink-0"
                      />
                    ) : (
                      <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-zinc-900 text-white shrink-0">
                        <Video className="h-5 w-5" aria-hidden="true" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                        {item.styleName}
                      </p>
                      <p className="truncate font-mono-tabular text-[11px] text-zinc-500 dark:text-zinc-400">
                        ƒ/{item.aperture} · {item.focalLabel} · {item.createdAt}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <a
                      href={item.url}
                      download={`promax18-${item.id}.${item.kind === 'photo' ? 'jpg' : 'webm'}`}
                      aria-label={`Download ${item.kind} ${item.id}`}
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <Download className="h-4 w-4" aria-hidden="true" />
                    </a>
                    <button
                      type="button"
                      onClick={() => onDeleteCapture(item.id)}
                      aria-label={`Delete capture ${item.id}`}
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
