// WhatsApp booking foundation — NO Meta credentials required.
//
// Layers:
//   1. Provider adapter (this file): sendMessage + booking/customer texts.
//      'mock' records into an in-memory outbox (local tests read it);
//      'meta' POSTs the Meta Cloud API (WHATSAPP_TOKEN +
//      WHATSAPP_PHONE_NUMBER_ID; missing creds -> ok:false, never throws);
//      anything else drops outbound text with a log line, so dialog +
//      booking flow work without credentials.
//   2. Conversation state machine (this file): START -> PICKUP -> DROP ->
//      VEHICLE -> DATE_TIME -> PAYMENT -> CONFIRMATION -> BOOKING_CREATED.
//      State lives in wa_conversations (survives restarts); duplicate
//      confirmations can never mint two bookings (consumed flag pattern).
//   3. HTTP webhook (routes/whatsapp.js): thin translate + orchestrate.
//
// Reuses: booking core (services/bookings.js), Geoapify autocomplete,
// SSE notify fns, audit. No duplicate booking/notification/tracking code.
import { query } from '../db.js';
import { normalizePhone, PHONE_RE } from '../utils/phone.js';
import { geoapifyAutocomplete } from './geoapify.js';
import { createBookingRow } from './bookings.js';

export const WA_STATES = [
  'START',
  'PICKUP',
  'DROP',
  'VEHICLE',
  'DATE_TIME',
  'PAYMENT',
  'CONFIRMATION',
  'BOOKING_CREATED',
];

export const WA_VEHICLES = ['pickup', 'mini_truck', 'mini_tractor'];
export const WA_PAYMENTS = ['cash', 'upi'];

function activeProvider() {
  const raw = process.env.WHATSAPP_PROVIDER ?? '';
  if (raw !== '') return raw.trim().toLowerCase();
  // Local/dev convenience: mock. Production default: none (drop + log).
  return process.env.NODE_ENV === 'production' ? 'none' : 'mock';
}

// ---- Provider adapter interface ----
const mockOutbox = [];
const MOCK_OUTBOX_MAX = 1000;
// Asia/Kolkata — fixed UTC+05:30, no DST. Customer-typed "YYYY-MM-DD HH:mm"
// is IST wall-clock (same as booking.html's local Date(...) on an Indian
// device) — NOT UTC. Phase 2 fix: previously Date.UTC() shifted bookings 5.5h.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function mockOutboxList() {
  return mockOutbox;
}

export function clearMockOutbox() {
  mockOutbox.length = 0;
}

function maskPhone(phone) {
  const p = String(phone ?? '');
  return p.length > 4 ? `***${p.slice(-4)}` : '***';
}

// Meta Cloud API (provider=meta): POST text via graph.facebook.com.
// Never throws — network/HTTP errors log + report ok:false so dialog,
// accept and trip flows always complete. 10-digit IN numbers get +91.
async function metaSend(to, text) {
  const token = process.env.WHATSAPP_TOKEN ?? '';
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? '';
  if (!token || !phoneId) {
    console.log('[wa:meta] outbound suppressed (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set).');
    return { ok: false, channel: 'meta' };
  }
  const digits = String(to).replace(/\D/g, '');
  const toE164 = digits.length === 10 ? `91${digits}` : digits;
  try {
    const res = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: toE164,
        type: 'text',
        text: { preview_url: false, body: String(text) },
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      console.log(`[wa:meta] send failed ${res.status}: ${bodyText.slice(0, 200)}`);
      return { ok: false, channel: 'meta' };
    }
    return { ok: true, channel: 'meta' };
  } catch (err) {
    console.log(`[wa:meta] send error: ${err?.message ?? err}`);
    return { ok: false, channel: 'meta' };
  }
}

export async function sendMessage(to, text) {
  const provider = activeProvider();
  if (provider === 'mock') {
    if (mockOutbox.length >= MOCK_OUTBOX_MAX) mockOutbox.shift();
    mockOutbox.push({ to: String(to), text: String(text), at: new Date().toISOString() });
    return { ok: true, channel: 'mock' };
  }
  if (provider === 'meta') return metaSend(to, text);
  console.log(`[wa:${provider || 'none'}] outbound to ${maskPhone(to)} suppressed (no credentials).`);
  return { ok: false, channel: provider || 'none' };
}

export async function sendBookingConfirmation(to, { bookingId, fareRs, paymentMethod }) {
  return sendMessage(
    to,
    `ApnaShift booking confirmed! ID: ${bookingId} • Fare Rs ${fareRs} • ` +
      `${paymentMethod === 'cash' ? 'Pay cash to the driver' : 'Pay online (UPI)'}. ` +
      `You will be notified as soon as a driver is found.`,
  );
}

export async function sendDriverAssigned(to, { bookingId, driverName }) {
  return sendMessage(
    to,
    `Driver found! ${driverName} is on the way for booking ${bookingId}. Track live in the app.`,
  );
}

export async function sendDriverArriving(to, { bookingId }) {
  return sendMessage(to, `Your driver is arriving soon (booking ${bookingId}). Please get ready.`);
}

// Trip started + delivery OTP (WHATSAPP customers have no in-app screen,
// so the verification code travels over the same channel as the trip texts).
export async function sendTripStarted(to, { bookingId, deliveryOtp }) {
  const otpPart =
    deliveryOtp != null
      ? ` Your delivery code is ${deliveryOtp} — share it with the driver only at drop-off to complete the trip.`
      : '';
  return sendMessage(
    to,
    `Trip started! Booking ${bookingId} is on the way.${otpPart}`,
  );
}

export async function sendBookingCompleted(to, { bookingId, fareRs }) {
  return sendMessage(
    to,
    `Trip completed! Booking ${bookingId} • Total Rs ${fareRs}. Don't forget to rate us. Thank you!`,
  );
}

// ---- Conversation state machine ----
async function defaultGeocode(address) {
  const results = await geoapifyAutocomplete(String(address), 3);
  const first = results[0];
  // geoapifyAutocomplete returns { lat, lng }; accept lon too (defensive).
  const lng = typeof first?.lon === 'number' ? first.lon : first?.lng;
  if (!first || typeof first.lat !== 'number' || typeof lng !== 'number') return null;
  return { lat: first.lat, lng, formatted: first.formatted ?? String(address) };
}

async function findUserByPhone(phone) {
  const found = await query('SELECT id, name, phone FROM users WHERE phone = $1', [phone]);
  return found.rowCount > 0 ? found.rows[0] : null;
}

async function loadConversation(phone) {
  const found = await query('SELECT * FROM wa_conversations WHERE phone = $1', [phone]);
  if (found.rowCount > 0) return found.rows[0];
  const created = await query(
    `INSERT INTO wa_conversations (phone, state, data) VALUES ($1, 'START', '{}') RETURNING *`,
    [phone],
  );
  return created.rows[0];
}

async function saveConversation(phone, state, data, bookingId = null) {
  const params = [state, JSON.stringify(data ?? {}), phone];
  if (bookingId === null) {
    await query(
      `UPDATE wa_conversations SET state = $1, data = $2, updated_at = now() WHERE phone = $3`,
      params,
    );
  } else {
    await query(
      `UPDATE wa_conversations SET state = $1, data = $2, booking_id = $4, updated_at = now() WHERE phone = $3`,
      [state, JSON.stringify(data ?? {}), phone, bookingId],
    );
  }
}

function norm(s) {
  return String(s ?? '').trim().toLowerCase();
}

function parseVehicle(text) {
  const t = norm(text).replace(/[\s_]+/g, '');
  if (t.includes('pickup')) return 'pickup';
  if (t.includes('minitruck') || t.includes('truck')) return 'mini_truck';
  if (t.includes('minitractor') || t.includes('tractor')) return 'mini_tractor';
  return null;
}

function parsePayment(text) {
  const t = norm(text);
  if (/(^|\W)(cash|cod|nakad|nagad)(\W|$)/.test(t)) return 'cash';
  if (/(^|\W)(upi|online|gpay|phonepe|paytm)(\W|$)/.test(t)) return 'upi';
  return null;
}

// "YYYY-MM-DD HH:mm" from the customer is IST wall-clock. Interpret it as
// IST (store UTC ISO), and display stored times back as IST in the summary.
function parseDateTime(text) {
  const t = norm(text);
  if (/^(now|abhi|aaj|turant|asap)$/.test(t)) return { scheduledAt: null };
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  // Round-trip the wall clock first (rejects 2030-13-45 99:99 — overflow
  // rolls over inside Date.UTC), THEN subtract the fixed IST offset.
  const wall = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (
    wall.getUTCFullYear() !== y ||
    wall.getUTCMonth() !== mo - 1 ||
    wall.getUTCDate() !== d ||
    wall.getUTCHours() !== h ||
    wall.getUTCMinutes() !== mi
  ) {
    return null;
  }
  const ist = new Date(wall.getTime() - IST_OFFSET_MS);
  if (ist.getTime() <= Date.now()) return null;
  return { scheduledAt: ist.toISOString() };
}

// UTC ISO -> "YYYY-MM-DD HH:mm" IST (what the customer typed — matches how
// booking.html renders the same scheduled time in-app).
function formatIst(iso) {
  const t = new Date(iso).getTime() + IST_OFFSET_MS;
  if (!Number.isFinite(t)) return String(iso);
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function summaryText(d) {
  return (
    `Booking summary:\nPickup: ${d.pickup.address}\nDrop: ${d.drop.address}\n` +
    `Vehicle: ${d.vehicle}\nTime: ${d.scheduledAt ? formatIst(d.scheduledAt) : 'Now'}\n` +
    `Payment: ${d.payment === 'cash' ? 'Cash (COD)' : 'Online (UPI)'}\n` +
    `Type YES to confirm, or NO to change.`
  );
}

// Returns { reply, created, bookingRow?, user? }. Never throws for bad
// input — it replies with a reprompt instead (WhatsApp UX has no 400s).
// deps override for tests: { geocode(address)->{lat,lng,formatted}|null }.
export async function handleWaMessage({ phone, text }, deps = {}) {
  const geocode = deps.geocode ?? defaultGeocode;
  const clean = normalizePhone(phone);
  if (!PHONE_RE.test(clean)) {
    return { reply: 'ApnaShift: please message from a valid 10-digit mobile number.', created: false };
  }
  const user = await findUserByPhone(clean);
  if (!user) {
    return {
      reply:
        'No account found for this number on ApnaShift. Register on the app/website first, then book from here.',
      created: false,
    };
  }

  let convo = await loadConversation(clean);
  let data = convo.data && typeof convo.data === 'object' ? convo.data : {};
  // Fresh message after a finished booking starts a new dialog (same text
  // is then treated as the pickup answer — no input wasted, no double book).
  let state = convo.state;
  if (state === 'BOOKING_CREATED') {
    state = 'PICKUP';
  }

  const raw = String(text ?? '').trim();
  const setState = async (next, nextData = data, bookingId = null) => {
    await saveConversation(clean, next, nextData, bookingId);
  };

  if (state === 'START' || (state === 'PICKUP' && convo.state === 'BOOKING_CREATED')) {
    if (state === 'START') {
      data = {};
      await setState('PICKUP', data);
      return {
        reply: `Hello ${user.name}! Welcome to ApnaShift WhatsApp booking. Send your pickup address.`,
        created: false,
      };
    }
    // else: recycled BOOKING_CREATED message falls into PICKUP below.
  }

  if (state === 'PICKUP') {
    if (raw.length < 3) {
      return { reply: 'Please enter a more detailed pickup address (e.g. 12 MG Road, Indore).', created: false };
    }
    let geo = null;
    try {
      geo = await geocode(raw);
    } catch {
      // Geocode fail -> geo null rehta hai (neeche reprompt).
    }
    if (!geo) {
      return { reply: 'Pickup address not found. Please resend with the correct spelling/area.', created: false };
    }
    data = { ...data, pickup: { address: raw, lat: geo.lat, lng: geo.lng, formatted: geo.formatted } };
    await setState('DROP', data);
    return { reply: `Pickup set: ${geo.formatted}. Now send the drop address.`, created: false };
  }

  if (state === 'DROP') {
    if (raw.length < 3) {
      return { reply: 'Please enter a more detailed drop address.', created: false };
    }
    let geo = null;
    try {
      geo = await geocode(raw);
    } catch {
      // Geocode fail -> geo null rehta hai (neeche reprompt).
    }
    if (!geo) {
      return { reply: 'Drop address not found. Please resend with the correct spelling/area.', created: false };
    }
    data = { ...data, drop: { address: raw, lat: geo.lat, lng: geo.lng, formatted: geo.formatted } };
    await setState('VEHICLE', data);
    return { reply: 'Choose a vehicle: type pickup, mini_truck, or mini_tractor.', created: false };
  }

  if (state === 'VEHICLE') {
    const vehicle = parseVehicle(raw);
    if (!vehicle) {
      return { reply: 'I didn\'t understand. Please type one of: pickup, mini_truck, or mini_tractor.', created: false };
    }
    data = { ...data, vehicle };
    await setState('DATE_TIME', data);
    return { reply: 'When do you need it? Type "now" or send a future time as "YYYY-MM-DD HH:mm".', created: false };
  }

  if (state === 'DATE_TIME') {
    const parsed = parseDateTime(raw);
    if (!parsed) {
      return { reply: 'Time not understood. Type "now" or send a future time as "YYYY-MM-DD HH:mm".', created: false };
    }
    data = { ...data, scheduledAt: parsed.scheduledAt };
    await setState('PAYMENT', data);
    return { reply: 'How will you pay? Type cash (COD) or upi (Online).', created: false };
  }

  if (state === 'PAYMENT') {
    const payment = parsePayment(raw);
    if (!payment) {
      return { reply: 'Please type either cash or upi.', created: false };
    }
    data = { ...data, payment };
    await setState('CONFIRMATION', data);
    return { reply: summaryText(data), created: false };
  }

  if (state === 'CONFIRMATION') {
    const t = norm(raw);
    if (/^(yes|haan|han|y|confirm|ok)$/.test(t)) {
      let row;
      try {
        row = await createBookingRow(query, {
          userId: user.id,
          vehicleType: data.vehicle,
          pickup: data.pickup,
          drop: data.drop,
          helperNeeded: false,
          itemDescription: '',
          scheduledAt: data.scheduledAt,
          paymentMethod: data.payment,
          source: 'WHATSAPP',
        });
      } catch (err) {
        if (err && err.code === 'maintenance_active') {
          // Maintenance gate — keep CONFIRMATION state so a later "yes"
          // retries cleanly once the announcement window closes.
          const msg =
            err.maintenance?.message ||
            'Maintenance in progress — bookings are temporarily paused.';
          const until = err.maintenance?.until;
          return {
            reply:
              `${msg}` +
              (until ? ` (until approximately ${new Date(until).toISOString().replace('T', ' ').slice(0, 16)} UTC)` : ''),
            created: false,
          };
        }
        // e.g. route too long: back to start, booking row untouched.
        data = {};
        await setState('START', data);
        return {
          reply: 'This route is outside our service area. Type HI to start a new booking.',
          created: false,
        };
      }
      await setState('BOOKING_CREATED', data, row.id);
      return { reply: '', created: true, bookingRow: row, user };
    }
    if (/^(no|nahi|nahin|n|cancel|radd)$/.test(t)) {
      data = {};
      await setState('START', data);
      return { reply: 'Booking cancelled. Type HI to start a new booking.', created: false };
    }
    return { reply: `${summaryText(data)}`, created: false };
  }

  // Unknown state (should not happen): reset cleanly, never crash.
  data = {};
  await setState('START', data);
  return { reply: 'Hello! Type HI to start a new booking.', created: false };
}
