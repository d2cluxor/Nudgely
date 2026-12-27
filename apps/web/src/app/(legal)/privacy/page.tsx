import type { Metadata } from 'next';
import { legalDetails } from '@/lib/legal';

export const metadata: Metadata = { title: 'Privacy policy' };

export default function PrivacyPage() {
  const l = legalDetails();
  return (
    <>
      <h1>Privacy policy</h1>
      <p className="text-sm text-fg-muted">Last updated: {l.updated}</p>
      <p>
        {l.business} (“we”) runs Nudgely, a service that online stores use to send WhatsApp messages
        to their customers: order updates, cash-on-delivery confirmations, payment links, cart
        reminders and offers. This policy explains what we collect, why, and the choices you have.
        It follows India’s Digital Personal Data Protection Act, 2023.
      </p>

      <h2>Two kinds of people, two roles</h2>
      <ul>
        <li>
          <strong>Merchants and their team</strong> who sign up for Nudgely. For their account data
          we decide how it is used (we are the data fiduciary).
        </li>
        <li>
          <strong>Shoppers</strong> of those stores. The store decides why their data is used; we
          process it on the store’s instructions (we are its data processor). Questions about a
          store’s messages are best sent to that store first; we will help it answer.
        </li>
      </ul>

      <h2>What we collect</h2>
      <ul>
        <li>Account data: name, email address, password (stored only as a hash), team roles.</li>
        <li>
          Store data the merchant connects: orders, customers (name, phone, email, address),
          products, checkouts and shipments from Shopify.
        </li>
        <li>
          Messaging data: messages sent and received on the store’s WhatsApp number, delivery and
          read receipts, button taps, link clicks, and consent and opt-out records.
        </li>
        <li>
          Storefront events, only with the shopper’s tracking consent: products viewed and added to
          cart, for shoppers who are logged in or came from one of the store’s messages.
        </li>
        <li>Payment link status from the merchant’s own payment gateway (paid or not, amount).</li>
        <li>Technical data: IP address, browser and security logs.</li>
      </ul>

      <h2>Why we use it</h2>
      <ul>
        <li>To send the messages the store has set up, and to stop when a shopper opts out.</li>
        <li>To show the store results: deliveries, replies, and orders that followed a message.</li>
        <li>
          To answer shoppers’ questions with the store’s AI assistant, if the store turns it on.
        </li>
        <li>To keep the service secure, prevent abuse and meet legal duties.</li>
      </ul>
      <p>We do not sell personal data and do not use shoppers’ data for our own advertising.</p>

      <h2>Who we share it with</h2>
      <p>Only the service providers needed to run Nudgely, under contract:</p>
      <ul>
        <li>Meta (WhatsApp Business Platform), to deliver messages.</li>
        <li>Shopify, to read and update the store’s orders.</li>
        <li>The merchant’s payment gateway (such as Razorpay), for payment links.</li>
        <li>Anthropic, if the store uses the AI assistant, to write replies.</li>
        <li>Our hosting, database, email and monitoring providers.</li>
      </ul>
      <p>We may also disclose data when the law requires it.</p>

      <h2>Security and storage</h2>
      <p>
        Data is encrypted in transit and at rest. Access tokens and keys are encrypted with keys
        held separately for each store. Each store’s data is kept apart from every other store’s at
        the database level. Team access is by role and every change is logged.
      </p>

      <h2>How long we keep it</h2>
      <ul>
        <li>Raw webhook payloads: 7 days after processing (30 days if processing failed).</li>
        <li>
          Store data: while the store uses Nudgely. When a store uninstalls or closes its account,
          its data is deleted after the grace period, and backups age out after that.
        </li>
        <li>Security logs: up to one year.</li>
      </ul>

      <h2>Your rights</h2>
      <p>
        You can ask to see, correct or erase your personal data, withdraw consent, or nominate
        someone to act for you. Shoppers can reply STOP to any marketing message to opt out at once.
        To make a request, write to {l.email}. We reply within 30 days.
      </p>

      <h2>Grievance officer</h2>
      <p>
        {l.grievanceOfficer}, {l.business}, {l.address}. Email: {l.email}. If you are not satisfied
        with our answer, you may complain to the Data Protection Board of India.
      </p>

      <h2>Changes</h2>
      <p>We will post changes here and tell merchants by email before material changes apply.</p>
    </>
  );
}
