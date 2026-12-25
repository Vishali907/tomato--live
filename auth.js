import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { AppError, forbidden } from './errors.js';

export const sign = (user) =>
  jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

export const auth = (...roles) => (req, _res, next) => {
  const header = req.get('authorization') || '';
  // Browser EventSource cannot send headers, so the tracking stream also accepts ?token=
  const queryToken = req.path.endsWith('/track') ? req.query.token : undefined;
  const token = header.startsWith('Bearer ') ? header.slice(7) : queryToken;
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Missing token');
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: p.sub, role: p.role };
  } catch {
    throw new AppError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
  }
  if (roles.length && !roles.includes(req.user.role)) throw forbidden();
  next();
};
