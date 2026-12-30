import type { Metadata } from 'next';
import Link from 'next/link';
import {
  PRICE_LOCK_MONTHS,
  PRICE_NOTICE_DAYS,
  TRIAL_REMINDER_DAYS,
  RENEWAL_REMINDER_DAYS,
} from '@nudgely/core';
import { legalDetails } from '@/lib/legal';

export const metadata: Metadata = { title: 'Billing policy' };

const days = (d: readonly number[]) => d.map((n) => `${n} day${n === 1 ? '' : 's'}`).join(' and ');

/** F4: the billing promises in plain words. The code keeps every one of them. */
export default function BillingPolicyPage() {
  const l = legalDetails();
  return (
    <>
      <h1>Billing policy</h1>
      <p className="text-sm text-fg-muted">Last updated: {l.updated}</p>
      <p>Our promises about what you pay, in plain words.</p>

      <h2>Your price is locked</h2>
      <ul>
        <li>
          The price you sign up at stays the same for at least {PRICE_LOCK_MONTHS} months, even if
          we raise our prices for new customers. Billing shows the date your price is locked until.
        </li>
        <li>
          If we raise the price of your plan later, we tell you by email and in the app at least{' '}
          {PRICE_NOTICE_DAYS} days before it applies, and never before your lock ends. You can
          change plan or cancel before then.
        </li>
        <li>If we lower a price, you get the lower price from your next renewal.</li>
      </ul>

      <h2>No surprise upgrades</h2>
      <ul>
        <li>We never move you to a bigger plan on our own. Only you can change your plan.</li>
      </ul>

      <h2>Free trial</h2>
      <ul>
        <li>The trial is free and needs no card.</li>
        <li>We remind you {days(TRIAL_REMINDER_DAYS)} before it ends.</li>
        <li>
          When it ends, marketing messages stop until you pick a plan. Order updates keep going, and
          we delete none of your data.
        </li>
      </ul>

      <h2>Renewals and cancelling</h2>
      <ul>
        <li>We email you {days(RENEWAL_REMINDER_DAYS)} before every paid renewal.</li>
        <li>
          You can cancel any time from Settings, Billing, in one click. Telling us why is optional.
          Your plan stays active until the end of the period you paid for and does not renew.
        </li>
        <li>
          If you were charged for a renewal you did not want, write to us within 7 days and we
          refund it, as long as nothing was sent on the new period.
        </li>
      </ul>

      <h2>Wallet refunds</h2>
      <ul>
        <li>
          You can ask for your unused wallet balance back at any time from Billing. Messages already
          sent cannot be refunded.
        </li>
        <li>
          We usually approve requests within 2 working days. The money goes back, with the GST you
          paid on it, to the card, UPI or bank account you paid with. Your bank may take 5–7 working
          days to show it.
        </li>
        <li>
          For payments older than 6 months, which gateways no longer refund, we pay you by bank
          transfer.
        </li>
        <li>Every refund comes with a GST credit note in Billing.</li>
      </ul>

      <h2>GST and invoices</h2>
      <ul>
        <li>Prices are shown before GST. We add 18% GST and show it on every invoice.</li>
        <li>
          Add your GSTIN in Billing before you pay to claim input tax credit. Invoices are in
          Billing as soon as a payment goes through.
        </li>
      </ul>

      <h2>Questions</h2>
      <p>
        Open a ticket from Help in the app, or write to {l.email}. See also our{' '}
        <Link href="/refund-policy">refund and cancellation policy</Link> and{' '}
        <Link href="/terms">terms</Link>.
      </p>
    </>
  );
}
