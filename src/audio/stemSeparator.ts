import type { StemId, StemMetadata } from '../types';
import { STEM_CONFIG } from '../types';
import { extractWaveformPeaks } from './wavEncoder';

export interface SeparatedStemsResult {
  original: AudioBuffer;
  stems: Record<StemId, AudioBuffer>;
  metadata: Record<StemId, StemMetadata>;
  originalPeaks: number[];
}

export interface StereoSamples {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
}

export interface RawSeparatedStems {
  vocals: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
  chords: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
  drums: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
  bass: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
}

/**
 * Iterative in-place Radix-2 Cooley-Tukey FFT with precomputed twiddle tables.
 */
class FastFFT {
  readonly size: number;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;
  private readonly bitRev: Uint32Array;

  constructor(size: number) {
    this.size = size;
    this.cosTable = new Float32Array(size / 2);
    this.sinTable = new Float32Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
      const angle = (-2 * Math.PI * i) / size;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }

    const levels = Math.log2(size) | 0;
    this.bitRev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let x = i;
      let rev = 0;
      for (let b = 0; b < levels; b++) {
        rev = (rev << 1) | (x & 1);
        x >>>= 1;
      }
      this.bitRev[i] = rev;
    }
  }

  transform(real: Float32Array, imag: Float32Array, inverse: boolean): void {
    const n = this.size;
    const bitRev = this.bitRev;
    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      if (j > i) {
        const tr = real[i];
        real[i] = real[j];
        real[j] = tr;
        const ti = imag[i];
        imag[i] = imag[j];
        imag[j] = ti;
      }
    }

    const sign = inverse ? -1 : 1;
    for (let half = 1; half < n; half <<= 1) {
      const step = half << 1;
      const tableStep = n / step;
      for (let i = 0; i < n; i += step) {
        for (let k = 0; k < half; k++) {
          const idx = k * tableStep;
          const wr = this.cosTable[idx];
          const wi = sign * this.sinTable[idx];
          const evenIdx = i + k;
          const oddIdx = evenIdx + half;
          const tr = wr * real[oddIdx] - wi * imag[oddIdx];
          const ti = wr * imag[oddIdx] + wi * real[oddIdx];
          real[oddIdx] = real[evenIdx] - tr;
          imag[oddIdx] = imag[evenIdx] - ti;
          real[evenIdx] += tr;
          imag[evenIdx] += ti;
        }
      }
    }

    if (inverse) {
      const invN = 1 / n;
      for (let i = 0; i < n; i++) {
        real[i] *= invN;
        imag[i] *= invN;
      }
    }
  }
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Pure TypeScript 4-stem STFT separator usable in both Browser and Node.js (for testing).
 * Uses a two-pass spectrogram analysis:
 *   Pass 1: Exact centered temporal median (for sustained harmonics) + frequency median (for broadband drum hits).
 *   Pass 2: Smoothed complex Mid/Side panning mask + Wiener-style 4-stem energy-preserving reconstruction.
 *
 * This eliminates the watery phasing, vocal consonant holes, and kick/bass bleeding common in single-pass filters.
 */
export async function separateRawStereoIntoStems(
  input: StereoSamples,
  onProgress?: (pct: number, stage: string) => void,
  shouldYield = true,
  targetBuffers?: RawSeparatedStems
): Promise<RawSeparatedStems> {
  const { left: inL, right: inR, sampleRate } = input;
  const totalSamples = inL.length;

  // Detect whether track actually has stereo width
  let diffEnergy = 0;
  let sumEnergy = 0;
  const sampleStep = Math.max(1, Math.floor(totalSamples / 20000));
  for (let i = 0; i < totalSamples; i += sampleStep) {
    const l = inL[i];
    const r = inR[i];
    diffEnergy += (l - r) * (l - r);
    sumEnergy += (l + r) * (l + r);
  }
  const stereoRatio = sumEnergy > 1e-8 ? Math.sqrt(diffEnergy / sumEnergy) : 0;
  const isStereo = stereoRatio > 0.04;

  const fftSize = 2048;
  const hopSize = 512; // 75% overlap for artifact-free Hann COLA reconstruction
  const halfBins = fftSize / 2 + 1;
  const fft = new FastFFT(fftSize);
  const hpssWindowRadius = 6; // ±6 frames at 2*hop = ~280ms total temporal context

  const outTargets: RawSeparatedStems = targetBuffers ?? {
    vocals: [new Float32Array(totalSamples), new Float32Array(totalSamples)],
    chords: [new Float32Array(totalSamples), new Float32Array(totalSamples)],
    drums: [new Float32Array(totalSamples), new Float32Array(totalSamples)],
    bass: [new Float32Array(totalSamples), new Float32Array(totalSamples)],
  };

  // Periodic Hann window with exact 75% COLA normalization for analysis * synthesis
  const window = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
  }
  const colaNorm = 2 / 3;

  // Precompute frequency-domain crossover & vocal-band weights
  const freqHz = new Float32Array(halfBins);
  const bassBand = new Float32Array(halfBins);
  const kickBand = new Float32Array(halfBins);
  const vocalBand = new Float32Array(halfBins);
  const cymbalBand = new Float32Array(halfBins);
  const binHz = sampleRate / fftSize;

  for (let k = 0; k < halfBins; k++) {
    const f = k * binHz;
    freqHz[k] = f;
    // Clean bass crossover centered at 190 Hz
    bassBand[k] = 1 - smoothstep(140, 240, f);
    // Sub-kick transient window (40-170 Hz)
    kickBand[k] = smoothstep(32, 55, f) * (1 - smoothstep(125, 220, f));
    // Lead vocal core & presence (170 Hz - 6500 Hz)
    vocalBand[k] = smoothstep(155, 260, f) * (1 - smoothstep(4800, 7800, f));
    // Crisp hi-hats & percussion shimmer (> 4.8 kHz)
    cymbalBand[k] = smoothstep(4200, 6800, f);
  }

  // Process in overlapping 16-second chunks so magSummary + panSummary stay ~12 MB instead of ~185+ MB on long songs
  const chunkCoreSamples = Math.max(fftSize * 8, Math.floor(sampleRate * 16));
  const padSamples = Math.max(fftSize * 2, hpssWindowRadius * 2 * hopSize + fftSize);
  const totalChunks = Math.max(1, Math.ceil(totalSamples / chunkCoreSamples));

  const realL = new Float32Array(fftSize);
  const imagL = new Float32Array(fftSize);
  const realR = new Float32Array(fftSize);
  const imagR = new Float32Array(fftSize);

  const stemIds: StemId[] = ['vocals', 'chords', 'drums', 'bass'];
  const tempMedianBuf = new Float32Array(hpssWindowRadius * 2 + 1);
  const freqMedianBuf = new Float32Array(13);

  const maskV = new Float32Array(halfBins);
  const maskC = new Float32Array(halfBins);
  const maskD = new Float32Array(halfBins);
  const maskB = new Float32Array(halfBins);

  // Previous frame masks carried smoothly across chunks for seamless transitions
  const prevV = new Float32Array(halfBins);
  const prevC = new Float32Array(halfBins);
  const prevD = new Float32Array(halfBins);
  const prevB = new Float32Array(halfBins);

  const stemRL: Record<StemId, Float32Array> = {
    vocals: new Float32Array(fftSize),
    chords: new Float32Array(fftSize),
    drums: new Float32Array(fftSize),
    bass: new Float32Array(fftSize),
  };
  const stemIL: Record<StemId, Float32Array> = {
    vocals: new Float32Array(fftSize),
    chords: new Float32Array(fftSize),
    drums: new Float32Array(fftSize),
    bass: new Float32Array(fftSize),
  };
  const stemRR: Record<StemId, Float32Array> = {
    vocals: new Float32Array(fftSize),
    chords: new Float32Array(fftSize),
    drums: new Float32Array(fftSize),
    bass: new Float32Array(fftSize),
  };
  const stemIR: Record<StemId, Float32Array> = {
    vocals: new Float32Array(fftSize),
    chords: new Float32Array(fftSize),
    drums: new Float32Array(fftSize),
    bass: new Float32Array(fftSize),
  };

  const smoothV = new Float32Array(halfBins);
  const smoothC = new Float32Array(halfBins);
  const smoothD = new Float32Array(halfBins);
  const smoothB = new Float32Array(halfBins);
  const hRow = new Float32Array(halfBins);

  // Quick median helper for small Float32Arrays
  const medianOf = (arr: Float32Array, len: number): number => {
    for (let i = 1; i < len; i++) {
      const key = arr[i];
      let j = i - 1;
      while (j >= 0 && arr[j] > key) {
        arr[j + 1] = arr[j];
        j--;
      }
      arr[j + 1] = key;
    }
    return arr[len >> 1];
  };

  onProgress?.(4, 'Separating in low-memory chunks');

  for (let c = 0; c < totalChunks; c++) {
    const outStart = c * chunkCoreSamples;
    const outEnd = Math.min(totalSamples, outStart + chunkCoreSamples);
    const inStart = Math.max(0, outStart - padSamples);
    const inEnd = Math.min(totalSamples, outEnd + padSamples);
    const chunkLen = inEnd - inStart;
    const totalFrames = Math.max(1, Math.ceil((chunkLen + fftSize) / hopSize));

    const magSummary = new Float32Array(totalFrames * halfBins);
    const panSummary = new Float32Array(totalFrames * halfBins);

    // --- PASS 1 (chunk): Spectral magnitude & stereo center panning map ---
    for (let f = 0; f < totalFrames; f++) {
      const start = inStart + f * hopSize - fftSize / 2;
      for (let i = 0; i < fftSize; i++) {
        const idx = start + i;
        const w = window[i];
        if (idx >= inStart && idx < inEnd) {
          realL[i] = inL[idx] * w;
          realR[i] = inR[idx] * w;
        } else {
          realL[i] = 0;
          realR[i] = 0;
        }
        imagL[i] = 0;
        imagR[i] = 0;
      }

      fft.transform(realL, imagL, false);
      fft.transform(realR, imagR, false);

      const rowOffset = f * halfBins;
      for (let k = 0; k < halfBins; k++) {
        const rL = realL[k];
        const iL = imagL[k];
        const rR = realR[k];
        const iR = imagR[k];

        const magL = Math.hypot(rL, iL);
        const magR = Math.hypot(rR, iR);
        const midR = 0.5 * (rL + rR);
        const midI = 0.5 * (iL + iR);
        const sideR = 0.5 * (rL - rR);
        const sideI = 0.5 * (iL - iR);
        const midMag = Math.hypot(midR, midI);
        const sideMag = Math.hypot(sideR, sideI);

        magSummary[rowOffset + k] = 0.5 * (magL + magR);

        const totalMS = midMag + sideMag + 1e-9;
        panSummary[rowOffset + k] = isStereo ? Math.max(0, Math.min(1, (midMag - sideMag * 0.45) / totalMS)) : 0.72;
      }

      if (shouldYield && f % 140 === 0) {
        const basePct = (c / totalChunks) * 90 + 4;
        const subPct = (f / totalFrames) * (30 / totalChunks);
        onProgress?.(Math.min(93, Math.round(basePct + subPct)), `Analyzing chunk ${c + 1}/${totalChunks}`);
        await yieldFrame();
      }
    }

    // --- PASS 2 (chunk): True centered HPSS + neighborhood-max vibrato guard + smoothed Mid/Side ---
    for (let f = 0; f < totalFrames; f++) {
      const start = inStart + f * hopSize - fftSize / 2;
      // Skip STFT synthesis for frames completely outside the target output region
      if (start + fftSize <= outStart || start >= outEnd) {
        continue;
      }

      const rowOffset = f * halfBins;
      for (let k = 0; k < halfBins; k++) {
        let tLen = 0;
        for (let dt = -hpssWindowRadius; dt <= hpssWindowRadius; dt++) {
          const tf = f + dt * 2;
          if (tf >= 0 && tf < totalFrames) {
            tempMedianBuf[tLen++] = magSummary[tf * halfBins + k];
          }
        }
        hRow[k] = medianOf(tempMedianBuf, tLen);
      }

      let broadbandPercScore = 0;
      let countedBins = 0;
      for (let k = 8; k < halfBins - 8; k += 4) {
        const cur = magSummary[rowOffset + k];
        const hNear = Math.max(hRow[k - 2], hRow[k - 1], hRow[k], hRow[k + 1], hRow[k + 2]);
        if (cur > hNear * 1.55 && cur > 0.006) broadbandPercScore++;
        countedBins++;
      }
      const isTransientFrame = countedBins > 0 ? broadbandPercScore / countedBins > 0.16 : false;

      for (let k = 0; k < halfBins; k++) {
        const curMag = magSummary[rowOffset + k];
        const H = hRow[k];
        const kL2 = Math.max(0, k - 2);
        const kR2 = Math.min(halfBins - 1, k + 2);
        let hNeighbor = H;
        for (let dk = kL2; dk <= kR2; dk++) {
          if (hRow[dk] > hNeighbor) hNeighbor = hRow[dk];
        }

        let fLen = 0;
        const kMin = Math.max(0, k - 6);
        const kMax = Math.min(halfBins - 1, k + 6);
        for (let dk = kMin; dk <= kMax; dk++) {
          freqMedianBuf[fLen++] = magSummary[rowOffset + dk];
        }
        const P = medianOf(freqMedianBuf, fLen);

        const hBias = hNeighbor * (isTransientFrame ? 0.95 : 1.25);
        const pBias = P * (isTransientFrame ? 1.5 : 0.85);
        const hPow = hBias * hBias;
        const pPow = pBias * pBias;
        const percRaw = pPow / (hPow + pPow + 1e-10);

        const attackRatio = curMag / (hNeighbor + 1e-5);
        const binAttack = smoothstep(1.35, 2.25, attackRatio);
        const kickTransient = kickBand[k] * smoothstep(1.35, 2.35, attackRatio);
        const hatTransient = cymbalBand[k] * (percRaw * 0.9 + smoothstep(1.2, 2.0, attackRatio) * 0.7);

        let dWeight = Math.min(
          1,
          Math.max(
            kickTransient * 0.96,
            hatTransient,
            percRaw * binAttack * (isTransientFrame ? 1.35 : 0.9)
          )
        );
        if (bassBand[k] > 0.55 && kickTransient < 0.25) {
          dWeight *= 0.1;
        }

        const bWeight = bassBand[k] * Math.max(0, 1 - kickTransient * 0.95) * (1 - dWeight * 0.55);
        const rem = Math.max(0, 1 - Math.min(0.99, dWeight + bWeight));

        const pLo = k > 0 ? panSummary[rowOffset + k - 1] : panSummary[rowOffset + k];
        const pHi = k < halfBins - 1 ? panSummary[rowOffset + k + 1] : panSummary[rowOffset + k];
        const panCenter = (pLo + panSummary[rowOffset + k] * 2 + pHi) * 0.25;

        const centerFocus = isStereo ? smoothstep(0.54, 0.88, panCenter) : 0.55;
        const vWeight = rem * vocalBand[k] * centerFocus;
        const cWeight = Math.max(0, rem - vWeight);

        const norm = vWeight + cWeight + dWeight + bWeight + 1e-8;
        maskV[k] = vWeight / norm;
        maskC[k] = cWeight / norm;
        maskD[k] = dWeight / norm;
        maskB[k] = bWeight / norm;
      }

      const alphaTime = c === 0 && f === 0 ? 1 : 0.55;
      const alphaDrum = c === 0 && f === 0 ? 1 : 0.78;
      for (let k = 0; k < halfBins; k++) {
        const kL = k > 0 ? k - 1 : 0;
        const kR = k < halfBins - 1 ? k + 1 : halfBins - 1;
        const fv = 0.25 * maskV[kL] + 0.5 * maskV[k] + 0.25 * maskV[kR];
        const fc = 0.25 * maskC[kL] + 0.5 * maskC[k] + 0.25 * maskC[kR];
        const fd = 0.2 * maskD[kL] + 0.6 * maskD[k] + 0.2 * maskD[kR];
        const fb = 0.25 * maskB[kL] + 0.5 * maskB[k] + 0.25 * maskB[kR];

        const sv = prevV[k] + (fv - prevV[k]) * alphaTime;
        const sc = prevC[k] + (fc - prevC[k]) * alphaTime;
        const sd = prevD[k] + (fd - prevD[k]) * alphaDrum;
        const sb = prevB[k] + (fb - prevB[k]) * alphaTime;

        const sum = sv + sc + sd + sb + 1e-8;
        smoothV[k] = sv / sum;
        smoothC[k] = sc / sum;
        smoothD[k] = sd / sum;
        smoothB[k] = sb / sum;

        prevV[k] = smoothV[k];
        prevC[k] = smoothC[k];
        prevD[k] = smoothD[k];
        prevB[k] = smoothB[k];
      }

      for (let i = 0; i < fftSize; i++) {
        const idx = start + i;
        const w = window[i];
        if (idx >= inStart && idx < inEnd) {
          realL[i] = inL[idx] * w;
          realR[i] = inR[idx] * w;
        } else {
          realL[i] = 0;
          realR[i] = 0;
        }
        imagL[i] = 0;
        imagR[i] = 0;
      }

      fft.transform(realL, imagL, false);
      fft.transform(realR, imagR, false);

      for (let k = 0; k < halfBins; k++) {
        const rL = realL[k];
        const iL = imagL[k];
        const rR = realR[k];
        const iR = imagR[k];

        const midR = 0.5 * (rL + rR);
        const midI = 0.5 * (iL + iR);
        const sideR = 0.5 * (rL - rR);
        const sideI = 0.5 * (iL - iR);

        const wV = smoothV[k];
        const wC = smoothC[k];
        const wD = smoothD[k];
        const wB = smoothB[k];

        const vRL = isStereo ? midR * wV : rL * wV;
        const vIL = isStereo ? midI * wV : iL * wV;
        const vRR = isStereo ? midR * wV : rR * wV;
        const vIR = isStereo ? midI * wV : iR * wV;

        const sideScale = Math.min(1, wC + wV * 0.15);
        const cFinalRL = isStereo ? sideR * sideScale + midR * wC : rL * wC;
        const cFinalIL = isStereo ? sideI * sideScale + midI * wC : iL * wC;
        const cFinalRR = isStereo ? -sideR * sideScale + midR * wC : rR * wC;
        const cFinalIR = isStereo ? -sideI * sideScale + midI * wC : iR * wC;

        stemRL.vocals[k] = vRL;
        stemIL.vocals[k] = vIL;
        stemRR.vocals[k] = vRR;
        stemIR.vocals[k] = vIR;

        stemRL.chords[k] = cFinalRL;
        stemIL.chords[k] = cFinalIL;
        stemRR.chords[k] = cFinalRR;
        stemIR.chords[k] = cFinalIR;

        stemRL.drums[k] = rL * wD;
        stemIL.drums[k] = iL * wD;
        stemRR.drums[k] = rR * wD;
        stemIR.drums[k] = iR * wD;

        stemRL.bass[k] = rL * wB;
        stemIL.bass[k] = iL * wB;
        stemRR.bass[k] = rR * wB;
        stemIR.bass[k] = iR * wB;

        if (k > 0 && k < fftSize / 2) {
          const mk = fftSize - k;
          stemRL.vocals[mk] = vRL;
          stemIL.vocals[mk] = -vIL;
          stemRR.vocals[mk] = vRR;
          stemIR.vocals[mk] = -vIR;

          stemRL.chords[mk] = cFinalRL;
          stemIL.chords[mk] = -cFinalIL;
          stemRR.chords[mk] = cFinalRR;
          stemIR.chords[mk] = -cFinalIR;

          stemRL.drums[mk] = stemRL.drums[k];
          stemIL.drums[mk] = -stemIL.drums[k];
          stemRR.drums[mk] = stemRR.drums[k];
          stemIR.drums[mk] = -stemIR.drums[k];

          stemRL.bass[mk] = stemRL.bass[k];
          stemIL.bass[mk] = -stemIL.bass[k];
          stemRR.bass[mk] = stemRR.bass[k];
          stemIR.bass[mk] = -stemIR.bass[k];
        }
      }

      for (const id of stemIds) {
        const sRL = stemRL[id];
        const sIL = stemIL[id];
        const sRR = stemRR[id];
        const sIR = stemIR[id];

        fft.transform(sRL, sIL, true);
        fft.transform(sRR, sIR, true);

        const [dstL, dstR] = outTargets[id];
        const iStart = Math.max(0, outStart - start);
        const iEnd = Math.min(fftSize, outEnd - start);
        for (let i = iStart; i < iEnd; i++) {
          const idx = start + i;
          const w = window[i] * colaNorm;
          dstL[idx] += sRL[i] * w;
          dstR[idx] += sRR[i] * w;
        }
      }

      if (shouldYield && f % 90 === 0) {
        const basePct = (c / totalChunks) * 90 + 4;
        const subPct = (30 + (f / totalFrames) * 60) / totalChunks;
        const pct = Math.min(94, Math.round(basePct + subPct));
        onProgress?.(pct, `Separating chunk ${c + 1}/${totalChunks}`);
        await yieldFrame();
      }
    }

    if (shouldYield) {
      await yieldFrame();
    }
  }

  // Gentle soft limiter per stem to guarantee zero digital clipping while keeping punch
  for (const id of stemIds) {
    const [l, r] = outTargets[id];
    let peak = 0;
    for (let i = 0; i < totalSamples; i++) {
      const a = Math.abs(l[i]);
      const b = Math.abs(r[i]);
      if (a > peak) peak = a;
      if (b > peak) peak = b;
    }
    if (peak > 0.98) {
      const g = 0.95 / peak;
      for (let i = 0; i < totalSamples; i++) {
        l[i] *= g;
        r[i] *= g;
      }
    }
  }

  return outTargets;
}

export async function separateAudioIntoStems(
  sourceBuffer: AudioBuffer,
  audioCtx: AudioContext,
  onProgress?: (pct: number, stage: string) => void
): Promise<SeparatedStemsResult> {
  const isStereo = sourceBuffer.numberOfChannels > 1;
  const inL = sourceBuffer.getChannelData(0);
  const inR = isStereo ? sourceBuffer.getChannelData(1) : inL;

  const stemIds: StemId[] = ['vocals', 'chords', 'drums', 'bass'];
  const stems = {} as Record<StemId, AudioBuffer>;
  const targets = {} as RawSeparatedStems;

  // Allocate AudioBuffers ONCE and write separated samples directly into them (avoids 2x peak RAM)
  for (const id of stemIds) {
    const buffer = audioCtx.createBuffer(2, sourceBuffer.length, sourceBuffer.sampleRate);
    stems[id] = buffer;
    targets[id] = [buffer.getChannelData(0) as Float32Array<ArrayBuffer>, buffer.getChannelData(1) as Float32Array<ArrayBuffer>];
  }

  await separateRawStereoIntoStems(
    { left: inL, right: inR, sampleRate: sourceBuffer.sampleRate },
    onProgress,
    true,
    targets
  );

  onProgress?.(96, 'Generating stem waveforms');
  await yieldFrame();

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
      sampleRate: buffer.sampleRate,
      channels: 2,
    };
  }

  onProgress?.(100, 'Stems ready');
  return {
    original: sourceBuffer,
    stems,
    metadata,
    originalPeaks: extractWaveformPeaks(sourceBuffer, 200),
  };
}

/**
 * Generates a 15-second original stereo groove (G Major, 96 BPM) AND renders each
 * of its 4 true instrument buses cleanly so users testing the sample immediately
 * hear 100% isolated Vocals melody, Chords pad, Drums kit, and Bassline.
 */
export async function generateSampleMultitrack(audioCtx: AudioContext): Promise<{
  result: SeparatedStemsResult;
  title: string;
  durationSec: number;
}> {
  const sampleRate = 44100;
  const bpm = 96;
  const beatDur = 60 / bpm;
  const bars = 6;
  const durationSec = bars * 4 * beatDur;
  const length = Math.floor(sampleRate * durationSec);

  const chordRoots = [196.0, 164.81, 130.81, 146.83, 196.0, 146.83];
  const chordIntervals = [
    [0, 4, 7, 12],
    [0, 3, 7, 12],
    [0, 4, 7, 12],
    [0, 4, 7, 12],
    [0, 4, 7, 12],
    [0, 4, 7, 12],
  ];
  const bassNotes = [98.0, 82.41, 65.41, 73.42, 98.0, 73.42];
  const melodyFreqs = [
    392.0, 440.0, 493.88, 587.33, 493.88, 440.0, 392.0, 329.63,
    392.0, 493.88, 523.25, 493.88, 440.0, 392.0, 369.99, 392.0,
    392.0, 440.0, 493.88, 587.33, 659.25, 587.33, 493.88, 392.0,
  ];

  // Shared deterministic noise source for drums
  const noiseSamples = new Float32Array(sampleRate);
  for (let i = 0; i < sampleRate; i++) {
    noiseSamples[i] = Math.random() * 2 - 1;
  }

  const renderBus = async (target: StemId): Promise<AudioBuffer> => {
    const offline = new OfflineAudioContext(2, length, sampleRate);
    const master = offline.createGain();
    master.gain.value = 0.85;
    master.connect(offline.destination);

    const noiseBuf = offline.createBuffer(1, sampleRate, sampleRate);
    noiseBuf.copyToChannel(noiseSamples, 0);

    for (let bar = 0; bar < bars; bar++) {
      const barStart = bar * 4 * beatDur;
      const root = chordRoots[bar];
      const intervals = chordIntervals[bar];
      const bassFreq = bassNotes[bar];

      if (target === 'chords') {
        intervals.forEach((semi, idx) => {
          const osc = offline.createOscillator();
          const gain = offline.createGain();
          const panner = offline.createStereoPanner();
          const filter = offline.createBiquadFilter();

          osc.type = idx % 2 === 0 ? 'triangle' : 'sawtooth';
          osc.frequency.value = root * Math.pow(2, semi / 12);
          filter.type = 'lowpass';
          filter.frequency.value = 1800;
          panner.pan.value = idx % 2 === 0 ? -0.82 : 0.82;

          const t = barStart;
          const d = beatDur * 3.85;
          gain.gain.setValueAtTime(0.0001, t);
          gain.gain.linearRampToValueAtTime(0.095, t + 0.08);
          gain.gain.exponentialRampToValueAtTime(0.045, t + d * 0.7);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + d);

          osc.connect(filter);
          filter.connect(gain);
          gain.connect(panner);
          panner.connect(master);
          osc.start(t);
          osc.stop(t + d + 0.05);
        });
      }

      if (target === 'bass') {
        for (let b = 0; b < 4; b += 2) {
          const t = barStart + b * beatDur;
          const osc = offline.createOscillator();
          const gain = offline.createGain();
          const filter = offline.createBiquadFilter();

          osc.type = 'sine';
          osc.frequency.value = bassFreq;
          filter.type = 'lowpass';
          filter.frequency.value = 150;

          gain.gain.setValueAtTime(0.0001, t);
          gain.gain.linearRampToValueAtTime(0.38, t + 0.03);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + beatDur * 1.9);

          osc.connect(filter);
          filter.connect(gain);
          gain.connect(master);
          osc.start(t);
          osc.stop(t + beatDur * 1.95);
        }
      }

      if (target === 'drums') {
        for (let step = 0; step < 8; step++) {
          const t = barStart + step * (beatDur / 2);

          if (step === 0 || step === 4 || (bar % 2 === 1 && step === 6)) {
            const kick = offline.createOscillator();
            const kGain = offline.createGain();
            kick.type = 'sine';
            kick.frequency.setValueAtTime(165, t);
            kick.frequency.exponentialRampToValueAtTime(44, t + 0.11);
            kGain.gain.setValueAtTime(0.62, t);
            kGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
            kick.connect(kGain);
            kGain.connect(master);
            kick.start(t);
            kick.stop(t + 0.2);
          }

          if (step === 2 || step === 6) {
            const sn = offline.createBufferSource();
            sn.buffer = noiseBuf;
            const bp = offline.createBiquadFilter();
            bp.type = 'bandpass';
            bp.frequency.value = 2100;
            bp.Q.value = 0.6;
            const sGain = offline.createGain();
            sGain.gain.setValueAtTime(0.28, t);
            sGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
            sn.connect(bp);
            bp.connect(sGain);
            sGain.connect(master);
            sn.start(t);
            sn.stop(t + 0.12);
          }

          const hh = offline.createBufferSource();
          hh.buffer = noiseBuf;
          const hp = offline.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = 7600;
          const hGain = offline.createGain();
          hGain.gain.setValueAtTime(step % 2 === 0 ? 0.12 : 0.06, t);
          hGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
          hh.connect(hp);
          hp.connect(hGain);
          hGain.connect(master);
          hh.start(t);
          hh.stop(t + 0.05);
        }
      }

      if (target === 'vocals') {
        for (let m = 0; m < 4; m++) {
          const freq = melodyFreqs[(bar * 4 + m) % melodyFreqs.length];
          const t = barStart + m * beatDur + (m % 2 === 1 ? 0.04 : 0);
          const osc = offline.createOscillator();
          const formant = offline.createBiquadFilter();
          const gain = offline.createGain();

          osc.type = 'sawtooth';
          osc.frequency.value = freq;
          formant.type = 'bandpass';
          formant.frequency.value = 1050;
          formant.Q.value = 2.1;

          gain.gain.setValueAtTime(0.0001, t);
          gain.gain.linearRampToValueAtTime(0.32, t + 0.04);
          gain.gain.exponentialRampToValueAtTime(0.16, t + beatDur * 0.6);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + beatDur * 0.9);

          osc.connect(formant);
          formant.connect(gain);
          gain.connect(master);
          osc.start(t);
          osc.stop(t + beatDur * 0.94);
        }
      }
    }

    return await offline.startRendering();
  };

  const [vocals, chords, drums, bass] = await Promise.all([
    renderBus('vocals'),
    renderBus('chords'),
    renderBus('drums'),
    renderBus('bass'),
  ]);

  const stems: Record<StemId, AudioBuffer> = { vocals, chords, drums, bass };
  const original = audioCtx.createBuffer(2, length, sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const dst = original.getChannelData(ch);
    const v = vocals.getChannelData(ch);
    const c = chords.getChannelData(ch);
    const d = drums.getChannelData(ch);
    const b = bass.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      dst[i] = Math.max(-1, Math.min(1, v[i] + c[i] + d[i] + b[i]));
    }
  }

  const metadata = {} as Record<StemId, StemMetadata>;
  (['vocals', 'chords', 'drums', 'bass'] as StemId[]).forEach((id) => {
    const cfg = STEM_CONFIG[id];
    metadata[id] = {
      id,
      label: cfg.label,
      subtitle: cfg.subtitle,
      color: cfg.color,
      peaks: extractWaveformPeaks(stems[id], 200),
      durationSec,
      sampleRate,
      channels: 2,
    };
  });

  return {
    title: 'Kathmandu Dusk (Sample Groove)',
    durationSec,
    result: {
      original,
      stems,
      metadata,
      originalPeaks: extractWaveformPeaks(original, 200),
    },
  };
}
