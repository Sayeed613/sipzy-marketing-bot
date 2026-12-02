import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ── Setup: ephemeral DB + test env ──────────────────────────────────────────

const dbFile = path.join(os.tmpdir(), `sipzy-lead-qual-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PROVIDER = 'local';
process.env.GOOGLE_PLACES_API_KEY = 'test-key-not-real';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

// ── Imports ──────────────────────────────────────────────────────────────────

const { runLeadQualificationAgent, getQualificationForLead } = await import('../services/lead-qualification-agent.js');
const { createLead, readLead, updateLeadQualification } = await import('../services/leads.js');
const { enqueueTask } = await import('../services/task-engine.js');

const originalFetch = global.fetch;
let fetchMock = null;

beforeEach(() => {
  fetchMock = null;
  global.fetch = async (...args) => {
    if (!fetchMock) throw new Error('fetch mock not configured');
    return fetchMock(...args);
  };
});

after(() => {
  global.fetch = originalFetch;
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbFile + suffix); } catch {}
  }
});

function mockResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('missing leadId returns invalid_input', async () => {
  const result = await runLeadQualificationAgent('');
  assert.equal(result.classification, 'invalid_input');
  assert.equal(result.error, 'leadId is required');
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);
});

test('non-existent lead returns lead_not_found', async () => {
  const result = await runLeadQualificationAgent('nonexistent-lead-id');
  assert.equal(result.classification, 'lead_not_found');
  assert(result.error.includes('Lead not found'));
  assert.equal(result.proposedActions.length, 0);
});

test('qualification computes score and stores label + reason', async () => {
  const lead = createLead({
    business_name: 'Test Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    email: 'test@example.com',
    phone: '+91 80 12345678',
    address: '123 Main St',
    website: 'https://example.com',
    verification_status: 'verified',
    website_verified: 1,
    phone_verified: 1,
    address_verified: 1,
    business_active: 1,
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  const result = await runLeadQualificationAgent(lead.id);

  assert.equal(result.classification, 'qualification_complete');
  assert.notEqual(result.qualification, null);
  assert.equal(result.qualification.label, 'High');
  assert.ok(result.qualification.score >= 70);
  assert.equal(result.qualification.outreach_ready, true);
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);

  // Verify stored on lead.
  const stored = getQualificationForLead(lead.id);
  assert.notEqual(stored, null);
  assert.equal(stored.qualification, 'high');
  assert.notEqual(stored.reason, null);
  assert.equal(stored.reason.score, result.qualification.score);
  assert.equal(stored.reason.label, 'High');
  assert.ok(stored.reason.reasons.length > 0);
  assert.notEqual(stored.reason.computed_at, null);
  assert.ok(stored.reason.computed_at.startsWith('20'));

  // Verify lead_qualification_reason is stored.
  const leadRow = readLead(lead.id);
  assert.notEqual(leadRow.lead_qualification_reason, '');
  assert.ok(leadRow.lead_qualification_reason.includes('score'));
  assert.equal(leadRow.lead_qualification, 'high');
});

test('low quality lead gets low qualification', async () => {
  const lead = createLead({
    business_name: 'Low Qual Business',
    business_cat: '',
    city: '',
    email: '',
    phone: '',
    address: '',
    website: '',
    verification_status: 'unverified',
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  const result = await runLeadQualificationAgent(lead.id);

  assert.equal(result.classification, 'qualification_complete');
  assert.equal(result.qualification.label, 'Low');
  assert.ok(result.qualification.score < 40);

  const stored = getQualificationForLead(lead.id);
  assert.equal(stored.qualification, 'low');
});

test('suppressed lead gets score 0', async () => {
  const { registerOptOut } = await import('../services/suppressions.js');
  const lead = createLead({
    business_name: 'Suppressed Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 99999999',
    email: 'suppressed@example.com',
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });
  registerOptOut({ phone: '+91 80 99999999', reason: 'customer requested opt-out' });

  const result = await runLeadQualificationAgent(lead.id);

  assert.equal(result.classification, 'qualification_complete');
  assert.equal(result.qualification.score, 0);
  assert.ok(result.qualification.reasons[0].includes('Suppressed'));
});

test('consent and approval fields preserved after qualification', async () => {
  const lead = createLead({
    business_name: 'Test Lead',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 11111111',
    email: 'test@example.com',
    verification_status: 'verified',
    whatsapp_opt_in: 1,
    approved_for_outreach: 1,
    whatsapp_permission_source: 'manual_consent',
    place_id: 'existing-place-id',
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  const beforeLead = readLead(lead.id);
  await runLeadQualificationAgent(lead.id);
  const afterLead = readLead(lead.id);

  assert.equal(afterLead.whatsapp_opt_in, beforeLead.whatsapp_opt_in);
  assert.equal(afterLead.approved_for_outreach, beforeLead.approved_for_outreach);
  assert.equal(afterLead.whatsapp_permission_source, beforeLead.whatsapp_permission_source);
  assert.equal(afterLead.place_id, beforeLead.place_id);
  assert.equal(afterLead.business_name, beforeLead.business_name);
  assert.equal(afterLead.business_cat, beforeLead.business_cat);
  assert.equal(afterLead.city, beforeLead.city);
  assert.equal(afterLead.verification_status, beforeLead.verification_status);
});

test('duplicate task prevention via idempotency key', async () => {
  const lead = createLead({
    business_name: 'Dup Test Lead',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 22222222',
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  const task1 = enqueueTask({
    idempotencyKey: `qualify:${lead.id}`,
    agentType: 'lead_qualification',
    taskSubtype: 'qualify',
    targetType: 'lead',
    targetId: lead.id,
    payload: { leadId: lead.id },
  });
  assert.notEqual(task1.id, null);

  const task2 = enqueueTask({
    idempotencyKey: `qualify:${lead.id}`,
    agentType: 'lead_qualification',
    taskSubtype: 'qualify',
    targetType: 'lead',
    targetId: lead.id,
    payload: { leadId: lead.id },
  });
  assert.equal(task1.id, task2.id);
  assert.equal(task2.status, 'pending');
});

test('getting qualification for non-existent lead returns null', async () => {
  const result = getQualificationForLead('nonexistent');
  assert.equal(result, null);
});

test('getting qualification for lead without qualification returns not_reviewed', async () => {
  const lead = createLead({
    business_name: 'No Qual Lead',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 33333333',
  });

  const result = getQualificationForLead(lead.id);
  assert.notEqual(result, null);
  assert.equal(result.qualification, 'not_reviewed');
  assert.equal(result.reason, null);
});

test('qualification does not propose any actions', async () => {
  const lead = createLead({
    business_name: 'No Action Lead',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 44444444',
    verification_status: 'verified',
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  const result = await runLeadQualificationAgent(lead.id);
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);
});

// ── API tests (Express endpoints) ────────────────────────────────────────────

async function setUpApiTestServer(app) {
  let server;
  let baseUrl;
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

function makeTestFetch(googlePlacesMock) {
  return async (url, opts) => {
    const urlStr = url.toString();
    if (urlStr.includes('places.googleapis.com')) {
      return googlePlacesMock(url, opts);
    }
    return originalFetch(url, opts);
  };
}

async function getAdminSession(baseUrl) {
  const setupRes = await originalFetch(`${baseUrl}/api/v1/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'AdminPass123!', email: 'admin@test.com' }),
  });
  const loginRes = await originalFetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
  });
  const cookies = loginRes.headers.get('set-cookie') || '';
  const sessionCookie = cookies.split(';').find((c) => c.trim().startsWith('sipzy_session='));
  if (!sessionCookie) {
    const setupCookies = setupRes.headers.get('set-cookie') || '';
    return setupCookies.split(';').find((c) => c.trim().startsWith('sipzy_session=')) || null;
  }
  return sessionCookie;
}

test('POST /api/v3/outbound/leads/:id/qualify creates task', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'API Test Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 55555555',
    verification_status: 'verified',
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/qualify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.task_type, 'lead_qualification');
  assert.equal(body.task_subtype, 'qualify');
  assert.equal(body.lead_id, lead.id);
  assert.ok(body.task_id);

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/leads/:id/qualify returns 404 for missing lead', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/nonexistent-lead/qualify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'not_found');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('GET /api/v3/outbound/leads/:id exposes qualification in lead', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'In-Lead Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    email: 'inlead@example.com',
    phone: '+91 80 66666666',
    address: '123 Test St',
    website: 'https://inlead.example.com',
    verification_status: 'verified',
    website_verified: 1,
    phone_verified: 1,
    address_verified: 1,
    business_active: 1,
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  // Run qualification agent directly.
  await runLeadQualificationAgent(lead.id);

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.notEqual(body.lead, null);
  assert.notEqual(body.lead.lead_qualification, null);
  assert.equal(body.lead.lead_qualification, 'high');
  assert.ok(body.lead.lead_qualification_reason.length > 0);

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('qualification label mapping: High score -> high, Low score -> low', async () => {
  // Create a lead with enough info for High.
  const highLead = createLead({
    business_name: 'High Qual Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    email: 'high@example.com',
    phone: '+91 80 77777777',
    address: '123 High St',
    website: 'https://high.example.com',
    verification_status: 'verified',
    website_verified: 1,
    phone_verified: 1,
    address_verified: 1,
    business_active: 1,
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  // Create a lead with minimal info for Low.
  const lowLead = createLead({
    business_name: 'Low Qual Business',
    business_cat: '',
    city: '',
    email: '',
    phone: '',
    address: '',
    website: '',
    verification_status: 'unverified',
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  const highResult = await runLeadQualificationAgent(highLead.id);
  const lowResult = await runLeadQualificationAgent(lowLead.id);

  assert.equal(highResult.qualification.label, 'High');
  assert.ok(highResult.qualification.score >= 70);
  assert.equal(lowResult.qualification.label, 'Low');
  assert.ok(lowResult.qualification.score < 40);

  const highStored = getQualificationForLead(highLead.id);
  const lowStored = getQualificationForLead(lowLead.id);
  assert.equal(highStored.qualification, 'high');
  assert.equal(lowStored.qualification, 'low');
});
