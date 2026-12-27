// Auth middleware: JWT Bearer check + role gate.
// req.user = { id, role } — never contains hash/phone.
import { verifyToken } from '../utils/jwt.js';
import { adminHasPermission } from '../services/permissions.js';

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
    // super_admin tier (022): a super admin passes every admin gate.
    // Single point — existing routes need no per-route edits.
    if (req.user.role === 'super_admin') {
      return next();
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    next();
  };
}

// Granular RBAC gate (Phase H): super_admin bypasses; tier admins with NO
// role memberships keep full legacy access (enforcement is opt-in — grant a
// role and only that role's permissions pass). Runs after requireAuth /
// requireRole in the route chain.
export function requirePermission(permission) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: 'missing_token' });
    }
    if (req.user.role === 'super_admin') {
      return next();
    }
    try {
      const allowed = await adminHasPermission(req.user.id, permission);
      if (!allowed) {
        return res.status(403).json({ ok: false, error: 'forbidden' });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
