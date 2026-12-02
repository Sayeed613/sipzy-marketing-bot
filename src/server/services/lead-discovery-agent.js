import { searchGooglePlaces } from './googlePlaces.js';
import { normalizePlaceForDiscovery, createDiscoveredLead, enrichCustomerFromPlace, findCrmMatches } from './discovery-dedup.js';
import { getDb } from '../db/index.js';
import { randomUUID } from 'node:crypto';

/**
 * Phase 4.1 — Lead Discovery Agent.
 *
 * Discovers business leads from Google Places for a given city + category.
 * Creates leads with lead_source='google_places' and place_id deduplication.
 * Enriches existing customers without overwriting verified data.
 * Never creates WhatsApp consent. Never sets approved_for_outreach.
 *
 * Constraints:
 * - WhatsApp sending disabled, DRY_RUN enabled, paid AI disabled.
 * - Google Places discovery is NOT marketing consent.
 * - No unsolicited WhatsApp messages.
 */

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/**
 * Run the lead discovery agent.
 *
 * @param {Object} opts
 * @param {string} opts.city - city to search (required)
 * @param {string} opts.category - business category from GOOGLE_PLACES_CATEGORIES (required)
 * @param {number} [opts.limit=20] - max results (1-50)
 * @param {string} [opts.externalId] - idempotency key for the triggering event
 * @returns {Promise<AgentResult>}
 */
export async function runLeadDiscoveryAgent({
  city,
  category,
  limit = DEFAULT_LIMIT,
  externalId,
}) {
  const startTime = Date.now();
  const normCity = String(city || '').trim();
  const normCategory = String(category || '').trim();
  const normLimit = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || DEFAULT_LIMIT));

  // Input validation result
  if (!normCity) {
    return {
      agent: 'lead_discovery',
      intent: 'lead_discovery',
      classification: 'invalid_input',
      reply: null,
      requirements: { city, category, error: 'city is required' },
      productInfo: null,
      proposedActions: [],
      approvalRequired: false,
      nextTasks: [],
      reason: 'City is required for discovery',
      metadata: { city, category, externalId, error: 'city is required' },
    };
  }

  if (!normCategory) {
    return {
      agent: 'lead_discovery',
      intent: 'lead_discovery',
      classification: 'invalid_input',
      reply: null,
      requirements: { city: normCity, category, error: 'category is required' },
      productInfo: null,
      proposedActions: [],
      approvalRequired: false,
      nextTasks: [],
      reason: 'Category is required for discovery',
      metadata: { city: normCity, category, externalId, error: 'category is required' },
    };
  }

  // Call Google Places search.
  let searchResult;
  try {
    searchResult = await searchGooglePlaces({
      city: normCity,
      category: normCategory,
      page_size: normLimit,
    });
  } catch (err) {
    // API unavailable, missing key, etc.
    const classification =
      err.code === 'missing_api_key' ? 'no_api_key' :
      err.code === 'network_error' ? 'api_unavailable' :
      'api_unavailable';

    return {
      agent: 'lead_discovery',
      intent: 'lead_discovery',
      classification,
      reply: null,
      requirements: {
        city: normCity,
        category: normCategory,
        error: err.message,
        error_code: err.code,
      },
      productInfo: null,
      proposedActions: [],
      approvalRequired: false,
      nextTasks: [],
      reason: `Google Places discovery failed: ${err.message}`,
      metadata: {
        city: normCity,
        category: normCategory,
        externalId,
        error: err.message,
        error_code: err.code,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  const places = searchResult.results || [];
  const placeIds = places.map((p) => p.place_id).filter(Boolean);
  const leadsCreated = [];
  const leadsSkipped = [];
  const customersEnriched = [];
  const noPhoneLeads = [];
  const suppressedLeads = [];

  // Process each place.
  for (const place of places) {
    const normalized = normalizePlaceForDiscovery(place, normCategory);
    const placeId = normalized.place_id;

    if (!placeId) continue;

    // Deduplicate by place_id.
    const existingLead = getDb().prepare('SELECT * FROM leads WHERE place_id = ?').get(placeId);
    if (existingLead) {
      leadsSkipped.push({ placeId, reason: 'place_id already exists' });
      continue;
    }

    // Create the lead.
    const result = createDiscoveredLead(normalized, normCity);
    if (result.created) {
      leadsCreated.push(result.lead.id);

      // Handle missing phone.
      if (!normalized.normalized_phone) {
        noPhoneLeads.push({ leadId: result.lead.id, placeId });
      }

      // Handle suppressed contacts.
      if (result.crmMatches.suppressed) {
        suppressedLeads.push({ leadId: result.lead.id, placeId });
      }

      // Enrich existing customer if phone matches.
      if (normalized.normalized_phone) {
        const customer = getDb().prepare('SELECT * FROM customers WHERE normalized_phone = ?').get(normalized.normalized_phone);
        if (customer) {
          const enriched = enrichCustomerFromPlace(customer, {
            ...normalized,
            lead_id: result.lead.id,
          });
          if (enriched) {
            customersEnriched.push({ customerId: customer.id, leadId: result.lead.id });
          }
        }
      }
    } else {
      // Duplicate by place_id (shouldn't happen due to earlier check, but be safe).
      leadsSkipped.push({ placeId, reason: 'duplicate place_id' });
    }
  }

  // Build proposed actions: only review_leads, never send_whatsapp.
  const proposedActions = [];
  if (leadsCreated.length > 0) {
    proposedActions.push({
      type: 'review_leads',
      fields: {
        leadIds: leadsCreated,
        city: normCity,
        category: normCategory,
        placeIds,
      },
      reason: `${leadsCreated.length} leads discovered; review before qualification`,
    });
  }

  return {
    agent: 'lead_discovery',
    intent: 'lead_discovery',
    classification: places.length > 0 ? 'leads_discovered' : 'no_results',
    reply: null,
    requirements: {
      city: normCity,
      category: normCategory,
      count: places.length,
      leadsCreated: leadsCreated.length,
      leadsSkipped: leadsSkipped.length,
      customersEnriched: customersEnriched.length,
      noPhoneLeads: noPhoneLeads.length,
      suppressedLeads: suppressedLeads.length,
      placeIds,
    },
    productInfo: null,
    proposedActions,
    approvalRequired: false,
    nextTasks: [],
    reason: `Discovered ${places.length} places in ${normCity} (${normCategory}). ${leadsCreated.length} new leads created, ${leadsSkipped.length} skipped (duplicates), ${customersEnriched.length} customers enriched.`,
    metadata: {
      city: normCity,
      category: normCategory,
      externalId,
      leadsDiscovered: places.length,
      leadsCreated: leadsCreated.length,
      leadsSkipped: leadsSkipped.length,
      customersEnriched: customersEnriched.length,
      noPhoneLeads: noPhoneLeads.length,
      suppressedLeads: suppressedLeads.length,
      placeIds,
      duration_ms: Date.now() - startTime,
    },
  };
}

/**
 * Get the discovery result for a place_id.
 * @param {string} placeId
 * @returns {Object|null}
 */
export function getDiscoveryByPlaceId(placeId) {
  const db = getDb();
  return db.prepare('SELECT * FROM leads WHERE place_id = ?').get(placeId) || null;
}
