// Password-reset email (link). SMTP abhi nahi hai — DEV MODE:
//   EMAIL_DEV_RETURN=1  -> response me debug_reset_link/debug_reset_token
//   EMAIL_DEV_RETURN=0  -> sirf console log
//   unset               -> dev/test me debug return, production me sirf log
// SMTP lagne par yahin sendPasswordResetEmail ke andar provider jodna hai.
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';

export const EMAIL_RESET_TTL_MS = 30 * 60 * 1000; // 30 min
export const EMAIL_RESET_MAX_ATTEMPTS = 5;

export function generateResetToken() {
  return randomBytes(32).toString('hex'); // 64 hex chars
}

export function hashResetToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/** Absolute URL the user would open from the email (web page). */
export function buildResetUrl(token) {
  const base =
    process.env.PUBLIC_BASE_URL?.replace(/\/$/, '') ||
    `http://localhost:${config.port ?? 3000}`;
  return `${base}/reset-password.html?token=${encodeURIComponent(token)}`;
}

// Production me kabhi debug link wapas nahi (OTP_DEV_RETURN pattern).
// Prod check PEHLE — EMAIL_DEV_RETURN=1 ka override bhi prod me kaam nahi
// karega (review M6).
export function shouldReturnDebugLink() {
  if (config.env === 'production') return false;
  if (process.env.EMAIL_DEV_RETURN === '1') return true;
  if (process.env.EMAIL_DEV_RETURN === '0') return false;
  return config.env !== 'production';
}

/**
 * Best-effort send. Abhi: console log + (dev) caller response me link.
 * SMTP_USERNAME/SMTP_PASSWORD set hone par future me yahan nodemailer etc.
 */
export async function sendPasswordResetEmail({ email, name, resetUrl }) {
  console.log(
    `[email] password reset -> ${email} (to: ${name ?? 'user'})\n` +
      `        link: ${resetUrl}`,
  );
  // Future: if (process.env.SMTP_HOST) { await transporter.sendMail(...) }
  return { delivered: true, channel: shouldReturnDebugLink() ? 'dev-console' : 'console' };
}
