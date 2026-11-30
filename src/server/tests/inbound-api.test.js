import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbFile = path.join(os.tmpdir(), `sipzy-inbound-api-${process.pid}-${Date.now()}.db`);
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
    try {
      fs.unlinkSync(dbFile + suffix);
    } catch {}
  }
});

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

async function login(username, password) {
  const res = await http('POST', '/api/v1/auth/login', { body: { username, password } });
  assert.equal(res.status, 200, `login failed for ${username}: ${res.text}`);
  return sessionCookieFrom(res);
}

// Create a conversation with a customer for testing
async function createTestConversation() {
  const db = getDb();
  const customerId = crypto.randomUUID();
  const phone = '919100009991';
  const normalizedPhone = '919100009991';

  db.prepare(
    `INSERT INTO customers (id, normalized_phone, phone, customer_name, business_name, business_category, product_type, cup_size, quantity, delivery_location, status, conversation_stage, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    customerId, normalizedPhone, phone, 'Test Customer', 'Test Cafe', 'Cafe',
    'Cold', '350ml', 100, 'Bengaluru', 'new', 'qualified_lead',
    new Date().toISOString(), new Date().toISOString()
  );

  const conversationId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO conversations (id, phone, normalized_phone, customer_name, business_name, business_category, product_type, cup_size, quantity, delivery_location, status, ai_reply, reply_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    conversationId, phone, normalizedPhone, 'Test Customer', 'Test Cafe', 'Cafe',
    'Cold', '350ml', 100, 'Bengaluru', 'active', '', 'draft',
    new Date().toISOString(), new Date().toISOString()
  );

  db.prepare(
    `INSERT INTO conversation_messages (id, conversation_id, direction, body, source, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(crypto.randomUUID(), conversationId, 'inbound', 'I need 100 cold cups 350ml for my cafe in Bengaluru', 'whatsapp', JSON.stringify({}), new Date().toISOString());

  return { customerId, conversationId, phone, normalizedPhone };
}

const crypto = await import('node:crypto');

let adminCookie;
let salesCookie;
let viewerCookie;
let testConversation;

test('admin setup and login', async () => {
  const setup = await http('POST', '/api/v1/auth/setup', {
    body: { username: 'admin', password: 'AdminPass123!', email: 'admin@test.com' }
  });
  assert.equal(setup.status, 201);
  adminCookie = await login('admin', 'AdminPass123!');

  const sales = await http('POST', '/api/v1/auth/users', {
    cookie: adminCookie,
    body: { username: 'sales', password: 'SalesPass123!', role: 'sales' }
  });
  assert.equal(sales.status, 201);
  salesCookie = await login('sales', 'SalesPass123!');

  const viewer = await http('POST', '/api/v1/auth/users', {
    cookie: adminCookie,
    body: { username: 'viewer', password: 'ViewerPass123!', role: 'viewer' }
  });
  assert.equal(viewer.status, 201);
  viewerCookie = await login('viewer', 'ViewerPass123!');
});

test('create test conversation and customer', async () => {
  testConversation = await createTestConversation();
  assert.ok(testConversation.customerId);
  assert.ok(testConversation.conversationId);
});

// ---- TASK 2: Control Centre API Tests ----

test('GET /api/v3/inbound/conversations — unauthenticated rejected', async () => {
  const res = await http('GET', '/api/v3/inbound/conversations');
  assert.equal(res.status, 401);
});

test('GET /api/v3/inbound/conversations — viewer can read', async () => {
  const res = await http('GET', '/api/v3/inbound/conversations', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));
  assert.ok(typeof res.body.meta.count === 'number');
});

test('GET /api/v3/inbound/conversations — pagination with limit', async () => {
  const res = await http('GET', '/api/v3/inbound/conversations?limit=2', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.ok(res.body.data.length <= 2);
  assert.equal(res.body.meta.count, res.body.data.length);
});

test('GET /api/v3/inbound/conversations — filter by status', async () => {
  const res = await http('GET', '/api/v3/inbound/conversations?status=active', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  for (const conv of res.body.data) {
    assert.equal(conv.status, 'active');
  }
});

test('GET /api/v3/inbound/conversations/:id — unauthenticated rejected', async () => {
  const res = await http('GET', '/api/v3/inbound/conversations/nonexistent');
  assert.equal(res.status, 401);
});

test('GET /api/v3/inbound/conversations/:id — viewer can read existing', async () => {
  const res = await http('GET', `/api/v3/inbound/conversations/${testConversation.conversationId}`, { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.id, testConversation.conversationId);
  assert.equal(res.body.data.customer_name, 'Test Customer');
});

test('GET /api/v3/inbound/conversations/:id — returns 404 for missing', async () => {
  const res = await http('GET', '/api/v3/inbound/conversations/nonexistent-id-12345', { cookie: viewerCookie });
  assert.equal(res.status, 404);
  assert.equal(res.body.success, false);
  assert.equal(res.body.error, 'Conversation not found');
});

test('GET /api/v3/inbound/customer-context — unauthenticated rejected', async () => {
  const res = await http('GET', '/api/v3/inbound/customer-context?phone=919100009991');
  assert.equal(res.status, 401);
});

test('GET /api/v3/inbound/customer-context — viewer can read with phone', async () => {
  const res = await http('GET', '/api/v3/inbound/customer-context?phone=919100009991', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(res.body.data.customer);
  assert.equal(res.body.data.customer.customer_name, 'Test Customer');
  assert.ok(Array.isArray(res.body.data.recentHistory));
  assert.ok(Array.isArray(res.body.data.trace.sources));
});

test('GET /api/v3/inbound/customer-context — returns 404 for unknown phone', async () => {
  const res = await http('GET', '/api/v3/inbound/customer-context?phone=919999999999', { cookie: viewerCookie });
  assert.equal(res.status, 404, `expected 404, got ${res.status}: ${res.text}`);
  assert.equal(res.body.success, false);
});

test('GET /api/v3/inbound/customer-context — requires phone parameter', async () => {
  const res = await http('GET', '/api/v3/inbound/customer-context', { cookie: viewerCookie });
  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.error, 'phone is required');
});

test('GET /api/v3/inbound/tasks — unauthenticated rejected', async () => {
  const res = await http('GET', '/api/v3/inbound/tasks');
  assert.equal(res.status, 401);
});

test('GET /api/v3/inbound/tasks — viewer can list tasks', async () => {
  const res = await http('GET', '/api/v3/inbound/tasks', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));
  assert.ok(typeof res.body.meta.count === 'number');
});

test('GET /api/v3/inbound/tasks — filter by status', async () => {
  const res = await http('GET', '/api/v3/inbound/tasks?status=pending', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  for (const task of res.body.data) {
    assert.equal(task.status, 'pending');
  }
});

test('GET /api/v3/inbound/tasks — filter by agent_type', async () => {
  const res = await http('GET', '/api/v3/inbound/tasks?agent_type=inbound_sales', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  for (const task of res.body.data) {
    assert.equal(task.agent_type, 'inbound_sales');
  }
});

test('GET /api/v3/inbound/tasks/:id — returns 404 for missing', async () => {
  const res = await http('GET', '/api/v3/inbound/tasks/nonexistent-id', { cookie: viewerCookie });
  assert.equal(res.status, 404);
  assert.equal(res.body.success, false);
});

test('GET /api/v3/inbound/approval-requests — unauthenticated rejected', async () => {
  const res = await http('GET', '/api/v3/inbound/approval-requests');
  assert.equal(res.status, 401);
});

test('GET /api/v3/inbound/approval-requests — viewer can list', async () => {
  const res = await http('GET', '/api/v3/inbound/approval-requests', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));
});

test('GET /api/v3/inbound/approval-requests — filter by status', async () => {
  const res = await http('GET', '/api/v3/inbound/approval-requests?status=pending', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  for (const req of res.body.data) {
    assert.equal(req.response_at, null);
  }
});

test('GET /api/v3/inbound/dashboard — unauthenticated rejected', async () => {
  const res = await http('GET', '/api/v3/inbound/dashboard?phone=919100009991');
  assert.equal(res.status, 401);
});

test('GET /api/v3/inbound/dashboard — viewer can read dashboard for phone', async () => {
  const res = await http('GET', '/api/v3/inbound/dashboard?phone=919100009991', { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(res.body.data.conversation);
  assert.ok(res.body.data.customerContext);
  assert.ok(res.body.data.agentClassification);
  assert.ok(res.body.data.extractedRequirements);
  assert.ok(typeof res.body.data.suggestedReply === 'string');
  assert.ok(Array.isArray(res.body.data.proposedNextActions));
  assert.ok(Array.isArray(res.body.data.pendingApprovals));
});

test('GET /api/v3/inbound/dashboard — requires phone parameter', async () => {
  const res = await http('GET', '/api/v3/inbound/dashboard', { cookie: viewerCookie });
  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.error, 'phone is required');
});

test('GET /api/v3/inbound/dashboard/:conversationId — returns 404 for missing', async () => {
  const res = await http('GET', '/api/v3/inbound/dashboard/nonexistent-conv-id', { cookie: viewerCookie });
  assert.equal(res.status, 404);
  assert.equal(res.body.success, false);
});

test('GET /api/v3/inbound/dashboard/:conversationId — viewer can read dashboard for conversation', async () => {
  const res = await http('GET', `/api/v3/inbound/dashboard/${testConversation.conversationId}`, { cookie: viewerCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.conversation.id, testConversation.conversationId);
  assert.ok(res.body.data.customerContext);
  assert.ok(res.body.data.agentClassification);
});
