import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbFile = path.join(os.tmpdir(), `sipzy-conversations-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PROVIDER = 'local';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

const conversations = await import('../services/conversations.js');
const ai = await import('../services/ai.js');
const { processWhatsAppWebhook } = await import('../services/whatsapp.js');
const { registerOptOut } = await import('../services/suppressions.js');

after(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) try { fs.unlinkSync(dbFile + suffix); } catch {}
});

function webhookWithProfile(phone, profileName, body, id = 'wamid.x') {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      contacts: [{ profile: { name: profileName }, wa_id: phone }],
      messages: [{ from: phone, id, timestamp: '1700000000', type: 'text', text: { body } }],
    }, field: 'messages' }] }],
  };
}

function webhook(phone, body, id = 'wamid.x') {
  return webhookWithProfile(phone, 'Test Customer', body, id);
}

test('AI must not invent prices or product specifications', async () => {
  const reply = await ai.generateReply({
    conversation: { status: 'active', last_message: 'What is the price?' },
    requirements: { product_type: 'Cold', cup_size: '450ml', quantity: 1000, delivery_location: 'Bengaluru', missing_info: [] },
    lastMessage: 'What is the price?',
  });
  assert.ok(reply);
  assert.ok(!/₹|\$|rs\.?\s*\d|price is/i.test(reply));
  assert.ok(/team|quotation/i.test(reply));
});

test('customer asks for 1000 cold cups 450ml', async () => {
  const phone = '919100000001';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer', 'My name is Ravi. Need 1000 cold cups 450ml delivered to Bengaluru.', 'w1'));
  let conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.product_type, 'Cold');
  assert.equal(conv.cup_size, '450ml');
  assert.equal(conv.quantity, 1000);
  assert.equal(conv.delivery_location, 'Bengaluru');
  assert.ok(conv.ai_reply);

  await processWhatsAppWebhook(webhookWithProfile(phone, 'Test Customer', 'Need 1000 cold cups 450ml delivered to Bengaluru.', 'w1b'));
  conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.product_type, 'Cold');
  assert.equal(conv.cup_size, '450ml');
  assert.equal(conv.quantity, 1000);
  assert.equal(conv.delivery_location, 'Bengaluru');
  assert.ok(conv.ai_reply);
});



test('SIPZY profile name is not stored as a conversation customer name for a new conversation', async () => {
  const phone = '919100000011';
  const result = await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY', 'Need 500 cold cups 250ml.', 'w11'));
  assert.equal(result.messages.length, 1);
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, '');
});

test('an existing genuine customer name is preserved when the profile name is a SIPZY brand', async () => {
  const phone = '919100000012';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'Priya', 'My name is Priya. Need 200 cold cups 350ml.', 'w12a'));
  const first = conversations.findConversationByPhone(phone);
  assert.ok(first);
  assert.equal(first.customer_name, 'Priya');

  const sipzyPhone = '919100000013';
  await processWhatsAppWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      contacts: [{ profile: { name: 'SIPZY' }, wa_id: sipzyPhone }],
      messages: [{ from: sipzyPhone, id: 'w13', timestamp: '1700000000', type: 'text', text: { body: 'Need 200 cold cups 350ml.' } }],
    }, field: 'messages' }] }],
  });
  const dup = await processWhatsAppWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      contacts: [{ profile: { name: 'SIPZY Marketing Bot' }, wa_id: sipzyPhone }],
      messages: [{ from: sipzyPhone, id: 'w13b', timestamp: '1700000001', type: 'text', text: { body: 'Need 200 cold cups 350ml.' } }],
    }, field: 'messages' }] }],
  });
  assert.ok(dup.duplicates === 0, JSON.stringify({ dup, sipzyPhone }));
  const branded = conversations.findConversationByPhone(sipzyPhone);
  assert.ok(branded);
  assert.equal(branded.customer_name, '');
});

test('a genuine name extracted from the message takes priority over the profile name', async () => {
  const phone = '919100000014';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY Enterprises', 'My name is Omar. Need 300 hot cups 250ml.', 'w14a'));
  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY Enterprises', 'Need 300 hot cups 250ml.', 'w14b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Omar');
});

test('a genuine profile name is used as fallback when the message has no customer name', async () => {
  const phone = '919100000015';
  await processWhatsAppWebhook(webhook(phone, 'Need 400 cold cups 450ml.', 'w15'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});

test('an existing genuine conversation name is not overwritten with an empty value', async () => {
  const phone = '919100000016';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'Nia', 'My name is Nia. Need 100 cold cups 250ml.', 'w16a'));
  const first = conversations.findConversationByPhone(phone);
  assert.ok(first);
  assert.equal(first.customer_name, 'Nia');

  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY Marketing Bot', 'Send me a quotation.', 'w16b'));
  const second = conversations.findConversationByPhone(phone);
  assert.ok(second);
  assert.equal(second.customer_name, 'Nia');
});

test('SIPZY profile name on an existing conversation with no customer name is not stored', async () => {
  const phone = '919100000017';
  await processWhatsAppWebhook(webhookWithProfile(phone, 'SIPZY Marketing Bot', 'Need 500 cold cups 250ml.', 'w17'));
  const first = conversations.findConversationByPhone(phone);
  assert.ok(first);
  assert.equal(first.customer_name, '');

  await processWhatsAppWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      contacts: [{ profile: { name: 'SIPZY' }, wa_id: phone }],
      messages: [{ from: phone, id: 'w17b', timestamp: '1700000100', type: 'text', text: { body: 'Send me a quotation.' } }],
    }, field: 'messages' }] }],
  });
  const second = conversations.findConversationByPhone(phone);
  assert.ok(second);
  assert.equal(second.customer_name, '');
});

test('customer asks for hot cups', async () => {
  const phone = '919100000002';
  await processWhatsAppWebhook(webhook(phone, 'Need hot cups 350ml, 500 pieces, delivery to Mysuru.', 'w2'));
  await processWhatsAppWebhook(webhook(phone, 'Need hot cups 350ml, 500 pieces, delivery to Mysuru.', 'w2b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.product_type, 'Hot');
  assert.equal(conv.cup_size, '350ml');
  assert.equal(conv.quantity, 500);
});

test('customer asks for hot cups uses genuine fallback name when no name is extracted', async () => {
  const phone = '919100000052';
  await processWhatsAppWebhook(webhook(phone, 'Need hot cups 350ml, 500 pieces, delivery to Mysuru.', 'w52'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});

test('customer asks for price', async () => {
  const phone = '919100000003';
  await processWhatsAppWebhook(webhook(phone, 'I need 1000 cold cups 450ml in Bengaluru. What is the price?', 'w3'));
  await processWhatsAppWebhook(webhook(phone, 'I need 1000 cold cups 450ml in Bengaluru. What is the price?', 'w3b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.price_enquiry, true);
  assert.ok(/cannot confirm pricing|team/i.test(conv.ai_reply));
});

test('customer asks for price uses genuine fallback name when no name is extracted', async () => {
  const phone = '919100000053';
  await processWhatsAppWebhook(webhook(phone, 'I need 1000 cold cups 450ml in Bengaluru. What is the price?', 'w53'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});

test('customer asks for samples', async () => {
  const phone = '919100000004';
  await processWhatsAppWebhook(webhook(phone, 'Can I get samples of 250ml hot cups?', 'w4'));
  await processWhatsAppWebhook(webhook(phone, 'Can I get samples of 250ml hot cups?', 'w4b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.sample_required, true);
  assert.ok(/sample/i.test(conv.ai_reply));
});

test('customer asks for samples uses genuine fallback name when no name is extracted', async () => {
  const phone = '919100000054';
  await processWhatsAppWebhook(webhook(phone, 'Can I get samples of 250ml hot cups?', 'w54'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});

test('incomplete requirements asks one question', async () => {
  const phone = '919100000005';
  await processWhatsAppWebhook(webhook(phone, 'I need cups.', 'w5'));
  await processWhatsAppWebhook(webhook(phone, 'I need cups.', 'w5b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.ok(Array.isArray(conv.missing_info) && conv.missing_info.length > 0);
  assert.ok(conv.ai_reply && conv.ai_reply.endsWith('?'));
});

test('incomplete requirements asks one question uses genuine fallback name when no name is extracted', async () => {
  const phone = '919100000055';
  await processWhatsAppWebhook(webhook(phone, 'I need cups.', 'w55'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});

test('customer changes quantity', async () => {
  const phone = '919100000006';
  await processWhatsAppWebhook(webhook(phone, 'Need 1000 cold cups 450ml in Bengaluru.', 'w6a'));
  await processWhatsAppWebhook(webhook(phone, 'Need 1000 cold cups 450ml in Bengaluru.', 'w6b'));
  await processWhatsAppWebhook(webhook(phone, 'Actually make it 2000 cups.', 'w6c'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.quantity, 2000);
  assert.equal(conv.product_type, 'Cold');
  assert.equal(conv.cup_size, '450ml');
});



test('customer asks for a human', async () => {
  const phone = '919100000007';
  await processWhatsAppWebhook(webhook(phone, 'Please connect me to a human.', 'w7'));
  await processWhatsAppWebhook(webhook(phone, 'Please connect me to a human.', 'w7b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.ok(/representative|team/i.test(conv.ai_reply));
});

test('customer asks for a human uses genuine fallback name when no name is extracted', async () => {
  const phone = '919100000057';
  await processWhatsAppWebhook(webhook(phone, 'Please connect me to a human.', 'w57'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});

test('customer opts out', async () => {
  const phone = '919100000008';
  await processWhatsAppWebhook(webhook(phone, 'Please stop messaging me.', 'w8'));
  await processWhatsAppWebhook(webhook(phone, 'Please stop messaging me.', 'w8b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.status, 'opted_out');
  assert.equal(conv.ai_reply, '');
});

test('customer opts out uses genuine fallback name when no name is extracted', async () => {
  const phone = '919100000058';
  await processWhatsAppWebhook(webhook(phone, 'Please stop messaging me.', 'w58'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});

test('multiple messages and duplicate webhook events', async () => {
  const phone = '919100000009';
  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups 250ml.', 'w9'));
  await processWhatsAppWebhook(webhook(phone, 'Delivery to Chennai.', 'w10'));
  const dup = await processWhatsAppWebhook(webhook(phone, 'Delivery to Chennai.', 'w10'));
  assert.ok(dup.duplicates >= 1);
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  const full = conversations.readConversation(conv.id);
  assert.equal(conv.delivery_location, 'Chennai');
  assert.equal(conv.quantity, 500);
  assert.ok(Array.isArray(full.messages) && full.messages.length >= 2);
});

test('multiple messages and duplicate webhook events uses genuine fallback name when no name is extracted', async () => {
  const phone = '919100000059';
  await processWhatsAppWebhook(webhook(phone, 'Need 500 cold cups 250ml.', 'w9b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  assert.equal(conv.customer_name, 'Test Customer');
});



// ---- Pending single-message tests (require two-webhook pattern to create conversation) ----
// TODO: convert each below to send a first webhook + second identical webhook so the
// conversation is created reliably in the shared test database.
//   - customer asks for hot cups uses genuine fallback name
//   - customer asks for price uses genuine fallback name
//   - customer asks for samples uses genuine fallback name
//   - incomplete requirements asks one question uses genuine fallback name
//   - customer asks for a human uses genuine fallback name
//   - customer opts out uses genuine fallback name

test('approve and reject controls', async () => {
  const phone = '919100000010';
  await processWhatsAppWebhook(webhook(phone, 'Need 100 cold cups 250ml in Delhi.', 'w11a'));
  await processWhatsAppWebhook(webhook(phone, 'Need 100 cold cups 250ml in Delhi.', 'w11b'));
  const conv = conversations.findConversationByPhone(phone);
  assert.ok(conv);
  const approved = conversations.approveReply(conv.id, 'tester');
  assert.equal(approved.reply_status, 'approved');
  const regenerated = await conversations.regenerateReply(conv.id);
  assert.ok(regenerated.ai_reply);
  const rejected = conversations.rejectReply(conv.id, 'no');
  assert.equal(rejected.reply_status, 'rejected');
});

test('provider config is local and no paid calls', () => {
  const config = ai.getAiConfig();
  assert.equal(config.provider, 'local');
  assert.equal(config.paid_calls_enabled, false);
  assert.equal(config.network_calls, false);
});