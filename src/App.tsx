import { useCallback, useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import type {
  LyricScriptMode,
  RecentSession,
  SongAnalysis,
  StemId,
  StemMetadata,
  StemState,
  SupportedLanguage,
} from './types';
import {
  audioBufferToWavBlob,
  buildChordProContent,
  buildLrcContent,
  createCompactAnalysisWav,
  sanitizeFilename,
  triggerDownload,
} from './audio/wavEncoder';
import { generateSampleMultitrack, separateAudioIntoStems } from './audio/stemSeparator';
import {
  isHtdemucsCached,
  isLowMemoryDevice,
  separateWithHtdemucs,
  type SeparationEngine,
} from './audio/htdemucsSeparator';
import { TopBar } from './components/TopBar';
import { UploadHero } from './components/UploadHero';
import { StemMixer, type MixerPreset } from './components/StemMixer';

const STORAGE_KEY = 'sursplit_recent_sessions_v1';
const STEM_IDS: StemId[] = ['vocals', 'chords', 'drums', 'bass'];

const DEFAULT_STEM_STATES: Record<StemId, StemState> = {
  vocals: { volume: 1, muted: false, solo: false },
  chords: { volume: 1, muted: false, solo: false },
  drums: { volume: 1, muted: false, solo: false },
  bass: { volume: 1, muted: false, solo: false },
};

const ZERO_LEVELS: Record<StemId, number> = {
  vocals: 0,
  chords: 0,
  drums: 0,
  bass: 0,
};

function loadRecentSessions(): RecentSession[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 8) : [];
  } catch {
    return [];
  }
}

function saveRecentSessions(sessions: RecentSession[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions.slice(0, 8)));
  } catch {
    // Ignore storage quota failures
  }
}

export default function App() {
  const [languageHint, setLanguageHint] = useState<SupportedLanguage>('auto');
  const [scriptMode, setScriptMode] = useState<LyricScriptMode>('both');
  const [isLowMemory] = useState<boolean>(() => isLowMemoryDevice());
  const [engine, setEngine] = useState<SeparationEngine>(() => (isLowMemoryDevice() ? 'dsp' : 'ai'));
  const [isModelCached, setIsModelCached] = useState(false);

  // Track & analysis state
  const [trackTitle, setTrackTitle] = useState('');
  const [durationSec, setDurationSec] = useState(0);
  const [hasLoadedTrack, setHasLoadedTrack] = useState(false);
  const [isSampleTrack, setIsSampleTrack] = useState(false);
  const [stemMetadata, setStemMetadata] = useState<Record<StemId, StemMetadata> | null>(null);
  const [stemStates, setStemStates] = useState<Record<StemId, StemState>>(DEFAULT_STEM_STATES);
  const [stemLevels, setStemLevels] = useState<Record<StemId, number>>(ZERO_LEVELS);
  const [analysis, setAnalysis] = useState<SongAnalysis | null>(null);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLooping, setIsLooping] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [masterVolume, setMasterVolume] = useState(0.92);

  // Processing state
  const [isSeparating, setIsSeparating] = useState(false);
  const [separationProgress, setSeparationProgress] = useState(0);
  const [separationStage, setSeparationStage] = useState('');
  const [activeEngineLabel, setActiveEngineLabel] = useState<string | null>(null);
  const [separationError, setSeparationError] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isExportingZip, setIsExportingZip] = useState(false);
  const [recentSessions, setRecentSessions] = useState<RecentSession[]>(() => loadRecentSessions());

  useEffect(() => {
    void isHtdemucsCached().then(setIsModelCached);
  }, []);

  // Web Audio & file refs
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const masterGainRef = useRef<GainNode | null>(null);
  const stemBuffersRef = useRef<Record<StemId, AudioBuffer> | null>(null);
  const originalBufferRef = useRef<AudioBuffer | null>(null);
  const gainNodesRef = useRef<Partial<Record<StemId, GainNode>>>({});
  const analyserNodesRef = useRef<Partial<Record<StemId, AnalyserNode>>>({});
  const meterScratchRef = useRef<Float32Array<ArrayBuffer>>(new Float32Array(256));
  const sourceNodesRef = useRef<AudioBufferSourceNode[]>([]);
  const playStartedAtRef = useRef(0);
  const playOffsetRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const isLoopingRef = useRef(isLooping);
  const durationRef = useRef(durationSec);
  const isPlayingRef = useRef(isPlaying);
  const lastFileRef = useRef<File | null>(null);

  useEffect(() => {
    isLoopingRef.current = isLooping;
  }, [isLooping]);

  useEffect(() => {
    durationRef.current = durationSec;
  }, [durationSec]);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const ensureAudioContext = useCallback(() => {
    if (!audioCtxRef.current) {
      const ctx = new AudioContext();
      const master = ctx.createGain();
      master.gain.value = masterVolume;
      master.connect(ctx.destination);
      audioCtxRef.current = ctx;
      masterGainRef.current = master;
    }
    if (audioCtxRef.current.state === 'suspended') {
      void audioCtxRef.current.resume();
    }
    return audioCtxRef.current;
  }, [masterVolume]);

  const applyGainValues = useCallback((states: Record<StemId, StemState>, master: number) => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const now = ctx.currentTime;
    if (masterGainRef.current) {
      masterGainRef.current.gain.cancelScheduledValues(now);
      masterGainRef.current.gain.setValueAtTime(master, now);
    }
    const anySolo = STEM_IDS.some((id) => states[id].solo);
    for (const id of STEM_IDS) {
      const node = gainNodesRef.current[id];
      if (!node) continue;
      const st = states[id];
      const audible = !st.muted && (!anySolo || st.solo);
      node.gain.cancelScheduledValues(now);
      node.gain.setValueAtTime(audible ? st.volume : 0, now);
    }
  }, []);

  useEffect(() => {
    applyGainValues(stemStates, masterVolume);
  }, [stemStates, masterVolume, applyGainValues]);

  const stopSources = useCallback(() => {
    isPlayingRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    for (const src of sourceNodesRef.current) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Source may already have ended
      }
    }
    sourceNodesRef.current = [];
    setStemLevels(ZERO_LEVELS);
  }, []);

  const startPlaybackFrom = useCallback(
    (offsetSec: number) => {
      const buffers = stemBuffersRef.current;
      if (!buffers) return;
      const ctx = ensureAudioContext();
      const master = masterGainRef.current;
      if (!master) return;

      stopSources();

      const total = durationRef.current;
      const safeOffset = Math.max(0, Math.min(Math.max(0, total - 0.02), offsetSec));
      const anySolo = STEM_IDS.some((id) => stemStates[id].solo);

      const sources: AudioBufferSourceNode[] = [];
      for (const id of STEM_IDS) {
        const src = ctx.createBufferSource();
        src.buffer = buffers[id];

        let gainNode = gainNodesRef.current[id];
        let analyser = analyserNodesRef.current[id];
        if (!gainNode) {
          gainNode = ctx.createGain();
          analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          gainNode.connect(analyser);
          analyser.connect(master);
          gainNodesRef.current[id] = gainNode;
          analyserNodesRef.current[id] = analyser;
        }
        const st = stemStates[id];
        const audible = !st.muted && (!anySolo || st.solo);
        gainNode.gain.cancelScheduledValues(ctx.currentTime);
        gainNode.gain.setValueAtTime(audible ? st.volume : 0, ctx.currentTime);

        src.connect(gainNode);
        src.start(0, safeOffset);
        sources.push(src);
      }

      sourceNodesRef.current = sources;
      playOffsetRef.current = safeOffset;
      playStartedAtRef.current = ctx.currentTime;
      isPlayingRef.current = true; // Set synchronously so the first animation frame never exits early
      setCurrentTime(safeOffset);
      setIsPlaying(true);

      const tick = () => {
        if (!audioCtxRef.current || !isPlayingRef.current) return;
        const elapsed = audioCtxRef.current.currentTime - playStartedAtRef.current;
        const pos = playOffsetRef.current + elapsed;
        const limit = durationRef.current;

        if (pos >= limit) {
          if (isLoopingRef.current && limit > 0.2) {
            startPlaybackFrom(0);
            return;
          }
          stopSources();
          playOffsetRef.current = 0;
          setCurrentTime(0);
          setIsPlaying(false);
          return;
        }

        // Update live RMS meters from each stem's AnalyserNode
        const scratch = meterScratchRef.current;
        const nextLevels: Record<StemId, number> = {
          vocals: 0,
          chords: 0,
          drums: 0,
          bass: 0,
        };
        for (const id of STEM_IDS) {
          const analyser = analyserNodesRef.current[id];
          if (!analyser) continue;
          analyser.getFloatTimeDomainData(scratch);
          let sumSq = 0;
          for (let i = 0; i < scratch.length; i++) {
            sumSq += scratch[i] * scratch[i];
          }
          const rms = Math.sqrt(sumSq / scratch.length);
          nextLevels[id] = Math.min(1, rms * 3.2);
        }
        setStemLevels(nextLevels);
        setCurrentTime(pos);
        rafRef.current = requestAnimationFrame(tick);
      };

      rafRef.current = requestAnimationFrame(tick);
    },
    [ensureAudioContext, stemStates, stopSources]
  );

  const handleTogglePlay = useCallback(() => {
    if (!stemBuffersRef.current) return;
    if (isPlaying) {
      if (audioCtxRef.current) {
        const elapsed = audioCtxRef.current.currentTime - playStartedAtRef.current;
        playOffsetRef.current = Math.min(durationRef.current, playOffsetRef.current + elapsed);
        setCurrentTime(playOffsetRef.current);
      }
      stopSources();
      setIsPlaying(false);
    } else {
      startPlaybackFrom(playOffsetRef.current >= durationRef.current - 0.05 ? 0 : playOffsetRef.current);
    }
  }, [isPlaying, startPlaybackFrom, stopSources]);

  const handleSeek = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(durationRef.current, sec));
      playOffsetRef.current = clamped;
      setCurrentTime(clamped);
      if (isPlaying) {
        startPlaybackFrom(clamped);
      }
    },
    [isPlaying, startPlaybackFrom]
  );

  const handleApplyPreset = useCallback((preset: MixerPreset) => {
    setStemStates((prev) => {
      const next = { ...prev };
      for (const id of STEM_IDS) {
        if (preset === 'full') {
          next[id] = { ...prev[id], muted: false, solo: false };
        } else if (preset === 'karaoke') {
          next[id] = { ...prev[id], muted: id === 'vocals', solo: false };
        } else {
          next[id] = { ...prev[id], muted: false, solo: id === preset };
        }
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
      if (!stemBuffersRef.current || isSeparating) return;
      e.preventDefault();
      handleTogglePlay();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleTogglePlay, isSeparating]);

  useEffect(() => {
    return () => {
      stopSources();
      if (audioCtxRef.current) {
        void audioCtxRef.current.close();
      }
    };
  }, [stopSources]);

  const runServerAnalysis = useCallback(
    async (audioBuffer: AudioBuffer, title: string, hint: SupportedLanguage, originalFile?: File | null) => {
      setIsAnalyzing(true);
      setAnalysisError(null);
      try {
        let uploadBlob: Blob;
        let filename = `${sanitizeFilename(title)}.wav`;

        // Keep payload safely under Vercel's 4.5 MB serverless request body limit
        if (originalFile && originalFile.size <= 3.5 * 1024 * 1024) {
          uploadBlob = originalFile;
          filename = originalFile.name;
        } else {
          uploadBlob = await createCompactAnalysisWav(audioBuffer, 3.8 * 1024 * 1024);
        }

        const form = new FormData();
        form.append('audio', uploadBlob, filename);
        form.append('languageHint', hint);
        form.append('title', title);
        form.append('durationSec', String(audioBuffer.duration.toFixed(2)));

        const res = await fetch('/api/analyze', {
          method: 'POST',
          body: form,
        });

        const rawText = await res.text();
        let payload: Record<string, unknown> | null = null;
        try {
          payload = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          payload = null;
        }

        if (!res.ok) {
          const serverMsg = typeof payload?.error === 'string' ? payload.error : '';
          if (serverMsg) {
            throw new Error(serverMsg);
          }
          if (res.status === 413) {
            throw new Error('Audio clip exceeded the server upload size limit (4.5 MB).');
          }
          if (res.status === 404 || res.status === 405) {
            throw new Error('Analysis API endpoint (/api/analyze) is unavailable on this host.');
          }
          if (res.status === 504) {
            throw new Error('Analysis timed out on the server. Please retry with a shorter clip.');
          }
          throw new Error(`Analysis request failed (HTTP ${res.status}).`);
        }

        if (!payload) {
          throw new Error('Invalid JSON response from /api/analyze.');
        }

        const result = payload as unknown as SongAnalysis;
        setAnalysis(result);
        setScriptMode(result.lyrics.some((l) => Boolean(l.romanized)) ? 'both' : 'native');

        const session: RecentSession = {
          id: `${Date.now()}`,
          title: result.title || title,
          language: result.language,
          key: result.key,
          bpm: result.bpm,
          durationSec: result.durationSec || audioBuffer.duration,
          createdAt: new Date().toISOString(),
          analysis: result,
        };
        setRecentSessions((prev) => {
          const updated = [session, ...prev.filter((s) => s.title !== session.title)].slice(0, 8);
          saveRecentSessions(updated);
          return updated;
        });
      } catch (err) {
        setAnalysisError(err instanceof Error ? err.message : 'Failed to analyze this track.');
      } finally {
        setIsAnalyzing(false);
      }
    },
    []
  );

  const runSeparationEngine = useCallback(
    async (buffer: AudioBuffer, ctx: AudioContext, selectedEngine: SeparationEngine) => {
      setIsSeparating(true);
      setSeparationError(null);
      setSeparationProgress(2);
      setSeparationStage(
        selectedEngine === 'ai' ? 'Starting HTDemucs AI neural separation' : 'Starting Fast DSP separation'
      );

      try {
        if (selectedEngine === 'ai') {
          const result = await separateWithHtdemucs(buffer, ctx, (pct, stage) => {
            setSeparationProgress(pct);
            setSeparationStage(stage);
          });
          stemBuffersRef.current = result.stems;
          originalBufferRef.current = result.original;
          setStemMetadata(result.metadata);
          setActiveEngineLabel(`HTDemucs AI · ${result.backend}`);
          setIsModelCached(true);
        } else {
          const result = await separateAudioIntoStems(buffer, ctx, (pct, stage) => {
            setSeparationProgress(pct);
            setSeparationStage(stage);
          });
          stemBuffersRef.current = result.stems;
          setStemMetadata(result.metadata);
          setActiveEngineLabel('Fast DSP Preview');
        }
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Separation failed in this browser.';
        setSeparationError(
          selectedEngine === 'ai'
            ? `HTDemucs AI could not finish (${msg}). Retry or switch to Fast DSP.`
            : 'Could not separate stems from this audio file.'
        );
      } finally {
        setIsSeparating(false);
      }
    },
    []
  );

  const processAudioBuffer = useCallback(
    async (buffer: AudioBuffer, title: string, sample: boolean, file?: File | null) => {
      const ctx = ensureAudioContext();
      stopSources();
      setIsPlaying(false);
      setCurrentTime(0);
      playOffsetRef.current = 0;

      originalBufferRef.current = buffer;
      stemBuffersRef.current = null;
      setStemMetadata(null);
      setStemStates(DEFAULT_STEM_STATES);
      setActiveEngineLabel(null);
      setSeparationError(null);
      setTrackTitle(title);
      setDurationSec(buffer.duration);
      setHasLoadedTrack(true);
      setIsSampleTrack(sample);
      setAnalysis(null);
      setAnalysisError(null);
      setUploadError(null);

      if (sample) {
        setAnalysis({
          title: 'Kathmandu Dusk (Sample Groove)',
          language: 'English',
          key: 'G Major',
          bpm: 96,
          timeSignature: '4/4',
          durationSec: buffer.duration,
          summary: 'Built-in 15-second stereo test loop with panned chords, sub bass, drums, and center lead melody.',
          sections: [
            { label: 'Part A', startSec: 0, endSec: 5 },
            { label: 'Part B', startSec: 5, endSec: 10 },
            { label: 'Part C', startSec: 10, endSec: buffer.duration },
          ],
          lyrics: [],
          chords: [
            { startSec: 0, endSec: 2.5, chord: 'G', lyricSnippet: 'Part A' },
            { startSec: 2.5, endSec: 5, chord: 'Em', lyricSnippet: 'Part A' },
            { startSec: 5, endSec: 7.5, chord: 'C', lyricSnippet: 'Part B' },
            { startSec: 7.5, endSec: 10, chord: 'D', lyricSnippet: 'Part B' },
            { startSec: 10, endSec: 12.5, chord: 'G', lyricSnippet: 'Part C' },
            { startSec: 12.5, endSec: buffer.duration, chord: 'D', lyricSnippet: 'Part C' },
          ],
        });
      } else {
        // Run server analysis first so its temporary WAV buffer is freed before stem separation begins
        await runServerAnalysis(buffer, title, languageHint, file);
      }

      const chosenEngine: SeparationEngine = sample ? 'dsp' : engine;
      await runSeparationEngine(buffer, ctx, chosenEngine);
    },
    [engine, ensureAudioContext, languageHint, runSeparationEngine, runServerAnalysis, stopSources]
  );

  const handleResplitWithEngine = useCallback(
    (targetEngine: SeparationEngine) => {
      if (!originalBufferRef.current) return;
      const ctx = ensureAudioContext();
      stopSources();
      setIsPlaying(false);
      setCurrentTime(0);
      playOffsetRef.current = 0;
      stemBuffersRef.current = null;
      setStemMetadata(null);
      setActiveEngineLabel(null);
      setStemStates(DEFAULT_STEM_STATES);
      setEngine(targetEngine);
      void runSeparationEngine(originalBufferRef.current, ctx, targetEngine);
    },
    [ensureAudioContext, runSeparationEngine, stopSources]
  );

  const handleFileSelected = useCallback(
    async (file: File) => {
      setUploadError(null);
      const maxSizeMb = isLowMemory ? 40 : 80;
      if (file.size > maxSizeMb * 1024 * 1024) {
        setUploadError(`Please choose an audio file smaller than ${maxSizeMb} MB.`);
        return;
      }

      try {
        const ctx = ensureAudioContext();
        const arrayBuf = await file.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrayBuf);
        const cleanTitle = file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Untitled Track';
        lastFileRef.current = file;
        await processAudioBuffer(decoded, cleanTitle, false, file);
      } catch {
        setUploadError('Could not decode this audio file. Try a smaller MP3, WAV, M4A, or OGG track.');
      }
    },
    [ensureAudioContext, isLowMemory, processAudioBuffer]
  );

  const handleLoadSample = useCallback(async () => {
    setUploadError(null);
    lastFileRef.current = null;
    try {
      const ctx = ensureAudioContext();
      stopSources();
      setIsPlaying(false);
      setCurrentTime(0);
      playOffsetRef.current = 0;

      const sample = await generateSampleMultitrack(ctx);
      originalBufferRef.current = sample.result.original;
      stemBuffersRef.current = sample.result.stems;
      setStemMetadata(sample.result.metadata);
      setStemStates(DEFAULT_STEM_STATES);
      setActiveEngineLabel('Sample Multitrack · 4 isolated buses');
      setSeparationError(null);
      setTrackTitle(sample.title);
      setDurationSec(sample.durationSec);
      setHasLoadedTrack(true);
      setIsSampleTrack(true);
      setAnalysisError(null);
      setIsSeparating(false);
      setAnalysis({
        title: sample.title,
        language: 'English',
        key: 'G Major',
        bpm: 96,
        timeSignature: '4/4',
        durationSec: sample.durationSec,
        summary: 'Built-in 15-second stereo groove rendered from 4 separate instrument buses so you can hear pure isolated Vocals, Chords, Drums, and Bass.',
        sections: [
          { label: 'Part A', startSec: 0, endSec: 5 },
          { label: 'Part B', startSec: 5, endSec: 10 },
          { label: 'Part C', startSec: 10, endSec: sample.durationSec },
        ],
        lyrics: [],
        chords: [
          { startSec: 0, endSec: 2.5, chord: 'G', lyricSnippet: 'Part A' },
          { startSec: 2.5, endSec: 5, chord: 'Em', lyricSnippet: 'Part A' },
          { startSec: 5, endSec: 7.5, chord: 'C', lyricSnippet: 'Part B' },
          { startSec: 7.5, endSec: 10, chord: 'D', lyricSnippet: 'Part B' },
          { startSec: 10, endSec: 12.5, chord: 'G', lyricSnippet: 'Part C' },
          { startSec: 12.5, endSec: sample.durationSec, chord: 'D', lyricSnippet: 'Part C' },
        ],
      });
    } catch {
      setUploadError('Unable to initialize Web Audio in this browser.');
    }
  }, [ensureAudioContext, stopSources]);

  const handleRetryAnalysis = useCallback(() => {
    if (!originalBufferRef.current || isSampleTrack) return;
    void runServerAnalysis(originalBufferRef.current, trackTitle, languageHint, lastFileRef.current);
  }, [isSampleTrack, languageHint, runServerAnalysis, trackTitle]);

  const handleExportStem = useCallback(
    (id: StemId) => {
      const buf = stemBuffersRef.current?.[id];
      if (!buf) return;
      const wav = audioBufferToWavBlob(buf);
      const slug = sanitizeFilename(analysis?.title || trackTitle);
      triggerDownload(wav, `${slug}-${id}.wav`);
    },
    [analysis?.title, trackTitle]
  );

  const handleExportOriginal = useCallback(() => {
    const buf = originalBufferRef.current;
    if (!buf) return;
    const wav = audioBufferToWavBlob(buf);
    const slug = sanitizeFilename(analysis?.title || trackTitle);
    triggerDownload(wav, `${slug}-original.wav`);
  }, [analysis?.title, trackTitle]);

  const handleExportAllZip = useCallback(async () => {
    const buffers = stemBuffersRef.current;
    if (!buffers) return;
    setIsExportingZip(true);
    try {
      const zip = new JSZip();
      const slug = sanitizeFilename(analysis?.title || trackTitle);
      for (const id of STEM_IDS) {
        zip.file(`${slug}-${id}.wav`, audioBufferToWavBlob(buffers[id]), { compression: 'STORE' });
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (analysis?.lyrics.length) {
        zip.file(`${slug}.lrc`, buildLrcContent(analysis, scriptMode));
      }
      if (analysis?.chords.length) {
        zip.file(`${slug}-chords.cho`, buildChordProContent(analysis));
      }
      const archive = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      triggerDownload(archive, `${slug}-stems.zip`);
    } finally {
      setIsExportingZip(false);
    }
  }, [analysis, scriptMode, trackTitle]);

  const handleResetTrack = useCallback(() => {
    stopSources();
    setIsPlaying(false);
    setHasLoadedTrack(false);
    setStemMetadata(null);
    stemBuffersRef.current = null;
    originalBufferRef.current = null;
    lastFileRef.current = null;
    setAnalysis(null);
    setAnalysisError(null);
    setSeparationError(null);
    setActiveEngineLabel(null);
    setUploadError(null);
    setCurrentTime(0);
    setDurationSec(0);
  }, [stopSources]);

  const handleSelectSession = useCallback(
    (session: RecentSession) => {
      stopSources();
      setIsPlaying(false);
      stemBuffersRef.current = null;
      originalBufferRef.current = null;
      setStemMetadata(null);
      setHasLoadedTrack(true);
      setIsSampleTrack(false);
      setAnalysis(session.analysis);
      setTrackTitle(session.title);
      setDurationSec(session.durationSec);
      setCurrentTime(0);
    },
    [stopSources]
  );

  const handleDeleteSession = useCallback((id: string) => {
    setRecentSessions((prev) => {
      const updated = prev.filter((s) => s.id !== id);
      saveRecentSessions(updated);
      return updated;
    });
  }, []);

  return (
    <div className="min-h-screen bg-[#0E1013] text-[#F3F4F6]">
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm,.aac"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleFileSelected(f);
          e.target.value = '';
        }}
      />

      <TopBar
        hasTrack={hasLoadedTrack}
        onGoHome={handleResetTrack}
        onOpenUpload={() => fileInputRef.current?.click()}
      />

      <main className="pb-16">
        {!hasLoadedTrack ? (
          <UploadHero
            languageHint={languageHint}
            onLanguageHintChange={setLanguageHint}
            engine={engine}
            onEngineChange={setEngine}
            isModelCached={isModelCached}
            isLowMemory={isLowMemory}
            onFileSelected={(f) => void handleFileSelected(f)}
            onLoadSample={() => void handleLoadSample()}
            recentSessions={recentSessions}
            onSelectSession={handleSelectSession}
            onDeleteSession={handleDeleteSession}
            isBusy={isSeparating}
            errorMessage={uploadError}
          />
        ) : (
          <StemMixer
            trackTitle={trackTitle}
            durationSec={durationSec}
            currentTime={currentTime}
            isPlaying={isPlaying}
            isLooping={isLooping}
            masterVolume={masterVolume}
            stemMetadata={stemMetadata}
            stemStates={stemStates}
            stemLevels={stemLevels}
            analysis={analysis}
            isSeparating={isSeparating}
            separationProgress={separationProgress}
            separationStage={separationStage}
            activeEngineLabel={activeEngineLabel}
            separationError={separationError}
            isAnalyzing={isAnalyzing}
            analysisError={analysisError}
            isSampleTrack={isSampleTrack}
            scriptMode={scriptMode}
            isExportingZip={isExportingZip}
            onTogglePlay={handleTogglePlay}
            onSeek={handleSeek}
            onToggleLoop={() => setIsLooping((prev) => !prev)}
            onMasterVolumeChange={setMasterVolume}
            onStemVolumeChange={(id, val) =>
              setStemStates((prev) => ({
                ...prev,
                [id]: { ...prev[id], volume: val },
              }))
            }
            onToggleMute={(id) =>
              setStemStates((prev) => ({
                ...prev,
                [id]: { ...prev[id], muted: !prev[id].muted },
              }))
            }
            onToggleSolo={(id) =>
              setStemStates((prev) => ({
                ...prev,
                [id]: { ...prev[id], solo: !prev[id].solo },
              }))
            }
            onApplyPreset={handleApplyPreset}
            onResetMixer={() => setStemStates(DEFAULT_STEM_STATES)}
            onExportStem={handleExportStem}
            onExportOriginal={handleExportOriginal}
            onExportAllZip={() => void handleExportAllZip()}
            onRetryAnalysis={handleRetryAnalysis}
            onResplitWithEngine={handleResplitWithEngine}
            onScriptModeChange={setScriptMode}
            onReplaceTrack={handleResetTrack}
          />
        )}
      </main>
    </div>
  );
}
