import { searchGooglePlaces } from './googlePlaces.js';
import { readLead, updateLeadResearch } from './leads.js';
import { getDb } from '../db/index.js';

/**
 * Phase 4.2 — Market Research Agent.
 *
 * For an existing lead, researches its local market by searching Google Places
 * for nearby businesses in the same category. Stores a factual, useful research
 * summary against the lead without modifying consent, opt-in, suppression, or
 * outreach approval. Read-only research — never sends messages or creates drafts.
 *
 * Constraints:
 * - WhatsApp sending disabled, DRY_RUN enabled, paid AI disabled, scheduler disabled.
 * - Never overwrites verified customer information (this agent writes to leads only).
 * - No website crawling or private-data collection.
 * - Observed facts distinguished from estimates; estimates array left empty
 *   (no paid AI interpretation in this phase).
 */

const MAX_PAGE_SIZE = 20;

/**
 * Run market research for an existing lead.
 *
 * @param {string} leadId - the lead to research (required)
 * @returns {Promise<Object>} research result with classification
 */
export async function runMarketResearchAgent(leadId) {
  const startTime = Date.now();

  if (!leadId || !String(leadId).trim()) {
    return {
      agent: 'market_research',
      intent: 'market_research',
      classification: 'invalid_input',
      leadId: null,
      research: null,
      error: 'leadId is required',
      reason: 'A lead id is required to run market research',
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId, error: 'leadId is required' },
    };
  }

  const id = String(leadId).trim();
  const lead = readLead(id);

  if (!lead) {
    return {
      agent: 'market_research',
      intent: 'market_research',
      classification: 'lead_not_found',
      leadId: id,
      research: null,
      error: `Lead not found: ${id}`,
      reason: `No lead exists with id ${id}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: id, error: `Lead not found: ${id}` },
    };
  }

  // --- Missing location or category: cannot search Google Places ---

  if (!lead.city || !String(lead.city).trim()) {
    return {
      agent: 'market_research',
      intent: 'market_research',
      classification: 'missing_location',
      leadId: id,
      research: null,
      error: 'Lead has no city',
      reason: `Lead ${id} (${lead.business_name || 'unnamed'}) has no city; cannot search Google Places`,
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: id, business_name: lead.business_name, error: 'Lead has no city' },
    };
  }

  if (!lead.business_cat || !String(lead.business_cat).trim()) {
    return {
      agent: 'market_research',
      intent: 'market_research',
      classification: 'missing_category',
      leadId: id,
      research: null,
      error: 'Lead has no business category',
      reason: `Lead ${id} (${lead.business_name || 'unnamed'}) has no business category; cannot search Google Places`,
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: id, business_name: lead.business_name, error: 'Lead has no business category' },
    };
  }

  const city = String(lead.city).trim();
  const category = String(lead.business_cat).trim();

  // --- Check for existing research to avoid unnecessary API calls ---

  if (lead.research_summary && String(lead.research_summary).trim()) {
    let existing;
    try {
      existing = JSON.parse(lead.research_summary);
    } catch {
      // Corrupted JSON — treat as no existing research and re-search.
      existing = null;
    }

    if (existing && existing.research_timestamp) {
      return {
        agent: 'market_research',
        intent: 'market_research',
        classification: 'research_exists',
        leadId: id,
        research: existing,
        error: null,
        reason: `Research already exists for lead ${id}, last updated ${existing.research_timestamp}`,
        proposedActions: [],
        approvalRequired: false,
        metadata: {
          leadId: id,
          business_name: lead.business_name,
          existingResearchTimestamp: existing.research_timestamp,
          reused: true,
        },
      };
    }
  }

  // --- Search Google Places for nearby businesses in the same category ---

  let searchResult;
  try {
    searchResult = await searchGooglePlaces({
      city,
      category,
      page_size: MAX_PAGE_SIZE,
    });
  } catch (err) {
    const classification =
      err.code === 'missing_api_key' ? 'no_api_key' :
      err.code === 'invalid_api_key' ? 'invalid_api_key' :
      err.code === 'network_error' ? 'api_unavailable' :
      err.code === 'quota_exceeded' ? 'quota_exceeded' :
      'api_unavailable';

    return {
      agent: 'market_research',
      intent: 'market_research',
      classification,
      leadId: id,
      research: null,
      error: err.message,
      reason: `Google Places search failed for lead ${id} (${city}, ${category}): ${err.message}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: id,
        business_name: lead.business_name,
        city,
        category,
        error: err.message,
        error_code: err.code,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  const places = searchResult.results || [];

  // --- Build factual competitor summary (observed facts only, no AI interpretation) ---

  const competitors = places
    .filter((p) => p.place_id)
    .map((p) => ({
      place_id: p.place_id,
      name: p.name || '',
      address: p.address || '',
      phone: p.phone || '',
      rating: p.rating != null ? p.rating : null,
      user_rating_count: p.user_rating_count != null ? p.user_rating_count : null,
      website: p.website || '',
      google_maps_url: p.google_maps_url || '',
    }));

  const facts = [
    `Found ${places.length} ${category} in ${city} via Google Places Text Search.`,
    `Results and map data © Google.`,
    category === 'Cafés'
      ? 'Category query: "cafes in ' + city + '".'
      : `Category query: "${category.toLowerCase()} in ${city}".`,
  ].join(' ');

  const research = {
    category,
    location: city,
    competitor_count: places.length,
    competitors,
    facts,
    estimates: [], // No AI interpretation in this phase; leave empty.
    research_timestamp: new Date().toISOString(),
    research_source: 'google_places_text_search',
    attribution: searchResult.attribution || 'Results and map data © Google',
    storage_policy: searchResult.storage_policy || {
      place_ids: 'Place IDs may be retained subject to Google current terms.',
      other_fields: 'Other Google Places fields are transient and are not automatically written to the CRM.',
    },
  };

  // --- Store research summary against the lead ---

  let stored;
  try {
    stored = updateLeadResearch(id, JSON.stringify(research));
  } catch (err) {
    return {
      agent: 'market_research',
      intent: 'market_research',
      classification: 'storage_error',
      leadId: id,
      research,
      error: err.message,
      reason: `Failed to store research for lead ${id}: ${err.message}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: id,
        business_name: lead.business_name,
        city,
        category,
        error: err.message,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  return {
    agent: 'market_research',
    intent: 'market_research',
    classification: places.length > 0 ? 'research_complete' : 'no_results',
    leadId: id,
    research,
    error: null,
    reason: places.length > 0
      ? `Researched market for lead ${id} (${lead.business_name || 'unnamed'}): found ${places.length} ${category} in ${city}`
      : `Researched market for lead ${id} (${lead.business_name || 'unnamed'}): no ${category} found in ${city}`,
    proposedActions: [], // Research is informational — no actions proposed.
    approvalRequired: false,
    metadata: {
      leadId: id,
      business_name: lead.business_name,
      city,
      category,
      competitor_count: places.length,
      duration_ms: Date.now() - startTime,
    },
  };
}

/**
 * Read the stored research summary for a lead.
 * @param {string} leadId
 * @returns {Object|null} parsed research or null
 */
export function getResearchForLead(leadId) {
  if (!leadId) return null;
  const lead = readLead(leadId);
  if (!lead || !lead.research_summary) return null;
  try {
    return JSON.parse(lead.research_summary);
  } catch {
    return null;
  }
}
