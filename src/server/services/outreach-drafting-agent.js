import { readLead } from './leads.js';
import { createQuotation } from './quotations.js';
import { getDb } from '../db/index.js';

/**
 * Phase 4.4 — Outreach Drafting Agent.
 *
 * Creates a draft quotation for an existing lead. The quotation is stored
 * with status='draft' and is never sent. Read-only with respect to consent,
 * opt-in, suppression and outreach approval.
 *
 * Constraints:
 * - WhatsApp sending disabled, DRY_RUN enabled, paid AI disabled, scheduler disabled.
 * - Draft quotations are informational — they require human review before any
 *   further action (e.g. price confirmation, conversion to order).
 * - Does not modify whatsapp_opt_in, approved_for_outreach, suppression, or verified data.
 */

/**
 * Run outreach drafting for an existing lead.
 * Creates a draft quotation if one does not already exist for this lead+enquiry combo.
 *
 * @param {string} leadId - the lead to draft for (required)
 * @param {Object} [options] - optional context
 * @param {string} [options.enquiryId] - optional enquiry id to link the quotation to
 * @param {string} [options.conversationId] - optional conversation id
 * @param {string} [options.productType] - optional product type override
 * @param {string} [options.cupSize] - optional cup size override
 * @param {number} [options.quantity] - optional quantity override
 * @param {string} [options.notes] - optional notes for the quotation
 * @returns {Promise<Object>} drafting result with classification
 */
export async function runOutreachDraftingAgent(leadId, options = {}) {
  const startTime = Date.now();

  if (!leadId || !String(leadId).trim()) {
    return {
      agent: 'outreach_drafting',
      intent: 'draft_quotation',
      classification: 'invalid_input',
      leadId: null,
      quotationId: null,
      error: 'leadId is required',
      reason: 'A lead id is required to draft a quotation',
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: null, error: 'leadId is required' },
    };
  }

  const id = String(leadId).trim();
  const lead = readLead(id);

  if (!lead) {
    return {
      agent: 'outreach_drafting',
      intent: 'draft_quotation',
      classification: 'lead_not_found',
      leadId: id,
      quotationId: null,
      error: `Lead not found: ${id}`,
      reason: `No lead exists with id ${id}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: id, error: `Lead not found: ${id}` },
    };
  }

  // Business name is required for a meaningful quotation draft.
  if (!lead.business_name || !String(lead.business_name).trim()) {
    return {
      agent: 'outreach_drafting',
      intent: 'draft_quotation',
      classification: 'missing_business_name',
      leadId: id,
      quotationId: null,
      error: 'Lead has no business name',
      reason: `Cannot draft quotation for lead ${id}: missing business_name`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: id,
        business_name: lead.business_name,
        business_cat: lead.business_cat,
        error: 'Lead has no business name',
        duration_ms: Date.now() - startTime,
      },
    };
  }

  // Check for existing draft quotation for this lead (with optional enquiry link).
  const db = getDb();
  const existingQuotation = db
    .prepare(
      `SELECT id, status, created_at FROM quotations
       WHERE lead_id = ? AND status = 'draft'
       ${options.enquiryId ? 'AND enquiry_id = ?' : ''}
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(options.enquiryId ? [id, options.enquiryId] : [id]);

  if (existingQuotation) {
    return {
      agent: 'outreach_drafting',
      intent: 'draft_quotation',
      classification: 'draft_exists',
      leadId: id,
      quotationId: existingQuotation.id,
      error: null,
      reason: `Draft quotation already exists for lead ${id}: ${existingQuotation.id}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: id,
        business_name: lead.business_name,
        existing_quotation_id: existingQuotation.id,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  // Create draft quotation.
  // Only use product_type if it's a valid value (Hot or Cold); otherwise leave empty.
  const validProductTypes = ['Hot', 'Cold'];
  const requestedProduct = options.productType || lead.business_cat || '';
  const productType = validProductTypes.includes(requestedProduct) ? requestedProduct : '';
  const cupSize = options.cupSize || '';
  const quantity = Number.isFinite(options.quantity) ? options.quantity : 0;
  const notes = options.notes || `Draft quotation prepared by SIPZY outreach drafting agent for ${lead.business_name}. Prices to be confirmed by the SIPZY team.`;

  let quotation;
  try {
    quotation = createQuotation({
      lead_id: id,
      enquiry_id: options.enquiryId || null,
      conversation_id: options.conversationId || null,
      product_type: productType,
      cup_size: cupSize,
      quantity,
      status: 'draft',
      notes,
    });
  } catch (err) {
    return {
      agent: 'outreach_drafting',
      intent: 'draft_quotation',
      classification: 'draft_creation_error',
      leadId: id,
      quotationId: null,
      error: err.message,
      reason: `Failed to create draft quotation for lead ${id}: ${err.message}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: id,
        business_name: lead.business_name,
        error: err.message,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  return {
    agent: 'outreach_drafting',
    intent: 'draft_quotation',
    classification: 'draft_created',
    leadId: id,
    quotationId: quotation.id,
    error: null,
    reason: `Draft quotation created for lead ${id} (${lead.business_name}): ${quotation.id}`,
    proposedActions: [],
    approvalRequired: false,
    metadata: {
      leadId: id,
      business_name: lead.business_name,
      product_type: productType,
      cup_size: cupSize,
      quantity,
      quotation_id: quotation.id,
      duration_ms: Date.now() - startTime,
    },
  };
}
