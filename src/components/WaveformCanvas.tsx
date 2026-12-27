import { useEffect, useRef } from 'react';

interface WaveformCanvasProps {
  peaks: number[];
  color: string;
  progress: number; // 0 to 1
  muted?: boolean;
  height?: number;
  label: string;
  onSeek: (ratio: number) => void;
}

export function WaveformCanvas({
  peaks,
  color,
  progress,
  muted = false,
  height = 56,
  label,
  onSeek,
}: WaveformCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const parent = canvas.parentElement;
    if (!parent) return;

    const draw = () => {
      const rect = parent.getBoundingClientRect();
      const width = Math.max(120, Math.floor(rect.width));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = width * dpr;
      canvas.height = height * dpr;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const midY = height / 2;
      const barCount = peaks.length || 1;
      const step = width / barCount;
      const barW = Math.max(1.5, Math.min(3, step * 0.6));
      const clampedProgress = Math.max(0, Math.min(1, progress));
      const playX = clampedProgress * width;

      // Center hairline
      ctx.fillStyle = 'rgba(255,255,255,0.05)';
      ctx.fillRect(0, midY - 0.5, width, 1);

      for (let i = 0; i < barCount; i++) {
        const amp = Math.max(0.05, peaks[i] ?? 0.05);
        const halfH = Math.max(2, amp * (height * 0.44));
        const x = i * step + (step - barW) / 2;
        const isPlayed = x + barW / 2 <= playX;

        if (muted) {
          ctx.fillStyle = isPlayed ? 'rgba(154,161,174,0.28)' : 'rgba(154,161,174,0.12)';
        } else if (isPlayed) {
          ctx.fillStyle = color;
        } else {
          ctx.fillStyle = `${color}48`;
        }

        ctx.beginPath();
        ctx.roundRect(x, midY - halfH, barW, halfH * 2, 1.5);
        ctx.fill();
      }

      // Active playhead marker
      ctx.fillStyle = '#E09F3E';
      ctx.fillRect(Math.max(0, Math.min(width - 1.5, playX - 0.75)), 0, 1.5, height);
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [peaks, color, progress, muted, height]);

  const computeRatio = (clientX: number): number => {
    const canvas = canvasRef.current;
    if (!canvas) return 0;
    const rect = canvas.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };

  return (
    <div
      className="relative w-full select-none cursor-pointer touch-none"
      style={{ height }}
      role="slider"
      tabIndex={0}
      aria-label={`Seek ${label} waveform`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
      onPointerDown={(e) => {
        draggingRef.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        onSeek(computeRatio(e.clientX));
      }}
      onPointerMove={(e) => {
        if (!draggingRef.current) return;
        onSeek(computeRatio(e.clientX));
      }}
      onPointerUp={(e) => {
        draggingRef.current = false;
        e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onPointerCancel={() => {
        draggingRef.current = false;
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          onSeek(Math.min(1, progress + 0.03));
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          onSeek(Math.max(0, progress - 0.03));
        }
      }}
    >
      <canvas ref={canvasRef} className="block w-full h-full" />
    </div>
  );
}
