import * as ai from './ai.js';
import { listProducts } from './products.js';
import { buildContextForPhone } from './customer-context.js';

const APPROVAL_RULES = {
  requireFirstContactApproval: false,
  requireQuotationApproval: true,
  requireOrderApproval: true,
  requireStatusChangeApproval: false,
};

/**
 * Run the inbound sales agent for a phone/external event.
 * Returns an AgentProposal; no CRM writes, no WhatsApp sends.
 */
export async function runInboundSalesAgent({ phone, externalId, body, context: providedContext } = {}) {
  const context = providedContext || buildContextForPhone(phone);
  if (!context || !context.customer) {
    return {
      agent: 'inbound_sales',
      taskId: null,
      intent: 'unknown',
      classification: 'no_customer_context',
      reply: null,
      requirements: {},
      proposedActions: [],
      approvalRequired: false,
      approvalReason: null,
      nextTasks: [],
      reason: 'No customer context available for this phone.',
      metadata: { externalId, phone },
    };
  }

  const requirements = {
    customer_name: context.customer.customer_name,
    business_name: context.customer.business_name,
    business_category: context.customer.business_category,
    product_type: context.customer.product_type || context.activeConversation?.product_type || '',
    cup_size: context.customer.cup_size || context.activeConversation?.cup_size || '',
    quantity: context.customer.quantity ? Number(context.customer.quantity) : (context.activeConversation?.quantity ? Number(context.activeConversation.quantity) : 0),
    delivery_location: context.customer.delivery_location || context.activeConversation?.delivery_location || '',
    budget: context.customer.budget || '',
    sample_required: context.customer.sample_required ? 1 : 0,
    price_enquiry: context.customer.price_enquiry ? 1 : 0,
    purchase_timeline: context.customer.purchase_timeline || '',
    missing_info: context.missingInfo || [],
  };

  const lastMessage = (context.activeConversation?.last_message || body || '').slice(0, 4000);

  const recentHistory = context.recentHistory.slice(-12).map((m) => ({
    direction: m.direction,
    body: String(m.body || '').slice(0, 1000),
  }));

  const conversationForAi = {
    status: context.activeConversation?.status || context.customer?.status || 'new',
    product_type: requirements.product_type,
    cup_size: requirements.cup_size,
    quantity: requirements.quantity,
    delivery_location: requirements.delivery_location,
    customer_name: requirements.customer_name,
    business_name: requirements.business_name,
    sample_required: requirements.sample_required,
    price_enquiry: requirements.price_enquiry,
    missing_info: requirements.missing_info,
  };

  const aiResult = await ai.generateAiResponse({
    conversation: conversationForAi,
    requirements,
    lastMessage,
    history: recentHistory,
  });

  const reply = aiResult.reply || '';
  const intent = aiResult.intent || 'unknown';
  const proposedActions = aiResult.proposedActions || [];
  const extractedRequirements = aiResult.requirements || {};

  const mergedRequirements = {
    ...requirements,
    ...extractedRequirements,
    missing_info: Array.isArray(extractedRequirements.missing_info)
      ? extractedRequirements.missing_info
      : (ai.computeMissingInfo({ ...requirements, ...extractedRequirements })),
  };

  const productInfo = retrieveProductInfo({ interests: mergedRequirements.product_type ? [mergedRequirements.product_type] : [] });

  const nextTasks = deriveNextTasks({
    context,
    intent,
    requirements: mergedRequirements,
    proposedActions,
  });

  const approvalRequired = proposedActions.some((action) =>
    action.type === 'prepare_quotation_draft'
  );

  return {
    agent: 'inbound_sales',
    taskId: null,
    intent,
    classification: classifyIntent(intent),
    reply,
    requirements: mergedRequirements,
    proposedActions: proposedActions.filter((action) => {
      const v = ai.validateProposedAction(action);
      return Boolean(v);
    }),
    approvalRequired,
    approvalReason: approvalRequired ? 'quotation draft requires human approval before progression' : null,
    nextTasks,
    productInfo,
    reason: 'Inbound enquiry processed.',
    metadata: {
      externalId,
      phone,
      customerId: context.customer.id,
      conversationId: context.activeConversation?.id,
      stage: context.stage,
    },
  };
}

function classifyIntent(intent) {
  const map = {
    interested: 'lead',
    quote_requested: 'quote_requested',
    sample_requested: 'sample_requested',
    more_information_requested: 'information_requested',
    follow_up_requested: 'follow_up_requested',
    not_interested: 'not_interested',
    opted_out: 'opted_out',
    general_enquiry: 'general_enquiry',
    unknown: 'unknown',
  };
  return map[intent] || 'unknown';
}

function retrieveProductInfo({ interests }) {
  const products = listProducts({ active: 1 });
  const catalogue = products.map((p) => ({
    id: p.id,
    product_type: p.product_type,
    cup_size: p.cup_size,
    description: p.description,
  }));
  return {
    catalogue,
    summary: buildProductSummary(products),
  };
}

function buildProductSummary(products) {
  const byType = {};
  for (const p of products) {
    if (!byType[p.product_type]) byType[p.product_type] = [];
    byType[p.product_type].push(p.cup_size);
  }
  const parts = [];
  for (const [type, sizes] of Object.entries(byType)) {
    parts.push(`${type} cups: ${sizes.join(', ')}`);
  }
  return parts.join('; ') || 'No products available.';
}

function deriveNextTasks({ context, intent, requirements, proposedActions }) {
  const tasks = [];

  if (intent === 'opted_out' || intent === 'not_interested') {
    return tasks;
  }

  if (proposedActions.some((a) => a.type === 'prepare_quotation_draft')) {
    tasks.push({
      agentType: 'quotation_agent',
      taskSubtype: 'prepare_quotation',
      targetType: 'conversation',
      targetId: context.activeConversation?.id,
      phone: context.customer.normalized_phone,
      normalizedPhone: context.customer.normalized_phone,
      payload: {
        sourceTask: null,
        requirements,
        approvalRequired: true,
      },
    });
  }

  if (intent === 'sample_requested' && !proposedActions.some((a) => a.type === 'create_handoff')) {
    tasks.push({
      agentType: 'follow_up_agent',
      taskSubtype: 'arrange_sample',
      targetType: 'customer',
      targetId: context.customer.id,
      phone: context.customer.normalized_phone,
      normalizedPhone: context.customer.normalized_phone,
      payload: { requirements },
    });
  }

  if (requirements.missing_info && requirements.missing_info.length > 0) {
    tasks.push({
      agentType: 'inbound_sales',
      taskSubtype: 'continue_qualification',
      targetType: 'customer',
      targetId: context.customer.id,
      phone: context.customer.normalized_phone,
      normalizedPhone: context.customer.normalized_phone,
      payload: { requirements, missingInfo: requirements.missing_info },
    });
  }

  return tasks;
}

export { APPROVAL_RULES };

export default { runInboundSalesAgent, APPROVAL_RULES };
