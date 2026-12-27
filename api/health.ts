import type { Request, Response } from 'express';

export default function handler(_req: Request, res: Response) {
  res.status(200).json({
    ok: true,
    service: 'sursplit-api',
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
  });
}
