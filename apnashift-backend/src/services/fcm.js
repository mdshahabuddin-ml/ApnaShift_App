// FCM push sender using firebase-admin SDK.
// Credential modes (checked in this order):
//   1. ADC — GOOGLE_APPLICATION_CREDENTIALS points at the service-account
//      JSON kept OUTSIDE the repo; firebase-admin reads the file itself.
//      This module only stats the path — never opens, prints, or logs it.
//   2. FCM_PROJECT_ID + FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY env trio
//      (legacy fallback, e.g. Railway).
// Contract: without either mode, every call resolves { skipped: true } —
// push stays OFF and the in-app notification row remains the source of
// truth. Nothing here ever logs keys or tokens (counts only). Push failures
// never throw into booking flows (notifyCenter also wraps best-effort).
import { existsSync } from 'node:fs';
import admin from 'firebase-admin';
import { query } from '../db.js';

let _app = null;

export function fcmConfig() {
  const adcPath = process.env.GOOGLE_APPLICATION_CREDENTIALS ?? '';
  if (adcPath !== '' && existsSync(adcPath)) return { mode: 'adc' };
  const projectId = process.env.FCM_PROJECT_ID ?? '';
  const clientEmail = process.env.FCM_CLIENT_EMAIL ?? '';
  // Railway single-line keys arrive with literal \n — restore real newlines.
  const privateKey = (process.env.FCM_PRIVATE_KEY ?? '').replace(/\\n/g, '\n');
  if (!projectId || !clientEmail || !privateKey) return null;
  return { mode: 'env', projectId, clientEmail, privateKey };
}

function getApp() {
  if (_app) return _app;
  const cfg = fcmConfig();
  if (!cfg) return null;
  if (cfg.mode === 'adc') {
    // ADC: google-auth-library resolves the credential from the env var
    // (project id comes from the JSON file itself).
    _app = admin.initializeApp({});
    return _app;
  }
  _app = admin.initializeApp({
    credential: admin.credential.cert({
      projectId: cfg.projectId,
      clientEmail: cfg.clientEmail,
      privateKey: cfg.privateKey,
    }),
    projectId: cfg.projectId,
  });
  return _app;
}

export function fcmConfigured() {
  return fcmConfig() !== null;
}

// Single-token send using firebase-admin. Never throws.
//   ok       -> accepted by FCM
//   dead     -> FCM says token is gone (UNREGISTERED/NOT_FOUND) -> caller prunes
//   oauth    -> credential problem (caller should abort the batch)
//   quota    -> quota exceeded (caller should retry with backoff)
export async function sendToDeviceToken(token, { title, body, data = {} }) {
  try {
    const app = getApp();
    if (!app) return { ok: false, error: 'not_configured' };

    const messaging = app.messaging();
    const strData = {};
    for (const [k, v] of Object.entries(data)) strData[String(k)] = String(v);

    const message = {
      token,
      notification: { title, body },
      data: strData,
      android: {
        priority: 'high',
        notification: {
          channelId: 'apnashift_default',
          priority: 'high',
          defaultSound: true,
          defaultVibrateTimings: true,
        },
      },
      apns: {
        payload: {
          aps: {
            sound: 'default',
            badge: 1,
            'content-available': 1,
          },
        },
      },
      webpush: {
        headers: {
          Urgency: 'high',
        },
      },
    };

    await messaging.send(message);
    return { ok: true };
  } catch (err) {
    const code = err.code ?? '';
    const dead =
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token' ||
      code === 'messaging/invalid-argument';
    const quota = code === 'messaging/quota-exceeded';
    const oauth =
      code === 'messaging/sender-id-mismatch' ||
      code === 'messaging/invalid-apns-credentials' ||
      /oauth/i.test(String(err?.message ?? ''));
    if (dead) return { ok: false, error: 'dead', dead: true };
    if (quota) return { ok: false, error: 'quota_exceeded', quota: true };
    if (oauth) return { ok: false, error: 'oauth_fail', oauth: true };
    return { ok: false, error: code || 'send_fail' };
  }
}

// Best-effort fan-out to one owner's registered tokens. Always resolves.
export async function pushToOwner(ownerRole, ownerId, { title, body, data = {} }) {
  try {
    const app = getApp();
    if (!app) return { skipped: true, sent: 0, failed: 0 };

    const rows = await query(
      'SELECT token FROM device_tokens WHERE owner_role = $1 AND owner_id = $2',
      [ownerRole, ownerId],
    );
    const tokens = rows.rows.map((r) => r.token).filter(Boolean).slice(0, 100);
    if (tokens.length === 0) return { skipped: true, sent: 0, failed: 0 };

    let sent = 0;
    let failed = 0;
    const strData = {};
    for (const [k, v] of Object.entries(data)) strData[String(k)] = String(v);

    // Send in batches of 500 (FCM multicast limit)
    const batchSize = 500;
    for (let i = 0; i < tokens.length; i += batchSize) {
      const batch = tokens.slice(i, i + batchSize);
      try {
        const res = await app.messaging().sendEachForMulticast({
          tokens: batch,
          notification: { title, body },
          data: strData,
          android: {
            priority: 'high',
            notification: {
              channelId: 'apnashift_default',
              priority: 'high',
              defaultSound: true,
              defaultVibrateTimings: true,
            },
          },
          apns: {
            payload: {
              aps: {
                sound: 'default',
                badge: 1,
                'content-available': 1,
              },
            },
          },
          webpush: {
            headers: { Urgency: 'high' },
          },
        });
        // batch = token strings (no .responses) — results live on res.
        sent += batch.length - res.responses.filter((r) => r.error).length;
        failed += res.responses.filter((r) => r.error).length;

        // Prune dead tokens
        for (let j = 0; j < batch.length; j++) {
          const resp = res.responses[j];
          if (resp.error) {
            const code = resp.error?.code ?? '';
            const isDead =
              code === 'messaging/registration-token-not-registered' ||
              code === 'messaging/invalid-registration-token';
            if (isDead) {
              await query(
                'DELETE FROM device_tokens WHERE owner_role = $1 AND owner_id = $2 AND token = $3',
                [ownerRole, ownerId, batch[j]],
              );
            }
          }
        }
      } catch (batchErr) {
        failed += batch.length;
      }
    }

    return { skipped: false, sent, failed };
  } catch (err) {
    console.error('[fcm] pushToOwner fail:', err.message);
    return { skipped: false, sent: 0, failed: 0 };
  }
}

// Send to multiple owners (used for broadcast notifications)
export async function pushToOwners(recipients, { title, body, data = {} }) {
  // recipients: [{ role, id }]
  const results = [];
  for (const { role, id } of recipients) {
    const res = await pushToOwner(role, id, { title, body, data });
    results.push({ role, id, ...res });
  }
  return results;
}

// Test-only: drop the cached Admin app so config/env can change between
// cases. Never called from src/ — no production behavior change.
export function _resetFcmForTests() {
  _app = null;
}