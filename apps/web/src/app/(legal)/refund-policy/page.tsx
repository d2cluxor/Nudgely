import type { Metadata } from 'next';
import Link from 'next/link';
import { legalDetails } from '@/lib/legal';

export const metadata: Metadata = { title: 'Refund and cancellation policy' };

export default function RefundPage() {
  const l = legalDetails();
  return (
    <>
      <h1>Refund and cancellation policy</h1>
      <p className="text-sm text-fg-muted">Last updated: {l.updated}</p>

      <h2>Free trial</h2>
      <p>
        The trial is free and needs no card. Nothing is charged when it ends unless you pick a plan.
      </p>

      <h2>Subscriptions</h2>
      <ul>
        <li>
          You can cancel any time from Settings. The plan stays active until the end of the period
          you paid for, and does not renew.
        </li>
        <li>
          If you were charged for a renewal you did not want, write to us within 7 days of the
          charge and we refund it in full, as long as no messages were sent on the new period.
        </li>
        <li>We do not refund part-used periods otherwise.</li>
      </ul>

      <h2>Message credits (wallet)</h2>
      <ul>
        <li>
          WhatsApp messages are charged from your wallet as they are sent; sent messages cannot be
          refunded because Meta charges us for them.
        </li>
        <li>
          You can ask for your unused wallet balance back at any time from Billing, with the GST you
          paid on it. We approve it and pay it back through the gateway you paid with; see our{' '}
          <Link href="/billing-policy">billing policy</Link>.
        </li>
        <li>
          If a message is charged but Meta did not deliver it because of a fault on our side, we
          credit it back.
        </li>
      </ul>

      <h2>How refunds are paid</h2>
      <p>
        Refunds go back to the original payment method within 5–7 working days of approval. Write to{' '}
        {l.email} with your workspace name and the invoice number.
      </p>

      <h2>Payments your customers make to you</h2>
      <p>
        Payment links sent through Nudgely are paid into your own payment gateway account. Refunds
        to your customers are made by you in that gateway; we do not hold those funds.
      </p>
    </>
  );
}
