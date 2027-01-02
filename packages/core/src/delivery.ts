/**
 * Plain-English reasons for messages that were not sent (skips) or did not arrive (failures),
 * each with what to do about it (doc 09 §12.2 N3, doc 14 §7 "why didn't it send").
 *
 * Failure codes come from two places: our own kinds (ProviderErrorKind and a few internal
 * codes such as outcome_unknown) when the send call itself fails, and the provider's numeric
 * codes when a delivery receipt reports a failure later. The numeric WhatsApp codes below are
 * the common Cloud API ones (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes; 131065 is on
 * developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/pricing).
 */
export interface ReasonInfo {
  label: string;
  /** What the brand can do about it; empty when nothing is needed. */
  fix: string;
}

const SKIPS: Record<string, ReasonInfo> = {
  held_out: {
    label: 'In the holdout group',
    fix: 'Nothing to fix: this person is held out on purpose so the lift report can show what your messages add.',
  },
  block_risk: {
    label: 'Likely to block',
    fix: 'Left out to protect your quality rating. Turn off “Leave out people likely to block” to include them.',
  },
  not_indian_number: {
    label: 'Not an Indian mobile',
    fix: 'SMS go only to Indian mobile numbers (DLT). Use WhatsApp or email for this customer.',
  },
  dnd: {
    label: 'On Do Not Disturb',
    fix: 'The number is on the DND list, so promotional SMS are blocked. Order updates still go.',
  },
  template_not_registered: {
    label: 'SMS template has no DLT id',
    fix: 'Register the template on your DLT portal and add its template id in Templates → SMS.',
  },
  no_promo_header: {
    label: 'No promotional header',
    fix: 'Add your 6-digit promotional header in Settings → Channels → SMS.',
  },
  variable_too_long: {
    label: 'A value is too long for SMS',
    fix: 'DLT allows 30 characters per field. Shorten the text or use a shorter field.',
  },
  no_consent: {
    label: 'No consent',
    fix: 'The customer has not agreed to these messages. Collect WhatsApp consent at checkout or with a sign-up form.',
  },
  suppressed: {
    label: 'Opted out',
    fix: 'The customer asked to stop. Nothing to do: they will not be messaged again.',
  },
  invalid_recipient: {
    label: 'No WhatsApp number',
    fix: 'The contact has no valid mobile number. Ask for a phone number at checkout.',
  },
  max_price_unavailable: {
    label: 'Max price not offered in their country',
    fix: 'WhatsApp does not offer max-price delivery in this customer’s country, and you chose to skip them. To reach them, choose “Send at the normal rate” in Settings → Sending rules → Max price.',
  },
  frequency_cap: {
    label: 'Message limit reached',
    fix: 'The customer already got the most marketing messages allowed for the period. The limit protects your number’s quality rating; change it in Settings → Sending rules.',
  },
  quiet_hours: {
    label: 'Quiet hours',
    fix: 'Held back at night. It is sent when quiet hours end (Settings → Sending rules).',
  },
  max_delay: {
    label: 'Too late after quiet hours',
    fix: 'Quiet hours or the send window lasted longer than the step allows, so the message was dropped as out of date.',
  },
  template_not_approved: {
    label: 'Template not approved',
    fix: 'The template was rejected, paused or deleted. Fix it in Templates and submit it again.',
  },
  channel_paused: {
    label: 'No WhatsApp number connected',
    fix: 'Connect or reconnect a WhatsApp number in Settings → Channels.',
  },
  outside_session_window: {
    label: 'No recent reply (24-hour window)',
    fix: 'Chat replies can only go out within 24 hours of the customer’s last message. Use a template instead.',
  },
  media_missing: {
    label: 'File not found',
    fix: 'The step’s photo, video or sticker was deleted, or the picture variable (such as the product picture) was empty or not an https address. Choose another file.',
  },
  missing_variable: {
    label: 'Missing details for the message',
    fix: 'A value the template needs was missing (for example a tracking link or store address). Check the template’s variables, and that your store is connected.',
  },
  not_available: {
    label: 'Not available yet',
    fix: 'This step needs a feature that is not switched on for your workspace.',
  },
  no_order: { label: 'No order', fix: 'The step needed an order and the customer had none.' },
  product_unavailable: {
    label: 'Product no longer for sale',
    fix: 'The product they looked at was deleted or archived in Shopify, so it was not suggested.',
  },
  order_closed: {
    label: 'Order no longer open',
    fix: 'The order was cancelled, already paid or the customer asked to cancel it, so no payment link was sent.',
  },
  order_under_review: {
    label: 'Order needs a review',
    fix: 'The customer paid online and also asked to cancel, so no “ships as usual” message was sent. Check with them on the COD orders page.',
  },
  already_delivered: {
    label: 'Already delivered',
    fix: 'The parcel arrived first, so the update was no longer useful.',
  },
  journey_inactive: {
    label: 'Journey turned off',
    fix: 'Turn the journey back on to resume sending.',
  },
  insufficient_balance: { label: 'Wallet balance too low', fix: 'Top up your wallet.' },
};

const FAILURES: Record<string, ReasonInfo> = {
  dnd: {
    label: 'On Do Not Disturb',
    fix: 'Promotional SMS are blocked for DND numbers. We stop trying this number for 30 days.',
  },
  rcs_unreachable: {
    label: 'No RCS on this phone · SMS sent instead',
    fix: 'Nothing to do: the phone cannot show RCS cards, so the plain SMS went.',
  },
  rcs_expired: {
    label: 'RCS card not delivered in time · SMS sent instead',
    fix: 'The phone was offline or had no data during the wait, so the card was taken back and the SMS went.',
  },
  rejected: {
    label: 'Rejected by the operator (DLT)',
    fix: 'The header, template id or text did not match DLT. Compare the text with your DLT portal and send a test.',
  },
  // Our kinds (the send call failed).
  invalid_recipient: {
    label: 'Not on WhatsApp',
    fix: 'The number is not on WhatsApp or cannot receive messages. Reach the customer by email or SMS.',
  },
  not_opted_in: {
    label: 'Customer not opted in',
    fix: 'Collect consent before messaging this customer.',
  },
  template_not_approved: {
    label: 'Template not approved',
    fix: 'WhatsApp refused the template. Check its status in Templates and submit it again.',
  },
  outside_service_window: {
    label: '24-hour window closed',
    fix: 'Chat replies only work within 24 hours of the customer’s last message. Use a template.',
  },
  rate_limited: {
    label: 'Sending too fast',
    fix: 'WhatsApp slowed us down. Messages are retried; large sends may take longer.',
  },
  tier_exceeded: {
    label: 'Daily limit of the number reached',
    fix: 'Your WhatsApp number reached its daily limit of new conversations. The limit rises as quality stays high.',
  },
  quality_paused: {
    label: 'Number paused for quality',
    fix: 'Too many customers blocked or reported your messages. Send less often and only to engaged customers.',
  },
  auth_expired: {
    label: 'WhatsApp connection expired',
    fix: 'Reconnect your WhatsApp number in Settings → Channels.',
  },
  provider_unavailable: {
    label: 'WhatsApp unavailable',
    fix: 'A temporary outage. Try again later.',
  },
  bad_request: {
    label: 'Message rejected',
    fix: 'WhatsApp rejected the message content. Check the template’s variables and media.',
  },
  unknown: {
    label: 'Unknown error',
    fix: 'Contact support with the message details if this keeps happening.',
  },
  // Internal codes.
  outcome_unknown: {
    label: 'Interrupted while sending',
    fix: 'The send was cut off and we could not tell whether it arrived, so it was not retried to avoid a duplicate.',
  },
  missing_variable: {
    label: 'Missing details for the message',
    fix: 'A value the template needs was missing. Check the template’s variables, and that your store is connected.',
  },
  expired: {
    label: 'Too old to send',
    fix: 'The message waited more than a day, so it was dropped.',
  },
  no_address: {
    label: 'No address to send to',
    fix: 'The contact has no phone number or email for this channel.',
  },
  // WhatsApp Cloud API codes from delivery receipts.
  '131026': {
    label: 'Not on WhatsApp',
    fix: 'The number is not on WhatsApp, uses an old app version, or has not accepted the latest terms. Reach the customer another way.',
  },
  '131047': {
    label: '24-hour window closed',
    fix: 'More than 24 hours passed since the customer’s last message. Use a template.',
  },
  '131049': {
    label: 'Not delivered by WhatsApp (marketing limit)',
    fix: 'WhatsApp limits how many marketing messages a person gets from all brands. Do not resend right away; try again in a few days.',
  },
  // Marketing Messages API codes (2026–2027). None of these is retried automatically.
  '131063': {
    label: 'Marketing is switched off on the Cloud API',
    fix: 'Your WhatsApp account only allows marketing through the Marketing Messages API. Turn it on in Settings → Channels; Nudgely sends marketing there by default.',
  },
  '131065': {
    label: 'Max price not available in this country',
    fix: 'WhatsApp does not offer max-price delivery in the customer’s country. Send this template at the normal rate instead.',
  },
  '131066': {
    label: 'Not delivered by WhatsApp (template quality or price)',
    fix: 'WhatsApp held this marketing message back because of the template’s quality or its max price. Improve the template or raise the max price; do not resend right away.',
  },
  '131050': {
    label: 'Customer stopped marketing messages',
    fix: 'The customer turned off marketing messages from you in WhatsApp. Respect it; transactional updates still go through.',
  },
  '131048': {
    label: 'Spam limit',
    fix: 'Too many messages were reported or blocked. Send less often and only to engaged customers.',
  },
  '131056': {
    label: 'Too many messages to one person',
    fix: 'Space out messages to the same customer.',
  },
  '131051': {
    label: 'Message type not supported',
    fix: 'Check the template’s header and buttons.',
  },
  '131053': {
    label: 'Media could not be sent',
    fix: 'Check the image or document link in the template; it must be public and small enough.',
  },
  '131000': { label: 'WhatsApp error', fix: 'Something went wrong at WhatsApp. Try again later.' },
  '132000': {
    label: 'Wrong number of template values',
    fix: 'The template’s variables do not match what was sent. Check the template mapping.',
  },
  '132001': {
    label: 'Template missing',
    fix: 'The template does not exist in this language. Check Templates.',
  },
  '132012': {
    label: 'Template value in the wrong format',
    fix: 'Check the template’s variables (for example a URL or number).',
  },
  '132015': {
    label: 'Template paused',
    fix: 'WhatsApp paused the template for low quality. Edit it and submit again.',
  },
  '132016': {
    label: 'Template disabled',
    fix: 'WhatsApp disabled the template. Create a new one.',
  },
  '130472': {
    label: 'Held back by WhatsApp (experiment)',
    fix: 'WhatsApp did not deliver this marketing message as part of an experiment. Nothing to do.',
  },
  '131031': {
    label: 'WhatsApp account locked',
    fix: 'Your WhatsApp Business account was locked. Check WhatsApp Manager.',
  },
  '131042': {
    label: 'WhatsApp payment problem',
    fix: 'Check the payment method in WhatsApp Manager.',
  },
  '368': {
    label: 'Account temporarily blocked',
    fix: 'WhatsApp blocked the account for a policy breach. Check WhatsApp Manager.',
  },
};

const fallback = (code: string): ReasonInfo => ({
  label: code.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()),
  fix: '',
});

/** Why a message was not sent. */
export function skipInfo(reason: string): ReasonInfo {
  // A WhatsApp step that could not send but queued its SMS backup ("no_consent+sms").
  if (reason.endsWith('+sms')) {
    const base = skipInfo(reason.slice(0, -4));
    return { label: `${base.label} · SMS sent instead`, fix: base.fix };
  }
  return SKIPS[reason] ?? fallback(reason);
}
/** Why a message did not arrive. */
export function failureInfo(code: string | null | undefined): ReasonInfo {
  if (!code) return FAILURES.unknown!;
  return (
    FAILURES[code] ??
    (/^\d+$/.test(code)
      ? { label: `WhatsApp error ${code}`, fix: 'Contact support with the message details.' }
      : fallback(code))
  );
}
