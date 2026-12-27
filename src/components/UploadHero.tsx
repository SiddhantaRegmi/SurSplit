import { useRef, useState } from 'react';
import { AudioLines, FileAudio, Play, Trash2, Upload } from 'lucide-react';
import type { RecentSession, SupportedLanguage } from '../types';
import type { SeparationEngine } from '../audio/htdemucsSeparator';
import { formatTime } from '../audio/wavEncoder';

interface UploadHeroProps {
  languageHint: SupportedLanguage;
  onLanguageHintChange: (lang: SupportedLanguage) => void;
  engine: SeparationEngine;
  onEngineChange: (engine: SeparationEngine) => void;
  isModelCached: boolean;
  isLowMemory: boolean;
  onFileSelected: (file: File) => void;
  onLoadSample: () => void;
  recentSessions: RecentSession[];
  onSelectSession: (session: RecentSession) => void;
  onDeleteSession: (id: string) => void;
  isBusy: boolean;
  errorMessage: string | null;
}

const LANGUAGE_OPTIONS: { id: SupportedLanguage; label: string }[] = [
  { id: 'auto', label: 'Auto-detect' },
  { id: 'Nepali', label: 'Nepali' },
  { id: 'Hindi', label: 'Hindi' },
  { id: 'English', label: 'English' },
];

const STUDIO_BACKDROP = '/src/assets/images/studio_mixer_backdrop_1798292153318.jpg';

export function UploadHero({
  languageHint,
  onLanguageHintChange,
  engine,
  onEngineChange,
  isModelCached,
  isLowMemory,
  onFileSelected,
  onLoadSample,
  recentSessions,
  onSelectSession,
  onDeleteSession,
  isBusy,
  errorMessage,
}: UploadHeroProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);

  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    onFileSelected(file);
    if (inputRef.current) inputRef.current.value = '';
  };

  return (
    <div className="mx-auto max-w-[1360px] px-5 py-10 sm:px-8 sm:py-14">
      {/* Main 2-column balanced hero split */}
      <section className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12 lg:gap-12">
        <div className="flex flex-col justify-center lg:col-span-6">
          <p className="text-xs font-medium tracking-wide text-[#9AA1AE]">
            Nepali · Hindi · English
          </p>
          <h1 className="font-display mt-3 max-w-xl text-[clamp(2.25rem,4.1vw,3.5rem)] leading-[1.08] font-bold tracking-tight text-[#F3F4F6] [text-wrap:balance]">
            Split any song into stems, lyrics, and chords.
          </h1>
          <p className="mt-4 max-w-[56ch] text-[15px] leading-relaxed text-[#9AA1AE]">
            Upload a recording to isolate vocals, chords, drums, and bass using Meta&apos;s HTDemucs neural model right in your browser. Extract Devanagari and romanized lyrics with chord charts, then export every track separately as WAV.
          </p>

          {/* Language hint & Separation engine selectors */}
          <div className="mt-7 flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end">
            <div>
              <span className="block text-xs font-medium text-[#9AA1AE] mb-2">
                Song language hint
              </span>
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-[#15181E] p-1 border border-white/[0.08]">
                {LANGUAGE_OPTIONS.map((opt) => {
                  const active = languageHint === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onLanguageHintChange(opt.id)}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E09F3E] ${
                        active
                          ? 'bg-[#252A34] text-[#F3F4F6]'
                          : 'text-[#9AA1AE] hover:text-[#F3F4F6]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <span className="block text-xs font-medium text-[#9AA1AE] mb-2">
                Stem separator
              </span>
              <div className="inline-flex items-center gap-1 rounded-lg bg-[#15181E] p-1 border border-white/[0.08]">
                <button
                  type="button"
                  onClick={() => onEngineChange('ai')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E09F3E] ${
                    engine === 'ai'
                      ? 'bg-[#252A34] text-[#F3F4F6]'
                      : 'text-[#9AA1AE] hover:text-[#F3F4F6]'
                  }`}
                >
                  HTDemucs AI
                </button>
                <button
                  type="button"
                  onClick={() => onEngineChange('dsp')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E09F3E] ${
                    engine === 'dsp'
                      ? 'bg-[#252A34] text-[#F3F4F6]'
                      : 'text-[#9AA1AE] hover:text-[#F3F4F6]'
                  }`}
                >
                  Fast DSP
                </button>
              </div>
            </div>
          </div>
          <p className="mt-2 text-xs text-[#6C7482]">
            {engine === 'ai'
              ? isLowMemory
                ? 'HTDemucs AI uses more RAM on 4 GB laptops — try short clips (< 3 min) and close other tabs.'
                : isModelCached
                  ? 'HTDemucs neural model is cached locally in your browser for real studio-quality separation.'
                  : 'First run downloads the 172 MB HTDemucs AI model once and caches it locally in your browser.'
              : isLowMemory
                ? 'Low-memory mode enabled automatically for your device to prevent browser crashes.'
                : 'Instant stereo/frequency preview with no download. Switch to HTDemucs AI for real songs.'}
          </p>

          {/* Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              if (!isBusy) handleFiles(e.dataTransfer.files);
            }}
            className={`mt-6 rounded-xl border border-dashed p-6 transition-colors ${
              isDragging
                ? 'border-[#E09F3E] bg-[#E09F3E]/10'
                : 'border-white/[0.16] bg-[#15181E] hover:border-white/[0.28]'
            }`}
          >
            <input
              ref={inputRef}
              type="file"
              accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm,.aac"
              className="hidden"
              onChange={(e) => handleFiles(e.target.files)}
            />
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3.5">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#1C2028] text-[#E09F3E]">
                  <FileAudio className="h-5 w-5" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-medium text-[#F3F4F6]">
                    Drop an audio file here
                  </p>
                  <p className="mt-0.5 text-xs text-[#9AA1AE]">
                    MP3, WAV, M4A, FLAC, or OGG
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => inputRef.current?.click()}
                  className="inline-flex h-10 items-center gap-2 rounded-md bg-[#E09F3E] px-5 text-sm font-semibold text-[#0E1013] whitespace-nowrap shrink-0 transition-colors hover:bg-[#EBB055] disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#F3F4F6]"
                >
                  <Upload className="h-4 w-4" aria-hidden="true" />
                  <span>Choose Audio</span>
                </button>
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-4">
            <button
              type="button"
              disabled={isBusy}
              onClick={onLoadSample}
              className="inline-flex items-center gap-2 text-xs font-medium text-[#9AA1AE] transition-colors hover:text-[#F3F4F6] disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5 text-[#E09F3E]" aria-hidden="true" />
              <span>Try built-in sample groove (15 sec stereo test)</span>
            </button>
          </div>

          {errorMessage && (
            <p className="mt-4 rounded-lg border border-[#E07A5F]/40 bg-[#E07A5F]/10 px-4 py-3 text-sm text-[#F3F4F6]" role="alert">
              {errorMessage}
            </p>
          )}
        </div>

        {/* Right studio console photograph */}
        <div className="lg:col-span-6">
          <div className="relative h-full min-h-[280px] overflow-hidden rounded-xl border border-white/[0.08] bg-[#15181E]">
            {!imageFailed ? (
              <img
                src={STUDIO_BACKDROP}
                alt="Analog studio mixing console faders under warm low-key tungsten lighting"
                referrerPolicy="no-referrer"
                onError={() => setImageFailed(true)}
                className="h-full w-full object-cover object-center lg:h-full"
              />
            ) : (
              <div className="flex h-full min-h-[280px] w-full flex-col items-center justify-center bg-gradient-to-br from-[#1C2028] via-[#15181E] to-[#0E1013] p-8 text-center">
                <AudioLines className="h-10 w-10 text-[#E09F3E]" aria-hidden="true" />
                <p className="font-display mt-4 text-lg font-semibold text-[#F3F4F6]">
                  4-Track Multitrack Separation
                </p>
              </div>
            )}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0E1013]/85 via-[#0E1013]/20 to-transparent"
            />
            <div className="absolute bottom-5 left-6 right-6 flex flex-wrap items-end justify-between gap-4">
              <div>
                <p className="text-xs text-[#9AA1AE]">4-Stem Isolation</p>
                <p className="font-display mt-0.5 text-lg font-semibold text-[#F3F4F6]">
                  Vocals · Chords · Drums · Bass
                </p>
              </div>
              <p className="font-mono text-xs text-[#F3F4F6]/80 tabular-nums">
                16-bit PCM WAV
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Hairline-separated capabilities strip */}
      <section className="mt-16 grid grid-cols-1 gap-8 border-t border-white/[0.08] pt-10 md:grid-cols-3">
        <div>
          <h2 className="font-display text-base font-semibold text-[#F3F4F6]">
            01. Separate 4 stems locally
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#9AA1AE]">
            Runs stereo center-panning extraction and spectral transient masking directly in the browser to split vocals, chords, drums, and bass without waiting in a queue.
          </p>
        </div>
        <div>
          <h2 className="font-display text-base font-semibold text-[#F3F4F6]">
            02. Nepali, Hindi, and English charts
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#9AA1AE]">
            Server-side audio analysis extracts Devanagari lyrics alongside easy-to-sing romanized lines, musical key, BPM, and time-aligned chord changes.
          </p>
        </div>
        <div>
          <h2 className="font-display text-base font-semibold text-[#F3F4F6]">
            03. Export every stem separately
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#9AA1AE]">
            Preview with solo, mute, and live level meters, then download vocals, chords, drums, and bass individually as WAV or bundled together with LRC and ChordPro charts.
          </p>
        </div>
      </section>

      {/* Recent analyses from localStorage */}
      {recentSessions.length > 0 && (
        <section className="mt-14 border-t border-white/[0.08] pt-10">
          <h2 className="font-display text-lg font-semibold text-[#F3F4F6]">
            Recent chord and lyric sheets
          </h2>
          <div className="mt-4 divide-y divide-white/[0.07] border-t border-b border-white/[0.07]">
            {recentSessions.map((session) => (
              <div
                key={session.id}
                className="flex items-center justify-between gap-4 py-3.5 transition-colors hover:bg-white/[0.02] px-2"
              >
                <button
                  type="button"
                  onClick={() => onSelectSession(session)}
                  className="min-w-0 flex-1 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E09F3E] rounded-sm"
                >
                  <p className="truncate text-sm font-medium text-[#F3F4F6]">
                    {session.title}
                  </p>
                  <p className="mt-0.5 text-xs text-[#9AA1AE] tabular-nums">
                    {session.language} · {session.key} · {session.bpm} BPM · {formatTime(session.durationSec)}
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteSession(session.id)}
                  aria-label={`Remove ${session.title}`}
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[#6C7482] transition-colors hover:bg-white/[0.06] hover:text-[#F3F4F6] cursor-pointer"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
