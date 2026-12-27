import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import {
  ALLOWED_AUDIO_MIMES,
  VALID_AUDIO_EXTENSIONS,
  analyzeAudioBuffer,
} from './api/_lib/analyzeCore.js';

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 18 * 1024 * 1024, // 18 MB max per analysis request
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ALLOWED_AUDIO_MIMES.has(mime) || VALID_AUDIO_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported audio format. Upload MP3, WAV, M4A, OGG, FLAC, or WebM.'));
    }
  },
});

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

      const file = req.file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        res.status(400).json({ error: 'Please attach an audio file under the "audio" field.' });
        return;
      }

      const outcome = await analyzeAudioBuffer({
        buffer: file.buffer,
        mimetype: file.mimetype,
        originalname: file.originalname,
        languageHint: req.body?.languageHint,
        title: req.body?.title,
        durationSec: Number(req.body?.durationSec),
      });

      res.status(outcome.status).json(outcome.body);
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
