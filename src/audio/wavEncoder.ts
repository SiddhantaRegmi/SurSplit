import type { LyricScriptMode, SongAnalysis } from '../types';

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function formatLrcTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const hundredths = Math.floor((safe - Math.floor(safe)) * 100);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}.${hundredths.toString().padStart(2, '0')}`;
}

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || 'sursplit-track';
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

export function encodePcm16Wav(channels: Float32Array[], sampleRate: number): Blob {
  const numChannels = Math.max(1, Math.min(2, channels.length));
  const length = channels[0]?.length ?? 0;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = channels[ch][i] ?? 0;
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export function audioBufferToWavBlob(audioBuffer: AudioBuffer): Blob {
  const chCount = Math.min(2, audioBuffer.numberOfChannels);
  const channels: Float32Array[] = [];
  for (let c = 0; c < chCount; c++) {
    channels.push(audioBuffer.getChannelData(c));
  }
  return encodePcm16Wav(channels, audioBuffer.sampleRate);
}

/**
 * Downmixes and resamples audio to compact mono 16-bit WAV so large lossless tracks
 * fit comfortably inside API upload limits while keeping speech and harmony intelligible.
 */
export async function createCompactAnalysisWav(
  audioBuffer: AudioBuffer,
  maxBytes = 14 * 1024 * 1024
): Promise<Blob> {
  const duration = audioBuffer.duration;
  // Choose sample rate that stays comfortably under maxBytes (2 bytes/sample mono)
  const targetRate = duration * 2 * 16000 <= maxBytes ? 16000 : duration * 2 * 12000 <= maxBytes ? 12000 : 8000;
  const maxDuration = Math.min(duration, Math.floor((maxBytes - 1024) / (targetRate * 2)));
  const frameCount = Math.max(1, Math.floor(maxDuration * targetRate));

  const offline = new OfflineAudioContext(1, frameCount, targetRate);
  const source = offline.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offline.destination);
  source.start(0);

  const rendered = await offline.startRendering();
  return encodePcm16Wav([rendered.getChannelData(0)], targetRate);
}

export function extractWaveformPeaks(buffer: AudioBuffer, numBuckets = 220): number[] {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const total = ch0.length;
  if (total === 0) return new Array(numBuckets).fill(0);

  const bucketSize = Math.max(1, Math.floor(total / numBuckets));
  const peaks: number[] = new Array(numBuckets);
  let maxPeak = 0.001;

  for (let i = 0; i < numBuckets; i++) {
    const start = i * bucketSize;
    const end = Math.min(total, start + bucketSize);
    const step = Math.max(1, Math.floor((end - start) / 64));
    let sumSq = 0;
    let peak = 0;
    let count = 0;
    for (let j = start; j < end; j += step) {
      const sample = (Math.abs(ch0[j]) + Math.abs(ch1[j])) * 0.5;
      if (sample > peak) peak = sample;
      sumSq += sample * sample;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    const blended = peak * 0.6 + rms * 0.4;
    peaks[i] = blended;
    if (blended > maxPeak) maxPeak = blended;
  }

  return peaks.map((p) => Number(Math.min(1, p / maxPeak).toFixed(3)));
}

export function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function buildLrcContent(analysis: SongAnalysis, mode: LyricScriptMode): string {
  const lines = [
    `[ti:${analysis.title}]`,
    `[la:${analysis.language}]`,
    `[by:SurSplit]`,
    '',
  ];

  for (const item of analysis.lyrics) {
    const stamp = formatLrcTime(item.startSec);
    if (mode === 'native') {
      lines.push(`[${stamp}]${item.text}`);
    } else if (mode === 'romanized') {
      lines.push(`[${stamp}]${item.romanized || item.text}`);
    } else {
      lines.push(`[${stamp}]${item.text}`);
      if (item.romanized) {
        lines.push(`[${stamp}]${item.romanized}`);
      }
    }
  }

  return lines.join('\n');
}

export function buildLyricsText(analysis: SongAnalysis, mode: LyricScriptMode): string {
  const header = [
    analysis.title,
    `${analysis.language} · ${analysis.key} · ${analysis.bpm} BPM · ${analysis.timeSignature}`,
    '',
  ];

  let currentSection = '';
  const body: string[] = [];

  for (const item of analysis.lyrics) {
    if (item.section && item.section !== currentSection) {
      currentSection = item.section;
      body.push(`\n[${currentSection}]`);
    }
    if (mode === 'native') {
      body.push(item.text);
    } else if (mode === 'romanized') {
      body.push(item.romanized || item.text);
    } else {
      body.push(item.text);
      if (item.romanized) body.push(`  ${item.romanized}`);
    }
  }

  return [...header, ...body].join('\n').trim() + '\n';
}

export function buildChordProContent(analysis: SongAnalysis): string {
  const lines = [
    `{title: ${analysis.title}}`,
    `{key: ${analysis.key}}`,
    `{tempo: ${analysis.bpm}}`,
    `{time: ${analysis.timeSignature}}`,
    `{comment: Language: ${analysis.language}}`,
    '',
  ];

  for (const chord of analysis.chords) {
    const cue = chord.lyricSnippet ? ` ${chord.lyricSnippet}` : '';
    lines.push(`[${chord.chord}]${cue} (${formatTime(chord.startSec)})`);
  }

  return lines.join('\n') + '\n';
}
