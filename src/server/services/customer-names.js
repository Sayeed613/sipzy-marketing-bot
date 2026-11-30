/**
 * SIPZY Marketing Bot -- shared customer-name and brand-filtering helpers.
 *
 * Single source of truth for:
 *  - whether a value is a SIPZY brand name or known alias (including the AI
 *    layer's broader aliases such as "sipzy cups" / "sipzy cups india"),
 *  - how a customer name is selected when a profile name and an extracted
 *    name are both available,
 *  - which missing name field the local draft-reply logic should ask for.
 *
 * All three existing code paths (analyzer, AI draft replies, conversations)
 * should use these helpers so customer-name handling and brand filtering stay
 * consistent across the inbound pipeline.
 *
 * IMPORTANT: this rejects SIPZY brand names and known aliases as customer
 * names, but does NOT reject legitimate business names that happen to contain
 * similar words (e.g. "Sipzy Enterprises Ltd" for an actual supplier).
 */

/** SIPZY brand names and known aliases used across the project.
 *
 * This is the superset of the lists previously maintained separately in the
 * analyzer and the AI draft-reply layer. Buyer-facing aliases that customers
 * might use to address the bot (e.g. "sipzy cups", "sipzy cups india") are
 * treated as brand names so they are never stored as the customer's name.
 */
const SIPZY_BRAND_NAMES = [
  'sipzy',
  'sipzy marketing bot',
  'sipzy enterprises',
  'sipzy marketing',
  'sipzy cups',
  'sipzy cups india',
];

const SIPZY_BRAND_NAMES_SET = new Set(SIPZY_BRAND_NAMES);

// Legacy exact-brand list retained only for the analyzer's historical contract.
// The full shared list (SIPZY_BRAND_NAMES) is now the single source of truth,
// so EXACT_BRAND_NAMES is a strict subset of SIPZY_BRAND_NAMES.
const EXACT_BRAND_NAMES = [
  'sipzy',
  'sipzy marketing bot',
  'sipzy enterprises',
];
const EXACT_BRAND_NAMES_SET = new Set(EXACT_BRAND_NAMES);

/**
 * Normalize a candidate name for brand comparison:
 *  - coerce to string,
 *  - lowercase,
 *  - collapse any whitespace run to a single space,
 *  - trim.
 *
 * This intentionally does NOT strip punctuation, matching the local
 * analyzer's established behaviour. A brand name with trailing punctuation
 * (for example "sipzy marketing bot.") is therefore NOT treated as a brand
 * match, since the normalised form still contains that punctuation.
 */
function normalizeForBrand(value) {
  const normalized = String(value ?? '')
    .toLowerCase()
    .replace(/\\s+/g, ' ')
    .trim();
  return normalized;
}

/**
 * Does `value` count as a SIPZY brand name or known alias?
 *
 * Exact-match only across the combined brand-name and alias list. A legitimate
 * business name that merely contains one of these phrases (for example
 * \"SIPZY Cups Wholesale\" or \"Sipzy Enterprises Ltd\") is NOT treated as a
 * SIPZY brand name.
 *
 * Since normalizeForBrand keeps punctuation, a brand name written with trailing
 * punctuation (for example \"sipzy marketing bot.\") is NOT treated as a brand
 * match -- matching the local analyzer's established behaviour.
 *
 * Examples (all true):
 *   \"SIPZY\", \"sipzy marketing bot\", \"SIPZY MARKETING BOT\",
 *   \"SIPZY ENTERPRISES\", \"sipzy enterprises\", \"sipzy cups\", \"SIPZY Cups India\",
 *   \"sipzy marketing\"
 *
 * Examples (all false):
 *   \"Acme Cafe\", \"Sipzy Enterprises Ltd\", \"sipzy enterprises something\",
 *   \"SIPZY Marketing Bot extra\", \"SIPZY Cups Wholesale\", \"sipzy cups inc\",
 *   \"sipzy marketing bot.\" (trailing punctuation is not stripped)
 */
function isSipzyBrandName(value) {
  if (value == null) return false;
  const normalized = normalizeForBrand(value);
  if (!normalized) return false;

  // Exact-match only across the single shared brand/alias set. The historical
  // EXACT_BRAND_NAMES set is now a subset of SIPZY_BRAND_NAMES, so checking the
  // combined set is sufficient and keeps the three code paths consistent.
  if (SIPZY_BRAND_NAMES_SET.has(normalized)) return true;

  return false;
}

/**
 * Choose a customer name from an extracted name and a profile (WhatsApp contact)
 * name, rejecting SIPZY brand names and aliases in both.
 *
 * Preference order:
 *  1. extracted customer name if present and not a brand name,
 *  2. profile name if present and not a brand name,
 *  3. empty string.
 */
function buildCustomerName({ profileName, customerName }) {
  const chosen =
    customerName != null && customerName !== '' && !isSipzyBrandName(customerName)
      ? customerName
      : profileName != null && profileName !== '' && !isSipzyBrandName(profileName)
        ? profileName
        : '';
  return typeof chosen === 'string' ? chosen : '';
}

/**
 * For the local draft-reply layer: when the conversation is missing a customer
 * or business name and one of the two currently stored values is a SIPZY brand
 * name, decide which field the reply should ask for next.
 *
 * Returns 'business_name' when that field is missing (the more informative
 * field for a B2B sales enquiry), otherwise 'customer_name', or null when both
 * are either present or not brand-related.
 */
function pickPreferredNameMissingField(merged, missing) {
  if (!Array.isArray(missing)) return null;
  if (!missing.includes('customer_name') && !missing.includes('business_name')) return null;

  const customerIsBrand = merged.customer_name != null && isSipzyBrandName(merged.customer_name);
  const businessIsBrand = merged.business_name != null && isSipzyBrandName(merged.business_name);
  if (!customerIsBrand && !businessIsBrand) return null;

  if (missing.includes('business_name')) return 'business_name';
  return 'customer_name';
}

export {
  SIPZY_BRAND_NAMES,
  SIPZY_BRAND_NAMES_SET,
  EXACT_BRAND_NAMES,
  EXACT_BRAND_NAMES_SET,
  normalizeForBrand,
  isSipzyBrandName,
  buildCustomerName,
  pickPreferredNameMissingField,
};
