/**
 * Who the legal pages name. Set these for production; the defaults only make local runs readable.
 * Meta, Shopify and Razorpay all ask for a privacy policy, terms and a refund policy URL.
 */
export function legalDetails(env: Record<string, string | undefined> = process.env) {
  return {
    business: env.LEGAL_BUSINESS_NAME || 'Nudgely',
    email: env.LEGAL_CONTACT_EMAIL || 'support@example.com',
    address: env.LEGAL_ADDRESS || 'India',
    grievanceOfficer: env.LEGAL_GRIEVANCE_OFFICER || 'The Grievance Officer',
    updated: env.LEGAL_UPDATED_ON || '22 December 2026',
  };
}
