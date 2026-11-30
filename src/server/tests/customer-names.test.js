import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  SIPZY_BRAND_NAMES,
  isSipzyBrandName,
  buildCustomerName,
  pickPreferredNameMissingField,
} from '../services/customer-names.js';

// Genuine business/customer names the spec wants preserved.
const GENUINE_NAMES = [
  'Acme Cafe',
  'Bluebird Cafe',
  'Ravi',
  'Blue Cafe',
  'Anika',
  'ZISH Cafe',
  'Sunrise Roasters',
];

test('SIPZY brand aliases are recognised project-wide', () => {
  const aliases = [
    'SIPZY',
    'sipzy',
    'SIPZY Marketing Bot',
    'sipzy marketing bot',
    'SIPZY MARKETING BOT',
    'SIPZY Enterprises',
    'sipzy enterprises',
    'SIPZY Cups',
    'sipzy cups',
    'SIPZY Cups India',
    'sipzy cups india',
    'SIPZY Marketing',
    'sipzy marketing',
  ];
  for (const alias of aliases) {
    assert.ok(isSipzyBrandName(alias), `expected "${alias}" to be a SIPZY brand/alias`);
  }
});

test('genuine business/customer names are preserved (not rejected as brand names)', () => {
  for (const name of GENUINE_NAMES) {
    assert.equal(isSipzyBrandName(name), false, `"${name}" must not be treated as a SIPZY brand name`);
  }
});

test('legitimate names containing similar words are not rejected', () => {
  assert.equal(isSipzyBrandName('Sipzy Enterprises Ltd'), false);
  assert.equal(isSipzyBrandName('sipzy enterprises something'), false);
  assert.equal(isSipzyBrandName('SIPZY Marketing Bot extra'), false);
  assert.equal(isSipzyBrandName('SIPZY Cups Wholesale'), false);
  assert.equal(isSipzyBrandName('sipzy cups inc'), false);
});

test('empty, null and whitespace-only values are never brand names', () => {
  assert.equal(isSipzyBrandName(null), false);
  assert.equal(isSipzyBrandName(undefined), false);
  assert.equal(isSipzyBrandName(''), false);
  assert.equal(isSipzyBrandName('   '), false);
  assert.equal(isSipzyBrandName(0), false);
  assert.equal(isSipzyBrandName(false), false);
});

test('buildCustomerName rejects SIPZY brand names and known aliases as customer names', () => {
  assert.equal(buildCustomerName({ profileName: 'SIPZY', customerName: 'SIPZY' }), '');
  assert.equal(buildCustomerName({ profileName: 'sipzy marketing bot', customerName: 'SIPZY' }), '');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Marketing Bot', customerName: 'sipzy' }), '');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Enterprises', customerName: 'SIPZY Enterprises' }), '');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Cups', customerName: 'SIPZY Cups India' }), '');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Cups India', customerName: 'SIPZY Cups' }), '');
  assert.equal(buildCustomerName({ profileName: 'SIPZY', customerName: 'SIPZY Cups' }), '');
  assert.equal(buildCustomerName({ profileName: 'sipzy cups india', customerName: 'SIPZY' }), '');
});

test('buildCustomerName prefers a genuine extracted customer name over the profile name', () => {
  assert.equal(buildCustomerName({ profileName: 'SIPZY', customerName: 'Ravi' }), 'Ravi');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Marketing Bot', customerName: 'Ravi' }), 'Ravi');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Enterprises', customerName: 'Ravi' }), 'Ravi');
  assert.equal(buildCustomerName({ profileName: 'SIPZY', customerName: 'Acme Cafe' }), 'Acme Cafe');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Marketing Bot', customerName: 'Bluebird Cafe' }), 'Bluebird Cafe');
});

test('buildCustomerName falls back to a genuine profile name when the extracted name is missing or branded', () => {
  assert.equal(buildCustomerName({ profileName: 'Ravi', customerName: null }), 'Ravi');
  assert.equal(buildCustomerName({ profileName: 'Ravi', customerName: '' }), 'Ravi');
  assert.equal(buildCustomerName({ profileName: 'Ravi', customerName: undefined }), 'Ravi');
  assert.equal(buildCustomerName({ profileName: 'Blue Cafe', customerName: 'sipzy' }), 'Blue Cafe');
  assert.equal(buildCustomerName({ profileName: 'Blue Cafe', customerName: 'SIPZY Marketing Bot' }), 'Blue Cafe');
  assert.equal(buildCustomerName({ profileName: 'Blue Cafe', customerName: 'SIPZY Cups' }), 'Blue Cafe');
});

test('buildCustomerName returns empty when the profile name is also a SIPZY brand name', () => {
  assert.equal(buildCustomerName({ profileName: 'SIPZY', customerName: null }), '');
  assert.equal(buildCustomerName({ profileName: null, customerName: 'SIPZY' }), '');
  assert.equal(buildCustomerName({ profileName: 'SIPZY Marketing Bot', customerName: '' }), '');
  assert.equal(buildCustomerName({ profileName: '', customerName: '' }), '');
  assert.equal(buildCustomerName({ profileName: undefined, customerName: undefined }), '');
});

test('a genuine extracted name overrides a brand-like WhatsApp profile name', () => {
  // WhatsApp contact profile is "SIPZY" but the message body extracted a real name.
  assert.equal(buildCustomerName({ profileName: 'SIPZY', customerName: 'Ravi' }), 'Ravi');
  // WhatsApp profile is "SIPZY Marketing Bot", body extracted a real business name.
  assert.equal(buildCustomerName({ profileName: 'SIPZY Marketing Bot', customerName: 'Bluebird Cafe' }), 'Bluebird Cafe');
  // WhatsApp profile is "sipzy", body extracted "Anika".
  assert.equal(buildCustomerName({ profileName: 'sipzy', customerName: 'Anika' }), 'Anika');
});

test('pickPreferredNameMissingField asks for business_name when it is the more informative missing field', () => {
  assert.equal(
    pickPreferredNameMissingField(
      { customer_name: 'SIPZY Marketing Bot', business_name: null, delivery_location: '' },
      ['business_name']
    ),
    'business_name'
  );
  assert.equal(
    pickPreferredNameMissingField(
      { customer_name: 'SIPZY', business_name: '' },
      ['business_name']
    ),
    'business_name'
  );
});

test('pickPreferredNameMissingField asks for customer_name when business_name is not the missing field', () => {
  assert.equal(
    pickPreferredNameMissingField(
      { customer_name: 'SIPZY', business_name: 'Acme Cafe', delivery_location: '' },
      ['customer_name']
    ),
    'customer_name'
  );
});

test('pickPreferredNameMissingField returns null when neither name is missing', () => {
  assert.equal(
    pickPreferredNameMissingField(
      { customer_name: 'Ravi', business_name: 'Blue Cafe' },
      ['delivery_location']
    ),
    null
  );
});

test('pickPreferredNameMissingField returns null when neither stored name is a brand name', () => {
  // customer_name is genuine and present; business_name is genuinely missing,
  // but neither stored value is a brand name, so there is no brand-related
  // name problem for this helper to steer the reply toward (the caller may still
  // ask for business_name via the general missing-field list).
  assert.equal(
    pickPreferredNameMissingField(
      { customer_name: 'Ravi', business_name: null, delivery_location: '' },
      ['business_name']
    ),
    null
  );
});

test('pickPreferredNameMissingField treats an empty missing list as no name missing', () => {
  assert.equal(
    pickPreferredNameMissingField(
      { customer_name: 'SIPZY', business_name: 'SIPZY Cups' },
      []
    ),
    null
  );
});
