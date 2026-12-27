import { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  RotateCcw,
  SkipBack,
  SkipForward,
  Volume2,
} from 'lucide-react';
import type {
  LyricScriptMode,
  SongAnalysis,
  StemId,
  StemMetadata,
  StemState,
} from '../types';
import {
  buildChordProContent,
  buildLrcContent,
  buildLyricsText,
  formatTime,
  sanitizeFilename,
  triggerDownload,
} from '../audio/wavEncoder';
import { WaveformCanvas } from './WaveformCanvas';

export type MixerPreset = 'full' | 'vocals' | 'chords' | 'drums' | 'bass' | 'karaoke';

interface StemMixerProps {
  trackTitle: string;
  durationSec: number;
  currentTime: number;
  isPlaying: boolean;
  isLooping: boolean;
  masterVolume: number;
  stemMetadata: Record<StemId, StemMetadata> | null;
  stemStates: Record<StemId, StemState>;
  stemLevels: Record<StemId, number>; // 0..1 live RMS levels
  analysis: SongAnalysis | null;
  isSeparating: boolean;
  separationProgress: number;
  separationStage: string;
  activeEngineLabel: string | null;
  separationError: string | null;
  isAnalyzing: boolean;
  analysisError: string | null;
  isSampleTrack: boolean;
  scriptMode: LyricScriptMode;
  isExportingZip: boolean;
  onTogglePlay: () => void;
  onSeek: (sec: number) => void;
  onToggleLoop: () => void;
  onMasterVolumeChange: (val: number) => void;
  onStemVolumeChange: (id: StemId, val: number) => void;
  onToggleMute: (id: StemId) => void;
  onToggleSolo: (id: StemId) => void;
  onApplyPreset: (preset: MixerPreset) => void;
  onResetMixer: () => void;
  onExportStem: (id: StemId) => void;
  onExportOriginal: () => void;
  onExportAllZip: () => void;
  onRetryAnalysis: () => void;
  onResplitWithEngine: (engine: 'ai' | 'dsp') => void;
  onScriptModeChange: (mode: LyricScriptMode) => void;
  onReplaceTrack: () => void;
}

const STEM_ORDER: StemId[] = ['vocals', 'chords', 'drums', 'bass'];

const PRESET_BUTTONS: { id: MixerPreset; label: string }[] = [
  { id: 'full', label: 'Full Mix' },
  { id: 'vocals', label: 'Vocals Only' },
  { id: 'chords', label: 'Chords Only' },
  { id: 'drums', label: 'Drums Only' },
  { id: 'bass', label: 'Bass Only' },
  { id: 'karaoke', label: 'No Vocals' },
];

const SCRIPT_MODES: { id: LyricScriptMode; label: string }[] = [
  { id: 'native', label: 'Devanagari / Native' },
  { id: 'romanized', label: 'Romanized' },
  { id: 'both', label: 'Both' },
];

function detectActivePreset(states: Record<StemId, StemState>): MixerPreset | null {
  const soloIds = STEM_ORDER.filter((id) => states[id].solo);
  const mutedIds = STEM_ORDER.filter((id) => states[id].muted);
  if (soloIds.length === 0 && mutedIds.length === 0) return 'full';
  if (soloIds.length === 1 && mutedIds.length === 0) return soloIds[0];
  if (soloIds.length === 0 && mutedIds.length === 1 && mutedIds[0] === 'vocals') return 'karaoke';
  return null;
}

export function StemMixer({
  trackTitle,
  durationSec,
  currentTime,
  isPlaying,
  isLooping,
  masterVolume,
  stemMetadata,
  stemStates,
  stemLevels,
  analysis,
  isSeparating,
  separationProgress,
  separationStage,
  activeEngineLabel,
  separationError,
  isAnalyzing,
  analysisError,
  isSampleTrack,
  scriptMode,
  isExportingZip,
  onTogglePlay,
  onSeek,
  onToggleLoop,
  onMasterVolumeChange,
  onStemVolumeChange,
  onToggleMute,
  onToggleSolo,
  onApplyPreset,
  onResetMixer,
  onExportStem,
  onExportOriginal,
  onExportAllZip,
  onRetryAnalysis,
  onResplitWithEngine,
  onScriptModeChange,
  onReplaceTrack,
}: StemMixerProps) {
  const [copiedKey, setCopiedKey] = useState<'lyrics' | 'chords' | null>(null);

  const anySolo = STEM_ORDER.some((id) => stemStates[id].solo);
  const progress = durationSec > 0 ? Math.min(1, currentTime / durationSec) : 0;
  const activePreset = detectActivePreset(stemStates);

  const slug = sanitizeFilename(analysis?.title || trackTitle || 'sursplit-track');
  const hasRomanized = Boolean(analysis?.lyrics.some((l) => Boolean(l.romanized)));
  const uniqueChords = analysis ? Array.from(new Set(analysis.chords.map((c) => c.chord))) : [];

  const copyText = async (text: string, target: 'lyrics' | 'chords') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(target);
      setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="mx-auto max-w-[1360px] px-5 py-8 sm:px-8">
      {/* Track header & unboxed metadata */}
      <section id="mixer" className="scroll-mt-20">
        <div className="flex flex-col gap-5 border-b border-white/[0.08] pb-6 md:flex-row md:items-end md:justify-between">
          <div className="min-w-0">
            <h1 className="font-display truncate text-2xl font-bold tracking-tight text-[#F3F4F6] sm:text-3xl">
              {analysis?.title || trackTitle}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-[#9AA1AE] tabular-nums">
              <span>{analysis?.language || (isSampleTrack ? 'Instrumental sample' : 'Detecting language')}</span>
              {analysis?.key && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{analysis.key}</span>
                </>
              )}
              {analysis?.bpm ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{analysis.bpm} BPM</span>
                </>
              ) : null}
              {analysis?.timeSignature && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{analysis.timeSignature}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>{formatTime(durationSec)}</span>
              {activeEngineLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-[#E09F3E]">{activeEngineLabel}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {!isSeparating && activeEngineLabel?.startsWith('Fast DSP') && (
              <button
                type="button"
                onClick={() => onResplitWithEngine('ai')}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[#E09F3E]/60 bg-[#E09F3E]/10 px-3.5 text-xs font-medium text-[#E09F3E] whitespace-nowrap shrink-0 transition-colors hover:bg-[#E09F3E]/20 cursor-pointer"
              >
                <span>Upgrade with HTDemucs AI</span>
              </button>
            )}

            <button
              type="button"
              onClick={onResetMixer}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-white/[0.12] bg-transparent px-3.5 text-xs font-medium text-[#9AA1AE] whitespace-nowrap shrink-0 transition-colors hover:border-white/[0.24] hover:text-[#F3F4F6] cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reset Mix</span>
            </button>

            <button
              type="button"
              onClick={onReplaceTrack}
              className="inline-flex h-9 items-center rounded-md border border-white/[0.12] bg-transparent px-3.5 text-xs font-medium text-[#9AA1AE] whitespace-nowrap shrink-0 transition-colors hover:border-white/[0.24] hover:text-[#F3F4F6] cursor-pointer"
            >
              <span>New Song</span>
            </button>

            {stemMetadata && (
              <button
                type="button"
                onClick={onExportOriginal}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-white/[0.12] bg-[#1C2028] px-3.5 text-xs font-medium text-[#F3F4F6] whitespace-nowrap shrink-0 transition-colors hover:border-white/[0.28] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Original</span>
              </button>
            )}

            <button
              type="button"
              disabled={!stemMetadata || isSeparating || isExportingZip}
              onClick={onExportAllZip}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-[#E09F3E] px-4 text-xs font-semibold text-[#0E1013] whitespace-nowrap shrink-0 transition-colors hover:bg-[#EBB055] disabled:opacity-50 cursor-pointer"
            >
              {isExportingZip ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{isExportingZip ? 'Zipping Stems' : 'Export All (ZIP)'}</span>
            </button>
          </div>
        </div>

        {/* Separation progress */}
        {isSeparating && (
          <div className="mt-6 rounded-xl border border-white/[0.08] bg-[#15181E] p-5">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <Loader2 className="h-4 w-4 animate-spin text-[#E09F3E]" aria-hidden="true" />
                <span className="text-sm font-medium text-[#F3F4F6]">
                  {separationStage || 'Separating stems'}
                </span>
              </div>
              <span className="font-mono text-xs text-[#9AA1AE] tabular-nums">
                {separationProgress}%
              </span>
            </div>
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
              <div
                className="h-full rounded-full bg-[#E09F3E] transition-all duration-150"
                style={{ width: `${separationProgress}%` }}
              />
            </div>
          </div>
        )}

        {/* Honest separation error banner with explicit retry / Fast DSP options */}
        {separationError && !isSeparating && (
          <div
            role="alert"
            className="mt-4 flex flex-col gap-3 rounded-lg border border-[#E07A5F]/40 bg-[#E07A5F]/10 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="text-sm text-[#F3F4F6]">{separationError}</p>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => onResplitWithEngine('ai')}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/[0.2] px-3 text-xs font-medium text-[#F3F4F6] whitespace-nowrap hover:bg-white/[0.06] cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry HTDemucs</span>
              </button>
              <button
                type="button"
                onClick={() => onResplitWithEngine('dsp')}
                className="inline-flex h-8 items-center rounded-md bg-[#1C2028] border border-white/[0.14] px-3 text-xs font-medium text-[#F3F4F6] whitespace-nowrap hover:border-white/[0.3] cursor-pointer"
              >
                Use Fast DSP
              </button>
            </div>
          </div>
        )}

        {/* Analysis status or error */}
        {isAnalyzing && (
          <div className="mt-4 flex items-center gap-3 rounded-lg border border-white/[0.08] bg-[#15181E] px-4 py-3 text-xs text-[#9AA1AE]">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E09F3E]" aria-hidden="true" />
            <span>Transcribing lyrics (Devanagari &amp; romanized), key, BPM, and chord progression…</span>
          </div>
        )}

        {analysisError && !isAnalyzing && (
          <div
            role="alert"
            className="mt-4 flex flex-col gap-3 rounded-lg border border-[#E07A5F]/40 bg-[#E07A5F]/10 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="text-sm text-[#F3F4F6]">{analysisError}</p>
            {!isSampleTrack && (
              <button
                type="button"
                onClick={onRetryAnalysis}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/[0.2] px-3 text-xs font-medium text-[#F3F4F6] whitespace-nowrap shrink-0 hover:bg-white/[0.06] cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry Analysis</span>
              </button>
            )}
          </div>
        )}

        {/* Quick isolation preset buttons */}
        {stemMetadata && (
          <div className="mt-6 flex flex-wrap items-center gap-2">
            <span className="mr-1 text-xs text-[#6C7482]">Quick monitor:</span>
            {PRESET_BUTTONS.map((p) => {
              const isActive = activePreset === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onApplyPreset(p.id)}
                  className={`rounded-md border px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    isActive
                      ? 'border-[#E09F3E] bg-[#E09F3E]/15 text-[#F3F4F6]'
                      : 'border-white/[0.08] bg-[#15181E] text-[#9AA1AE] hover:text-[#F3F4F6]'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        )}

        {/* 4 Synchronized Multitrack Stem Lanes with real-time RMS level meters */}
        {stemMetadata && (
          <div
            aria-label="Stem mixer tracks"
            className="mt-3 rounded-xl border border-white/[0.08] bg-[#15181E] divide-y divide-white/[0.07] overflow-hidden"
          >
            {STEM_ORDER.map((id) => {
              const meta = stemMetadata[id];
              const state = stemStates[id];
              const effectivelyMuted = state.muted || (anySolo && !state.solo);
              const level = effectivelyMuted ? 0 : Math.min(1, stemLevels[id] ?? 0);

              return (
                <div
                  key={id}
                  className="grid grid-cols-1 items-center gap-4 px-4 py-4 sm:px-5 lg:grid-cols-12"
                >
                  {/* Identity, live meter bar, Mute/Solo */}
                  <div className="flex items-center justify-between gap-3 lg:col-span-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="h-2.5 w-2.5 rounded-[2px] shrink-0"
                          style={{ backgroundColor: meta.color }}
                        />
                        <span className="text-sm font-semibold text-[#F3F4F6]">
                          {meta.label}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-[#6C7482]">
                        {meta.subtitle}
                      </p>
                      {/* Live RMS output meter */}
                      <div className="mt-2 h-1.5 w-full max-w-[140px] overflow-hidden rounded-full bg-white/[0.07]">
                        <div
                          className="h-full rounded-full transition-[width] duration-75"
                          style={{
                            width: `${Math.round(level * 100)}%`,
                            backgroundColor: meta.color,
                          }}
                        />
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => onToggleMute(id)}
                        aria-pressed={state.muted}
                        title={`Mute ${meta.label}`}
                        className={`h-9 w-9 rounded-md border text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E09F3E] ${
                          state.muted
                            ? 'border-[#E07A5F] bg-[#E07A5F]/20 text-[#F3F4F6]'
                            : 'border-white/[0.1] bg-[#1C2028] text-[#9AA1AE] hover:text-[#F3F4F6]'
                        }`}
                      >
                        M
                      </button>
                      <button
                        type="button"
                        onClick={() => onToggleSolo(id)}
                        aria-pressed={state.solo}
                        title={`Solo ${meta.label}`}
                        className={`h-9 w-9 rounded-md border text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E09F3E] ${
                          state.solo
                            ? 'border-[#E09F3E] bg-[#E09F3E] text-[#0E1013]'
                            : 'border-white/[0.1] bg-[#1C2028] text-[#9AA1AE] hover:text-[#F3F4F6]'
                        }`}
                      >
                        S
                      </button>
                    </div>
                  </div>

                  {/* Volume fader */}
                  <div className="flex items-center gap-3 lg:col-span-2">
                    <input
                      type="range"
                      min={0}
                      max={125}
                      step={1}
                      value={Math.round(state.volume * 100)}
                      aria-label={`${meta.label} volume`}
                      onChange={(e) => onStemVolumeChange(id, Number(e.target.value) / 100)}
                      className="studio-fader w-full"
                    />
                    <span className="w-10 text-right font-mono text-xs text-[#9AA1AE] tabular-nums shrink-0">
                      {Math.round(state.volume * 100)}%
                    </span>
                  </div>

                  {/* Interactive scrubbable waveform */}
                  <div className="lg:col-span-6">
                    <WaveformCanvas
                      peaks={meta.peaks}
                      color={meta.color}
                      progress={progress}
                      muted={effectivelyMuted}
                      height={54}
                      label={meta.label}
                      onSeek={(ratio) => onSeek(ratio * durationSec)}
                    />
                  </div>

                  {/* Individual WAV export */}
                  <div className="flex justify-end lg:col-span-1">
                    <button
                      type="button"
                      onClick={() => onExportStem(id)}
                      className="inline-flex h-9 items-center gap-1.5 rounded-md border border-white/[0.1] bg-[#1C2028] px-3 text-xs font-medium text-[#F3F4F6] whitespace-nowrap shrink-0 transition-colors hover:border-[#E09F3E]/60 hover:text-[#E09F3E] cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>WAV</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Synchronized Transport Controls */}
        <div
          aria-label="Playback transport"
          className="mt-5 flex flex-col gap-4 rounded-xl border border-white/[0.08] bg-[#15181E] px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={!stemMetadata}
              onClick={() => onSeek(Math.max(0, currentTime - 10))}
              aria-label="Back 10 seconds"
              className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-white/[0.1] bg-[#1C2028] text-[#9AA1AE] transition-colors hover:text-[#F3F4F6] disabled:opacity-40 cursor-pointer"
            >
              <SkipBack className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={!stemMetadata || isSeparating}
              onClick={onTogglePlay}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              className="inline-flex h-11 w-11 items-center justify-center rounded-md bg-[#E09F3E] text-[#0E1013] transition-colors hover:bg-[#EBB055] disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#F3F4F6]"
            >
              {isPlaying ? (
                <Pause className="h-5 w-5 fill-current" aria-hidden="true" />
              ) : (
                <Play className="h-5 w-5 fill-current ml-0.5" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              disabled={!stemMetadata}
              onClick={() => onSeek(Math.min(durationSec, currentTime + 10))}
              aria-label="Forward 10 seconds"
              className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-white/[0.1] bg-[#1C2028] text-[#9AA1AE] transition-colors hover:text-[#F3F4F6] disabled:opacity-40 cursor-pointer"
            >
              <SkipForward className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={onToggleLoop}
              aria-pressed={isLooping}
              aria-label="Toggle loop"
              className={`inline-flex h-10 w-10 items-center justify-center rounded-md border transition-colors cursor-pointer ${
                isLooping
                  ? 'border-[#E09F3E] bg-[#E09F3E]/15 text-[#E09F3E]'
                  : 'border-white/[0.1] bg-[#1C2028] text-[#9AA1AE] hover:text-[#F3F4F6]'
              }`}
            >
              <Repeat className="h-4 w-4" aria-hidden="true" />
            </button>

            <div className="ml-2 font-mono text-sm text-[#F3F4F6] tabular-nums">
              {formatTime(currentTime)}
              <span className="mx-1.5 text-[#6C7482]">/</span>
              <span className="text-[#9AA1AE]">{formatTime(durationSec)}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 sm:w-56">
            <Volume2 className="h-4 w-4 text-[#9AA1AE] shrink-0" aria-hidden="true" />
            <input
              type="range"
              min={0}
              max={120}
              step={1}
              value={Math.round(masterVolume * 100)}
              aria-label="Master volume"
              onChange={(e) => onMasterVolumeChange(Number(e.target.value) / 100)}
              className="studio-fader w-full"
            />
            <span className="w-10 text-right font-mono text-xs text-[#9AA1AE] tabular-nums shrink-0">
              {Math.round(masterVolume * 100)}%
            </span>
          </div>
        </div>
      </section>

      {/* Inline Lyrics & Chords section on the exact same first page */}
      <div className="mt-10 grid grid-cols-1 gap-10 border-t border-white/[0.08] pt-10 lg:grid-cols-12">
        {/* Lyrics Column */}
        <section id="lyrics" className="scroll-mt-20 lg:col-span-7">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-lg font-semibold text-[#F3F4F6]">
              Timed Lyrics
            </h2>

            <div className="flex flex-wrap items-center gap-2">
              {hasRomanized && (
                <div className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#15181E] p-1">
                  {SCRIPT_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => onScriptModeChange(m.id)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                        scriptMode === m.id
                          ? 'bg-[#252A34] text-[#F3F4F6]'
                          : 'text-[#9AA1AE] hover:text-[#F3F4F6]'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              )}

              {analysis && analysis.lyrics.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => copyText(buildLyricsText(analysis, scriptMode), 'lyrics')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/[0.1] px-2.5 text-xs font-medium text-[#9AA1AE] hover:text-[#F3F4F6] cursor-pointer"
                  >
                    {copiedKey === 'lyrics' ? <Check className="h-3.5 w-3.5 text-[#4E9F8F]" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedKey === 'lyrics' ? 'Copied' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      triggerDownload(
                        new Blob([buildLrcContent(analysis, scriptMode)], { type: 'text/plain;charset=utf-8' }),
                        `${slug}.lrc`
                      )
                    }
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/[0.1] px-2.5 text-xs font-medium text-[#F3F4F6] hover:border-[#E09F3E]/60 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>LRC</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {!analysis || analysis.lyrics.length === 0 ? (
            <div className="rounded-xl border border-white/[0.08] bg-[#15181E] p-6 text-sm text-[#9AA1AE]">
              {isSampleTrack
                ? 'This built-in sample groove is instrumental so you can test the 4 separated stems immediately. Upload a Nepali, Hindi, or English song to extract full timed lyrics.'
                : isAnalyzing
                  ? 'Listening to your track and transcribing timed lyrics…'
                  : 'No sung lyrics detected in this audio track.'}
            </div>
          ) : (
            <div className="studio-scroll max-h-[520px] overflow-y-auto divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-[#15181E]">
              {analysis.lyrics.map((line, idx) => {
                const isActive =
                  Boolean(stemMetadata) &&
                  currentTime >= line.startSec &&
                  currentTime < line.endSec + 0.15;
                return (
                  <button
                    key={`${line.startSec}-${idx}`}
                    type="button"
                    disabled={!stemMetadata}
                    onClick={() => onSeek(line.startSec)}
                    className={`flex w-full items-start gap-4 px-5 py-3.5 text-left transition-colors ${
                      stemMetadata ? 'cursor-pointer hover:bg-white/[0.03]' : 'cursor-default'
                    } ${isActive ? 'bg-[#E09F3E]/10' : ''}`}
                  >
                    <span className="font-mono mt-0.5 w-11 shrink-0 text-xs text-[#6C7482] tabular-nums">
                      {formatTime(line.startSec)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <span className="block text-[11px] font-medium text-[#6C7482]">
                        {line.section}
                      </span>
                      {(scriptMode === 'native' || scriptMode === 'both' || !line.romanized) && (
                        <p
                          className={`font-devanagari mt-0.5 text-base leading-relaxed ${
                            isActive ? 'font-semibold text-[#F3F4F6]' : 'text-[#F3F4F6]/90'
                          }`}
                        >
                          {line.text}
                        </p>
                      )}
                      {line.romanized && (scriptMode === 'romanized' || scriptMode === 'both') && (
                        <p className={`mt-0.5 text-sm ${isActive ? 'text-[#E09F3E]' : 'text-[#9AA1AE]'}`}>
                          {line.romanized}
                        </p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Chords Column */}
        <section id="chords" className="scroll-mt-20 lg:col-span-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-lg font-semibold text-[#F3F4F6]">
              Chord Progression
            </h2>
            {analysis && analysis.chords.length > 0 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => copyText(buildChordProContent(analysis), 'chords')}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/[0.1] px-2.5 text-xs font-medium text-[#9AA1AE] hover:text-[#F3F4F6] cursor-pointer"
                >
                  {copiedKey === 'chords' ? <Check className="h-3.5 w-3.5 text-[#4E9F8F]" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>{copiedKey === 'chords' ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    triggerDownload(
                      new Blob([buildChordProContent(analysis)], { type: 'text/plain;charset=utf-8' }),
                      `${slug}-chords.cho`
                    )
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/[0.1] px-2.5 text-xs font-medium text-[#F3F4F6] hover:border-[#E09F3E]/60 cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>ChordPro</span>
                </button>
              </div>
            )}
          </div>

          {uniqueChords.length > 0 && (
            <div className="mb-4 flex flex-wrap gap-2">
              {uniqueChords.map((chord) => (
                <span
                  key={chord}
                  className="font-mono rounded-md border border-white/[0.1] bg-[#15181E] px-3 py-1 text-sm font-medium text-[#D9A441]"
                >
                  {chord}
                </span>
              ))}
            </div>
          )}

          {!analysis || analysis.chords.length === 0 ? (
            <div className="rounded-xl border border-white/[0.08] bg-[#15181E] p-6 text-sm text-[#9AA1AE]">
              {isAnalyzing ? 'Analyzing chord progression…' : 'No chord changes detected yet.'}
            </div>
          ) : (
            <div className="studio-scroll max-h-[465px] overflow-y-auto divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-[#15181E]">
              {analysis.chords.map((c, idx) => {
                const isActive =
                  Boolean(stemMetadata) &&
                  currentTime >= c.startSec &&
                  currentTime < c.endSec + 0.1;
                return (
                  <button
                    key={`${c.chord}-${c.startSec}-${idx}`}
                    type="button"
                    disabled={!stemMetadata}
                    onClick={() => onSeek(c.startSec)}
                    className={`flex w-full items-center gap-4 px-5 py-3 text-left transition-colors ${
                      stemMetadata ? 'cursor-pointer hover:bg-white/[0.03]' : 'cursor-default'
                    } ${isActive ? 'bg-[#D9A441]/12' : ''}`}
                  >
                    <span className="font-mono w-11 shrink-0 text-xs text-[#6C7482] tabular-nums">
                      {formatTime(c.startSec)}
                    </span>
                    <span className="font-mono w-14 shrink-0 text-sm font-semibold text-[#D9A441]">
                      {c.chord}
                    </span>
                    <span className="font-devanagari truncate text-xs text-[#9AA1AE]">
                      {c.lyricSnippet}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
