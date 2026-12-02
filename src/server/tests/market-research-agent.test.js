import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ── Setup: ephemeral DB + test env ──────────────────────────────────────────

const dbFile = path.join(os.tmpdir(), `sipzy-market-research-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PROVIDER = 'local';
process.env.GOOGLE_PLACES_API_KEY = 'test-key-not-real';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

// ── Imports ──────────────────────────────────────────────────────────────────

const { runMarketResearchAgent, getResearchForLead } = await import('../services/market-research-agent.js');
const { createLead, readLead, updateLeadResearch } = await import('../services/leads.js');
const { enqueueTask, readTask, listTasks } = await import('../services/task-engine.js');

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

function googlePlacesBody(places) {
  return {
    places: places.map((p) => ({
      id: p.place_id,
      displayName: { text: p.name },
      formattedAddress: p.address,
      types: [p.category],
      businessStatus: p.business_status || undefined,
      googleMapsUri: p.google_maps_url || undefined,
      websiteUri: p.website || undefined,
      nationalPhoneNumber: p.phone || undefined,
      rating: p.rating != null ? p.rating : undefined,
      userRatingCount: p.user_rating_count != null ? p.user_rating_count : undefined,
    })),
    nextPageToken: null,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('missing leadId returns invalid_input', async () => {
  const result = await runMarketResearchAgent('');
  assert.equal(result.classification, 'invalid_input');
  assert.equal(result.error, 'leadId is required');
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);
});

test('non-existent lead returns lead_not_found', async () => {
  const result = await runMarketResearchAgent('nonexistent-lead-id');
  assert.equal(result.classification, 'lead_not_found');
  assert(result.error.includes('Lead not found'));
  assert.equal(result.proposedActions.length, 0);
});

test('lead with no city returns missing_location', async () => {
  const lead = createLead({
    business_name: 'No City Cafe',
    business_cat: 'Cafés',
    city: '',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'missing_location');
  assert.equal(result.error, 'Lead has no city');
  assert.equal(result.proposedActions.length, 0);
});

test('lead with no category returns missing_category', async () => {
  const lead = createLead({
    business_name: 'No Category Shop',
    business_cat: '',
    city: 'Bengaluru',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'missing_category');
  assert.equal(result.error, 'Lead has no business category');
  assert.equal(result.proposedActions.length, 0);
});

test('api unavailable returns api_unavailable when fetch throws', async () => {
  fetchMock = async () => { throw new Error('network down'); };
  const lead = createLead({
    business_name: 'Test Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'api_unavailable');
  // The Google Places service wraps network errors as 'Google Places service is unavailable'.
  assert.equal(result.error, 'Google Places service is unavailable');
  assert.equal(result.proposedActions.length, 0);
});

test('invalid api key returns invalid_api_key', async () => {
  fetchMock = async () => mockResponse(401, { error: { message: 'Invalid API key' } });
  const lead = createLead({
    business_name: 'Test Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'invalid_api_key');
  assert.equal(result.proposedActions.length, 0);
});

test('api error returns api_unavailable on HTTP 500', async () => {
  fetchMock = async () => mockResponse(500, { error: { message: 'Internal error' } });
  const lead = createLead({
    business_name: 'Test Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'api_unavailable');
  assert.equal(result.proposedActions.length, 0);
});

test('quota exceeded returns quota_exceeded', async () => {
  fetchMock = async () => mockResponse(429, { error: { message: 'Quota exceeded' } });
  const lead = createLead({
    business_name: 'Test Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'quota_exceeded');
  assert.equal(result.proposedActions.length, 0);
});

test('empty results stores empty research with no_results classification', async () => {
  fetchMock = async () => mockResponse(200, googlePlacesBody([]));
  const lead = createLead({
    business_name: 'Empty Market Cafe',
    business_cat: 'Cafés',
    city: 'Nowhereville',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'no_results');
  assert.notEqual(result.research, null);
  assert.equal(result.research.competitor_count, 0);
  assert.equal(result.research.competitors.length, 0);
  assert.equal(result.research.estimates.length, 0); // No AI interpretation.
  assert.ok(result.research.research_timestamp);
  assert.equal(result.research.research_source, 'google_places_text_search');
  assert.equal(result.research.attribution, 'Results and map data © Google');

  // Verify stored on lead.
  const stored = getResearchForLead(lead.id);
  assert.notEqual(stored, null);
  assert.equal(stored.competitor_count, 0);

  // Verify consent/approval fields unchanged.
  const leadAfter = readLead(lead.id);
  assert.equal(leadAfter.whatsapp_opt_in, 0);
  assert.equal(leadAfter.approved_for_outreach, 0);
  assert.equal(leadAfter.place_id, '');
});

test('successful research stores factual summary with competitor count', async () => {
  fetchMock = async () => mockResponse(200, googlePlacesBody([
    {
      place_id: 'chivv.com',
      name: 'Cafe Coffee Day',
      address: '123 Main St, Bengaluru',
      category: 'Cafés',
      business_status: 'OPERATIONAL',
      phone: '+91 80 12345678',
      rating: 4.2,
      user_rating_count: 320,
      website: 'https://www.cafecoffeeday.com',
      google_maps_url: 'https://maps.google.com/?q=cafe+coffee+day',
    },
    {
      place_id: 'starbucks.com',
      name: 'Starbucks',
      address: '456 High Rd, Bengaluru',
      category: 'Cafés',
      business_status: 'OPERATIONAL',
      phone: '+91 80 87654321',
      rating: 4.0,
      user_rating_count: 150,
      website: 'https://www.starbucks.com',
      google_maps_url: 'https://maps.google.com/?q=starbucks',
    },
  ]));
  const lead = createLead({
    business_name: 'My Local Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'research_complete');
  assert.notEqual(result.research, null);
  assert.equal(result.research.competitor_count, 2);
  assert.equal(result.research.competitors.length, 2);
  assert.equal(result.research.category, 'Cafés');
  assert.equal(result.research.location, 'Bengaluru');
  assert.equal(result.research.estimates.length, 0); // No AI interpretation.
  assert.ok(result.research.research_timestamp);
  assert.equal(result.research.research_source, 'google_places_text_search');

  // Verify competitors are factual.
  const competitors = result.research.competitors;
  assert.equal(competitors[0].name, 'Cafe Coffee Day');
  assert.equal(competitors[0].rating, 4.2);
  assert.equal(competitors[0].user_rating_count, 320);
  assert.equal(competitors[1].name, 'Starbucks');

  // Verify facts present.
  assert.ok(result.research.facts.includes('Found 2 Cafés in Bengaluru'));
  assert.ok(result.research.facts.includes('© Google'));

  // Verify stored on lead.
  const stored = getResearchForLead(lead.id);
  assert.notEqual(stored, null);
  assert.equal(stored.competitor_count, 2);

  // Verify consent/approval fields unchanged.
  const leadAfter = readLead(lead.id);
  assert.equal(leadAfter.whatsapp_opt_in, 0);
  assert.equal(leadAfter.approved_for_outreach, 0);
  assert.equal(leadAfter.place_id, '');
});

test('existing research reused — no repeated API call', async () => {
  // First, store research manually.
  const existingResearch = JSON.stringify({
    category: 'Cafés',
    location: 'Bengaluru',
    competitor_count: 3,
    competitors: [],
    facts: 'Previously researched.',
    estimates: [],
    research_timestamp: new Date().toISOString(),
    research_source: 'google_places_text_search',
    attribution: 'Results and map data © Google',
  });
  const lead = createLead({
    business_name: 'Existing Research Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });
  updateLeadResearch(lead.id, existingResearch);

  // Now run the agent — should reuse existing research without calling fetch.
  let fetchCalled = false;
  global.fetch = async () => { fetchCalled = true; return mockResponse(200, {}); };

  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.classification, 'research_exists');
  assert.equal(fetchCalled, false); // No API call made.
  assert.notEqual(result.research, null);
  assert.equal(result.research.competitor_count, 3);

  // Verify stored research unchanged.
  const stored = getResearchForLead(lead.id);
  assert.notEqual(stored, null);
  assert.equal(stored.competitor_count, 3);
});

test('consent and approval fields preserved after research', async () => {
  fetchMock = async () => mockResponse(200, googlePlacesBody([
    { place_id: 'test-comp.com', name: 'Test Competitor', address: '', category: 'Cafés', phone: '+91 80 11111111' },
  ]));
  const lead = createLead({
    business_name: 'Test Lead',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
    whatsapp_opt_in: 1,
    approved_for_outreach: 1,
    whatsapp_permission_source: 'manual_consent',
    place_id: 'existing-place-id',
  });
  const beforeLead = readLead(lead.id);
  await runMarketResearchAgent(lead.id);
  const afterLead = readLead(lead.id);

  // Consent and approval must not change.
  assert.equal(afterLead.whatsapp_opt_in, beforeLead.whatsapp_opt_in);
  assert.equal(afterLead.approved_for_outreach, beforeLead.approved_for_outreach);
  assert.equal(afterLead.whatsapp_permission_source, beforeLead.whatsapp_permission_source);
  assert.equal(afterLead.place_id, beforeLead.place_id);
  assert.equal(afterLead.business_name, beforeLead.business_name);
  assert.equal(afterLead.business_cat, beforeLead.business_cat);
  assert.equal(afterLead.city, beforeLead.city);
});

test('duplicate task prevention via idempotency key', async () => {
  fetchMock = async () => mockResponse(200, googlePlacesBody([
    { place_id: 'dup-test.com', name: 'Dup Test', address: '', category: 'Cafés' },
  ]));

  const lead = createLead({
    business_name: 'Dup Test Lead',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });

  // First call — creates a task.
  const task1 = enqueueTask({
    idempotencyKey: `research:${lead.id}`,
    agentType: 'market_research',
    taskSubtype: 'research',
    targetType: 'lead',
    targetId: lead.id,
    payload: { leadId: lead.id, city: 'Bengaluru', category: 'Cafés' },
  });
  assert.notEqual(task1.id, null);

  // Second call with same idempotency key — returns existing task.
  const task2 = enqueueTask({
    idempotencyKey: `research:${lead.id}`,
    agentType: 'market_research',
    taskSubtype: 'research',
    targetType: 'lead',
    targetId: lead.id,
    payload: { leadId: lead.id, city: 'Bengaluru', category: 'Cafés' },
  });
  assert.equal(task1.id, task2.id); // Same task — no duplicate.
  assert.equal(task2.status, 'pending'); // Still pending (not completed).
});

// ── API tests (Express endpoints) ────────────────────────────────────────────
// These tests need real HTTP requests to the Express server. We use a
// hybrid fetch that routes outbound Google Places calls to the mock and
// lets the test's own HTTP requests go through to the server.
// All API tests authenticate as admin via session cookie.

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

/**
 * Set up admin user and return session cookie for authenticated requests.
 */
async function getAdminSession(baseUrl) {
  // Use original fetch (not the mock) for auth setup/login.
  const setupRes = await originalFetch(`${baseUrl}/api/v1/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'AdminPass123!', email: 'admin@test.com' }),
  });
  if (setupRes.status === 409) {
    // Admin already exists — skip setup, just login.
  }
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

test('POST /api/v3/outbound/leads/:id/research creates task', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  // Authenticate as admin.
  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'API Test Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });

  global.fetch = makeTestFetch(async () => mockResponse(200, googlePlacesBody([])));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/research`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.task_type, 'market_research');
  assert.equal(body.task_subtype, 'research');
  assert.equal(body.lead_id, lead.id);
  assert.equal(body.city, 'Bengaluru');
  assert.equal(body.category, 'Cafés');
  assert.ok(body.task_id);

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/leads/:id/research returns 404 for missing lead', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  // Authenticate as admin.
  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  global.fetch = makeTestFetch(async () => mockResponse(200, googlePlacesBody([])));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/nonexistent-lead/research`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'not_found');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('POST /api/v3/outbound/leads/:id/research returns 400 for missing city', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  // Authenticate as admin.
  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'No City Cafe',
    business_cat: 'Cafés',
    city: '',
    phone: '',
  });

  global.fetch = makeTestFetch(async () => mockResponse(200, googlePlacesBody([])));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/research`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'missing_location');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('GET /api/v3/outbound/leads/:id/research returns research', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  // Authenticate as admin.
  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'API Research Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });

  // Run research agent directly (simulates task execution) — uses fetchMock.
  global.fetch = async () => mockResponse(200, googlePlacesBody([
    { place_id: 'api-test.com', name: 'API Test Competitor', address: '', category: 'Cafés' },
  ]));
  await runMarketResearchAgent(lead.id);

  // Restore fetch for the HTTP request to the Express server.
  global.fetch = makeTestFetch(async () => mockResponse(200, googlePlacesBody([])));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/research`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.lead_id, lead.id);
  assert.notEqual(body.research, null);
  assert.equal(body.research.competitor_count, 1);
  assert.equal(body.research.competitors[0].name, 'API Test Competitor');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('GET /api/v3/outbound/leads/:id/research returns 404 when no research', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  // Authenticate as admin.
  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'No Research Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });

  global.fetch = makeTestFetch(async () => mockResponse(200, googlePlacesBody([])));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}/research`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'not_found');

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('GET /api/v3/outbound/leads/:id exposes research_summary in lead', async () => {
  const { createApp } = await import('../app.js');
  const app = createApp();
  const { server, baseUrl } = await setUpApiTestServer(app);

  // Authenticate as admin.
  const adminSession = await getAdminSession(baseUrl);
  assert.ok(adminSession, 'admin session should be set');

  const lead = createLead({
    business_name: 'In-Lead Cafe',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });

  // Run research agent directly — uses fetchMock.
  global.fetch = async () => mockResponse(200, googlePlacesBody([
    { place_id: 'in-lead-test.com', name: 'In-Lead Competitor', address: '', category: 'Cafés' },
  ]));
  await runMarketResearchAgent(lead.id);

  // Restore fetch for the HTTP request to the Express server.
  global.fetch = makeTestFetch(async () => mockResponse(200, googlePlacesBody([])));

  const res = await fetch(`${baseUrl}/api/v3/outbound/leads/${lead.id}`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', Cookie: adminSession },
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.notEqual(body.lead, null);
  assert.notEqual(body.lead.research_summary, null);
  assert.ok(body.lead.research_summary.length > 0); // JSON string stored.

  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
});

test('research agent does not propose any actions', async () => {
  global.fetch = async () => mockResponse(200, googlePlacesBody([
    { place_id: 'no-action.com', name: 'No Action Competitor', address: '', category: 'Cafés' },
  ]));
  const lead = createLead({
    business_name: 'No Action Lead',
    business_cat: 'Cafés',
    city: 'Bengaluru',
    phone: '',
  });
  const result = await runMarketResearchAgent(lead.id);
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);
});
