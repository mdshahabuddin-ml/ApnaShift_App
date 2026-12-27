// Request observer for the monitoring dashboard. One hook per /api request,
// run on 'finish' (after the response is sent — zero added latency):
//   status >= 400            -> error catalog (+ alert for 5xx)
//   401/403/429 patterns     -> security thresholds
//   successful write / login -> activity log (who, what, when, IP)
// It only reads the response's error code and the actor id — never request
// bodies, query strings, tokens or passwords.
import {
  recordError,
  recordActivity,
  observeSecurity,
  entityFromPath,
  entityIdFromPath,
  normalizePath,
} from '../services/monitoring.js';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// High-frequency writes that would drown the activity log (GPS pings every
// few seconds per active trip) — still error-catalogued, just not logged.
const ACTIVITY_SKIP = [/\/location$/];

const ROLE_TO_ACTOR = { user: 'user', driver: 'driver', admin: 'admin', super_admin: 'admin' };

// Logins carry no req.user yet: every login responds { user: { id, role } }
// (customers + drivers share /api/auth/login; admins use /api/admin/login).
function loginActor(path, body) {
  const p = path.split('?')[0];
  if (!/\/login$/.test(p)) return null;
  const role = body?.user?.role ?? null;
  const type = p.startsWith('/api/admin') ? 'admin' : ROLE_TO_ACTOR[role] ?? 'user';
  return { type, id: body?.user?.id ?? null, role: role ?? type };
}

export function monitorRequests(req, res, next) {
  if (!req.originalUrl.startsWith('/api')) return next();

  // Capture the JSON error code / login actor without altering the response.
  let body = null;
  const json = res.json.bind(res);
  res.json = (payload) => {
    body = payload;
    return json(payload);
  };

  res.on('finish', () => {
    try {
      const status = res.statusCode;
      const method = req.method;
      // Unknown routes collapse to one fingerprint (scanners can't flood
      // the catalog with one row per random URL).
      const path = res.locals.unmatchedRoute ? '/api/(unmatched)' : req.originalUrl;

      if (status >= 400) {
        recordError({
          err: res.locals.error ?? null,
          status,
          method,
          path,
          bodyError: typeof body?.error === 'string' ? body.error : null,
        });
        observeSecurity({ method, path: req.originalUrl, status, ip: req.ip });
      }

      if (status < 400 && WRITE_METHODS.has(method)) {
        if (ACTIVITY_SKIP.some((re) => re.test(req.originalUrl.split('?')[0]))) return;
        const login = loginActor(req.originalUrl, body);
        const actorType = login?.type ?? ROLE_TO_ACTOR[req.user?.role] ?? 'anonymous';
        const npath = normalizePath(req.originalUrl);
        recordActivity({
          actorType,
          actorId: login?.id ?? req.user?.id ?? null,
          actorRole: login?.role ?? req.user?.role ?? null,
          action: login ? 'login' : `${method} ${npath}`,
          entity: login ? 'session' : entityFromPath(req.originalUrl),
          entityId: login ? null : entityIdFromPath(req.originalUrl),
          method,
          path: req.originalUrl,
          statusCode: status,
          ip: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }
    } catch (err) {
      console.error('[monitor] observer failed:', err?.message ?? err);
    }
  });
  next();
}
