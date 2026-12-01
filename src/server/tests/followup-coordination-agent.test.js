import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ── Setup: ephemeral DB + test env ──────────────────────────────────────────

const dbFile = path.join(os.tmpdir(), `sipzy-followup-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PROVIDER = 'local';
process.env.GOOGLE_PLACES_API_KEY = 'test-key-not-real';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

// ── Imports ──────────────────────────────────────────────────────────────────

const { runFollowupCoordinationAgent, getFollowupForEnquiry } = await import('../services/followup-coordination-agent.js');
const { createLead, readLead } = await import('../services/leads.js');
const { createEnquiry, readEnquiry } = await import('../services/enquiries.js');
const conversations = await import('../services/conversations.js');
const { createActivity } = await import('../services/activity.js');

const originalFetch = global.fetch;
let fetchMock = null;

beforeEach(() => {
  fetchMock = null;
  global.fetch = async (...args) => {
    if (!fetchMock) throw new Error('fetch mock not configured');
    return fetchMock(...args);
  };
});

after(async () => {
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

// ── Helpers ──────────────────────────────────────────────────────────────────

/**\n * Create a conversation via handleInboundWhatsAppMessage (the proper way).\n */
async function createTestConversation(leadId, phone, customerName = 'Test Customer', inboundMessage = 'I am interested') {
  return conversations.handleInboundWhatsAppMessage({
    from: phone,
    contactName: customerName,
    body: inboundMessage,
    lead: { id: leadId },
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('missing both leadId and enquiryId returns invalid_input', async () => {
  const result = await runFollowupCoordinationAgent({});
  assert.equal(result.classification, 'invalid_input');
  assert.equal(result.error, 'leadId or enquiryId is required');
});

test('non-existent lead returns lead_not_found', async () => {
  const result = await runFollowupCoordinationAgent({ leadId: 'nonexistent-lead' });
  assert.equal(result.classification, 'lead_not_found');
});

test('non-existent enquiry returns enquiry_not_found', async () => {
  const result = await runFollowupCoordinationAgent({ enquiryId: 'nonexistent-enquiry' });
  assert.equal(result.classification, 'enquiry_not_found');
});

test('lead with no real interactions returns no_real_interaction', async () => {
  const lead = createLead({
    business_name: 'No Interaction Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 11111111',
  });

  const result = await runFollowupCoordinationAgent({ leadId: lead.id });
  assert.equal(result.classification, 'no_real_interaction');
  assert.equal(result.metadata.interactionCheck.hasRealInteraction, false);
});

test('lead with conversation has real interaction → followup_scheduled', async () => {
  const lead = createLead({
    business_name: 'Conversation Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 22222222',
  });
  await createTestConversation(lead.id, '+91 80 22222222', 'Test Customer', 'I am interested');
  // Need an enquiry for the agent to schedule follow-up on.
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 22222222',
    product_type: 'Hot',
    quantity: 100,
  });

  const result = await runFollowupCoordinationAgent({ leadId: lead.id });
  assert.equal(result.classification, 'followup_scheduled');
  assert.equal(result.metadata.interactionType, 'conversation');
  assert.ok(result.followUpDate);

  const updated = readEnquiry(enquiry.id);
  assert.ok(updated.follow_up_date);
  assert.ok(new Date(updated.follow_up_date).getTime() > Date.now());
});

test('lead with enquiry status != new has real interaction → followup_scheduled', async () => {
  const lead = createLead({
    business_name: 'Enquiry Status Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 33333333',
  });
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 33333333',
    product_type: 'Hot',
    quantity: 100,
    enquiry_status: 'interest-requested',
  });

  const result = await runFollowupCoordinationAgent({ leadId: lead.id });
  assert.equal(result.classification, 'followup_scheduled');
  assert.equal(result.metadata.interactionType, 'enquiry');

  const updated = readEnquiry(enquiry.id);
  assert.ok(updated.follow_up_date);
  assert.ok(new Date(updated.follow_up_date).getTime() > Date.now());
});

test('lead with activity record has real interaction → followup_scheduled', async () => {
  const lead = createLead({
    business_name: 'Activity Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 44444444',
  });
  createActivity({
    lead_id: lead.id,
    channel: 'manual',
    activity_type: 'call',
    message_ref: '',
    delivery_status: 'delivered',
    activity_date: new Date().toISOString(),
    notes: 'Called customer, interested in products',
  });
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 44444444',
    product_type: 'Hot',
    quantity: 100,
  });

  const result = await runFollowupCoordinationAgent({ leadId: lead.id });
  assert.equal(result.classification, 'followup_scheduled');
  assert.equal(result.metadata.interactionType, 'activity');
});

test('draft quotation is NOT a real interaction', async () => {
  const lead = createLead({
    business_name: 'Draft Only Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 55555555',
  });
  const { createQuotation } = await import('../services/quotations.js');
  createQuotation({
    lead_id: lead.id,
    product_type: '',
    status: 'draft',
    notes: 'Draft quotation',
  });

  const result = await runFollowupCoordinationAgent({ leadId: lead.id });
  assert.equal(result.classification, 'no_real_interaction');
  assert.equal(result.metadata.interactionCheck.hasRealInteraction, false);
});

test('already scheduled follow-up returns already_followup', async () => {
  const lead = createLead({
    business_name: 'Already Followed Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 66666666',
  });
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 66666666',
    product_type: 'Hot',
    quantity: 100,
    enquiry_status: 'interest-requested',
    follow_up_date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  });

  const result = await runFollowupCoordinationAgent({ leadId: lead.id });
  assert.equal(result.classification, 'already_followup');
  assert.ok(result.metadata.existing_followup_date);
});

test('enquiry with no lead returns lead_not_found', async () => {
  const enquiry = createEnquiry({
    lead_id: 'nonexistent-lead-for-enquiry',
    customer_name: 'Orphan Customer',
    phone: '+91 80 77777777',
    product_type: 'Hot',
    quantity: 50,
  });

  const result = await runFollowupCoordinationAgent({ enquiryId: enquiry.id });
  assert.equal(result.classification, 'lead_not_found');
});

test('follow-up does not propose any actions', async () => {
  const lead = createLead({
    business_name: 'No Action Followup Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 88888888',
  });
  await createTestConversation(lead.id, '+91 80 88888888', 'Test Customer', 'Hello');
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 88888888',
    product_type: 'Hot',
    quantity: 100,
  });

  const result = await runFollowupCoordinationAgent({ leadId: lead.id });
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);
});

test('getting followup for non-existent enquiry returns null', async () => {
  const result = getFollowupForEnquiry('nonexistent');
  assert.equal(result, null);
});

test('getting followup for enquiry without follow_up_date returns hasFollowUp false', async () => {
  const lead = createLead({
    business_name: 'No Followup Enquiry Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 99999999',
  });
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 99999999',
    product_type: 'Hot',
    quantity: 100,
    enquiry_status: 'new',
  });

  const result = getFollowupForEnquiry(enquiry.id);
  assert.notEqual(result, null);
  assert.equal(result.hasFollowUp, false);
  assert.equal(result.followUpDate, null);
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

test('POST /api/v3/outbound/leads/:id/schedule-followup creates task', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'API Followup Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 11111111',
  });
  await createTestConversation(lead.id, '+91 80 11111111', 'Test Customer', 'I am interested');
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 11111111',
    product_type: 'Hot',
    quantity: 100,
  });

  // Link the conversation to the enquiry so the agent can find real interactions.
  const db = (await import('../db/index.js')).getDb();
  db.prepare(
    'UPDATE conversations SET linked_enquiry_id = ? WHERE lead_id = ? AND linked_enquiry_id IS NULL'
  ).run(enquiry.id, lead.id);

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/schedule-followup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.task_type, 'followup_coordination');
  assert.equal(body.task_subtype, 'schedule_followup');
  assert.equal(body.lead_id, lead.id);
  assert.ok(body.task_id);

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/leads/:id/schedule-followup returns 404 for missing lead', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/nonexistent-lead/schedule-followup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'not_found');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/enquiries/:id/schedule-followup creates task', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'API Enquiry Followup Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 22222222',
  });
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 22222222',
    product_type: 'Hot',
    quantity: 100,
    enquiry_status: 'interest-requested',
  });
  await createTestConversation(lead.id, '+91 80 22222222', 'Test Customer', 'I am interested');

  // Link the conversation to the enquiry so the agent can find real interactions.
  const db = (await import('../db/index.js')).getDb();
  db.prepare(
    'UPDATE conversations SET linked_enquiry_id = ? WHERE lead_id = ? AND linked_enquiry_id IS NULL'
  ).run(enquiry.id, lead.id);

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/enquiries/${enquiry.id}/schedule-followup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.task_type, 'followup_coordination');
  assert.equal(body.task_subtype, 'schedule_followup');
  assert.equal(body.enquiry_id, enquiry.id);
  assert.ok(body.task_id);

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/enquiries/:id/schedule-followup returns 404 for missing enquiry', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/enquiries/nonexistent-enquiry/schedule-followup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'not_found');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});
