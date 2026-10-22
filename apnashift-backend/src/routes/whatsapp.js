// WhatsApp webhook (Meta-ready).
// Inbound is normalized to { kind, messages:[{from,text}] } by
// normalizeInbound(): direct {from,text} (internal shape — strict 400s),
// the real Meta entry/changes envelope (per-entry skip, empty text still
// reaches the dialog for a reprompt), and Meta status callbacks (ack only).
// Outbound: dialog replies + confirmation go OUT over the provider
// (sendMessage), never just in the HTTP body.
// Public (Meta calls it): rate-limited, no JWT. Secrets never in/out.
// Security: Meta-shaped payloads MUST carry a valid x-hub-signature-256
// HMAC (WHATSAPP_APP_SECRET) once the secret is configured — and in
// production even without it (unsigned Meta traffic is rejected). The
// direct {from,text} test/tool shape needs x-internal-secret when
// WA_DIRECT_SECRET is set, and is production-rejected outright.
import { Router } from 'express';
import crypto from 'node:crypto';
import { toPublicBooking, newBookingEvent, adminBookingEvent } from './bookings.js';
import { publishNewBooking, publishAdminBooking } from '../services/tracking.js';
import { logAuditSafe } from '../services/audit.js';
import { queueNotification } from '../services/notifyCenter.js';
import {
  handleWaMessage,
  sendMessage,
  sendBookingConfirmation,
} from '../services/whatsapp.js';
import { writeLimiter } from '../middleware/writeLimiter.js';

export const whatsappRoutes = Router();

// Body -> { kind, messages } | null (400).
//   'direct' — single { from, text } (tests/tools; strict validation).
//   'meta'   — Meta Cloud API envelope: entry[].changes[].value.messages[].
//   'status' — Meta delivery/read receipt: value.statuses[] (ack only).
function normalizeInbound(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.from === 'string') {
    return {
      kind: 'direct',
      messages: [{ from: body.from, text: typeof body.text === 'string' ? body.text : '' }],
    };
  }
  if (Array.isArray(body.entry)) {
    const messages = [];
    let sawStatus = false;
    for (const entry of body.entry) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change?.value;
        if (!value || typeof value !== 'object') continue;
        if (Array.isArray(value.statuses) && value.statuses.length > 0) sawStatus = true;
        const msgs = Array.isArray(value.messages) ? value.messages : [];
        for (const msg of msgs) {
          if (!msg || typeof msg !== 'object') continue;
          const text =
            msg.type === 'text' && msg.text && typeof msg.text.body === 'string'
              ? msg.text.body
              : '';
          messages.push({ from: typeof msg.from === 'string' ? msg.from : '', text });
        }
      }
    }
    if (messages.length > 0) return { kind: 'meta', messages };
    if (sawStatus) return { kind: 'status', messages: [] };
    return null;
  }
  return null;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// x-hub-signature-256 = "sha256=" + HMAC_SHA256(app_secret, raw_body).
// No secret configured: allowed outside production (local/tests), rejected
// in production — unsigned Meta traffic must never drive bookings there.
function verifyMetaSignature(req) {
  const secret = process.env.WHATSAPP_APP_SECRET ?? '';
  if (secret === '') return process.env.NODE_ENV !== 'production';
  const header = String(req.headers['x-hub-signature-256'] ?? '');
  const eq = header.indexOf('=');
  if (eq < 1 || header.slice(0, eq) !== 'sha256' || !req.rawBody) return false;
  const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  return safeEqual(header.slice(eq + 1), expected);
}

// direct {from,text} is a test/tool shape, not a Meta payload. Gated on
// x-internal-secret when WA_DIRECT_SECRET is set; otherwise dev/test only.
function directShapeAllowed(req) {
  const secret = process.env.WA_DIRECT_SECRET ?? '';
  if (secret !== '') return safeEqual(req.headers['x-internal-secret'] ?? '', secret);
  return process.env.NODE_ENV !== 'production';
}

// GET /api/whatsapp/webhook — Meta verify handshake (future use).
// Without WHATSAPP_VERIFY_TOKEN configured this stays 403 by design.
whatsappRoutes.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = process.env.WHATSAPP_VERIFY_TOKEN ?? '';
  if (
    mode === 'subscribe' &&
    expected !== '' &&
    token === expected &&
    typeof challenge === 'string' &&
    challenge !== ''
  ) {
    res.status(200).type('text/plain').send(challenge);
    return;
  }
  res.status(403).json({ ok: false, error: 'forbidden' });
});

// POST /api/whatsapp/webhook — dialog + booking + notify.
// Direct shape: always 200 for well-formed input (WhatsApp UX has no error
// codes); malformed bodies get 400 without touching any state. Meta shape:
// malformed entries are skipped (200 ack — else Meta retries forever),
// status callbacks ack 200 with no dialog changes.
whatsappRoutes.post('/webhook', writeLimiter, async (req, res, next) => {
  try {
    const inbound = normalizeInbound(req.body);
    if (!inbound) {
      return res.status(400).json({ ok: false, error: 'validation_failed' });
    }
    if (inbound.kind === 'direct' && !directShapeAllowed(req)) {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    if (inbound.kind !== 'direct' && !verifyMetaSignature(req)) {
      // 401 (not 400): Meta retries signed retries; forgers get nothing.
      return res.status(401).json({ ok: false, error: 'invalid_signature' });
    }
    if (inbound.kind === 'status') {
      return res.json({ ok: true, acked: 'status' });
    }

    const runnable = [];
    for (const m of inbound.messages) {
      const from = m.from.trim();
      const tooLong = m.text.length > 2000;
      if (inbound.kind === 'direct') {
        if (!from || !m.text.trim() || tooLong) {
          return res.status(400).json({ ok: false, error: 'validation_failed' });
        }
        runnable.push({ from, text: m.text });
      } else {
        // Meta batch: ack 200 anyway; empty text still reaches the dialog
        // (it reprompts), but a missing from / oversized body cannot run.
        if (!from || tooLong) {
          console.log('[wa] skipped malformed Meta message entry');
          continue;
        }
        runnable.push({ from, text: m.text });
      }
    }
    if (runnable.length === 0) {
      return res.json({ ok: true, reply: '' });
    }

    const replies = [];
    let lastBooking = null;
    for (const m of runnable) {
      const out = await handleWaMessage({ phone: m.from, text: m.text });
      if (out.created) {
        lastBooking = out;
        const pub = toPublicBooking(out.bookingRow);
        publishNewBooking(out.bookingRow.vehicle_type, newBookingEvent(out.bookingRow));
        publishAdminBooking('new_booking', await adminBookingEvent(out.bookingRow));
        // Customer bell: booking placed — exact parity with POST /api/bookings.
        await queueNotification({
          role: 'user',
          recipientId: out.user.id,
          bookingId: out.bookingRow.id,
          type: 'booking_created',
        });
        await logAuditSafe(null, 'booking.created', 'booking', out.bookingRow.id, {
          user_id: out.user.id,
          vehicle_type: pub.vehicle_type,
          price_rs: pub.price_rs,
        });
        await sendBookingConfirmation(out.user.phone, {
          bookingId: pub.id,
          fareRs: pub.price_rs,
          paymentMethod: pub.payment_method,
        });
        continue;
      }
      if (out.reply) {
        // Dialog replies go OUT over the provider (mock outbox / Meta).
        replies.push(out.reply);
        await sendMessage(m.from, out.reply);
      }
    }

    if (lastBooking) {
      const pub = toPublicBooking(lastBooking.bookingRow);
      return res.json({
        ok: true,
        booking: pub,
        reply: `Booking confirmed! ID: ${pub.id}`,
        ...(replies.length > 0 ? { replies } : {}),
      });
    }
    return res.json({
      ok: true,
      reply: replies[replies.length - 1] ?? '',
      ...(replies.length > 1 ? { replies } : {}),
    });
  } catch (err) {
    next(err);
  }
});
