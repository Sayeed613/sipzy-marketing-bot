import { findCustomerByPhone, readCustomer } from './customers.js';
import { findConversationByPhone, readConversation } from './conversations.js';
import { readLead, listLeads } from './leads.js';
import { readEnquiry } from './enquiries.js';
import { listQuotations } from './quotations.js';
import { listOrders } from './orders.js';
import { findSuppressionForContact, normalizePhone } from './suppressions.js';

/**
 * Customer Intelligence Context Service (CICS).
 * Assembles a read-only snapshot from existing CRM tables for a given phone
 * or customer id. Does NOT create or duplicate records.
 */
export function buildContextForPhone(phone, opts = {}) {
  const normalized = normalizePhone(phone) || String(phone || '').trim();
  if (!normalized) return null;

  const customer = findCustomerByPhone(normalized);
  if (!customer) return null;

  const conversation = findConversationByPhone(normalized);
  const lead = customer?.lead_id ? readLead(customer.lead_id) : null;
  const enquiry = conversation?.linked_enquiry_id ? readEnquiry(conversation.linked_enquiry_id) : null;

  const quotations = enquiry ? listQuotations({ enquiry_id: enquiry.id }) : [];
  const orders = enquiry ? listOrders({ enquiry_id: enquiry.id }) : [];

  const suppression = findSuppressionForContact({ phone: normalized });

  return buildContextFromParts({
    customer,
    conversation,
    lead,
    enquiry,
    quotations,
    orders,
    suppression,
    normalizedPhone: normalized,
    phone,
    now: opts.now || new Date().toISOString(),
  });
}

export function buildContextForCustomer(customer, opts = {}) {
  if (!customer) return null;
  const conversation = findConversationByPhone(customer.normalized_phone);
  const lead = customer?.lead_id ? readLead(customer.lead_id) : null;
  const enquiry = conversation?.linked_enquiry_id ? readEnquiry(conversation.linked_enquiry_id) : null;
  const quotations = enquiry ? listQuotations({ enquiry_id: enquiry.id }) : [];
  const orders = enquiry ? listOrders({ enquiry_id: enquiry.id }) : [];
  const suppression = findSuppressionForContact({ phone: customer.normalized_phone });

  return buildContextFromParts({
    customer,
    conversation,
    lead,
    enquiry,
    quotations,
    orders,
    suppression,
    normalizedPhone: customer.normalized_phone,
    phone: customer.phone,
    now: opts.now || new Date().toISOString(),
  });
}

function buildContextFromParts({
  customer,
  conversation,
  lead,
  enquiry,
  quotations,
  orders,
  suppression,
  normalizedPhone,
  phone,
  now,
}) {
  const recentHistory = (conversation?.messages || [])
    .slice(-12)
    .map((m) => ({ direction: m.direction, body: m.body, created_at: m.created_at }));

  const productInterest = deriveProductInterest({ customer, conversation, enquiry });

  const followUps = [];
  if (enquiry && enquiry.follow_up_date) {
    followUps.push({ type: 'enquiry_follow_up', due: enquiry.follow_up_date });
  }
  if (customer?.next_actions && Array.isArray(customer.next_actions)) {
    for (const action of customer.next_actions) {
      if (action.action === 'follow_up' || action.action === 'schedule_followup') {
        followUps.push({ type: 'customer_next_action', detail: action });
      }
    }
  }

  const quotationStatus = customer?.quotation_status
    ? (typeof customer.quotation_status === 'object' ? customer.quotation_status : {})
    : {};

  const orderHistory = Array.isArray(customer?.order_history) ? customer.order_history : [];

  return {
    customer: customer || null,
    activeConversation: conversation || null,
    conversations: customer?.conversations || [],
    lead: lead || null,
    enquiry: enquiry || null,
    quotations,
    orders,
    productInterest,
    consentStatus: {
      normalizedPhone,
      whatsappOptOut: customer?.whatsapp_opt_out ? true : false,
      customerOptedOut: customer?.status === 'not_interested' && customer?.whatsapp_opt_out ? true : false,
      conversationOptedOut: conversation?.status === 'opted_out' || conversation?.status === 'opted-out' ? true : false,
      suppressed: Boolean(suppression),
      suppressionReason: suppression?.reason || null,
      suppressionSourceMessage: suppression?.source_message || null,
      optInSource: optInSource(lead, customer),
    },
    stage: customer?.conversation_stage || 'new_enquiry',
    missingInfo: customer ? computeMissingFromCustomer(customer) : [],
    nextActions: customer?.next_actions || [],
    recentHistory,
    followUps,
    quotationStatus,
    orderHistory,
    trace: {
      sources: [
        'customers',
        'conversations',
        'leads',
        'enquiries',
        'quotations',
        'orders',
        'suppressions',
      ].filter((s) => {
        if (s === 'customers') return Boolean(customer);
        if (s === 'conversations') return Boolean(conversation);
        if (s === 'leads') return Boolean(lead);
        if (s === 'enquiries') return Boolean(enquiry);
        if (s === 'quotations') return quotations.length > 0;
        if (s === 'orders') return orders.length > 0;
        if (s === 'suppressions') return Boolean(suppression);
        return false;
      }),
    },
  };
}

function deriveProductInterest({ customer, conversation, enquiry }) {
  const items = [];
  const add = (type, size, quantity, source) => {
    if (!type) return;
    items.push({
      product_type: type,
      cup_size: size || null,
      quantity: quantity || null,
      source,
    });
  };

  if (conversation?.product_type) {
    add(
      conversation.product_type,
      conversation.cup_size || null,
      conversation.quantity ? Number(conversation.quantity) : null,
      'conversation'
    );
  }
  if (customer?.product_type && (!conversation || customer.product_type !== conversation.product_type)) {
    add(customer.product_type, customer.cup_size || null, customer.quantity ? Number(customer.quantity) : null, 'customer');
  }
  if (enquiry?.product_type) {
    add(enquiry.product_type, enquiry.cup_size || null, enquiry.quantity ? Number(enquiry.quantity) : null, 'enquiry');
  }
  return items;
}

function optInSource(lead, customer) {
  if (lead?.whatsapp_permission_source) return lead.whatsapp_permission_source;
  if (customer?.whatsapp_opt_out) return 'customer_opt_out_recorded';
  return null;
}

function computeMissingFromCustomer(customer) {
  if (!customer) return [];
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

export function getRecentInboundMessages(context, limit = 5) {
  if (!context || !context.activeConversation) return [];
  return context.activeConversation.messages
    .filter((m) => m.direction === 'inbound')
    .slice(-limit)
    .map((m) => m.body);
}

export function hasExistingConversation(context) {
  return Boolean(context && context.activeConversation);
}

export default {
  buildContextForPhone,
  buildContextForCustomer,
  getRecentInboundMessages,
  hasExistingConversation,
};
