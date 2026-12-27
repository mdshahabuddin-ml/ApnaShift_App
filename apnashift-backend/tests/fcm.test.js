// FCM unit tests: credential modes (ADC + legacy FCM_* env), error
// classification, payload shape, multicast accounting, dead-token pruning.
// firebase-admin and src/db.js are fully mocked — no network, no real
// notifications, no credentials touched (ADC case uses an EMPTY throwaway
// temp file; only path existence matters). Run: npx vitest run tests/fcm.test.js
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => {
  const send = vi.fn();
  const sendEachForMulticast = vi.fn();
  const initializeApp = vi.fn(() => ({
    messaging: () => ({ send, sendEachForMulticast }),
  }));
  const cert = vi.fn((cfg) => cfg);
  const query = vi.fn();
  return { send, sendEachForMulticast, initializeApp, cert, query };
});

vi.mock('firebase-admin', () => ({
  default: {
    initializeApp: mocks.initializeApp,
    credential: { cert: mocks.cert },
  },
}));

vi.mock('../src/db.js', () => ({
  query: mocks.query,
  pool: {},
  dbDriver: 'mssql',
}));

import {
  fcmConfig,
  fcmConfigured,
  sendToDeviceToken,
  pushToOwner,
  _resetFcmForTests,
} from '../src/services/fcm.js';

const ENV_KEYS = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'FCM_PROJECT_ID',
  'FCM_CLIENT_EMAIL',
  'FCM_PRIVATE_KEY',
];

let savedEnv = {};
let adcDir = null;
let adcFile = null;

beforeAll(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  // Empty fake service-account file — fcm.js only stats the path.
  adcDir = mkdtempSync(path.join(tmpdir(), 'fcm-sa-'));
  adcFile = path.join(adcDir, 'fake-sa.json');
  writeFileSync(adcFile, '{}');
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (adcDir) rmSync(adcDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  _resetFcmForTests();
  vi.clearAllMocks();
});

describe('credential config', () => {
  it('not configured when no env vars (push OFF contract)', () => {
    expect(fcmConfig()).toBeNull();
    expect(fcmConfigured()).toBe(false);
    expect(mocks.initializeApp).not.toHaveBeenCalled();
  });

  it('ADC mode when GOOGLE_APPLICATION_CREDENTIALS points to an existing file', () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    expect(fcmConfig()).toEqual({ mode: 'adc' });
    expect(fcmConfigured()).toBe(true);
  });

  it('ADC path set but file missing -> still OFF (guards typo/deleted file)', () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(adcDir, 'nope.json');
    expect(fcmConfig()).toBeNull();
    expect(fcmConfigured()).toBe(false);
  });

  it('legacy env trio wins only when complete; private key newlines restored', () => {
    process.env.FCM_PROJECT_ID = 'demo-proj';
    process.env.FCM_CLIENT_EMAIL = 'sdk@demo-proj.iam.gserviceaccount.com';
    process.env.FCM_PRIVATE_KEY = 'line1\\nline2';
    expect(fcmConfig()).toEqual({
      mode: 'env',
      projectId: 'demo-proj',
      clientEmail: 'sdk@demo-proj.iam.gserviceaccount.com',
      privateKey: 'line1\nline2',
    });
    expect(fcmConfigured()).toBe(true);
  });

  it('incomplete env trio -> OFF', () => {
    process.env.FCM_PROJECT_ID = 'demo-proj';
    process.env.FCM_CLIENT_EMAIL = 'sdk@demo-proj.iam.gserviceaccount.com';
    expect(fcmConfig()).toBeNull();
    expect(fcmConfigured()).toBe(false);
  });

  it('ADC takes precedence over env trio', () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    process.env.FCM_PROJECT_ID = 'demo-proj';
    process.env.FCM_CLIENT_EMAIL = 'sdk@demo-proj.iam.gserviceaccount.com';
    process.env.FCM_PRIVATE_KEY = 'k';
    expect(fcmConfig()).toEqual({ mode: 'adc' });
  });
});

describe('sendToDeviceToken', () => {
  it('unconfigured -> not_configured, Admin SDK never initialized', async () => {
    const r = await sendToDeviceToken('tok', { title: 't', body: 'b' });
    expect(r).toEqual({ ok: false, error: 'not_configured' });
    expect(mocks.initializeApp).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('configured -> ok, payload has stringified data + android high-priority channel', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.send.mockResolvedValue('msg-id-1');
    const r = await sendToDeviceToken('tok-1', {
      title: 'Booking placed',
      body: 'Booking #abc placed',
      data: { booking_id: 'b-1', n: 42 },
    });
    expect(r).toEqual({ ok: true });
    expect(mocks.initializeApp).toHaveBeenCalledWith({});
    const msg = mocks.send.mock.calls[0][0];
    expect(msg.token).toBe('tok-1');
    expect(msg.notification).toEqual({ title: 'Booking placed', body: 'Booking #abc placed' });
    expect(msg.data).toEqual({ booking_id: 'b-1', n: '42' });
    expect(msg.android.priority).toBe('high');
    expect(msg.android.notification.channelId).toBe('apnashift_default');
  });

  it.each([
    ['messaging/registration-token-not-registered', 'dead', 'dead', true],
    ['messaging/invalid-registration-token', 'dead', 'dead', true],
    ['messaging/invalid-argument', 'dead', 'dead', true],
    ['messaging/quota-exceeded', 'quota_exceeded', 'quota', true],
    ['messaging/sender-id-mismatch', 'oauth_fail', 'oauth', true],
    ['messaging/internal-error', 'messaging/internal-error', null, null],
  ])('classifies %s', async (code, expectedError, flagKey, flagValue) => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.send.mockRejectedValue(Object.assign(new Error('fcm error'), { code }));
    const r = await sendToDeviceToken('tok', { title: 't', body: 'b' });
    expect(r.ok).toBe(false);
    expect(r.error).toBe(expectedError);
    if (flagKey) expect(r[flagKey]).toBe(flagValue);
  });

  it('send rejection never throws into the caller', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.send.mockRejectedValue(new Error('socket hang up'));
    await expect(sendToDeviceToken('tok', { title: 't', body: 'b' })).resolves.toBeDefined();
  });
});

describe('pushToOwner (multicast fan-out)', () => {
  const owner = ['user', 'u-1'];

  it('unconfigured -> skipped, device_tokens never queried', async () => {
    const r = await pushToOwner('user', 'u-1', { title: 't', body: 'b' });
    expect(r).toMatchObject({ skipped: true, sent: 0, failed: 0 });
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.sendEachForMulticast).not.toHaveBeenCalled();
  });

  it('no registered tokens -> skipped, no send', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.query.mockResolvedValue({ rows: [] });
    const r = await pushToOwner('user', 'u-1', { title: 't', body: 'b' });
    expect(r).toMatchObject({ skipped: true, sent: 0, failed: 0 });
    expect(mocks.sendEachForMulticast).not.toHaveBeenCalled();
  });

  it('happy path: counts sent, stringifies data, includes tokens in payload', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.query.mockResolvedValue({ rows: [{ token: 'tok-a' }, { token: 'tok-b' }] });
    mocks.sendEachForMulticast.mockResolvedValue({
      responses: [{ error: null }, { error: null }],
    });
    const r = await pushToOwner('user', 'u-1', {
      title: 'Driver assigned',
      body: 'Booking #abc confirmed',
      data: { booking_id: 'b-1', v: 7 },
    });
    expect(r).toMatchObject({ skipped: false, sent: 2, failed: 0 });
    const payload = mocks.sendEachForMulticast.mock.calls[0][0];
    expect(payload.tokens).toEqual(['tok-a', 'tok-b']);
    expect(payload.data).toEqual({ booking_id: 'b-1', v: '7' });
    expect(payload.notification).toEqual({ title: 'Driver assigned', body: 'Booking #abc confirmed' });
    expect(mocks.query.mock.calls.some((c) => String(c[0]).includes('DELETE'))).toBe(false);
  });

  it('dead token -> pruned from device_tokens; alive token counted sent', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.query.mockResolvedValue({ rows: [{ token: 'tok-dead' }, { token: 'tok-ok' }] });
    mocks.sendEachForMulticast.mockResolvedValue({
      responses: [
        { error: { code: 'messaging/registration-token-not-registered' } },
        { error: null },
      ],
    });
    const r = await pushToOwner('user', 'u-1', { title: 't', body: 'b' });
    expect(r).toMatchObject({ skipped: false, sent: 1, failed: 1 });
    const deletes = mocks.query.mock.calls.filter((c) => String(c[0]).includes('DELETE'));
    expect(deletes).toHaveLength(1);
    expect(deletes[0][1]).toEqual([...owner, 'tok-dead']);
  });

  it('multicast transport failure -> resolves { sent: 0, failed: n }, never throws', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.query.mockResolvedValue({ rows: [{ token: 'tok-a' }, { token: 'tok-b' }] });
    mocks.sendEachForMulticast.mockRejectedValue(new Error('network'));
    await expect(
      pushToOwner('user', 'u-1', { title: 't', body: 'b' }),
    ).resolves.toMatchObject({ skipped: false, sent: 0, failed: 2 });
  });

  it('quota failure on batch counts failures without pruning', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    mocks.query.mockResolvedValue({ rows: [{ token: 'tok-a' }] });
    mocks.sendEachForMulticast.mockResolvedValue({
      responses: [{ error: { code: 'messaging/quota-exceeded' } }],
    });
    const r = await pushToOwner('user', 'u-1', { title: 't', body: 'b' });
    expect(r).toMatchObject({ skipped: false, sent: 0, failed: 1 });
    expect(mocks.query.mock.calls.some((c) => String(c[0]).includes('DELETE'))).toBe(false);
  });
});
