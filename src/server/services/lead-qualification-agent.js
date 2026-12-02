import { readLead, updateLeadQualification } from './leads.js';
import { scoreLeadQuality } from './leads.js';
import { getDb } from '../db/index.js';

/**
 * Phase 4.3 — Lead Qualification Agent.
 *
 * Computes a deterministic, configurable qualification score for an existing
 * lead using the existing scoreLeadQuality() function and stores the result
 * (label + reason JSON) against the lead. Read-only with respect to consent,
 * opt-in, suppression and outreach approval — never sends messages, creates
 * drafts, or makes paid AI calls.
 *
 * Constraints:
 * - WhatsApp sending disabled, DRY_RUN enabled, paid AI disabled, scheduler disabled.
 * - Qualification is a recommendation; the stored label is the deterministic
 *   output of scoreLeadQuality() and can be overwritten by later runs or manual review.
 * - Does not modify whatsapp_opt_in, approved_for_outreach, suppression, or verified data.
 */

const VALID_QUALIFICATIONS = ['high', 'medium', 'low', 'not_reviewed'];

/**
 * Run lead qualification for an existing lead.
 *
 * @param {string} leadId - the lead to qualify (required)
 * @returns {Promise<Object>} qualification result with classification
 */
export async function runLeadQualificationAgent(leadId) {
  const startTime = Date.now();

  if (!leadId || !String(leadId).trim()) {
    return {
      agent: 'lead_qualification',
      intent: 'lead_qualification',
      classification: 'invalid_input',
      leadId: null,
      qualification: null,
      error: 'leadId is required',
      reason: 'A lead id is required to run lead qualification',
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: null, error: 'leadId is required' },
    };
  }

  const id = String(leadId).trim();
  const lead = readLead(id);

  if (!lead) {
    return {
      agent: 'lead_qualification',
      intent: 'lead_qualification',
      classification: 'lead_not_found',
      leadId: id,
      qualification: null,
      error: `Lead not found: ${id}`,
      reason: `No lead exists with id ${id}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: id, error: `Lead not found: ${id}` },
    };
  }

  // Compute deterministic score using existing scoreLeadQuality().
  const quality = scoreLeadQuality(lead);

  // Map score to qualification label.
  const label = quality.label.toLowerCase(); // 'High' -> 'high', etc.
  const validLabel = VALID_QUALIFICATIONS.includes(label) ? label : 'not_reviewed';

  const reasonPayload = {
    score: quality.score,
    label: quality.label,
    reasons: quality.reasons,
    suppressed: quality.suppressed,
    duplicate: quality.duplicate,
    outreach_ready: quality.outreach_ready,
    computed_at: new Date().toISOString(),
    source: 'deterministic_score_lead_quality',
  };

  // Store qualification + reason on the lead.
  let stored;
  try {
    stored = updateLeadQualification(id, validLabel, JSON.stringify(reasonPayload));
  } catch (err) {
    return {
      agent: 'lead_qualification',
      intent: 'lead_qualification',
      classification: 'storage_error',
      leadId: id,
      qualification: { score: quality.score, label: quality.label, reasons: quality.reasons },
      error: err.message,
      reason: `Failed to store qualification for lead ${id}: ${err.message}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: id,
        business_name: lead.business_name,
        score: quality.score,
        label: quality.label,
        error: err.message,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  return {
    agent: 'lead_qualification',
    intent: 'lead_qualification',
    classification: 'qualification_complete',
    leadId: id,
    qualification: {
      score: quality.score,
      label: quality.label,
      reasons: quality.reasons,
      suppressed: quality.suppressed,
      duplicate: quality.duplicate,
      outreach_ready: quality.outreach_ready,
    },
    error: null,
    reason: `Qualified lead ${id} (${lead.business_name || 'unnamed'}): score ${quality.score}, label ${quality.label}`,
    proposedActions: [], // Qualification is stored directly; no actions proposed.
    approvalRequired: false,
    metadata: {
      leadId: id,
      business_name: lead.business_name,
      score: quality.score,
      label: quality.label,
      duration_ms: Date.now() - startTime,
    },
  };
}

/**
 * Read the stored qualification for a lead.
 * @param {string} leadId
 * @returns {Object|null} parsed qualification or null
 */
export function getQualificationForLead(leadId) {
  if (!leadId) return null;
  const lead = readLead(leadId);
  if (!lead) return null;
  const qualification = lead.lead_qualification || 'not_reviewed';
  const reason = lead.lead_qualification_reason ? tryParse(lead.lead_qualification_reason) : null;
  return { qualification, reason };
}

function tryParse(json) {
  try { return JSON.parse(json); } catch { return null; }
}
