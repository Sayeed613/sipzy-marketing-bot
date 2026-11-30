import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMessage, isSipzyBrandName, buildCustomerName } from '../services/analyzer.js';
// imported for local-reply safety tests only
import { generateLocalReply } from '../services/ai.js';

import buildEnquiryFromAnalysis from '../services/build-enquiry-from-analysis.js';

// ─── buildEnquiryFromAnalysis: unit tests ────────────────────────────────────

test('buildEnquiryFromAnalysis: body-extracted customer name overrides profile name when present', () => {
  const m = analyzeMessage(
    'Hi SIPZY, I am Acme Cafe. We need 500 hot 250ml cups. Share pricing.',
  );
  assert.equal(m.customer_name, 'Acme Cafe');
  const result = buildEnquiryFromAnalysis(m, {
    profile: { name: 'Acme Corp' },
    wa_id: '12345',
  });
  assert.equal(result.data.customer_name, 'Acme Cafe');
  assert.equal(result.data.business_name, 'Acme Corp');
  assert.ok(result.errors.length === 0);
});

test('buildEnquiryFromAnalysis: body-extracted business name overrides profile name when present', () => {
  const m = analyzeMessage(
    'My name is Ravi. Business: Blue Cafe. Need 5000 cold cups 350ml. Delivery to Bengaluru.',
  );
  assert.equal(m.customer_name, 'Ravi');
  assert.equal(m.business_name, 'Blue Cafe');
  const result = buildEnquiryFromAnalysis(m, {
    profile: { name: 'Test Customer' },
    wa_id: '12345',
  });
  assert.equal(result.data.customer_name, 'Ravi');
  assert.equal(result.data.business_name, 'Blue Cafe');
  assert.ok(result.errors.length === 0);
});

test('buildEnquiryFromAnalysis: passes through safe quantities, product_type and cup_size', () => {
  const analysis = analyzeMessage('Need 500 cold cups in 350ml. What is the price?');
  const result = buildEnquiryFromAnalysis(analysis, {
    profile: { name: 'Test Customer' },
    wa_id: '12345',
  });
  assert.equal(result.data.quantity, 500);
  assert.equal(result.data.product_type, 'Cold');
  assert.equal(result.data.cup_size, '350ml');
});

test('buildEnquiryFromAnalysis: passes through product_type and cup_size for hot 250ml', () => {
  const analysis = analyzeMessage('Need 500 hot cups 250ml. What is the price?');
  const result = buildEnquiryFromAnalysis(analysis, {
    profile: { name: 'Test Customer' },
    wa_id: '12345',
  });
  assert.equal(result.data.quantity, 500);
  assert.equal(result.data.product_type, 'Hot');
  assert.equal(result.data.cup_size, '250ml');
});

test('buildEnquiryFromAnalysis: returns empty customer/business name for brand-only messages', () => {
  const analysis = analyzeMessage('I am SIPZY Marketing Bot. Need 2500 cups.');
  const { data } = buildEnquiryFromAnalysis(analysis, {
    profile: { name: 'SIPZY Marketing Bot' },
    wa_id: '12345',
  });
  assert.equal(data.customer_name, '');
  assert.equal(data.business_name, '');
});

test('buildEnquiryFromAnalysis: keeps brand names out of built names via buildCustomerName', () => {
  const m = analyzeMessage('Hi SIPZY, we are SIPZY Marketing Bot. Quotes please.');
  assert.equal(m.customer_name, null);
  assert.equal(m.business_name, null);
  const result = buildEnquiryFromAnalysis(m, {
    profile: { name: 'SIPZY Marketing Bot' },
    wa_id: '12345',
  });
  assert.equal(result.data.customer_name, '');
  assert.equal(result.data.business_name, '');
  assert.equal(result.errors.length, 0);
});

test('buildEnquiryFromAnalysis: returns empty customer/business name for quantity-only messages', () => {
  const analysis = analyzeMessage('Need 5000 cups.');
  const { data } = buildEnquiryFromAnalysis(analysis, {
    profile: { name: 'Test Customer' },
    wa_id: '12345',
  });
  assert.equal(data.customer_name, '');
  assert.equal(data.business_name, '');
  assert.equal(data.quantity, 5000);
});

// ─── local reply: safety assertions retained ──────────────────────────────────

test('local reply draft does not invent prices/availability/delivery when names are missing', () => {
  const quoteBody = generateLocalReply({
    intent: 'quote_requested',
    product_type: 'Hot',
    cup_size: '250ml',
    quantity: 500,
    customer_name: null,
    business_name: null,
    delivery_location: null,
    opt_out: false,
    lastMessage: 'What is the price?',
    missing_info: ['customer_name', 'business_name', 'delivery_location'],
  });

  assert.ok(!quoteBody.match(/[$â¤][\\d,]+/));
  assert.ok(!quoteBody.match(/deliver.*in.*/i));
  assert.ok(!quoteBody.match(/ready.*in.*/i));
  assert.ok(!quoteBody.match(/we have|we can|we will be/i));
});

test('local reply draft uses a generic handover reply and avoids inventing anything', () => {
  // Current local draft reply does not emit product_type/cup_size in the text,
  // and does not invent prices, delivery timing, or availability promises.
  const draft = generateLocalReply({
    intent: 'quote_requested',
    product_type: 'Hot',
    cup_size: '250ml',
    quantity: 500,
    customer_name: 'Acme Cafe',
    business_name: 'Acme Cafe',
    delivery_location: null,
    opt_out: false,
    lastMessage: 'What is the price?',
    missing_info: ['delivery_location'],
  });

  assert.ok(!draft.match(/[$â¤][\\d,]+/));
  assert.ok(!draft.match(/deliver.*in.*/i));
  assert.ok(!draft.match(/ready.*in.*/i));
  assert.ok(!draft.match(/we have|we can|we will be/i));
  // Do not assert the reply contains a specific customer/business name: the
  // current local draft reply is not specified to insert it.
});
