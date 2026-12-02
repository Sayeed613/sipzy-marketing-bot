import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ── Setup: ephemeral DB + test env ──────────────────────────────────────────

const dbFile = path.join(os.tmpdir(), `sipzy-outreach-draft-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PROVIDER = 'local';
process.env.GOOGLE_PLACES_API_KEY = 'test-key-not-real';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

// ── Imports ──────────────────────────────────────────────────────────────────

const { runOutreachDraftingAgent } = await import('../services/outreach-drafting-agent.js');
const { createLead, readLead } = await import('../services/leads.js');
const { createQuotation, readQuotation } = await import('../services/quotations.js');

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

// ── Tests ────────────────────────────────────────────────────────────────────

test('missing leadId returns invalid_input', async () => {
  const result = await runOutreachDraftingAgent('');
  assert.equal(result.classification, 'invalid_input');
  assert.equal(result.error, 'leadId is required');
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);
});

test('non-existent lead returns lead_not_found', async () => {
  const result = await runOutreachDraftingAgent('nonexistent-lead-id');
  assert.equal(result.classification, 'lead_not_found');
  assert(result.error.includes('Lead not found'));
});

test('lead without business name returns missing_business_name', async () => {
  // Create lead with a business name first, then clear it via direct DB update.
  const lead = createLead({
    business_name: 'Temp Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 11111111',
  });
  const { getDb } = await import('../db/index.js');
  const db = getDb();
  db.prepare(`UPDATE leads SET business_name = '' WHERE id = ?`).run(lead.id);
  const updated = readLead(lead.id);
  assert.equal(updated.business_name, '');

  const result = await runOutreachDraftingAgent(lead.id);
  assert.equal(result.classification, 'missing_business_name');
  assert.equal(result.error, 'Lead has no business name');
});

test('draft quotation created for lead with business name', async () => {
  const lead = createLead({
    business_name: 'Draft Test Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 22222222',
    email: 'draft@example.com',
    address: '123 Draft St',
    website: 'https://draft.example.com',
    verification_status: 'verified',
    business_active: 1,
  });

  const result = await runOutreachDraftingAgent(lead.id);

  assert.equal(result.classification, 'draft_created');
  assert.notEqual(result.quotationId, null);
  assert.ok(result.quotationId.length > 0);

  // Verify quotation exists and is a draft.
  const quotation = readQuotation(result.quotationId);
  assert.notEqual(quotation, null);
  assert.equal(quotation.status, 'draft');
  assert.equal(quotation.lead_id, lead.id);
  // 'Cafés' is not a valid product_type (only Hot/Cold are valid); agent passes empty string.
  assert.equal(quotation.product_type, '');
  assert.ok(quotation.notes.includes('SIPZY outreach drafting agent'));

  // Verify consent fields NOT modified on lead.
  const afterLead = readLead(lead.id);
  assert.equal(afterLead.whatsapp_opt_in, 0);
  assert.equal(afterLead.approved_for_outreach, 0);
  assert.equal(afterLead.business_name, lead.business_name);
  assert.equal(afterLead.business_cat, lead.business_cat);
  assert.equal(afterLead.city, lead.city);
  assert.equal(afterLead.phone, lead.phone);
});

test('duplicate draft returns draft_exists (idempotent)', async () => {
  const lead = createLead({
    business_name: 'Dup Draft Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 33333333',
  });

  // Create first draft.
  const result1 = await runOutreachDraftingAgent(lead.id);
  assert.equal(result1.classification, 'draft_created');

  // Try to create second draft — should return draft_exists.
  const result2 = await runOutreachDraftingAgent(lead.id);
  assert.equal(result2.classification, 'draft_exists');
  assert.equal(result2.quotationId, result1.quotationId);
});

test('draft with enquiryId is linked to enquiry', async () => {
  const { createEnquiry } = await import('../services/enquiries.js');
  const lead = createLead({
    business_name: 'Enquiry-Linked Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 44444444',
  });
  const enquiry = createEnquiry({
    lead_id: lead.id,
    customer_name: 'Test Customer',
    phone: '+91 80 44444444',
    product_type: 'Hot',
    quantity: 100,
  });

  const result = await runOutreachDraftingAgent(lead.id, { enquiryId: enquiry.id });

  assert.equal(result.classification, 'draft_created');
  const quotation = readQuotation(result.quotationId);
  assert.equal(quotation.enquiry_id, enquiry.id);
});

test('draft preserves all lead data unchanged', async () => {
  const lead = createLead({
    business_name: 'Preserve Data Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 55555555',
    email: 'preserve@example.com',
    address: '456 Preserve Ave',
    website: 'https://preserve.example.com',
    verification_status: 'verified',
    whatsapp_opt_in: 0,
    approved_for_outreach: 0,
    whatsapp_permission_source: '',
    place_id: 'existing-place-id-123',
    business_active: 1,
    lead_qualification: 'not_reviewed',
    lead_qualification_reason: '',
  });

  await runOutreachDraftingAgent(lead.id);

  const afterLead = readLead(lead.id);
  assert.equal(afterLead.business_name, lead.business_name);
  assert.equal(afterLead.business_cat, lead.business_cat);
  assert.equal(afterLead.city, lead.city);
  assert.equal(afterLead.phone, lead.phone);
  assert.equal(afterLead.email, lead.email);
  assert.equal(afterLead.address, lead.address);
  assert.equal(afterLead.website, lead.website);
  assert.equal(afterLead.verification_status, 'verified');
  assert.equal(afterLead.whatsapp_opt_in, 0);
  assert.equal(afterLead.approved_for_outreach, 0);
  assert.equal(afterLead.place_id, 'existing-place-id-123');
  assert.equal(afterLead.business_active, 1);
  assert.equal(afterLead.lead_qualification, 'not_reviewed');
});

test('draft does not propose any actions', async () => {
  const lead = createLead({
    business_name: 'No Action Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 66666666',
  });

  const result = await runOutreachDraftingAgent(lead.id);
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

test('POST /api/v3/outbound/leads/:id/draft-quotation creates draft', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'API Draft Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 77777777',
    verification_status: 'verified',
  });

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/draft-quotation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
    body: JSON.stringify({ productType: 'Cafés', quantity: 100 }),
  });

  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.task_type, 'outreach_drafting');
  assert.equal(body.task_subtype, 'draft_quotation');
  assert.equal(body.lead_id, lead.id);
  assert.ok(body.task_id);

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/leads/:id/draft-quotation returns 400 for missing business name', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'Temp Business',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '+91 80 88888888',
  });
  const { getDb } = await import('../db/index.js');
  const db = getDb();
  db.prepare(`UPDATE leads SET business_name = '' WHERE id = ?`).run(lead.id);
  const updated = readLead(lead.id);
  assert.equal(updated.business_name, '');

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/draft-quotation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'missing_business_name');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/leads/:id/draft-quotation returns 404 for missing lead', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  global.fetch = makeTestFetch(async () => mockResponse(200, { places: [] }));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/nonexistent-lead/draft-quotation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'not_found');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});
