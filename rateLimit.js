import { redis } from '../redis.js';
import { AppError } from './errors.js';

// Fixed window counter shared by every instance through Redis.
export const rateLimit = (name, limit, windowSec = 60) => async (req, res, next) => {
  const who = req.user?.id || req.ip;
  const key = `rl:${name}:${who}:${Math.floor(Date.now() / 1000 / windowSec)}`;
  const [[, count]] = await redis.multi().incr(key).expire(key, windowSec).exec();
  res.set('X-RateLimit-Limit', String(limit));
  res.set('X-RateLimit-Remaining', String(Math.max(0, limit - count)));
  if (count > limit) {
    res.set('Retry-After', String(windowSec));
    throw new AppError(429, 'RATE_LIMITED', 'Too many requests');
  }
  next();
};
