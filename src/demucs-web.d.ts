declare module 'demucs-web' {
  export const CONSTANTS: {
    SAMPLE_RATE: number;
    FFT_SIZE: number;
    HOP_SIZE: number;
    TRAINING_SAMPLES: number;
    MODEL_SPEC_BINS: number;
    MODEL_SPEC_FRAMES: number;
    SEGMENT_OVERLAP: number;
    TRACKS: readonly ['drums', 'bass', 'other', 'vocals'];
    DEFAULT_MODEL_URL: string;
  };

  export interface DemucsProgressEvent {
    progress: number;
    currentSegment: number;
    totalSegments: number;
  }

  export interface DemucsStemPair {
    left: Float32Array;
    right: Float32Array;
  }

  export interface DemucsSeparateResult {
    drums: DemucsStemPair;
    bass: DemucsStemPair;
    other: DemucsStemPair;
    vocals: DemucsStemPair;
  }

  export interface DemucsProcessorOptions {
    ort: unknown;
    modelPath?: string;
    sessionOptions?: Record<string, unknown>;
    onProgress?: (event: DemucsProgressEvent) => void;
    onLog?: (phase: string, msg: string) => void;
    onDownloadProgress?: (loaded: number, total: number) => void;
  }

  export interface DemucsPreparedInput {
    waveform: Float32Array;
    magSpec: Float32Array;
    numBins: number;
    numFrames: number;
    originalLength: number;
  }

  export interface DemucsTrackSpec {
    leftReal: Float32Array;
    leftImag: Float32Array;
    rightReal: Float32Array;
    rightImag: Float32Array;
  }

  export function prepareModelInput(leftChannel: Float32Array, rightChannel: Float32Array): DemucsPreparedInput;
  export function standaloneMask(freqOutput: Float32Array): DemucsTrackSpec[];
  export function standaloneIspec(trackSpec: DemucsTrackSpec, targetLength: number): DemucsStemPair;

  export class DemucsProcessor {
    session: {
      inputNames: readonly string[];
      outputNames: readonly string[];
      run: (feeds: Record<string, unknown>) => Promise<Record<string, { dims: readonly number[]; data: Float32Array; dispose?: () => void }>>;
      release?: () => Promise<void> | void;
    } | null;
    constructor(options?: DemucsProcessorOptions);
    loadModel(modelPathOrBuffer?: string | ArrayBuffer): Promise<unknown>;
    separate(leftChannel: Float32Array, rightChannel: Float32Array): Promise<DemucsSeparateResult>;
  }
}
