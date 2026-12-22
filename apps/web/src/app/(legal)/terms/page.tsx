import type { Metadata } from 'next';
import { legalDetails } from '@/lib/legal';

export const metadata: Metadata = { title: 'Terms of service' };

export default function TermsPage() {
  const l = legalDetails();
  return (
    <>
      <h1>Terms of service</h1>
      <p className="text-sm text-fg-muted">Last updated: {l.updated}</p>
      <p>
        These terms are an agreement between {l.business} (“we”) and the business that signs up for
        Nudgely (“you”). By creating an account you accept them.
      </p>

      <h2>The service</h2>
      <p>
        Nudgely connects your online store and your WhatsApp Business number, and sends messages to
        your customers that you set up: journeys, campaigns and replies. Features may change as we
        improve the service; we will not remove a paid feature during a paid period without notice.
      </p>

      <h2>Your responsibilities</h2>
      <ul>
        <li>Message only customers who agreed to hear from you, and honour every opt-out.</li>
        <li>
          Follow WhatsApp’s Business and Commerce policies, Meta’s terms and Indian law, including
          the DPDP Act, 2023 and TRAI rules.
        </li>
        <li>Keep your login secure and your team’s roles up to date.</li>
        <li>Do not send unlawful, misleading or harmful content, or try to break the service.</li>
      </ul>
      <p>
        You own your store data and your customers’ data. You let us process it only to provide the
        service, as described in our privacy policy.
      </p>

      <h2>Third-party services</h2>
      <p>
        WhatsApp, Shopify and payment gateways are run by other companies under their own terms.
        Meta may limit, pause or block your number or templates; we show what Meta tells us but
        cannot override it. Meta’s message charges are billed as shown in your plan.
      </p>

      <h2>Trial, plans and payment</h2>
      <p>
        New workspaces start with a free trial. Paid plans renew each billing period until
        cancelled. Prices are in Indian rupees and exclude GST unless stated. Unpaid invoices may
        lead to sending being paused after notice. Refunds follow our refund policy.
      </p>

      <h2>Availability and liability</h2>
      <p>
        We work to keep Nudgely available and your data safe, but the service is provided “as is”.
        To the extent the law allows, our total liability for any claim is limited to the fees you
        paid us in the three months before it, and we are not liable for indirect losses such as
        lost profits.
      </p>

      <h2>Ending the agreement</h2>
      <p>
        You can close your account at any time. We may suspend accounts that break these terms or
        put the WhatsApp number of others at risk, with notice where possible. After closing, you
        can export your data for 30 days; then it is deleted.
      </p>

      <h2>Law and disputes</h2>
      <p>These terms are governed by the laws of India. Write to {l.email} with any concern.</p>
    </>
  );
}
