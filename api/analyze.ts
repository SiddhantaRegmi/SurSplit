import multer from 'multer';
import path from 'path';
import type { Request, Response } from 'express';
import {
  ALLOWED_AUDIO_MIMES,
  VALID_AUDIO_EXTENSIONS,
  analyzeAudioBuffer,
} from './_lib/analyzeCore.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    // Stay safely under Vercel's 4.5 MB serverless request body limit (must be integer for multer)
    fileSize: 4300 * 1024,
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

export default function handler(req: Request, res: Response) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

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
}
