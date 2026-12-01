import { Router } from 'express';
import * as analytics from '../services/analytics.js';
import { listRecentDraftQuotations } from '../services/analytics.js';

const router = Router();

// GET /api/v3/analytics — composite sales analytics dashboard
router.get('/', (req, res) => {
  try {
    const dashboard = analytics.buildSalesAnalytics();
    return res.json({ success: true, data: dashboard });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/analytics/leads
router.get('/leads', (req, res) => {
  try {
    const data = {
      total_discovered: analytics.countLeadsDiscovered(),
      by_source: analytics.leadsDiscoveredBySource(),
      qualified: analytics.countQualifiedLeads(),
      by_qualification: analytics.qualifiedLeadsByLabel(),
      outreach_ready: analytics.countOutreachReadyLeads(),
      lead_to_qualified_conversion: analytics.conversionLeadToQualified(),
    };
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/analytics/outreach
router.get('/outreach', (req, res) => {
  try {
    const data = {
      draft_quotations: analytics.countDraftQuotations(),
      quotations_by_status: analytics.quotationsByStatus(),
      total_quotations: analytics.countQuotations(),
      quotation_to_order_conversion: analytics.conversionQuotationToOrder(),
    };
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/analytics/outreach/drafts — recent draft quotations
router.get('/outreach/drafts', (req, res) => {
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const drafts = analytics.listRecentDraftQuotations(limit);
    return res.json({ success: true, data: drafts, meta: { count: drafts.length } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/analytics/customers
router.get('/customers', (req, res) => {
  try {
    const data = {
      total_conversations: analytics.countConversations(),
      conversations_by_status: analytics.conversationsByStatus(),
      inbound_messages: analytics.countInboundMessages(),
      outbound_messages: analytics.countOutboundMessages(),
      opt_out_conversations: analytics.countOptOutConversations(),
    };
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/analytics/orders
router.get('/orders', (req, res) => {
  try {
    const data = {
      total_orders: analytics.countOrders(),
      confirmed_orders: analytics.countConfirmedOrders(),
      orders_by_status: analytics.ordersByStatus(),
    };
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/analytics/enquiries
router.get('/enquiries', (req, res) => {
  try {
    const data = {
      enquiry_to_quotation_conversion: analytics.conversionEnquiryToQuotation(),
    };
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/analytics/campaigns
router.get('/campaigns', (req, res) => {
  try {
    const data = analytics.aggregateCampaignPerformance();
    const detailed = analytics.campaignPerformance();
    return res.json({ success: true, data: { summary: data, runs: detailed } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
