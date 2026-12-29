// User auth: register, login (user/driver/admin), me + self-service
// password reset via security questions or email link (NO OTP).
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query } from '../db.js';
import { config } from '../config.js';
import { signToken } from '../utils/jwt.js';
import {
  VEHICLE_TO_API,
  registerSchema,
  loginSchema,
  forgotPasswordSchema,
  resetViaQuestionsSchema,
  resetViaEmailSchema,
  updateEmailSchema,
  parseBody,
} from '../validation/auth.js';
import {
  hashAnswer,
  verifyAnswer,
  questionText,
} from '../services/securityQuestions.js';
import {
  generateResetToken,
  hashResetToken,
  buildResetUrl,
  shouldReturnDebugLink,
  sendPasswordResetEmail,
  EMAIL_RESET_TTL_MS,
  EMAIL_RESET_MAX_ATTEMPTS,
} from '../services/email.js';
import { requireAuth } from '../middleware/auth.js';
import { authLimiter } from '../middleware/authLimiter.js';

export const authRoutes = Router();

// Wrong phone or wrong password — same response (prevents enumeration).
const GENERIC_LOGIN_ERROR = 'invalid_credentials';

// Dummy compare to avoid timing leaks for unknown phones.
// (Hash is created once and reused — not per request.)
let dummyHashPromise = null;
function dummyCompare(password) {
  dummyHashPromise ??= bcrypt.hash('never-matches-this', 4);
  return dummyHashPromise.then((hash) => bcrypt.compare(password, hash));
}

// Security-question reset: per-phone attempt lockout (in-memory — same
// single-instance model as the rate limiter). 5 wrong answers -> 15 min
// lock, success clears the counter (review H3).
const QUEST_RESET_MAX_FAILS = 5;
const QUEST_RESET_LOCK_MS = 15 * 60 * 1000;
const questionResetFails = new Map();

// password_hash never appears in responses.
function publicUser(row, role) {
  const user = { id: row.id, name: row.name, phone: row.phone, role };
  if (role === 'user') {
    user.email = row.email ?? null;
  }
  if (role === 'driver') {
    user.vehicle_type = VEHICLE_TO_API[row.vehicle_type] ?? row.vehicle_type;
    user.vehicle_number = row.vehicle_number;
    user.is_verified = row.is_verified;
    // Own profile — safe fields only (bank details are never collected).
    user.email = row.email ?? null;
    user.city = row.city ?? null;
    user.state = row.state ?? null;
    user.application_ref = row.application_ref ?? null;
    user.upi_id = row.upi_id ?? null;
  }
  return user;
}

// POST /api/auth/register (user) — optional email + 2 security questions.
authRoutes.post('/register', authLimiter, async (req, res, next) => {
  try {
    const { name, phone, password, email, security_questions } = parseBody(
      registerSchema,
      req.body,
    );

    // Cross-table uniqueness: one number only once across users/drivers/admins.
    const existing = await query(
      `SELECT 1 FROM users WHERE phone = $1
       UNION ALL SELECT 1 FROM drivers WHERE phone = $1
       UNION ALL SELECT 1 FROM admins WHERE phone = $1 LIMIT 1`,
      [phone],
    );
    if (existing.rowCount > 0) {
      return res.status(409).json({ ok: false, error: 'phone_taken' });
    }

    const passwordHash = await bcrypt.hash(password, config.bcryptRounds);
    let inserted;
    try {
      inserted = await query(
        'INSERT INTO users (name, phone, password_hash, email) VALUES ($1, $2, $3, $4) RETURNING id, name, phone, email',
        [name, phone, passwordHash, email ?? null],
      );
    } catch (err) {
      // Race on concurrent requests / email already taken -> same 409 family.
      if (err.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: err.message?.includes('email') ? 'email_taken' : 'phone_taken',
        });
      }
      throw err;
    }

    // Security questions (optional but exactly 2 when present).
    if (security_questions?.length === 2) {
      for (let i = 0; i < 2; i++) {
        const { question_key, answer } = security_questions[i];
        const answerHash = await hashAnswer(answer, config.bcryptRounds);
        await query(
          'INSERT INTO account_security_questions (phone, position, question_key, answer_hash) VALUES ($1, $2, $3, $4)',
          [phone, i, question_key, answerHash],
        );
      }
    }

    const user = publicUser(inserted.rows[0], 'user');
    const token = signToken({ id: user.id, role: 'user' });
    res.status(201).json({ ok: true, token, user });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/login (user | driver | admin — by whichever table holds the phone)
authRoutes.post('/login', authLimiter, async (req, res, next) => {
  try {
    const { phone, password } = parseBody(loginSchema, req.body);

    const found = await findByPhone(phone);
    if (!found) {
      await dummyCompare(password);
      return res.status(401).json({ ok: false, error: GENERIC_LOGIN_ERROR });
    }
    const match = await bcrypt.compare(password, found.row.password_hash);
    if (!match) {
      return res.status(401).json({ ok: false, error: GENERIC_LOGIN_ERROR });
    }

    // phone_verified gate deferred (review M4, decided 2026-12-29):
    // legacy accounts ka data audit kiye bina lockout risk nahi lena.
    const user = publicUser(found.row, found.role);
    const token = signToken({ id: user.id, role: found.role });
    res.json({ ok: true, token, user });
  } catch (err) {
    next(err);
  }
});

// users -> drivers -> admins (parameterized, one at a time).
async function findByPhone(phone) {
  const inUsers = await query(
    'SELECT id, name, phone, password_hash, email FROM users WHERE phone = $1',
    [phone],
  );
  if (inUsers.rowCount > 0) return { role: 'user', row: inUsers.rows[0] };

  const inDrivers = await query(
    'SELECT id, name, phone, password_hash, vehicle_type, vehicle_number, is_verified, email, city, state, application_ref, upi_id FROM drivers WHERE phone = $1',
    [phone],
  );
  if (inDrivers.rowCount > 0) return { role: 'driver', row: inDrivers.rows[0] };

  const inAdmins = await query('SELECT id, name, phone, password_hash FROM admins WHERE phone = $1', [
    phone,
  ]);
  if (inAdmins.rowCount > 0) return { role: 'admin', row: inAdmins.rows[0] };

  return null;
}

// GET /api/auth/me (own profile for the token holder)
authRoutes.get('/me', requireAuth, async (req, res, next) => {
  try {
    const { id, role } = req.user;
    let result;
    if (role === 'user') {
      result = await query('SELECT id, name, phone, email FROM users WHERE id = $1', [id]);
    } else if (role === 'driver') {
      result = await query(
        'SELECT id, name, phone, vehicle_type, vehicle_number, is_verified, email, city, state, application_ref, upi_id FROM drivers WHERE id = $1',
        [id],
      );
    } else if (role === 'admin' || role === 'super_admin') {
      result = await query('SELECT id, name, phone FROM admins WHERE id = $1', [id]);
    } else {
      return res.status(401).json({ ok: false, error: 'invalid_token' });
    }
    if (result.rowCount === 0) {
      return res.status(401).json({ ok: false, error: 'invalid_token' });
    }
    res.json({ ok: true, user: publicUser(result.rows[0], role) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/auth/me { email } — self-service email (optional recovery method).
authRoutes.patch('/me', requireAuth, async (req, res, next) => {
  try {
    const { id, role } = req.user;
    if (role !== 'user' && role !== 'driver') {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    const { email } = parseBody(updateEmailSchema, req.body);
    const table = role === 'user' ? 'users' : 'drivers';
    try {
      await query(`UPDATE ${table} SET email = $1 WHERE id = $2`, [email, id]);
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'email_taken' });
      }
      throw err;
    }
    res.json({ ok: true, user: { email } });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/reset-methods { phone } — which recovery methods exist.
// Slight enumeration tradeoff (phone + has_* visible) — UX ke liye chunav
// dikhana zaroori hai; email path phir bhi enumeration-safe rehta hai.
authRoutes.post('/reset-methods', authLimiter, async (req, res, next) => {
  try {
    const { phone } = parseBody(forgotPasswordSchema.pick({ phone: true }), req.body);
    let has_security_questions = false;
    let email = null;
    try {
      const q = await query(
        'SELECT COUNT(*)::int AS c FROM account_security_questions WHERE phone = $1',
        [phone],
      );
      has_security_questions = (q.rows[0]?.c ?? 0) >= 2;
    } catch (err) {
      if (err?.code !== '42P01') throw err;
    }
    const inUsers = await query('SELECT email FROM users WHERE phone = $1', [phone]);
    email = inUsers.rowCount > 0 ? inUsers.rows[0].email : null;
    if (!email) {
      const inDrivers = await query('SELECT email FROM drivers WHERE phone = $1', [phone]);
      email = inDrivers.rowCount > 0 ? inDrivers.rows[0].email : null;
    }
    let email_masked = null;
    if (email) {
      const [user, domain] = email.split('@');
      const head = user.slice(0, 1);
      email_masked = `${head}***@${domain}`;
    }
    return res.json({
      ok: true,
      has_security_questions,
      has_email: !!email,
      email_masked,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/forgot-password { phone, method } — NO OTP.
//   method=questions -> 200 { questions } ya 400 security_questions_not_set
//   method=email     -> hamesha 204/200 ok:true (enumeration nahi); dev me
//                       debug_reset_link/debug_reset_token bhi.
authRoutes.post('/forgot-password', authLimiter, async (req, res, next) => {
  try {
    const { phone, method } = parseBody(forgotPasswordSchema, req.body);

    if (method === 'questions') {
      let found;
      try {
        found = await query(
          'SELECT position, question_key FROM account_security_questions WHERE phone = $1 ORDER BY position',
          [phone],
        );
      } catch (err) {
        if (err?.code === '42P01') {
          return res.status(503).json({ ok: false, error: 'reset_unavailable' });
        }
        throw err;
      }
      if (found.rowCount < 2) {
        return res
          .status(400)
          .json({ ok: false, error: 'security_questions_not_set' });
      }
      return res.json({
        ok: true,
        method: 'questions',
        questions: found.rows.map((r) => ({
          key: r.question_key,
          text: questionText(r.question_key),
        })),
      });
    }

    // method=email — users/drivers (admins owner-flow). Always ok:true.
    const inUsers = await query('SELECT id, name, email FROM users WHERE phone = $1', [phone]);
    let account = inUsers.rowCount > 0 ? inUsers.rows[0] : null;
    if (!account) {
      const inDrivers = await query('SELECT id, name, email FROM drivers WHERE phone = $1', [phone]);
      if (inDrivers.rowCount > 0) account = inDrivers.rows[0];
    }
    if (!account?.email) {
      // Phone/email nahi mila — phir bhi ok:true (enumeration rokna).
      await new Promise((r) => setTimeout(r, 150));
      return res.json({ ok: true, method: 'email' });
    }

    const token = generateResetToken();
    const expiresAt = new Date(Date.now() + EMAIL_RESET_TTL_MS);
    try {
      await query(
        'INSERT INTO password_reset_tokens (phone, token_hash, expires_at) VALUES ($1, $2, $3)',
        [phone, hashResetToken(token), expiresAt.toISOString()],
      );
    } catch (err) {
      // Table missing (migrate pending) — purana flow na toote.
      if (err?.code === '42P01') return res.json({ ok: true, method: 'email' });
      throw err;
    }
    const resetUrl = buildResetUrl(token);
    try {
      await sendPasswordResetEmail({
        email: account.email,
        name: account.name,
        resetUrl,
      });
    } catch {
      // best-effort — token DB me hai, user retry kar sakta hai
    }
    if (shouldReturnDebugLink()) {
      return res.json({
        ok: true,
        method: 'email',
        debug_reset_token: token,
        debug_reset_link: resetUrl,
      });
    }
    return res.json({ ok: true, method: 'email' });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/reset-password — NO OTP. Body method se decide hota hai:
//   { phone, method:'questions', answers:[a1,a2], new_password }
//   { method:'email', token, new_password }
async function applyNewPassword(phone, newPassword) {
  const inUsers = await query('SELECT id FROM users WHERE phone = $1', [phone]);
  let accountTable = inUsers.rowCount > 0 ? 'users' : null;
  if (!accountTable) {
    const inDrivers = await query('SELECT id FROM drivers WHERE phone = $1', [phone]);
    if (inDrivers.rowCount > 0) accountTable = 'drivers';
  }
  if (!accountTable) return false;
  const passwordHash = await bcrypt.hash(newPassword, config.bcryptRounds);
  // Table name allowlist se aata hai (users/drivers) — SQL injection nahi.
  await query(`UPDATE ${accountTable} SET password_hash = $1 WHERE phone = $2`, [
    passwordHash,
    phone,
  ]);
  return true;
}

authRoutes.post('/reset-password', authLimiter, async (req, res, next) => {
  try {
    const method = req.body?.method;
    if (method === 'email') {
      const { token, new_password } = parseBody(resetViaEmailSchema, req.body);
      let row = null;
      try {
        const found = await query(
          `SELECT id, phone, expires_at, attempts, used FROM password_reset_tokens
           WHERE token_hash = $1`,
          [hashResetToken(token)],
        );
        row = found.rows[0] ?? null;
      } catch (err) {
        if (err?.code === '42P01') {
          return res.status(503).json({ ok: false, error: 'reset_unavailable' });
        }
        throw err;
      }
      if (!row || row.used) {
        return res.status(400).json({ ok: false, error: 'invalid_reset_token' });
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        return res.status(400).json({ ok: false, error: 'invalid_reset_token' });
      }
      if (row.attempts >= EMAIL_RESET_MAX_ATTEMPTS) {
        await query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [row.id]);
        return res.status(400).json({ ok: false, error: 'invalid_reset_token' });
      }
      const okApply = await applyNewPassword(row.phone, new_password);
      if (!okApply) {
        await query('UPDATE password_reset_tokens SET attempts = attempts + 1 WHERE id = $1', [row.id]);
        return res.status(400).json({ ok: false, error: 'invalid_reset_token' });
      }
      // Single-use.
      await query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [row.id]);
      return res.json({ ok: true });
    }

    // method=questions (default path for legacy body without method -> 400)
    const { phone, answers, new_password } = parseBody(resetViaQuestionsSchema, req.body);
    const lock = questionResetFails.get(phone);
    if (lock?.lockUntil > Date.now()) {
      return res.status(429).json({ ok: false, error: 'too_many_attempts' });
    }
    if (lock && lock.lockUntil > 0) {
      questionResetFails.delete(phone); // lock expired — fresh window
    }
    const found = await query(
      `SELECT position, question_key, answer_hash FROM account_security_questions
       WHERE phone = $1 ORDER BY position`,
      [phone],
    );
    if (found.rowCount < 2) {
      return res.status(400).json({ ok: false, error: 'security_questions_not_set' });
    }
    let allMatch = true;
    for (let i = 0; i < 2; i++) {
      const row = found.rows[i];
      const match = await verifyAnswer(answers[i] ?? '', row.answer_hash);
      if (!match) allMatch = false;
    }
    if (!allMatch) {
      const entry = questionResetFails.get(phone) ?? { fails: 0, lockUntil: 0 };
      entry.fails += 1;
      if (entry.fails >= QUEST_RESET_MAX_FAILS) {
        entry.lockUntil = Date.now() + QUEST_RESET_LOCK_MS;
        console.warn(
          `[auth] security-question reset lock: phone ending ${phone.slice(-4)} (${QUEST_RESET_LOCK_MS / 60000} min)`,
        );
      }
      questionResetFails.set(phone, entry);
      return res.status(400).json({ ok: false, error: 'invalid_answers' });
    }
    questionResetFails.delete(phone); // correct answers — counter clear
    const okApply = await applyNewPassword(phone, new_password);
    if (!okApply) {
      return res.status(400).json({ ok: false, error: 'invalid_answers' });
    }
    return res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
