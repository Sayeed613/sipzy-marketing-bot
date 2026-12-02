import { Router } from 'express';
import { runLeadDiscoveryAgent } from '../services/lead-discovery-agent.js';
import { runMarketResearchAgent, getResearchForLead } from '../services/market-research-agent.js';
import { runLeadQualificationAgent, getQualificationForLead } from '../services/lead-qualification-agent.js';
import { runOutreachDraftingAgent } from '../services/outreach-drafting-agent.js';
import { runFollowupCoordinationAgent, getFollowupForEnquiry } from '../services/followup-coordination-agent.js';
import { enqueueTask } from '../services/task-engine.js';
import { listLeads, readLead } from '../services/leads.js';
import { validateLead } from '../services/leads.js';
import { listCustomers } from '../services/customers.js';

const router = Router();

// ── Lead Discovery ──────────────────────────────────────────────────────────

/**
 * POST /api/v3/outbound/discover
 * Trigger a lead discovery agent run.
 * Creates a task; the task runner executes the agent which creates leads.
 *
 * Protected by global requireAuth middleware. Required role: sales or admin.
 */
router.post('/discover', async (req, res) => {
  try {
    const { city, category, limit, externalId } = req.body || {};

    if (!city || !String(city).trim()) {
      return res.status(400).json({ error: 'city is required', code: 'missing_city' });
    }
    if (!category || !String(category).trim()) {
      return res.status(400).json({ error: 'category is required', code: 'missing_category' });
    }

    const normCity = String(city).trim();
    const normCategory = String(category).trim();
    const normLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const normExternalId = String(externalId || '').trim() || null;

    // Create a lead_discovery task.
    const task = enqueueTask({
      task_type: 'lead_discovery',
      task_subtype: 'discover',
      idempotency_key: normExternalId || `discover:${normCity}:${normCategory}:${Date.now()}`,
      payload: {
        city: normCity,
        category: normCategory,
        limit: normLimit,
        externalId: normExternalId,
      },
      metadata: {
        city: normCity,
        category: normCategory,
        externalId: normExternalId,
      },
    });

    return res.status(202).json({
      task_id: task.id,
      task_type: task.task_type,
      task_subtype: task.task_subtype,
      status: task.status,
      payload: task.payload,
      created_at: task.created_at,
      message: 'Discovery task accepted. Run executeTask to process.',
    });
  } catch (err) {
    console.error('[outbound/discover] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Lead Listing ────────────────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/leads
 * List leads with optional filters.
 * Requires role: sales, admin, or viewer.
 */
router.get('/leads', (req, res) => {
  try {
    const { city, category, qualification, verification_status, status, search, limit = 100, offset = 0 } = req.query;

    const filters = {};
    if (city) filters.city = String(city);
    if (category) filters.category = String(category);
    if (qualification) filters.qualification = String(qualification);
    if (verification_status) filters.verification_status = String(verification_status);
    if (status) filters.status = String(status);
    if (search) filters.search = String(search);

    const allLeads = listLeads(filters);
    const start = Number(offset) || 0;
    const count = Math.max(1, Math.min(500, Number(limit) || 100));
    const page = allLeads.slice(start, start + count);

    return res.json({
      leads: page,
      total: allLeads.length,
      offset: start,
      limit: count,
    });
  } catch (err) {
    console.error('[outbound/leads] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Lead Detail ──────────────────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/leads/:id
 * Get a single lead by id.
 * Requires role: sales, admin, or viewer.
 */
router.get('/leads/:id', (req, res) => {
  try {
    const lead = readLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found', code: 'not_found' });
    return res.json({ lead });
  } catch (err) {
    console.error('[outbound/leads/:id] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Market Research ──────────────────────────────────────────────────────────

/**
 * POST /api/v3/outbound/leads/:id/research
 * Enqueue a market research task for an existing lead.
 * The task runner executes runMarketResearchAgent which searches Google Places
 * for nearby businesses in the lead's category and stores a factual research
 * summary. Read-only: never modifies consent, opt-in, suppression, or approval.
 *
 * Protected by global requireAuth middleware. Required role: sales or admin.
 */
router.post('/leads/:id/research', (req, res) => {
  try {
    const leadId = req.params.id;
    if (!leadId || !String(leadId).trim()) {
      return res.status(400).json({ error: 'lead id is required', code: 'missing_lead_id' });
    }

    const lead = readLead(leadId);
    if (!lead) {
      return res.status(404).json({ error: 'Lead not found', code: 'not_found' });
    }

    // Validate that research can actually run.
    if (!lead.city || !String(lead.city).trim()) {
      return res.status(400).json({
        error: 'Lead has no city; cannot search Google Places',
        code: 'missing_location',
        lead_id: leadId,
        business_name: lead.business_name,
      });
    }
    if (!lead.business_cat || !String(lead.business_cat).trim()) {
      return res.status(400).json({
        error: 'Lead has no business category; cannot search Google Places',
        code: 'missing_category',
        lead_id: leadId,
        business_name: lead.business_name,
      });
    }

    // Idempotent: one research task per lead. If a terminal task exists,
    // return it without creating a duplicate.
    const idempotencyKey = `research:${leadId}`;
    const existingTask = enqueueTask({
      idempotencyKey,
      agentType: 'market_research',
      taskSubtype: 'research',
      targetType: 'lead',
      targetId: leadId,
      payload: {
        leadId,
        city: lead.city,
        category: lead.business_cat,
      },
      priority: 0,
      maxAttempts: 3,
      timeoutMs: 60000,
      abandonAfterMs: 180000,
    });

    // If research already exists on the lead and no pending task, the
    // enqueue returns the existing terminal task — that's fine, no duplicate.

    return res.status(202).json({
      task_id: existingTask.id,
      task_type: existingTask.agent_type,
      task_subtype: existingTask.task_subtype,
      status: existingTask.status,
      lead_id: leadId,
      city: lead.city,
      category: lead.business_cat,
      payload: existingTask.payload,
      created_at: existingTask.created_at,
      message: existingTask.status === 'completed'
        ? 'Research already completed for this lead. Fetch lead detail to see results.'
        : 'Research task accepted. Run executeTask to process.',
    });
  } catch (err) {
    console.error('[outbound/leads/:id/research] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * GET /api/v3/outbound/leads/:id/research
 * Read the stored market research summary for a lead.
 * Returns the parsed research object, or 404 if none exists.
 *
 * Protected by global requireAuth middleware. Required role: sales, admin, or viewer.
 */
router.get('/leads/:id/research', (req, res) => {
  try {
    const leadId = req.params.id;
    if (!leadId || !String(leadId).trim()) {
      return res.status(400).json({ error: 'lead id is required', code: 'missing_lead_id' });
    }

    const research = getResearchForLead(leadId);
    if (!research) {
      return res.status(404).json({ error: 'No research found for this lead', code: 'not_found' });
    }

    return res.json({ lead_id: leadId, research });
  } catch (err) {
    console.error('[outbound/leads/:id/research] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Lead Qualification ────────────────────────────────────────────────────────

/**
 * POST /api/v3/outbound/leads/:id/qualify
 * Enqueue a lead qualification task for an existing lead.
 * The task runner executes runLeadQualificationAgent which computes a
 * deterministic score via scoreLeadQuality() and stores lead_qualification
 * + lead_qualification_reason on the lead. Read-only: never modifies consent,
 * opt-in, suppression, or outreach approval.
 *
 * Protected by global requireAuth middleware. Required role: sales or admin.
 */
router.post('/leads/:id/qualify', (req, res) => {
  try {
    const leadId = req.params.id;
    if (!leadId || !String(leadId).trim()) {
      return res.status(400).json({ error: 'lead id is required', code: 'missing_lead_id' });
    }

    const lead = readLead(leadId);
    if (!lead) {
      return res.status(404).json({ error: 'Lead not found', code: 'not_found' });
    }

    // Idempotent: one qualification task per lead.
    const idempotencyKey = `qualify:${leadId}`;
    const existingTask = enqueueTask({
      idempotencyKey,
      agentType: 'lead_qualification',
      taskSubtype: 'qualify',
      targetType: 'lead',
      targetId: leadId,
      payload: {
        leadId,
        business_name: lead.business_name,
        business_cat: lead.business_cat,
        city: lead.city,
      },
      priority: 0,
      maxAttempts: 3,
      timeoutMs: 60000,
      abandonAfterMs: 180000,
    });

    return res.status(202).json({
      task_id: existingTask.id,
      task_type: existingTask.agent_type,
      task_subtype: existingTask.task_subtype,
      status: existingTask.status,
      lead_id: leadId,
      payload: existingTask.payload,
      created_at: existingTask.created_at,
      message: existingTask.status === 'completed'
        ? 'Qualification already completed for this lead. Fetch lead detail to see results.'
        : 'Qualification task accepted. Run executeTask to process.',
    });
  } catch (err) {
    console.error('[outbound/leads/:id/qualify] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Outreach Drafting (draft quotations only, no send) ───────────────────────

/**
 * POST /api/v3/outbound/leads/:id/draft-quotation
 * Create a draft quotation for an existing lead.
 * The quotation is stored with status='draft' and is never sent.
 * Read-only: never modifies consent, opt-in, suppression, or outreach approval.
 *
 * Protected by global requireAuth middleware. Required role: sales or admin.
 */
router.post('/leads/:id/draft-quotation', (req, res) => {
  try {
    const leadId = req.params.id;
    if (!leadId || !String(leadId).trim()) {
      return res.status(400).json({ error: 'lead id is required', code: 'missing_lead_id' });
    }

    const lead = readLead(leadId);
    if (!lead) {
      return res.status(404).json({ error: 'Lead not found', code: 'not_found' });
    }

    if (!lead.business_name || !String(lead.business_name).trim()) {
      return res.status(400).json({
        error: 'Lead has no business name; cannot draft quotation',
        code: 'missing_business_name',
      });
    }

    // Idempotent: one draft per lead+enquiry combo.
    const idempotencyKey = `draft:${leadId}:${req.body.enquiryId || 'none'}`;
    const existingTask = enqueueTask({
      idempotencyKey,
      agentType: 'outreach_drafting',
      taskSubtype: 'draft_quotation',
      targetType: 'lead',
      targetId: leadId,
      payload: {
        leadId,
        business_name: lead.business_name,
        business_cat: lead.business_cat,
        enquiry_id: req.body.enquiryId || null,
        conversation_id: req.body.conversationId || null,
        product_type: req.body.productType || lead.business_cat || '',
        notes: req.body.notes || `Draft quotation prepared by SIPZY outreach drafting agent for ${lead.business_name}. Prices to be confirmed by the SIPZY team.`,
      },
      priority: 0,
      maxAttempts: 3,
      timeoutMs: 60000,
      abandonAfterMs: 180000,
    });

    return res.status(202).json({
      task_id: existingTask.id,
      task_type: existingTask.agent_type,
      task_subtype: existingTask.task_subtype,
      status: existingTask.status,
      lead_id: leadId,
      payload: existingTask.payload,
      created_at: existingTask.created_at,
      message: existingTask.status === 'completed'
        ? 'Draft quotation already created for this lead. Check quotations for the result.'
        : 'Draft quotation task accepted. Run executeTask to process.',
    });
  } catch (err) {
    console.error('[outbound/leads/:id/draft-quotation] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Follow-up Coordination (follow-up only on real interactions) ────────────────

/**
 * POST /api/v3/outbound/leads/:id/schedule-followup
 * Enqueue a follow-up coordination task for an existing lead.
 * The agent checks for real interactions (conversations, enquiries with
 * status != 'new', outreach activity) and schedules follow_up_date on the
 * enquiry only if real interactions exist. Draft quotations are NOT
 * considered real interactions.
 *
 * Protected by global requireAuth middleware. Required role: sales or admin.
 */
router.post('/leads/:id/schedule-followup', (req, res) => {
  try {
    const leadId = req.params.id;
    if (!leadId || !String(leadId).trim()) {
      return res.status(400).json({ error: 'lead id is required', code: 'missing_lead_id' });
    }

    const lead = readLead(leadId);
    if (!lead) {
      return res.status(404).json({ error: 'Lead not found', code: 'not_found' });
    }

    const idempotencyKey = `followup:lead:${leadId}`;
    const existingTask = enqueueTask({
      idempotencyKey,
      agentType: 'followup_coordination',
      taskSubtype: 'schedule_followup',
      targetType: 'lead',
      targetId: leadId,
      payload: {
        leadId,
        business_name: lead.business_name,
        follow_up_date: req.body.followUpDate || new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      },
      priority: 0,
      maxAttempts: 3,
      timeoutMs: 60000,
      abandonAfterMs: 180000,
    });

    return res.status(202).json({
      task_id: existingTask.id,
      task_type: existingTask.agent_type,
      task_subtype: existingTask.task_subtype,
      status: existingTask.status,
      lead_id: leadId,
      payload: existingTask.payload,
      created_at: existingTask.created_at,
      message: existingTask.status === 'completed'
        ? 'Follow-up coordination already processed for this lead. Check enquiries for follow_up_date.'
        : 'Follow-up coordination task accepted. Run executeTask to process.',
    });
  } catch (err) {
    console.error('[outbound/leads/:id/schedule-followup] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * POST /api/v3/outbound/enquiries/:id/schedule-followup
 * Enqueue a follow-up coordination task for an existing enquiry.
 * The agent checks the enquiry's lead for real interactions and schedules
 * follow_up_date on the enquiry only if real interactions exist.
 *
 * Protected by global requireAuth middleware. Required role: sales or admin.
 */
router.post('/enquiries/:id/schedule-followup', async (req, res) => {
  try {
    const enquiryId = req.params.id;
    if (!enquiryId || !String(enquiryId).trim()) {
      return res.status(400).json({ error: 'enquiry id is required', code: 'missing_enquiry_id' });
    }

    const { readEnquiry } = await import('../services/enquiries.js');
    const enquiry = readEnquiry(enquiryId);
    if (!enquiry) {
      return res.status(404).json({ error: 'Enquiry not found', code: 'not_found' });
    }

    const idempotencyKey = `followup:enquiry:${enquiryId}`;
    const existingTask = enqueueTask({
      idempotencyKey,
      agentType: 'followup_coordination',
      taskSubtype: 'schedule_followup',
      targetType: 'enquiry',
      targetId: enquiryId,
      payload: {
        enquiryId,
        lead_id: enquiry.lead_id,
        follow_up_date: req.body.followUpDate || new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      },
      priority: 0,
      maxAttempts: 3,
      timeoutMs: 60000,
      abandonAfterMs: 180000,
    });

    return res.status(202).json({
      task_id: existingTask.id,
      task_type: existingTask.agent_type,
      task_subtype: existingTask.task_subtype,
      status: existingTask.status,
      enquiry_id: enquiryId,
      payload: existingTask.payload,
      created_at: existingTask.created_at,
      message: existingTask.status === 'completed'
        ? 'Follow-up coordination already processed for this enquiry. Check enquiry for follow_up_date.'
        : 'Follow-up coordination task accepted. Run executeTask to process.',
    });
  } catch (err) {
    console.error('[outbound/enquiries/:id/schedule-followup] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

export default router;
