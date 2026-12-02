import { readLead } from './leads.js';
import { readEnquiry } from './enquiries.js';
import { readConversation, findConversationByPhone } from './conversations.js';
import { updateEnquiry } from './enquiries.js';
import { getDb } from '../db/index.js';

/**
 * Phase 4.5 — Follow-up Coordination Agent.
 *
 * Schedules a follow-up date on an enquiry that has a real interaction
 * (existing conversation, enquiry status != 'new', or lead with outreach
 * activity). Follow-up is NOT scheduled on draft quotations — those are
 * not real customer interactions.
 *
 * Constraints:
 * - WhatsApp sending disabled, DRY_RUN enabled, paid AI disabled, scheduler disabled.
 * - Follow-up is informational — it sets follow_up_date on the enquiry for
 *   human review; it does not send messages or create outreach drafts.
 * - Does not modify whatsapp_opt_in, approved_for_outreach, suppression, or verified data.
 */

/**
 * Determine if a lead has real interactions (not just draft quotations).
 * @param {Object} lead
 * @returns {Object} { hasRealInteraction: boolean, reason: string|null }
 */
function hasRealInteraction(lead) {
  if (!lead) return { hasRealInteraction: false, reason: 'No lead provided' };

  // Check for existing conversations (real WhatsApp interactions).
  const db = getDb();
  const conversation = db
    .prepare(
      `SELECT id, status, created_at FROM conversations
       WHERE lead_id = ? AND status NOT IN ('draft', 'deleted')
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(lead.id);

  if (conversation) {
    return {
      hasRealInteraction: true,
      reason: null,
      interactionType: 'conversation',
      conversationId: conversation.id,
      conversationStatus: conversation.status,
    };
  }

  // Check for enquiries with status != 'new' (indicating real engagement).
  const enquiry = db
    .prepare(
      `SELECT id, enquiry_status, created_at FROM enquiries
       WHERE lead_id = ? AND enquiry_status != 'new'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(lead.id);

  if (enquiry) {
    return {
      hasRealInteraction: true,
      reason: null,
      interactionType: 'enquiry',
      enquiryId: enquiry.id,
      enquiryStatus: enquiry.enquiry_status,
    };
  }

  // Check lead's outreach_status for evidence of past outreach.
  const outreachStatus = lead.outreach_status;
  if (outreachStatus && outreachStatus !== 'new') {
    return {
      hasRealInteraction: true,
      reason: null,
      interactionType: 'outreach_status',
      outreachStatus,
    };
  }

  // Check for activity records (calls, meetings, etc.).
  const activity = db
    .prepare(
      `SELECT id, activity_type, activity_date FROM activity
       WHERE lead_id = ? AND activity_type NOT IN ('draft', 'import')
       ORDER BY activity_date DESC LIMIT 1`
    )
    .get(lead.id);

  if (activity) {
    return {
      hasRealInteraction: true,
      reason: null,
      interactionType: 'activity',
      activityId: activity.id,
      activityType: activity.activity_type,
      activityDate: activity.activity_date,
    };
  }

  return {
    hasRealInteraction: false,
    reason: 'No real interactions found (no conversations, no enquiries with status != new, no outreach activity, no activity records)',
  };
}

/**
 * Run follow-up coordination for a lead or enquiry.
 *
 * @param {Object} input - the target to coordinate follow-up for
 * @param {string} [input.leadId] - lead id (one of leadId or enquiryId required)
 * @param {string} [input.enquiryId] - enquiry id (one of leadId or enquiryId required)
 * @param {string} [input.followUpDate] - optional ISO date; defaults to 48h from now
 * @returns {Promise<Object>} coordination result with classification
 */
export async function runFollowupCoordinationAgent(input = {}) {
  const startTime = Date.now();

  const leadId = input.leadId ? String(input.leadId).trim() : '';
  const enquiryId = input.enquiryId ? String(input.enquiryId).trim() : '';
  const followUpDate = input.followUpDate
    ? new Date(input.followUpDate).toISOString()
    : new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(); // 48h default

  if (!leadId && !enquiryId) {
    return {
      agent: 'followup_coordination',
      intent: 'schedule_followup',
      classification: 'invalid_input',
      leadId: null,
      enquiryId: null,
      followUpDate,
      error: 'leadId or enquiryId is required',
      reason: 'A lead id or enquiry id is required to schedule follow-up',
      proposedActions: [],
      approvalRequired: false,
      metadata: { leadId: null, enquiryId: null, error: 'leadId or enquiryId is required' },
    };
  }

  let lead = null;
  let enquiry = null;

  if (enquiryId) {
    enquiry = readEnquiry(enquiryId);
    if (!enquiry) {
      return {
        agent: 'followup_coordination',
        intent: 'schedule_followup',
        classification: 'enquiry_not_found',
        leadId: null,
        enquiryId,
        followUpDate,
        error: `Enquiry not found: ${enquiryId}`,
        reason: `No enquiry exists with id ${enquiryId}`,
        proposedActions: [],
        approvalRequired: false,
        metadata: { leadId: null, enquiryId, error: `Enquiry not found: ${enquiryId}` },
      };
    }
    lead = readLead(enquiry.lead_id);
    if (!lead) {
      return {
        agent: 'followup_coordination',
        intent: 'schedule_followup',
        classification: 'lead_not_found',
        leadId: null,
        enquiryId,
        followUpDate,
        error: `Lead not found for enquiry ${enquiryId}`,
        reason: `Enquiry ${enquiryId} references a lead that no longer exists`,
        proposedActions: [],
        approvalRequired: false,
        metadata: { leadId: null, enquiryId, error: `Lead not found for enquiry ${enquiryId}` },
      };
    }
  } else {
    // leadId provided.
    lead = readLead(leadId);
    if (!lead) {
      return {
        agent: 'followup_coordination',
        intent: 'schedule_followup',
        classification: 'lead_not_found',
        leadId,
        enquiryId: null,
        followUpDate,
        error: `Lead not found: ${leadId}`,
        reason: `No lead exists with id ${leadId}`,
        proposedActions: [],
        approvalRequired: false,
        metadata: { leadId, enquiryId: null, error: `Lead not found: ${leadId}` },
      };
    }

    // Find the most recent enquiry for this lead (for follow-up scheduling).
    const db = getDb();
    enquiry = db
      .prepare(
        `SELECT id, enquiry_status, lead_id, customer_name, phone, product_type, quantity, follow_up_date
         FROM enquiries WHERE lead_id = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(leadId);
  }

  // Check for real interactions.
  const interaction = hasRealInteraction(lead);
  if (!interaction.hasRealInteraction) {
    return {
      agent: 'followup_coordination',
      intent: 'schedule_followup',
      classification: 'no_real_interaction',
      leadId: lead?.id || null,
      enquiryId: enquiry?.id || null,
      followUpDate,
      error: 'No real interactions found',
      reason: interaction.reason,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: lead?.id || null,
        enquiryId: enquiry?.id || null,
        business_name: lead?.business_name,
        interactionCheck: interaction,
        error: 'No real interactions found',
        duration_ms: Date.now() - startTime,
      },
    };
  }

  // Check if follow-up is already scheduled (within next 7 days).
  const existingFollowUp = enquiry?.follow_up_date
    ? new Date(enquiry.follow_up_date).getTime()
    : 0;
  const now = Date.now();
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const isAlreadyScheduled =
    existingFollowUp > now && existingFollowUp - now < sevenDays;

  if (isAlreadyScheduled) {
    return {
      agent: 'followup_coordination',
      intent: 'schedule_followup',
      classification: 'already_followup',
      leadId: lead?.id || null,
      enquiryId: enquiry?.id || null,
      followUpDate: enquiry?.follow_up_date || followUpDate,
      error: null,
      reason: `Follow-up already scheduled for enquiry ${enquiry?.id} on ${enquiry?.follow_up_date}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: lead?.id || null,
        enquiryId: enquiry?.id || null,
        business_name: lead?.business_name,
        existing_followup_date: enquiry?.follow_up_date,
        interactionType: interaction.interactionType,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  // Schedule follow-up on the enquiry.
  if (!enquiry) {
    return {
      agent: 'followup_coordination',
      intent: 'schedule_followup',
      classification: 'no_enquiry_for_followup',
      leadId: lead?.id || null,
      enquiryId: null,
      followUpDate,
      error: 'No enquiry found for this lead',
      reason: `Lead ${lead?.id} has real interactions but no enquiry to schedule follow-up on`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: lead?.id || null,
        enquiryId: null,
        business_name: lead?.business_name,
        interactionType: interaction.interactionType,
        error: 'No enquiry found for this lead',
        duration_ms: Date.now() - startTime,
      },
    };
  }

  let updated;
  try {
    updated = updateEnquiry(enquiry.id, { follow_up_date: followUpDate });
  } catch (err) {
    return {
      agent: 'followup_coordination',
      intent: 'schedule_followup',
      classification: 'followup_error',
      leadId: lead?.id || null,
      enquiryId: enquiry?.id || null,
      followUpDate,
      error: err.message,
      reason: `Failed to schedule follow-up on enquiry ${enquiry?.id}: ${err.message}`,
      proposedActions: [],
      approvalRequired: false,
      metadata: {
        leadId: lead?.id || null,
        enquiryId: enquiry?.id || null,
        business_name: lead?.business_name,
        error: err.message,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  return {
    agent: 'followup_coordination',
    intent: 'schedule_followup',
    classification: 'followup_scheduled',
    leadId: lead?.id || null,
    enquiryId: enquiry?.id || null,
    followUpDate,
    error: null,
    reason: `Follow-up scheduled for enquiry ${enquiry?.id} on ${followUpDate} (interaction type: ${interaction.interactionType})`,
    proposedActions: [],
    approvalRequired: false,
    metadata: {
      leadId: lead?.id || null,
      enquiryId: enquiry?.id || null,
      business_name: lead?.business_name,
      follow_up_date: followUpDate,
      interactionType: interaction.interactionType,
      enquiryStatus: enquiry?.enquiry_status,
      duration_ms: Date.now() - startTime,
    },
  };
}

/**
 * Read the follow-up status for an enquiry.
 * @param {string} enquiryId
 * @returns {Object|null}
 */
export function getFollowupForEnquiry(enquiryId) {
  if (!enquiryId) return null;
  const enquiry = readEnquiry(enquiryId);
  if (!enquiry) return null;
  const hasFollowUp = Boolean(enquiry.follow_up_date && enquiry.follow_up_date > new Date().toISOString());
  return {
    enquiryId: enquiry.id,
    enquiryStatus: enquiry.enquiry_status,
    followUpDate: enquiry.follow_up_date || null,
    hasFollowUp,
  };
}
