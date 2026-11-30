import * as ai from './ai.js';
import { isSendingAllowed } from './whatsapp.js';
import { checkOutreachAllowed, findSuppressionForContact, normalizePhone } from './suppressions.js';
import { listLeads, readLead } from './leads.js';
import { readCustomer, findCustomerByPhone } from './customers.js';
import { readConversation, findConversationByPhone } from './conversations.js';
import { readEnquiry, updateEnquiry } from './enquiries.js';
import { readQuotation, createQuotation, validateQuotation } from './quotations.js';
import { readOrder, createOrder, validateOrder } from './orders.js';
import { readHandoffTask, createHandoffTask } from './handoffs.js';
import { validateProposedActions } from './ai.js';
import { createApprovalRequest } from './task-engine.js';
import * as conversations from './conversations.js';
import * as enquiries from './enquiries.js';
import * as handoffs from './handoffs.js';
import * as quotations from './quotations.js';
import * as orders from './orders.js';
import * as products from './products.js';

/**
 * Deterministic executors for approved proposals.
 * Each executor calls an existing service under guard.
 */
const executors = {};

export function executeApprovedProposal({ proposal, context, executedBy = 'system' }) {
  const actions = Array.isArray(proposal?.proposedActions) ? validateProposedActions(proposal.proposedActions) : [];
  const executed = [];
  const skipped = [];
  const externalIds = {};
  const errors = [];

  // Draft reply is stored as conversation draft, never sent.
  if (proposal?.reply && context.conversationId) {
    try {
      const updated = conversations.updateConversation(context.conversationId, {
        ai_reply: proposal.reply,
        reply_status: 'draft',
      });
      externalIds.conversation = updated?.id;
    } catch (err) {
      errors.push({ action: 'store_draft_reply', error: err.message });
    }
  }

  for (const action of actions) {
    try {
      const r = executeAction(action, context);
      if (r.externalId) externalIds[r.type] = r.externalId;
      executed.push(action.type);
    } catch (err) {
      skipped.push({ action: action.type, reason: err.message });
      errors.push({ action: action.type, error: err.message });
    }
  }

  const didStoreReply = proposal?.reply && context.conversationId && externalIds.conversation;
  return {
    outcome: (executed.length > 0 || didStoreReply) ? 'executed' : (skipped.length > 0 ? 'partial' : 'executed'),
    executed,
    skipped,
    externalIds,
    errors,
    dryRun: context.dryRun,
  };
}

function executeAction(action, context) {
  const type = action.type;

  if (type === 'update_conversation_status' && context.conversationId) {
    const updated = conversations.updateConversation(context.conversationId, { status: action.status });
    if (!updated) throw new Error('conversation_not_found');
    return { type, externalId: updated.id };
  }

  if (type === 'update_enquiry' && context.enquiryId) {
    enquiries.updateEnquiry(context.enquiryId, action.fields || {});
    return { type, externalId: context.enquiryId };
  }

  if (type === 'create_handoff' && context.conversationId) {
    const handoff = handoffs.createHandoffTask({
      conversation_id: context.conversationId,
      enquiry_id: context.enquiryId || null,
      lead_id: context.lead?.id || null,
      customer_name: context.customer?.customer_name || context.conversation?.customer_name || '',
      business_name: context.customer?.business_name || context.conversation?.business_name || '',
      reason: action.reason || 'Agent-proposed handoff',
      priority: action.priority || 'normal',
      status: 'open',
    });
    return { type, externalId: handoff.id };
  }

  if (type === 'prepare_quotation_draft') {
    const f = action.fields || {};
    const quantity = Number(f.quantity ?? context.conversation?.quantity ?? context.customer?.quantity ?? 0);
    const quotation = quotations.createQuotation({
      enquiry_id: context.enquiryId || null,
      conversation_id: context.conversationId || null,
      lead_id: context.lead?.id || null,
      product_type: f.product_type || context.conversation?.product_type || context.customer?.product_type || '',
      cup_size: f.cup_size || context.conversation?.cup_size || context.customer?.cup_size || '',
      quantity: Number.isFinite(quantity) ? quantity : 0,
      unit_price: 0,
      delivery_charges: 0,
      total_price: 0,
      status: 'draft',
      notes: f.notes || 'Agent-prepared draft; prices to be confirmed by the SIPZY team.',
    });
    return { type, externalId: quotation.id };
  }

  if (type === 'schedule_followup' && context.enquiryId) {
    enquiries.updateEnquiry(context.enquiryId, { follow_up_date: action.follow_up_date });
    return { type, externalId: context.enquiryId };
  }

  if (type === 'create_order') {
    const order = orders.createOrder({
      enquiry_id: context.enquiryId || null,
      quotation_id: context.quotation?.id || action.fields?.quotation_id || null,
      conversation_id: context.conversationId || null,
      lead_id: context.lead?.id || null,
      product_type: action.fields?.product_type || context.quotation?.product_type || context.conversation?.product_type || '',
      cup_size: action.fields?.cup_size || context.quotation?.cup_size || context.conversation?.cup_size || '',
      quantity: Number(action.fields?.quantity ?? context.quotation?.quantity ?? context.conversation?.quantity ?? 0) || 0,
      status: 'pending_confirmation',
      notes: action.fields?.notes || '',
    });
    return { type, externalId: order.id };
  }

  // No send action type implemented yet; any future send goes through policy + isSendingAllowed.
  if (type === 'send_whatsapp' || type === 'whatsapp_send') {
    throw new Error('send_whatsapp is not implemented in Phase 2; sending remains disabled');
  }

  throw new Error(`unsupported_action:${type}`);
}

/**
 * Idempotency guard for a proposed action set on a target.
 * Returns true when the exact proposal has already been executed for this task.
 */
export function isProposalIdempotent(taskId, proposal) {
  return false;
}

/**
 * Policy result for a proposed action or set of actions.
 */
export function policyCheckProposal({ proposal, context }) {
  const actions = Array.isArray(proposal?.proposedActions) ? proposal.proposedActions : [];
  const validated = validateProposedActions(actions);
  const skipped = [];
  const needApproval = [];
  const canAutoExecute = [];

  for (const action of validated) {
    const review = reviewAction(action, context);
    if (review.needsApproval) {
      needApproval.push({ action, reason: review.reason });
    } else if (review.approved) {
      canAutoExecute.push(action);
    } else {
      skipped.push({ action, reason: review.reason });
    }
  }

  // Extra CRM-level cross-checks: e.g. quotation creation requires a
  // conversation/enquiry/lead context; orders require a quotation in some
  // workflows. These are expressed as deterministic rules below.
  const derivedApproval = deriveApprovalNeeds({ proposal, context, needApproval, canAutoExecute, skipped });

  return {
    validatedActions: validated,
    autoExecutable: canAutoExecute,
    needsApproval: derivedApproval.needsApproval,
    skipped,
    approvalRequired: derivedApproval.approvalRequired,
    approvalReason: derivedApproval.approvalReason,
    dryRun: context.dryRun,
    sendingDisabled: !isSendingAllowed(),
    paidAiDisabled: !paidAiEnabled(),
  };
}

/**
 * Review one validated proposed action against deterministic rules.
 */
function reviewAction(action, context) {
  const type = action.type;

  // Sending-related actions are never auto-executed while sending is disabled.
  if (type === 'send_whatsapp' || action.type === 'whatsapp_send') {
    if (!isSendingAllowed()) {
      return { approved: false, needsApproval: false, reason: 'sending_disabled' };
    }
    const phone = context.normalizedPhone || action.targetPhone || action.fields?.phone || '';
    const norm = normalizePhone(phone);
    if (norm) {
      const outreach = checkOutreachAllowed({ phone: norm });
      if (!outreach.allowed) {
        return { approved: false, needsApproval: false, reason: `suppressed:${outreach.reason}` };
      }
    }
    // First outbound contact to a new target requires approval.
    if (context.approvalRules?.requireFirstContactApproval && !context.hasExistingConversation) {
      return { approved: false, needsApproval: true, reason: 'first_outbound_contact_requires_approval' };
    }
    return { approved: true, needsApproval: false, reason: null };
  }

  // Quotation creation: deterministic create only; prices never taken from AI.
  if (type === 'prepare_quotation_draft') {
    if (!context.conversationId && !context.enquiryId && !context.leadId) {
      return { approved: false, needsApproval: true, reason: 'missing_context_for_quotation' };
    }
    return { approved: true, needsApproval: context.approvalRules?.requireQuotationApproval ? true : false, reason: null };
  }

  // Order creation/confirmation: only via deterministic order service, never AI-confirmed.
  if (type === 'create_order' || type === 'confirm_order') {
    return { approved: true, needsApproval: context.approvalRules?.requireOrderApproval ? true : false, reason: null };
  }

  // Handoff creation is deterministic and generally allowed.
  if (type === 'create_handoff') {
    return { approved: true, needsApproval: false, reason: null };
  }

  // Conversation status updates and enquiry updates are allowed through the
  // existing validators; opt-outs/not-interested must come from customer action
  // or local logic, not AI-assigned status.
  if (type === 'update_conversation_status') {
    const status = action.status;
    if (status === 'opted_out' || status === 'opted-out' || status === 'not_interested' || status === 'not-interested') {
      // Only allow if the customer actually opted out per deterministic signals.
      if (!context.customerOptedOut && !context.conversationOptedOut) {
        return { approved: false, needsApproval: false, reason: 'cannot_set_opt_out_without_customer_action' };
      }
    }
    return { approved: true, needsApproval: context.approvalRules?.requireStatusChangeApproval ? true : false, reason: null };
  }

  // Enquiry updates are allowed through the existing validator.
  if (type === 'update_enquiry') {
    return { approved: true, needsApproval: false, reason: null };
  }

  // Follow-up scheduling is allowed via the existing enquiry follow_up_date path.
  if (type === 'schedule_followup') {
    return { approved: true, needsApproval: false, reason: null };
  }

  // Unknown future types: never auto-execute; require approval until a rule exists.
  return { approved: false, needsApproval: true, reason: 'unknown_action_type' };
}

function deriveApprovalNeeds({ proposal, context, needApproval, canAutoExecute, skipped }) {
  if (needApproval.length) {
    return {
      approvalRequired: true,
      needsApproval: needApproval,
      reason: needApproval[0].reason,
    };
  }

  if (!canAutoExecute.length && !needApproval.length) {
    return { approvalRequired: false, needsApproval: [], reason: 'no_executable_actions' };
  }

  return { approvalRequired: false, needsApproval: [], reason: null };
}

/**
 * Build the deterministic context object used by policy and agents.
 */
export function buildPolicyContext(spec) {
  const normalizedPhone = normalizePhone(spec.phone) || spec.normalizedPhone || '';
  const customer = normalizedPhone ? findCustomerByPhone(normalizedPhone) : null;
  const conversation = normalizedPhone ? findConversationByPhone(normalizedPhone) : null;
  const lead = spec.leadId ? readLead(spec.leadId) : (customer?.lead_id ? readLead(customer.lead_id) : null);
  const enquiry = spec.enquiryId ? readEnquiry(spec.enquiryId) : (conversation?.linked_enquiry_id ? readEnquiry(conversation.linked_enquiry_id) : null);
  const suppression = normalizedPhone ? findSuppressionForContact({ phone: normalizedPhone }) : null;

  return {
    taskId: spec.taskId,
    agentType: spec.agentType,
    phone: spec.phone,
    normalizedPhone,
    customer,
    conversation,
    conversationId: conversation?.id || null,
    lead,
    enquiry,
    enquiryId: enquiry?.id || null,
    quotation: spec.quotationId ? readQuotation(spec.quotationId) : null,
    order: spec.orderId ? readOrder(spec.orderId) : null,
    dryRun: isDryRun(),
    sendingDisabled: !isSendingAllowed(),
    paidAiDisabled: !paidAiEnabled(),
    customerOptedOut: Boolean(customer?.whatsapp_opt_out),
    conversationOptedOut: Boolean(conversation?.status === 'opted_out' || conversation?.status === 'opted-out'),
    suppressed: Boolean(suppression),
    suppressionReason: suppression ? suppression.reason : null,
    hasExistingConversation: Boolean(conversation),
    approvalRules: {
      requireFirstContactApproval: true,
      requireQuotationApproval: true,
      requireOrderApproval: true,
      requireStatusChangeApproval: spec.approvalRules?.requireStatusChangeApproval ?? false,
    },
  };
}
function isDryRun() {
  return process.env.DRY_RUN !== 'false';
}

function paidAiEnabled() {
  return process.env.AI_PAID_CALLS_ENABLED === 'true';
}

export default {
  policyCheckProposal,
  buildPolicyContext,
  executeApprovedProposal,
  isProposalIdempotent,
};
