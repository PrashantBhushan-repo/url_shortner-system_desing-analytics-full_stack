import express from 'express';
import { readFileSync } from 'node:fs';
import { storeEngagement } from '../services/engagement.service.js';
import { markSiteSeen } from '../services/trackingSite.service.js';
import { createLimiter } from '../middlewares/rateLimit.middleware.js';
import { AppError } from '../utils/AppError.js';

const router = express.Router();
const script = readFileSync(new URL('../tracking/client.js', import.meta.url), 'utf8');
router.get('/script.js', (_req, res) => res.type('application/javascript').set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').send(script));
router.post('/events', createLimiter({ prefix: 'engagement', max: 120, windowMs: 60000 }), express.text({ type: ['text/plain', 'application/json'], limit: '12kb' }), async (req, res, next) => {
  try {
    let value;
    try { value = JSON.parse(req.body); } catch { throw new AppError('Invalid tracking payload', 400); }
    const origin = req.get('origin');
    if (!origin || origin === 'null') throw new AppError('A destination Origin header is required', 403);
    await storeEngagement(value, origin);
    res.set('Access-Control-Allow-Origin', origin).set('Vary', 'Origin').set('Cache-Control', 'no-store').status(204).end();
  } catch (error) { next(error); }
});
// Install check: the script reports that it loaded (after consent). Cosmetic only; it never
// grants measurement, which always needs a signed link token for a verified website.
router.post('/ping', createLimiter({ prefix: 'engagement-ping', max: 60, windowMs: 60000 }), express.text({ type: ['text/plain', 'application/json'], limit: '1kb' }), async (req, res, next) => {
  try {
    let value;
    try { value = JSON.parse(req.body); } catch { throw new AppError('Invalid ping', 400); }
    const origin = req.get('origin');
    if (!origin || origin === 'null') throw new AppError('A destination Origin header is required', 403);
    await markSiteSeen(value?.site, origin);
    res.set('Access-Control-Allow-Origin', origin).set('Vary', 'Origin').set('Cache-Control', 'no-store').status(204).end();
  } catch (error) { next(error); }
});
export default router;
