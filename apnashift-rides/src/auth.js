// JWT auth — same secret + payload shape { id, role } as apnashift-backend.
// Tokens from the main backend are accepted as-is (HS256, shared JWT_SECRET).
import jwt from 'jsonwebtoken';
import { config } from './config.js';

function secret() {
  if (!config.jwtSecret) {
    throw new Error('JWT_SECRET missing hai — backend .env set karo.');
  }
  return config.jwtSecret;
}

export function verifyToken(token) {
  return jwt.verify(token, secret());
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization ?? '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ ok: false, error: 'missing_token' });
  }
  try {
    const payload = verifyToken(token);
    if (!payload || typeof payload.id !== 'string' || typeof payload.role !== 'string') {
      throw new Error('bad token payload');
    }
    req.user = { id: payload.id, role: payload.role };
    next();
  } catch {
    return res.status(401).json({ ok: false, error: 'invalid_token' });
  }
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: 'missing_token' });
    }
    if (req.user.role === 'super_admin') return next();
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    next();
  };
}
