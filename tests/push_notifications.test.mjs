import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

process.env.INTERNAL_SERVICE_SECRET = 'test-service-secret';
process.env.ADMIN_EMAILS = '';

function loadTsCompiler() {
  const candidates = [
    path.join(repoRoot, 'node_modules/typescript'),
    'D:/doctor_matters/node_modules/typescript',
  ];
  for (const candidate of candidates) {
    try {
      const ts = require(candidate);
      const major = Number(String(ts.version).split('.')[0]);
      if (major >= 5 && major < 7) return ts;
    } catch {}
  }
  throw new Error('A TypeScript 5.x/6.x compiler is required for transpileModule');
}

const ts = loadTsCompiler();
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('Network fetch is disabled in unit tests');
};
test.after(() => {
  globalThis.fetch = realFetch;
});

function loadTsModule(entryFile, mocks) {
  const cache = new Map();
  function load(absPath) {
    const key = path.resolve(absPath);
    if (cache.has(key)) return cache.get(key).exports;
    const source = fs.readFileSync(key, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: key,
    });
    const mod = { exports: {} };
    cache.set(key, mod);
    const localRequire = (spec) => {
      if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
      if (spec.startsWith('.')) {
        const base = path.resolve(path.dirname(key), spec);
        for (const cand of [base + '.ts', base, path.join(base, 'index.ts')]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile() && cand.endsWith('.ts')) {
            return load(cand);
          }
        }
      }
      return require(spec);
    };
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', outputText);
    fn(localRequire, mod, mod.exports, key, path.dirname(key));
    return mod.exports;
  }
  return load(entryFile);
}

function paramAtMarker(text, marker) {
  const pos = text.indexOf(marker);
  if (pos < 0) throw new Error('SQL marker not found: ' + marker);
  return text.slice(0, pos).split('?').length - 1;
}

function createInAppHarness() {
  const rows = new Map();
  const doctorsUids = new Set();
  const hasTokensUids = new Set();
  let seq = 0;

  const state = {
    pushCalls: [],
    removedTokens: [],
    receiptsCalls: [],
    sendImpl: null,
    receiptsImpl: null,
  };

  async function mockSql(strings, ...values) {
    const text = strings.join(' ? ').replace(/\s+/g, ' ').trim();

    if (text.startsWith('SELECT 1 FROM doctors WHERE uid = ')) {
      return doctorsUids.has(values[0]) ? [{ found: 1 }] : [];
    }

    if (text.startsWith('INSERT INTO notifications')) {
      const [uid, title, body, type, actionUrl, metadata] = values;
      for (const r of rows.values()) {
        if (r.uid === uid && r.metadata?.event_key === metadata?.event_key) return [];
      }
      const row = {
        notification_id: 'notif-' + (++seq),
        uid,
        title,
        body,
        type,
        is_read: false,
        action_url: actionUrl,
        metadata: structuredClone(metadata),
        created_at: new Date().toISOString(),
        read_at: null,
      };
      rows.set(row.notification_id, row);
      return [structuredClone(row)];
    }

    if (text.startsWith('SELECT * FROM notifications') && text.includes('metadata ->>')) {
      const [uid, eventKey] = values;
      for (const r of rows.values()) {
        if (r.uid === uid && r.metadata?.event_key === eventKey) return [structuredClone(r)];
      }
      return [];
    }

    if (text.startsWith('UPDATE notifications') && text.includes('RETURNING *')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.indexOf('push_claim_token') + 1];
      const nowIso = values[values.indexOf('push_dispatched_at') + 1];
      const channelId = values[paramAtMarker(text, "'push_channel', ")];
      const r = rows.get(notificationId);
      if (!r) return [];
      const meta = r.metadata || {};
      if (meta.push_delivered_at) return [];
      if (Number(meta.push_attempts || 0) >= 5) return [];
      if (meta.push_dispatched_at) {
        const elapsed = Date.now() - new Date(meta.push_dispatched_at).getTime();
        if (elapsed < 5 * 60 * 1000) return [];
      }
      meta.push_dispatched_at = nowIso;
      meta.push_claim_token = claimToken;
      meta.push_attempts = String(Number(meta.push_attempts || 0) + 1);
      if (channelId !== null && channelId !== undefined) meta.push_channel = channelId;
      r.metadata = meta;
      return [structuredClone(r)];
    }

    if (text.startsWith('UPDATE notifications') && values.includes('push_tickets')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.length - 1];
      const deliveredIso = values[values.indexOf('push_delivered_at') + 1];
      const ticketsJson = values[values.indexOf('push_tickets') + 1];
      const r = rows.get(notificationId);
      if (r && r.metadata?.push_claim_token === claimToken) {
        const meta = { ...r.metadata };
        delete meta.push_claim_token;
        delete meta.push_last_error;
        meta.push_delivered_at = deliveredIso;
        meta.push_tickets = JSON.parse(ticketsJson);
        r.metadata = meta;
      }
      return [];
    }

    if (text.startsWith('UPDATE notifications') && values.includes('push_last_error')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.length - 1];
      const errorSummary = values[values.indexOf('push_last_error') + 1];
      const r = rows.get(notificationId);
      if (r && r.metadata?.push_claim_token === claimToken) {
        const meta = { ...r.metadata };
        delete meta.push_claim_token;
        meta.push_last_error = errorSummary;
        r.metadata = meta;
      }
      return [];
    }

    if (text.startsWith('UPDATE notifications') && values.includes('push_claim_token')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.length - 1];
      const r = rows.get(notificationId);
      if (r && r.metadata?.push_claim_token === claimToken) {
        const meta = { ...r.metadata };
        delete meta.push_claim_token;
        r.metadata = meta;
      }
      return [];
    }

    if (text.startsWith('SELECT *') && text.includes('push_tickets')) {
      const uid = values[0];
      return [...rows.values()]
        .filter((r) => r.uid === uid && Array.isArray(r.metadata?.push_tickets))
        .slice(0, 2)
        .map((r) => structuredClone(r));
    }

    if (text.startsWith('SELECT *') && text.includes('push_delivered_at')) {
      const uid = values[0];
      return [...rows.values()]
        .filter((r) => r.uid === uid && r.metadata?.event_key && !r.metadata?.push_delivered_at)
        .map((r) => structuredClone(r));
    }

    throw new Error('Unexpected SQL in inApp test: ' + text);
  }

  const pushMock = {
    __esModule: true,
    hasPushTokens: async (uid) => hasTokensUids.has(uid),
    sendPushToUid: async (uid, msg) => {
      state.pushCalls.push({ uid, msg });
      if (state.sendImpl) return state.sendImpl(uid, msg);
      return [{ id: 'ticket-' + state.pushCalls.length, status: 'ok', token: 'ExponentPushToken[tok-' + state.pushCalls.length + ']' }];
    },
    getPushReceipts: async (ids) => {
      state.receiptsCalls.push(ids);
      if (state.receiptsImpl) return state.receiptsImpl(ids);
      return { data: {} };
    },
    removeInvalidTokens: async (tokens) => {
      state.removedTokens.push(tokens);
    },
  };

  const mod = loadTsModule(path.join(repoRoot, 'lib/shared/notifications/inApp.ts'), {
    '@/lib/db': { __esModule: true, default: mockSql },
    './push': pushMock,
  });

  return {
    ...mod,
    rows,
    doctorsUids,
    hasTokensUids,
    state,
    stored: (id) => rows.get(id),
  };
}

function createSendRouteHarness() {
  const state = {
    events: [],
    paymentTemplateArgs: [],
    failNotifyOnce: false,
    emailOk: true,
    latestAid: 'AID-LATEST',
    prescriptionRowId: null,
    patient: { pid: 'P1', user_uid: 'user-pat', name: 'Asha', email: 'asha@example.com', profile_image_url: null },
    doctor: { did: 'D1', user_uid: 'user-doc', name: 'Ravi', email: 'ravi@example.com', profile_image_url: null, bank_account_number: '123456789012' },
    appointmentRow: { aid: 'AID-200', did: 'D1', pid: 'P1', patient_uid: 'user-pat', patient_name: 'Asha', doctor_name: 'Ravi', scheduled_date: '2026-12-30', scheduled_time: '10:00:00', patient_image: null, doctor_image: null },
  };

  async function routeSql(strings, ...values) {
    const text = strings.join(' ? ').replace(/\s+/g, ' ').trim();
    if (text.includes('FROM patients p') && text.includes('JOIN users u')) {
      return state.patient ? [state.patient] : [];
    }
    if (text.includes('FROM doctors d') && text.includes('JOIN users u')) {
      return state.doctor ? [state.doctor] : [];
    }
    if (text.includes('SELECT aid FROM appointments')) {
      return state.latestAid ? [{ aid: state.latestAid }] : [];
    }
    if (text.includes('FROM prescriptions')) {
      return state.prescriptionRowId ? [{ prescription_id: state.prescriptionRowId }] : [];
    }
    if (text.includes('FROM appointments a')) {
      return state.appointmentRow ? [state.appointmentRow] : [];
    }
    if (text.includes('SELECT d.uid AS doctor_uid')) {
      return [{ doctor_uid: 'user-doc' }];
    }
    throw new Error('Unexpected SQL in route test: ' + text);
  }

  const realInApp = loadTsModule(path.join(repoRoot, 'lib/shared/notifications/inApp.ts'), {
    '@/lib/db': { __esModule: true, default: async () => [] },
    './push': {
      __esModule: true,
      getPushReceipts: async () => ({ data: {} }),
      hasPushTokens: async () => false,
      removeInvalidTokens: async () => {},
      sendPushToUid: async () => [],
    },
  });

  const mod = loadTsModule(path.join(repoRoot, 'app/api/notifications/send/route.ts'), {
    'next/server': {
      __esModule: true,
      NextRequest: class NextRequest {},
      NextResponse: {
        json: (body, init) => ({
          body,
          status: init?.status ?? 200,
          json: async () => body,
        }),
      },
    },
    '@/lib/shared/notifications/email': {
      __esModule: true,
      sendEmail: async (opts) => {
        state.events.push({ kind: 'email', to: opts.to, subject: opts.subject });
        return { success: state.emailOk, messageId: 'mock-msg' };
      },
    },
    '@/lib/shared/notifications/templates': {
      __esModule: true,
      generateAppointmentCreatedEmail: () => '<html>appt</html>',
      generatePrescriptionCreatedEmail: () => '<html>rx</html>',
      generatePaymentReceiptEmail: (args) => { state.paymentTemplateArgs.push(args); return '<html>pay</html>'; },
    },
    '@/lib/formatDate': { __esModule: true, formatDate: () => '2026-12-29' },
    '@/lib/db': { __esModule: true, default: routeSql },
    '@/lib/authz': {
      __esModule: true,
      requireSessionUser: async () => ({ ok: false, response: { status: 401 } }),
      maskAccountNumber: () => '********9012',
    },
    '@/lib/shared/notifications/inApp': {
      __esModule: true,
      PATIENT_PUSH_CHANNEL: realInApp.PATIENT_PUSH_CHANNEL,
      DOCTOR_PUSH_CHANNEL: realInApp.DOCTOR_PUSH_CHANNEL,
      NOTIFICATION_URLS: realInApp.NOTIFICATION_URLS,
      notifyOnce: async (input) => {
        state.events.push({ kind: 'notifyOnce', input });
        if (state.failNotifyOnce) throw new Error('simulated notifyOnce failure');
        return { notification: { notification_id: 'mock-notif' }, created: true };
      },
    },
  });

  function post(payload, secret = 'test-service-secret') {
    return mod.POST({
      headers: { get: (k) => (k.toLowerCase() === 'x-service-secret' ? secret : null) },
      json: async () => payload,
    });
  }

  function resetEvents() {
    state.events = [];
    state.paymentTemplateArgs = [];
    state.failNotifyOnce = false;
    state.emailOk = true;
  }

  return { mod, state, post, resetEvents };
}

function assertPushBeforeEmail(events, expectedCount) {
  const pushIndices = events.map((e, i) => (e.kind === 'notifyOnce' ? i : -1)).filter((i) => i >= 0);
  const emailIndices = events.map((e, i) => (e.kind === 'email' ? i : -1)).filter((i) => i >= 0);
  assert.equal(pushIndices.length, expectedCount, 'expected push count');
  assert.ok(emailIndices.length > 0, 'expected emails to be sent');
  assert.ok(Math.max(...pushIndices) < Math.min(...emailIndices), 'all push notifyOnce calls must complete before first sendEmail');
}

test('patient notificationRoute maps call, chat, payments, and dashboard links to real mobile routes', () => {
  const mod = loadTsModule(path.join(repoRoot, 'mobile/src/lib/notificationRoute.ts'), {});
  const href = mod.toMobileNotificationHref;

  assert.equal(href('/dashboard/video-call/AID-123', { type: 'appointment', url: '/dashboard/video-call/AID-123', aid: 'AID-123', event: 'ringing' }), '/(dashboard)/video-call/AID-123');
  assert.equal(href(null, { type: 'video_call', aid: 'AID-77' }), '/(dashboard)/video-call/AID-77');
  assert.equal(href(null, { type: 'appointment', event: 'active', appointment_id: 'AID-78' }), '/(dashboard)/video-call/AID-78');
  assert.equal(href('/video-call/AID-9', null), '/(dashboard)/video-call/AID-9');
  assert.equal(href(null, { event: 'ringing' }), '/(dashboard)/appointments');

  assert.equal(href(null, { kind: 'chat', aid: 'AID-5' }), '/(dashboard)/chat/AID-5');
  assert.equal(href(null, { type: 'chat', appointment_id: 'AID-6' }), '/(dashboard)/chat/AID-6');
  assert.equal(href('/dashboard/chat/AID%204', { type: 'appointment' }), '/(dashboard)/chat/AID%204');
  assert.equal(href(null, { kind: 'mode_change_request', aid: 'AID-9' }), '/(dashboard)/chat/AID-9');
  assert.equal(href(null, { kind: 'chat' }), '/(dashboard)/notifications');

  assert.equal(href(null, { type: 'prescription' }), '/(dashboard)/prescriptions');
  assert.equal(href(null, { type: 'medication' }), '/(dashboard)/medications');
  assert.equal(href(null, { type: 'dose' }), '/(dashboard)/medications');
  assert.equal(href(null, { type: 'payment' }), '/(dashboard)/transactions');
  assert.equal(href('/dashboard/finance', { type: 'general' }), '/(dashboard)/transactions');
  assert.equal(href('/dashboard/transactions', { type: 'general' }), '/(dashboard)/transactions');

  assert.equal(href('/dashboard/appointments', { type: 'appointment' }), '/(dashboard)/appointments');
  assert.equal(href(null, { type: 'appointment' }), '/(dashboard)/appointments');
  assert.equal(href('/dashboard/notifications', { type: 'appointment', aid: 'AID-1' }), '/(dashboard)/appointments');
  assert.equal(href('/dashboard/notifications', { type: 'general' }), '/(dashboard)/notifications');
  assert.equal(href('/dashboard/find-doctors', { type: 'general' }), '/(dashboard)/find-doctors');
  assert.equal(href('/dashboard/rate-doctor', { type: 'general' }), '/(dashboard)/rate-doctor');
  assert.equal(href('/dashboard/unknown-screen', { type: 'general' }), '/(dashboard)');
  assert.equal(href('/dashboard/unknown-screen', { type: 'appointment' }), '/(dashboard)/appointments');
  assert.equal(href(null, null), '/(dashboard)');
});

test('patient doseNotifications ignores null cold-start/tap responses and rejected cold-start lookup', async () => {
  function runWithNotifications(Notifications) {
    const navigateCalls = [];
    const mod = loadTsModule(path.join(repoRoot, 'mobile/src/lib/doseNotifications.ts'), {
      'react-native': { Platform: { OS: 'android' } },
      './notificationChannels': { ensurePushChannel: async () => {}, isExpoGo: false },
      'expo-notifications': Notifications,
    });
    const unsubscribe = mod.subscribeToDoseNotificationTaps((url, data) => navigateCalls.push({ url, data }));
    return { navigateCalls, unsubscribe };
  }

  const removed = [];
  let liveListener = null;
  {
    const { navigateCalls, unsubscribe } = runWithNotifications({
      getLastNotificationResponseAsync: async () => null,
      clearLastNotificationResponseAsync: async () => { throw new Error('should not be called on null response'); },
      addNotificationResponseReceivedListener: (cb) => {
        liveListener = cb;
        return { remove: () => removed.push('one') };
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(navigateCalls.length, 0);
    liveListener(null);
    liveListener(undefined);
    assert.equal(navigateCalls.length, 0);
    unsubscribe();
    assert.deepEqual(removed, ['one']);
  }

  {
    const { navigateCalls } = runWithNotifications({
      getLastNotificationResponseAsync: async () => ({
        notification: { request: { content: { data: { url: '/medications', kind: 'dose' } } } },
      }),
      clearLastNotificationResponseAsync: async () => { throw new Error('simulated clear failure'); },
      addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(navigateCalls, [{ url: '/medications', data: { url: '/medications', kind: 'dose' } }]);
  }

  {
    const { navigateCalls } = runWithNotifications({
      getLastNotificationResponseAsync: async () => { throw new Error('native module unavailable'); },
      addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(navigateCalls.length, 0);
  }
});

test('inApp resolves default push channel by recipient role and honors explicit channel', async () => {
  const h = createInAppHarness();
  h.doctorsUids.add('doc-user-1');
  h.hasTokensUids.add('doc-user-1').add('pat-user-1');

  await h.notifyOnce({ uid: 'doc-user-1', title: 'T', body: 'B', type: 'general', eventKey: 'e-doc' });
  await h.notifyOnce({ uid: 'pat-user-1', title: 'T', body: 'B', type: 'general', eventKey: 'e-pat' });
  await h.notifyOnce({ uid: 'doc-user-1', title: 'T', body: 'B', type: 'general', eventKey: 'e-doc-explicit', pushChannelId: h.PATIENT_PUSH_CHANNEL });

  assert.equal(h.state.pushCalls[0].msg.channelId, 'doctor-updates-v2');
  assert.equal(h.state.pushCalls[1].msg.channelId, 'patient-updates-v2');
  assert.equal(h.state.pushCalls[2].msg.channelId, 'patient-updates-v2');
});

test('inApp non-call notifications with aid never fall back to video-call URLs', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  const cases = [
    ['appointment', '/dashboard/appointments'],
    ['prescription', '/dashboard/prescriptions'],
    ['reminder', '/dashboard/medications'],
    ['general', '/dashboard/notifications'],
    ['payment', '/dashboard/notifications'],
  ];
  for (const [type, expectedUrl] of cases) {
    await h.notifyOnce({ uid: 'u1', title: 'T', body: 'B', type, eventKey: 'noncall-' + type, metadata: { aid: 'AID-123' } });
    const call = h.state.pushCalls[h.state.pushCalls.length - 1];
    assert.equal(call.msg.data.url, expectedUrl, type + ' url');
    assert.equal(call.msg.data.type, type);
    assert.equal(call.msg.data.aid, 'AID-123');
    assert.ok(!call.msg.data.url.includes('video-call'));
  }

  await h.notifyOnce({
    uid: 'u1', title: 'Chat', body: 'Hi', type: 'general',
    actionUrl: '/dashboard/chat/AID-123', eventKey: 'noncall-explicit',
    metadata: { aid: 'AID-123', kind: 'chat' },
  });
  const explicitCall = h.state.pushCalls[h.state.pushCalls.length - 1];
  assert.equal(explicitCall.msg.data.url, '/dashboard/chat/AID-123');
  assert.equal(explicitCall.msg.data.kind, 'chat');
});

test('inApp call signals carry video_call payload and video-call deep link on calls channel', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  await h.notifyOnce({
    uid: 'u1', title: 'Incoming call', body: 'Dr calling', type: 'appointment',
    eventKey: 'call-1', pushChannelId: 'calls',
    metadata: { aid: 'AID-9', kind: 'video_call', event: 'ringing' },
  });
  const call = h.state.pushCalls[0];
  assert.equal(call.msg.channelId, 'calls');
  assert.equal(call.msg.data.url, '/dashboard/video-call/AID-9');
  assert.equal(call.msg.data.type, 'video_call');
  assert.equal(call.msg.data.kind, 'video_call');
  assert.equal(call.msg.data.event, 'ringing');
  assert.equal(call.msg.data.aid, 'AID-9');
});

test('inApp success bookkeeping sets delivery & tickets, dedupes event_key pushes', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  const first = await h.notifyOnce({ uid: 'u1', title: 'Booked', body: 'Confirmed', type: 'appointment', eventKey: 'appt-1', pushChannelId: h.PATIENT_PUSH_CHANNEL });
  assert.equal(first.created, true);
  const meta = h.stored(first.notification.notification_id).metadata;
  assert.ok(meta.push_delivered_at);
  assert.equal(meta.push_claim_token, undefined);
  assert.equal(meta.push_last_error, undefined);
  assert.equal(meta.push_channel, 'patient-updates-v2');
  assert.deepEqual(meta.push_tickets, [{ id: 'ticket-1', token: 'ExponentPushToken[tok-1]' }]);

  const second = await h.notifyOnce({ uid: 'u1', title: 'Booked', body: 'Confirmed', type: 'appointment', eventKey: 'appt-1', pushChannelId: h.PATIENT_PUSH_CHANNEL });
  assert.equal(second.created, false);
  assert.equal(second.notification.notification_id, first.notification.notification_id);
  assert.equal(h.state.pushCalls.length, 1);
});

test('inApp failure stores push_last_error, clears claim, leaves undelivered, and masks tokens', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  h.state.sendImpl = async () => [{ status: 'error', message: 'Device not registered', details: { error: 'DeviceNotRegistered' } }];
  const failedTicketRow = await h.notifyOnce({ uid: 'u1', title: 'T', body: 'B', type: 'general', eventKey: 'fail-ticket' });
  const m1 = h.stored(failedTicketRow.notification.notification_id).metadata;
  assert.ok(m1.push_last_error.includes('DeviceNotRegistered'));
  assert.equal(m1.push_claim_token, undefined);
  assert.equal(m1.push_delivered_at, undefined);
  assert.equal(m1.push_attempts, '1');

  h.state.sendImpl = async () => { throw new Error('Invalid ExponentPushToken[SuperSecretToken123] rejected'); };
  const threwRow = {
    notification_id: 'manual-1', uid: 'u1', title: 'T', body: 'B', type: 'general',
    is_read: false, action_url: null, metadata: { event_key: 'manual-evt' }, created_at: new Date().toISOString(), read_at: null,
  };
  h.rows.set('manual-1', threwRow);
  await assert.rejects(() => h.dispatchNotificationPush(threwRow), /SuperSecretToken123/);
  const m2 = h.stored('manual-1').metadata;
  assert.ok(m2.push_last_error.includes('push-token'));
  assert.ok(!m2.push_last_error.includes('SuperSecretToken123'));
  assert.equal(m2.push_claim_token, undefined);
  assert.equal(m2.push_delivered_at, undefined);
});

test('inApp skips claim when recipient has no registered push tokens', async () => {
  const h = createInAppHarness();
  const created = await h.notifyOnce({ uid: 'u-no-tokens', title: 'T', body: 'B', type: 'general', eventKey: 'no-tokens' });
  assert.equal(created.created, true);
  assert.equal(h.state.pushCalls.length, 0);
  const meta = h.stored(created.notification.notification_id).metadata;
  assert.equal(meta.push_attempts, undefined);
  assert.equal(meta.push_dispatched_at, undefined);
  assert.equal(meta.push_delivered_at, undefined);
});

test('inApp flushPendingPushes prunes only DeviceNotRegistered receipt tokens', async () => {
  const h = createInAppHarness();
  h.rows.set('seed-1', {
    notification_id: 'seed-1', uid: 'u1', title: 'Old', body: 'B', type: 'general', is_read: true,
    action_url: null,
    metadata: {
      event_key: 'old-evt',
      push_delivered_at: new Date().toISOString(),
      push_tickets: [
        { id: 't-dead-1', token: 'ExponentPushToken[dead1]' },
        { id: 't-dead-2', token: 'ExponentPushToken[dead1]' },
        { id: 't-dead-3', token: 'ExponentPushToken[dead2]' },
        { id: 't-alive', token: 'ExponentPushToken[alive]' },
        { id: 't-rate', token: 'ExponentPushToken[rate]' },
      ],
    },
    created_at: new Date().toISOString(), read_at: null,
  });
  h.state.receiptsImpl = async () => ({
    data: {
      't-dead-1': { status: 'error', details: { error: 'DeviceNotRegistered' } },
      't-dead-2': { status: 'error', details: { error: 'DeviceNotRegistered' } },
      't-dead-3': { status: 'error', details: { error: 'DeviceNotRegistered' } },
      't-alive': { status: 'ok' },
      't-rate': { status: 'error', details: { error: 'MessageRateExceeded' } },
    },
  });

  await h.flushPendingPushes('u1');
  assert.equal(h.state.removedTokens.length, 1);
  assert.deepEqual([...h.state.removedTokens[0]].sort(), ['ExponentPushToken[dead1]', 'ExponentPushToken[dead2]']);
  assert.deepEqual(h.state.pushCalls, []);
});

test('notifications/send exports long-enough maxDuration and rejects invalid service secret', async () => {
  const { mod, post, resetEvents } = createSendRouteHarness();
  resetEvents();
  assert.equal(mod.maxDuration, 30);
  assert.equal(mod.dynamic, 'force-dynamic');
  const bad = await post({ type: 'appointment_created', data: {} }, 'wrong-secret');
  assert.equal(bad.status, 401);
  assert.equal(bad.body.success, false);
});

test('notifications/send appointment_created notifies patient and doctor before emails with correct channels', async () => {
  const { state, post, resetEvents } = createSendRouteHarness();
  resetEvents();

  const res = await post({
    type: 'appointment_created',
    data: { patientId: 'P1', doctorId: 'D1', appointmentId: 'AID-200', appointmentDate: '2026-12-30', appointmentTime: '10:00', mode: 'online', chiefComplaint: 'Fever' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assertPushBeforeEmail(state.events, 2);

  const pushCalls = state.events.filter((e) => e.kind === 'notifyOnce').map((e) => e.input);
  assert.equal(pushCalls[0].uid, 'user-pat');
  assert.equal(pushCalls[0].type, 'appointment');
  assert.equal(pushCalls[0].pushChannelId, 'patient-updates-v2');
  assert.equal(pushCalls[0].actionUrl, '/dashboard/appointments');
  assert.equal(pushCalls[0].eventKey, 'appointment:AID-200:booked');
  assert.equal(pushCalls[0].metadata.aid, 'AID-200');
  assert.equal(pushCalls[0].metadata.appointment_id, 'AID-200');

  assert.equal(pushCalls[1].uid, 'user-doc');
  assert.equal(pushCalls[1].pushChannelId, 'doctor-updates-v2');
  assert.equal(pushCalls[1].eventKey, 'appointment:AID-200:booked');

  const emails = state.events.filter((e) => e.kind === 'email');
  assert.ok(emails.some((e) => e.to === 'asha@example.com'));
  assert.ok(emails.some((e) => e.to === 'ravi@example.com'));

  resetEvents();
  const resLatest = await post({
    type: 'appointment_created',
    data: { patientId: 'P1', doctorId: 'D1', appointmentDate: '2026-12-31', appointmentTime: '11:00', mode: 'in_person' },
  });
  assert.equal(resLatest.body.success, true);
  const firstPush = state.events.find((e) => e.kind === 'notifyOnce').input;
  assert.equal(firstPush.eventKey, 'appointment:AID-LATEST:booked');
  assert.equal(firstPush.metadata.aid, 'AID-LATEST');
});

test('notifications/send appointment_created reports success:false when push notification step throws', async () => {
  const { state, post, resetEvents } = createSendRouteHarness();
  resetEvents();
  state.failNotifyOnce = true;
  const res = await post({
    type: 'appointment_created',
    data: { patientId: 'P1', doctorId: 'D1', appointmentId: 'AID-200', appointmentDate: '2026-12-30', appointmentTime: '10:00' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, 'Some notifications failed');
  assert.ok(state.events.some((e) => e.kind === 'email'));
});

test('notifications/send prescription_created honors prescriptionId, channels patient push, and runs push before email', async () => {
  const { state, post, resetEvents } = createSendRouteHarness();
  resetEvents();
  state.prescriptionRowId = 'RX-99';

  const res = await post({
    type: 'prescription_created',
    data: { patientId: 'P1', doctorId: 'D1', prescriptionId: 'RX-99', diagnosis: 'Viral fever', medicines: [{ name: 'Paracetamol' }], instructions: 'After food' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assertPushBeforeEmail(state.events, 1);

  const push = state.events.find((e) => e.kind === 'notifyOnce').input;
  assert.equal(push.uid, 'user-pat');
  assert.equal(push.type, 'prescription');
  assert.equal(push.pushChannelId, 'patient-updates-v2');
  assert.equal(push.actionUrl, '/dashboard/prescriptions');
  assert.equal(push.eventKey, 'prescription:RX-99:sent');
  assert.equal(push.metadata.prescription_id, 'RX-99');

  const emails = state.events.filter((e) => e.kind === 'email');
  assert.equal(emails[0].subject, 'New Prescription from Ravi - AuraSutra');

  resetEvents();
  state.failNotifyOnce = true;
  const failRes = await post({
    type: 'prescription_created',
    data: { patientId: 'P1', doctorId: 'D1', prescriptionId: 'RX-99', diagnosis: 'Viral fever' },
  });
  assert.equal(failRes.body.success, false);
});

test('notifications/send payment_completed coerces amount, channels patient push, and reports push failures', async () => {
  const { state, post, resetEvents } = createSendRouteHarness();
  resetEvents();

  const res = await post({
    type: 'payment_completed',
    data: { patientId: 'P1', doctorId: 'D1', transactionId: 'pay_123', amount: '750.5', paymentMethod: 'upi', platformFee: '25' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assertPushBeforeEmail(state.events, 1);

  const push = state.events.find((e) => e.kind === 'notifyOnce').input;
  assert.equal(push.uid, 'user-pat');
  assert.equal(push.type, 'payment');
  assert.equal(push.pushChannelId, 'patient-updates-v2');
  assert.equal(push.eventKey, 'payment:pay_123:paid');
  assert.equal(push.body, 'INR 750.50 paid for your consultation with Dr. Ravi.');
  assert.equal(state.paymentTemplateArgs[0].amount, 750.5);
  assert.equal(typeof state.paymentTemplateArgs[0].amount, 'number');

  resetEvents();
  state.failNotifyOnce = true;
  const failRes = await post({
    type: 'payment_completed',
    data: { patientId: 'P1', doctorId: 'D1', transactionId: 'pay_124', amount: 500 },
  });
  assert.equal(failRes.body.success, false);
});

test('notifications/send appointment_status uses patient and doctor push channels respectively', async () => {
  const { state, post, resetEvents } = createSendRouteHarness();
  resetEvents();

  const res = await post({
    type: 'appointment_status',
    data: { appointmentId: 'AID-200', status: 'confirmed', doctorId: 'D1' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const pushCalls = state.events.filter((e) => e.kind === 'notifyOnce').map((e) => e.input);
  assert.equal(pushCalls.length, 2);
  assert.equal(pushCalls[0].pushChannelId, 'patient-updates-v2');
  assert.equal(pushCalls[0].uid, 'user-pat');
  assert.equal(pushCalls[1].pushChannelId, 'doctor-updates-v2');
  assert.equal(pushCalls[1].uid, 'user-doc');
});
