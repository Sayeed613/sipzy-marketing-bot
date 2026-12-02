import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import os from 'node:os';
import path from 'node:path';

// ── Setup: ephemeral DB + test env ──────────────────────────────────────────

const dbFile = path.join(os.tmpdir(), `sipzy-lead-discovery-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PROVIDER = 'local';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

// ── Imports ──────────────────────────────────────────────────────────────────

const {
  runLeadDiscoveryAgent,
  getDiscoveryByPlaceId,
} = await import('../services/lead-discovery-agent.js');

const { createLead, readLead, listLeads } = await import('../services/leads.js');
const { upsertCustomer, readCustomer, findCustomerByPhone } = await import('../services/customers.js');
const { registerOptOut } = await import('../services/suppressions.js');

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
    try {
      fs.unlinkSync(dbFile + suffix);
    } catch {
      // disposable temp file
    }
  }
});

import fs from 'node:fs';

function mockResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

// ── Unit Tests ────────────────────────────────────────────────────────────────

test('returns invalid_input when city is missing', async () => {
  const result = await runLeadDiscoveryAgent({ category: 'Cafés' });
  assert.equal(result.agent, 'lead_discovery');
  assert.equal(result.intent, 'lead_discovery');
  assert.equal(result.classification, 'invalid_input');
  assert.equal(result.reply, null);
  assert.equal(result.approvalRequired, false);
  assert.deepEqual(result.proposedActions, []);
  assert.equal(result.metadata.error, 'city is required');
});

test('returns invalid_input when category is missing', async () => {
  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru' });
  assert.equal(result.classification, 'invalid_input');
  assert.equal(result.metadata.error, 'category is required');
});

test('returns no_api_key when Google Places API key is not configured', async () => {
  const previous = process.env.GOOGLE_PLACES_API_KEY;
  delete process.env.GOOGLE_PLACES_API_KEY;

  try {
    const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });
    assert.equal(result.classification, 'no_api_key');
    assert.equal(result.reply, null);
    assert.equal(result.approvalRequired, false);
    assert.deepEqual(result.proposedActions, []);
  } finally {
    process.env.GOOGLE_PLACES_API_KEY = previous;
  }
});

test('returns api_unavailable on network error', async () => {
  fetchMock = async () => {
    throw new Error('socket hang up');
  };

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });
  assert.equal(result.classification, 'api_unavailable');
  assert.match(result.reason, /Google Places discovery failed/);
});

test('returns no_results when Google returns zero places', async () => {
  fetchMock = async () =>
    mockResponse(200, {
      places: [],
      nextPageToken: null,
    });

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });
  assert.equal(result.classification, 'no_results');
  assert.equal(result.requirements.count, 0);
  assert.equal(result.requirements.leadsCreated, 0);
  assert.deepEqual(result.proposedActions, []);
});

test('creates leads from Google Places results', async () => {
  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/cafe-1',
          displayName: { text: 'Bluebird Cafe' },
          formattedAddress: '123 MG Road, Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          websiteUri: 'https://bluebird.example',
          nationalPhoneNumber: '+91 98765 43210',
          rating: 4.5,
        },
        {
          id: 'places/cafe-2',
          displayName: { text: 'Java Junction' },
          formattedAddress: '456 Indiranagar, Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          nationalPhoneNumber: '+91 90000 11111',
        },
      ],
      nextPageToken: null,
    });

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });

  assert.equal(result.classification, 'leads_discovered');
  assert.equal(result.requirements.count, 2);
  assert.equal(result.requirements.leadsCreated, 2);
  assert.equal(result.requirements.leadsSkipped, 0);
  assert.equal(result.requirements.customersEnriched, 0);
  assert.equal(result.requirements.noPhoneLeads, 0);
  assert.deepEqual(result.requirements.placeIds.sort(), ['places/cafe-1', 'places/cafe-2'].sort());

  // Verify leads were created.
  const leads = listLeads();
  const createdLeads = leads.filter((l) => l.lead_source === 'google_places');
  assert.equal(createdLeads.length, 2);

  const lead1 = createdLeads.find((l) => l.place_id === 'places/cafe-1');
  assert.ok(lead1);
  assert.equal(lead1.business_name, 'Bluebird Cafe');
  assert.equal(lead1.phone, '+91 98765 43210');
  assert.equal(lead1.lead_source, 'google_places');
  assert.equal(lead1.verification_status, 'unverified');
  assert.equal(lead1.approved_for_outreach, 0);
  assert.equal(lead1.whatsapp_opt_in, 0);
  assert.equal(lead1.whatsapp_permission_source, '');
  assert.equal(lead1.verification_source, 'google_places_api');

  const lead2 = createdLeads.find((l) => l.place_id === 'places/cafe-2');
  assert.ok(lead2);
  assert.equal(lead2.business_name, 'Java Junction');
  assert.equal(lead2.phone, '+91 90000 11111');
});

test('proposed actions contain only review_leads, never send_whatsapp', async () => {
  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/cafe-3',
          displayName: { text: 'Test Cafe' },
          formattedAddress: 'Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          nationalPhoneNumber: '+91 90000 33333',
        },
      ],
      nextPageToken: null,
    });

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });

  assert.equal(result.proposedActions.length, 1);
  assert.equal(result.proposedActions[0].type, 'review_leads');
  assert.ok(Array.isArray(result.proposedActions[0].fields.leadIds));
  assert.equal(result.proposedActions[0].fields.leadIds.length, 1);

  // Verify no send_whatsapp action.
  const sendActions = result.proposedActions.filter((a) =>
    a.type === 'send_whatsapp' || a.type === 'whatsapp_send'
  );
  assert.deepEqual(sendActions, []);
});

test('place_id deduplication: second discovery does not create duplicate lead', async () => {
  // First discovery.
  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/dedup-1',
          displayName: { text: 'Dedup Cafe' },
          formattedAddress: 'Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          nationalPhoneNumber: '+91 90000 44444',
        },
      ],
      nextPageToken: null,
    });

  const first = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });
  assert.equal(first.requirements.leadsCreated, 1);
  assert.equal(first.requirements.leadsSkipped, 0);
  const leadId = first.requirements.placeIds[0];

  // Second discovery with same place_id.
  const second = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });
  assert.equal(second.requirements.leadsCreated, 0);
  assert.equal(second.requirements.leadsSkipped, 1);
  assert.equal(second.requirements.placeIds.length, 1);
  assert.equal(second.requirements.placeIds[0], 'places/dedup-1');

  // Only one lead in the DB.
  const leads = listLeads();
  const dedupLeads = leads.filter((l) => l.place_id === 'places/dedup-1');
  assert.equal(dedupLeads.length, 1);
});

test('missing phone: lead created with empty phone, flagged as noPhoneLead', async () => {
  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/no-phone-1',
          displayName: { text: 'No Phone Cafe' },
          formattedAddress: 'Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          // no nationalPhoneNumber
        },
      ],
      nextPageToken: null,
    });

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });

  assert.equal(result.requirements.leadsCreated, 1);
  assert.equal(result.requirements.noPhoneLeads, 1);
  assert.equal(result.requirements.suppressedLeads, 0);

  const lead = listLeads().find((l) => l.place_id === 'places/no-phone-1');
  assert.ok(lead);
  assert.equal(lead.phone, '');
  assert.equal(lead.whatsapp_opt_in, 0);
});

test('no WhatsApp consent is ever created', async () => {
  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/consent-check-1',
          displayName: { text: 'Consent Cafe' },
          formattedAddress: 'Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          nationalPhoneNumber: '+91 90000 55555',
        },
      ],
      nextPageToken: null,
    });

  await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });

  const lead = listLeads().find((l) => l.place_id === 'places/consent-check-1');
  assert.ok(lead);
  assert.equal(lead.whatsapp_opt_in, 0);
  assert.equal(lead.whatsapp_permission_source, '');
  assert.equal(lead.approved_for_outreach, 0);
});

test('suppressed contact: lead created but flagged, no outreach proposed', async () => {
  // Register a suppression.
  registerOptOut({ phone: '+91 90000 66666', source_message: 'stop' });

  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/suppressed-1',
          displayName: { text: 'Suppressed Cafe' },
          formattedAddress: 'Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          nationalPhoneNumber: '+91 90000 66666',
        },
      ],
      nextPageToken: null,
    });

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });

  assert.equal(result.requirements.leadsCreated, 1);
  assert.equal(result.requirements.suppressedLeads, 1);
  assert.equal(result.requirements.noPhoneLeads, 0);

  const lead = listLeads().find((l) => l.place_id === 'places/suppressed-1');
  assert.ok(lead);
  assert.equal(lead.phone, '+91 90000 66666');
  assert.equal(lead.whatsapp_opt_in, 0);
});

test('customer enrichment: existing customer with empty business_name gets enriched', async () => {
  const now = new Date().toISOString();
  const customer = upsertCustomer({
    phone: '+91 90000 77777',
    profileName: 'rahul',
    conversation: {
      customer_name: 'Rahul',
      business_name: '',          // empty — should be enriched
      business_category: '',     // empty — should be enriched
      product_type: 'coffee',
      cup_size: 'regular',
      quantity: 10,
      delivery_location: 'Home',
    },
  });
  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/enrich-1',
          displayName: { text: 'Enrich Cafe' },
          formattedAddress: 'Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          nationalPhoneNumber: '+91 90000 77777',
        },
      ],
      nextPageToken: null,
    });

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });

  assert.equal(result.requirements.leadsCreated, 1);
  assert.equal(result.requirements.customersEnriched, 1);

  // Customer should now have business_name, business_category filled, and linked to the discovery lead.
  const enriched = readCustomer(customer.id);
  assert.equal(enriched.business_name, 'Enrich Cafe');
  assert.equal(enriched.business_category, 'Cafés');
  assert.ok(enriched.lead_id, 'customer should be linked to a discovery lead');
  // Verify the linked lead has the matching place_id.
  const linkedLead = readLead(enriched.lead_id);
  assert.ok(linkedLead, 'linked lead should exist');
  assert.equal(linkedLead.place_id, 'places/enrich-1');

  // Phone, customer_name, and other customer-provided fields should NOT have been overwritten.
  assert.equal(enriched.phone, '+91 90000 77777');
  assert.equal(enriched.customer_name, 'Rahul');
  assert.equal(enriched.delivery_location, 'Home');
  assert.equal(enriched.quantity, 10);
  assert.equal(enriched.product_type, 'coffee');
  assert.equal(enriched.cup_size, 'regular');
});

test('customer enrichment: existing customer with verified business_name is NOT overwritten', async () => {
  const now = new Date().toISOString();
  const customer = upsertCustomer({
    phone: '+91 90000 88888',
    profileName: 'priya',
    conversation: {
      customer_name: 'Priya',
      business_name: 'Priya Original Bakery',
      business_category: 'Bakeries',
      product_type: 'cakes',
      cup_size: 'medium',
      quantity: 5,
      delivery_location: 'Office',
    },
  });

  fetchMock = async () =>
    mockResponse(200, {
      places: [
        {
          id: 'places/enrich-2',
          displayName: { text: 'Google Cafe' },
          formattedAddress: 'Bengaluru',
          types: ['cafe'],
          businessStatus: 'OPERATIONAL',
          nationalPhoneNumber: '+91 90000 88888',
        },
      ],
      nextPageToken: null,
    });

  const result = await runLeadDiscoveryAgent({ city: 'Bengaluru', category: 'Cafés' });

  assert.equal(result.requirements.leadsCreated, 1);
  assert.equal(result.requirements.customersEnriched, 1); // lead_id is set even if business fields are filled

  const enriched = readCustomer(customer.id);
  assert.equal(enriched.business_name, 'Priya Original Bakery'); // unchanged
  assert.equal(enriched.business_category, 'Bakeries'); // unchanged
  assert.ok(enriched.lead_id, 'customer should be linked to a discovery lead');
  const linkedLead = readLead(enriched.lead_id);
  assert.ok(linkedLead, 'linked lead should exist');
  assert.equal(linkedLead.place_id, result.requirements.placeIds[0]);
  // Customer-provided fields should NOT have been overwritten.
  assert.equal(enriched.customer_name, 'Priya');
  assert.equal(enriched.delivery_location, 'Office');
  assert.equal(enriched.quantity, 5);
  assert.equal(enriched.product_type, 'cakes');
  assert.equal(enriched.cup_size, 'medium');
});
