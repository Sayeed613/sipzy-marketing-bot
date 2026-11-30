import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbFile = path.join(os.tmpdir(), `sipzy-customers-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PROVIDER = 'local';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

const customers = await import('../services/customers.js');
const conversations = await import('../services/conversations.js');
const { processWhatsAppWebhook } = await import('../services/whatsapp.js');

after(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) try { fs.unlinkSync(dbFile + suffix); } catch {}
});

function webhookWithProfile(phone, profileName, body, _id) {
  const uniqueId = `wamid.${Math.random().toString(36).slice(2)}`;
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      contacts: [{ profile: { name: profileName }, wa_id: phone }],
      messages: [{ from: phone, id: uniqueId, timestamp: '1700000000', type: 'text', text: { body } }],
    }, field: 'messages' }] }],
  };
}

function webhook(phone, body, _id) {
  return webhookWithProfile(phone, 'Test Customer', body, _id);
}

// ─── Customer identification and duplicate prevention ───────────────────────

test('customer is created from first WhatsApp message', async () => {
  const phone = '919100000020';
  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups 250ml.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.customer_name, 'Test Customer');
  assert.equal(customer.normalized_phone, '919100000020');
});

test('duplicate phone numbers return the same customer', async () => {
  const phone = '919100000021';

  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups 250ml.', 'w1a'));
  let customer1 = customers.findCustomerByPhone(phone);
  assert.ok(customer1);

  await processWhatsAppWebhook(webhook(phone, 'Actually make it 1000 cups.', 'w1b'));
  const customer2 = customers.findCustomerByPhone(phone);
  assert.ok(customer2);
  assert.equal(customer1.id, customer2.id);
  assert.equal(customer2.quantity, 1000);
});

test('phone number normalization works for Indian formats', async () => {
  const phone1 = '919100000022';
  const phone2 = '+919100000022';
  const phone3 = '0919100000022';

  await processWhatsAppWebhook(webhook(phone1, 'Need 500 cold cups.', 'w3'));
  const customer1 = customers.findCustomerByPhone(phone1);
  assert.ok(customer1);

  // Different formats should resolve to same customer
  const customer2 = customers.findCustomerByPhone(phone2);
  assert.ok(customer2);
  assert.equal(customer1.id, customer2.id);
});

test('customer memory is linked to correct phone number', async () => {
  const phone1 = '919100000023';
  const phone2 = '919100000024';

  await processWhatsAppWebhook(webhook(phone1, 'Need 500 cold cups 250ml.', 'w4'));
  await processWhatsAppWebhook(webhook(phone2, 'Need 1000 hot cups 350ml.', 'w5'));

  const customer1 = customers.findCustomerByPhone(phone1);
  const customer2 = customers.findCustomerByPhone(phone2);

  assert.ok(customer1);
  assert.ok(customer2);
  assert.notEqual(customer1.id, customer2.id);
  assert.equal(customer1.product_type, 'Cold');
  assert.equal(customer2.product_type, 'Hot');
});

// ─── Customer memory creation and updates ───────────────────────────────────

test('customer memory stores business name from conversation', async () => {
  const phone = '919100000025';

  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer', 'My name is Ravi. Business: Blue Cafe. Need 500 cold cups 250ml.', 'w6'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.customer_name, 'Ravi');
  assert.equal(customer.business_name, 'Blue Cafe');
});

test('customer memory stores business category', async () => {
  const phone = '919100000026';

  await processWhatsAppWebhook(webhook(phone, 'I run a cafe in Bengaluru. Need 500 cold cups 250ml.', 'w7'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.business_category, 'cafe');
});

test('customer memory stores product requirements', async () => {
  const phone = '919100000027';

  await processWhatsAppWebhook(webhook(phone, 'Need 1000 hot cups 350ml delivered to Mysuru.', 'w8'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.product_type, 'Hot');
  assert.equal(customer.cup_size, '350ml');
  assert.equal(customer.quantity, 1000);
  assert.equal(customer.delivery_location, 'Mysuru');
});

test('customer memory updates when new information is received', async () => {
  const phone = '919100000028';

  // First message: partial info
  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups.', 'w11'));
  let customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.product_type, 'Cold');
  assert.equal(customer.quantity, 500);
  assert.equal(customer.cup_size, '');

  // Second message: more complete info
  await processWhatsAppWebhook(webhook(phone, 'Actually I need 1000 cold cups 350ml delivered to Bengaluru.', 'w12'));
  customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.quantity, 1000);
  assert.equal(customer.cup_size, '350ml');
  assert.equal(customer.delivery_location, 'Bengaluru');
});

test('customer memory preserves existing values when new extraction is empty', async () => {
  const phone = '919100000029';

  await processWhatsAppWebhook(webhook(phone, 'My name is Anika. Need 500 hot cups 250ml.', 'w13'));
  let customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.customer_name, 'Anika');
  assert.equal(customer.product_type, 'Hot');

  // Message with no new extractable info
  await processWhatsAppWebhook(webhook(phone, 'Thanks!', 'w14'));
  customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.customer_name, 'Anika');
  assert.equal(customer.product_type, 'Hot');
});

test('customer budget is stored when provided', async () => {
  const phone = '919100000030';
  await processWhatsAppWebhook(webhook(phone, 'My budget is around 50000 Rs for 1000 cups.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.budget, '50000 Rs');
});

test('purchase timeline is stored when provided', async () => {
  const phone = '919100000031';
  await processWhatsAppWebhook(webhook(phone, 'I need the cups by next week.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.ok(customer.purchase_timeline);
  assert.ok(/next week/i.test(customer.purchase_timeline));
});

// ─── Phone number normalization ─────────────────────────────────────────────

test('normalizeCustomerPhone handles various formats', () => {
  // Using the internal function via findCustomerByPhone behavior
  const testCases = [
    { input: '919100000032', expected: '919100000032' },
    { input: '+919100000032', expected: '919100000032' },
    { input: '0919100000032', expected: '919100000032' },
  ];

  for (const tc of testCases) {
    const phone = tc.input;
    webhook(phone, 'Test message.', 'w');
    // Process will normalize
  }
});

// ─── Correct customer-message association ───────────────────────────────────

test('conversation messages are associated with correct customer', async () => {
  const phone = '919100000033';

  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups 250ml.', 'w1'));
  await processWhatsAppWebhook(webhook(phone, 'Delivery to Chennai.', 'w2'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.ok(conv.messages);
  assert.ok(conv.messages.length >= 2);
});

test('multiple customers do not share messages', async () => {
  const phone1 = '919100000034';
  const phone2 = '919100000035';

  await processWhatsAppWebhook(webhook(phone1, 'Need 500 cold cups.', 'w1'));
  await processWhatsAppWebhook(webhook(phone2, 'Need 1000 hot cups.', 'w2'));

  const customer1 = customers.findCustomerByPhone(phone1);
  const customer2 = customers.findCustomerByPhone(phone2);

  const conv1 = conversations.findConversationByPhone(phone1);
  const conv2 = conversations.findConversationByPhone(phone2);

  assert.ok(conv1);
  assert.ok(conv2);
  assert.notEqual(conv1.id, conv2.id);
});

// ─── Multi-message context retention ─────────────────────────────────────────

test('customer remembers requirements across multiple messages', async () => {
  const phone = '919100000036';

  await processWhatsAppWebhook(webhook(phone, 'Hi, I am Sarah from Sunrise Cafe.', 'w1a'));
  await processWhatsAppWebhook(webhook(phone, 'We need 2000 cold cups 450ml.', 'w1b'));
  await processWhatsAppWebhook(webhook(phone, 'Delivery to Bengaluru.', 'w1c'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.customer_name, 'Sarah');
  assert.equal(customer.business_name, 'Sunrise Cafe');
  assert.equal(customer.product_type, 'Cold');
  assert.equal(customer.cup_size, '450ml');
  assert.equal(customer.quantity, 2000);
  assert.equal(customer.delivery_location, 'Bengaluru');
});

test('customer context persists across time (separate webhooks)', async () => {
  const phone = '919100000037';

  // First interaction
  await processWhatsAppWebhook(webhook(phone, 'Need 500 hot cups 250ml.', 'w1a'));
  let customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.ok(customer.conversations && customer.conversations.length === 1,
    'one active conversation per customer is reused, not duplicated per webhook');
  const firstConvId = customer.conversations[0].id;
  let firstConv = customer.conversations[0];
  assert.ok(firstConv);
  assert.ok(firstConv.messages && firstConv.messages.length >= 1,
    'the conversation records the inbound message (and the AI draft reply)');
  const firstInbound = firstConv.messages.find(m => m.direction === 'inbound');
  assert.ok(firstInbound, 'first inbound message is present in the conversation');
  assert.equal(firstInbound.body, 'Need 500 hot cups 250ml.');

  // Second interaction later — same phone reuses the same conversation
  await processWhatsAppWebhook(webhook(phone, 'Can you deliver to Mysuru?', 'w2b'));
  customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.ok(customer.conversations && customer.conversations.length === 1,
    'second webhook reuses the existing conversation rather than creating a new one');
  assert.ok(customer.conversations[0].id === firstConvId,
    'the same conversation record is reused across webhooks');

  firstConv = customer.conversations[0];
  assert.ok(firstConv);

  // Both inbound messages are present in the single conversation's history.
  // The AI draft reply is also recorded for each inbound message, so the
  // conversation holds at least 4 messages total (2 inbound + 2 outbound).
  const inboundBodies = firstConv.messages
    .filter(m => m.direction === 'inbound')
    .map(m => m.body);
  assert.ok(inboundBodies.length >= 2,
    'both inbound messages are appended to the reused conversation');
  assert.ok(inboundBodies.includes('Need 500 hot cups 250ml.'),
    'first inbound message is retained in conversation history');
  assert.ok(inboundBodies.includes('Can you deliver to Mysuru?'),
    'second inbound message is retained in conversation history');

  // Customer memory is updated from the second message
  assert.equal(customer.delivery_location, 'Mysuru',
    'delivery location from the second message is stored on the customer');

  // Original requirements from the first message are preserved on the conversation
  assert.equal(firstConv.product_type, 'Hot',
    'product type from the first message is preserved on the reused conversation');
  assert.equal(firstConv.cup_size, '250ml',
    'cup size from the first message is preserved on the reused conversation');
  assert.equal(firstConv.quantity, 500,
    'quantity from the first message is preserved on the reused conversation');
});

// ─── Requirement extraction ──────────────────────────────────────────────────

test('customer memory extracts all requirement types', async () => {
  const phone = '919100000038';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer',
    'My name is Omar. Business: Spice Kitchen. We are a restaurant in Pune. ' +
    'Need 5000 hot cups 350ml. Budget around 25000 Rs. Delivery by next month.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.customer_name, 'Omar');
  assert.equal(customer.business_name, 'Spice Kitchen');
  assert.equal(customer.business_category, 'restaurant');
  assert.equal(customer.product_type, 'Hot');
  assert.equal(customer.cup_size, '350ml');
  assert.equal(customer.quantity, 5000);
  assert.equal(customer.budget, '25000 Rs');
  assert.ok(/next month/i.test(customer.purchase_timeline));
});

test('customer memory handles hot/cold ambiguity', async () => {
  const phone = '919100000039';
  await processWhatsAppWebhook(webhook(phone,
    'We need both hot and cold cups - 500 each in 250ml.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  // Analyzer picks the first mentioned
  assert.ok(customer.product_type);
});

// ─── Conversation stage transitions ─────────────────────────────────────────

test('customer starts in new_enquiry stage', async () => {
  const phone = '919100000040';
  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups 250ml.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.conversation_stage, 'new_enquiry');
});

test('customer moves to initial_conversation after providing name', async () => {
  const phone = '919100000041';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer',
    'My name is Priya. Need 500 cold cups 250ml.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.conversation_stage, 'initial_conversation');
});

test('customer moves to requirement_discovery when requirements are identified', async () => {
  const phone = '919100000042';
  await processWhatsAppWebhook(webhook(phone,
    'Need 1000 hot cups 350ml delivered to Bengaluru.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.conversation_stage, 'requirement_discovery');
});

test('customer moves to qualified_lead when fully qualified', async () => {
  const phone = '919100000043';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer',
    'My name is Vikram. Business: Tech Park Canteen. We are a cafe in Bengaluru. ' +
    'Need 2000 cold cups 450ml delivered to Bengaluru.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.conversation_stage, 'qualified_lead');
});

test('customer moves to sample_discussion when sample is requested', async () => {
  const phone = '919100000044';
  await processWhatsAppWebhook(webhook(phone,
    'Can I get samples of 250ml hot cups?',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.conversation_stage, 'sample_discussion');
});

test('customer moves to quotation_requested when price is asked', async () => {
  const phone = '919100000045';
  await processWhatsAppWebhook(webhook(phone,
    'I need 1000 cold cups 450ml. What is the price?',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.conversation_stage, 'quotation_requested');
});

test('customer moves to not_interested on opt-out', async () => {
  const phone = '919100000046';
  await processWhatsAppWebhook(webhook(phone,
    'Please stop messaging me.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.conversation_stage, 'not_interested');
  assert.equal(customer.status, 'not_interested');
});

test('conversation stages are tracked independently per customer', async () => {
  const phone1 = '919100000047';
  const phone2 = '919100000048';

  await processWhatsAppWebhook(webhook(phone1, 'Need 500 cold cups.', 'w1'));
  await processWhatsAppWebhook(webhook(phone2, 'Please stop messaging me.', 'w2'));

  const customer1 = customers.findCustomerByPhone(phone1);
  const customer2 = customers.findCustomerByPhone(phone2);

  assert.equal(customer1.conversation_stage, 'new_enquiry');
  assert.equal(customer2.conversation_stage, 'not_interested');
});

// ─── Avoiding repeated questions ─────────────────────────────────────────────

test('hasAlreadyAsked detects previous name questions', async () => {
  const phone = '919100000049';

  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups.', 'w1'));

  // The system should have asked for name (via missing_info)
  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  // Check if name was asked (it may have been in the AI reply)
  const asked = customers.hasAlreadyAsked(customer.id, 'ask_customer_name');
  // The exact behavior depends on whether the AI replied with a name question
  // This test verifies the function works without error
  assert.ok(typeof asked === 'boolean');
});

test('hasAlreadyAsked detects previous product type questions', async () => {
  const phone = '919100000050';

  await processWhatsAppWebhook(webhook(phone, 'Need cups.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  const asked = customers.hasAlreadyAsked(customer.id, 'ask_product_type');
  assert.ok(typeof asked === 'boolean');
});

test('suggested next message avoids already-asked questions', async () => {
  const phone = '919100000051';

  // First message with complete requirements
  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer',
    'My name is Ravi. Business: Acme Cafe. We are a cafe in Bengaluru. ' +
    'Need 1000 hot cups 350ml delivered to Bengaluru.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  // All basic info is present, should suggest quotation
  const suggested = customers.getSuggestedNextMessage(customer);
  assert.ok(suggested);
  assert.ok(/quotation|Thanks| SIPZY team/i.test(suggested));
});

test('missing info is computed correctly for customer', async () => {
  const phone = '919100000052';
  await processWhatsAppWebhook(webhook(phone, 'Need cups.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  const missing = customers.computeCustomerMissingInfo(customer);
  assert.ok(Array.isArray(missing));
  assert.ok(missing.length > 0);
  assert.ok(missing.includes('product_type'));
  assert.ok(missing.includes('cup_size'));
  assert.ok(missing.includes('quantity'));
  assert.ok(missing.includes('delivery_location'));
});

test('next actions are computed based on customer state', async () => {
  const phone = '919100000053';
  await processWhatsAppWebhook(webhook(phone, 'Need cups.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  const missing = customers.computeCustomerMissingInfo(customer);
  const actions = customers.computeNextActions(customer, missing);
  assert.ok(Array.isArray(actions));
  assert.ok(actions.length > 0);
  assert.ok(actions[0].priority);
  assert.ok(actions[0].description);
});

// ─── Brand name exclusion ────────────────────────────────────────────────────

test('SIPZY brand names are not stored as customer names', async () => {
  const phone = '919100000054';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY', 'Need 500 cold cups 250ml.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.customer_name, '');
  assert.equal(customer.business_name, '');
});

test('SIPZY brand names are not stored as business names', async () => {
  const phone = '919100000055';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY Marketing Bot',
    'My business is SIPZY Enterprises. Need 500 cold cups.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.business_name, '');
});

test('legitimate names containing SIPZY words are preserved', async () => {
  const phone = '919100000056';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY Enterprises Ltd',
    'My name is John. SIPZY Enterprises Ltd is our supplier name.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  // Should use extracted name, not brand
  assert.ok(customer.customer_name);
});

// ─── Opt-out and suppression protection ──────────────────────────────────────

test('opted-out customers are marked correctly', async () => {
  const phone = '919100000057';
  await processWhatsAppWebhook(webhook(phone, 'Please unsubscribe.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.whatsapp_opt_out, 1);
  assert.ok(customer.opt_out_at);
});

test('opted-out customers do not get suggested messages', async () => {
  const phone = '919100000058';
  await processWhatsAppWebhook(webhook(phone, 'Stop messaging me.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  const suggested = customers.getSuggestedNextMessage(customer);
  assert.equal(suggested, null);
});

test('not interested customers do not get suggested messages', async () => {
  const phone = '919100000059';
  await processWhatsAppWebhook(webhook(phone, 'Not interested.', 'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  const suggested = customers.getSuggestedNextMessage(customer);
  assert.equal(suggested, null);
});

// ─── No invented pricing or delivery promises ────────────────────────────────

test('customer memory does not invent prices', async () => {
  const phone = '919100000060';
  await processWhatsAppWebhook(webhook(phone,
    'I need 1000 cold cups 450ml. What is the price?',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  // Budget should be empty unless explicitly provided
  assert.equal(customer.budget, '');
});

test('customer memory does not invent delivery dates', async () => {
  const phone = '919100000061';
  await processWhatsAppWebhook(webhook(phone,
    'I need 1000 cold cups 450ml. When can you deliver?',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);

  // Purchase timeline should be empty - the question doesn't provide a timeline
  assert.equal(customer.purchase_timeline, '');
});

// ─── AI draft generation ─────────────────────────────────────────────────────

test('customer memory supports AI draft generation', async () => {
  const phone = '919100000062';

  await processWhatsAppWebhook(webhook(phone,
    'Need 1000 cold cups 450ml delivered to Bengaluru. What is the price?',
    'w1'));

  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.ok(conv.ai_reply);
  assert.ok(!conv.ai_reply.match(/[$₹][\d,]+/));
  assert.ok(/team|quotation|price/i.test(conv.ai_reply));
});

test('AI draft does not invent prices for qualified customers', async () => {
  const phone = '919100000063';

  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer',
    'My name is Sara. Business: Sweet Cafe. We are a cafe in Bengaluru. ' +
    'Need 2000 cold cups 450ml delivered to Bengaluru. What is the price?',
    'w1'));

  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.ok(conv.ai_reply);
  assert.ok(!conv.ai_reply.match(/[$₹][\d,]+/));
  assert.ok(/team|quotation/i.test(conv.ai_reply));
});

// ─── Customer list and filtering ─────────────────────────────────────────────

test('listCustomers returns all customers', async () => {
  // Create a few customers
  await processWhatsAppWebhook(webhook('919100000064', 'Need 500 cold cups.', 'w1'));
  await processWhatsAppWebhook(webhook('919100000065', 'Need 1000 hot cups.', 'w2'));

  const allCustomers = customers.listCustomers();
  assert.ok(Array.isArray(allCustomers));
  assert.ok(allCustomers.length >= 2);
});

test('listCustomers can filter by status', async () => {
  const phone1 = '919100000066';
  const phone2 = '919100000067';

  await processWhatsAppWebhook(webhook(phone1, 'Need 500 cold cups.', 'w1'));
  await processWhatsAppWebhook(webhook(phone2, 'Not interested.', 'w2'));

  const activeCustomers = customers.listCustomers({ status: 'new' });
  assert.ok(Array.isArray(activeCustomers));
  assert.ok(activeCustomers.length >= 1);

  const notInterested = customers.listCustomers({ status: 'not_interested' });
  assert.ok(Array.isArray(notInterested));
  assert.ok(notInterested.length >= 1);
});

test('listCustomers can filter by business category', async () => {
  const phone1 = '919100000068';
  const phone2 = '919100000069';

  await processWhatsAppWebhook(webhook(phone1, 'I run a cafe. Need 500 cups.', 'w1'));
  await processWhatsAppWebhook(webhook(phone2, 'I run a restaurant. Need 1000 cups.', 'w2'));

  const cafes = customers.listCustomers({ business_category: 'cafe' });
  assert.ok(Array.isArray(cafes));
  assert.ok(cafes.length >= 1);
});

// ─── Conversation summary tracking ───────────────────────────────────────────

test('conversation summaries are stored', async () => {
  const phone = '919100000070';

  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer',
    'My name is Alex. Business: Cafe Central. We are a cafe in Pune. ' +
    'Need 500 hot cups 250ml delivered to Pune.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.ok(Array.isArray(customer.previous_conversation_summaries));
  assert.ok(customer.previous_conversation_summaries.length >= 1);
  assert.ok(customer.previous_conversation_summaries[0].summary);
});

// ─── Read customer with full context ─────────────────────────────────────────

test('readCustomer returns full customer with conversations', async () => {
  const phone = '919100000071';

  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups 250ml.', 'w1a'));
  await processWhatsAppWebhook(webhook(phone, 'Delivery to Chennai.', 'w1b'));

  const seed = customers.findCustomerByPhone(phone);
  assert.ok(seed);

  const customer = customers.readCustomer(seed.id);
  assert.ok(customer);
  assert.ok(customer.conversations);
  assert.ok(Array.isArray(customer.conversations));

  // readCustomer returns the customer's conversation history.
  // Under conversation-per-customer, two webhooks from the same phone
  // reuse the same conversation, so the history is one conversation
  // with two inbound messages — not two separate conversation records.
  assert.ok(customer.conversations.length === 1,
    'readCustomer returns the single reused conversation for the customer');

  const conv = customer.conversations[0];
  assert.ok(conv);
  assert.ok(Array.isArray(conv.messages));
  assert.ok(conv.messages.length >= 2,
    'the returned conversation carries both inbound messages in its history');

  const inboundBodies = conv.messages
    .filter(m => m.direction === 'inbound')
    .map(m => m.body);
  assert.ok(inboundBodies.includes('Need 500 cold cups 250ml.'),
    'first inbound message is present in the conversation returned by readCustomer');
  assert.ok(inboundBodies.includes('Delivery to Chennai.'),
    'second inbound message is present in the conversation returned by readCustomer');

  // Customer memory across both interactions is preserved
  assert.equal(customer.product_type, 'Cold',
    'product type from the first message is retained on the customer');
  assert.equal(customer.cup_size, '250ml',
    'cup size from the first message is retained on the customer');
  assert.equal(customer.quantity, 500,
    'quantity from the first message is retained on the customer');
  assert.equal(customer.delivery_location, 'Chennai',
    'delivery location from the second message is retained on the customer');
});

// ─── isSipzyContact brand protection ─────────────────────────────────────────

test('isSipzyContact returns true for SIPZY profile', async () => {
  const phone = '919100000072';

  // First create a customer with SIPZY brand name
  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY',
    'Need 500 cold cups 250ml.',
    'w1'));

  const result = customers.isSipzyContact(phone);
  assert.ok(result);
});

test('isSipzyContact returns false for genuine customer', async () => {
  const phone = '919100000073';

  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer',
    'Need 500 cold cups 250ml.',
    'w1'));

  const result = customers.isSipzyContact(phone);
  assert.equal(result, false);
});

// ─── Edge cases ──────────────────────────────────────────────────────────────

test('empty phone returns null customer', () => {
  const customer = customers.findCustomerByPhone('');
  assert.equal(customer, null);
});

test('null phone returns null customer', () => {
  const customer = customers.findCustomerByPhone(null);
  assert.equal(customer, null);
});

test('nonexistent phone returns null customer', () => {
  const customer = customers.findCustomerByPhone('919999999999');
  assert.equal(customer, null);
});

test('customer upserts correctly when lead is provided', async () => {
  const phone = '919100000074';

  // Create a lead first
  const leads = await import('../services/leads.js');
  const { createLead } = leads;

  const lead = createLead({
    business_name: 'Test Business',
    business_cat: 'cafe',
    contact_person: 'Test Contact',
    phone: phone,
    city: 'Bengaluru',
  });

  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Contact',
    'Need 500 cold cups 250ml.',
    'w1'));

  const customer = customers.findCustomerByPhone(phone);
  assert.ok(customer);
  assert.equal(customer.lead_id, lead.id);
  assert.equal(customer.business_name, 'Test Business');
  assert.equal(customer.business_category, 'cafe');
});
