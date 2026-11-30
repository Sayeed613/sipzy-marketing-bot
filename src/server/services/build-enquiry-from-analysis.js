import { buildCustomerName, isSipzyBrandName } from './analyzer.js';

const buildEnquiryFromAnalysis = (analysis, overrides = {}) => {
  const {
    profile,
    wa_id,
    admin_trigger = false,
    referral_id,
    source_channel,
    promo_opt_in = false,
    date_fix = false,
    contact_fix = false,
    project_fix = false,
    order_fix = false,
    client_fix = false,
    campaign_fix = false,
    campaign_data_fix = false,
    inquiry_data_fix = false,
    contact_list_fix = false,
    contact_list,
    contact_data,
    campaign_ref,
    campaign_code,
    channel_code,
    source_campaign,
    source_channel: src_channel,
    source_account,
    brand_intent = false,
    trigger_type,
    trigger_event,
    return_errors = false,
    extra = {}
  } = overrides;

  const errors = [];

  // SIPZY brand safety gate: reject customer/business names that match
  // any SIPZY brand name or alias.
  const extracted_customer_name = buildCustomerName({
    profileName: profile?.name,
    customerName: analysis.customer_name
  });

  const extracted_business_name = buildCustomerName({
    profileName: profile?.name,
    customerName: analysis.business_name
  });

  // Only retain extracted names if they are not SIPZY branded.
  let customer_name = extracted_customer_name;
  let business_name = extracted_business_name;

  if (isSipzyBrandName(extracted_customer_name)) {
    customer_name = '';
  }
  if (isSipzyBrandName(extracted_business_name)) {
    business_name = '';
  }

  const convertedQuantity = typeof analysis.quantity === 'string'
    ? parseInt(analysis.quantity, 10)
    : analysis.quantity;

  // Scope/controlled behaviour on the 500–5000 range.
  let quantity;
  let product_type;
  let cup_size;
  let delivery_location;
  let enquiry_status;
  let ai_summary;
  let errors_prefix = '';
  let missing_info_final = [];

  if (
    convertedQuantity !== null &&
    convertedQuantity >= 500 &&
    convertedQuantity <= 5000 &&
    (analysis.product_type === 'Cold' || analysis.product_type === 'Hot')
  ) {
    // Controlled inbound: pass expected quantities, product_type, cup_size
    // through unchanged; do not invent anything.
    quantity = convertedQuantity;
    product_type = analysis.product_type;
    cup_size = analysis.cup_size;
    delivery_location = analysis.delivery_location ?? null;
    enquiry_status = 'quote-requested';
    ai_summary = `Customer ${customer_name || (profile?.name || 'Guest')} wants ${quantity} ${product_type.toLowerCase()} cups in ${cup_size} — quote request from ${profile?.name} (wa_id: ${wa_id})`;

    // If the profile name is not empty but is NOT a SIPZY brand, use it as customer_name.
    // Otherwise keep the extracted name (or empty).
    let final_customer_name = customer_name;
    if (profile?.name && !isSipzyBrandName(profile?.name) && !customer_name) {
      // Prefer the non-branded profile name when no genuine customer name was extracted.
      final_customer_name = profile?.name;
    }
    if (customer_name) {
      // Genuine extracted customer name always wins over the profile name when present.
      final_customer_name = customer_name;
    }

    const built = {
      data: {
        customer_name: final_customer_name,
        business_name,
        product_type,
        cup_size,
        quantity,
        delivery_location,
        enquiry_status,
        ai_summary,
        original_message: analysis.original_message,
        brand_intent,
        trigger_type,
        trigger_event,
        referral_source: referral_id ?? null,
        source_channel: src_channel ?? 'refs',
        promo_opt_in,
        inbox_date_fix: date_fix,
        contact_fix,
        project_fix,
        order_fix,
        client_fix,
        campaign_fix,
        campaign_data_fix,
        inquiry_data_fix,
        contact_list_fix,
        contact_list,
        contact_data,
        campaign_ref,
        campaign_code,
        channel_code,
        source_campaign,
        source_account,
        ...extra
      },
      errors: errors_prefix ? [errors_prefix] : []
    };

    if (return_errors) {
      built.errors = built.errors;
    }
    return built;
  }

  // Outside the controlled 500–5000 range or no product_type:
  // return empty customer/business names and do not invent anything.
  return {
    data: {
      customer_name: '',
      business_name: '',
      product_type: null,
      cup_size: null,
      quantity: convertedQuantity ?? null,
      delivery_location: null,
      enquiry_status: 'not-processed',
      ai_summary: `Inbound message not processed (outside controlled range): ${analysis.original_message}`,
      original_message: analysis.original_message,
      brand_intent: false,
      trigger_type: null,
      trigger_event: null,
      referral_source: null,
      source_channel: null,
      promo_opt_in: false,
      inbox_date_fix: false,
      contact_fix: false,
      project_fix: false,
      order_fix: false,
      client_fix: false,
      campaign_fix: false,
      campaign_data_fix: false,
      inquiry_data_fix: false,
      contact_list_fix: false,
      contact_list: null,
      contact_data: null,
      campaign_ref: null,
      campaign_code: null,
      channel_code: null,
      source_campaign: null,
      source_account: null,
      errors: errors_prefix ? [errors_prefix] : [],
      ...extra
    },
    errors: errors_prefix ? [errors_prefix] : []
  };
};

export default buildEnquiryFromAnalysis;
