import { getDb } from '../db/index.js';

const db = getDb();

// ── Lead discovery metrics ────────────────────────────────────────────────────

/** Count all leads discovered (any source). */
export function countLeadsDiscovered() {
  return db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
}

/** Count leads by source. */
export function leadsDiscoveredBySource() {
  const rows = db.prepare('SELECT lead_source, COUNT(*) AS n FROM leads GROUP BY lead_source').all();
  return rows.reduce((acc, row) => {
    acc[row.lead_source || 'unknown'] = row.n;
    return acc;
  }, {});
}

/** Count leads created in a time window (ISO8601 bounds). */
export function countLeadsInWindow(fromIso, toIso) {
  return db.prepare(
    'SELECT COUNT(*) AS n FROM leads WHERE created_at >= ? AND created_at <= ?'
  ).get(fromIso, toIso).n;
}

// ── Lead qualification metrics ─────────────────────────────────────────────────

/** Count leads that have been qualifyied (any label except not_reviewed). */
export function countQualifiedLeads() {
  return db.prepare(
    "SELECT COUNT(*) AS n FROM leads WHERE lead_qualification IS NOT NULL AND lead_qualification != 'not_reviewed' AND lead_qualification != ''"
  ).get().n;
}

/** Count leads by qualification label. */
export function qualifiedLeadsByLabel() {
  const rows = db.prepare(
    "SELECT lead_qualification AS label, COUNT(*) AS n FROM leads WHERE lead_qualification IS NOT NULL AND lead_qualification != '' GROUP BY lead_qualification"
  ).all();
  return rows.reduce((acc, row) => {
    acc[row.label || 'unknown'] = row.n;
    return acc;
  }, {});
}

/** Count outreach-ready leads (high/medium qualification and approved for outreach). */
export function countOutreachReadyLeads() {
  return db.prepare(
    "SELECT COUNT(*) AS n FROM leads WHERE LOWER(lead_qualification) IN ('high','medium') AND approved_for_outreach = 1"
  ).get().n;
}

// ── Outreach draft metrics ─────────────────────────────────────────────────────

/** Count draft quotations (status = 'draft'). */
export function countDraftQuotations() {
  return db.prepare("SELECT COUNT(*) AS n FROM quotations WHERE status = 'draft'").get().n;
}

/** Count quotations by status. */
export function quotationsByStatus() {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM quotations GROUP BY status').all();
  return rows.reduce((acc, row) => {
    acc[row.status || 'unknown'] = row.n;
    return acc;
  }, {});
}

/** List recent draft quotations with lead info. */
export function listRecentDraftQuotations(limit = 50) {
  const rows = db.prepare(
    `SELECT q.*, l.business_name, l.business_cat, l.city, l.phone
     FROM quotations q
     LEFT JOIN leads l ON l.id = q.lead_id
     WHERE q.status = 'draft'
     ORDER BY q.created_at DESC
     LIMIT ?`
  ).all(limit);
  return rows.map(row => ({
    id: row.id,
    lead_id: row.lead_id,
    business_name: row.business_name || '',
    business_cat: row.business_cat || '',
    city: row.city || '',
    phone: row.phone || '',
    product_type: row.product_type,
    notes: row.notes,
    created_at: row.created_at,
  }));
}

// ── Customer reply / conversation metrics ──────────────────────────────────────

/** Count conversations. */
export function countConversations() {
  return db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
}

/** Count conversations by status. */
export function conversationsByStatus() {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM conversations GROUP BY status').all();
  return rows.reduce((acc, row) => {
    acc[row.status || 'unknown'] = row.n;
    return acc;
  }, {});
}

/** Count inbound messages (conversation messages). */
export function countInboundMessages() {
  return db.prepare('SELECT COUNT(*) AS n FROM conversation_messages WHERE direction = \'inbound\'').get().n;
}

/** Count outbound messages (conversation messages). */
export function countOutboundMessages() {
  return db.prepare('SELECT COUNT(*) AS n FROM conversation_messages WHERE direction = \'outbound\'').get().n;
}

/** Count conversations that contain an opt-out signal. */
export function countOptOutConversations() {
  return db.prepare(
    "SELECT COUNT(DISTINCT c.id) AS n FROM conversations c JOIN conversation_messages m ON m.conversation_id = c.id WHERE LOWER(m.message_text) LIKE '%stop%' OR LOWER(m.message_text) LIKE '%unsubscribe%' OR LOWER(m.message_text) LIKE '%opt out%'"
  ).get().n;
}

// ── Quotation / order metrics ──────────────────────────────────────────────────

/** Count total quotations. */
export function countQuotations() {
  return db.prepare('SELECT COUNT(*) AS n FROM quotations').get().n;
}

/** Count orders. */
export function countOrders() {
  return db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
}

/** Count confirmed orders (status in production flow). */
export function countConfirmedOrders() {
  return db.prepare(
    "SELECT COUNT(*) AS n FROM orders WHERE status IN ('confirmed','production','dispatched','delivered')"
  ).get().n;
}

/** Count orders by status. */
export function ordersByStatus() {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all();
  return rows.reduce((acc, row) => {
    acc[row.status || 'unknown'] = row.n;
    return acc;
  }, {});
}

// ── Conversion rates ───────────────────────────────────────────────────────────

/**
 * Enquiry-to-quotation conversion: enquiries that have a linked quotation.
 * Requires enquiries + quotations to share enquiry_id linkage.
 */
export function conversionEnquiryToQuotation() {
  const total = db.prepare('SELECT COUNT(*) AS n FROM enquiries').get().n;
  if (!total) return { total_enquiries: 0, with_quotation: 0, rate: 0 };

  const withQuotation = db.prepare(
    'SELECT COUNT(DISTINCT e.id) AS n FROM enquiries e JOIN quotations q ON q.enquiry_id = e.id'
  ).get().n;

  return {
    total_enquiries: total,
    with_quotation: withQuotation,
    rate: total > 0 ? withQuotation / total : 0,
  };
}

/**
 * Quotation-to-order conversion: quotations that have a linked order.
 */
export function conversionQuotationToOrder() {
  const total = db.prepare('SELECT COUNT(*) AS n FROM quotations').get().n;
  if (!total) return { total_quotations: 0, with_order: 0, rate: 0 };

  const withOrder = db.prepare(
    'SELECT COUNT(DISTINCT q.id) AS n FROM quotations q JOIN orders o ON o.quotation_id = q.id'
  ).get().n;

  return {
    total_quotations: total,
    with_order: withOrder,
    rate: total > 0 ? withOrder / total : 0,
  };
}

/**
 * Lead-to-qualified conversion.
 */
export function conversionLeadToQualified() {
  const total = db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
  if (!total) return { total_leads: 0, qualified: 0, rate: 0 };

  const qualified = db.prepare(
    "SELECT COUNT(*) AS n FROM leads WHERE lead_qualification IS NOT NULL AND lead_qualification != 'not_reviewed' AND lead_qualification != ''"
  ).get().n;

  return {
    total_leads: total,
    qualified,
    rate: total > 0 ? qualified / total : 0,
  };
}

// ── Campaign performance ───────────────────────────────────────────────────────

/**
 * Campaign performance summary from campaign_runs + campaign_leads.
 * Requires campaign tables to exist (migration may not have run in some DBs).
 */
export function campaignPerformance() {
  try {
    const rows = db.prepare(
      `SELECT
         cr.id AS campaign_run_id,
         cr.campaign_id,
         cr.name AS campaign_name,
         cr.status AS run_status,
         cr.created_at,
         cr.completed_at,
         (SELECT COUNT(*) FROM campaign_leads cl WHERE cl.campaign_run_id = cr.id) AS leads_targeted,
         (SELECT COUNT(*) FROM campaign_leads cl WHERE cl.campaign_run_id = cr.id AND cl.status = 'contacted') AS leads_contacted,
         (SELECT COUNT(*) FROM campaign_leads cl WHERE cl.campaign_run_id = cr.id AND cl.status = 'reply_received') AS leads_replied
       FROM campaign_runs cr
       ORDER BY cr.created_at DESC
       LIMIT 100`
    ).all();

    return rows.map(row => ({
      campaign_run_id: row.campaign_run_id,
      campaign_id: row.campaign_id,
      campaign_name: row.campaign_name,
      run_status: row.run_status,
      created_at: row.created_at,
      completed_at: row.completed_at,
      leads_targeted: row.leads_targeted,
      leads_contacted: row.leads_contacted,
      leads_replied: row.leads_replied,
      contact_rate: row.leads_targeted > 0 ? row.leads_contacted / row.leads_targeted : 0,
      reply_rate: row.leads_targeted > 0 ? row.leads_replied / row.leads_targeted : 0,
    }));
  } catch {
    // Campaign tables may not exist.
    return [];
  }
}

/** Aggregate campaign performance across all runs. */
export function aggregateCampaignPerformance() {
  const runs = campaignPerformance();
  let totalTargeted = 0;
  let totalContacted = 0;
  let totalReplied = 0;
  let runsCompleted = 0;

  for (const run of runs) {
    totalTargeted += run.leads_targeted;
    totalContacted += run.leads_contacted;
    totalReplied += run.leads_replied;
    if (run.run_status === 'completed') runsCompleted += 1;
  }

  return {
    total_campaign_runs: runs.length,
    completed_runs: runsCompleted,
    total_leads_targeted: totalTargeted,
    total_leads_contacted: totalContacted,
    total_leads_replied: totalReplied,
    overall_contact_rate: totalTargeted > 0 ? totalContacted / totalTargeted : 0,
    overall_reply_rate: totalTargeted > 0 ? totalReplied / totalTargeted : 0,
  };
}

// ── Composite dashboard metrics ─────────────────────────────────────────────────

/** Build the full sales analytics dashboard payload. */
export function buildSalesAnalytics() {
  return {
    leads: {
      total_discovered: countLeadsDiscovered(),
      by_source: leadsDiscoveredBySource(),
      qualified: countQualifiedLeads(),
      by_qualification: qualifiedLeadsByLabel(),
      outreach_ready: countOutreachReadyLeads(),
      lead_to_qualified_conversion: conversionLeadToQualified(),
    },
    outreach: {
      draft_quotations: countDraftQuotations(),
      quotations_by_status: quotationsByStatus(),
      total_quotations: countQuotations(),
      quotation_to_order_conversion: conversionQuotationToOrder(),
    },
    customers: {
      total_conversations: countConversations(),
      conversations_by_status: conversationsByStatus(),
      inbound_messages: countInboundMessages(),
      outbound_messages: countOutboundMessages(),
      opt_out_conversations: countOptOutConversations(),
    },
    orders: {
      total_orders: countOrders(),
      confirmed_orders: countConfirmedOrders(),
      orders_by_status: ordersByStatus(),
    },
    enquiries: {
      enquiry_to_quotation_conversion: conversionEnquiryToQuotation(),
    },
    campaigns: aggregateCampaignPerformance(),
  };
}

export default {
  countLeadsDiscovered,
  leadsDiscoveredBySource,
  countLeadsInWindow,
  countQualifiedLeads,
  qualifiedLeadsByLabel,
  countOutreachReadyLeads,
  countDraftQuotations,
  quotationsByStatus,
  listRecentDraftQuotations,
  countConversations,
  conversationsByStatus,
  countInboundMessages,
  countOutboundMessages,
  countOptOutConversations,
  countQuotations,
  countOrders,
  countConfirmedOrders,
  ordersByStatus,
  conversionEnquiryToQuotation,
  conversionQuotationToOrder,
  conversionLeadToQualified,
  campaignPerformance,
  aggregateCampaignPerformance,
  buildSalesAnalytics,
};
