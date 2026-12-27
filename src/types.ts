export type SupportedLanguage = 'auto' | 'Nepali' | 'Hindi' | 'English';

export type DetectedLanguage = 'Nepali' | 'Hindi' | 'English' | 'Mixed';

export type StemId = 'vocals' | 'chords' | 'drums' | 'bass';

export type LyricScriptMode = 'native' | 'romanized' | 'both';

export interface SongSection {
  label: string;
  startSec: number;
  endSec: number;
}

export interface LyricLine {
  startSec: number;
  endSec: number;
  text: string;
  romanized: string;
  section: string;
}

export interface ChordEvent {
  startSec: number;
  endSec: number;
  chord: string;
  lyricSnippet: string;
}

export interface SongAnalysis {
  title: string;
  language: DetectedLanguage;
  key: string;
  bpm: number;
  timeSignature: string;
  durationSec: number;
  summary: string;
  sections: SongSection[];
  lyrics: LyricLine[];
  chords: ChordEvent[];
}

export interface StemMetadata {
  id: StemId;
  label: string;
  subtitle: string;
  color: string;
  peaks: number[];
  durationSec: number;
  sampleRate: number;
  channels: number;
}

export interface StemState {
  volume: number; // 0 to 1.25
  muted: boolean;
  solo: boolean;
}

export interface RecentSession {
  id: string;
  title: string;
  language: DetectedLanguage;
  key: string;
  bpm: number;
  durationSec: number;
  createdAt: string;
  analysis: SongAnalysis;
}

export const STEM_CONFIG: Record<StemId, { label: string; subtitle: string; color: string }> = {
  vocals: {
    label: 'Vocals',
    subtitle: 'Isolated center lead voice',
    color: '#E07A5F',
  },
  chords: {
    label: 'Chords',
    subtitle: 'Guitars, keys, pads & harmony',
    color: '#D9A441',
  },
  drums: {
    label: 'Drums',
    subtitle: 'Kick, snare, tabla & hats',
    color: '#4E9F8F',
  },
  bass: {
    label: 'Bass',
    subtitle: 'Sustained low-end foundation',
    color: '#7B8CDE',
  },
};
