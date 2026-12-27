import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

// Shared server-side Gemini client
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/ogg',
  'audio/webm',
  'audio/flac',
  'audio/x-flac',
]);

const MIME_NORMALIZATION: Record<string, string> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-flac': 'audio/flac',
  'audio/mp3': 'audio/mpeg',
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 18 * 1024 * 1024, // 18 MB max per analysis request
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    const ext = path.extname(file.originalname || '').toLowerCase();
    const validExt = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.webm', '.flac', '.mp4'].includes(ext);
    if (ALLOWED_AUDIO_MIMES.has(mime) || validExt) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported audio format. Upload MP3, WAV, M4A, OGG, FLAC, or WebM.'));
    }
  },
});

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    title: {
      type: 'string',
      description: 'Clean song title inferred from audio or fallback to the provided filename.',
    },
    language: {
      type: 'string',
      enum: ['Nepali', 'Hindi', 'English', 'Mixed'],
      description: 'Primary sung language detected in the track.',
    },
    key: {
      type: 'string',
      description: 'Estimated musical key, e.g., G Major, E Minor, C# Minor.',
    },
    bpm: {
      type: 'integer',
      description: 'Estimated tempo in beats per minute (40 to 220).',
    },
    timeSignature: {
      type: 'string',
      description: 'Meter such as 4/4, 3/4, or 6/8.',
    },
    durationSec: {
      type: 'number',
      description: 'Total duration of the analyzed audio in seconds.',
    },
    summary: {
      type: 'string',
      description: 'One concise sentence describing vocal mood, instrumentation, and groove.',
    },
    sections: {
      type: 'array',
      description: 'Song structure segments such as Intro, Verse 1, Chorus, Bridge, Outro.',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
        },
        required: ['label', 'startSec', 'endSec'],
      },
    },
    lyrics: {
      type: 'array',
      description:
        'Time-aligned vocal lyric lines. For Nepali and Hindi songs, put accurate Devanagari script in text and readable Latin transliteration in romanized. For English songs, put empty string in romanized.',
      items: {
        type: 'object',
        properties: {
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          text: { type: 'string' },
          romanized: { type: 'string' },
          section: { type: 'string' },
        },
        required: ['startSec', 'endSec', 'text', 'romanized', 'section'],
      },
    },
    chords: {
      type: 'array',
      description: 'Time-aligned harmonic chord changes across the track.',
      items: {
        type: 'object',
        properties: {
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          chord: { type: 'string' },
          lyricSnippet: { type: 'string' },
        },
        required: ['startSec', 'endSec', 'chord', 'lyricSnippet'],
      },
    },
  },
  required: [
    'title',
    'language',
    'key',
    'bpm',
    'timeSignature',
    'durationSec',
    'summary',
    'sections',
    'lyrics',
    'chords',
  ],
};

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function normalizeMime(mime: string, originalName: string): string {
  const lower = (mime || '').toLowerCase();
  if (MIME_NORMALIZATION[lower]) return MIME_NORMALIZATION[lower];
  if (ALLOWED_AUDIO_MIMES.has(lower)) return lower;
  const ext = path.extname(originalName || '').toLowerCase();
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.webm') return 'audio/webm';
  return 'audio/wav';
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function parseJsonSafely(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractGeminiError(err: unknown): { status: number; message: string } {
  const message = err instanceof Error ? err.message : 'Unexpected server error during analysis.';
  const lower = message.toLowerCase();
  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('403')) {
    return {
      status: 403,
      message: 'Gemini API key was rejected or lacks permission. Please verify GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return {
      status: 429,
      message: 'API quota reached. Please retry shortly or select a billing-enabled key in Settings > Secrets.',
    };
  }
  if (lower.includes('invalid_argument') || lower.includes('payload') || lower.includes('too large')) {
    return {
      status: 400,
      message: 'This audio clip could not be processed. Try a shorter track or compressed MP3/WAV under 18 MB.',
    };
  }
  return {
    status: 500,
    message: 'Could not complete audio analysis right now. Please try again in a moment.',
  };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'sursplit-api',
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  app.post('/api/analyze', (req: Request, res: Response) => {
    upload.single('audio')(req, res, async (uploadErr: unknown) => {
      if (uploadErr) {
        const msg = uploadErr instanceof Error ? uploadErr.message : 'Upload failed.';
        res.status(400).json({ error: msg });
        return;
      }

      if (!process.env.GEMINI_API_KEY) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is not configured. Open Settings > Secrets to attach your API key.',
        });
        return;
      }

      const file = req.file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        res.status(400).json({ error: 'Please attach an audio file under the "audio" field.' });
        return;
      }

      const rawHint = sanitizeText(req.body?.languageHint, 20);
      const languageHint = ['Nepali', 'Hindi', 'English'].includes(rawHint) ? rawHint : 'auto';
      const fallbackTitle = sanitizeText(req.body?.title, 120) || path.parse(file.originalname || 'Untitled Track').name;
      const clientDuration = Number(req.body?.durationSec);
      const durationLimit = Number.isFinite(clientDuration) && clientDuration > 0 ? clientDuration : 600;
      const mimeType = normalizeMime(file.mimetype, file.originalname);
      const base64Audio = file.buffer.toString('base64');

      const languageGuidance =
        languageHint === 'auto'
          ? 'Auto-detect whether the song is Nepali, Hindi, English, or Mixed.'
          : `The user indicates the song language is primarily ${languageHint}. Use this hint carefully while remaining accurate to what is actually sung.`;

      const prompt = [
        `Analyze this music audio track titled "${fallbackTitle}".`,
        `Approximate track duration: ${Math.round(durationLimit)} seconds.`,
        languageGuidance,
        'Listen carefully and extract:',
        '1. Musical metadata: detected language (Nepali, Hindi, English, or Mixed), estimated key (e.g., G Major, E Minor), BPM integer, time signature (e.g., 4/4 or 6/8), and a 1-sentence summary of vocal character and groove.',
        '2. Song structure sections with accurate startSec and endSec timestamps.',
        '3. Time-aligned lyrics from beginning to end. If the audio is sung in Nepali or Hindi, transcribe accurately in Devanagari script in `text` AND provide easy-to-sing Latin phonetic transliteration in `romanized`. If the audio is English, write English lyrics in `text` and leave `romanized` empty. If the audio is purely instrumental with no singing, return an empty `lyrics` array rather than inventing words.',
        '4. Time-aligned chord progression (`chords`) using standard chord symbols (e.g., C, Am, F, G, Em7, Dsus4, Bbmaj7) with the corresponding short lyric cue (or section name if instrumental).',
        'Keep every timestamp strictly between 0 and the track duration.',
      ].join('\n');

      try {
        const interaction = await ai.interactions.create({
          model: 'gemini-helium',
          system_instruction:
            'You are an expert music transcriptionist, South Asian & Western vocalist/linguist fluent in Nepali, Hindi, and English, and ear-training harmonist. Never fabricate lyrics when audio is purely instrumental. Always use valid JSON matching the requested schema.',
          input: [
            {
              type: 'audio',
              mime_type: mimeType,
              data: base64Audio,
            },
            {
              type: 'text',
              text: prompt,
            },
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: ANALYSIS_SCHEMA,
          },
          store: false,
        });

        const rawText = interaction.output_text ?? '';
        const parsed = parseJsonSafely(rawText);
        if (!parsed) {
          res.status(502).json({
            error: 'Received an unexpected analysis format from the model. Please try analyzing again.',
          });
          return;
        }

        const totalDuration = clamp(Number(parsed.durationSec) || durationLimit, 1, Math.max(durationLimit, 3600));
        const allowedLangs = ['Nepali', 'Hindi', 'English', 'Mixed'];
        const language = allowedLangs.includes(String(parsed.language))
          ? (String(parsed.language) as 'Nepali' | 'Hindi' | 'English' | 'Mixed')
          : 'English';

        const sections = Array.isArray(parsed.sections)
          ? parsed.sections
              .map((s) => {
                const obj = s as Record<string, unknown>;
                const startSec = clamp(Number(obj.startSec), 0, totalDuration);
                const endSec = clamp(Number(obj.endSec), startSec, totalDuration);
                return {
                  label: sanitizeText(obj.label, 48) || 'Section',
                  startSec: Number(startSec.toFixed(1)),
                  endSec: Number(endSec.toFixed(1)),
                };
              })
              .filter((s) => s.label.length > 0)
          : [];

        const lyrics = Array.isArray(parsed.lyrics)
          ? parsed.lyrics
              .map((l) => {
                const obj = l as Record<string, unknown>;
                const startSec = clamp(Number(obj.startSec), 0, totalDuration);
                const endSec = clamp(Number(obj.endSec), startSec, totalDuration);
                return {
                  startSec: Number(startSec.toFixed(1)),
                  endSec: Number(endSec.toFixed(1)),
                  text: sanitizeText(obj.text, 280),
                  romanized: sanitizeText(obj.romanized, 280),
                  section: sanitizeText(obj.section, 40) || 'Verse',
                };
              })
              .filter((l) => l.text.length > 0)
          : [];

        const chords = Array.isArray(parsed.chords)
          ? parsed.chords
              .map((c) => {
                const obj = c as Record<string, unknown>;
                const startSec = clamp(Number(obj.startSec), 0, totalDuration);
                const endSec = clamp(Number(obj.endSec), startSec, totalDuration);
                return {
                  startSec: Number(startSec.toFixed(1)),
                  endSec: Number(endSec.toFixed(1)),
                  chord: sanitizeText(obj.chord, 20),
                  lyricSnippet: sanitizeText(obj.lyricSnippet, 100),
                };
              })
              .filter((c) => c.chord.length > 0)
          : [];

        res.json({
          title: sanitizeText(parsed.title, 120) || fallbackTitle,
          language,
          key: sanitizeText(parsed.key, 32) || 'Unknown',
          bpm: Math.round(clamp(Number(parsed.bpm) || 100, 40, 220)),
          timeSignature: sanitizeText(parsed.timeSignature, 12) || '4/4',
          durationSec: Number(totalDuration.toFixed(2)),
          summary: sanitizeText(parsed.summary, 300),
          sections,
          lyrics,
          chords,
        });
      } catch (err) {
        const mapped = extractGeminiError(err);
        res.status(mapped.status).json({ error: mapped.message });
      }
    });
  });

  // Catch-all error handler for unexpected JSON parse issues etc.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const msg = err instanceof Error ? err.message : 'Server error.';
    res.status(500).json({ error: msg });
  });

  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SurSplit server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start SurSplit server:', err);
  process.exit(1);
});
