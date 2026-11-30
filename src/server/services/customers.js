import crypto from 'node:crypto';
import { getDb } from '../db/index.js';
import { normalizePhone, checkOutreachAllowed } from './suppressions.js';
import {
  isSipzyBrandName,
  buildCustomerName,
  normalizeForBrand,
} from './customer-names.js';
import * as ai from './ai.js';

const db = () => getDb();

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function rowToCustomer(row) {
  if (!row) return null;
  return {
    ...row,
    quotation_status: parseJson(row.quotation_status, {}),
    sample_requirements: parseJson(row.sample_requirements, null),
    outstanding_questions: parseJson(row.outstanding_questions, []),
    next_actions: parseJson(row.next_actions, []),
    previous_conversation_summaries: parseJson(row.previous_conversation_summaries, []),
    order_history: parseJson(row.order_history, []),
    previous_enquiry_ids: parseJson(row.previous_enquiry_ids, []),
  };
}

/**
 * Conversation stages matching the SIPZY Phase 1 spec.
 * Stored as conversation.conversation_stage; the legacy status field is
 * preserved for backward compatibility.
 */
export const CONVERSATION_STAGES = [
  'new_enquiry',
  'initial_conversation',
  'requirement_discovery',
  'qualified_lead',
  'sample_discussion',
  'quotation_requested',
  'negotiation',
  'ready_for_human_review',
  'converted',
  'not_interested',
];

/**
 * Map spec stages to legacy status values for backward compatibility.
 */
const STAGE_TO_STATUS = {
  new_enquiry: 'new',
  initial_conversation: 'active',
  requirement_discovery: 'active',
  qualified_lead: 'interested',
  sample_discussion: 'sample-requested',
  quotation_requested: 'quote-requested',
  negotiation: 'quotation-sent',
  ready_for_human_review: 'more-info-requested',
  converted: 'converted',
  not_interested: 'not-interested',
};

const STATUS_TO_STAGE = {
  new: 'new_enquiry',
  active: 'initial_conversation',
  interested: 'qualified_lead',
  'sample-requested': 'sample_discussion',
  'quote-requested': 'quotation_requested',
  'quotation-sent': 'negotiation',
  'more-info-requested': 'ready_for_human_review',
  converted: 'converted',
  'not-interested': 'not_interested',
  opted_out: 'not_interested',
};

export function getConversationStage(status) {
  return STATUS_TO_STAGE[status] || 'new_enquiry';
}

export function getStatusFromStage(stage) {
  return STAGE_TO_STATUS[stage] || 'new';
}

/**
 * Normalize a phone number for customer identification.
 * Uses the existing suppression.normalizePhone for Indian number handling,
 * falls back to trimmed string.
 */
function normalizeCustomerPhone(phone) {
  return normalizePhone(phone) || String(phone || '').trim();
}

/**
 * Find an existing customer by normalized phone number.
 */
export function findCustomerByPhone(phone) {
  const normalized = normalizeCustomerPhone(phone);
  if (!normalized) return null;
  const row = db().prepare('SELECT * FROM customers WHERE normalized_phone = ? ORDER BY updated_at DESC LIMIT 1').get(normalized);
  if (!row) return null;
  const customer = rowToCustomer(row);
  customer.conversations = db().prepare(
    'SELECT id, status, customer_name, business_name, business_category, product_type, cup_size, quantity, delivery_location, budget, sample_required, price_enquiry, purchase_timeline, missing_info, last_message, ai_reply, reply_status, created_at, updated_at FROM conversations WHERE normalized_phone = ? ORDER BY created_at ASC'
  ).all(customer.normalized_phone);
  for (const conv of customer.conversations) {
    conv.messages = db().prepare(
      'SELECT id, conversation_id, direction, body, source, metadata, created_at FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at ASC'
    ).all(conv.id).map((m) => ({
      ...m,
      metadata: parseJson(m.metadata, {}),
    }));
  }
  return customer;
}

/**
 * Find a customer by ID.
 */
export function readCustomer(id) {
  const row = db().prepare('SELECT * FROM customers WHERE id = ?').get(id);
  if (!row) return null;
  const customer = rowToCustomer(row);
  // Include linked conversations for context, with their message history.
  customer.conversations = db().prepare(
    'SELECT id, status, customer_name, business_name, business_category, product_type, cup_size, quantity, delivery_location, budget, sample_required, price_enquiry, purchase_timeline, missing_info, last_message, ai_reply, reply_status, created_at, updated_at FROM conversations WHERE normalized_phone = ? ORDER BY created_at ASC'
  ).all(customer.normalized_phone);
  for (const conv of customer.conversations) {
    conv.messages = db().prepare(
      'SELECT id, conversation_id, direction, body, source, metadata, created_at FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at ASC'
    ).all(conv.id).map((m) => ({
      ...m,
      metadata: parseJson(m.metadata, {}),
    }));
  }
  return customer;
}

/**
 * List customers with optional filters.
 */
export function listCustomers(filters = {}) {
  const conditions = [];
  const params = [];
  if (filters.status) {
    conditions.push('status = ?');
    params.push(filters.status);
  }
  if (filters.phone) {
    conditions.push('normalized_phone = ?');
    params.push(normalizeCustomerPhone(filters.phone));
  }
  if (filters.business_category) {
    conditions.push('business_category = ?');
    params.push(filters.business_category);
  }
  let sql = 'SELECT * FROM customers';
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY updated_at DESC';
  if (filters.limit) {
    sql += ' LIMIT ?';
    params.push(Number(filters.limit));
  }
  return db().prepare(sql).all(...params).map(rowToCustomer);
}

/**
 * Create or update a customer record.
 * Uses upsert pattern: INSERT OR REPLACE on normalized_phone unique key.
 */
export function upsertCustomer({ phone, lead = null, conversation = null, enquiry = null, profileName = null } = {}) {
  const id = crypto.randomUUID();
  const now = nowIso();
  const normalized = normalizeCustomerPhone(phone);
  if (!normalized) return null;

  // Get or create customer
  let customer = findCustomerByPhone(normalized);
  if (customer) {
    // Update existing customer
    const fields = [];
    const params = [];

    const set = (column, value) => {
      fields.push(`${column} = ?`);
      params.push(value);
    };

    // Update from lead if provided
    if (lead) {
      if (lead.business_name && !isSipzyBrandName(lead.business_name)) {
        set('business_name', lead.business_name);
      }
      if (lead.business_cat && !isSipzyBrandName(lead.business_cat)) {
        set('business_category', lead.business_cat);
      }
      if (lead.contact_person && !isSipzyBrandName(lead.contact_person)) {
        if (!customer.customer_name) {
          set('customer_name', lead.contact_person);
        }
      }
      set('lead_id', lead.id);
      set('lead_verified', lead.verification_status === 'verified' ? 1 : 0);
    }

    // Update profile name if provided and not already set
    if (profileName && profileName !== '' && !customer.profile_name) {
      set('profile_name', profileName);
    }

    // Update from conversation if provided
    if (conversation) {
      if (conversation.customer_name && !isSipzyBrandName(conversation.customer_name)) {
        set('customer_name', conversation.customer_name);
      }
      if (conversation.business_name && !isSipzyBrandName(conversation.business_name)) {
        set('business_name', conversation.business_name);
      }
      if (conversation.business_category) {
        set('business_category', conversation.business_category);
      }
      if (conversation.product_type) {
        set('product_type', conversation.product_type);
      }
      if (conversation.cup_size) {
        set('cup_size', conversation.cup_size);
      }
      if (conversation.quantity && Number(conversation.quantity) > 0) {
        set('quantity', Number(conversation.quantity));
      }
      if (conversation.delivery_location) {
        set('delivery_location', conversation.delivery_location);
      }
      if (conversation.budget) {
        set('budget', conversation.budget);
      }
      if (conversation.sample_required) {
        set('sample_required', 1);
        // Store sample requirements detail if available
        if (conversation.sample_requirements && typeof conversation.sample_requirements === 'object') {
          set('sample_requirements', JSON.stringify(conversation.sample_requirements));
        }
      }
      if (conversation.price_enquiry) {
        set('price_enquiry', 1);
      }
      if (conversation.purchase_timeline) {
        set('purchase_timeline', conversation.purchase_timeline);
      }
      if (conversation.missing_info && Array.isArray(conversation.missing_info)) {
        set('missing_info', JSON.stringify(conversation.missing_info));
      }
      // Update conversation stage
      const stage = getConversationStage(conversation.status);
      set('conversation_stage', stage);

      // Track previous enquiry IDs
      if (conversation.linked_enquiry_id && !customer.previous_enquiry_ids.includes(conversation.linked_enquiry_id)) {
        const prevIds = [...customer.previous_enquiry_ids, conversation.linked_enquiry_id];
        set('previous_enquiry_ids', JSON.stringify(prevIds));
      }

      // Update quotation status if linked quotation exists
      const quotation = db().prepare('SELECT * FROM quotations WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1').get(conversation.id);
      if (quotation) {
        const qStatus = {
          id: quotation.id,
          status: quotation.status,
          product_type: quotation.product_type,
          cup_size: quotation.cup_size,
          quantity: Number(quotation.quantity),
          total_price: Number(quotation.total_price),
          valid_until: quotation.valid_until,
          created_at: quotation.created_at,
        };
        set('quotation_status', JSON.stringify(qStatus));
      }

      // Update last interaction
      set('last_interaction_at', now);
      set('last_message', conversation.last_message || '');
      set('last_status', conversation.status);

      // Generate conversation summary if status changed significantly
      if (conversation.status === 'opted_out' || conversation.status === 'opted-out') {
        set('status', 'not_interested');
        set('conversation_stage', 'not_interested');
        set('whatsapp_opt_out', 1);
        set('opt_out_at', now);
        set('opt_out_message', conversation.last_message || '');
      } else if (conversation.status === 'not_interested' || conversation.status === 'not-interested') {
        set('status', 'not_interested');
        set('conversation_stage', 'not_interested');
      } else if (conversation.status === 'converted') {
        set('status', 'converted');
        set('conversation_stage', 'converted');
        set('converted_at', now);
      }
    }

    // Update from enquiry if provided
    if (enquiry) {
      if (enquiry.customer_name && !isSipzyBrandName(enquiry.customer_name)) {
        set('customer_name', enquiry.customer_name);
      }
      if (enquiry.business_name && !isSipzyBrandName(enquiry.business_name)) {
        set('business_name', enquiry.business_name);
      }
      if (enquiry.enquiry_status) {
        set('last_enquiry_status', enquiry.enquiry_status);
      }

      // Track previous enquiry IDs
      if (enquiry.id && !customer.previous_enquiry_ids.includes(enquiry.id)) {
        const prevIds = [...customer.previous_enquiry_ids, enquiry.id];
        set('previous_enquiry_ids', JSON.stringify(prevIds));
      }
    }

    // Update missing info based on current requirements
    const missing = computeCustomerMissingInfo(customer);
    set('missing_info', JSON.stringify(missing));

    // Update next actions based on current state
    const nextActions = computeNextActions(customer, missing);
    set('next_actions', JSON.stringify(nextActions));

    set('updated_at', now);
    params.push(customer.id);
    db().prepare(`UPDATE customers SET ${fields.join(', ')} WHERE id = ?`).run(...params);

    return readCustomer(customer.id);
  }

  // Create new customer
  const customerName = buildCustomerName({
    profileName: lead?.contact_person || null,
    customerName: conversation?.customer_name || null,
  });

  const businessName = conversation?.business_name ||
    (lead?.business_name && !isSipzyBrandName(lead.business_name) ? lead.business_name : '') ||
    '';

  const businessCategory = conversation?.business_category ||
    (lead?.business_cat && !isSipzyBrandName(lead.business_cat) ? lead.business_cat : '') ||
    '';

  const productType = conversation?.product_type || '';
  const cupSize = conversation?.cup_size || '';
  const quantity = conversation?.quantity ? Number(conversation.quantity) : 0;
  const deliveryLocation = conversation?.delivery_location || '';
  const budget = conversation?.budget || '';
  const sampleRequired = conversation?.sample_required ? 1 : 0;
  const priceEnquiry = conversation?.price_enquiry ? 1 : 0;
  const purchaseTimeline = conversation?.purchase_timeline || '';

  const missing = computeCustomerMissingInfo({
    customer_name: customerName,
    business_name: businessName,
    business_category: businessCategory,
    product_type: productType,
    cup_size: cupSize,
    quantity,
    delivery_location: deliveryLocation,
    budget,
    sample_required: sampleRequired,
    price_enquiry: priceEnquiry,
    purchase_timeline: purchaseTimeline,
  });

  const stage = getConversationStage(conversation?.status || 'new');

  db().prepare(
    `INSERT INTO customers
      (id, normalized_phone, phone, customer_name, business_name, business_category,
       product_type, cup_size, quantity, delivery_location, budget, sample_required,
       price_enquiry, purchase_timeline, missing_info, conversation_stage, status,
       lead_id, lead_verified, whatsapp_opt_out, last_interaction_at, last_message,
       last_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    normalized,
    String(phone || '').trim(),
    customerName,
    businessName,
    businessCategory,
    productType,
    cupSize,
    quantity,
    deliveryLocation,
    budget,
    sampleRequired,
    priceEnquiry,
    purchaseTimeline,
    JSON.stringify(missing),
    stage,
    conversation?.status || 'new',
    lead?.id || null,
    lead ? (lead.verification_status === 'verified' ? 1 : 0) : 0,
    0,
    now,
    conversation?.last_message || '',
    conversation?.status || 'new',
    now,
    now
  );

  return readCustomer(id);
}

/**
 * Compute missing information for a customer based on their current requirements.
 */
export function computeCustomerMissingInfo(customer) {
  if (!customer) return ['customer_name', 'business_name', 'business_category', 'product_type', 'cup_size', 'quantity', 'delivery_location'];

  const missing = [];
  if (!customer.customer_name && !customer.business_name) missing.push('customer_name');
  if (!customer.business_name) missing.push('business_name');
  if (!customer.business_category) missing.push('business_category');
  if (!customer.product_type) missing.push('product_type');
  if (!customer.cup_size) missing.push('cup_size');
  if (!customer.quantity || Number(customer.quantity) === 0) missing.push('quantity');
  if (!customer.delivery_location) missing.push('delivery_location');

  return missing;
}

/**
 * Compute next actions based on customer state and missing information.
 * Prioritizes the most relevant next question.
 */
export function computeNextActions(customer, missing) {
  if (!customer) return [];

  const actions = [];

  // Don't suggest actions for opted out or not interested
  if (customer.status === 'opted_out' || customer.status === 'opted-out' ||
      customer.conversation_stage === 'not_interested') {
    return [];
  }

  // If converted, suggest follow-up
  if (customer.conversation_stage === 'converted') {
    actions.push({ action: 'follow_up', priority: 'low', description: 'Check if customer is ready to place order' });
    return actions;
  }

  // Prioritize based on conversation stage
  switch (customer.conversation_stage) {
    case 'new_enquiry':
    case 'initial_conversation':
      // Ask for the most critical missing info first
      if (missing.includes('customer_name') || missing.includes('business_name')) {
        actions.push({ action: 'ask_name', priority: 'high', description: 'Ask for customer or business name' });
      } else if (missing.includes('business_category')) {
        actions.push({ action: 'ask_business_type', priority: 'high', description: 'Ask for business type (cafe, restaurant, etc.)' });
      } else if (missing.includes('product_type')) {
        actions.push({ action: 'ask_product_type', priority: 'high', description: 'Ask whether they need hot or cold cups' });
      } else if (missing.includes('cup_size')) {
        actions.push({ action: 'ask_cup_size', priority: 'medium', description: 'Ask which cup size they need' });
      } else if (missing.includes('quantity')) {
        actions.push({ action: 'ask_quantity', priority: 'medium', description: 'Ask estimated monthly quantity' });
      } else if (missing.includes('delivery_location')) {
        actions.push({ action: 'ask_location', priority: 'medium', description: 'Ask delivery location' });
      } else {
        actions.push({ action: 'offer_quotation', priority: 'high', description: 'Offer to prepare quotation' });
      }
      break;

    case 'requirement_discovery':
      if (missing.includes('quantity')) {
        actions.push({ action: 'ask_quantity', priority: 'medium', description: 'Clarify quantity' });
      } else if (missing.includes('delivery_location')) {
        actions.push({ action: 'ask_location', priority: 'medium', description: 'Clarify delivery location' });
      } else if (customer.price_enquiry) {
        actions.push({ action: 'offer_quotation', priority: 'high', description: 'Offer quotation' });
      } else {
        actions.push({ action: 'offer_sample', priority: 'medium', description: 'Offer sample' });
      }
      break;

    case 'qualified_lead':
      if (customer.price_enquiry) {
        actions.push({ action: 'prepare_quotation', priority: 'high', description: 'Prepare quotation draft' });
      } else if (customer.sample_required) {
        actions.push({ action: 'arrange_sample', priority: 'high', description: 'Arrange sample' });
      } else {
        actions.push({ action: 'offer_quotation', priority: 'high', description: 'Offer to prepare quotation' });
      }
      break;

    case 'sample_discussion':
      actions.push({ action: 'arrange_sample', priority: 'high', description: 'Arrange sample delivery' });
      break;

    case 'quotation_requested':
      actions.push({ action: 'prepare_quotation', priority: 'high', description: 'Prepare and send quotation' });
      break;

    case 'negotiation':
      actions.push({ action: 'clarify_terms', priority: 'medium', description: 'Clarify terms and finalize' });
      break;

    case 'ready_for_human_review':
      actions.push({ action: 'escalate', priority: 'high', description: 'Escalate to human sales team' });
      break;

    default:
      if (missing.length) {
        actions.push({ action: 'continue_qualification', priority: 'medium', description: 'Continue gathering requirements' });
      }
  }

  return actions;
}

/**
 * Update customer memory with new information from a message.
 * This is the core customer memory update function.
 */
export function updateCustomerMemory(customerId, { message, extractedRequirements = {}, analysis = null } = {}) {
  const customer = readCustomer(customerId);
  if (!customer) return null;

  const now = nowIso();
  const fields = [];
  const params = [];
  const set = (column, value) => {
    fields.push(`${column} = ?`);
    params.push(value);
  };

  // Extract requirements from message using AI layer
  const existingRequirements = {
    customer_name: customer.customer_name,
    business_name: customer.business_name,
    business_category: customer.business_category,
    product_type: customer.product_type,
    cup_size: customer.cup_size,
    quantity: customer.quantity,
    delivery_location: customer.delivery_location,
    budget: customer.budget,
    sample_required: customer.sample_required,
    price_enquiry: customer.price_enquiry,
    purchase_timeline: customer.purchase_timeline,
  };

  // Merge newly extracted requirements
  const merged = ai.extractRequirements(message, existingRequirements);

  // Update fields from merged requirements
  if (merged.customer_name && !isSipzyBrandName(merged.customer_name) && merged.customer_name !== customer.customer_name) {
    set('customer_name', merged.customer_name);
  }

  if (merged.business_name && !isSipzyBrandName(merged.business_name) && merged.business_name !== customer.business_name) {
    set('business_name', merged.business_name);
  }

  if (merged.business_category && !isSipzyBrandName(merged.business_category) && merged.business_category !== customer.business_category) {
    set('business_category', merged.business_category);
  }

  if (merged.product_type && merged.product_type !== customer.product_type) {
    set('product_type', merged.product_type);
  }

  if (merged.cup_size && merged.cup_size !== customer.cup_size) {
    set('cup_size', merged.cup_size);
  }

  if (merged.quantity && Number(merged.quantity) > 0 && Number(merged.quantity) !== customer.quantity) {
    set('quantity', Number(merged.quantity));
  }

  if (merged.delivery_location && merged.delivery_location !== customer.delivery_location) {
    set('delivery_location', merged.delivery_location);
  }

  if (merged.budget && merged.budget !== customer.budget) {
    set('budget', merged.budget);
  }

  if (merged.sample_required && !customer.sample_required) {
    set('sample_required', 1);
  }

  if (merged.price_enquiry && !customer.price_enquiry) {
    set('price_enquiry', 1);
  }

  if (merged.purchase_timeline && merged.purchase_timeline !== customer.purchase_timeline) {
    set('purchase_timeline', merged.purchase_timeline);
  }

  // Update missing info
  const missing = computeCustomerMissingInfo(merged);
  set('missing_info', JSON.stringify(missing));

  // Update conversation stage based on what we know.
  // Recompute from scratch each time so that a prematurely elevated stage
  // (e.g. from a status-intent mapping in upsertCustomer) is corrected.
  let stage = 'new_enquiry';
  // If the customer has opted out or is not interested, the stage is set accordingly.
  // This takes precedence over the normal progression logic.
  if (customer.status === 'opted_out' || customer.status === 'not_interested') {
    stage = 'not_interested';
  } else {
    // Only count a name if it was actually extracted from this message,
    // not inherited from the profile name stored when the conversation was created.
    const nameJustProvided = !!(analysis && analysis.customer_name);
    const businessJustProvided = !!(analysis && analysis.business_name);
    if (nameJustProvided || businessJustProvided) {
      stage = 'initial_conversation';
    }
    // If customer provided complete product specs (including delivery) without a name,
    // they've moved into requirement discovery even without introducing themselves.
    if (merged.product_type && merged.cup_size && merged.quantity && merged.delivery_location) {
      stage = 'requirement_discovery';
    }
    // Fully qualified: name, business, category, and complete product specs.
    if (merged.customer_name && merged.business_name && merged.business_category &&
        merged.product_type && merged.cup_size && merged.quantity && merged.delivery_location) {
      stage = 'qualified_lead';
    }
    // Sample or price requests advance the stage even without full requirements.
    if (merged.sample_required) {
      stage = 'sample_discussion';
    } else if (merged.price_enquiry) {
      stage = 'quotation_requested';
    }
  }

  set('conversation_stage', stage);
  set('last_interaction_at', now);
  set('last_message', message);
  set('updated_at', now);

  params.push(customer.id);
  db().prepare(`UPDATE customers SET ${fields.join(', ')} WHERE id = ?`).run(...params);

  return readCustomer(customer.id);
}

/**
 * Get the suggested next message for a customer based on their current state.
 * This avoids asking questions already answered.
 */
export function getSuggestedNextMessage(customer) {
  if (!customer) return null;

  // Don't suggest messages for opted out or not interested
  if (customer.status === 'opted_out' || customer.status === 'opted-out' ||
      customer.conversation_stage === 'not_interested') {
    return null;
  }

  const missing = computeCustomerMissingInfo(customer);
  const actions = computeNextActions(customer, missing);

  // Build a natural next message based on the highest priority action
  const highPriorityAction = actions.find(a => a.priority === 'high') || actions[0];
  if (!highPriorityAction) return null;

  switch (highPriorityAction.action) {
    case 'ask_name':
      if (customer.business_name) {
        return 'May I have your name so I can address you properly?';
      }
      return 'May I have your café or business name?';

    case 'ask_business_type':
      return 'What type of business are you running? (cafe, restaurant, juice shop, QSR, etc.)';

    case 'ask_product_type':
      return 'Would you like hot cups or cold cups?';

    case 'ask_cup_size':
      return 'Which size do you need: 250 ml, 350 ml, or 450 ml?';

    case 'ask_quantity':
      return 'What quantity are you looking for?';

    case 'ask_location':
      return 'Where should the order be delivered?';

    case 'offer_quotation':
      if (customer.customer_name || customer.business_name) {
        return 'Thanks for sharing your requirements. I will pass the details to the SIPZY team, who will confirm pricing and send you a quotation. Would you like a sample as well?';
      }
      return 'Thanks for your enquiry. Could you share your name or business name so we can prepare the quotation?';

    case 'offer_sample':
      return 'Would you like to arrange a sample cup to test the quality?';

    case 'ask_purchase_timeline':
      return 'When are you looking to place the order?';

    case 'clarify_terms':
      return 'Let me know if you have any questions about pricing, delivery, or terms.';

    case 'escalate':
      return 'I will connect you with our sales team who can help you further.';

    case 'follow_up':
      return 'Just checking in - are you ready to move forward with your order?';

    default:
      return 'Could you share a few more details about your requirements?';
  }
}

/**
 * Check if a customer has already been asked a specific question.
 * This helps avoid repeating questions.
 */
export function hasAlreadyAsked(customerId, questionType) {
  const customer = readCustomer(customerId);
  if (!customer) return false;

  // Check conversation history for the question type
  const messages = db().prepare(
    `SELECT body, direction, created_at FROM conversation_messages
     WHERE conversation_id IN (
       SELECT id FROM conversations WHERE normalized_phone = ?
     ) AND direction = 'outbound'
     ORDER BY created_at DESC`
  ).all(customer.normalized_phone);

  const questionPatterns = {
    ask_name: /\b(name|business name|cafe name|your name)\b/i,
    ask_business_type: /\b(business type|type of business|cafe|restaurant|what do you do)\b/i,
    ask_product_type: /\b(hot|cold|cup type|which type)\b/i,
    ask_cup_size: /\b(250|350|450|size|which size)\b/i,
    ask_quantity: /\b(quantity|how many|order size|monthly|volume)\b/i,
    ask_location: /\b(delivery|location|address|pincode|where)\b/i,
    ask_purchase_timeline: /\b(when|timeline|by|deadline|soon)\b/i,
    offer_quotation: /\b(quotation|quote|price|cost|pricing)\b/i,
    offer_sample: /\b(sample|-samples?|trial)\b/i,
  };

  const pattern = questionPatterns[questionType];
  if (!pattern) return false;

  // Check if we've asked this question in recent outbound messages
  const recentMessages = messages.slice(0, 10);
  return recentMessages.some(msg =>
    msg.direction === 'outbound' &&
    msg.body &&
    pattern.test(msg.body)
  );
}

/**
 * Add a conversation summary to customer history.
 */
export function addConversationSummary(customerId, summary, conversationId) {
  const customer = readCustomer(customerId);
  if (!customer) return null;

  const summaries = customer.previous_conversation_summaries || [];
  const newSummary = {
    conversation_id: conversationId,
    summary,
    created_at: nowIso(),
  };

  // Keep last 10 summaries
  const updatedSummaries = [newSummary, ...summaries].slice(0, 10);

  db().prepare(
    'UPDATE customers SET previous_conversation_summaries = ? WHERE id = ?'
  ).run(JSON.stringify(updatedSummaries), customerId);

  return readCustomer(customerId);
}

/**
 * Check if a phone number belongs to SIPZY itself (brand protection).
 */
export function isSipzyContact(phone, profileName = null) {
  const normalized = normalizeCustomerPhone(phone);
  if (!normalized) return false;

  // Check if the phone is associated with SIPZY's own profile
  const customer = findCustomerByPhone(normalized);
  if (customer) {
    // If customer name, business name, or profile name is a SIPZY brand, it's SIPZY's contact
    if (isSipzyBrandName(customer.customer_name) || isSipzyBrandName(customer.business_name) || isSipzyBrandName(customer.profile_name)) {
      return true;
    }
    // Also check profile name if provided
    if (profileName && isSipzyBrandName(profileName)) {
      return true;
    }
  }

  return false;
}

export default {
  findCustomerByPhone,
  readCustomer,
  listCustomers,
  upsertCustomer,
  updateCustomerMemory,
  getSuggestedNextMessage,
  hasAlreadyAsked,
  addConversationSummary,
  isSipzyContact,
  computeCustomerMissingInfo,
  computeNextActions,
  getConversationStage,
  getStatusFromStage,
  CONVERSATION_STAGES,
};
