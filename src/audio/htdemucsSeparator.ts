import type { StemId, StemMetadata } from '../types';
import { STEM_CONFIG } from '../types';
import { extractWaveformPeaks } from './wavEncoder';
import type { SeparatedStemsResult } from './stemSeparator';

const MODEL_DB_NAME = 'sursplit-htdemucs-cache';
const MODEL_STORE_NAME = 'models';
const MODEL_CACHE_KEY = 'htdemucs_embedded_v1';
const ORT_WASM_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const DEMUCS_SAMPLE_RATE = 44100;

export type SeparationEngine = 'ai' | 'dsp';

type OrtModule = typeof import('onnxruntime-web');

let cachedProcessor: import('demucs-web').DemucsProcessor | null = null;
let cachedBackendLabel: 'WebGPU' | 'WASM' = 'WASM';

/**
 * Detects laptops / mobile devices reporting 4 GB RAM or less so the app can
 * avoid crashing browser tabs with the heavy 172 MB neural model by default.
 */
export function isLowMemoryDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return typeof mem === 'number' && mem > 0 && mem <= 4;
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function openModelDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(MODEL_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MODEL_STORE_NAME)) {
        db.createObjectStore(MODEL_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open model cache'));
  });
}

async function readCachedModel(): Promise<ArrayBuffer | null> {
  try {
    const db = await openModelDb();
    return await new Promise<ArrayBuffer | null>((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE_NAME, 'readonly');
      const store = tx.objectStore(MODEL_STORE_NAME);
      const req = store.get(MODEL_CACHE_KEY);
      req.onsuccess = () => {
        const val = req.result;
        resolve(val instanceof ArrayBuffer && val.byteLength > 100_000_000 ? val : null);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function writeCachedModel(buffer: ArrayBuffer): Promise<void> {
  try {
    const db = await openModelDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE_NAME, 'readwrite');
      const store = tx.objectStore(MODEL_STORE_NAME);
      const req = store.put(buffer, MODEL_CACHE_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Non-fatal if storage quota is restricted
  }
}

export async function isHtdemucsCached(): Promise<boolean> {
  if (cachedProcessor) return true;
  try {
    const db = await openModelDb();
    return await new Promise<boolean>((resolve) => {
      const tx = db.transaction(MODEL_STORE_NAME, 'readonly');
      const req = tx.objectStore(MODEL_STORE_NAME).count(MODEL_CACHE_KEY);
      req.onsuccess = () => resolve((req.result || 0) > 0);
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

/**
 * Streams the ONNX weights directly into ONE pre-allocated Uint8Array when
 * Content-Length is known, eliminating the duplicate 172 MB chunks[] spike.
 */
async function downloadModelWithProgress(
  url: string,
  onProgress?: (pct: number, stage: string) => void
): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not download HTDemucs model (HTTP ${response.status}).`);
  }

  const headerLen = Number(response.headers.get('content-length')) || 0;
  if (!response.body) {
    onProgress?.(20, 'Downloading HTDemucs AI model…');
    return await response.arrayBuffer();
  }

  const reader = response.body.getReader();
  const totalBytes = headerLen > 0 ? headerLen : 180534758;

  if (headerLen > 0) {
    const target = new Uint8Array(headerLen);
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength <= target.byteLength) {
        target.set(value, offset);
      }
      offset += value.byteLength;
      const mbLoaded = (offset / (1024 * 1024)).toFixed(0);
      const mbTotal = (totalBytes / (1024 * 1024)).toFixed(0);
      const pct = Math.min(48, Math.round(4 + (offset / totalBytes) * 44));
      onProgress?.(pct, `Downloading HTDemucs AI model (${mbLoaded} / ${mbTotal} MB)`);
    }
    return offset === target.byteLength ? target.buffer : target.slice(0, offset).buffer;
  }

  const chunks: Uint8Array[] = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const mbLoaded = (loaded / (1024 * 1024)).toFixed(0);
    const mbTotal = (totalBytes / (1024 * 1024)).toFixed(0);
    const pct = Math.min(48, Math.round(4 + (loaded / totalBytes) * 44));
    onProgress?.(pct, `Downloading HTDemucs AI model (${mbLoaded} / ${mbTotal} MB)`);
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  chunks.length = 0;
  return combined.buffer;
}

async function detectWebGpuSupport(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown | null> } };
  if (!nav.gpu) return false;
  try {
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function releaseCachedProcessor(): Promise<void> {
  if (cachedProcessor?.session?.release) {
    try {
      await cachedProcessor.session.release();
    } catch {
      // Ignore release errors
    }
  }
  cachedProcessor = null;
}

async function loadOrtAndDemucs() {
  const [demucs, ort] = await Promise.all([
    import('demucs-web'),
    import('onnxruntime-web') as Promise<OrtModule>,
  ]);
  ort.env.wasm.wasmPaths = ORT_WASM_CDN;
  ort.env.wasm.proxy = false;
  // Single-threaded WASM works reliably in iframes without COOP/COEP headers and uses far less RAM
  ort.env.wasm.numThreads =
    !isLowMemoryDevice() && typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated
      ? Math.min(2, navigator.hardwareConcurrency || 1)
      : 1;
  return { demucs, ort };
}

function buildSessionOptions(providers: string[]): Record<string, unknown> {
  const lowMem = isLowMemoryDevice();
  return {
    executionProviders: providers,
    // demucs-web requires 'basic' graph optimization so complex STFT/conv nodes match PyTorch parity
    graphOptimizationLevel: 'basic',
    // Reduce peak WASM arena hoarding on 4 GB laptops
    enableCpuMemArena: !lowMem,
    enableMemPattern: !lowMem,
  };
}

async function ensureModelBuffer(
  defaultModelUrl: string,
  onProgress?: (pct: number, stage: string) => void
): Promise<ArrayBuffer> {
  const cached = await readCachedModel();
  if (cached) {
    onProgress?.(45, 'Loaded cached HTDemucs AI model');
    return cached;
  }
  const downloaded = await downloadModelWithProgress(defaultModelUrl, onProgress);
  onProgress?.(49, 'Saving HTDemucs AI model to browser cache');
  // Await caching BEFORE ONNX session compile so both aren't competing for RAM simultaneously
  await writeCachedModel(downloaded);
  return downloaded;
}

async function getOrInitProcessor(
  onProgress?: (pct: number, stage: string) => void
): Promise<{
  processor: import('demucs-web').DemucsProcessor;
  backend: 'WebGPU' | 'WASM';
  demucs: typeof import('demucs-web');
  ort: OrtModule;
}> {
  const { demucs, ort } = await loadOrtAndDemucs();

  if (cachedProcessor) {
    return { processor: cachedProcessor, backend: cachedBackendLabel, demucs, ort };
  }

  onProgress?.(2, 'Initializing neural audio runtime');
  let modelBuffer: ArrayBuffer | null = await ensureModelBuffer(demucs.CONSTANTS.DEFAULT_MODEL_URL, onProgress);

  const hasWebGpu = await detectWebGpuSupport();
  if (hasWebGpu) {
    let gpuProc: import('demucs-web').DemucsProcessor | null = null;
    try {
      onProgress?.(50, 'Compiling HTDemucs session on WebGPU');
      gpuProc = new demucs.DemucsProcessor({
        ort,
        sessionOptions: buildSessionOptions(['webgpu', 'wasm']),
      });
      cachedBackendLabel = 'WebGPU';
      await gpuProc.loadModel(modelBuffer.slice(0));
      modelBuffer = null;
      cachedProcessor = gpuProc;
      return { processor: gpuProc, backend: 'WebGPU', demucs, ort };
    } catch {
      if (gpuProc?.session?.release) {
        try {
          await gpuProc.session.release();
        } catch {
          // Ignore cleanup errors
        }
      }
      gpuProc = null;
    }
  }

  onProgress?.(50, 'Preparing HTDemucs session on WASM (CPU)');
  const wasmProc = new demucs.DemucsProcessor({
    ort,
    sessionOptions: buildSessionOptions(['wasm']),
  });
  cachedBackendLabel = 'WASM';
  if (!modelBuffer) {
    modelBuffer = await ensureModelBuffer(demucs.CONSTANTS.DEFAULT_MODEL_URL, onProgress);
  }
  await wasmProc.loadModel(modelBuffer);
  // Immediately release JS reference to the 172 MB model buffer before audio inference
  modelBuffer = null;
  cachedProcessor = wasmProc;
  return { processor: wasmProc, backend: 'WASM', demucs, ort };
}

async function createWasmProcessor(
  onProgress?: (pct: number, stage: string) => void
): Promise<{
  processor: import('demucs-web').DemucsProcessor;
  backend: 'WASM';
  demucs: typeof import('demucs-web');
  ort: OrtModule;
}> {
  await releaseCachedProcessor();
  const { demucs, ort } = await loadOrtAndDemucs();
  let modelBuffer: ArrayBuffer | null = await ensureModelBuffer(demucs.CONSTANTS.DEFAULT_MODEL_URL, onProgress);

  onProgress?.(50, 'Preparing HTDemucs session on WASM (CPU)');
  cachedBackendLabel = 'WASM';
  const wasmProc = new demucs.DemucsProcessor({
    ort,
    sessionOptions: buildSessionOptions(['wasm']),
  });
  await wasmProc.loadModel(modelBuffer);
  modelBuffer = null;
  cachedProcessor = wasmProc;
  return { processor: wasmProc, backend: 'WASM', demucs, ort };
}

async function resampleToStereo44100(source: AudioBuffer): Promise<AudioBuffer> {
  if (source.sampleRate === DEMUCS_SAMPLE_RATE && source.numberOfChannels === 2) {
    return source;
  }
  const targetLength = Math.max(1, Math.round(source.duration * DEMUCS_SAMPLE_RATE));
  const offline = new OfflineAudioContext(2, targetLength, DEMUCS_SAMPLE_RATE);
  const srcNode = offline.createBufferSource();
  srcNode.buffer = source;
  srcNode.connect(offline.destination);
  srcNode.start(0);
  return await offline.startRendering();
}

function normalizeBufferInPlace(buffer: AudioBuffer): void {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.getChannelData(1);
  let peak = 0;
  for (let i = 0; i < ch0.length; i++) {
    const a = Math.abs(ch0[i]);
    const b = Math.abs(ch1[i]);
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  if (peak > 0.98) {
    const scale = 0.96 / peak;
    for (let i = 0; i < ch0.length; i++) {
      ch0[i] *= scale;
      ch1[i] *= scale;
    }
  }
}

function computeEnergy(left: Float32Array, right: Float32Array): number {
  const step = Math.max(1, Math.floor(left.length / 40000));
  let sum = 0;
  let count = 0;
  for (let i = 0; i < left.length; i += step) {
    sum += left[i] * left[i] + right[i] * right[i];
    count += 2;
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

function computeCorrelation(a: Float32Array, b: Float32Array): number {
  const step = Math.max(1, Math.floor(a.length / 40000));
  let dot = 0;
  let ea = 0;
  let eb = 0;
  for (let i = 0; i < a.length; i += step) {
    dot += a[i] * b[i];
    ea += a[i] * a[i];
    eb += b[i] * b[i];
  }
  return dot / (Math.sqrt(ea * eb) + 1e-12);
}

function validateStemBuffers(stems: Record<StemId, AudioBuffer>): void {
  const vocalEnergy = computeEnergy(stems.vocals.getChannelData(0), stems.vocals.getChannelData(1));
  const chordEnergy = computeEnergy(stems.chords.getChannelData(0), stems.chords.getChannelData(1));
  const drumEnergy = computeEnergy(stems.drums.getChannelData(0), stems.drums.getChannelData(1));
  const bassEnergy = computeEnergy(stems.bass.getChannelData(0), stems.bass.getChannelData(1));
  const totalEnergy = vocalEnergy + chordEnergy + drumEnergy + bassEnergy;

  if (!Number.isFinite(totalEnergy) || totalEnergy < 1e-4) {
    throw new Error('Model returned empty audio output.');
  }

  if (vocalEnergy > 0.005 && chordEnergy > 0.005) {
    const vocalChordCorr = Math.abs(
      computeCorrelation(stems.vocals.getChannelData(0), stems.chords.getChannelData(0))
    );
    if (vocalChordCorr > 0.96) {
      throw new Error('Model stems were not cleanly separated on this execution backend.');
    }
  }
}

/**
 * Low-memory HTDemucs runner:
 * - Writes overlap-added segments directly into the 4 target AudioBuffers (no extra 340 MB clone)
 * - Explicitly disposes every ONNX input & output tensor after each 7.8s segment
 * - Yields to the browser between segments so the UI never freezes or OOMs
 */
async function runLowMemoryDemucsInference(
  processor: import('demucs-web').DemucsProcessor,
  demucs: typeof import('demucs-web'),
  ort: OrtModule,
  stereo44: AudioBuffer,
  audioCtx: AudioContext,
  backend: 'WebGPU' | 'WASM',
  onProgress?: (pct: number, stage: string) => void
): Promise<Record<StemId, AudioBuffer>> {
  const session = processor.session;
  if (!session) {
    throw new Error('HTDemucs session failed to initialize.');
  }

  const { TRAINING_SAMPLES, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES, SEGMENT_OVERLAP } = demucs.CONSTANTS;
  const inL = stereo44.getChannelData(0);
  const inR = stereo44.getChannelData(1);
  const totalSamples = inL.length;
  const stride = Math.floor(TRAINING_SAMPLES * (1 - SEGMENT_OVERLAP));
  const numSegments = Math.max(1, Math.ceil((totalSamples - TRAINING_SAMPLES) / stride) + 1);

  // TRACKS order from demucs-web: ['drums', 'bass', 'other', 'vocals']
  const trackOrder: StemId[] = ['drums', 'bass', 'chords', 'vocals'];
  const stems = {} as Record<StemId, AudioBuffer>;
  const outL: Float32Array[] = [];
  const outR: Float32Array[] = [];
  for (let t = 0; t < 4; t++) {
    const id = trackOrder[t];
    const buf = audioCtx.createBuffer(2, totalSamples, DEMUCS_SAMPLE_RATE);
    stems[id] = buf;
    outL.push(buf.getChannelData(0));
    outR.push(buf.getChannelData(1));
  }

  const weights = new Float32Array(totalSamples);
  const segLeft = new Float32Array(TRAINING_SAMPLES);
  const segRight = new Float32Array(TRAINING_SAMPLES);
  let segmentIdx = 0;

  for (let start = 0; start < totalSamples; start += stride) {
    const end = Math.min(start + TRAINING_SAMPLES, totalSamples);
    const segmentLength = end - start;

    segLeft.fill(0);
    segRight.fill(0);
    for (let i = 0; i < segmentLength; i++) {
      segLeft[i] = inL[start + i];
      segRight[i] = inR[start + i];
    }

    const input = demucs.prepareModelInput(segLeft, segRight);
    const waveformTensor = new ort.Tensor('float32', input.waveform, [1, 2, TRAINING_SAMPLES]);
    const magSpecTensor = new ort.Tensor('float32', input.magSpec, [1, 4, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES]);

    const feeds: Record<string, unknown> = {};
    feeds[session.inputNames[0]] = waveformTensor;
    if (session.inputNames.length > 1) {
      feeds[session.inputNames[1]] = magSpecTensor;
    }

    let inferResults: Awaited<ReturnType<typeof session.run>> | null = null;
    try {
      inferResults = await session.run(feeds);

      let timeData: Float32Array | null = null;
      let timeShape: readonly number[] | null = null;
      let freqData: Float32Array | null = null;

      for (const name of session.outputNames) {
        const tensor = inferResults[name];
        if (!tensor) continue;
        if (tensor.dims.length === 4 && tensor.dims[2] === 2) {
          timeData = tensor.data;
          timeShape = tensor.dims;
        } else if (tensor.dims.length === 5 && tensor.dims[2] === 4) {
          freqData = tensor.data;
        }
      }

      if (!timeData || !timeShape) {
        throw new Error('Could not find time-domain output tensor');
      }

      const numTracks = timeShape[1];
      const numChannels = timeShape[2];
      const samples = timeShape[3];
      const halfStride = stride * 0.5;
      const trackSpecs = freqData ? demucs.standaloneMask(freqData) : null;

      for (let t = 0; t < numTracks; t++) {
        const dstL = outL[t];
        const dstR = outR[t];
        const freqOutput = trackSpecs ? demucs.standaloneIspec(trackSpecs[t], TRAINING_SAMPLES) : null;
        const baseL = t * numChannels * samples;
        const baseR = baseL + samples;

        for (let i = 0; i < segmentLength && start + i < totalSamples; i++) {
          const fadeIn = Math.min(i / halfStride, 1);
          const fadeOut = Math.min((segmentLength - i) / halfStride, 1);
          const w = Math.min(fadeIn, fadeOut);
          const lVal = timeData[baseL + i] + (freqOutput ? freqOutput.left[i] || 0 : 0);
          const rVal = timeData[baseR + i] + (freqOutput ? freqOutput.right[i] || 0 : 0);
          dstL[start + i] += lVal * w;
          dstR[start + i] += rVal * w;
        }
      }

      for (let i = 0; i < segmentLength && start + i < totalSamples; i++) {
        const fadeIn = Math.min(i / halfStride, 1);
        const fadeOut = Math.min((segmentLength - i) / halfStride, 1);
        weights[start + i] += Math.min(fadeIn, fadeOut);
      }
    } finally {
      // Explicitly free WASM/WebGPU tensors after every segment so RAM never climbs unboundedly
      try {
        waveformTensor.dispose?.();
      } catch {
        // Ignore
      }
      try {
        magSpecTensor.dispose?.();
      } catch {
        // Ignore
      }
      if (inferResults) {
        for (const name of Object.keys(inferResults)) {
          try {
            inferResults[name]?.dispose?.();
          } catch {
            // Ignore
          }
        }
      }
    }

    segmentIdx++;
    const pct = Math.min(95, Math.round(54 + (segmentIdx / numSegments) * 41));
    onProgress?.(pct, `Separating with HTDemucs (${backend}) · chunk ${segmentIdx}/${numSegments}`);
    await yieldTick();
  }

  // Normalize overlap weights & prevent clipping in place
  for (let t = 0; t < 4; t++) {
    const dstL = outL[t];
    const dstR = outR[t];
    for (let i = 0; i < totalSamples; i++) {
      const w = weights[i];
      if (w > 0) {
        dstL[i] /= w;
        dstR[i] /= w;
      }
    }
    normalizeBufferInPlace(stems[trackOrder[t]]);
  }

  return stems;
}

/**
 * Separates any real Nepali, Hindi, or English song into studio-grade
 * Vocals, Chords (Other), Drums, and Bass stems using Meta's HTDemucs v4 neural network.
 */
export async function separateWithHtdemucs(
  sourceBuffer: AudioBuffer,
  audioCtx: AudioContext,
  onProgress?: (pct: number, stage: string) => void
): Promise<SeparatedStemsResult & { backend: 'WebGPU' | 'WASM' }> {
  let { processor, backend, demucs, ort } = await getOrInitProcessor(onProgress);

  onProgress?.(53, 'Resampling track to 44.1 kHz stereo');
  const stereo44 = await resampleToStereo44100(sourceBuffer);

  onProgress?.(55, `Separating with HTDemucs (${backend}) · starting`);
  let stems: Record<StemId, AudioBuffer>;
  try {
    stems = await runLowMemoryDemucsInference(processor, demucs, ort, stereo44, audioCtx, backend, onProgress);
    validateStemBuffers(stems);
  } catch (err) {
    if (backend === 'WebGPU') {
      await releaseCachedProcessor();
      onProgress?.(48, 'WebGPU output failed validation — retrying on WASM');
      const fallback = await createWasmProcessor(onProgress);
      processor = fallback.processor;
      backend = fallback.backend;
      demucs = fallback.demucs;
      ort = fallback.ort;
      stems = await runLowMemoryDemucsInference(processor, demucs, ort, stereo44, audioCtx, backend, onProgress);
      validateStemBuffers(stems);
    } else {
      throw err;
    }
  }

  // On low-memory devices, release the ~172 MB ONNX runtime session once separation finishes
  if (isLowMemoryDevice()) {
    await releaseCachedProcessor();
  }

  onProgress?.(97, 'Drawing stem waveforms');
  const stemIds: StemId[] = ['vocals', 'chords', 'drums', 'bass'];
  const metadata = {} as Record<StemId, StemMetadata>;

  for (const id of stemIds) {
    const buffer = stems[id];
    const cfg = STEM_CONFIG[id];
    metadata[id] = {
      id,
      label: cfg.label,
      subtitle: cfg.subtitle,
      color: cfg.color,
      peaks: extractWaveformPeaks(buffer, 200),
      durationSec: buffer.duration,
      sampleRate: DEMUCS_SAMPLE_RATE,
      channels: 2,
    };
  }

  onProgress?.(100, 'Stems ready');
  return {
    original: stereo44,
    stems,
    metadata,
    originalPeaks: extractWaveformPeaks(stereo44, 200),
    backend,
  };
}
