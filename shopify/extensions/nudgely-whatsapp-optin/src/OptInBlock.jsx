import { useEffect, useState } from 'preact/hooks';
import { NUDGELY_APP_URL } from './config.js';

const ENDPOINT = `${NUDGELY_APP_URL}/api/shopify/extensions/opt-in`;

/**
 * The opt-in block shared by the thank-you page and the order status page. Two separate
 * checkboxes, both unticked: order updates (transactional) and, optional, offers (marketing).
 * The words come from Nudgely (the brand's published notice) and their version is sent back, so
 * the consent record quotes exactly what the customer saw.
 */
export function OptInBlock({ orderId, phone: initialPhone, target }) {
  const [config, setConfig] = useState(null);
  const [phone, setPhone] = useState(initialPhone ?? '');
  const [updates, setUpdates] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [state, setState] = useState('idle'); // idle | sending | done | error
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const token = await shopify.sessionToken.get();
        const res = await fetch(ENDPOINT, { headers: { Authorization: `Bearer ${token}` } });
        const data = await res.json();
        if (live && res.ok && data.enabled) setConfig(data);
      } catch {
        // Not connected or offline: show nothing.
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  if (!config || !orderId) return null;

  if (state === 'done')
    return (
      <s-banner tone="success" heading="You're subscribed to WhatsApp updates">
        <s-text>We'll message you on WhatsApp about this order. Reply STOP at any time.</s-text>
      </s-banner>
    );

  async function submit() {
    setError('');
    if (!updates) return setError('Tick the box to get order updates on WhatsApp.');
    if (!/\d{8,}/.test(phone.replace(/\D/g, ''))) return setError('Enter your WhatsApp number.');
    setState('sending');
    try {
      const token = await shopify.sessionToken.get();
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          order_id: orderId,
          phone,
          order_updates: true,
          marketing,
          transactional_notice: config.transactional.version,
          marketing_notice: marketing ? config.marketing.version : null,
          target,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Something went wrong.');
      setState('done');
    } catch (e) {
      setState('error');
      setError(e.message || 'Something went wrong. Try again.');
    }
  }

  return (
    <s-section heading="Get order updates on WhatsApp">
      <s-stack gap="base">
        {/* [EXT-VERIFY] s-phone-field is in checkout components 2026-10; fall back to s-text-field. */}
        <s-phone-field
          label="WhatsApp number"
          value={phone}
          onChange={(e) => setPhone(e.currentTarget.value)}
        />
        <s-checkbox
          checked={updates}
          onChange={(e) => setUpdates(e.currentTarget.checked)}
          label={config.transactional.text}
        />
        <s-checkbox
          checked={marketing}
          onChange={(e) => setMarketing(e.currentTarget.checked)}
          label={config.marketing.text}
        />
        <s-text color="subdued">
          {config.brand ? `${config.brand} uses Nudgely to send WhatsApp messages. ` : ''}
          Ticking a box is optional and you can opt out at any time by replying STOP.
        </s-text>
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        <s-button onClick={submit} loading={state === 'sending'}>
          Subscribe
        </s-button>
      </s-stack>
    </s-section>
  );
}
