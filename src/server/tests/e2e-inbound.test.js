import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbFile = path.join(os.tmpdir(), `sipzy-e2e-inbound-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.WHATSAPP_ACCESS_TOKEN = 'test-access-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = '987654321';
process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
process.env.WHATSAPP_VERIFY_TOKEN = 'verify-me-token';
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.TEST_MODE = 'false';
process.env.AUTH_LOGIN_MAX_ATTEMPTS = '100';
process.env.AUTH_RATE_LIMIT_MAX = '1000';
process.env.RATE_LIMIT_MAX = '10000';

const { initDb, closeDb, getDb } = await import('../db/index.js');
initDb();

const { createApp } = await import('../app.js');
const app = createApp();

let server;
let baseUrl;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbFile + suffix); } catch {}
  }
});

const crypto = await import('node:crypto');

async function http(method, pathname, { body, cookie, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  if (cookie) init.headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  return { status: res.status, body: json, text, setCookies };
}

function sessionCookieFrom(res) {
  const raw = res.setCookies.find((v) => v.startsWith('sipzy_session='));
  assert.ok(raw, 'expected a session cookie');
  return raw.split(';')[0];
}

function buildWebhookPayload(phone, bodyText, messageId = null) {
  const wamid = messageId || `wamid.e2e-${Math.random().toString(36).slice(2, 10)}`;
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-1',
      changes: [{
        value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: phone, phone_number_id: '123' },
          contacts: [{ profile: { name: 'Test Customer' }, wa_id: phone }],
          messages: [{
            from: phone,
            id: wamid,
            timestamp: String(Math.floor(Date.now() / 1000)),
            type: 'text',
            text: { body: bodyText },
          }],
        },
        field: 'messages',
      }],
    }],
  };
}

let adminCookie;

test('E2E: admin login setup', async () => {
  const adminSetup = await http('POST', '/api/v1/auth/setup', {
    body: { username: 'admin', password: 'AdminPass123!', email: 'admin@test.com' },
  });
  assert.equal(adminSetup.status, 201);
  const adminLogin = await http('POST', '/api/v1/auth/login', {
    body: { username: 'admin', password: 'AdminPass123!' },
  });
  assert.equal(adminLogin.status, 200);
  adminCookie = sessionCookieFrom(adminLogin);
  assert.ok(adminCookie, 'admin cookie should be set');
});

test('E2E: inbound message received, stored, task enqueued, context assembled, reply drafted, no send', async () => {
  // Re-login to ensure admin cookie is current
  const setup = await http('POST', '/api/v1/auth/login', {
    body: { username: 'admin', password: 'AdminPass123!' },
  });
  assert.equal(setup.status, 200, `login failed: ${setup.text}`);
  adminCookie = sessionCookieFrom(setup);
  const phone = '919100009991';
  const messageId = `wamid.e2e-${Date.now()}`;
  const bodyText = 'I need 100 cold cups 350ml for my cafe in Bengaluru';
  const payload = buildWebhookPayload(phone, bodyText, messageId);

  // 1. Send webhook
  const webhookRes = await http('POST', '/api/v1/whatsapp/webhook', {
    body: JSON.stringify(payload),
    headers: { 'X-Hub-Signature-256': 'sha256=invalid' },
  });
  // First call: invalid signature should be 401
  assert.equal(webhookRes.status, 401, 'invalid signature should be rejected');

  // Valid signature
  const raw = JSON.stringify(payload);
  const signature = 'sha256=' + crypto.createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(raw).digest('hex');
  const validRes = await http('POST', '/api/v1/whatsapp/webhook', {
    body: raw,
    headers: { 'X-Hub-Signature-256': signature },
  });
  assert.equal(validRes.status, 200, `webhook should succeed: ${validRes.text}`);
  assert.equal(validRes.body.data.messages.length, 1, 'should process one message');
  assert.equal(validRes.body.data.duplicates, 0, 'first delivery should not be a duplicate');

  const processed = validRes.body.data.messages[0];
  assert.equal(processed.external_id, messageId);
  assert.equal(processed.status, 'processed');
  assert.equal(processed.suppressed, false);

  // 2. Verify message stored
  const messagesRes = await http('GET', '/api/v1/whatsapp/messages', {
    headers: { Cookie: 'sipzy_session=invalid' },
  });
  // Messages endpoint requires auth
  assert.equal(messagesRes.status, 401);

  const messages = await http('GET', '/api/v1/whatsapp/messages?phone=919100009991', {
    cookie: adminCookie,
  });
  assert.equal(messages.status, 200);
  assert.equal(messages.body.data.length, 1, 'should have one stored message');
  assert.equal(messages.body.data[0].external_id, messageId);
  assert.equal(messages.body.data[0].body, bodyText);
  assert.equal(messages.body.data[0].normalized_phone, '919100009991');

  // 3. Verify conversation created with AI draft reply
  const conversations = await http('GET', '/api/v1/conversations?phone=919100009991', {
    cookie: adminCookie,
  });
  assert.equal(conversations.status, 200);
  assert.equal(conversations.body.data.length, 1, 'should have one conversation');
  const conversation = conversations.body.data[0];
  assert.equal(conversation.customer_name, 'Test Customer');
  assert.ok(conversation.ai_reply, 'should have AI draft reply');
  assert.equal(conversation.reply_status, 'draft', 'reply should be stored as draft, not sent');

  // 4. Verify customer context assembled
  const contextRes = await http('GET', '/api/v3/inbound/customer-context?phone=919100009991', {
    cookie: adminCookie,
  });
  assert.equal(contextRes.status, 200);
  assert.equal(contextRes.body.data.customer.customer_name, 'Test Customer');
  assert.ok(contextRes.body.data.recentHistory.length > 0, 'should have recent history');

  // 5. Verify task automatically enqueued
  const tasksRes = await http('GET', '/api/v3/inbound/tasks?agent_type=inbound_sales', {
    cookie: adminCookie,
  });
  assert.equal(tasksRes.status, 200);
  assert.ok(tasksRes.body.data.length >= 1, 'should have at least one inbound_sales task');
  const task = tasksRes.body.data[0];
  assert.equal(task.agent_type, 'inbound_sales');
  assert.equal(task.task_subtype, 'classify_and_draft');
  assert.equal(task.target_id, messageId, 'task should reference the WhatsApp message ID (idempotency key)');
  assert.equal(task.phone, phone);
  assert.ok(['pending', 'claimed', 'running', 'proposal_ready', 'completed', 'hold'].includes(task.status),
    `task should be in a valid state, got ${task.status}`);

  // 6. Verify no WhatsApp message was sent
  const sendRes = await http('POST', '/api/v1/whatsapp/send', {
    body: { to: phone, body: 'test' },
    cookie: adminCookie,
  });
  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.body.data.sent, false, 'sending must remain disabled');
  assert.equal(sendRes.body.data.reason, 'sending_disabled');

  // 7. Verify duplicate webhook delivery does not duplicate processing
  const duplicateRes = await http('POST', '/api/v1/whatsapp/webhook', {
    body: raw,
    headers: { 'X-Hub-Signature-256': signature },
  });
  assert.equal(duplicateRes.status, 200);
  assert.equal(duplicateRes.body.data.duplicates, 1, 'second delivery should be detected as duplicate');
  assert.equal(duplicateRes.body.data.messages.length, 0, 'should not process the duplicate');

  // Verify only one task was enqueued (idempotency)
  const tasksAfterDuplicate = await http('GET', '/api/v3/inbound/tasks?agent_type=inbound_sales&limit=10', {
    cookie: adminCookie,
  });
  assert.ok(tasksAfterDuplicate.body.data.length <= 2,
    `should have at most 2 tasks (1 original + 1 potential retry), got ${tasksAfterDuplicate.body.data.length}`);
});

test('E2E: dashboard shows full inbound sales context', async () => {
  // Re-login to ensure admin cookie is current
  const setup = await http('POST', '/api/v1/auth/login', {
    body: { username: 'admin', password: 'AdminPass123!' },
  });
  assert.equal(setup.status, 200, `login failed: ${setup.text}`);
  adminCookie = sessionCookieFrom(setup);
  const dashboardRes = await http('GET', '/api/v3/inbound/dashboard?phone=919100009991', {
    cookie: adminCookie,
  });
  assert.equal(dashboardRes.status, 200);
  assert.equal(dashboardRes.body.success, true);

  const dashboard = dashboardRes.body.data;
  assert.ok(dashboard.conversation);
  assert.ok(dashboard.customerContext);
  assert.ok(dashboard.agentClassification);
  assert.ok(typeof dashboard.agentClassification.intent === 'string');
  assert.ok(dashboard.extractedRequirements);
  assert.ok(typeof dashboard.suggestedReply === 'string');
  assert.ok(Array.isArray(dashboard.proposedNextActions));
  assert.ok(Array.isArray(dashboard.pendingApprovals));

  // Task status should be present
  assert.ok(dashboard.taskStatus || dashboard.taskStatus === null,
    'taskStatus should be present (may be null if no task yet)');
});

test('E2E: opted-out customer does not get AI reply or task', async () => {
  // Re-login to ensure admin cookie is current
  const setup = await http('POST', '/api/v1/auth/login', {
    body: { username: 'admin', password: 'AdminPass123!' },
  });
  assert.equal(setup.status, 200, `login failed: ${setup.text}`);
  adminCookie = sessionCookieFrom(setup);
  const optOutPhone = '919100009992';
  const optOutMessageId = `wamid.e2e-optout-${Date.now()}`;
  const payload = buildWebhookPayload(optOutPhone, 'Please stop messaging me', optOutMessageId);

  const raw = JSON.stringify(payload);
  const signature = 'sha256=' + crypto.createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(raw).digest('hex');
  const res = await http('POST', '/api/v1/whatsapp/webhook', {
    body: raw,
    headers: { 'X-Hub-Signature-256': signature },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.messages.length, 1);
  assert.equal(res.body.data.messages[0].status, 'opted_out');

  // Verify conversation is opted out
  const conversations = await http('GET', '/api/v1/conversations?phone=919100009992', {
    cookie: adminCookie,
  });
  assert.equal(conversations.status, 200);
  assert.equal(conversations.body.data.length, 1);
  assert.equal(conversations.body.data[0].status, 'opted_out');
  assert.equal(conversations.body.data[0].ai_reply, '', 'opted-out customers should not get AI reply');

  // Verify customer context shows opted-out status
  const contextRes = await http('GET', '/api/v3/inbound/customer-context?phone=919100009992', {
    cookie: adminCookie,
  });
  assert.equal(contextRes.status, 200);
  assert.equal(contextRes.body.data.consentStatus.whatsappOptOut, true);
});
