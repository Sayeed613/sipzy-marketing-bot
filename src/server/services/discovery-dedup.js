import { getDb } from '../db/index.js';
import { createLead, readLead, listLeads } from './leads.js';
import { findCustomerByPhone, upsertCustomer, readCustomer } from './customers.js';
import { findSuppressionForContact, normalizePhone } from './suppressions.js';
import { randomUUID } from 'node:crypto';

/**
 * Phase 4.1 — Lead Discovery helpers.
 *
 * Responsibilities:
 * - Deduplicate by Google Places place_id (absolute dedup key).
 * - Create leads with lead_source='google_places', no WhatsApp consent.
 * - Enrich existing customers without overwriting verified data.
 * - Flag missing-phone and suppressed contacts.
 *
 * No WhatsApp consent is ever created. No approved_for_outreach is ever set.
 * No verified customer data is ever overwritten.
 */

/**
 * Check if a place_id already has a lead.
 * @param {string} placeId
 * @returns {Object|null} existing lead row or null
 */
export function findLeadByPlaceId(placeId) {
  if (!placeId) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM leads WHERE place_id = ?').get(placeId);
  return row || null;
}

/**
 * Check if a normalized phone already has a lead (for duplicate flagging, not blocking).
 * @param {string} normalizedPhone
 * @returns {Array} matching leads (may be empty)
 */
export function findLeadsByPhone(normalizedPhone) {
  if (!normalizedPhone) return [];
  const db = getDb();
  return db.prepare('SELECT * FROM leads WHERE normalized_phone = ?').all(normalizedPhone);
}

/**
 * Create a lead from a Google Places place.
 * - Deduplicates by place_id (returns existing lead if place_id exists).
 * - Sets lead_source='google_places', verification_status='unverified',
 *   approved_for_outreach=0, whatsapp_opt_in=0.
 * - Never creates WhatsApp consent.
 *
 * @param {Object} place - normalized place object from googlePlaces.js
 * @param {string} city - search city
 * @returns {Object} { lead, created: true/false, duplicate: true/false, existingLead: Object|null }
 */
export function createDiscoveredLead(place, city) {
  const placeId = place.place_id;
  if (!placeId) {
    throw new Error('createDiscoveredLead: place_id is required');
  }

  // Absolute dedup by place_id.
  const existing = findLeadByPlaceId(placeId);
  if (existing) {
    return { lead: existing, created: false, duplicate: true, existingLead: existing };
  }

  const businessName = place.name || '';
  const normalizedPhone = place.normalized_phone || '';
  const phone = place.phone || '';

  // Check for CRM matches (existing leads with same phone or name+city).
  // This is for flagging, not blocking.
  const crmMatches = findCrmMatches({ businessName, normalizedPhone, city });

  const lead = createLead({
    id: randomUUID(),
    business_name: businessName,
    business_cat: place.category || '',
    contact_person: '',
    email: '',
    phone: phone,
    city: city || '',
    address: place.address || '',
    website: place.website || '',
    lead_source: 'google_places',
    permission_notes: 'Saved from Google Places discovery. No WhatsApp consent implied.',
    outreach_status: 'new',
    lead_qualification: 'not_reviewed',
    verification_status: 'unverified',
    website_verified: 0,
    phone_verified: normalizedPhone ? 1 : 0,
    address_verified: 0,
    business_active: place.business_status === 'OPERATIONAL' ? 1 : null,
    verification_source: 'google_places_api',
    verification_notes: `Discovered via Google Places ${placeId}`,
    place_id: placeId,
    approved_for_outreach: 0,
    approved_by: '',
    approved_at: null,
    whatsapp_opt_in: 0,
    whatsapp_permission_source: '',
    whatsapp_opt_in_at: null,
  });

  return {
    lead,
    created: true,
    duplicate: false,
    existingLead: null,
    crmMatches,
  };
}

/**
 * Enrich an existing customer from a Google Places place.
 * ONLY updates fields that are currently empty.
 * NEVER overwrites verified customer data.
 *
 * @param {Object} customer - existing customer row
 * @param {Object} place - normalized place object
 * @returns {Object|null} updated customer or null if no enrichment needed
 */
export function enrichCustomerFromPlace(customer, place) {
  if (!customer) return null;

  const updates = {};
  let changed = false;

  // Only enrich if the field is currently empty.
  if (!customer.business_name && place.name) {
    updates.business_name = place.name;
    changed = true;
  }
  if (!customer.business_category && place.category) {
    updates.business_category = place.category;
    changed = true;
  }
  // Link to the discovery lead if provided.
  if (place.lead_id) {
    updates.lead_id = place.lead_id;
    changed = true;
  }

  if (!changed) return null;

  // Use updateCustomerMemory or a direct update.
  // We use a lightweight direct update to avoid overwriting other fields.
  const db = getDb();
  const now = new Date().toISOString();
  const setClauses = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
  db.prepare(`UPDATE customers SET ${setClauses}, updated_at = ? WHERE id = ?`).run(
    ...Object.values(updates),
    now,
    customer.id
  );

  return readCustomer(customer.id);
}

/**
 * Find CRM matches for a place (name or phone).
 * Reuses logic from googlePlaces.js findCrmMatches but returns structured result.
 *
 * @param {Object} params
 * @param {string} params.businessName
 * @param {string} params.normalizedPhone
 * @param {string} params.city
 * @returns {Object} { existingLeadIds, existingCustomerIds, suppressed, suppressionIds }
 */
export function findCrmMatches({ businessName, normalizedPhone, city }) {
  const db = getDb();
  const existingLeadIds = [];

  const leads = listLeads();
  for (const lead of leads) {
    const sameName =
      businessName &&
      String(lead.business_name || '').trim().toLowerCase() === businessName.toLowerCase() &&
      city &&
      String(lead.city || '').trim().toLowerCase() === city.toLowerCase();
    const samePhone = normalizedPhone && normalizePhone(lead.phone) === normalizedPhone;
    if (sameName || samePhone) {
      existingLeadIds.push(lead.id);
    }
  }

  const existingCustomerIds = [];
  if (normalizedPhone) {
    const customer = findCustomerByPhone(normalizedPhone);
    if (customer) {
      existingCustomerIds.push(customer.id);
    }
  }

  const suppression = normalizedPhone ? findSuppressionForContact({ phone: normalizedPhone }) : null;

  return {
    existingLeadIds,
    existingCustomerIds,
    suppressed: Boolean(suppression),
    suppressionIds: suppression ? [suppression.id] : [],
  };
}

/**
 * Build a normalized place object from a Google Places search result.
 * This mirrors normalizePlace from googlePlaces.js but returns only the fields
 * we need for discovery (no attribution, no crm_matches — we compute those separately).
 *
 * @param {Object} place - raw Google Places result
 * @param {string} category - business category
 * @returns {Object} normalized place
 */
export function normalizePlaceForDiscovery(place, category) {
  // Handle both raw Google Places results (with .id, .displayName.text)
  // and already-normalized results from searchGooglePlaces (with .place_id, .name).
  return {
    place_id: String(place.place_id || place.id || '').trim(),
    name: String(place.name || place.displayName?.text || '').trim(),
    category: category || '',
    phone: String(place.phone || place.nationalPhoneNumber || '').trim(),
    normalized_phone: normalizePhone(place.nationalPhoneNumber || place.phone || ''),
    address: String(place.address || place.formattedAddress || '').trim(),
    website: String(place.website || place.websiteUri || '').trim(),
    business_status: place.business_status || place.businessStatus ? String(place.business_status || place.businessStatus) : null,
  };
}
